import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { RunManager } from "../src/run-manager.js";
import type { HarnessCommand } from "../src/runtime.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-harness.mjs");

interface WorkspaceBaseline {
  items: Array<{ workspaceId: string; path: string; sessionIds: string[] }>;
  archivedSessionIds: string[];
}

async function rpc<T>(webUrl: string, method: string, args: object): Promise<T> {
  const response = await fetch(`${webUrl}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method, payload: { args } }),
  });
  const body = await response.json() as { result: { ok: boolean; value: T; error?: { message: string } } };
  if (!body.result.ok) throw new Error(body.result.error?.message ?? "RPC failed");
  return body.result.value;
}

async function workspaceBaseline(webUrl: string, cookie?: string): Promise<WorkspaceBaseline> {
  const streamId = randomUUID();
  const url = new URL("/api/remote.mux", webUrl);
  url.protocol = "ws:";
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, cookie ? { headers: { cookie } } : {});
    const timer = setTimeout(() => { socket.terminate(); reject(new Error("workspace baseline timed out")); }, 1_000);
    socket.on("error", reject);
    socket.on("close", () => clearTimeout(timer));
    socket.on("open", () => socket.send(JSON.stringify({ type: "open", streamId, endpoint: "workspace/follow", payload: { args: {} } })));
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as { type: string; streamId: string; value: { type: string; value: WorkspaceBaseline } };
      if (frame.type === "item" && frame.streamId === streamId && frame.value.type === "baseline") {
        socket.send(JSON.stringify({ type: "cancel", streamId }));
        socket.close();
        resolve(frame.value.value);
      }
    });
  });
}

describe("RunManager Web orchestration", () => {
  let temporaryRoot: string;
  let workspace: string;
  let manager: RunManager;
  const openBrowser = vi.fn(async (_url: string) => undefined);

  beforeEach(async () => {
    // 与插件统一为真实路径，避免 macOS 的 /var 别名产生两个工作区注册。
    temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), "deepseek-harness-mcp-")));
    workspace = join(temporaryRoot, "workspace");
    await mkdir(workspace);
    openBrowser.mockClear();
    manager = new RunManager({
      dataDirectory: join(temporaryRoot, "data"),
      allowedRoots: [temporaryRoot],
      startupTimeoutMs: 2_000,
      pollIntervalMs: 10,
      openBrowser,
      commandFactory: ({ workspace: cwd }): HarnessCommand => ({
        command: process.execPath,
        args: [fixture],
        cwd,
        env: { ...process.env },
      }),
    });
  });

  afterEach(async () => {
    await manager.close();
    await rm(temporaryRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function enableAutoArchive(): Promise<void> {
    await mkdir(join(temporaryRoot, "data"));
    await writeFile(join(temporaryRoot, "data", "connection.json"), JSON.stringify({ mode: "managed", autoArchiveSuccessfulRuns: true }));
  }

  async function fixtureState(webUrl: string): Promise<{ archiveRequests: number; promptRequestId: string; deleteRequests: number; unarchiveRequests: number; followRequests: number; cancelledFollows: number; activeFollows: number }> {
    return await (await fetch(`${webUrl}/__fixture_state`)).json();
  }

  describe.skipIf(process.platform === "win32")("local delete", () => {
    const requests: Array<{ sessionId: string; requestId: string; workspaceId?: string }> = [];
    const server = createServer();
    let reply: string;

    beforeEach(async () => {
      await enableAutoArchive();
      const data = join(temporaryRoot, "data");
      await writeFile(join(data, "local-delete.enabled"), "1");
      const service = await manager.startService({ workspace });
      requests.length = 0;
      reply = JSON.stringify({ deleted: true });
      server.on("connection", (socket) => {
        let buffer = "";
        socket.setEncoding("utf8").on("data", async (chunk) => {
          buffer += chunk;
          if (!buffer.endsWith("\n")) return;
          const request = JSON.parse(buffer);
          requests.push(request);
          const { sessionId, workspaceId } = request;
          if (workspaceId == null) {
            socket.end(reply + "\n");
            return;
          }
          try {
            await rpc(service.webUrl!, "session/create", { request: { sessionId, workspaceId } });
            socket.end(JSON.stringify({ created: true }) + "\n");
          } catch (error) {
            socket.end(JSON.stringify({ created: false, error: String(error) }) + "\n");
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(join(data, "delete.sock"), resolve);
      });
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.removeAllListeners();
    });

    it.each([
      ["task", "succeeded"],
      ["fail", "failed"],
      ["long task", "cancelled"],
    ])("deletes a %s session once after termination", async (task, status) => {
      const started = await manager.start({ task, workspace });
      expect(started.sessionId).toMatch(/^session-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
      const ids = { sessionId: started.sessionId, requestId: (await fixtureState(started.webUrl!)).promptRequestId };
      const create = { ...ids, workspaceId: expect.any(String) };
      expect(requests).toStrictEqual([create]);
      const result = status === "cancelled" ? await manager.cancel(started.runId) : await manager.wait(started.runId, 2_000);
      expect(result).toMatchObject({ status, sessionDeleted: true, deleteError: null, sessionArchived: false });
      await manager.wait(started.runId, 2_000);
      const state = await fixtureState(started.webUrl!);
      expect(state.archiveRequests).toBe(0);
      expect(requests).toStrictEqual([create, ids]);
    });

    it.each([
      [JSON.stringify({ deleted: false, error: "still active" }), /still active/],
      ["invalid json", /.+/],
    ] as const)("keeps the result without archiving when deletion reports %s", async (response, error) => {
      reply = response;
      const started = await manager.start({ task: "task", workspace });
      const result = await manager.wait(started.runId, 2_000);
      expect(result).toMatchObject({
        status: "succeeded", assistantText: "completed:task", sessionArchived: false,
        sessionDeleted: false, deleteError: expect.stringMatching(error),
      });
      expect(requests).toHaveLength(2);
      expect((await fixtureState(started.webUrl!)).archiveRequests).toBe(0);
    });

    it.each([["error","failed"], ["aborted","cancelled"], ["interrupted","failed"], ["blocked","failed"], ["max-tokens","failed"]])(
      "reads DSH 0.4 turn/end reason %s", async (task, status) => {
        const started = await manager.start({task, workspace});
        const result = await manager.wait(started.runId, 2000);
        expect(result).toMatchObject({status, sessionDeleted:task !== "interrupted"});
        if (task === "blocked") expect(result.error).toContain("blocked");
        if (task === "max-tokens") expect(result.error).toContain("token limit");
        if (task === "error") expect(result.error).toBe("structured failure");
        expect(requests).toHaveLength(task === "interrupted" ? 1 : 2);
      },
    );

    it("collects the result even when the caller delays polling", async () => {
      const started = await manager.start({ task:"task", workspace });
      await vi.waitFor(() => expect(requests).toHaveLength(2), {timeout:2000});
      expect(await manager.get(started.runId)).toMatchObject({
        status:"succeeded", assistantText:"completed:task", sessionDeleted:true,
      });
    });

    it("revokes deletion when prompt submission fails", async () => {
      await expect(manager.start({task:"reject submission", workspace})).rejects.toThrow("rejected");
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual({...requests[0], workspaceId:null});
    });

    it("never deletes a reused session even if its id matches the generated format", async () => {
      const service = await manager.startService({ workspace });
      const { workspace: registered } = await rpc<{ workspace: { workspaceId: string } }>(service.webUrl!, "workspace/create", { request: { path: workspace } });
      const sessionId = "session-" + randomUUID();
      await rpc(service.webUrl!, "session/create", { request: { workspaceId: registered.workspaceId, sessionId } });
      const started = await manager.start({ task: "follow-up", workspace, sessionId });
      expect(await manager.wait(started.runId, 2_000)).toMatchObject({ status: "succeeded", sessionReused: true, sessionDeleted: false });
      expect(requests).toHaveLength(0);
    });
  });

  it("removes its empty workspace registration while preserving the directory and archived history", async () => {
    await enableAutoArchive();
    const marker = join(workspace, "keep.txt");
    await writeFile(marker, "user content");
    const started = await manager.start({ task: "clean up workspace", workspace });
    const completed = await manager.wait(started.runId, 2_000);

    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(true);
    const baseline = await workspaceBaseline(started.webUrl!);
    expect(baseline.items).toEqual([]);
    expect(baseline.archivedSessionIds).toContain(started.sessionId);
    expect((await stat(workspace)).isDirectory()).toBe(true);
    expect(await readFile(marker, "utf8")).toBe("user content");
    const page = await rpc<{ records: Array<{ event: { type: string; data: unknown } }> }>(started.webUrl!, "session/page", {
      request: { address: { sessionId: started.sessionId }, throughSeq: completed.lastEventSeq },
    });
    expect(page.records.some(({ event }) => event.type === "assistant/message")).toBe(true);
    expect(JSON.stringify(page.records)).toContain("completed:clean up workspace");
    await manager.wait(started.runId, 2_000);
    expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(1);
  });

  it("removes a disposable workspace this process did not create", async () => {
    await enableAutoArchive();
    const service = await manager.startService({ workspace });
    const registered = await rpc<{ workspace: { workspaceId: string }; created: boolean }>(service.webUrl!, "workspace/create", { request: { path: workspace } });
    expect(registered.created).toBe(true);

    const started = await manager.start({ task: "legacy leftover", workspace });
    const completed = await manager.wait(started.runId, 2_000);
    expect(completed.sessionArchived).toBe(true);
    const baseline = await workspaceBaseline(service.webUrl!);
    expect(baseline.items).toEqual([]);
    expect(baseline.archivedSessionIds).toContain(started.sessionId);
    expect((await fixtureState(service.webUrl!)).deleteRequests).toBe(1);
  });

  it("retains a workspace outside disposable roots even when its new session is archived", async () => {
    await enableAutoArchive();
    const repo = join(temporaryRoot, "repo");
    await mkdir(repo);
    const repoData = join(temporaryRoot, "repo-data");
    await mkdir(repoData);
    await writeFile(join(repoData, "connection.json"), JSON.stringify({ mode: "managed", autoArchiveSuccessfulRuns: true }));
    const local = new RunManager({
      dataDirectory: repoData,
      allowedRoots: [temporaryRoot],
      startupTimeoutMs: 2_000,
      pollIntervalMs: 10,
      openBrowser,
      disposableRoots: [join(temporaryRoot, "scratch")],
      commandFactory: ({ workspace: cwd }): HarnessCommand => ({
        command: process.execPath,
        args: [fixture],
        cwd,
        env: { ...process.env },
      }),
    });
    try {
      const service = await local.startService({ workspace: repo });
      const registered = await rpc<{ workspace: { workspaceId: string }; created: boolean }>(service.webUrl!, "workspace/create", { request: { path: repo } });
      expect(registered.created).toBe(true);

      const started = await local.start({ task: "existing workspace", workspace: repo });
      const completed = await local.wait(started.runId, 2_000);
      expect(completed.sessionArchived).toBe(true);
      const baseline = await workspaceBaseline(service.webUrl!);
      expect(baseline.items.map((item) => item.workspaceId)).toEqual([registered.workspace.workspaceId]);
      expect(baseline.items[0]?.sessionIds).toContain(started.sessionId);
      expect(baseline.archivedSessionIds).toContain(started.sessionId);
      expect((await fixtureState(service.webUrl!)).deleteRequests).toBe(0);
    } finally {
      await local.close();
    }
  });

  it("retains the workspace when automatic archive is disabled", async () => {
    const started = await manager.start({ task: "keep visible", workspace });
    const completed = await manager.wait(started.runId, 2_000);
    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(false);
    const baseline = await workspaceBaseline(started.webUrl!);
    expect(baseline.items).toHaveLength(1);
    expect(baseline.items[0]?.sessionIds).toEqual([started.sessionId]);
    expect(baseline.archivedSessionIds).toEqual([]);
    expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(0);
  });

  it("removes a shared new workspace only after the last concurrent session is archived", async () => {
    await enableAutoArchive();
    const first = await manager.start({ task: "first shared", workspace });
    const second = await manager.start({ task: "long task", workspace });
    expect((await manager.wait(first.runId, 2_000)).sessionArchived).toBe(true);

    const beforeLast = await workspaceBaseline(first.webUrl!);
    expect(beforeLast.items).toHaveLength(1);
    expect(beforeLast.items[0]?.sessionIds).toEqual([first.sessionId, second.sessionId]);
    expect(beforeLast.archivedSessionIds).toEqual([first.sessionId]);
    expect((await fixtureState(first.webUrl!)).deleteRequests).toBe(0);

    const completed = await manager.wait(second.runId, 2_000);
    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(true);
    const afterLast = await workspaceBaseline(first.webUrl!);
    expect(afterLast.items).toEqual([]);
    expect(afterLast.archivedSessionIds.sort()).toEqual([first.sessionId, second.sessionId].sort());
    expect((await fixtureState(first.webUrl!)).deleteRequests).toBe(1);
  });

  it("retains a new workspace containing a blank unarchived session", async () => {
    await enableAutoArchive();
    const started = await manager.start({ task: "long task", workspace });
    const current = await workspaceBaseline(started.webUrl!);
    const blank = await rpc<{ sessionId: string }>(started.webUrl!, "session/create", { request: { workspaceId: current.items[0]!.workspaceId } });

    expect((await manager.wait(started.runId, 2_000)).sessionArchived).toBe(true);
    const baseline = await workspaceBaseline(started.webUrl!);
    expect(baseline.items[0]?.sessionIds).toEqual([started.sessionId, blank.sessionId]);
    expect(baseline.archivedSessionIds).toEqual([started.sessionId]);
    expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(0);
  });

  it("retains a new workspace containing another completed unarchived session", async () => {
    await enableAutoArchive();
    const started = await manager.start({ task: "long task", workspace });
    const current = await workspaceBaseline(started.webUrl!);
    const other = await rpc<{ sessionId: string }>(started.webUrl!, "session/create", { request: { workspaceId: current.items[0]!.workspaceId } });
    await rpc(started.webUrl!, "session/prompt", { request: { requestId: randomUUID(), sessionId: other.sessionId, mode: "queue", content: [{ type: "text", text: "human task" }] } });

    expect((await manager.wait(started.runId, 2_000)).sessionArchived).toBe(true);
    const baseline = await workspaceBaseline(started.webUrl!);
    expect(baseline.items[0]?.sessionIds).toEqual([started.sessionId, other.sessionId]);
    expect(baseline.archivedSessionIds).toEqual([started.sessionId]);
    const list = await rpc<{ items: Array<{ sessionId: string; blank: boolean; running: boolean }> }>(started.webUrl!, "session/list", { _request: {} });
    expect(list.items.find((item) => item.sessionId === other.sessionId)).toMatchObject({ blank: false, running: false });
    expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(0);
  });

  it("retains a new workspace containing another archived session that is still running", async () => {
    await enableAutoArchive();
    const started = await manager.start({ task: "managed task", workspace });
    const current = await workspaceBaseline(started.webUrl!);
    const other = await rpc<{ sessionId: string }>(started.webUrl!, "session/create", { request: { workspaceId: current.items[0]!.workspaceId } });
    await rpc(started.webUrl!, "session/prompt", { request: { requestId: randomUUID(), sessionId: other.sessionId, mode: "queue", content: [{ type: "text", text: "long task" }] } });
    await rpc(started.webUrl!, "workspace/archiveSession", { request: { sessionId: other.sessionId } });

    expect((await manager.wait(started.runId, 2_000)).sessionArchived).toBe(true);
    const baseline = await workspaceBaseline(started.webUrl!);
    expect(baseline.items[0]?.sessionIds).toEqual([started.sessionId, other.sessionId]);
    expect(baseline.archivedSessionIds.sort()).toEqual([started.sessionId, other.sessionId].sort());
    const list = await rpc<{ items: Array<{ sessionId: string; running: boolean }> }>(started.webUrl!, "session/list", { _request: {} });
    expect(list.items.find((item) => item.sessionId === other.sessionId)?.running).toBe(true);
    expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(0);
  });

  it("reports workspace deletion failure while keeping the successful session archived", async () => {
    await enableAutoArchive();
    vi.stubEnv("FAKE_DSH_DELETE_ERROR", "1");
    const started = await manager.start({ task: "delete fails", workspace });
    const completed = await manager.wait(started.runId, 2_000);

    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(true);
    expect(completed.archiveError).toEqual(expect.stringMatching(/workspace cleanup.*workspace deletion unavailable/i));
    const baseline = await workspaceBaseline(started.webUrl!);
    expect(baseline.items).toHaveLength(1);
    expect(baseline.archivedSessionIds).toEqual([started.sessionId]);
    await manager.wait(started.runId, 2_000);
    expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(1);
  });

  it("does not delete when the workspace baseline cannot be read", async () => {
    await enableAutoArchive();
    vi.stubEnv("FAKE_DSH_FOLLOW_ERROR", "1");
    const started = await manager.start({ task: "snapshot fails", workspace });
    const completed = await manager.wait(started.runId, 2_000);

    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(true);
    expect(completed.archiveError).toEqual(expect.stringMatching(/workspace cleanup.*workspace snapshot unavailable/i));
    expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(0);
    const existing = await rpc<{ created: boolean }>(started.webUrl!, "workspace/create", { request: { path: workspace } });
    expect(existing.created).toBe(false);
  });

  it("reads fragmented baseline frames and cancels the persistent follow stream", async () => {
    await enableAutoArchive();
    vi.stubEnv("FAKE_DSH_FRAGMENT_FOLLOW", "1");
    const started = await manager.start({ task: "fragmented follow", workspace });
    const completed = await manager.wait(started.runId, 2_000);

    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(true);
    expect(completed.archiveError).toBeNull();
    // 连接扫描与运行结束清理各读取一次 baseline，两次都会取消订阅。
    await vi.waitFor(async () => {
      expect(await fixtureState(started.webUrl!)).toMatchObject({ followRequests: 2, cancelledFollows: 2, activeFollows: 0, deleteRequests: 1 });
    });
    expect((await workspaceBaseline(started.webUrl!)).items).toEqual([]);
  });

  it("authenticates workspace cleanup on the WebSocket carrier", async () => {
    await enableAutoArchive();
    vi.stubEnv("FAKE_DSH_AUTH_TOKEN", "test-token");
    const started = await manager.start({ task: "authenticated cleanup", workspace });
    const completed = await manager.wait(started.runId, 2_000);

    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(true);
    expect(completed.archiveError).toBeNull();
    expect((await workspaceBaseline(started.webUrl!, "fake_dsh=authenticated")).items).toEqual([]);
  });

  it("starts the Web service and opens its page", async () => {
    const service = await manager.startService({ workspace, openBrowser: true });

    expect(service.status).toBe("running");
    expect(service.webUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(service.browserOpened).toBe(true);
    expect(openBrowser).toHaveBeenCalledWith(service.webUrl);
    expect((await fetch(service.webUrl!)).status).toBe(200);
  });

  it("starts the Web service without opening its page by default", async () => {
    const service = await manager.startService({ workspace });

    expect(service.status).toBe("running");
    expect(service.webUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(service.browserOpened).toBe(false);
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("submits the task into the visible Web session", async () => {
    const started = await manager.start({ task: "implement feature", workspace, openBrowser: true });
    expect(started.status).toBe("running");
    expect(started.webUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(started.sessionId).toBe("session-1");
    expect(started.sessionReused).toBe(false);

    const completed = await manager.wait(started.runId, 2_000);
    expect(completed.status).toBe("succeeded");
    expect(completed.assistantText).toBe("completed:implement feature");
    expect(completed.lastEventSeq).toBeGreaterThanOrEqual(3);
  });

  it.each(["page", "events"])("archives a newly-created successful session via session/%s", async (endpoint) => {
    if (endpoint === "events") vi.stubEnv("FAKE_DSH_EVENTS", "1");
    await mkdir(join(temporaryRoot, "data"));
    await writeFile(join(temporaryRoot, "data", "connection.json"), JSON.stringify({ mode: "managed", autoArchiveSuccessfulRuns: true }));

    const started = await manager.start({ task: "archive me", workspace });
    const completed = await manager.wait(started.runId, 2_000);

    expect(completed.status).toBe("succeeded");
    expect(completed.sessionArchived).toBe(true);

    expect((await workspaceBaseline(started.webUrl!)).archivedSessionIds).toContain(started.sessionId);
    const list = await rpc<{ items: Array<{ sessionId: string }> }>(started.webUrl!, "session/list", { _request: {} });
    expect(list.items.some((item) => item.sessionId === started.sessionId)).toBe(true);
  });

  it("archives failed and cancelled runs and cleans the shared workspace", async () => {
    await mkdir(join(temporaryRoot, "data"));
    await writeFile(join(temporaryRoot, "data", "connection.json"), JSON.stringify({ mode: "managed", autoArchiveSuccessfulRuns: true }));

    const failed = await manager.start({ task: "fail", workspace });
    const failedResult = await manager.wait(failed.runId, 2_000);
    expect(failedResult.status).toBe("failed");
    expect(failedResult.sessionArchived).toBe(true);
    // 失败会话归档后，一次性工作区登记立即被清理。
    expect((await workspaceBaseline(failed.webUrl!)).items).toEqual([]);

    const cancelled = await manager.start({ task: "long task", workspace });
    const cancelledResult = await manager.cancel(cancelled.runId);
    expect(cancelledResult.status).toBe("cancelled");
    expect(cancelledResult.sessionArchived).toBe(true);
    const baseline = await workspaceBaseline(failed.webUrl!);
    expect(baseline.items).toEqual([]);
    expect(baseline.archivedSessionIds.sort()).toEqual([failed.sessionId, cancelled.sessionId].sort());
    // 失败运行清理一次，取消运行重新登记后再清理一次。
    expect((await fixtureState(failed.webUrl!)).deleteRequests).toBe(2);
  });

  it("retries workspace cleanup when a reused run finishes", async () => {
    await mkdir(join(temporaryRoot, "data"));
    await writeFile(join(temporaryRoot, "data", "connection.json"), JSON.stringify({ mode: "managed", autoArchiveSuccessfulRuns: true }));
    // 第一次删除失败后恢复：模拟瞬时故障，验证复用运行结束后重试清理。
    vi.stubEnv("FAKE_DSH_DELETE_FAILURES", "1");
    const first = await manager.start({ task: "cleanup fails first", workspace });
    const firstResult = await manager.wait(first.runId, 2_000);
    expect(firstResult.sessionArchived).toBe(true);
    expect(firstResult.archiveError).toEqual(expect.stringMatching(/workspace cleanup.*workspace deletion unavailable/i));

    const second = await manager.start({ task: "follow-up", workspace, sessionId: first.sessionId });
    const completed = await manager.wait(second.runId, 2_000);
    expect(completed.status).toBe("succeeded");
    expect(completed.sessionReused).toBe(true);
    // 复用先取消归档再运行，结束后同样归档并清理。
    expect(completed.sessionArchived).toBe(true);
    const baseline = await workspaceBaseline(first.webUrl!);
    expect(baseline.items).toEqual([]);
    expect(baseline.archivedSessionIds).toEqual([first.sessionId]);
    expect((await fixtureState(first.webUrl!)).deleteRequests).toBe(2);
    expect((await fixtureState(first.webUrl!)).unarchiveRequests).toBe(1);
  });

  it("sweeps leftover disposable workspace registrations when connecting", async () => {
    await enableAutoArchive();
    const scratch = join(temporaryRoot, "scratch");
    const repo = join(temporaryRoot, "repo");
    await mkdir(join(scratch, "junk-a"), { recursive: true });
    await mkdir(join(scratch, "junk-b"), { recursive: true });
    await mkdir(repo);
    const commandFactory = ({ workspace: cwd }: { workspace: string }): HarnessCommand => ({
      command: process.execPath,
      args: [fixture],
      cwd,
      env: { ...process.env },
    });
    const host = new RunManager({
      dataDirectory: join(temporaryRoot, "sweep-data"),
      allowedRoots: [temporaryRoot],
      startupTimeoutMs: 2_000,
      pollIntervalMs: 10,
      openBrowser,
      disposableRoots: [scratch],
      commandFactory,
    });
    try {
      const service = await host.startService({ workspace: repo });
      // 预置两处一次性遗留（会话均已归档）与一处仓库登记。
      const junkA = await rpc<{ workspace: { workspaceId: string } }>(service.webUrl!, "workspace/create", { request: { path: join(scratch, "junk-a") } });
      const junkB = await rpc<{ workspace: { workspaceId: string } }>(service.webUrl!, "workspace/create", { request: { path: join(scratch, "junk-b") } });
      const repoWs = await rpc<{ workspace: { workspaceId: string } }>(service.webUrl!, "workspace/create", { request: { path: repo } });
      for (const junk of [junkA, junkB]) {
        const session = await rpc<{ sessionId: string }>(service.webUrl!, "session/create", { request: { workspaceId: junk.workspace.workspaceId } });
        await rpc(service.webUrl!, "workspace/archiveSession", { request: { sessionId: session.sessionId } });
      }

      // 新进程连接同一服务时触发一次后台扫描；开关经环境变量开启。
      vi.stubEnv("DSH_MCP_AUTO_ARCHIVE", "true");
      const attached = new RunManager({
        dataDirectory: join(temporaryRoot, "sweep-attached-data"),
        allowedRoots: [temporaryRoot],
        externalWebUrl: new URL(service.webUrl!).origin,
        pollIntervalMs: 10,
        spawnProcess: vi.fn(() => { throw new Error("must not spawn"); }),
        disposableRoots: [scratch],
        // 测试里遗留登记是刚创建的；把扫描的最小年龄设为 0 以覆盖默认保护。
        sweepMinAgeMs: 0,
      });
      try {
        await attached.startService({ workspace: repo });
        await vi.waitFor(async () => {
          const baseline = await workspaceBaseline(service.webUrl!);
          expect(baseline.items.map((item) => item.workspaceId)).toEqual([repoWs.workspace.workspaceId]);
        });
        expect((await fixtureState(service.webUrl!)).deleteRequests).toBe(2);
      } finally {
        await attached.close();
      }
    } finally {
      await host.close();
    }
  });

  it("keeps fresh empty registrations until they age past the sweep guard", async () => {
    await enableAutoArchive();
    const scratch = join(temporaryRoot, "scratch");
    const repo = join(temporaryRoot, "repo");
    await mkdir(join(scratch, "fresh-junk"), { recursive: true });
    await mkdir(repo);
    const commandFactory = ({ workspace: cwd }: { workspace: string }): HarnessCommand => ({
      command: process.execPath,
      args: [fixture],
      cwd,
      env: { ...process.env },
    });
    const host = new RunManager({
      dataDirectory: join(temporaryRoot, "fresh-sweep-data"),
      allowedRoots: [temporaryRoot],
      startupTimeoutMs: 2_000,
      pollIntervalMs: 10,
      openBrowser,
      disposableRoots: [scratch],
      commandFactory,
    });
    try {
      const service = await host.startService({ workspace: repo });
      const fresh = await rpc<{ workspace: { workspaceId: string } }>(service.webUrl!, "workspace/create", { request: { path: join(scratch, "fresh-junk") } });
      vi.stubEnv("DSH_MCP_AUTO_ARCHIVE", "true");

      // 默认年龄保护下，刚创建的空登记不清理。
      const guarded = new RunManager({
        dataDirectory: join(temporaryRoot, "fresh-sweep-attached-data"),
        allowedRoots: [temporaryRoot],
        externalWebUrl: new URL(service.webUrl!).origin,
        pollIntervalMs: 10,
        spawnProcess: vi.fn(() => { throw new Error("must not spawn"); }),
        disposableRoots: [scratch],
      });
      try {
        await guarded.startService({ workspace: repo });
        // 先确认扫描已读取过 baseline，再断言零删除，避免早读竞态。
        await vi.waitFor(async () => {
          expect((await fixtureState(service.webUrl!)).followRequests).toBeGreaterThanOrEqual(1);
        });
        expect((await fixtureState(service.webUrl!)).deleteRequests).toBe(0);
        const baseline = await workspaceBaseline(service.webUrl!);
        expect(baseline.items.map((item) => item.workspaceId)).toEqual([fresh.workspace.workspaceId]);
      } finally {
        await guarded.close();
      }

      // 年龄保护设为 0 后（模拟登记已老化），同一登记被清理。
      const aged = new RunManager({
        dataDirectory: join(temporaryRoot, "aged-sweep-attached-data"),
        allowedRoots: [temporaryRoot],
        externalWebUrl: new URL(service.webUrl!).origin,
        pollIntervalMs: 10,
        spawnProcess: vi.fn(() => { throw new Error("must not spawn"); }),
        disposableRoots: [scratch],
        sweepMinAgeMs: 0,
      });
      try {
        await aged.startService({ workspace: repo });
        await vi.waitFor(async () => {
          expect((await workspaceBaseline(service.webUrl!)).items).toEqual([]);
        });
        expect((await fixtureState(service.webUrl!)).deleteRequests).toBe(1);
      } finally {
        await aged.close();
      }
    } finally {
      await host.close();
    }
  });

  it("skips the sweep when automatic archive is disabled", async () => {
    await enableAutoArchive();
    const scratch = join(temporaryRoot, "scratch");
    const repo = join(temporaryRoot, "repo");
    await mkdir(join(scratch, "stale-junk"), { recursive: true });
    await mkdir(repo);
    const commandFactory = ({ workspace: cwd }: { workspace: string }): HarnessCommand => ({
      command: process.execPath,
      args: [fixture],
      cwd,
      env: { ...process.env },
    });
    const host = new RunManager({
      dataDirectory: join(temporaryRoot, "sweep-off-data"),
      allowedRoots: [temporaryRoot],
      startupTimeoutMs: 2_000,
      pollIntervalMs: 10,
      openBrowser,
      disposableRoots: [scratch],
      sweepMinAgeMs: 0,
      commandFactory,
    });
    try {
      const service = await host.startService({ workspace: repo });
      await rpc(service.webUrl!, "workspace/create", { request: { path: join(scratch, "stale-junk") } });
      const repoWs = await rpc<{ workspace: { workspaceId: string } }>(service.webUrl!, "workspace/create", { request: { path: repo } });
      vi.stubEnv("DSH_MCP_AUTO_ARCHIVE", "false");
      const attached = new RunManager({
        dataDirectory: join(temporaryRoot, "sweep-off-attached-data"),
        allowedRoots: [temporaryRoot],
        externalWebUrl: new URL(service.webUrl!).origin,
        pollIntervalMs: 10,
        spawnProcess: vi.fn(() => { throw new Error("must not spawn"); }),
        disposableRoots: [scratch],
        sweepMinAgeMs: 0,
      });
      try {
        await attached.startService({ workspace: repo });
        // 给后台扫描留出执行时间；开关关闭时不得删除任何登记。
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, 200));
        const baseline = await workspaceBaseline(service.webUrl!);
        expect(baseline.items).toHaveLength(2);
        expect(baseline.items.map((item) => item.workspaceId)).toContain(repoWs.workspace.workspaceId);
        expect((await fixtureState(service.webUrl!)).deleteRequests).toBe(0);
      } finally {
        await attached.close();
      }
    } finally {
      await host.close();
    }
  });

  it("keeps a reused session visible when automatic archive is disabled", async () => {
    const first = await manager.start({ task: "first", workspace });
    await manager.wait(first.runId, 2_000);
    const serviceUrl = manager.listServices()[0]?.webUrl;
    expect(serviceUrl).not.toBeNull();

    const dataDirectory = join(temporaryRoot, "attached-data");
    await mkdir(dataDirectory);
    await writeFile(join(dataDirectory, "connection.json"), JSON.stringify({
      mode: "external",
      url: serviceUrl,
      autoArchiveSuccessfulRuns: false,
    }));
    const attached = new RunManager({
      dataDirectory,
      allowedRoots: [temporaryRoot],
      pollIntervalMs: 10,
      spawnProcess: vi.fn(() => { throw new Error("must not spawn"); }),
    });
    try {
      const continued = await attached.start({ task: "follow-up", workspace, sessionId: first.sessionId });
      const completed = await attached.wait(continued.runId, 2_000);
      expect(completed.status).toBe("succeeded");
      expect(completed.sessionReused).toBe(true);
      expect(completed.sessionArchived).toBe(false);
      expect((await workspaceBaseline(continued.webUrl!)).items).toHaveLength(1);
      expect((await fixtureState(continued.webUrl!)).deleteRequests).toBe(0);
    } finally {
      await attached.close();
    }
  });

  it.each(["page", "events"])("returns immediately and archives only after the subagent notification turn ends via session/%s", async (endpoint) => {
    if (endpoint === "events") vi.stubEnv("FAKE_DSH_EVENTS", "1");
    await enableAutoArchive();
    const run = await manager.start({ task: "delegate", workspace });
    const result = await manager.wait(run.runId, 2_000);
    expect(result.status).toBe("succeeded");
    expect(result.archiveError).toContain("workspace/session-active");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await workspaceBaseline(run.webUrl!)).archivedSessionIds).toEqual([]);
    await rpc(run.webUrl!, "fixture/settle", { sessionId: run.sessionId });
    await vi.waitFor(async () => {
      expect((await workspaceBaseline(run.webUrl!)).archivedSessionIds).toContain(run.sessionId);
    }, { timeout: 2_000 });
    expect(await manager.get(run.runId)).toMatchObject({ sessionArchived: true, archiveError: null, assistantText: result.assistantText });
    expect((await workspaceBaseline(run.webUrl!)).items).toEqual([]);
  });

  it("leaves a delegated session open after a new user message", async () => {
    await enableAutoArchive();
    const run = await manager.start({ task: "delegate", workspace });
    await manager.wait(run.runId, 2_000);
    await rpc(run.webUrl!, "fixture/settle", { sessionId: run.sessionId, manual: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await workspaceBaseline(run.webUrl!)).archivedSessionIds).toEqual([]);
  });

  it("cancels pending archive when auto-archive is switched off", async () => {
    await enableAutoArchive();
    const run = await manager.start({ task: "delegate", workspace });
    await manager.wait(run.runId, 2_000);
    await writeFile(join(temporaryRoot, "data", "connection.json"), JSON.stringify({ mode: "managed", autoArchiveSuccessfulRuns: false }));
    await rpc(run.webUrl!, "fixture/settle", { sessionId: run.sessionId });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await workspaceBaseline(run.webUrl!)).archivedSessionIds).toEqual([]);
  });

  it("does not let the previous run archive a reused session", async () => {
    await enableAutoArchive();
    const first = await manager.start({ task: "delegate", workspace });
    await manager.wait(first.runId, 2_000);
    const second = await manager.start({ task: "follow up", workspace, sessionId: first.sessionId });
    await rpc(first.webUrl!, "fixture/settle", { sessionId: first.sessionId });
    expect((await manager.wait(second.runId, 2_000)).sessionArchived).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((await manager.get(first.runId)).sessionArchived).toBe(false);
  });

  it("requires a fresh notice after another refusal for the same child", async () => {
    await enableAutoArchive();
    const run = await manager.start({ task: "delegate twice", workspace });
    await manager.wait(run.runId, 2_000);
    await rpc(run.webUrl!, "fixture/settle", { sessionId: run.sessionId });
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect((await workspaceBaseline(run.webUrl!)).archivedSessionIds).toEqual([]);
    await rpc(run.webUrl!, "fixture/settle", { sessionId: run.sessionId, context: true });
    await vi.waitFor(async () => {
      expect((await workspaceBaseline(run.webUrl!)).archivedSessionIds).toContain(run.sessionId);
    }, { timeout: 2_000 });
  });

  it("rechecks the session revision after reading the notification", async () => {
    await enableAutoArchive();
    const run = await manager.start({ task: "delegate", workspace });
    await manager.wait(run.runId, 2_000);
    await rpc(run.webUrl!, "fixture/settle", { sessionId: run.sessionId, race: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect((await workspaceBaseline(run.webUrl!)).archivedSessionIds).toEqual([]);
  });

  it("reports archive errors without failing the run", async () => {
    await mkdir(join(temporaryRoot, "data"));
    await writeFile(join(temporaryRoot, "data", "connection.json"), JSON.stringify({ mode: "managed", autoArchiveSuccessfulRuns: true }));
    process.env.FAKE_DSH_ARCHIVE_ERROR = "1";
    try {
      const started = await manager.start({ task: "archive error", workspace });
      const completed = await manager.wait(started.runId, 2_000);
      expect(completed.status).toBe("succeeded");
      expect(completed.sessionArchived).toBe(false);
      expect(completed.archiveError).toContain("archive unavailable");
      expect((await workspaceBaseline(started.webUrl!)).items).toHaveLength(1);
      expect((await fixtureState(started.webUrl!)).deleteRequests).toBe(0);
    } finally {
      delete process.env.FAKE_DSH_ARCHIVE_ERROR;
    }
  });

  it.each(["page", "events"])("prefixes the generated title after the DSH title provider finishes via session/%s", async (endpoint) => {
    if (endpoint === "events") vi.stubEnv("FAKE_DSH_EVENTS", "1");
    const started = await manager.start({ task: "title-provider", workspace });
    await manager.wait(started.runId, 2_000);

    await vi.waitFor(async () => {
      const response = await fetch(`${started.webUrl}/api/session/list`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "client-request", rpcId: "title-test", method: "session/list", payload: { args: { _request: {} } } }),
      });
      const body = await response.json() as { result: { value: { items: Array<{ sessionId: string; projections: { values: { title: string } } }> } } };
      expect(body.result.value.items.find((item) => item.sessionId === started.sessionId)?.projections.values.title).toBe("[codex] generated title");
    }, { timeout: 3_000 });
  });

  it("prefixes DSH's fallback title when no title provider runs", async () => {
    const started = await manager.start({ task: "title-fallback", workspace });
    await manager.wait(started.runId, 2_000);

    await vi.waitFor(async () => {
      const response = await fetch(`${started.webUrl}/api/session/list`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "client-request", rpcId: "fallback-test", method: "session/list", payload: { args: { _request: {} } } }),
      });
      const body = await response.json() as { result: { value: { items: Array<{ sessionId: string; projections: { values: { title: string } } }> } } };
      expect(body.result.value.items.find((item) => item.sessionId === started.sessionId)?.projections.values.title).toBe("[codex] fallback title");
    }, { timeout: 3_000 });
  });

  it("reuses one Web service for later tasks in the workspace", async () => {
    const first = await manager.start({ task: "first", workspace });
    const second = await manager.start({ task: "second", workspace });

    expect(second.serviceId).toBe(first.serviceId);
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(manager.listServices()).toHaveLength(1);
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("authenticates a plugin-managed Web service before making RPC calls", async () => {
    const authenticated = new RunManager({
      dataDirectory: join(temporaryRoot, "managed-auth-data"),
      allowedRoots: [temporaryRoot],
      startupTimeoutMs: 2_000,
      pollIntervalMs: 10,
      openBrowser,
      commandFactory: ({ workspace: cwd }): HarnessCommand => ({
        command: process.execPath,
        args: [fixture],
        cwd,
        env: { ...process.env, FAKE_DSH_AUTH_TOKEN: "test-token" },
      }),
    });
    try {
      const started = await authenticated.start({ task: "authenticated task", workspace });
      expect(started.webUrl).toBe(new URL(started.webUrl).origin);
      expect(JSON.stringify([started, authenticated.listServices()])).not.toContain("test-token");
      expect((await authenticated.wait(started.runId, 2_000)).status).toBe("succeeded");
      await authenticated.openService(started.serviceId);
      expect(openBrowser).toHaveBeenCalledWith(`${started.webUrl}/?token=test-token`);
      openBrowser.mockImplementationOnce(async (url) => { throw new Error(`browser failed: ${url}`); });
      await expect(authenticated.openService(started.serviceId)).rejects.toThrow("[redacted]");
      await expect(authenticated.openService(started.serviceId)).resolves.toMatchObject({ webUrl: started.webUrl });
    } finally {
      await authenticated.close();
    }
  });

  it("attaches to an existing Web service without owning its process", async () => {
    const authenticatedHost = new RunManager({
      dataDirectory: join(temporaryRoot, "authenticated-host-data"),
      allowedRoots: [temporaryRoot],
      startupTimeoutMs: 2_000,
      commandFactory: ({ workspace: cwd }): HarnessCommand => ({
        command: process.execPath,
        args: [fixture],
        cwd,
        env: { ...process.env, FAKE_DSH_AUTH_TOKEN: "test-token" },
      }),
    });
    const host = await authenticatedHost.startService({ workspace });
    const spawnProcess = vi.fn(() => { throw new Error("must not spawn"); });
    const attached = new RunManager({
      dataDirectory: join(temporaryRoot, "attached-data"),
      allowedRoots: [temporaryRoot],
      externalWebUrl: `${new URL(host.webUrl!).origin}/?token=test-token`,
      pollIntervalMs: 10,
      spawnProcess,
    });

    try {
      const started = await attached.start({ task: "external task", workspace });
      expect(started.webUrl).toBe(new URL(host.webUrl!).origin);
      expect(attached.listServices()[0]?.processId).toBeNull();
      expect((await attached.wait(started.runId, 2_000)).status).toBe("succeeded");
      await attached.stopService(started.serviceId);
      expect(authenticatedHost.listServices()[0]?.status).toBe("running");
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      await attached.close();
      await authenticatedHost.close();
    }
  });

  it("lets the caller continue a completed session without returning earlier output", async () => {
    const first = await manager.start({ task: "first", workspace, openBrowser: false });
    await manager.wait(first.runId, 2_000);

    const second = await manager.start({
      task: "follow-up",
      workspace,
      sessionId: first.sessionId,
      openBrowser: false,
    });
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.sessionReused).toBe(true);

    const completed = await manager.wait(second.runId, 2_000);
    expect(completed.status).toBe("succeeded");
    expect(completed.assistantText).toBe("completed:follow-up");
    expect(completed.lastEventSeq).toBeGreaterThanOrEqual(6);
  });

  it("rejects reuse while the selected session is running", async () => {
    const first = await manager.start({ task: "first", workspace, openBrowser: false });

    await expect(manager.start({
      task: "overlap",
      workspace,
      sessionId: first.sessionId,
      openBrowser: false,
    })).rejects.toThrow("still running");
  });

  it("cancels a run but keeps its Web service alive", async () => {
    const started = await manager.start({ task: "long task", workspace, openBrowser: false });
    const cancelled = await manager.cancel(started.runId);

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelRequested).toBe(true);
    expect(manager.listServices()[0]?.status).toBe("running");
  });

  it("rejects relative and out-of-policy workspaces", async () => {
    await expect(manager.startService({ workspace: "." })).rejects.toThrow("absolute path");
    const outside = await mkdtemp(join(tmpdir(), "deepseek-harness-outside-"));
    try {
      await expect(manager.startService({ workspace: outside })).rejects.toThrow("outside DSH_MCP_WORKSPACE_ROOTS");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
