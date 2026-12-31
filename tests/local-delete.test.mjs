import { test, expect } from "vitest";
import { handler, ownTurn } from "../local-delete/index.mjs";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fixture(mode) {
  const sessionId = "session-" + randomUUID(), requestId = randomUUID();
  const header = {id:sessionId};
  const headers = [{header}];
  const events = [{type:"user/message",data:{source:{kind:"user",rpcId:requestId}}},{type:"turn/end"}];
  const question = {type:"tool/call",data:{name:"ask_user_question"}};
  const childEvents = [{type:"turn/end"}];
  if (mode==="question") events.splice(1, 0, question);
  if (mode==="child-question") childEvents.unshift({...question,type:"tool/ptc-dispatch"});
  if (mode==="child-reply") childEvents.unshift({type:"user/message",data:{source:{kind:"user-question-reply"}}});
  const extra = {type:"agent/inbox/spliced",data:{inserted:[{source:{kind:"user",rpcId:randomUUID()}}]}};
  const deleted = [], held = new Set();
  const session = {header, get seq(){return events.length},snapshotEvents:()=>events};
  const agent = {status:"idle",inbox:{nextStep:[],nextTurn:[]},session};
  const workspace = {sessionIds:[sessionId],attachSession(){},detachSession(){if(mode==="detach-error")throw Error()}};
  const ctx = {
    get(){}, parallel(){}, agentDefaultModel:{currentSelection:()=>({})},
    agents:{create:()=>({agent,dispose(){}})},sessions:{get(){},list:()=>[]},
    workspaceRegistry:{get:()=>workspace,environments:{mainDirectory(){}},pinnedSessionIds:[],archivedSessionIds:[]},
    waterfall:()=>mode==="active"?[{kind:"subagent",items:[{id:"child"}]}]:[],
    sessionPersistence:{capabilities:()=>({delete:mode!=="unsupported"}),stat(){},list:()=>headers,reserveDeletion(id){
      held.add(id);
      if(mode==="lock-race")events.push(extra);
      return {delete(){expect(held.has(id)).toBe(true);deleted.push(id);if(mode==="pin-race")ctx.workspaceRegistry.pinnedSessionIds.push(sessionId)},release(){held.delete(id)}};
    }},
    sessionQuery:{observeSession:id=>id==="other"?{header:{id:"other",origin:"subagent",parentSession:sessionId},source:"prepared",events:childEvents,cursor:childEvents.length-1,persistedEventCount:childEvents.length,inheritedEventCount:0,[Symbol.dispose](){}}:({header,source:"prepared",events,cursor:events.length-1,persistedEventCount:events.length,[Symbol.dispose](){}})}
  };
  return {ctx, sessionId, requestId, events, agent, headers, extra, deleted, held, childEvents};
}

for (const mode of ["normal", "revoke", "unsupported", "question", "child-question", "child-reply", "pin-race", "detach-error", "pinned", "side", "child", "takeover", "lock-race", "active", "old", "queued"]) {
  test("local deletion " + mode, async () => {
    const {ctx, sessionId, requestId, events, agent, headers, extra, deleted, held} = fixture(mode);
    const run=handler(ctx,()=>{});
    if(mode!=="old")await run({sessionId,requestId,workspaceId:"w"});
    if(mode==="pinned")ctx.workspaceRegistry.pinnedSessionIds.push(sessionId);
    if(mode==="side"||mode.startsWith("child")||mode==="pin-race")headers.push({header:{id:"other",origin:mode==="side"?"side":"subagent",parentSession:sessionId}});
    if(mode==="child")ctx.workspaceRegistry.pinnedSessionIds.push("other");
    if(mode==="takeover")events.push(extra);
    if(mode==="queued")agent.inbox.nextTurn.push(extra);
    if(mode==="revoke")await run({sessionId,requestId,workspaceId:null});
    const result=await run({sessionId,requestId});
    if(mode==="pinned" || mode==="revoke"){
      ctx.workspaceRegistry.pinnedSessionIds.length=0;
      expect(await run({sessionId,requestId})).toEqual({error:"Not owned"});
    }
    if(mode==="detach-error")expect(result).toMatchObject({deleted:true,error:"Workspace cleanup failed"});
    expect(deleted).toEqual(mode==="normal"||mode==="detach-error"?[sessionId]:mode==="pin-race"?["other"]:[]);
    expect(held.size).toBe(0);
  });
}

test("never retry a deleted root after detach failed", async ({onTestFinished}) => {
  const directory = await mkdtemp(join(tmpdir(), "local-delete-"));
  onTestFinished(() => rm(directory, {recursive:true, force:true}));
  const {ctx, sessionId, requestId, deleted} = fixture("detach-error");
  const run = handler(ctx, () => {}, directory);
  await run({sessionId,requestId,workspaceId:"w"});
  expect(await run({sessionId,requestId})).toMatchObject({deleted:true});
  const again = handler(ctx, () => {}, directory);
  await again.restore();
  for (const check of [run, again]) {
    await check.sweep();
    await check.sweep();
    expect(await check({sessionId,requestId})).toEqual({error:"Not owned"});
  }
  expect(deleted).toEqual([sessionId]);
});

for (const child of [true,false]) test("revoke interrupted history, child=" + child, async () => {
  const {ctx, sessionId, requestId, events, deleted, headers, childEvents} = fixture();
  if (child) headers.push({header:{id:"other", origin:"subagent", parentSession:sessionId}});
  (child ? childEvents : events).at(-1).data = {reason:{kind:"interrupted"}};
  const run = handler(ctx, () => {});
  await run({sessionId,requestId,workspaceId:"w"});
  await run.sweep();
  await run.sweep();
  expect(deleted).toEqual([]);
  expect(await run({sessionId,requestId})).toEqual({error:"Not owned"});
});

for (const reason of ["completed", "error", "aborted"]) {
  test("sweep waits for a stable end after " + reason, async () => {
    const {ctx, sessionId, requestId, events, agent, deleted, held} = fixture();
    const run = handler(ctx, () => {});
    await run({sessionId, requestId, workspaceId:"w"});
    events.pop();
    agent.status = "running";
    await run.sweep();
    await run.sweep();
    expect(deleted).toEqual([]);
    agent.status = "idle";
    events.push({type:"turn/end", data:{reason:{kind:reason}}});
    await run.sweep();
    expect(deleted).toEqual([]);
    await run.sweep();
    expect(deleted).toEqual([sessionId]);
    await run.sweep();
    expect(deleted).toEqual([sessionId]);
    expect(held.size).toBe(0);
  });
}

for (const kind of ["ptc-mode", "tool-jobs"]) {
  test("sweep waits for child " + kind, async () => {
    const {ctx, sessionId, requestId, headers, deleted, childEvents} = fixture();
    childEvents.unshift({type:'user/message',data:{source:{kind}}});
    const run = handler(ctx, () => {});
    await run({sessionId, requestId, workspaceId:"w"});
    headers.push({header:{id:"other", origin:"subagent", parentSession:sessionId}});
    ctx.waterfall = (_, query) => query.sessionId === "other" ? [{kind, items:[{id:"job"}]}] : [];
    await run.sweep();
    await run.sweep();
    expect(deleted).toEqual([]);
    ctx.waterfall = () => [];
    await run.sweep();
    await run.sweep();
    expect(deleted).toEqual(["other", sessionId]);
  });
}

for (const mode of ["normal", "takeover", "pinned", "revoke"]) {
  test("restore deletion registration after " + mode, async ({onTestFinished}) => {
    const directory = await mkdtemp(join(tmpdir(), "local-delete-"));
    onTestFinished(() => rm(directory, {recursive:true, force:true}));
    const {ctx, sessionId, requestId, events, extra, deleted} = fixture();
    const run = handler(ctx, () => {}, directory);
    await run({sessionId, requestId, workspaceId:"w"});
    ctx.sessionPersistence.stat = () => ({header:{id:sessionId}});
    await run.sweep();
    if (mode === "takeover") events.push(extra);
    if (mode === "pinned") ctx.workspaceRegistry.pinnedSessionIds.push(sessionId);
    if (mode === "revoke") await run({sessionId, requestId, workspaceId:null});
    const restarted = handler(ctx, () => {}, directory);
    await restarted.restore();
    await restarted.sweep();
    await restarted.sweep();
    expect(deleted).toEqual(mode === "normal" ? [sessionId] : []);
    ctx.workspaceRegistry.pinnedSessionIds.length = 0;
    const again = handler(ctx, () => {}, directory);
    await again.restore();
    await again.sweep();
    await again.sweep();
    expect(deleted).toEqual(mode === "normal" ? [sessionId] : []);
  });
}

for (const mode of ["activity", "list-error", "delete-error"]) {
  test("retry after late " + mode, async () => {
    const {ctx, sessionId, requestId, deleted} = fixture();
    const run = handler(ctx, () => {});
    await run({sessionId, requestId, workspaceId:"w"});
    const store = ctx.sessionPersistence;
    const {reserveDeletion, list} = store;
    let calls = 0;
    store.list = () => {
      if (++calls === 2 && mode === "list-error") throw Error("busy");
      return list();
    };
    ctx.waterfall = () => calls === 2 && mode === "activity" ? [{kind:"tool-jobs"}] : [];
    if (mode === "delete-error") store.reserveDeletion = () => ({delete(){throw Error("busy")},release(){}});
    if (mode === "activity") await run({sessionId,requestId});
    else await expect(run({sessionId,requestId})).rejects.toThrow("busy");
    expect(deleted).toEqual([]);
    store.reserveDeletion = reserveDeletion;
    ctx.waterfall = () => [];
    await run.sweep();
    await run.sweep();
    expect(deleted).toEqual([sessionId]);
  });
}

test("retry parent after child was already removed", async () => {
  const {ctx, sessionId, requestId, headers, deleted} = fixture();
  const run = handler(ctx, () => {});
  await run({sessionId, requestId, workspaceId:"w"});
  headers.push({header:{id:"other", origin:"subagent", parentSession:sessionId}});
  const store = ctx.sessionPersistence;
  const reserve = store.reserveDeletion;
  store.reserveDeletion = id => id === sessionId ? {delete(){throw Error("busy")},release(){}} : reserve(id);
  await expect(run({sessionId,requestId})).rejects.toThrow("busy");
  expect(deleted).toEqual(["other"]);
  headers.pop();
  store.reserveDeletion = reserve;
  await run.sweep();
  await run.sweep();
  expect(deleted).toEqual(["other", sessionId]);
});

test("retain an edited queued prompt even when DSH preserves its request id", () => {
  const requestId = randomUUID();
  const original = {source:{kind:"user", rpcId:requestId}, content:["initial"]};
  const edited = {...original, content:["edited"]};
  const queued = {type:"agent/inbox/spliced", data:{inserted:[original]}};
  const edit = {type:"agent/inbox/spliced", data:{removedCount:1, inserted:[edited]}};
  const end = {type:"turn/end"};
  expect(ownTurn([queued, {type:"user/message", data:original}, end], requestId)).toBe(true);
  expect(ownTurn([queued, edit, {type:"user/message", data:edited}, end], requestId)).toBe(false);
});
