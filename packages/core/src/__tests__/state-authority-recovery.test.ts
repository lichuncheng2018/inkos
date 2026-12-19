import {expect,it,vi} from 'vitest';
import {validateChapterTruthPersistence} from '../pipeline/chapter-truth-validation.js';
import type {WriteChapterOutput} from '../agents/writer.js';
import type {ValidationResult} from '../agents/state-validator.js';
import {StateValidatorAgent} from '../agents/state-validator.js';
import {createLLMClient} from '../llm/provider.js';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {withExecutionEvidence} from '../harness/execution-evidence.js';
import {createWorkManifest} from '../harness/work-store.js';
import {prepareWorkerMessages} from '../agents/base.js';
import {applyRuntimeStateDelta, type RuntimeStateSnapshot} from '../state/state-reducer.js';
import {renderCurrentStateProjection,renderHooksProjection} from '../state/state-projections.js';
import {reconcileChapterStateAfterReview} from '../pipeline/chapter-state-recovery.js';
import {WriterAgent} from '../agents/writer.js';
import {withStateProjectionContext} from '../agents/state-validator.js';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const recoveryParams=(overrides:Record<string,unknown>)=>({
  writer:{settleChapterState:vi.fn()},
  validator:{validate:vi.fn()},
  book:{} as never,
  bookDir:'/unused',
  chapterNumber:2,
  title:'Move',
  content:'Nina enters the hall.',
  reducedControlInput:{chapterIntent:'Record the current scene.',contextPackage:{} as never},
  oldState:'Baseline',
  oldHooks:'No hooks',
  originalValidation:{consistent:false,reconciliationRequired:true,observations:[
    {code:'state-reconciliation:fact-0',summary:'Nina has moved.',evidence:[]},
  ]} as ValidationResult,
  language:'en' as const,
  ...overrides,
});

it('resolves reconciliation across multiple attempts and passes the previous settlement forward',async()=>{
  const delta=(object:string)=>({chapter:2,factOps:{upsert:[{subject:'Nina',predicate:'location',object}],expire:[]},
    hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]});
  const first={runtimeStateDelta:delta('gallery')} as unknown as WriteChapterOutput;
  const second={runtimeStateDelta:delta('hall')} as unknown as WriteChapterOutput;
  const settleChapterState=vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const validate=vi.fn<(...args:unknown[])=>Promise<ValidationResult>>()
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[
      {code:'state-reconciliation:fact-0',summary:'Nina has moved to the hall.',evidence:[]}]})
    .mockResolvedValueOnce({consistent:true,reconciliationRequired:false,observations:[]});
  const result=await reconcileChapterStateAfterReview(recoveryParams({
    writer:{settleChapterState},
    validator:{validate},
    initialOutput:{runtimeStateDelta:delta('pocket')} as unknown as WriteChapterOutput,
  }));
  expect(result).toMatchObject({kind:'reconciled',output:second});
  expect(settleChapterState).toHaveBeenCalledTimes(2);
  expect(settleChapterState.mock.calls[0]![0].previousSettlement).toEqual({runtimeStateDelta:delta('pocket'),runtimeStateSnapshot:undefined});
  expect(settleChapterState.mock.calls[1]![0].previousSettlement).toEqual({runtimeStateDelta:delta('gallery'),runtimeStateSnapshot:undefined});
  expect(settleChapterState.mock.calls[1]![0].validationFeedback).toContain('[state-reconciliation:fact-0]');
});

it('breaks early on an identical stall and stops after maxAttempts when unresolved',async()=>{
  const stalled={runtimeStateDelta:{chapter:2,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]}} as unknown as WriteChapterOutput;
  const settleChapterState=vi.fn().mockResolvedValue(stalled);
  const validate=vi.fn<(...args:unknown[])=>Promise<ValidationResult>>().mockResolvedValue({
    consistent:false,reconciliationRequired:true,
    observations:[{code:'state-reconciliation:fact-0',summary:'Still wrong.',evidence:[]}],
  });
  const earlyBreak=await reconcileChapterStateAfterReview(recoveryParams({writer:{settleChapterState},validator:{validate}}));
  expect(earlyBreak.kind).toBe('unresolved');
  expect(settleChapterState).toHaveBeenCalledTimes(2);
  expect(earlyBreak.output).toBe(stalled);

  settleChapterState.mockClear();
  const distinct=vi.fn<(...args:unknown[])=>Promise<ValidationResult>>()
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[{code:'a',summary:'one',evidence:[]}]})
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[{code:'b',summary:'two',evidence:[]}]})
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[{code:'c',summary:'three',evidence:[]}]});
  const exhausted=await reconcileChapterStateAfterReview(recoveryParams({writer:{settleChapterState},validator:{validate:distinct}}));
  expect(exhausted.kind).toBe('unresolved');
  expect(settleChapterState).toHaveBeenCalledTimes(3);
});

it('feeds the previous delta and referenced ids into settlement and backfills before on updated facts',async()=>{
  const bookDir=join(tmpdir(),`inkos-previous-settlement-${Date.now()}`);
  await mkdir(join(bookDir,'story'),{recursive:true});
  await writeFile(join(bookDir,'story/book_rules.md'),'rules','utf8');
  await writeFile(join(bookDir,'story/book_rules.json'),JSON.stringify({version:'2',prohibitions:[],enableFullCastTracking:false,allowedDeviations:[]}),'utf8');
  const baseline:RuntimeStateSnapshot={manifest:{schemaVersion:2,language:'en',lastAppliedChapter:1,projectionVersion:1},
    currentState:{chapter:1,facts:[{subject:'Nina',predicate:'location',object:'gallery',validFromChapter:1,validUntilChapter:null,sourceChapter:1}]},
    hooks:{hooks:[]},chapterSummaries:{rows:[]}};
  const proposed:RuntimeStateSnapshot={manifest:{...baseline.manifest,lastAppliedChapter:2},
    currentState:{chapter:2,facts:[{subject:'Nina',predicate:'location',object:'hall',validFromChapter:2,validUntilChapter:null,sourceChapter:2},
      {subject:'Nina',predicate:'location',object:'gallery',validFromChapter:1,validUntilChapter:1,sourceChapter:1}]},
    hooks:{hooks:[]},chapterSummaries:{rows:[]}};
  const delta={chapter:2,factOps:{upsert:[{subject:'Nina',predicate:'location',object:'hall'}],expire:[]},
    hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],
    chapterSummary:{chapter:2,title:'Move',characters:'Nina',events:'-',stateChanges:'-',hookActivity:'-',mood:'-',chapterType:'-'}};

  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:`call-${requests.length}`,type:'function',function:{
      name:'submit_runtime_state_delta',arguments:JSON.stringify({postSettlement:'ok',...delta,chapterSummary:{...delta.chapterSummary,chapter:undefined}})}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  const validatorRequests:any[]=[];
  const validatorServer=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());validatorRequests.push(body);
    const input=JSON.parse(body.messages.find((m:any)=>m.role==='user').content);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:`v-${validatorRequests.length}`,type:'function',function:{
      name:'submit_state_validation',arguments:JSON.stringify({correctionIds:[],observations:''})}}]}}]}));
    return input;
  });validatorServer.listen(0,'127.0.0.1');await once(validatorServer,'listening');
  try{
    const port=(server.address() as {port:number}).port;
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const writer=new WriterAgent({client,model:'fixture',projectRoot:'/tmp'});
    const output=await writer.settleChapterState({
      book:{language:'en'} as never,bookDir,chapterNumber:2,title:'Move',content:'Nina enters the hall.',
      baselineSnapshot:baseline,chapterIntent:'Record the current scene.',contextPackage:{chapter:2,selectedContext:[]} as never,
      validationFeedback:'- [state-reconciliation:fact-0] Nina has moved to the hall.',
      previousSettlement:{runtimeStateDelta:delta as never,runtimeStateSnapshot:proposed},
    });
    expect(output.runtimeStateDelta).toMatchObject({chapter:2});
    const prompt=requests[0].messages.find((m:any)=>m.role==='user').content;
    expect(prompt).toContain('previousDelta');
    expect(prompt).toContain('"id":"fact-0"');
    expect(prompt).toContain('"id":"fact-1"');
    expect(prompt.indexOf('## Previous settlement')).toBeLessThan(prompt.indexOf('## Chapter body'));

    const validatorClient=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(validatorServer.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const validator=new StateValidatorAgent({client:validatorClient,model:'fixture',projectRoot:'/tmp'});
    await validator.validate('Nina enters the hall.',2,renderCurrentStateProjection(baseline.currentState,'en'),
      renderCurrentStateProjection(proposed.currentState,'en'),renderHooksProjection(baseline.hooks,'en'),
      renderHooksProjection(proposed.hooks,'en'),'en',withStateProjectionContext({},baseline,proposed));
    const targets=JSON.parse(validatorRequests[0].messages.find((m:any)=>m.role==='user').content).targets;
    expect(targets.find((t:any)=>t.id==='fact-0').before).toMatchObject({subject:'Nina',predicate:'location',object:'gallery'});
  }finally{
    for(const s of [server,validatorServer]){s.closeAllConnections();await new Promise<void>((resolve,reject)=>s.close(error=>error?reject(error):resolve()));}
  }
},20000);

it('binds reconciliation to proposed records and rechecks the repaired snapshot against the same baseline',async()=>{
  const baseline:RuntimeStateSnapshot={manifest:{schemaVersion:2,language:'en',lastAppliedChapter:1,projectionVersion:1},
    currentState:{chapter:1,facts:[{subject:'Nina',predicate:'location',object:'gallery',validFromChapter:1,validUntilChapter:null,sourceChapter:1},
      {subject:'key',predicate:'location',object:'pocket',validFromChapter:1,validUntilChapter:null,sourceChapter:1}]},hooks:{hooks:[]},chapterSummaries:{rows:[]}};
  const chapter='Nina leaves the key on the desk and enters the hall.';
  const unchanged={...baseline,currentState:{...baseline.currentState,chapter:2},manifest:{...baseline.manifest,lastAppliedChapter:2}};
  const corrected=applyRuntimeStateDelta({snapshot:baseline,delta:{chapter:2,factOps:{upsert:[{subject:'Nina',predicate:'location',object:'hall'},{subject:'key',predicate:'location',object:'desk'}],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]}});
  const output=(snapshot:RuntimeStateSnapshot)=>({chapterNumber:2,title:'Move',content:chapter,runtimeStateSnapshot:snapshot,
    updatedState:renderCurrentStateProjection(snapshot.currentState,'en'),updatedHooks:renderHooksProjection(snapshot.hooks,'en')} as WriteChapterOutput);
  const requests:any[]=[],validationInputs:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    const input=JSON.parse(body.messages.find((m:any)=>m.role==='user').content);
    validationInputs.push(input);
    const call=(name:string,args:unknown,i:number)=>({id:`state-${requests.length}-${i}`,type:'function',function:{name,arguments:JSON.stringify(args)}});
    const correction=(targetId:string,reason:string,i:number)=>call('record_state_correction',
      {targetId,reason,sourceRefs:[{sourceId:'chapter',startLine:1,endLine:1}]},i);
    const receipts=body.messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content))
      .filter((m:any)=>typeof m.correctionId==='number');
    const calls=requests.length===1?[correction('previous-fact-0','Nina has moved.',1)]
      :requests.length===2?[correction('fact-0','Nina has moved to the hall.',1),correction('fact-1','The key is on the desk.',2)]
      :[call('submit_state_validation',{correctionIds:receipts.map((r:any)=>r.correctionId),
        observations:receipts.length?'The outline omits the room color; that is not a projection correction.':''},1)];
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:calls}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const settleChapterState=vi.fn().mockResolvedValue(output(corrected));
    const result=await validateChapterTruthPersistence({writer:{settleChapterState},validator:new StateValidatorAgent({client,model:'fixture',projectRoot:'/tmp'}),book:{} as never,bookDir:'/unused',chapterNumber:2,title:'Move',content:chapter,persistenceOutput:output(unchanged),previousTruth:{oldState:renderCurrentStateProjection(baseline.currentState,'en'),oldHooks:renderHooksProjection(baseline.hooks,'en'),snapshot:baseline},authorityContext:{storyFrame:'A future scene will end at the garden.',bookRules:'Build dramatic scenes.'},reducedControlInput:{chapterIntent:'Record the current scene.',contextPackage:{chapter:2,selectedContext:[]}},language:'en',logWarn:()=>{}});
    expect(requests).toHaveLength(4);
    expect(validationInputs.map(input=>input.sources.map((source:any)=>source.sourceId))).toEqual([['chapter'],['chapter'],['chapter'],['chapter']]);
    expect(validationInputs.map(input=>Object.fromEntries(input.targets.filter((t:any)=>t.active).map((t:any)=>[t.after.subject,t.after.object])))).toEqual([
      {Nina:'gallery',key:'pocket'},{Nina:'gallery',key:'pocket'},{Nina:'gallery',key:'pocket'},{Nina:'hall',key:'desk'},
    ]);
    expect(JSON.parse(requests[1].messages.find((m:any)=>m.role==='tool').content)).toMatchObject({code:'STATE_CORRECTION_TARGET_INVALID'});
    expect(settleChapterState).toHaveBeenCalledTimes(1);
    const feedback=settleChapterState.mock.calls[0]![0].validationFeedback;
    expect(feedback).toContain('[state-reconciliation:fact-0]');expect(feedback).toContain('[state-reconciliation:fact-1]');expect(feedback).not.toContain('[state-projection-review]');
    expect(result.validation).toMatchObject({consistent:true,reconciliationRequired:false});expect(result.persistenceOutput.runtimeStateSnapshot).toEqual(corrected);
  }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
},15000);

it('retains the same authority context through initial validation and settlement reconciliation',async()=>{
  const authority={storyFrame:'Current author-approved setting',bookRules:'Current professional boundary',chapterSummaries:'Earlier chapters only'};
  const initial={updatedState:'Initial projection',updatedHooks:'Prior hooks'} as WriteChapterOutput;
  const corrected={...initial,updatedState:'Reconciled projection'};
  const validate=vi.fn<(...args:unknown[])=>Promise<ValidationResult>>()
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[]})
    .mockResolvedValueOnce({consistent:true,reconciliationRequired:false,observations:[]});
  const settleChapterState=vi.fn().mockResolvedValue(corrected);
  const result=await validateChapterTruthPersistence({writer:{settleChapterState},validator:{validate},book:{} as never,bookDir:'/unused',chapterNumber:1,title:'Chapter',content:'Current chapter',persistenceOutput:initial,previousTruth:{oldState:'Baseline',oldHooks:'Prior hooks'},authorityContext:authority,reducedControlInput:{chapterIntent:'Current intent',contextPackage:{} as never},language:'en',logWarn:()=>{}});
  expect(validate).toHaveBeenCalledTimes(2);
  expect(validate.mock.calls.map(args=>args[7])).toEqual([authority,authority]);
  expect(settleChapterState).toHaveBeenCalledTimes(1);
  expect(result.persistenceOutput).toBe(corrected);
  expect(result.validation).toMatchObject({consistent:true,reconciliationRequired:false});
});

it('checks an unchanged projection against new chapter facts and requires a concrete reconciliation report',async()=>{
  const requests:Array<{messages:Array<{role:string,content:string}>}>=[];
  const report='## Projection mismatch\nThe declared workshop location must remain attached to the character.';
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const args={reconciliationRequired:true,reportMarkdown:requests.length===1?'':report};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write(`data: ${JSON.stringify({id:'state',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'state-'+requests.length,type:'function',function:{name:'submit_state_validation',arguments:JSON.stringify(args)}}]},finish_reason:null}]})}\n\n`);
    res.end(`data: ${JSON.stringify({id:'state',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:true,temperature:0,thinkingBudget:0});
    const methods:unknown[]=[];
    const work=createWorkManifest({id:'work',title:'Work',profileId:'longform-novel',language:'en'});
    const inputs=[{role:'user' as const,content:JSON.stringify({previous:{location:'hall'},proposed:{location:'gallery'}})}];
    const prepared=await withExecutionEvidence(()=>{},()=>prepareWorkerMessages({client,projectRoot:'/tmp'},inputs,8192,'state-validator',false),undefined,work,'Revise the chapter ending.');
    expect(prepared).toEqual(inputs);
    const state='Mara is in the gallery.';
    const result=await withExecutionEvidence((type,payload)=>{if(type==='skills-applied')methods.push(payload.skills);},()=>new StateValidatorAgent({client,model:'fixture',projectRoot:'/tmp'}).validate('Mara leaves the gallery and enters the workshop.',1,state,state,'No pending hooks','No pending hooks','en',{storyFrame:'Mara is the curator.'}),undefined,work);
    expect(result).toMatchObject({consistent:false,reconciliationRequired:true,observations:[{code:'state-reconciliation',category:'execution',assessment:'issue'}]});
    expect(methods).toEqual([[]]);
    const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
    expect(sha(result.observations[0].summary)).toBe(sha(report));
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].messages.find(m=>m.role==='tool')!.content)).toMatchObject({code:'STATE_RECONCILIATION_REASON_REQUIRED'});
  }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
},15000);

it('tells settlement that planned totals in the chapter intent are not ledger facts',async()=>{
  const bookDir=join(tmpdir(),`inkos-planned-totals-${Date.now()}`);
  await mkdir(join(bookDir,'story'),{recursive:true});
  await writeFile(join(bookDir,'story/book_rules.md'),'rules','utf8');
  await writeFile(join(bookDir,'story/book_rules.json'),JSON.stringify({version:'2',prohibitions:[],enableFullCastTracking:false,allowedDeviations:[]}),'utf8');
  const baseline:RuntimeStateSnapshot={manifest:{schemaVersion:2,language:'zh',lastAppliedChapter:1,projectionVersion:1},
    currentState:{chapter:1,facts:[{subject:'张椿承',predicate:'本章灵石流水',object:'章内净增十块',validFromChapter:1,validUntilChapter:null,sourceChapter:1}]},
    hooks:{hooks:[]},chapterSummaries:{rows:[]}};
  const delta={chapter:2,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],
    chapterSummary:{chapter:2,title:'救苗',characters:'张椿承',events:'-',stateChanges:'-',hookActivity:'-',mood:'-',chapterType:'-'}};
  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:`call-${requests.length}`,type:'function',function:{
      name:'submit_runtime_state_delta',arguments:JSON.stringify({postSettlement:'ok',...delta,chapterSummary:{...delta.chapterSummary,chapter:undefined}})}}]}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const writer=new WriterAgent({client,model:'fixture',projectRoot:'/tmp'});
    const intent='- 钱财：D2结束时共13块。D3下品灵石奖励10块，共23块；D4救苗赏钱4块，共37块。';
    await writer.settleChapterState({
      book:{language:'zh'} as never,bookDir,chapterNumber:2,title:'救苗',content:'宋青禾数了四块灵石给他。',
      baselineSnapshot:baseline,chapterIntent:intent,contextPackage:{chapter:2,selectedContext:[]} as never,
    });
    const prompt:string=requests[0].messages.find((m:any)=>m.role==='user').content;
    const rule=prompt.indexOf('预先写好的数量、累计和余额');
    expect(rule).toBeGreaterThan(prompt.indexOf('## 本章控制输入'));
    expect(rule).toBeLessThan(prompt.indexOf(intent));
    expect(prompt).toContain('基线没有期初数时，不要用计划里的总数补上');
  }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
},15000);
