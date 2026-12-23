import {createHash} from 'node:crypto';
import {readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import { ReaderSnapshot } from "./serial-reader.js";
import { ObservationSchema } from "../models/observation.js";
import type { AuditResult } from "../agents/continuity.js";
import {LengthSpecSchema, type LengthSpec} from '../models/length-governance.js';
import type {ReviseOutput} from '../agents/reviser.js';
import {assertChapterLength,countChapterLength} from '../utils/length-metrics.js';
import {assertSafeBookId} from '../utils/book-id.js';
import {commitAtomicFileSet} from '../utils/atomic-file-set.js';

const SettlementInput=z.object({authorityHash:z.string(),contentHash:z.string(),editPermission:z.object({
  basis:z.literal('original_author_request'),selectedOriginalText:z.array(z.string()),surroundingText:z.literal('protected'),
}).strict().optional()}).strict();
const CandidateReview = z.object({ summary: z.string(), reviewedContentHash: z.string(), publicationReviewKey: z.string().optional(), observations: z.array(ObservationSchema) }).strict();
/** The kept prose passed every publication check under this plan. Later phases
 * (plan reconciliation, state settlement, publication) resume from here. */
const AcceptedChapter=z.object({contentHash:z.string(),writerCount:z.number().int().nonnegative(),revisionApplied:z.boolean(),
  // Existing checkpoints used the automatic polish flag to mark the final check.
  finalChecked:z.boolean().optional(),polished:z.boolean().optional(),
  readerSnapshot:ReaderSnapshot.optional(),writeInput:z.record(z.string(),z.unknown())}).strict();
// A valid edit is durable before its audit. It is not permission to publish.
const EditorialProgress = z.object({
  contentHash: z.string(), writerCount: z.number(), revisionApplied: z.boolean(),
  followUp: z.boolean(), prior: z.array(ObservationSchema), polishComparison: z.string().optional(),
}).strict();
export type EditorialState = Omit<z.infer<typeof EditorialProgress>, "contentHash">;

const SavedCandidate=z.object({version:z.union([z.literal(1),z.literal(2)]),identity:z.string(),writingRequest:z.string().optional(),customLength:z.boolean().optional(),approvedOpening:z.string().optional(),planInput:z.record(z.string(),z.unknown()).optional(),lengthSpec:LengthSpecSchema.optional(),title:z.string().optional(),content:z.string().min(1),count:z.number().int().nonnegative(),distance:z.number().nonnegative(),reviewRank:z.number().nonnegative().optional(),review:CandidateReview.optional(),editorial:EditorialProgress.optional(),settlementInput:SettlementInput.optional(),accepted:AcceptedChapter.optional()}).strict();
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');

export function editorialState(draft: z.infer<typeof SavedCandidate> | undefined): EditorialState | undefined {
  if (!draft) return;
  const progress = draft.editorial ?? ((draft.accepted?.finalChecked ?? draft.accepted?.polished) ? draft.accepted : undefined);
  if (!progress || progress.contentHash !== hash(draft.content)) return;
  return { writerCount: progress.writerCount, revisionApplied: progress.revisionApplied,
    polishComparison: draft.editorial?.polishComparison, followUp: draft.editorial?.followUp ?? false, prior: draft.editorial?.prior ?? [] };
}

function candidatePath(bookId:string,chapterNumber:number){
  return join('.inkos','chapter-revision-candidates',assertSafeBookId(bookId),`${chapterNumber}.json`);
}

/** Edit only the pending file under the book lock. Its original writing identity
 * stays intact, so resuming production still requires an exact source/request match. */
export async function pendingChapterCandidate(projectRoot: string, bookId: string, chapterNumber: number, fallback: LengthSpec) {
  const relativePath = candidatePath(bookId, chapterNumber);
  const path = join(projectRoot, relativePath);
  const raw = await readFile(path, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (raw === undefined) return;
  const draft = SavedCandidate.parse(JSON.parse(raw));
  if (draft.version !== 2 || draft.settlementInput || draft.accepted || !draft.title) return;
  const lengthSpec = draft.lengthSpec ?? fallback;
  return { draft, lengthSpec, async replace(content: string) {
    assertChapterLength(content, lengthSpec);
    const count = countChapterLength(content, lengthSpec.countingMode);
    if (await readFile(path, "utf8") !== raw) throw new Error("Chapter candidate changed during revision.");
    // New prose has no valid audit, ranking or settlement checkpoint.
    const progress = editorialState(draft);
    const next = SavedCandidate.parse({ version: 2, identity: draft.identity, title: draft.title,
      editorial: progress && { ...progress, contentHash: hash(content), prior: [], followUp: false, revisionApplied: true },
      content, count, distance: 0, lengthSpec, writingRequest: draft.writingRequest, customLength: draft.customLength, approvedOpening: draft.approvedOpening, planInput: draft.planInput });
    await commitAtomicFileSet({ rootDir: projectRoot, writes: [{ relativePath, content: JSON.stringify(next, null, 2) + "\n" }] });
  }};
}

export async function writingCheckpoint(projectRoot: string, bookId: string, chapterNumber: number) {
  const path = join(projectRoot, candidatePath(bookId, chapterNumber));
  try {
    const draft = SavedCandidate.parse(JSON.parse(await readFile(path, "utf8")));
    if (draft.version === 2 && !draft.settlementInput && draft.title) return draft;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function removeChapterCandidate(projectRoot:string,bookId:string,chapterNumber:number){
  await rm(join(projectRoot,candidatePath(bookId,chapterNumber)),{force:true});
}

/** Rejected prose is recovery input, never the accepted chapter. A changed
 * source, author request or hard length bounds start a different operation.
 * A coordinator's soft length hint must not discard useful unfinished prose. */
export async function chapterRevisionCandidate(input:{projectRoot:string;bookId:string;chapterNumber:number;source:string;authorRequest:string;lengthSpec:LengthSpec;approvedOpening?:string;writing?:boolean;customLength?:boolean;startFresh?:boolean}){
  const relativePath=candidatePath(input.bookId,input.chapterNumber);
  const path=join(input.projectRoot,relativePath);
  const {countingMode,minChapterLength,maxChapterLength}=input.lengthSpec;
  const identity=createHash('sha256').update(JSON.stringify([
    input.source,input.authorRequest,{countingMode,minChapterLength,maxChapterLength},
  ])).digest('hex');
  let saved:z.infer<typeof SavedCandidate>|undefined;
  try{
    const previous=SavedCandidate.parse(JSON.parse(await readFile(path,'utf8')));
    if(!input.startFresh&&previous.version===2&&previous.identity===identity)saved=previous;
    else if(!input.startFresh&&previous.version===1){
      // Old checkpoints did not record their inputs separately. Migrate only
      // when the complete old fingerprint can still be verified exactly.
      const legacyIdentity=createHash('sha256').update(JSON.stringify([input.source,input.authorRequest,input.lengthSpec])).digest('hex');
      if(previous.identity===legacyIdentity){
        saved={...previous,version:2,identity};
        await commitAtomicFileSet({rootDir:input.projectRoot,writes:[{relativePath,content:JSON.stringify(saved,null,2)+'\n'}]});
      }
    }
  }
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const persist=async(next:z.infer<typeof SavedCandidate>)=>{
    await commitAtomicFileSet({rootDir:input.projectRoot,writes:[{relativePath,content:JSON.stringify(next,null,2)+'\n'}]});
    saved=next;
  };
  let planInput: Record<string, unknown> | undefined;
  const writing = input.writing ? { writingRequest: input.authorRequest, customLength: input.customLength, approvedOpening: input.approvedOpening } : {};
  const record=async(content:string,title?:string,reviewRank?:number, review?:AuditResult, replace=false, editorial?: EditorialState)=>{
      if(!content.trim() || (saved?.editorial && !replace))return;
      const count=countChapterLength(content,input.lengthSpec.countingMode);
      const distance=Math.max(0,(input.lengthSpec.minChapterLength??0)-count,count-(input.lengthSpec.maxChapterLength??Infinity));
      const previousReview = saved?.review;
      const refreshesReview = saved?.content === content && review && (
        reviewRank !== saved.reviewRank || review.publicationReviewKey !== previousReview?.publicationReviewKey || review.observations.some(item =>
          !previousReview?.observations.some(previous => previous.code === item.code)));
      if (!replace && saved && !refreshesReview && (saved.reviewRank !== undefined
        ? reviewRank === undefined || reviewRank > saved.reviewRank
          || (reviewRank === saved.reviewRank && distance > saved.distance)
        : reviewRank === undefined && distance > saved.distance)) return;
      const next=SavedCandidate.parse({version:2,identity,...writing,planInput,lengthSpec:input.lengthSpec,...(title?{title}:{}),content,count,distance,reviewRank,
        ...(editorial ? { editorial: { ...editorial, contentHash: hash(content) } } : {}),
        ...(review ? { review: { summary: review.summary, reviewedContentHash: review.reviewedContentHash,
          publicationReviewKey: review.publicationReviewKey, observations: review.observations } } : {}),
      });
      await persist(next);
  };
  return{
    identity,
    current:()=>saved,
    bindPlan(input: Record<string, unknown>) { planInput = input; },
    record,
    saveEditorial(content: string, title: string, state: EditorialState, rank?: number, review?: AuditResult) {
      return record(content, title, rank, review, true, state);
    },
    /** This prose passed edit scope and length, but still awaits story-state
     * projection, review and publication. Never regenerate it just to retry those phases. */
    readyForSettlement(authority:string):ReviseOutput|undefined{
      const ready=saved?.settlementInput;
      if(!saved||!ready||ready.authorityHash!==hash(authority)||ready.contentHash!==hash(saved.content))return undefined;
      assertChapterLength(saved.content,input.lengthSpec);
      return{revisedContent:saved.content,wordCount:countChapterLength(saved.content,input.lengthSpec.countingMode),
        ...(ready.editPermission?{editPermission:ready.editPermission}:{})};
    },
    async prepareSettlement(output:ReviseOutput,authority:string){
      assertChapterLength(output.revisedContent,input.lengthSpec);
      await record(output.revisedContent);
      await persist(SavedCandidate.parse({...saved,settlementInput:{authorityHash:hash(authority),contentHash:hash(output.revisedContent),
        ...(output.editPermission?{editPermission:output.editPermission}:{})}}));
    },
    /** Prose that already passed the final check. Resuming here skips planning,
     * drafting and review; only the phases after acceptance run again. */
    accepted(){
      const accepted=saved?.accepted;
      if(!saved||!(accepted?.finalChecked ?? accepted?.polished)||!saved.review||accepted.contentHash!==hash(saved.content))return undefined;
      return{title:saved.title??'',content:saved.content,review:saved.review,writerCount:accepted.writerCount,
        revisionApplied:accepted.revisionApplied,readerSnapshot:accepted.readerSnapshot,writeInput:accepted.writeInput};
    },
    async accept(draft:{title:string;content:string},audit:AuditResult,details:{writerCount:number;revisionApplied:boolean;readerSnapshot?:z.infer<typeof ReaderSnapshot>;writeInput:Record<string,unknown>}){
      if(!audit.reviewedContentHash||!draft.content.trim())return;
      const count=countChapterLength(draft.content,input.lengthSpec.countingMode);
      const distance=Math.max(0,(input.lengthSpec.minChapterLength??0)-count,count-(input.lengthSpec.maxChapterLength??Infinity));
      // Rank 0: an accepted chapter is never displaced by a later unranked record of other prose.
      await persist(SavedCandidate.parse({version:2,identity,...writing,lengthSpec:input.lengthSpec,...(draft.title?{title:draft.title}:{}),content:draft.content,count,distance,reviewRank:0,
        review:{summary:audit.summary,reviewedContentHash:audit.reviewedContentHash,
          ...(audit.publicationReviewKey?{publicationReviewKey:audit.publicationReviewKey}:{}),observations:audit.observations},
        accepted:{contentHash:hash(draft.content),writerCount:details.writerCount,revisionApplied:details.revisionApplied,finalChecked:true,
          readerSnapshot:details.readerSnapshot,writeInput:JSON.parse(JSON.stringify(details.writeInput))}}));
    },
    async complete(){await rm(path,{force:true});},
  };
}
