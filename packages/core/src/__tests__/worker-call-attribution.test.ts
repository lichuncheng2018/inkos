import {once} from 'node:events';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {expect,it} from 'vitest';
import {Type} from '@sinclair/typebox';
import {BaseAgent, type AgentContext} from '../agents/base.js';
import {createLLMClient} from '../llm/provider.js';
import {withExecutionEvidence} from '../harness/execution-evidence.js';

/**
 * `trace.agentRole` is "subagent" for every worker, and `skills-applied` /
 * `context-compiled` are not emitted between the consecutive calls of one review
 * pass. Without a name on the call record, a recorded prompt cannot be attributed
 * to the planner, the writer, the reviser or the auditor — which is exactly what
 * has to be answerable when a chapter's quality is traced back.
 */

const API_KEY = 'sk-fixture-secret-value';

class ProseWorker extends BaseAgent {
  get name(): string { return 'writer'; }
  async draft(): Promise<string> {
    return (await this.chat([{role:'user',content:'写第一章'}], {professionalGuidance:false, temperature:0.7})).content;
  }
}

class StructuredWorker extends BaseAgent {
  get name(): string { return 'continuity-auditor'; }
  async audit(): Promise<unknown> {
    const {result} = await this.submitStructured(
      [{role:'user',content:'审第一章'}],
      {name:'submit_audit', label:'Submit audit', description:'Submit the audit.',
        parameters: Type.Object({summary: Type.String()}, {additionalProperties:false})},
      {professionalGuidance:false, maxTokens:256},
    );
    return result;
  }
}

async function withFixtureServer<T>(handler: (body:any)=>unknown, task: (baseUrl:string)=>Promise<T>): Promise<T> {
  const server: Server = createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(handler(body)));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try { return await task('http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1'); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); }
}

function fixtureClient(baseUrl:string): AgentContext['client'] {
  return createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',
    apiKey:API_KEY,baseUrl,apiFormat:'chat',stream:false,thinkingBudget:0});
}

it('names the worker on a text-transport call and keeps the resolved model configuration', async () => {
  const events: Array<{type:string;payload:Record<string,unknown>}> = [];
  const content = await withFixtureServer(
    () => ({choices:[{finish_reason:'stop',message:{content:'草稿'}}]}),
    async (baseUrl) => withExecutionEvidence(
      (type,payload)=>events.push({type,payload}),
      () => new ProseWorker({client:fixtureClient(baseUrl),model:'fixture',projectRoot:process.cwd()}).draft(),
    ),
  );
  expect(content).toBe('草稿');

  const started = events.filter(event=>event.type==='model-call-started').map(event=>event.payload);
  expect(started).toHaveLength(1);
  // The worker name is what makes the writer's prompt findable at all.
  expect(started[0]).toMatchObject({agent:'writer',modality:'text',transport:'text-completion',model:'fixture'});
  expect(started[0]!.config).toMatchObject({service:'custom',api:'openai-completions',temperature:0.7,thinking:'disabled'});
  // The endpoint identifies the service without carrying the path, which can embed a token.
  expect((started[0]!.config as {endpoint?:string}).endpoint).toMatch(/^127\.0\.0\.1:\d+$/);
  expect(JSON.stringify(events)).not.toContain(API_KEY);
}, 20000);

it('names the worker on a tool-transport call', async () => {
  const events: Array<{type:string;payload:Record<string,unknown>}> = [];
  const result = await withFixtureServer(
    (body:any) => ({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{
      id:'submit',type:'function',function:{name:body.tools[0].function.name,arguments:JSON.stringify({summary:'通过'})},
    }]}}]}),
    async (baseUrl) => withExecutionEvidence(
      (type,payload)=>events.push({type,payload}),
      () => new StructuredWorker({client:fixtureClient(baseUrl),model:'fixture',projectRoot:process.cwd()}).audit(),
    ),
  );
  expect(result).toEqual({summary:'通过'});

  const started = events.filter(event=>event.type==='model-call-started').map(event=>event.payload);
  expect(started).toHaveLength(1);
  expect(started[0]).toMatchObject({agent:'continuity-auditor',model:'fixture'});
  expect(started[0]!.config).toMatchObject({api:'openai-completions',thinking:'disabled'});
  expect(JSON.stringify(events)).not.toContain(API_KEY);
}, 20000);

it('leaves the worker unnamed outside a worker turn rather than guessing one', async () => {
  const events: Array<{type:string;payload:Record<string,unknown>}> = [];
  await withFixtureServer(
    () => ({choices:[{finish_reason:'stop',message:{content:'草稿'}}]}),
    async (baseUrl) => withExecutionEvidence(
      (type,payload)=>events.push({type,payload}),
      async () => { const {chatCompletion} = await import('../llm/provider.js');
        await chatCompletion(fixtureClient(baseUrl),'fixture',[{role:'user',content:'写第一章'}]); },
    ),
  );
  const started = events.filter(event=>event.type==='model-call-started').map(event=>event.payload);
  expect(started).toHaveLength(1);
  expect(started[0]).not.toHaveProperty('agent');
}, 20000);
