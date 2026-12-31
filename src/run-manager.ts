import { localDeleteEnabled, localSession } from "./local-delete.js";
import { createHash, randomUUID } from "node:crypto";
import { realpath, mkdir, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import WebSocket from "ws";
import {
  buildHarnessWebCommand,
  authenticateExternalWebService,
  resolveAllowedRoots,
  resolveDataDirectory,
  resolveExternalWebService,
  type ExternalWebService,
  type HarnessCommand,
} from "./runtime.js";
import { ConnectionSetup, type ConnectionSettingsUpdate, type SetupInputHandler, type SetupSnapshot } from "./setup.js";
import {
  detectSessionMark,
  installHomePatch,
  installSessionMarkFiles,
  readSessionMarkSupport,
  resolveExternalDshHome,
  resolveExternalSessionMark,
  resolveSessionMarkSource,
  SESSION_MARK_TITLE,
  sessionTitle,
  supportsSessionMark,
  type SessionMarkFiles,
} from "./session-mark.js";
import type { RunSnapshot, RunStatus, ServiceSnapshot, ServiceStatus, StartRunInput, StartServiceInput } from "./types.js";

const READY_PATTERN = /dsh web: (http:\/\/[^\s]+)/;
const STARTUP_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 5_000;
const MAX_LOG_CHARACTERS = 100_000;
// ponytail: 最多等待两分钟；若标题模型的超时更长，再按实际配置延长。
const TITLE_WAIT_MS = 120_000;
// 连接扫描跳过新创建的空登记：create 与首个会话之间不是原子操作，避免删掉他人或本插件刚建的工作区。
const SWEEP_MIN_AGE_MS = 5 * 60_000;

interface ServiceRecord {
  serviceId: string;
  workspace: string;
  status: ServiceStatus;
  webUrl: string | null;
  apiUrl: string | null;
  browserOpened: boolean;
  browserError: string | null;
  /** Whether the DSH instance mounted the Codex row mark (titles then use the invisible marker). */
  sessionMark: boolean;
  historyMethod?: "session/events" | "session/page";
  startedAt: Date;
  stoppedAt: Date | null;
  child: ChildProcess | null;
  cookie: string | null;
  sourceUrl: string | null;
  log: string;
}

interface RunRecord {
  runId: string;
  serviceId: string;
  workspaceId: string;
  sessionId: string;
  sessionReused: boolean;
  startEventSeq: number;
  localDelete: boolean;
  requestId: string;
  sessionDeleted: boolean;
  deleteError: string | null;
  task: string;
  workspace: string;
  webUrl: string;
  status: RunStatus;
  cancelRequested: boolean;
  startedAt: Date;
  finishedAt: Date | null;
  assistantText: string;
  lastEventSeq: number;
  error: string | null;
  sessionArchived: boolean;
  archiveError: string | null;
}

interface RpcEnvelope<T> {
  result: { ok: true; value: T } | { ok: false; error: { code: string; message: string; details?: { activity?: Array<{ kind: string; items?: Array<{ id: string }> }> } } };
}

class ActiveSubagentsError extends Error {
  constructor(message: string, readonly ids: string[]) { super(message); }
}

interface SessionSummary {
  sessionId: string;
  running: boolean;
  blank: boolean;
  parentSessionId?: string;
  projections?: { asOfSeq: number; values?: { userQuestions?: { active?: unknown[] }; inbox?: Record<string, unknown[]> } };
}

interface WorkspaceBaseline {
  items: Array<{ workspaceId: string; path?: string; createdAt?: string; sessionIds: string[] }>;
  archivedSessionIds: string[];
}

interface HistoryEvent {
  event: { type: string; seq: number; data: unknown };
}

/** Options for replacing process, browser, and Web command creation in tests. */
export interface RunManagerOptions {
  dataDirectory?: string;
  allowedRoots?: string[];
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  externalWebUrl?: string;
  commandFactory?: (input: { workspace: string; serviceHome: string }) => HarnessCommand;
  spawnProcess?: (command: HarnessCommand) => ChildProcess;
  openBrowser?: (url: string) => Promise<void>;
  /** DSH home that hosts the external browser plugin; defaults to ~/.dsh. */
  dshHome?: string;
  /** Whether an existing DSH may receive the managed browser plugin; defaults to true. */
  externalSessionMark?: boolean;
  /** Companion package directory; null disables the mark (also used by tests). */
  sessionMarkSource?: string | null;
  /**
   * Roots whose workspace registrations count as disposable; tests inject
   * narrower roots. Defaults to the temp directories and ~/.codex/tmp.
   */
  disposableRoots?: string[];
  /** Minimum age of empty workspace registrations the sweep may remove; tests inject 0. */
  sweepMinAgeMs?: number;
}

function defaultSpawnProcess(command: HarnessCommand): ChildProcess {
  return spawn(command.command, command.args, {
    cwd: command.cwd,
    env: command.env,
    detached: process.platform !== "win32",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function defaultOpenBrowser(url: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { shell: false, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolvePromise() : reject(new Error(`${command} exited with code ${String(code)}`)));
  });
}

function isWithin(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Codex 自身可用 CODEX_HOME 重定位；其任务目录残留跟随该设置。 */
function resolveCodexHome(): string {
  const configured = process.env.CODEX_HOME?.trim();
  return resolve(configured && configured !== "" ? configured : join(homedir(), ".codex"));
}

function recordText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  return typeof record.message === "string" ? record.message : typeof record.error === "string" ? record.error : null;
}

function assistantText(events: HistoryEvent[]): string {
  const blocks: string[] = [];
  for (const { event } of events) {
    if (event.type !== "assistant/message" || typeof event.data !== "object" || event.data === null) continue;
    const message = (event.data as Record<string, unknown>).message;
    if (typeof message !== "object" || message === null) continue;
    const content = (message as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block === "object" && block !== null && (block as Record<string, unknown>).type === "text") {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string") blocks.push(text);
      }
    }
  }
  return blocks.join("\n");
}

/** Owns visible local Harness Web services and tasks submitted into their sessions. */
export class RunManager {
  private readonly services = new Map<string, ServiceRecord>();
  private readonly serviceByWorkspace = new Map<string, string>();
  private readonly starts = new Map<string, Promise<ServiceRecord>>();
  private readonly runs = new Map<string, RunRecord>();
  private readonly pendingArchives = new Map<string, RunRecord>();
  private readonly activeSessions = new Set<string>();
  private readonly workspaceOperations = new Map<string, Promise<unknown>>();
  private readonly sweptServices = new Set<string>();
  private readonly disposableRootsOverride: string[] | null;
  private readonly sweepMinAgeMs: number;
  private disposableRootCache: string[] | null = null;
  private readonly dataDirectory: string;
  private readonly allowedRoots: string[];
  private readonly startupTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly connectionSetup: ConnectionSetup;
  private readonly commandFactory: NonNullable<RunManagerOptions["commandFactory"]>;
  private readonly spawnProcess: NonNullable<RunManagerOptions["spawnProcess"]>;
  private readonly openBrowserImpl: NonNullable<RunManagerOptions["openBrowser"]>;
  private readonly dshHome: string;
  private readonly externalSessionMark: boolean;
  private readonly sessionMarkSource: string | null;

  public constructor(options: RunManagerOptions = {}) {
    this.dataDirectory = resolve(options.dataDirectory ?? resolveDataDirectory());
    this.allowedRoots = (options.allowedRoots ?? resolveAllowedRoots()).map((root) => resolve(root));
    this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? 400;
    this.commandFactory = options.commandFactory ?? ((input) => buildHarnessWebCommand(input));
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    this.openBrowserImpl = options.openBrowser ?? defaultOpenBrowser;
    this.dshHome = resolve(options.dshHome ?? resolveExternalDshHome());
    this.externalSessionMark = options.externalSessionMark ?? resolveExternalSessionMark();
    this.sessionMarkSource = options.sessionMarkSource === undefined ? resolveSessionMarkSource() : options.sessionMarkSource;
    this.disposableRootsOverride = options.disposableRoots === undefined ? null : options.disposableRoots.map((root) => resolve(root));
    this.sweepMinAgeMs = options.sweepMinAgeMs ?? SWEEP_MIN_AGE_MS;
    this.connectionSetup = new ConnectionSetup(this.dataDirectory, options.externalWebUrl);
  }

  /** Opens first-use setup only when no connection choice exists. */
  public async ensureConnection(requestInput?: SetupInputHandler, signal?: AbortSignal): Promise<SetupSnapshot> {
    return this.connectionSetup.open(false, requestInput, signal);
  }

  /** 重新打开客户端设置表单，已有活动运行时不切换连接。 */
  public async openSetup(requestInput?: SetupInputHandler, signal?: AbortSignal): Promise<SetupSnapshot> {
    if (this.activeSessions.size > 0) throw new Error("Finish active Harness runs before changing the connection.");
    return this.connectionSetup.open(true, requestInput, signal);
  }

  public async waitSetup(timeoutMs: number): Promise<SetupSnapshot> {
    return this.connectionSetup.wait(timeoutMs);
  }

  public async connectionStatus(): Promise<SetupSnapshot> {
    return this.connectionSetup.state();
  }

  /** 原生设置面板直接更新连接；当前进程有活动运行时禁止切换。 */
  public async updateConnectionSettings(changes: ConnectionSettingsUpdate, signal?: AbortSignal): Promise<SetupSnapshot> {
    if (this.activeSessions.size > 0) throw new Error("Finish active Harness runs before changing the connection.");
    return this.connectionSetup.updateSettings(changes, signal);
  }

  public async configuredExternalUrl(): Promise<string | undefined> {
    const choice = await this.connectionSetup.getChoice();
    return choice?.mode === "external" ? choice.url : undefined;
  }

  /** Starts or reuses the Harness Web service for an absolute workspace. */
  public async startService(input: StartServiceInput): Promise<ServiceSnapshot> {
    const workspace = await this.resolveWorkspace(input.workspace);
    const choice = await this.connectionSetup.getChoice();
    const sourceUrl = choice?.mode === "external" ? choice.url : null;
    const external = sourceUrl === null ? undefined : resolveExternalWebService({ DSH_MCP_WEB_URL: sourceUrl });
    let service = this.serviceForWorkspace(workspace);
    if (service !== undefined && service.sourceUrl !== sourceUrl) {
      const serviceId = service.serviceId;
      if ([...this.runs.values()].some((run) => run.serviceId === serviceId && run.status === "running")) {
        throw new Error("Finish active Harness runs before changing the connection.");
      }
      await this.terminate(service);
      service = undefined;
    }
    if (service === undefined) {
      const pending = this.starts.get(workspace) ?? (external === undefined
        ? this.launchService(workspace)
        : this.attachService(workspace, external, sourceUrl!));
      this.starts.set(workspace, pending);
      try {
        service = await pending;
      } finally {
        this.starts.delete(workspace);
      }
    }
    if (!this.sweptServices.has(service.serviceId)) {
      this.sweptServices.add(service.serviceId);
      // 每个服务扫描一次；后台执行，不延迟 startService。失败时从集合移除，下次连接重试。
      void this.sweepDisposableWorkspaces(service);
    }
    if ((input.openBrowser ?? false) && service.webUrl !== null) {
      try {
        await this.openBrowserImpl(service.sourceUrl ?? service.webUrl);
        service.browserOpened = true;
        service.browserError = null;
      } catch (error) {
        service.browserError = errorText(error);
      }
    }
    return this.serviceSnapshot(service);
  }

  /** Opens an already running service in the user's default browser. */
  public async openService(serviceId: string): Promise<ServiceSnapshot> {
    const service = this.requireService(serviceId);
    if (service.status !== "running" || service.webUrl === null) throw new Error("Harness Web service is not running.");
    try { await this.openBrowserImpl(service.sourceUrl ?? service.webUrl); }
    catch (error) { throw new Error(this.redactServiceText(service, errorText(error))); }
    service.browserOpened = true;
    service.browserError = null;
    return this.serviceSnapshot(service);
  }

  /** Lists services tracked by the current MCP server. */
  public listServices(): ServiceSnapshot[] {
    return [...this.services.values()].map((service) => this.serviceSnapshot(service));
  }

  /** Stops one Web service and its active sessions. */
  public async stopService(serviceId: string): Promise<ServiceSnapshot> {
    const service = this.requireService(serviceId);
    if (service.status === "running" || service.status === "starting") {
      for (const run of this.runs.values()) {
        if (run.serviceId === serviceId && run.status === "running") await this.cancel(run.runId);
      }
      await this.terminate(service);
    }
    return this.serviceSnapshot(service);
  }

  /** Starts or continues a Web session and submits the task through Harness RPC. */
  public async start(input: StartRunInput): Promise<RunSnapshot> {
    const task = input.task.trim();
    if (!task) throw new Error("task must not be empty.");
    if (task.length > 100_000) throw new Error("task exceeds the 100,000 character limit.");
    const serviceSnapshot = await this.startService({ workspace: input.workspace, openBrowser: false });
    if (serviceSnapshot.webUrl === null) throw new Error("Harness Web service did not provide a URL.");
    const service = this.requireService(serviceSnapshot.serviceId);
    const run = await this.withWorkspaceLock(service.serviceId, () => this.createRun(service, input, task));
    return this.refresh(run);
  }

  private async createRun(service: ServiceRecord, input: StartRunInput, task: string): Promise<RunRecord> {
    if (service.webUrl === null) throw new Error("Harness Web service did not provide a URL.");
    const workspaceResult = await this.rpc<{ workspace: { workspaceId: string }; created: boolean }>(service, "workspace/create", {
      request: { path: service.workspace },
    });
    const requestedSessionId = input.sessionId?.trim();
    let sessionId: string;
    let startEventSeq = -1;
    const requestId = randomUUID();
    const localDelete = await localDeleteEnabled(this.dataDirectory);
    if (requestedSessionId === undefined || requestedSessionId === "") {
      const freshId = localDelete ? "session-" + randomUUID() : undefined;
      // Web 创建接口不返回释放写锁的句柄。由配套模块持有新会话，Web 负责提交任务。
      if (freshId) {
        const created = await localSession(this.dataDirectory, {
          sessionId: freshId, requestId, workspaceId: workspaceResult.workspace.workspaceId,
        });
        if (created.created !== true) throw new Error(created.error ?? "Local session creation failed");
        sessionId = freshId;
      } else {
        const session = await this.rpc<{ sessionId: string }>(service, "session/create", {
          request: { workspaceId: workspaceResult.workspace.workspaceId },
        });
        sessionId = session.sessionId;
      }
    } else {
      const list = await this.rpc<{ items: SessionSummary[] }>(service, "session/list", { _request: {} });
      const summary = list.items.find((item) => item.sessionId === requestedSessionId);
      if (summary === undefined) throw new Error(`Unknown sessionId for this workspace: ${requestedSessionId}`);
      if (summary.running) throw new Error(`Harness session is still running: ${requestedSessionId}`);
      sessionId = requestedSessionId;
      startEventSeq = summary.projections?.asOfSeq ?? -1;
      this.pendingArchives.delete(sessionId);
      // 复用的会话可能已被上次运行归档；先取消归档，否则 DSH 的归档门会静默拒绝模型步。
      try {
        await this.rpc(service, "workspace/unarchiveSession", { request: { sessionId } });
      } catch {
        // 旧版 DSH 缺少该接口时保持原行为；未归档的 id 幂等无写入。
      }
    }
    const activeSessionKey = `${service.serviceId}:${sessionId}`;
    if (this.activeSessions.has(activeSessionKey)) throw new Error(`Harness session already has an active MCP run: ${sessionId}`);
    this.activeSessions.add(activeSessionKey);
    try {
      await this.rpc<{ accepted: true }>(service, "session/prompt", {
        request: {
          requestId,
          sessionId,
          mode: "queue",
          content: [{ type: "text", text: task }],
        },
      });
    } catch (error) {
      this.activeSessions.delete(activeSessionKey);
      if (localDelete && !requestedSessionId) {
        await localSession(this.dataDirectory, {sessionId, requestId, workspaceId:null}).catch(() => {});
      }
      throw error;
    }
    if (input.openBrowser ?? false) {
      try {
        await this.openService(service.serviceId);
      } catch (error) {
        service.browserError = errorText(error);
      }
    }
    const run: RunRecord = {
      runId: randomUUID(),
      serviceId: service.serviceId,
      workspaceId: workspaceResult.workspace.workspaceId,
      sessionId,
      sessionReused: requestedSessionId !== undefined && requestedSessionId !== "",
      startEventSeq,
      requestId, localDelete, sessionDeleted: false, deleteError: null,
      task,
      workspace: service.workspace,
      webUrl: service.apiUrl ?? service.webUrl,
      status: "running",
      cancelRequested: false,
      startedAt: new Date(),
      finishedAt: null,
      assistantText: "",
      lastEventSeq: startEventSeq,
      error: null,
      sessionArchived: false,
      archiveError: null,
    };
    this.runs.set(run.runId, run);
    // 宿主会独立清理会话。调用方延迟取结果时先在本进程保存终态。
    if (localDelete && !run.sessionReused) {
      const collect = async () => {
        if (run.status !== "running" || service.status !== "running") return;
        await this.refresh(run).catch(() => {});
        if (run.status === "running") setTimeout(collect, this.pollIntervalMs * 30).unref();
      };
      setTimeout(collect, this.pollIntervalMs * 30).unref();
    }
    if (!run.sessionReused) void this.prefixSessionTitle(service, sessionId);
    return run;
  }

  /** Lists runs and refreshes their observable Web session state. */
  public async list(): Promise<RunSnapshot[]> {
    return Promise.all([...this.runs.values()].map(async (run) => this.refresh(run)));
  }

  /** Reads a run from the same Web session shown to the user. */
  public async get(runId: string): Promise<RunSnapshot> {
    return this.refresh(this.requireRun(runId));
  }

  /** Polls the Web session for up to 30 seconds. */
  public async wait(runId: string, timeoutMs: number): Promise<RunSnapshot> {
    const run = this.requireRun(runId);
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 30_000);
    let snapshot = await this.refresh(run);
    while (snapshot.status === "running" && Date.now() < deadline) {
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now()))));
      snapshot = await this.refresh(run);
    }
    return snapshot;
  }

  /** Cancels the Harness agent turn without stopping the visible Web service. */
  public async cancel(runId: string): Promise<RunSnapshot> {
    const run = this.requireRun(runId);
    if (run.status === "running") {
      run.cancelRequested = true;
      const service = this.requireService(run.serviceId);
      await this.rpc<{ accepted: true }>(service, "session/cancel", { request: { sessionId: run.sessionId } });
    }
    return this.refresh(run);
  }

  /** Stops all Web services before the MCP server exits. */
  public async close(): Promise<void> {
    this.pendingArchives.clear();
    await this.connectionSetup.close();
    await Promise.all([...this.services.values()].map(async (service) => {
      if (service.status === "running" || service.status === "starting") await this.terminate(service);
    }));
  }

  private async attachService(workspace: string, external: ExternalWebService, sourceUrl: string): Promise<ServiceRecord> {
    const cookie = await authenticateExternalWebService(external);

    const service: ServiceRecord = {
      serviceId: randomUUID(),
      workspace,
      status: "running",
      webUrl: external.webUrl,
      apiUrl: external.webUrl,
      browserOpened: false,
      browserError: null,
      sessionMark: false,
      startedAt: new Date(),
      stoppedAt: null,
      child: null,
      cookie,
      sourceUrl,
      log: `Attached to existing Harness Web service at ${external.webUrl}.`,
    };
    this.services.set(service.serviceId, service);
    this.serviceByWorkspace.set(workspace, service.serviceId);
    if (this.externalSessionMark) service.sessionMark = await this.enableExternalSessionMark(service);
    return service;
  }

  private async launchService(workspace: string): Promise<ServiceRecord> {
    const serviceId = randomUUID();
    const workspaceKey = createHash("sha256").update(workspace).digest("hex").slice(0, 24);
    const serviceHome = join(this.dataDirectory, "services", workspaceKey);
    await mkdir(serviceHome, { recursive: true, mode: 0o700 });
    const mark = await this.prepareSessionMark(serviceHome);
    if (mark !== null) await installHomePatch(serviceHome, mark.entryPath);
    const command = this.commandFactory({ workspace, serviceHome });
    const child = this.spawnProcess(command);
    const service: ServiceRecord = {
      serviceId,
      workspace,
      status: "starting",
      webUrl: null,
      apiUrl: null,
      browserOpened: false,
      browserError: null,
      sessionMark: false,
      startedAt: new Date(),
      stoppedAt: null,
      child,
      cookie: null,
      sourceUrl: null,
      log: "",
    };
    this.services.set(serviceId, service);
    this.serviceByWorkspace.set(workspace, serviceId);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const ready = new Promise<void>((resolveReady, reject) => {
      const timer = setTimeout(() => reject(new Error(`Harness Web service did not become ready within ${String(this.startupTimeoutMs)}ms.`)), this.startupTimeoutMs);
      const onChunk = (chunk: string): void => {
        service.log = `${service.log}${chunk}`.slice(-MAX_LOG_CHARACTERS);
        const url = READY_PATTERN.exec(service.log)?.[1];
        if (url !== undefined && service.status === "starting") {
          clearTimeout(timer);
          service.webUrl = url;
          service.status = "running";
          resolveReady();
        }
      };
      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
      child.once("error", (error) => {
        clearTimeout(timer);
        service.status = "failed";
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        service.stoppedAt = new Date();
        if (service.status === "starting") {
          service.status = "failed";
          reject(new Error(`Harness Web service exited before readiness (code ${String(code)}, signal ${String(signal)}). ${this.redactServiceText(service, service.log)}`));
        } else if (service.status === "running") {
          service.status = code === 0 ? "stopped" : "failed";
        }
      });
    });
    try {
      await ready;
      const external = resolveExternalWebService({ DSH_MCP_WEB_URL: service.webUrl ?? "" });
      if (external === undefined) throw new Error("Harness Web service did not provide a URL.");
      service.cookie = await authenticateExternalWebService(external);
      service.apiUrl = external.webUrl;
      if (mark !== null) service.sessionMark = await this.waitForSessionMark(service, 1_500);
      return service;
    } catch (error) {
      this.serviceByWorkspace.delete(workspace);
      if (child.exitCode === null) await this.terminate(service);
      service.status = "failed";
      throw error;
    }
  }

  private refresh(run: RunRecord): Promise<RunSnapshot> {
    return this.withWorkspaceLock(run.serviceId, () => this.refreshUnlocked(run));
  }

  private async refreshUnlocked(run: RunRecord): Promise<RunSnapshot> {
    if (run.status !== "running") return this.runSnapshot(run);
    const service = this.requireService(run.serviceId);
    if (service.status !== "running") {
      run.status = "failed";
      run.error = "Harness Web service stopped before the task completed.";
      run.finishedAt = new Date();
      this.releaseSession(run);
      return this.runSnapshot(run);
    }
    try {
      const list = await this.rpc<{ items: SessionSummary[] }>(service, "session/list", { _request: {} });
      const summary = list.items.find((item) => item.sessionId === run.sessionId);
      if (summary === undefined && run.localDelete && !run.sessionReused) {
        run.status = "failed";
        run.finishedAt = new Date();
        run.error = "Session disappeared before the result could be collected.";
        this.releaseSession(run);
        return this.runSnapshot(run);
      }
      if (summary === undefined) throw new Error(`Harness session disappeared: ${run.sessionId}`);
      const page = await this.rpc<{ records: HistoryEvent[] }>(service, service.historyMethod ?? "session/events", {
        request: {
          address: { kind: "session", sessionId: run.sessionId },
          throughSeq: summary.projections?.asOfSeq ?? -1,
          maxMessages: 50,
        },
      });
      const events = page.records.filter((entry) => entry.event.seq > run.startEventSeq);
      run.lastEventSeq = events.reduce((highest, entry) => Math.max(highest, entry.event.seq), run.lastEventSeq);
      run.assistantText = assistantText(events);
      const agentError = [...events].reverse().find((entry) => entry.event.type === "agent/error");
      // DSH 0.4 只在实时通道发 agent/error，持久化历史通过 turn/end 记录结果。
      const turnEnded = [...events].reverse().find((entry) => entry.event.type === "turn/end");
      const reason = (turnEnded?.event.data as { reason?: { kind?: string; error?: unknown } } | null)?.reason;
      const failure = reason?.kind === "interrupted" ? "DeepSeek Harness session interrupted."
        : reason?.kind === "blocked" ? "DeepSeek Harness blocked the task."
        : reason?.kind === "max-tokens" ? "DeepSeek Harness reached the output token limit."
        : null;
      if (agentError !== undefined || (!summary.running && (reason?.kind === "error" || failure !== null))) {
        run.status = "failed";
        run.error = failure ?? recordText(reason?.error ?? agentError?.event.data) ?? "DeepSeek Harness reported an agent error.";
        run.finishedAt = new Date();
      } else if ((run.cancelRequested || reason?.kind === "aborted") && !summary.running) {
        run.status = "cancelled";
        run.finishedAt = new Date();
      } else if (turnEnded && !summary.running) {
        run.status = "succeeded";
        run.finishedAt = new Date();
      }
      if (run.status === "succeeded" || run.status === "cancelled" || run.status === "failed") {
        const choice = await this.connectionSetup.getChoice();
        if (reason?.kind !== "interrupted" && (run.localDelete || choice?.autoArchiveSuccessfulRuns)) {
          const active = await this.finishSession(service, run);
          if (active) {
            this.pendingArchives.set(run.sessionId, run);
            void this.retryArchive(service, run, active);
          }
        }
      }
      if (run.status !== "running") this.releaseSession(run);
    } catch (error) {
      run.error = errorText(error);
    }
    return this.runSnapshot(run);
  }

  private async finishSession(service: ServiceRecord, run: RunRecord): Promise<string[] | undefined> {
    if (run.localDelete) {
      if (run.sessionReused) return;
      try {
        const result = await localSession(this.dataDirectory, { sessionId: run.sessionId, requestId: run.requestId });
        run.sessionDeleted = result.deleted === true;
        run.deleteError = result.error ?? (run.sessionDeleted ? null : "Session retained");
        if (!run.sessionDeleted && result.children?.length) return result.children;
        if (run.sessionDeleted) await this.cleanEmptyWorkspace(service, run);
      } catch (err) {
        run.deleteError = errorText(err);
      }
      return;
    }
    try {
      await this.rpc(service, "workspace/archiveSession", { request: { sessionId: run.sessionId } });
      run.sessionArchived = true;
      run.archiveError = null;
      try {
        await this.cleanEmptyWorkspace(service, run);
      } catch (error) {
        run.archiveError = `Workspace cleanup failed: ${errorText(error)}`;
      }
    } catch (error) {
      run.archiveError = errorText(error);
      if (error instanceof ActiveSubagentsError) return error.ids;
    }
    return undefined;
  }

  // 子代理停止后还会唤醒父会话。等通知轮结束，避免在两轮之间归档而阻止唤醒。
  private async retryArchive(service: ServiceRecord, run: RunRecord, children: string[]): Promise<void> {
    const { sessionId } = run;
    const pending = () => this.pendingArchives.get(sessionId) === run && service.status === "running";
    const deadline = Date.now() + 2 * 60 * 60_000;
    let cursor = run.lastEventSeq;
    let delay = this.pollIntervalMs * 10;
    try {
      while (pending() && Date.now() < deadline) {
        await new Promise<void>((done) => setTimeout(done, delay).unref());
        delay = Math.min(delay * 2, 30_000);
        if (!pending()) return;
        const list = await this.rpc<{ items: SessionSummary[] }>(service, "session/list", { _request: {} });
        const summary = list.items.find((item) => item.sessionId === sessionId);
        if (!summary) return;
        const throughSeq = summary.projections?.asOfSeq ?? -1;
        if (summary.running || throughSeq <= cursor) continue;
        const page = await this.rpc<{ records: HistoryEvent[] }>(service, service.historyMethod ?? "session/events", {
          request: { address: { kind: "session", sessionId }, throughSeq, maxMessages: 50 },
        });
        const events = page.records.map(({ event }) => event).filter((event) => event.seq > cursor);
        // 历史缺页或其他用户接手时，旧任务不再有权归档。
        if (events.length !== throughSeq - cursor ||
            events.some((event, index) => event.seq !== cursor + index + 1)) return;
        // DSH 报告所有活动后代，但只有直接子代理会通知当前会话。
        const direct = children.filter((id) => {
          const parent = list.items.find((item) => item.sessionId === id)?.parentSessionId;
          return !parent || parent === sessionId;
        });
        if (!direct.length) return;
        const remaining = new Set(direct);
        let ended = false;
        for (const event of events) {
          if (event.type === "turn/end") ended = true;
          if (event.type === "turn/start") ended = false;
          if (event.type !== "user/message") continue;
          const source = (event.data as { source?: { kind: string; senderSessionId?: string } } | null)?.source;
          if (source && ["time-context", "runtime-context", "agent-instructions", "skill-catalog"].includes(source.kind)) continue;
          if (!source?.senderSessionId || !children.includes(source.senderSessionId)) return;
          if (source.kind === "subagent-settled") remaining.delete(source.senderSessionId);
          else if (source.kind !== "agent-message") return;
          ended = false;
        }
        if (!ended || remaining.size) continue;
        const next = await this.withWorkspaceLock(service.serviceId, async () => {
          if (!pending() || (!run.localDelete && !(await this.connectionSetup.getChoice())?.autoArchiveSuccessfulRuns)) return;
          // 排队等锁期间，其他客户端也可能已提交下一轮。
          const latest = await this.rpc<{ items: SessionSummary[] }>(service, "session/list", { _request: {} });
          const current = latest.items.find((item) => item.sessionId === sessionId);
          if (!pending() || !current || current.running || current.projections?.asOfSeq !== throughSeq) return;
          const values = current.projections.values;
          if (values?.userQuestions?.active?.length || Object.values(values?.inbox ?? {}).some((queue) => queue.length)) return;
          return this.finishSession(service, run);
        });
        if (!next) return;
        // 同一个子代理可以再次启动，之前的通知不能抵扣新一轮。
        cursor = throughSeq;
        children = next;
      }
    } catch (error) {
      if (run.localDelete) run.deleteError = errorText(error);
      else run.archiveError = errorText(error);
    } finally {
      if (this.pendingArchives.get(sessionId) === run) this.pendingArchives.delete(sessionId);
      if (run.localDelete && !run.sessionDeleted) {
        await localSession(this.dataDirectory, {sessionId, requestId:run.requestId, workspaceId:null}).catch(() => {});
      }
    }
  }

  // 创建会话与清理共用队列，避免检查为空后本插件又向该工作区创建会话。
  private async withWorkspaceLock<T>(serviceId: string, operation: () => Promise<T>): Promise<T> {
    const pending = (this.workspaceOperations.get(serviceId) ?? Promise.resolve()).catch(() => undefined).then(operation);
    this.workspaceOperations.set(serviceId, pending);
    try {
      return await pending;
    } finally {
      if (this.workspaceOperations.get(serviceId) === pending) this.workspaceOperations.delete(serviceId);
    }
  }

  /**
   * 归档后按「一次性路径 + 无活动会话」判定是否删除工作区登记；不再依赖本进程
   * 是否创建过该工作区，跨进程遗留与历史残留同样会被清理。只移除登记，磁盘
   * 目录、文件与会话历史始终保留。
   */
  private async cleanEmptyWorkspace(service: ServiceRecord, run: RunRecord): Promise<void> {
    if ([...this.runs.values()].some((other) => other.serviceId === run.serviceId && other.workspaceId === run.workspaceId && other.status === "running")) return;
    if (!await this.isDisposableWorkspacePath(run.workspace)) return;
    const baseline = await this.workspaceBaseline(service);
    const workspace = baseline.items.find((item) => item.workspaceId === run.workspaceId);
    if (workspace === undefined) return;
    const sessions = await this.rpc<{ items: SessionSummary[] }>(service, "session/list", { _request: {} });
    for (const sessionId of workspace.sessionIds) {
      if (sessions.items.some((session) => session.sessionId === sessionId && session.running)) return;
      // 未归档且仍存在的会话挡住清理（例如空白会话或未归档的人工会话）；已删除的会话不挡。
      if (!baseline.archivedSessionIds.includes(sessionId) && sessions.items.some((session) => session.sessionId === sessionId)) return;
    }
    // shortcut: DSH 没有原子的“空时删除”接口；其他客户端并发创建时仍可能移出分组，文件和历史始终保留。
    await this.rpc(service, "workspace/delete", { request: { workspaceId: run.workspaceId } });
  }

  /** 一次性目录：系统临时目录与 Codex 任务目录；测试可通过 disposableRoots 注入。 */
  private async disposableWorkspaceRoots(): Promise<string[]> {
    if (this.disposableRootsOverride !== null) {
      // 注入根也按真实路径比较，否则符号链接根会静默永不匹配。
      if (this.disposableRootCache === null) {
        const roots: string[] = [];
        for (const root of this.disposableRootsOverride) {
          try { roots.push(await realpath(root)); }
          catch { roots.push(root); }
        }
        this.disposableRootCache = roots;
      }
      return this.disposableRootCache;
    }
    if (this.disposableRootCache === null) {
      const roots: string[] = [];
      for (const candidate of [tmpdir(), "/tmp", join(resolveCodexHome(), "tmp")]) {
        try { roots.push(await realpath(candidate)); } catch { /* 不存在的候选根忽略。 */ }
      }
      this.disposableRootCache = roots;
    }
    return this.disposableRootCache;
  }

  /** 工作区路径落在一次性目录（含仓库 .worktrees）内时，其登记可在归档后清理。 */
  private async isDisposableWorkspacePath(workspace: string): Promise<boolean> {
    if (workspace.includes("/.worktrees/")) return true;
    if (process.platform === "win32" && workspace.includes("\\.worktrees\\")) return true;
    const roots = await this.disposableWorkspaceRoots();
    return roots.some((root) => isWithin(root, workspace));
  }

  /**
   * 连接服务后扫描一次注册表，清理一次性路径下所有会话均已归档（或已删除）
   * 且无运行中会话的残留登记。走 workspace 锁串行化，避免与本进程 createRun
   * 的“登记尚无会话”窗口竞态；自动归档开关关闭时不扫描。
   */
  private async sweepDisposableWorkspaces(service: ServiceRecord): Promise<void> {
    await this.withWorkspaceLock(service.serviceId, () => this.sweepDisposableWorkspacesUnlocked(service));
  }

  private async sweepDisposableWorkspacesUnlocked(service: ServiceRecord): Promise<void> {
    const choice = await this.connectionSetup.getChoice();
    if (choice?.autoArchiveSuccessfulRuns !== true) return;
    try {
      const baseline = await this.workspaceBaseline(service);
      const sessions = await this.rpc<{ items: SessionSummary[] }>(service, "session/list", { _request: {} });
      const runningIds = new Set(sessions.items.filter((session) => session.running).map((session) => session.sessionId));
      const liveIds = new Set(sessions.items.map((session) => session.sessionId));
      let failures = 0;
      for (const workspace of baseline.items) {
        try {
          // 每次判定前重算占用路径，缩小与并发 start 的竞态窗口。
          const busyPaths = new Set([...this.services.values()].map((entry) => entry.workspace));
          for (const run of this.runs.values()) {
            if (run.status === "running") busyPaths.add(run.workspace);
          }
          if (workspace.path === undefined || busyPaths.has(workspace.path) || !await this.isDisposableWorkspacePath(workspace.path)) continue;
          if (workspace.sessionIds.length === 0) {
            // 空登记只清理足够旧的：跳过刚 create 的窗口，降低跨进程竞态概率。
            const createdAt = Date.parse(workspace.createdAt ?? "");
            if (!Number.isFinite(createdAt) || Date.now() - createdAt < this.sweepMinAgeMs) continue;
          }
          if (workspace.sessionIds.some((sessionId) => runningIds.has(sessionId))) continue;
          if (workspace.sessionIds.some((sessionId) => !baseline.archivedSessionIds.includes(sessionId) && liveIds.has(sessionId))) continue;
          await this.rpc(service, "workspace/delete", { request: { workspaceId: workspace.workspaceId } });
        } catch {
          // 单个工作区失败不影响其余；整轮结束若有过失败，允许下次连接重试。
          failures += 1;
        }
      }
      if (failures > 0) this.sweptServices.delete(service.serviceId);
    } catch {
      // baseline 或会话列表读取失败：下次连接重试。
      this.sweptServices.delete(service.serviceId);
    }
  }

  /** 读取工作区流的第一份完整状态后取消订阅，保留 Cookie 认证。 */
  private workspaceBaseline(service: ServiceRecord): Promise<WorkspaceBaseline> {
    if (service.apiUrl === null) throw new Error("Harness Web service has no URL.");
    const url = new URL("/api/remote.mux", service.apiUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return new Promise((resolvePromise, reject) => {
      const socket = new WebSocket(url, {
        headers: service.cookie === null ? {} : { cookie: service.cookie },
        handshakeTimeout: 15_000,
        perMessageDeflate: false,
      });
      const streamId = `mcp-${randomUUID()}`;
      let settled = false;
      const timeout = setTimeout(() => finish(new Error("workspace/follow timed out.")), 15_000);
      const finish = (error: Error | null, baseline?: WorkspaceBaseline): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "cancel", streamId }), () => socket.terminate());
        } else {
          socket.terminate();
        }
        if (error !== null) reject(error);
        else resolvePromise(baseline!);
      };
      socket.on("open", () => socket.send(JSON.stringify({ type: "open", streamId, endpoint: "workspace/follow", payload: { args: {} } })));
      socket.on("message", (data) => {
        try {
          const message = JSON.parse(data.toString()) as { type: string; streamId: string; value?: { type: string; value: WorkspaceBaseline }; error?: { message: string } };
          if (message.streamId !== streamId) return;
          if (message.type === "error") throw new Error(`workspace/follow failed: ${message.error?.message ?? "unknown error"}`);
          if (message.type !== "item" || message.value?.type !== "baseline") throw new Error("workspace/follow did not provide a baseline.");
          const baseline = message.value.value;
          if (!Array.isArray(baseline.items) || !Array.isArray(baseline.archivedSessionIds) ||
              !baseline.archivedSessionIds.every((id) => typeof id === "string") ||
              !baseline.items.every((item) => typeof item.workspaceId === "string" && Array.isArray(item.sessionIds) && item.sessionIds.every((id) => typeof id === "string")
                && (item.path === undefined || typeof item.path === "string")
                && (item.createdAt === undefined || typeof item.createdAt === "string"))) {
            throw new Error("workspace/follow returned an invalid baseline.");
          }
          finish(null, baseline);
        } catch (error) {
          finish(new Error(errorText(error)));
        }
      });
      socket.on("error", (error) => finish(new Error(`workspace/follow failed: ${errorText(error)}`)));
      socket.on("close", () => finish(new Error("workspace/follow closed before its baseline.")));
    });
  }

  /** Prepares the companion package inside the DSH home that will load it. */
  private async prepareSessionMark(home: string): Promise<SessionMarkFiles | null> {
    if (this.sessionMarkSource === null) return null;
    return installSessionMarkFiles(this.sessionMarkSource, home);
  }

  /**
   * Installs the shared browser plugin into an existing DSH home and waits for
   * its live reload. Any refusal or timeout falls back to the visible prefix.
   */
  private async enableExternalSessionMark(service: ServiceRecord): Promise<boolean> {
    if (service.webUrl === null) return false;
    try {
      const support = await readSessionMarkSupport(service.webUrl, service.cookie);
      if (support === null || support.version === null || !supportsSessionMark(support.version)) return false;
      if (support.loaded) return true;
      const files = await this.prepareSessionMark(this.dshHome);
      if (files === null) return false;
      if (!await installHomePatch(this.dshHome, files.entryPath)) return false;
      return await this.waitForSessionMark(service);
    } catch {
      return false;
    }
  }

  /** Waits for the companion plugin to appear in the DSH boot graph. */
  private async waitForSessionMark(service: ServiceRecord, timeoutMs = 8_000): Promise<boolean> {
    if (service.webUrl === null) return false;
    try {
      return await detectSessionMark(service.webUrl, service.cookie, timeoutMs);
    } catch {
      return false;
    }
  }

  private async prefixSessionTitle(service: ServiceRecord, sessionId: string): Promise<void> {
    const deadline = Date.now() + TITLE_WAIT_MS;
    let fallback: string | undefined;
    let providerStarted = false;
    let turnEnded = false;
    while (service.status === "running" && Date.now() < deadline) {
      try {
        const list = await this.rpc<{ items: SessionSummary[] }>(service, "session/list", { _request: {} });
        const summary = list.items.find((item) => item.sessionId === sessionId);
        if (summary === undefined) return;
        const page = await this.rpc<{ records: HistoryEvent[] }>(service, service.historyMethod ?? "session/events", {
          request: { address: { kind: "session", sessionId }, throughSeq: summary.projections?.asOfSeq ?? -1, maxMessages: 50 },
        });
        for (const { event } of page.records) {
          if (event.type === "session/title-llm-request") providerStarted = true;
          if (event.type === "turn/end") turnEnded = true;
          if (event.type === "session/title" && typeof event.data === "object" && event.data !== null) {
            const { title, source } = event.data as { title?: unknown; source?: { kind?: string } };
            if (typeof title === "string" && source?.kind === "provider") {
              await this.renameTitle(service, sessionId, title);
              return;
            }
            if (typeof title === "string" && source?.kind === "fallback") fallback = title;
          }
        }
        if (fallback !== undefined && turnEnded && !providerStarted) break;
      } catch {
        // 标题更新失败不应中断智能体任务；下一轮会重试。
      }
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1_000));
    }
    if (fallback !== undefined && service.status === "running") {
      try {
        await this.renameTitle(service, sessionId, fallback);
      } catch {
        // 重命名失败时保留 DSH 原标题。
      }
    }
  }

  /**
   * Renames a Session with the icon marker, then verifies DSH kept it. A future
   * title sanitizer may strip the invisible marker; the visible prefix keeps
   * the provenance instead of leaving the Session unmarked.
   */
  private async renameTitle(service: ServiceRecord, sessionId: string, title: string): Promise<void> {
    const renamed = await this.rpc<{ title?: string }>(service, "session/rename", {
      request: { sessionId, title: sessionTitle(service.sessionMark, title) },
    });
    if (!service.sessionMark) return;
    if (typeof renamed.title !== "string" || renamed.title.startsWith(SESSION_MARK_TITLE)) return;
    service.sessionMark = false;
    await this.rpc(service, "session/rename", { request: { sessionId, title: sessionTitle(false, title) } });
  }

  private async rpc<T>(service: ServiceRecord, method: string, args: Record<string, unknown>, allowFallback = true): Promise<T> {
    if (service.apiUrl === null) throw new Error("Harness Web service has no URL.");
    const response = await fetch(`${service.apiUrl}/api/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(service.cookie === null ? {} : { cookie: service.cookie }),
      },
      body: JSON.stringify({ type: "client-request", rpcId: `mcp-${randomUUID()}`, method, payload: { args } }),
      signal: AbortSignal.timeout(15_000),
    });
    // DSH 0.4 将 page 更名为 events。只在路由不存在时回退，避免掩盖鉴权或服务错误。
    if (allowFallback && response.status === 404 && (method === "session/events" || method === "session/page")) {
      await response.body?.cancel();
      return this.rpc<T>(service, method === "session/events" ? "session/page" : "session/events", args, false);
    }
    if (!response.ok) throw new Error(`${method} failed over HTTP ${String(response.status)}: ${this.redactServiceText(service, await response.text())}`);
    const body = await response.json() as RpcEnvelope<T>;
    if (!body.result.ok) {
      const { code, message, details } = body.result.error;
      const text = this.redactServiceText(service, `${method} failed: ${code}: ${message}`);
      if (method === "workspace/archiveSession" && code === "workspace/session-active") {
        const activity = details?.activity;
        if (activity?.length && activity.every((item) => item.kind === "subagent")) {
          const ids = activity.flatMap((item) => item.items?.map((child) => child.id) ?? []);
          if (ids.length && ids.every((id) => typeof id === "string" && id)) throw new ActiveSubagentsError(text, ids);
        }
      }
      throw new Error(text);
    }
    if (method === "session/page" || method === "session/events") service.historyMethod = method;
    return body.result.value;
  }

  private async resolveWorkspace(input: string): Promise<string> {
    if (!isAbsolute(input)) throw new Error("workspace must be an absolute path.");
    const workspace = await realpath(input);
    if (!(await stat(workspace)).isDirectory()) throw new Error("workspace must point to a directory.");
    if (this.allowedRoots.length > 0) {
      const roots = await Promise.all(this.allowedRoots.map(async (root) => realpath(root)));
      if (!roots.some((root) => isWithin(root, workspace))) throw new Error("workspace is outside DSH_MCP_WORKSPACE_ROOTS.");
    }
    return workspace;
  }

  private serviceForWorkspace(workspace: string): ServiceRecord | undefined {
    const id = this.serviceByWorkspace.get(workspace);
    const service = id === undefined ? undefined : this.services.get(id);
    return service?.status === "running" && service.apiUrl !== null ? service : undefined;
  }

  private requireService(serviceId: string): ServiceRecord {
    const service = this.services.get(serviceId);
    if (service === undefined) throw new Error(`Unknown serviceId: ${serviceId}`);
    return service;
  }

  private requireRun(runId: string): RunRecord {
    const run = this.runs.get(runId);
    if (run === undefined) throw new Error(`Unknown runId: ${runId}`);
    return run;
  }

  private releaseSession(run: RunRecord): void {
    this.activeSessions.delete(`${run.serviceId}:${run.sessionId}`);
  }

  private async terminate(service: ServiceRecord): Promise<void> {
    const child = service.child;
    if (child === null) {
      service.status = "stopped";
      service.stoppedAt = new Date();
      this.serviceByWorkspace.delete(service.workspace);
      return;
    }
    if (child.exitCode !== null) return;
    const closed = new Promise<void>((resolveClose) => child.once("close", () => resolveClose()));
    if (process.platform !== "win32" && child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    } else {
      child.kill("SIGTERM");
    }
    await Promise.race([closed, new Promise<void>((resolveWait) => setTimeout(resolveWait, CANCEL_GRACE_MS))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    service.status = "stopped";
    service.stoppedAt = new Date();
    this.serviceByWorkspace.delete(service.workspace);
  }

  private serviceSnapshot(service: ServiceRecord): ServiceSnapshot {
    return {
      serviceId: service.serviceId,
      workspace: service.workspace,
      status: service.status,
      webUrl: service.apiUrl,
      browserOpened: service.browserOpened,
      browserError: service.browserError === null ? null : this.redactServiceText(service, service.browserError),
      startedAt: service.startedAt.toISOString(),
      stoppedAt: service.stoppedAt?.toISOString() ?? null,
      processId: service.child?.pid ?? null,
      logTail: this.redactServiceText(service, service.log).slice(-4_000),
    };
  }

  // 原始启动 URL 用于浏览器登录；模型可见的日志和错误必须去掉认证 Token。
  private redactServiceText(service: ServiceRecord, text: string): string {
    let safe = text.replace(/([?&]token=)[^\s&#"'<>]*/g, "$1[redacted]");
    const url = service.sourceUrl ?? service.webUrl;
    if (url !== null) {
      try {
        const token = new URL(url).searchParams.get("token");
        if (token) safe = safe.replaceAll(token, "[redacted]").replaceAll(encodeURIComponent(token), "[redacted]");
      } catch { /* 未验证的启动输出仍由上面的查询参数脱敏处理。 */ }
    }
    return safe;
  }

  private runSnapshot(run: RunRecord): RunSnapshot {
    return {
      runId: run.runId,
      serviceId: run.serviceId,
      sessionId: run.sessionId,
      sessionReused: run.sessionReused,
      task: run.task,
      workspace: run.workspace,
      webUrl: run.webUrl,
      status: run.status,
      cancelRequested: run.cancelRequested,
      startedAt: run.startedAt.toISOString(),
      finishedAt: run.finishedAt?.toISOString() ?? null,
      assistantText: run.assistantText,
      lastEventSeq: run.lastEventSeq,
      error: run.error === null ? null : this.redactServiceText(this.requireService(run.serviceId), run.error),
      sessionDeleted: run.sessionDeleted,
      deleteError: run.deleteError === null ? null : this.redactServiceText(this.requireService(run.serviceId), run.deleteError),
      sessionArchived: run.sessionArchived,
      archiveError: run.archiveError === null ? null : this.redactServiceText(this.requireService(run.serviceId), run.archiveError),
    };
  }
}
