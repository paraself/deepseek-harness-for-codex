import { createServer, connect } from "node:net";
import { readFile, readdir, writeFile, realpath, lstat, unlink, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const name = "codex-local-delete";
export const inject = ["agents", "agentDefaultModel", "workspaceRegistry", "sessions", "sessionPersistence", "sessionQuery"];
const dir = join(homedir(), ".deep-seek-harness-mcp");
const socketPath = join(dir, "delete.sock");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const automaticSources = new Set(["time-context", "runtime-context", "agent-instructions", "skill-catalog", "subagent-settled", "agent-message", "ptc-mode", "tool-jobs"]);

// 及时回答可能只生成工具结果，无法通过后续 user/message 识别，遇到提问就保留。
function askedUser(type, data) {
  return (type === "tool/call" || type === "tool/ptc-dispatch") && data?.name === "ask_user_question";
}

// 只认本次提交的首次请求。排队、重试和人工追加也会写入收件箱。
export function ownTurn(events, requestId) {
  let seen = false;
  let queued = false;
  let ended = false;
  for (const {type, data} of events) {
    if (askedUser(type, data)) return false;
    if (type === "turn/start") ended = false;
    if (type === "turn/end" || type === "agent/error") ended = true;
    const messages = type === "agent/inbox/spliced" ? data.inserted ?? [] : type === "user/message" ? [data] : [];
    for (const {source} of messages) {
      if (source?.kind === "user" && source.rpcId === requestId) {
        // DSH 编辑排队消息时沿用 rpcId，但会再插入一次；只允许一次入队和一次实际消费。
        if (seen) return false;
        if (type === "agent/inbox/spliced") {
          if (queued || data.removedCount) return false;
          queued = true;
        } else seen = true;
      } else if (!automaticSources.has(source?.kind)) return false;
    }
  }
  return (seen || queued) && ended;
}

// 只沿 DSH 的 subagent 关系向下，出现人工侧聊时整组保留。
async function tree(ctx, root) {
  const headers = [...await ctx.sessionPersistence.list(), ...ctx.sessions.list()].map(item => item.header);
  const ids = new Set([root]);
  for (const parent of ids) {
    for (const h of headers) {
      if (h.parentSession !== parent) continue;
      if (h.origin === "side") return null;
      if (h.origin === "subagent") ids.add(h.id);
    }
  }
  return [...ids];
}

function safeChild(cut) {
  if (cut.header.origin !== "subagent") return false;
  for (const event of cut.events.slice(cut.inheritedEventCount)) {
    if (askedUser(event.type, event.data)) return false;
    const messages = event.type === "agent/inbox/spliced" ? event.data.inserted ?? [] :
      event.type === "user/message" ? [event.data] : [];
    if (messages.some(m => !automaticSources.has(m.source?.kind))) return false;
  }
  return true;
}

// 重启后没有 live inbox，从日志判断是否还有待处理消息。
function interrupted(events) {
  return events.some(({type, data}) => type === "turn/end" && data?.reason?.kind === "interrupted");
}

function settled(events) {
  let pending = 0, ended = false;
  for (const {type, data} of events) {
    if (type === "turn/start" || type === "user/message" || type === "agent/inbox/spliced") ended = false;
    if (type === "agent/inbox/spliced") pending += data.inserted.length - (data.removedCount ?? 0);
    if (type === "turn/end" || type === "agent/error") ended = true;
  }
  return ended && pending === 0;
}

export function handler(ctx, installModelSelection, directory, enabled = async () => true) {
  const owned = new Map();
  const registry = ctx.workspaceRegistry;
  const path = id => join(directory, "pending-" + id + ".json");
  async function forget(id, entry) {
    if (owned.get(id) !== entry) return;
    owned.delete(id);
    if (directory) await unlink(path(id)).catch(e => { if (e.code !== "ENOENT") throw e; });
  }
  async function run({sessionId, requestId, workspaceId}, scheduled = false) {
    if (typeof sessionId !== "string" || !sessionId.startsWith("session-") || !uuid.test(sessionId.slice(8)) ||
        typeof requestId !== "string" || !uuid.test(requestId)) throw new Error("invalid identity");
    // 显式 null 撤销本次授权。旧模块也只会将它当作无效工作区，不会执行删除。
    if (workspaceId === null) {
      const entry = owned.get(sessionId);
      if (entry?.requestId === requestId) await forget(sessionId, entry);
      return {deleted:false};
    }
    if (workspaceId !== undefined) {
      const workspace = registry.get(workspaceId);
      if (!workspace || owned.has(sessionId) || ctx.sessions.get(sessionId) || await ctx.sessionPersistence.stat(sessionId))
        throw new Error("not fresh");
      // Web 的 create 丢弃了释放写锁的句柄；沿用默认模型与预设，由本模块持有新建任务。
      const cwd = registry.environments.mainDirectory(workspace.defaultEnvironmentId);
      const presets = ctx.get("agentPresets");
      const preset = (await presets?.resolve())?.id;
      const handle = await ctx.agents.create({
        sessionId, meta: {cwd, ...(preset ? {agentPreset:preset} : {})},
        agentOptions: ctx.agentDefaultModel.currentSelection(),
        setup: async scope => {
          installModelSelection(scope);
          if (preset) await presets.mount(scope, preset);
        }
      });
      try {
        await workspace.attachSession(sessionId);
        if (directory) await writeFile(path(sessionId), JSON.stringify({requestId, workspaceId}), {flag:"wx", mode:0o600});
      }
      catch (err) { await handle.dispose(); throw err; }
      owned.set(sessionId, {requestId, handle, workspaceId});
      return {created:true};
    }

    const entry = owned.get(sessionId);
    if (!entry || entry.requestId !== requestId || entry.busy) return {error:"Not owned"};
    entry.busy = true;
    let retry = true;
    const protectedId = id => registry.pinnedSessionIds.includes(id) || registry.archivedSessionIds.includes(id);
    const active = async id => (await ctx.waterfall("workspace/session-activity", {sessionId:id}, () => Promise.resolve([]))).length;
    try {
      const workspace = registry.get(entry.workspaceId);
      if (!workspace?.sessionIds.includes(sessionId) || protectedId(sessionId) || !ctx.sessionPersistence.capabilities().delete) {
        retry = false;
        return {error:"Session protected"};
      }
      const agent = entry.handle?.agent;
      if (await active(sessionId) || (agent ? agent.status !== "idle" || agent.inbox.nextStep.length ||
          agent.inbox.nextTurn.length : ctx.sessions.get(sessionId))) {
        entry.stable = undefined;
        return {error:"Session active"};
      }

      const cut = agent ? null : await ctx.sessionQuery.observeSession(sessionId, {projectionMode:"none"});
      let count;
      try {
        if (cut && cut.source !== "prepared") return {error:"Session reopened"};
        const events = cut ? cut.events : agent.session.snapshotEvents();
        if (interrupted(events)) {
          retry = false;
          return {error:"Interrupted session"};
        }
        if (!ownTurn(events, requestId)) {
          if (settled(events) || events.some(e => askedUser(e.type, e.data))) retry = false;
          return {error:"Session protected"};
        }
        if (!settled(events)) return {error:"Not finished"};
        count = cut ? cut.persistedEventCount : agent.session.seq;
      } finally { cut?.[Symbol.dispose](); }
      // 未收到客户端完成确认时，留一整个检查周期让它读取结果。
      if (scheduled && entry.stable !== count) {
        entry.stable = count;
        return;
      }
      const ids = await tree(ctx, sessionId);
      if (!ids || ids.some(protectedId)) {
        retry = false;
        return {error:"Protected session tree"};
      }
      for (const id of ids) {
        if (await active(id)) return {error:"Session active"};
      }
      if (owned.get(sessionId) !== entry || (agent && (agent.status !== "idle" || agent.session.seq !== count ||
          agent.inbox.nextStep.length || agent.inbox.nextTurn.length))) return {error:"New input"};
      if (entry.handle) {
        await entry.handle.dispose();
        entry.handle = undefined;
      }
      // 不使用会递归停止并删除侧聊的 deleteSession。只锁住已经核对的会话，锁内复查所有历史再删除。
      const locks = [];
      const gone = [];
      try {
        for (const id of ids) locks.push(await ctx.sessionPersistence.reserveDeletion(id));
        for (const id of ids) {
          const cut = await ctx.sessionQuery.observeSession(id, {projectionMode:"none"});
          try {
            if (cut.source !== "prepared" || cut.header.id !== id || cut.persistedEventCount !== cut.cursor + 1 ||
                cut.events.length !== cut.persistedEventCount) return {error:"Incomplete history"};
            const ownEvents = cut.events.slice(cut.inheritedEventCount);
            if (interrupted(ownEvents)) {
              retry = false;
              return {error:"Interrupted session"};
            }
            if (!settled(ownEvents)) return {error:"Not finished"};
            if (id === sessionId ? cut.persistedEventCount !== count || !ownTurn(cut.events, requestId)
                  : !safeChild(cut)) {
              retry = false;
              return {error:"History changed"};
            }
          } finally { cut[Symbol.dispose](); }
        }
        if (!await enabled() || owned.get(sessionId) !== entry) return {error:"Disabled"};
        if (JSON.stringify(await tree(ctx, sessionId)) !== JSON.stringify(ids) ||
            !workspace.sessionIds.includes(sessionId) ||
            ids.some(id => ctx.sessions.get(id) || registry.pinnedSessionIds.includes(id) ||
              registry.archivedSessionIds.includes(id))) {
          retry = false;
          return {error:"Session reopened or moved"};
        }
        for (const id of ids) {
          if (await active(id)) return {error:"Session active"};
        }
        for (let i = ids.length - 1; i >= 0; --i) {
          // 置顶和移动独立于日志写锁，每次删除之前重新检查尚未处理的成员。
          if (owned.get(sessionId) !== entry || !workspace.sessionIds.includes(sessionId) || ids.slice(0, i + 1).some(id =>
            registry.pinnedSessionIds.includes(id) || registry.archivedSessionIds.includes(id) ||
            ctx.sessions.get(id))) break;
          await locks[i].delete();
          gone.push(ids[i]);
          if (ids[i] === sessionId) retry = false;
        }
      } finally {
        await Promise.allSettled(locks.map(lock => lock.release()));
        if (gone.length) {
          try {
            for (const id of gone) await workspace.detachSession(id);
            await ctx.parallel("workspace/session-deleted", {sessionIds: [...gone].reverse()});
          } catch {
            return {deleted:gone.includes(sessionId), error:"Workspace cleanup failed"};
          }
        }
      }
      retry = false;
      return gone.includes(sessionId) ? {deleted:true} : {error:"Session protected during cleanup"};
    } finally {
      // 最终保留时仅撤销删除资格，不能中断已由用户接手的会话。
      if (!retry) await forget(sessionId, entry);
      entry.busy = false;
    }
  }

  run.restore = async () => {
    for (const file of await readdir(directory)) {
      const id = file.slice(8, -5);
      if (file !== "pending-" + id + ".json" || !id.startsWith("session-") || !uuid.test(id.slice(8))) continue;
      try {
        const {requestId, workspaceId} = JSON.parse(await readFile(path(id), "utf8"));
        if (typeof requestId === "string" && uuid.test(requestId) && typeof workspaceId === "string")
          owned.set(id, {requestId, workspaceId});
      } catch { ctx.logger.warn("Unreadable Codex cleanup record"); }
    }
  };
  let sweeping = false;
  run.sweep = async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      for (const [sessionId, entry] of owned) {
        if (!await enabled()) break;
        try { await run({sessionId, requestId:entry.requestId}, true); }
        catch (err) { ctx.logger.warn("Codex cleanup deferred: " + err.name); }
      }
    } finally { sweeping = false; }
  };
  return run;
}

export async function apply(ctx) {
  const dsh = createRequire(await realpath(process.argv[1]));
  const base = createRequire(dsh.resolve("@deepseek-ai/dsh-base"));
  const {installModelSelection} = await import(pathToFileURL(base.resolve("@deepseek-ai/dsh-agent")).href);
  let closed = false;
  const enabled = async () => !closed && (await readFile(join(dir, "local-delete.enabled"), "utf8").catch(() => "")).trim() === "1";
  const handle = handler(ctx, installModelSelection, dir, enabled);
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error("Private directory required");
  // 进程异常退出可能留下 socket，只清理确认已无人监听的本用户 socket。
  const old = await lstat(socketPath).catch(e => { if (e.code !== "ENOENT") throw e; });
  if (old) {
    if (!old.isSocket() || old.uid !== process.getuid()) throw new Error("Unexpected socket path");
    await new Promise((resolve,reject) => {
      const probe = connect(socketPath, () => {probe.destroy(); reject(new Error("Already active"));});
      probe.once("error", e => e.code === "ECONNREFUSED" ? resolve() : reject(e));
    });
    await unlink(socketPath);
  }
  await handle.restore();
  const server = createServer(socket => {
    socket.setTimeout(15000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    let line = "";
    socket.setEncoding("utf8").on("data", async chunk => {
      line += chunk;
      if (line.length > 2048) return socket.destroy();
      if (!line.includes("\n")) return;
      socket.pause();
      try {
        if (!await enabled()) throw new Error("disabled");
        const result = await handle(JSON.parse(line));
        socket.end(JSON.stringify(result) + "\n");
      } catch (err) {
        ctx.logger.warn("Codex cleanup failed: " + err.name);
        socket.end(JSON.stringify({error:"Local DSH operation failed: " + err.name}) + "\n");
      }
    });
  });
  await new Promise((resolve,reject) => server.once("error",reject).listen(socketPath,resolve));
  const timer = setInterval(() => void handle.sweep().catch(err => ctx.logger.warn(err.name)), 60_000);
  timer.unref();
  ctx.effect(() => () => { closed = true; clearInterval(timer); server.close(); }, "codex-delete.socket");
  await chmod(socketPath,0o600);
}
