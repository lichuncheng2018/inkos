import {it,expect} from 'vitest';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWorkManifest,saveWorkManifest} from '../harness/work-store.js';
import {syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {withExecutionEvidence} from '../harness/execution-evidence.js';
import {CHARACTER_REACTION,CHAPTER_CANON,CHAPTER_DECISION,CHAPTER_MOMENTUM,CHAPTER_OUTCOME,CHAPTER_TIMELINE,ContinuityAuditor} from '../agents/continuity.js';
import {createLLMClient} from '../llm/provider.js';
import {TurnArtifactDeliveries} from '../agent/turn-completion.js';
import {ActionResultSchema} from '../harness/contracts.js';
import {fixtureToolCalls,isReviewReadback} from './tool-call-fixtures.js';
import {resolveOperationEvidence} from '../harness/operation-receipts.js';
import {chapterReviewContentHash} from '../utils/chapter-review-hash.js';
import {selectProseCleanupTargets} from '../pipeline/chapter-review.js';

it("asks for a contextual punctuation check only on suspect Chinese dialogue and rechecks the current draft", async () => {
  const calls: string[] = [];
  const code = "prose-readability-dialogue-ending";
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const prompt = JSON.stringify(messages);
    if (!isReviewReadback(messages)) calls.push(prompt);
    const observations = prompt.includes(code) ? [{
      code, assessment: prompt.includes("药田进了只妖鼠。") ? "resolved" : "issue", summary: "对白句末标点",
      sourceRefs: [{ sourceId: "chapter-2", startLine: 3, endLine: 3 }],
    }] : [];
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
      tool_calls: fixtureToolCalls("submit_chapter_review", { summary: "ok", observations }, "review", messages),
    } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
      apiKey: "fixture", baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: "chat", stream: false, thinkingBudget: 0 });
    const auditor = new ContinuityAuditor({ client, model: "fixture", projectRoot: tmpdir() });
    const draft = ["【奖励到账】", "", "“药田进了只妖鼠”", "“哪儿？”", "“我……”", "“等——”", "他写下“东边”。", "「快来」", "“好！”", "“走吧。”"].join("\r\n");
    const options = { language: "zh" as const, contextPackage: { chapter: 2, selectedContext: [] } };
    const result = await auditor.auditChapter("", draft, 2, undefined, options);
    expect(calls[0]).toContain(code);
    expect(calls[0]).toContain("prose-readability-clarity");
    expect(calls[0]).toContain("prose-readability-voice");
    expect(calls[0]).toContain("不要另起标签");
    expect(calls[0]).toContain("保存前必须修好");
    expect(calls[0]).toContain("prose-readability-wording");
    expect(calls[0]).toContain("prose-readability-backstory");
    expect(calls[0]).toContain("prose-readability-dialogue-reply");
    expect(calls[0]).toContain("只引用需要改的答话");
    expect(calls[0]).toContain("有意回避");
    expect(calls[0]).toContain("疑似漏标点的行有 3、8。");
    expect(selectProseCleanupTargets(draft, 2, result).targetLines).toEqual([{ startLine: 3, endLine: 3 }]);
    const fixed = draft.replace("妖鼠”", "妖鼠。”").replace("快来」", "快来！」");
    const recheck = await auditor.auditChapter("", fixed, 2, undefined, { ...options, priorFindings: result.observations });
    expect(recheck.observations[0]?.assessment).toBe("resolved");
    expect(calls[1]).not.toContain("疑似漏标点的行有");
    await auditor.auditChapter("", fixed, 2, undefined, options);
    await auditor.auditChapter("", draft, 2, undefined, { ...options, language: "en" });
    await auditor.auditChapter("", draft, 2, undefined, { ...options, planOnly: true });
    for (const prompt of calls.slice(2)) expect(prompt).not.toContain(code);
    for (const prompt of calls.slice(3)) expect(prompt).not.toMatch(/prose-readability-(wording|backstory)/u);
    expect(calls[3]).toContain("prose-readability-dialogue-reply");
    expect(calls[0]).toContain(CHARACTER_REACTION);
    expect(calls[3]).toContain("what they actually doubt");
    expect(calls[4]).not.toContain(CHARACTER_REACTION);
    expect(calls[4]).not.toContain("prose-readability-dialogue-reply");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20000);

it("checks repeated time claims against adjacent prose in a separate sourced review", async () => {
  const preceding = "周二下午，她亲手把蓝盒送进值班室。";
  const draft = "周三一早，她想起昨天送进去的蓝盒。\n\n她走到值班室。几天前她亲自把蓝盒送到这里。";
  const current = { sourceId: "chapter-2", startLine: 3, endLine: 3 };
  const before = { sourceId: "chapter-1", startLine: 1, endLine: 1 };
  const calls = new Map<string, unknown[]>();
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const name = body.tools[0].function.name;
    const timeline = name === "submit_chapter_timeline";
    const observe = (code: string, assessment: string, sourceRefs: unknown[]) => ({ code, assessment, summary: code, sourceRefs });
    const findings = [
      observe(CHAPTER_CANON, "resolved", [current]), observe(CHAPTER_DECISION, "resolved", [current]), observe(CHARACTER_REACTION, "resolved", [current]), observe(CHAPTER_OUTCOME, "resolved", [current]), observe("story-structure", "resolved", [current]),
      observe(CHAPTER_MOMENTUM, "resolved", [current]),
    ];
    if (!isReviewReadback(body.messages)) calls.set(name, body.messages);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
      tool_calls: fixtureToolCalls(name, timeline ? { assessment: "resolved", summary: name, sourceRefs: [current, before],
        sameSceneEventPairs: [{ previousDayLine: 1, severalDaysBackLine: 3 }] }
        : { summary: name, observations: findings }, name, body.messages),
    } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
      apiKey: "fixture", baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: "chat", stream: false, thinkingBudget: 0 });
    const result = await new ContinuityAuditor({ client, model: "fixture", projectRoot: tmpdir() }).auditChapter("", draft, 2, undefined, {
      language: "zh", contextPackage: { chapter: 2, selectedContext: [] }, autonomous: true, publication: { previousChapter: preceding },
    });
    expect([...calls.keys()]).toEqual(["submit_chapter_review", "submit_chapter_timeline"]);
    const review = JSON.stringify(calls.get("submit_chapter_review"));
    expect(review).toContain("主结果已经发生");
    expect(review).toContain("prose-readability-payoff");
    expect(review).toContain("最想跳过哪里");
    expect(review).toContain("换谁说都一样");
    expect(review).not.toContain("明确写出突破，或该能力已经用上并成立，即无须");
    expect(JSON.stringify(calls.get("submit_chapter_timeline"))).toContain(preceding);
    expect(JSON.stringify(calls.get("submit_chapter_timeline"))).toContain('retrospectiveLines');
    expect(result.observations).toContainEqual(expect.objectContaining({
      code: CHAPTER_TIMELINE, assessment: "issue", origin: "automatic-review", targetHash: chapterReviewContentHash(draft, 2),
      sourceRefs: [expect.objectContaining({ quote: "她走到值班室。几天前她亲自把蓝盒送到这里。" }),
        expect.objectContaining({ quote: "周三一早，她想起昨天送进去的蓝盒。" })],
    }));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20000);

it("does not pause production when a model pairs time references that were never supplied", async () => {
  const preceding = "周二下午，她亲手把蓝盒送进值班室。";
  // Both markers sit on one line, so neither reference group receives it.
  const draft = "周三一早，她走到值班室。\n\n昨晚她又想起前几天送进去的蓝盒。";
  const current = { sourceId: "chapter-2", startLine: 3, endLine: 3 };
  const before = { sourceId: "chapter-1", startLine: 1, endLine: 1 };
  const calls = new Map<string, unknown[]>();
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const name = body.tools[0].function.name;
    const timeline = name === "submit_chapter_timeline";
    const observe = (code: string, assessment: string, sourceRefs: unknown[]) => ({ code, assessment, summary: code, sourceRefs });
    const findings = [
      observe(CHAPTER_CANON, "resolved", [current]), observe(CHAPTER_DECISION, "resolved", [current]), observe(CHARACTER_REACTION, "resolved", [current]), observe(CHAPTER_OUTCOME, "resolved", [current]), observe("story-structure", "resolved", [current]),
      observe(CHAPTER_MOMENTUM, "resolved", [current]),
    ];
    if (!isReviewReadback(body.messages)) calls.set(name, body.messages);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
      tool_calls: fixtureToolCalls(name, timeline ? { assessment: "resolved", summary: name, sourceRefs: [current, before],
        sameSceneEventPairs: [{ previousDayLine: 1, severalDaysBackLine: 3 }] }
        : { summary: name, observations: findings }, name, body.messages),
    } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
      apiKey: "fixture", baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: "chat", stream: false, thinkingBudget: 0 });
    const result = await new ContinuityAuditor({ client, model: "fixture", projectRoot: tmpdir() }).auditChapter("", draft, 2, undefined, {
      language: "zh", contextPackage: { chapter: 2, selectedContext: [] }, autonomous: true, publication: { previousChapter: preceding },
    });
    expect(JSON.stringify(calls.get("submit_chapter_timeline"))).toContain("sameSceneEventPairs 设为 []");
    expect(result.observations).toContainEqual(expect.objectContaining({ code: CHAPTER_TIMELINE, assessment: "resolved" }));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20000);

it("names the valid reference lines when a same-scene pair cites a line outside both groups", async () => {
  const preceding = "周二下午，她亲手把蓝盒送进值班室。";
  const draft = "周三一早，她想起昨天送进去的蓝盒。\n\n她走到值班室。\n\n三天前她亲自把蓝盒送到这里。";
  const current = { sourceId: "chapter-2", startLine: 3, endLine: 3 };
  const before = { sourceId: "chapter-1", startLine: 1, endLine: 1 };
  const errors: string[] = [];
  let timelineCalls = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const name = body.tools[0].function.name;
    const timeline = name === "submit_chapter_timeline";
    const observe = (code: string, assessment: string, sourceRefs: unknown[]) => ({ code, assessment, summary: code, sourceRefs });
    const findings = [
      observe(CHAPTER_CANON, "resolved", [current]), observe(CHAPTER_DECISION, "resolved", [current]), observe(CHARACTER_REACTION, "resolved", [current]), observe(CHAPTER_OUTCOME, "resolved", [current]), observe("story-structure", "resolved", [current]),
      observe(CHAPTER_MOMENTUM, "resolved", [current]),
    ];
    if (timeline) {
      timelineCalls += 1;
      const last = body.messages.filter((message: { role: string }) => message.role === "tool").at(-1);
      if (last?.content) errors.push(String(last.content));
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
      tool_calls: fixtureToolCalls(name, timeline ? { assessment: "resolved", summary: name, sourceRefs: [current, before],
        sameSceneEventPairs: timelineCalls === 1 ? [{ previousDayLine: 1, severalDaysBackLine: 2 }] : [] }
        : { summary: name, observations: findings }, name, body.messages),
    } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
      apiKey: "fixture", baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: "chat", stream: false, thinkingBudget: 0 });
    const result = await new ContinuityAuditor({ client, model: "fixture", projectRoot: tmpdir() }).auditChapter("", draft, 2, undefined, {
      language: "zh", contextPackage: { chapter: 2, selectedContext: [] }, autonomous: true, publication: { previousChapter: preceding },
    });
    expect(timelineCalls).toBe(2);
    expect(errors.join("\n")).toContain('"/sameSceneEventPairs/0/severalDaysBackLine"');
    expect(errors.join("\n")).toContain('"allowedValues":[5]');
    expect(result.observations).toContainEqual(expect.objectContaining({ code: CHAPTER_TIMELINE, assessment: "resolved" }));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20000);

it('reviews a native chapter against its episode baseline and prevents delivery while its scope finding is unresolved',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-chapter-scope-'));const inputs:any[]=[];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const name=body.tools[0].function.name;
  const input=body.messages.filter((m:any)=>m.role==='user'&&m.content.startsWith('{')).map((m:any)=>JSON.parse(m.content)).find((m:any)=>m.comparison);
  if(!isReviewReadback(body.messages))inputs.push(input);
  const observation={code:'FIXTURE_EDIT_SCOPE',category:'scope',assessment:inputs.length===1?'issue':'resolved',summary:'Fixture scope assessment against before/current source.',sourceRefs:[{sourceId:'chapter-1',startLine:1,endLine:1},{sourceId:input.comparison.sourceId,startLine:1,endLine:1}]};
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:fixtureToolCalls(name,{summary:'Scoped chapter review.',observations:[observation,...[CHAPTER_DECISION,CHARACTER_REACTION].map(code=>({code,category:'quality',assessment:'resolved',summary:'No pivotal choice or reaction.',sourceRefs:[{sourceId:'chapter-1',startLine:1,endLine:1}]}))]},'review-'+inputs.length,body.messages)}}]}));
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  await saveWorkManifest(root,createWorkManifest({id:'book',title:'Gallery',profileId:'longform-novel',language:'en'}));await mkdir(join(root,'works/book/source/chapters'),{recursive:true});
  const path='works/book/source/chapters/0001_Closing.md';
  const initialBody='Nora opens the gallery.\n\nShe checks the clock.\n';
  const before=await syncWorkSourceArtifacts({projectRoot:root,workId:'book',accept:true,writes:[{relativePath:path,content:'# Chapter 1: Closing\n\n'+initialBody}]});
  const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,temperature:0,thinkingBudget:0});
  const auditor=new ContinuityAuditor({client,model:'fixture',projectRoot:root,bookId:'book'}),deliveries=new TurnArtifactDeliveries();
  for(const [index,body] of ['Eli closes the gallery.\n\nShe checks the time on her watch.\n','Nora opens the gallery.\n\nShe checks the time on her watch.\n'].entries()){
   const current=await syncWorkSourceArtifacts({projectRoot:root,workId:'book',accept:true,writes:[{relativePath:path,content:'# Chapter 1: Closing\n\n'+body}]});
   const review=await withExecutionEvidence(()=>{},()=>auditor.auditChapter('',body,1,undefined,{
    language:'en',contextPackage:{chapter:1,selectedContext:[]},
    chapterMemo:{chapter:1,goal:'Nora opens the gallery.',body:'## Scenes\n- Nora opens the gallery.\n## Notes\n- Author deadline: Nora opens the gallery by word 500.\n- Nora has the key.',threadRefs:[]},
   }),undefined,before,'Change only the final paragraph, preserving the first paragraph; review the result.');
   const planSource=inputs[index].sources.find((source:{sourceId:string})=>source.sourceId==='chapter-1-plan');
   expect(JSON.stringify(planSource)).toContain('Nora has the key.');
   expect(JSON.stringify(planSource)).not.toContain('Author deadline');
   expect(inputs[index]).not.toHaveProperty('authorDeadlineCutoffs');
   expect(review.reviewedArtifact).toEqual({workId:'book',artifactId:current.artifacts[0]!.id,revisionId:current.artifacts[0]!.currentRevisionId});
   expect(inputs[index].comparison).toMatchObject({scope:'episode_start',before:{revisionId:before.artifacts[0]!.currentRevisionId},after:{revisionId:current.artifacts[0]!.currentRevisionId}});
   deliveries.observe(ActionResultSchema.parse({status:'success',summary:review.summary,artifacts:[],observations:review.observations,data:{kind:'chapter_review',workId:'book',reviewedArtifact:review.reviewedArtifact,observations:review.observations}}));
   if(index===0)await expect(deliveries.validate(root)).rejects.toMatchObject({code:'TURN_REVISION_SCOPE_UNRESOLVED'});
   else await expect(deliveries.validate(root)).resolves.toBeUndefined();
  }
  expect(inputs).toHaveLength(2);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);

it("requests the sourced review at 32768 and caps it at the client model maximum", async () => {
  const draft = "Nora opens the gallery.\n\nShe checks the clock.\n";
  const current = { sourceId: "chapter-1", startLine: 1, endLine: 1 };
  const observed: number[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const name = body.tools[0].function.name;
    if (name === "submit_chapter_review" && !isReviewReadback(body.messages)) observed.push(body.max_tokens);
    const observe = (code: string) => ({ code, assessment: "resolved", summary: code, sourceRefs: [current] });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
      tool_calls: fixtureToolCalls(name, { summary: name, observations: [
        observe(CHAPTER_CANON), observe(CHAPTER_DECISION), observe(CHAPTER_OUTCOME), observe("story-structure"), observe(CHAPTER_MOMENTUM),
      ] }, name, body.messages),
    } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const audit = (maxTokens: number) => {
      const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
        apiKey: "fixture", baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: "chat", stream: false, thinkingBudget: 0 });
      // A low-cap model: the doubled review budget must not exceed the client maximum.
      (client.defaults as { maxTokens: number }).maxTokens = maxTokens;
      return new ContinuityAuditor({ client, model: "fixture", projectRoot: tmpdir() }).auditChapter("", draft, 1, undefined, {
        language: "en", contextPackage: { chapter: 1, selectedContext: [] },
      });
    };
    await audit(65_536);
    await audit(8_192);
    expect(observed).toEqual([32_768, 8_192]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20000);

it('keeps batch review findings on their own chapter and clears them after that chapter is repaired and reviewed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inkos-batch-review-'));
 try{
  await saveWorkManifest(root,createWorkManifest({id:'book',title:'Gallery',profileId:'longform-novel',language:'en'}));
  await mkdir(join(root,'works/book/source/chapters'),{recursive:true});
  const bodies=['Nora keeps the gallery key.','Eli keeps the same gallery key.'];
  const paths=['works/book/source/chapters/0001_Opening.md','works/book/source/chapters/0002_Closing.md'];
  const persist=()=>syncWorkSourceArtifacts({projectRoot:root,workId:'book',accept:true,writes:bodies.map((body,index)=>({relativePath:paths[index]!,content:`# Chapter ${index+1}\n\n${body}\n`}))});
  const before=await persist(),deliveries=new TurnArtifactDeliveries();
  const target=before.artifacts.find(a=>a.revisions.some(r=>r.path==='source/chapters/0002_Closing.md'))!;
  const issue={code:'FIXTURE_POSSESSION',summary:'Two chapters assign the same key to different people without a handover.',assessment:'issue' as const,category:'quality' as const,evidence:[],targetHash:chapterReviewContentHash(bodies[1]!,2)};
  const details={kind:'chapters_written',workId:'book',chapters:[{chapterNumber:1,observations:[]},{chapterNumber:2,observations:[issue]}],reviewedChapters:bodies.map((body,index)=>({chapterNumber:index+1,contentHash:chapterReviewContentHash(body,index+1)})),observations:[issue]};
  const observe=async(data:typeof details|{kind:string;workId:string;reviewedChapters:Array<{chapterNumber:number;contentHash:string}>;observations:[]})=>{
   const evidence=await resolveOperationEvidence(root,data,data.observations);
   deliveries.observe(ActionResultSchema.parse({status:'success',summary:'Chapter review completed.',artifacts:[],...evidence,data:{...data,observations:evidence.observations}}));
  };
  await observe(details);
  const restored=new TurnArtifactDeliveries();
  const recordedSources=before.artifacts.map(artifact=>{const revision=artifact.revisions.find(r=>r.id===artifact.currentRevisionId)!;return{workId:'book',artifactId:artifact.id,revisionId:revision.id,path:revision.path};});
  const recordedReceipts=(await resolveOperationEvidence(root,details,details.observations)).operationReceipts;
  restored.observe(ActionResultSchema.parse({status:'success',summary:'Recorded batch before source binding.',artifacts:recordedSources,operationReceipts:recordedReceipts,observations:details.observations,data:details}));
  expect(await restored.qualityFindings(root)).toEqual(await deliveries.qualityFindings(root));
  await expect(deliveries.validate(root)).resolves.toBeUndefined();
  expect((await deliveries.qualityFindings(root)).map(finding=>({artifactId:finding.artifactId,codes:finding.observations.map(item=>item.code)})))
    .toEqual([{artifactId:target.id,codes:[issue.code]}]);
  bodies[1]='Nora hands the gallery key to Eli.';await persist();
  await observe({kind:'chapter_revision',workId:'book',reviewedChapters:[{chapterNumber:2,contentHash:chapterReviewContentHash(bodies[1],2)}],observations:[]});
  await expect(deliveries.validate(root)).resolves.toBeUndefined();
  expect(await deliveries.qualityFindings(root)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
