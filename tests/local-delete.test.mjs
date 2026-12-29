import { test, expect } from "vitest";
import { handler } from "../local-delete/index.mjs";
import { randomUUID } from "node:crypto";

for (const mode of ["normal", "pin-race", "detach-error", "pinned", "side", "child", "takeover", "lock-race", "active", "old", "queued"]) {
  test("local deletion " + mode, async () => {
    const sessionId = "session-" + randomUUID(), requestId = randomUUID();
    const header = {id:sessionId};
    const headers = [{header}];
    const events = [{type:"user/message",data:{source:{kind:"user",rpcId:requestId}}},{type:"turn/end"}];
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
      sessionPersistence:{stat(){},list:()=>headers,reserveDeletion(id){
        held.add(id);
        if(mode==="lock-race")events.push(extra);
        return {delete(){expect(held.has(id)).toBe(true);deleted.push(id);if(mode==="pin-race")ctx.workspaceRegistry.pinnedSessionIds.push(sessionId)},release(){held.delete(id)}};
      }},
      sessionQuery:{observeSession:id=>id==="other"?{header:{origin:"subagent"},source:"prepared",events:[{type:"turn/end"}],cursor:0,persistedEventCount:1,inheritedEventCount:0,[Symbol.dispose](){}}:({header,source:"prepared",events,cursor:events.length-1,persistedEventCount:events.length,[Symbol.dispose](){}})}
    };
    const run=handler(ctx,()=>{});
    if(mode!=="old")await run({sessionId,requestId,workspaceId:"w"});
    if(mode==="pinned")ctx.workspaceRegistry.pinnedSessionIds.push(sessionId);
    if(mode==="side"||mode==="child"||mode==="pin-race")headers.push({header:{id:"other",origin:mode==="side"?"side":"subagent",parentSession:sessionId}});
    if(mode==="child")ctx.workspaceRegistry.pinnedSessionIds.push("other");
    if(mode==="takeover")events.push(extra);
    if(mode==="queued")agent.inbox.nextTurn.push(extra);
    const result=await run({sessionId,requestId});
    if(mode==="detach-error")expect(result).toMatchObject({deleted:true,error:"Workspace cleanup failed"});
    expect(deleted).toEqual(mode==="normal"||mode==="detach-error"?[sessionId]:mode==="pin-race"?["other"]:[]);
    expect(held.size).toBe(0);
  });
}
