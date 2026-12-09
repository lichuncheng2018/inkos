import { Type } from "@sinclair/typebox";
import type { WorkManifest, RequestDeliveryState } from "../harness/contracts.js";
import type { LLMClient } from "../llm/provider.js";
import { runWithAgentTrajectoryRole } from "../llm/agent-trajectory.js";
import { runWorkerAgentTool } from "./worker-agent.js";

type Scope = NonNullable<RequestDeliveryState["chapterProductionScopes"]>[number];
const ordinal = Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER-1});
const schema = Type.Object({
  authorQuote: Type.String({description:"Exact author passage specifying the chapter prose to produce. Use an empty string when no definite writing range is requested."}),
  ranges: Type.Array(Type.Tuple([ordinal,ordinal]), {description:"Inclusive first and last chapter numbers for each requested writing range, in order. Empty when no definite range applies."}),
}, {additionalProperties:false});

export function registeredChapterNumbers(work: WorkManifest) {
  const numbers = new Set<number>();
  for (const artifact of work.artifacts) {
    if (artifact.kind !== "chapter") continue;
    const revision = artifact.revisions.find(r=>r.id===artifact.currentRevisionId);
    const match = revision && /^source\/chapters\/(\d+)_.*\.md$/u.exec(revision.path);
    if (match) numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a,b)=>a-b);
}

export async function readChapterProductionScope(client: LLMClient, authorRequest: string, work: WorkManifest,
  baseline: WorkManifest | undefined, signal?: AbortSignal): Promise<Scope> {
  const existing=baseline?.id===work.id ? registeredChapterNumbers(baseline) : [];
  const decision=await runWithAgentTrajectoryRole("workflow",()=>runWorkerAgentTool(client,client._piModel!.id,[
    {role:"system",content:"Identify exactly which complete chapters of NEW PROSE the author requires for the named work in this request. Outline counts, volume counts, chapters to preserve, source chapters for another work, reviews, exports and edits of existing prose have separate purposes. Distinguish a request to write chapters from a plan to write them later, an example or an optional suggestion. Resolve a relative writing count against the registered chapters at the start of this request. For a minimum, include the minimum required range; an upper limit alone does not require filling it. Cite the original passage. If no definite production range applies, submit an empty quote and list."},
    {role:"user",content:JSON.stringify({work:work.title,registeredChaptersAtRequestStart:existing,authorRequest})},
  ],{name:"identify_requested_chapter_prose",label:"Identify requested prose chapters",description:"Locate author-specified manuscript ranges.",
    parameters:schema,validate:r=>{
      if(Boolean(r.ranges.length)!==Boolean(r.authorQuote.trim()) || !authorRequest.includes(r.authorQuote) || r.ranges.some(([first,last])=>last<first)){
        throw Object.assign(new Error("Provide ordered chapter intervals supported by the original request."),{code:"CHAPTER_REQUIREMENT_SOURCE_INVALID"});
      }
      return r;
    }},{signal,maxTokens:2048}));
  return {workId:work.id,...decision};
}

export interface ConfirmedChapterRange {
  readonly actionId: string;
  readonly first: number;
  readonly last: number;
}

const WRITE_CHAPTERS_ACTION = "write_chapters";

/** Strip the capability prefix: longform__write_chapters and adaptation__write_chapters are the same writer. */
function actionIdOfTool(toolName: string): string {
  const separator = toolName.indexOf("__");
  return separator >= 0 ? toolName.slice(separator + 2) : toolName;
}

/** A host-confirmed write_chapters action fixes the chapter range the author approved. */
export function confirmedChapterRange(
  action: { readonly replayOnly?: boolean; readonly actionId: string; readonly parameters: Record<string, unknown> } | undefined,
): ConfirmedChapterRange | undefined {
  if (!action || action.replayOnly || action.actionId !== WRITE_CHAPTERS_ACTION) return undefined;
  const first = action.parameters.startChapterNumber;
  const count = action.parameters.chapterCount ?? 1;
  if (typeof first !== "number" || typeof count !== "number" || !Number.isSafeInteger(first) || !Number.isSafeInteger(count)
    || first < 1 || count < 1) return undefined;
  return { actionId: WRITE_CHAPTERS_ACTION, first, last: first + count - 1 };
}

/**
 * A turn resumed after a confirmed write may finish chapters inside the confirmed range,
 * but never extend it: re-reading "写下一章" after the chapter was saved is not a new request.
 * Every chapter writer is covered whatever its capability prefix, and a call without an
 * explicit start chapter is rejected because the writer would default to the next chapter.
 */
export function assertWithinConfirmedChapterRange(range: ConfirmedChapterRange | undefined, toolName: string, args: unknown) {
  if (!range || actionIdOfTool(toolName) !== range.actionId) return;
  const { startChapterNumber, chapterCount = 1 } = (args ?? {}) as { startChapterNumber?: unknown; chapterCount?: unknown };
  const explicit = typeof startChapterNumber === "number" && typeof chapterCount === "number";
  const last = explicit ? startChapterNumber + chapterCount - 1 : undefined;
  if (explicit && last !== undefined && startChapterNumber >= range.first && last <= range.last) return;
  const details = {
    code: "CONFIRMED_CHAPTER_RANGE_EXCEEDED",
    confirmedRange: [range.first, range.last],
    requestedRange: explicit ? [startChapterNumber, last] : null,
    instruction: "The confirmed write action already covers this request. Do not write chapters outside the confirmed range; report the completed chapters instead.",
  };
  throw Object.assign(new Error(JSON.stringify(details)), details);
}

export function assertChapterProductionScope(scope: Scope, work: WorkManifest) {
  const numbers=registeredChapterNumbers(work);
  const missing: Array<[number,number]> = [];
  for (const [first,last] of scope.ranges) {
    let next=first;
    for(const number of numbers){
      if(number<next)continue;
      if(number>last)break;
      if(number>next)missing.push([next,number-1]);
      next=number+1;
    }
    if(next<=last)missing.push([next,last]);
  }
  if(!missing.length)return;
  const details={code:"REQUEST_DELIVERY_INCOMPLETE",missing:[{operation:"write_chapters",reason:"requested_chapters_missing",
    workId:work.id,authorQuote:scope.authorQuote,required:scope.ranges,missingRanges:missing,registeredChapters:numbers}],
    instruction:"Complete the missing manuscript chapters under the original author request, or report the blocker."};
  throw Object.assign(new Error(JSON.stringify(details)),details);
}
