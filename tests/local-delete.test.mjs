import { test, expect } from "vitest";
import { handler, ownTurn } from "../local-delete/index.mjs";
import { randomUUID } from "node:crypto";

for (const mode of ["normal", "revoke", "unsupported", "question", "child-question", "child-reply", "pin-race", "detach-error", "pinned", "side", "child", "takeover", "lock-race", "active", "old", "queued"]) {
  test("local deletion " + mode, async () => {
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
      sessionQuery:{observeSession:id=>id==="other"?{header:{origin:"subagent"},source:"prepared",events:childEvents,cursor:childEvents.length-1,persistedEventCount:childEvents.length,inheritedEventCount:0,[Symbol.dispose](){}}:({header,source:"prepared",events,cursor:events.length-1,persistedEventCount:events.length,[Symbol.dispose](){}})}
    };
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
