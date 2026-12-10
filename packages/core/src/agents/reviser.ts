import {authorTextScopeContract,authorEditPermission,type RetainedLineOperation} from './author-edit-scope.js';
import {SourceLocatorAgent} from './source-locator.js';
import type {RevisionPassage} from './revision-evidence.js';
import {createStoryIntervalTool} from './story-interval.js';
import {createReviewQuoteTool} from './review-quote.js';
import {createReviewCalculationTool} from './review-calculation.js';
import {currentExecutionAuthorRequest,currentExecutionBaselineWork,currentExecutionWork} from '../harness/execution-evidence.js';
import {resolveAuthorTextPermission,narrowAuthorTextPermission,type AuthorScopeStep} from '../harness/author-text-permission.js';
import {readArtifactRevision} from '../harness/artifact-reader.js';
import { BaseAgent, type AgentContext } from "./base.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { Observation } from "../models/observation.js";
import type { ContextPackage } from "../models/input-governance.js";
import { countChapterLength, assertChapterLength, chapterLengthGap } from "../utils/length-metrics.js";
import { Type, type Static } from '@sinclair/typebox';
import { numberReviewSource } from '../models/observation.js';
import {textRangeEditContract,textSelectionEditContract,TextEditRangeSchema,type TextEditRange} from '../utils/text-range-edits.js';
import { ChapterRewriteToolSchema } from "./reviser-tool.js";
import {chapterDocumentBody} from '../utils/chapter-document.js';
import {chapterReviewContentHash} from '../utils/chapter-review-hash.js';
import {sourceLineBodies,splitSourceLines} from '../utils/source-text.js';
import { stripLeadingAssistantCommentary } from "../utils/assistant-commentary.js";
import { renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { recordExecutionEvidence } from "../harness/execution-evidence.js";
import type { LLMMessage, LLMResponse } from "../llm/provider.js";
import { parseChapterDraftText } from "./writer.js";

export type ReviseMode = "polish" | "rewrite" | "rework" | "anti-detect" | "spot-fix";

export const DEFAULT_REVISE_MODE: ReviseMode = "spot-fix";

/**
 * How revised prose leaves the model. Prose written into a tool-call argument
 * reads markedly more machine-like than the same request answered as plain
 * text, so long-form chapters take the text channel; the tool channel keeps
 * its exact field contract for callers that depend on it.
 */
export type ProseChannel = "tool" | "text";

const PROSE_ATTEMPTS = 3;

export interface ReviseOutput {
  readonly revisedContent: string;
  readonly retainedOperation?:RetainedLineOperation;
  readonly wordCount: number;
  readonly editPermission?: ReturnType<typeof authorEditPermission>;
  /** Set when the last attempt could not bind every passage and kept that passage's original text instead. */
  readonly degraded?: string;
  readonly tokenUsage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
}

export class ReviserAgent extends BaseAgent {
  get name(): string {
    return "reviser";
  }

  async reviseChapter(
    _bookDir: string,
    chapterContent: string,
    chapterNumber: number,
    observations: ReadonlyArray<Observation>,
    mode: ReviseMode = DEFAULT_REVISE_MODE,
    _genre?: string,
    options?: {
      readonly language: "zh" | "en";
      readonly chapterTitle?:string;
      readonly instruction?:string;
      readonly revisionPlan?: { readonly sharedDecisions: string; readonly chapterInstruction?: string; readonly targetLines?: readonly TextEditRange[] };
      readonly reviewedLines?:{reader:AgentContext;evidence:readonly RevisionPassage[];instruction:string};
      readonly targetText?:string;
      readonly targetLines?: readonly TextEditRange[];
      /** Verbatim citations from the current draft's automatic prose review. */
      readonly cleanupQuotes?: readonly string[];
      readonly candidateText?:string;
      /** Host-resolved immutable source for a chapter stored inside another artifact. */
      readonly authorSource?: {
        readonly workId:string; readonly artifactId:string; readonly revisionId:string;
        readonly content:string; readonly request:string;
      };
      readonly contextPackage: ContextPackage;
      readonly lengthSpec?: LengthSpec;
      /** Observe a complete source-bound candidate without adopting it. */
      readonly onCandidate?: (content: string) => Promise<void>;
      /**
       * When retries run out on length alone, return the complete attempt
       * nearest the range instead of failing. Only for callers that report
       * the remaining gap; a hard final-manuscript contract must not set it.
       */
      readonly keepNearestLength?: boolean;
      readonly proseChannel?: ProseChannel;
      /**
       * Upper bound on the share of the chapter's non-empty lines that a
       * model-selected spot-fix may take. Above it the reviser is rewriting
       * the chapter in its own voice instead of repairing the cited passages.
       */
      readonly maxRangeShare?: number;
    },
  ): Promise<ReviseOutput> {
    if (!options) throw new Error("Reviser requires governed context and language.");
    const channel = options.proseChannel ?? "tool";
    const body=(content:string)=>options.chapterTitle===undefined?content:chapterDocumentBody(content,chapterNumber,options.chapterTitle,options.language);
    const originalInput=chapterContent;
    const normalizedBody=body(chapterContent);
    const wrapperLines=splitSourceLines(chapterContent.slice(0,chapterContent.length-normalizedBody.length)).length;
    const plannedRanges=options.revisionPlan?.targetLines?.map(({startLine,endLine})=>({
      startLine:startLine-wrapperLines,endLine:endLine-wrapperLines,
    }));
    chapterContent=normalizedBody;
    const isEnglish = options.language === "en";
    // The reviewer cites numbered lines; the reviser reads the whole numbered
    // chapter and decides how far a repair has to reach.
    const citedAt = (issue: Observation) => (issue.sourceRefs ?? []).map((ref) =>
      ref.startLine === undefined ? ref.quote
        : `${ref.startLine}${ref.endLine !== undefined && ref.endLine !== ref.startLine ? `-${ref.endLine}` : ""}`);
    const observationText = observations.length > 0
      ? observations.map((issue) => [
          `- ${issue.code}: ${issue.summary}`,
          ...(issue.evidence.length > 0
            ? [`  ${isEnglish ? "Evidence" : "证据"}: ${issue.evidence.join("; ")}`]
            : []),
          ...(citedAt(issue).length > 0
            ? [`  ${isEnglish ? "Cited at" : "审稿指出的位置"}: ${citedAt(issue).join(isEnglish ? "; " : "；")}`]
            : []),
        ].join("\n")).join("\n")
      : (isEnglish ? "- Follow the user's explicit revision instruction in the governed context." : "- 按 governed context 中的用户明确修订要求执行。");
    const observationList = [options.instruction, observationText].filter(Boolean).join("\n\n");
    const context = renderNarrativeSelectedContext(options.contextPackage.selectedContext, options.language);
    const lengthBlock = options.lengthSpec
      ? (isEnglish
          ? `\n## Length contract\n${JSON.stringify({...options.lengthSpec,currentCount:countChapterLength(chapterContent,options.lengthSpec.countingMode),unit:"words"})}`
          : `\n## 篇幅要求\n${JSON.stringify({...options.lengthSpec,currentCount:countChapterLength(chapterContent,options.lengthSpec.countingMode),unit:"正文非空白字符，含标点，不含标题"})}`)
      : "";
    const authorRequest=options.authorSource?.request??currentExecutionAuthorRequest();
    const baseline=currentExecutionBaselineWork();
    const work=currentExecutionWork();
    const prefix=`source/chapters/${String(chapterNumber).padStart(4,'0')}_`;
    const originalArtifact=baseline&&baseline.id===work?.id?baseline.artifacts.find(artifact=>artifact.revisions.some(revision=>revision.id===artifact.currentRevisionId&&revision.path.startsWith(prefix)&&revision.path.endsWith('.md'))):undefined;
    const predatesRequest=baseline===undefined||Boolean(originalArtifact);
    let authorized:ReturnType<typeof authorTextScopeContract>|undefined;
    let scopeSource=chapterContent;
    let operationBound=false;
    if(authorRequest&&(options.authorSource||predatesRequest)){
      const reviewReferences=(source:string)=>{
        const targetHash=chapterReviewContentHash(source,chapterNumber);
        return observations.filter(observation=>(observation.assessment==='issue'||observation.assessment==='observation')
          && observation.category!=='execution' && observation.targetHash===targetHash);
      };
      const select=(source:string,request:string,step?:AuthorScopeStep)=>new SourceLocatorAgent(this.ctx).select(source,request,{kind:'chapter',chapterNumber,title:options.chapterTitle},step,reviewReferences(source));
      if(options.authorSource){
        scopeSource=body(options.authorSource.content);
        const check=options.reviewedLines;
        // Source line numbers may be used directly only on the edition in which they were planned.
        const subset=check && plannedRanges && scopeSource===chapterContent ? {
          lines:plannedRanges.map(r=>r.startLine),instruction:check.instruction,evidence:check.evidence,
        } : undefined;
        const permission=await resolveAuthorTextPermission({projectRoot:this.ctx.projectRoot,...options.authorSource,
          originalContent:scopeSource,currentContent:chapterContent,authorRequest,selectorVersion:8,observations:reviewReferences(scopeSource),select,
          operation:subset && check ? {key:JSON.stringify({v:1,chapterNumber,model:check.reader.model,subset}),
            select:()=>new SourceLocatorAgent(check.reader).selectReviewedLines(scopeSource,authorRequest,{kind:'chapter',chapterNumber,title:options.chapterTitle},subset)} : undefined});
        if("kind" in permission){
          const sourceLines=sourceLineBodies(scopeSource);
          if(!subset || permission.decisions.length!==subset.lines.length || permission.decisions.some((item,i)=>
            item.line!==subset.lines[i] || sourceLines[item.line-1]!==item.sourceText ||
            !authorRequest.includes(item.authorWords) || !subset.instruction.includes(item.instructionWords))){
            throw Object.assign(new Error('The retained-line receipt does not match this operation and source.'),{code:'AUTHOR_SCOPE_RECORD_INVALID'});
          }
          if(options.candidateText!==undefined && options.candidateText!==originalInput)throw Object.assign(
            new Error('An unfinished edit differs from the source the reviewed instruction retains. Replan against that candidate.'),{code:'ARTIFACT_EDIT_CANDIDATE_CONFLICT'});
          return {revisedContent:originalInput,retainedOperation:permission,
            wordCount:countChapterLength(normalizedBody,options.lengthSpec?.countingMode??(isEnglish?'en_words':'zh_chars'))};
        }
        authorized=permission;operationBound=permission.operationBound;
      }else if(originalArtifact?.currentRevisionId&&baseline){
        const original=await readArtifactRevision({projectRoot:this.ctx.projectRoot,workId:baseline.id,artifactId:originalArtifact.id,revisionId:originalArtifact.currentRevisionId});
        scopeSource=body(original.bytes.toString('utf8'));
        authorized=await resolveAuthorTextPermission({projectRoot:this.ctx.projectRoot,workId:baseline.id,artifactId:originalArtifact.id,revisionId:original.revision.id,originalContent:scopeSource,currentContent:chapterContent,authorRequest,selectorVersion:8,observations:reviewReferences(scopeSource),select});
      }else authorized=authorTextScopeContract(chapterContent,await select(chapterContent,authorRequest));
    }
    const scopedAuthorRequest = authorRequest && authorized
      ? authorRequest : undefined;
    const scoped = mode === "spot-fix" || options.targetText !== undefined || authorized !== undefined;
    const systemPrompt = buildRevisionProtocol(mode, options.language, channel === "tool" ? "tool" : scoped ? "text-ranges" : "text-chapter");
    const source=mode==='spot-fix'||authorized?numberReviewSource(chapterContent):chapterContent;
    const userPrompt = scopedAuthorRequest ? JSON.stringify({
      instruction: scopedAuthorRequest,
      chapterNumber,
      ...(options.revisionPlan ? { revisionPlan: {
        ...options.revisionPlan,
        application: "Keep the same shared facts across the selected passages. Apply only changes supported by the author request, within the supplied editable text.",
      } } : {}),
      // A localized edit executes the original request directly. A second
      // creative plan can substitute a different subject within the same bytes.
      ...(options.instruction?.trim() && !('startOffset' in authorized!.ranges[0]!) ? {revisionGuidance: {
        source: 'coordinator',
        instruction: options.instruction,
        authority: 'advice_within_author_scope',
      }} : {}),
      // The task memo is the coordinator's proposed rewrite, not story evidence.
      // Keep it out of factual references and supply current advice above.
      references: options.contextPackage.selectedContext.filter(entry => entry.source !== 'runtime/chapter_memo'),
      observations,
      ...(options.lengthSpec ? {lengthContract: {...options.lengthSpec,
        unit:options.lengthSpec.countingMode==='en_words'?'words':'non-whitespace-characters',
        currentCount: countChapterLength(chapterContent, options.lengthSpec.countingMode)}} : {}),
      currentChapter: source,
    }) : isEnglish

      ? `Revise chapter ${chapterNumber}.\n\n## Observations or instruction\n${observationList}\n\n## Governed context\n${context}${lengthBlock}\n\n## Current chapter\n${source}`
      : `修订第${chapterNumber}章。\n\n## 观察或用户指令\n${observationList}\n\n## 权威上下文\n${context}${lengthBlock}\n\n## 当前章节\n${source}`;
    const messages = [
      { role: "system" as const, content: systemPrompt },
      { role: "user" as const, content: userPrompt },
    ];
    if(options.candidateText)messages.push({role:'user',content:JSON.stringify({unfinishedCandidate:body(options.candidateText),instruction:'Continue improving this unfinished candidate toward the original request. The original chapter remains authoritative for facts and protected text. Return only the requested replacement fields or complete revision; do not restart from the original when this candidate already addresses part of the task.'})});
    const outputBudget = Math.min(this.ctx.client.defaults.maxTokens, Math.max(8192, Math.ceil((options.lengthSpec?.target ?? chapterContent.length) * 4) + 8192));
    const nearestSpec = options.keepNearestLength ? options.lengthSpec : undefined;
    const output = scoped
      ? await this.submitSpotFix(messages, chapterContent, outputBudget, options.lengthSpec,options.targetLines??options.targetText??(operationBound?undefined:plannedRanges),options.onCandidate,authorized,mode==='spot-fix',nearestSpec,channel==="text"?options.language:undefined,options.cleanupQuotes,options.maxRangeShare)
      : channel === "text"
        ? await this.writeRewrite(messages, outputBudget, options.language, options.lengthSpec, body, nearestSpec, revisionTemperature(mode), options.onCandidate)
        : await this.submitRewrite(messages, outputBudget, options.lengthSpec,body,nearestSpec,revisionTemperature(mode),options.onCandidate);

    const wordCount = options.lengthSpec
      ? countChapterLength(output.revisedContent, options.lengthSpec.countingMode)
      : output.wordCount;
    const editPermission=scopedAuthorRequest?authorEditPermission(authorized):undefined;
    return { ...output, wordCount, ...(editPermission?{editPermission}:{}) };
  }

  private async submitSpotFix(
    messages: ReadonlyArray<{ readonly role: "system" | "user"; readonly content: string }>,
    originalChapter: string,
    maxTokens: number,
    lengthSpec?: LengthSpec,
    targetText?:string|readonly TextEditRange[],
    onCandidate?: (content: string) => Promise<void>,
    authorized?:ReturnType<typeof authorTextScopeContract>,
    selectOperationRanges=false,
    nearestSpec?: LengthSpec,
    textLanguage?: "zh" | "en",
    cleanupQuotes?: readonly string[],
    maxRangeShare?: number,
  ): Promise<ReviseOutput> {
    let planUsage={promptTokens:0,completionTokens:0,totalTokens:0};
    let contract:ReturnType<typeof textRangeEditContract>|ReturnType<typeof textSelectionEditContract>|ReturnType<typeof authorTextScopeContract>;
    // Whole-chapter permission is an upper bound, not an instruction to
    // regenerate it. A local operation chooses the text it actually needs.
    if (targetText !== undefined) {
      contract = authorized
        ? narrowAuthorTextPermission(originalChapter, authorized, targetText,undefined,typeof targetText!=="string")
        : typeof targetText==="string" ? textSelectionEditContract(originalChapter,targetText) : textRangeEditContract(originalChapter,targetText);
    } else if (authorized && (!selectOperationRanges || 'startOffset' in authorized.ranges[0]!)) {
      contract = authorized;
    }
    else{
    const plan=await this.submitStructured(messages,{
      name:'submit_chapter_edit_ranges',label:'Select chapter edit ranges',
      description:'Select the non-overlapping inclusive source line ranges this request actually needs, having read the whole chapter. Default to the smallest ranges; widen to the related context when the problem spans it, and to the scene or the chapter when the problem is that large. Do not submit prose and do not select passages unrelated to the findings.'
        +(maxRangeShare===undefined?'':` This is a focused repair of a chapter that stays in its writer's voice: the ranges together may take at most ${Math.round(maxRangeShare*100)}% of the chapter's non-empty lines.`),
      parameters:Type.Object({ranges:Type.Array(TextEditRangeSchema,{minItems:1})},{additionalProperties:false}),
      validate:result=>{
        textRangeEditContract(originalChapter,result.ranges);
        assertRangeShare(originalChapter,result.ranges,maxRangeShare);
        return result;
      },
    },{maxTokens:Math.min(maxTokens,4096),professionalGuidance:false});
    planUsage=plan.usage;
    contract=authorized?narrowAuthorTextPermission(originalChapter,authorized,plan.result.ranges):textRangeEditContract(originalChapter,plan.result.ranges);
    }
    const fixedContent=contract.apply(Object.fromEntries(Object.keys(contract.parameters.properties).map(field=>[field, ''])));
    const fixedLength=lengthSpec?countChapterLength(fixedContent,lengthSpec.countingMode):undefined;
    const replacementBudget=lengthSpec&&fixedLength!==undefined?{
      countingMode:lengthSpec.countingMode,fixedContentLength:fixedLength,
      unit:lengthSpec.countingMode==='en_words'?'words':'non-whitespace-characters',
      minimum:Math.max(0,(lengthSpec.minChapterLength??0)-fixedLength),
      ...(lengthSpec.maxChapterLength===undefined?{}:{maximum:lengthSpec.maxChapterLength-fixedLength}),
    }:undefined;
    if(replacementBudget?.maximum!==undefined&&replacementBudget.maximum<0)throw Object.assign(new Error('The protected text alone exceeds the chapter maximum. These edit ranges cannot satisfy both scope and length constraints.'),{code:'CHAPTER_EDIT_SCOPE_CONFLICT',replacementBudget});
    const replacementFields=Object.keys(contract.parameters.properties);
    const editableRanges = contract.ranges.map((range, index) => ({field: replacementFields[index], ...range}));
    const fieldLengths=(replacements:Record<string,string>)=>lengthSpec
      ? replacementFields.map((field,index)=>({field,
          originalCount:countChapterLength(contract.ranges[index]!.content,lengthSpec.countingMode),
          submittedCount:countChapterLength(replacements[field]!,lengthSpec.countingMode)}))
      : undefined;
    const nearest=nearestLengthAttempt<Record<string,string>>(nearestSpec);
    const accept=async(result:Record<string,string>)=>{
      const candidate=contract.apply(result);
      if (cleanupQuotes && textLanguage && !candidate.trim()) {
        throw proseRejection("WORKER_RESULT_INVALID", textLanguage, "Keep the chapter's story and outcome.", "保留本章发生的事和结果，不能省掉整章正文。");
      }
      await onCandidate?.(candidate);
      nearest.observe(result,candidate);
      try{assertChapterLength(candidate,lengthSpec);}
      catch(error){
        const failure=error as Error&{code?:string;delivery?:object;adjustment?:object};
        if(failure.code!=="CHAPTER_LENGTH_OUT_OF_RANGE")throw error;
        throw Object.assign(new Error(JSON.stringify({code:failure.code,...failure.delivery,scope:"selected_ranges",replacementBudget,
          fieldLengths:fieldLengths(result),candidateCommitted:false,
          instruction:"Adjust only the named replacement fields to meet the shared chapter length range. Preserve the current facts and all protected text."})),
          {code:failure.code,delivery:failure.delivery,adjustment:failure.adjustment});
      }
      return result;
    };
    let keptPassages: readonly number[] = [];
    const { result, usage } = textLanguage
      ? await this.writeRangeReplacements(messages,originalChapter,contract.ranges.map((range,index)=>({
          field:replacementFields[index]!,content:range.content,
          canOmit: cleanupQuotes?.some(quote => quote.trim() === range.content.trim()),
          start:"startOffset" in range?range.startOffset:splitSourceLines(originalChapter).slice(0,range.startLine-1).join("").length,
        })),replacementBudget,textLanguage,maxTokens,accept)
        .then(value => { keptPassages = value.kept; return value; })
        .catch(error=>nearest.recover(error))
      : await this.submitStructured([...messages,{role:'user',content:JSON.stringify({editableRanges,replacementBudget,instruction:'Submit only replacement text in each named field. Read protectedPrefix, your proposed replacement and protectedSuffix together as one sentence. Keep the wording and punctuation supplied by either neighbor in that neighbor. These selections identify the original authorized source, even if the current revision split a selection into multiple paragraphs. Continue improving the current prose within that same permission. The replacement budget is shared by all fields, not per field. Allocate it across the selections before writing. Rephrase redundant wording to make room for the requested change while preserving established facts. For non-whitespace-characters, punctuation, Latin letters and digits also count; only whitespace is excluded. Keep the original trailing newline when present. Preserve all source bytes outside the selected ranges.'})}], {
      name: "submit_chapter_range_replacements",
      label: "Submit chapter range replacements",
      description: "Submit replacement prose only within the author-authorized source selections, using their named fields.",
      parameters: contract.parameters,
      supportingTools:[createStoryIntervalTool(),createReviewCalculationTool(),createReviewQuoteTool(new Map([["chapter",originalChapter]]))],
      validate: async result => {
        const candidate=contract.apply(result);
        await onCandidate?.(candidate);
        try{assertChapterLength(candidate,lengthSpec);}
        catch(error){
          const failure=error as Error&{code?:string;delivery?:object};
          if(failure.code!=='CHAPTER_LENGTH_OUT_OF_RANGE')throw error;
          const sourceLength=lengthSpec?countChapterLength(originalChapter,lengthSpec.countingMode):undefined;
          const submittedLength=lengthSpec&&fixedLength!==undefined?countChapterLength(candidate,lengthSpec.countingMode)-fixedLength:undefined;
          const measuredBudget=replacementBudget&&submittedLength!==undefined?{...replacementBudget,submittedLength,
            increaseByAtLeast:Math.max(0,replacementBudget.minimum-submittedLength),
            ...(replacementBudget.maximum===undefined?{}:{reduceByAtLeast:Math.max(0,submittedLength-replacementBudget.maximum)})}:replacementBudget;
          throw Object.assign(new Error(JSON.stringify({code:failure.code,...failure.delivery,scope:'selected_ranges',replacementBudget:measuredBudget,fieldLengths:fieldLengths(result),source:{length:sourceLength,unchangedByThisAttempt:true},candidateCommitted:false,instruction:'Revise only the named replacement fields. Their individual counts locate the excess or shortage; the assembled chapter measurement is authoritative. Meet the entire measured reduction or increase in the next submission, not just part of it. Rephrase the selected passages when small deletions cannot recover enough space; preserve facts and the requested creative effect. Do not repeat the rejected wording unchanged or modify protected surrounding text.'})),{code:failure.code,delivery:failure.delivery,replacementBudget:measuredBudget});
        }
        return result;
      },
    // An authorised prose rewrite of an exact scope keeps the voice samples even
    // when the generic Skills stay off; only the range-selection plan is a selector.
    }, {maxTokens,professionalGuidance:!('startOffset' in contract.ranges[0]!),authorVoice:true}).catch(error=>nearest.recover(error));

    const revisedContent = contract.apply(result);
    return {
      revisedContent,
      wordCount: revisedContent.length,
      tokenUsage:{promptTokens:planUsage.promptTokens+(usage?.promptTokens??0),completionTokens:planUsage.completionTokens+(usage?.completionTokens??0),totalTokens:planUsage.totalTokens+(usage?.totalTokens??0)},
      ...(keptPassages.length ? { degraded: textLanguage === "en"
        ? `Passage ${keptPassages.join(", ")} kept its original text: the reply carried no usable replacement for it.`
        : `第${keptPassages.join("、")}处没有收到可用的替换正文，保留原文。` } : {}),
    };
  }

  private async submitRewrite(
    messages: ReadonlyArray<{ readonly role: "system" | "user"; readonly content: string }>,
    maxTokens: number,
    lengthSpec?: LengthSpec,
    normalizeContent:(content:string)=>string=content=>content,
    nearestSpec?: LengthSpec,
    temperature = 0.3,
    onCandidate?:(content:string)=>Promise<void>,
  ): Promise<ReviseOutput> {
    const nearest=nearestLengthAttempt<Static<typeof ChapterRewriteToolSchema>>(nearestSpec);
    const { result, usage } = await this.submitStructured(messages, {
      name: "submit_revised_chapter",
      label: "Submit revised chapter",
      description: "Submit the complete revised chapter and addressed observations.",
      parameters: ChapterRewriteToolSchema,
      validate: async result => {
        const revisedContent=normalizeContent(result.revisedContent);
        if(!revisedContent.trim())throw Object.assign(new Error('Submit chapter prose in addition to its title'),{code:'CHAPTER_BODY_EMPTY'});
        nearest.observe({...result,revisedContent},revisedContent);
        await onCandidate?.(revisedContent);
        assertChapterLength(revisedContent,lengthSpec);
        return{...result,revisedContent};
      },
    }, { temperature, maxTokens }).catch(error=>nearest.recover(error));

    return {
      revisedContent: result.revisedContent,
      wordCount: result.revisedContent.length,
      ...(usage ? { tokenUsage: usage } : {}),
    };
  }

  /** The complete revised chapter, answered as plain text. */
  private async writeRewrite(
    messages: ReadonlyArray<LLMMessage>,
    maxTokens: number,
    language: "zh" | "en",
    lengthSpec: LengthSpec | undefined,
    normalizeContent: (content: string) => string,
    nearestSpec: LengthSpec | undefined,
    temperature: number,
    onCandidate?: (content: string) => Promise<void>,
  ): Promise<ReviseOutput> {
    const nearest = nearestLengthAttempt<string>(nearestSpec);
    const { result, usage } = await this.writeProse(messages, { temperature, maxTokens, language }, async (reply) => {
      const revisedContent = normalizeContent(parseChapterDraftText(reply).content);
      if (!revisedContent.trim()) throw proseRejection("CHAPTER_BODY_EMPTY", language, "the reply contained no chapter prose", "回复里没有正文");
      nearest.observe(revisedContent, revisedContent);
      await onCandidate?.(revisedContent);
      assertChapterLength(revisedContent, lengthSpec);
      return revisedContent;
    }).catch((error) => nearest.recover(error));
    return { revisedContent: result, wordCount: result.length, ...(usage ? { tokenUsage: usage } : {}) };
  }

  /** Replacement prose answered as plain text; the host binds each passage back to its source span. */
  private async writeRangeReplacements(
    messages: ReadonlyArray<LLMMessage>,
    source: string,
    spans: ReadonlyArray<SourceSpan>,
    budget: ReplacementBudget | undefined,
    language: "zh" | "en",
    maxTokens: number,
    accept: (replacements: Record<string, string>) => Promise<Record<string, string>>,
  ): Promise<{ readonly result: Record<string, string>; readonly usage: LLMResponse["usage"]; readonly kept: readonly number[] }> {
    let kept: readonly number[] = [];
    const { result, usage } = await this.writeProse(
      [...messages, { role: "user", content: rangeRewriteRequest(source, spans, budget, language) }],
      // Replacement prose is new writing; it takes the writer's temperature.
      { temperature: 0.7, maxTokens, language },
      async (reply, attempt) => {
        // The final attempt binds what it can instead of losing the whole edit to a format slip.
        const bound = bindRangeReplies(reply, source, spans, language, attempt.last);
        kept = bound.kept;
        return accept(bound.replacements);
      },
    );
    return { result, usage, kept };
  }

  /** Plain-text prose turns. A rejected draft goes back with the reason, as a rejected tool result would. */
  private async writeProse<T>(
    messages: ReadonlyArray<LLMMessage>,
    options: { readonly temperature: number; readonly maxTokens: number; readonly language: "zh" | "en" },
    accept: (reply: string, attempt: { readonly index: number; readonly last: boolean }) => T | Promise<T>,
  ): Promise<{ readonly result: T; readonly usage: LLMResponse["usage"] }> {
    const turns: LLMMessage[] = [...messages];
    let usage: LLMResponse["usage"] = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let failure: unknown;
    let lengthFailure: unknown;
    for (let attempt = 0; attempt < PROSE_ATTEMPTS; attempt++) {
      const response = await this.chat(turns, { temperature: options.temperature, maxTokens: options.maxTokens });
      usage = {
        promptTokens: usage.promptTokens + response.usage.promptTokens,
        completionTokens: usage.completionTokens + response.usage.completionTokens,
        totalTokens: usage.totalTokens + response.usage.totalTokens,
      };
      try {
        return { result: await accept(response.content, { index: attempt, last: attempt === PROSE_ATTEMPTS - 1 }), usage };
      } catch (error) {
        this.ctx.signal?.throwIfAborted();
        failure = error;
        const code = (error as { code?: string }).code;
        if (code === "CHAPTER_LENGTH_OUT_OF_RANGE") lengthFailure = error;
        recordExecutionEvidence("worker-result-invalid", { code: code ?? "WORKER_DOMAIN_INVALID", worker: this.name, channel: "text", attempt: attempt + 1 });
        if (response.content.trim()) turns.push({ role: "assistant", content: response.content });
        turns.push({ role: "user", content: rejectionNotice(error, options.language) });
      }
    }
    // A complete draft that missed only on length is the one a caller may still keep.
    throw lengthFailure ?? failure;
  }
}

/** A spot-fix that selects most of the chapter is a rewrite; the host refuses it and says how much it may take. */
function assertRangeShare(chapter: string, ranges: readonly TextEditRange[], maxShare: number | undefined): void {
  if (maxShare === undefined) return;
  const lines = splitSourceLines(chapter);
  const filled = (from: number, to: number) => lines.slice(from - 1, to).filter((line) => line.trim()).length;
  const total = filled(1, lines.length);
  const selected = ranges.reduce((sum, range) => sum + filled(range.startLine, range.endLine), 0);
  if (total === 0 || selected / total <= maxShare) return;
  throw Object.assign(new Error(
    `The selected ranges cover ${selected} of the chapter's ${total} non-empty lines. This is a focused repair, not a rewrite: select at most ${Math.floor(total * maxShare)} non-empty lines, namely the passages the findings cite and only the neighbouring lines needed to join them. Every other paragraph stays as written.`,
  ), { code: "CHAPTER_EDIT_SCOPE_TOO_WIDE" });
}

type SourceSpan = { readonly field: string; readonly content: string; readonly start: number; readonly canOmit?: boolean };
type ReplacementBudget = { readonly countingMode: LengthSpec["countingMode"]; readonly minimum: number; readonly maximum?: number };

/**
 * A passage marker and whatever the model wrote after it on the same line.
 * Models put the marker on its own line, wrap it in bold or a heading, use
 * another bracket style, or start the replacement on the marker's own line;
 * every one of those still names the same passage.
 */
const PASSAGE_MARKER = /^[ \t]*(?:\*\*)?(?:【\s*第?\s*(\d+)\s*处\s*】|\[\s*Passage\s+(\d+)\s*\]|[（(]\s*第?\s*(\d+)\s*处\s*[)）]|第\s*(\d+)\s*处\s*[:：]|Passage\s+(\d+)\s*[:：])(?:\*\*)?[ \t]*[:：]?[ \t]*(.*)$/iu;
/** Shorter lines (a beat, an ellipsis, a sound) can legitimately repeat next to themselves. */
const ECHO_MIN_CHARS = 12;
const OMIT_PASSAGE = "[[OMIT]]";

function proseRejection(code: string, language: "zh" | "en", en: string, zh: string): Error {
  return Object.assign(new Error(language === "en" ? en : zh), { code, notice: language === "en" ? en : zh });
}

/** The nearest non-empty lines on one side of a span. A partial line is kept: the replacement joins it. */
function nearbyLines(text: string, count: number): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return count < 0 ? lines.slice(count) : lines.slice(0, count);
}

function rangeRewriteRequest(
  source: string,
  spans: ReadonlyArray<SourceSpan>,
  budget: ReplacementBudget | undefined,
  language: "zh" | "en",
): string {
  const english = language === "en";
  const passages = spans.map((span, position) => {
    const before = nearbyLines(source.slice(0, span.start), -2).join("\n");
    const after = nearbyLines(source.slice(span.start + span.content.length), 2).join("\n");
    return (english
      ? [
          `[Passage ${position + 1}]`,
          before && `Before it (stays as it is):\n${before}`,
          `Passage to edit:\n${span.content.trim()}`,
          span.canOmit && `If this entire passage repeats what the reader already knows or adds only routine detail, and removing it loses no fact or consequence the scene needs, you may return only ${OMIT_PASSAGE} for this passage.`,
          after && `After it (stays as it is):\n${after}`,
        ]
      : [
          `【第${position + 1}处】`,
          before && `上文（不改）：\n${before}`,
          `需修改的原文：\n${span.content.trim()}`,
          span.canOmit && `若整处只有重复解释或无用过场，直接跳过仍能看清发生了什么，也没有丢掉必要事实或后果，可在这一处只交 ${OMIT_PASSAGE}。`,
          after && `下文（不改）：\n${after}`,
        ]).filter(Boolean).join("\n\n");
  });
  const current = budget
    ? countChapterLength(spans.map((span) => span.content).join("\n"), budget.countingMode)
    : undefined;
  const bounds = budget && (english
    ? [budget.minimum > 0 ? `at least ${budget.minimum}` : "", budget.maximum !== undefined ? `at most ${budget.maximum}` : ""].filter(Boolean).join(" and ")
    : [budget.minimum > 0 ? `不少于${budget.minimum}字` : "", budget.maximum !== undefined ? `不多于${budget.maximum}字` : ""].filter(Boolean).join("、"));
  const several = spans.length > 1;
  const markers = several ? spans.map((_, i) => english ? `[Passage ${i + 1}]` : `【第${i + 1}处】`).join("\n") : "";
  const cleanup = spans.some(span => span.canOmit !== undefined);
  return english
    ? [
        `## ${several ? `${spans.length} passages` : "The passage"} to rewrite`,
        ...passages,
        "## How to answer",
        [
          "- Write only the prose that replaces what is marked for rewriting, as plain text: no explanation, heading, quotation wrapper or code fence, and do not copy in the text before or after it.",
          ...(several ? [`- Put a line reading [Passage N] before each one and give all ${spans.length} in order.`] : []),
          "- Submit replacement prose only for the passages listed above. Do not continue the story past them, and do not write a chapter title or another chapter's heading.",
          "- Follow the requested or established voice and join the lines on either side naturally. Read the whole exchange before changing a line. Preserve what the characters mean to each other and what the reader still needs to learn.",
          "- Facts, figures, names and events stay. Text quoted verbatim in the story, such as system notices, stays word for word.",
          cleanup ? `- Keep only what the scene needs.${bounds ? ` Combined replacement length for the chapter's hard limits: ${bounds}.` : ""}` :
            `- Length: about that of the original unless the request says otherwise${current === undefined ? "." : ` (the original ${several ? "passages come" : "comes"} to ${current} ${budget!.countingMode === "en_words" ? "words" : "characters"})${bounds ? `; the replacement in total: ${bounds}.` : "."}`}`,
        ].join("\n"),
        markers && `Use the following marker lines in order and put only the corresponding replacement immediately below each one:\n${markers}`,
      ].filter(Boolean).join("\n\n")
    : [
        `## 要重写的地方${several ? `（共${spans.length}处）` : ""}`,
        ...passages,
        "## 交稿要求",
        [
          "- 只写用来替换“原文”的正文，直接写：不解释，不加标题、引号包裹或代码块，上文和下文不要抄进来。",
          ...(several ? [`- 每一处前面单独一行写【第N处】，按顺序把${spans.length}处给全。`] : []),
          "- 只交上面列出的这几处的替换正文，不要续写后面的剧情，也不要写章名或其他章节的标题。",
          "- 按本次要求或作品约定的口吻接好上下文。改一句前先读完整场，听清这句话是说给谁的，保留人物之间的意味和读者还需要知道的事。",
          "- 事实、数字、人名和事件不变；系统提示这类在故事里原样出现的文字逐字保留。",
          cleanup ? `- 只留下这场戏用得上的内容。${bounds ? `按全章硬性上下限折算，替换文字合计${bounds}。` : ""}` :
            `- 篇幅：请求没有另外要求时和原文相当${current === undefined ? "。" : `（原文${several ? "这几处合计" : ""}${current}${budget!.countingMode === "en_words" ? "词" : "字"}）${bounds ? `；替换文字合计${bounds}。` : "。"}`}`,
        ].join("\n"),
        markers && `按顺序使用下面的标记行，每行标记后直接写对应的替换正文：\n${markers}`,
      ].filter(Boolean).join("\n\n");
}

/**
 * A reply that carries far more text than the passage it replaces is rewriting
 * the chapter, not the passage. The last attempt keeps the passage instead of
 * letting a whole-chapter rewrite in through a passage-sized door.
 */
function overshoots(span: SourceSpan, replacement: string): boolean {
  const original = span.content.trim().length;
  const submitted = replacement.trim().length;
  return submitted > original * 3 + 200;
}

/**
 * Split a plain-text reply into one replacement per span and fit each to the
 * bytes around its span. Strict mode rejects a reply it cannot bind, so the
 * model is told what was missing and tries again. Lenient mode is the last
 * attempt: it binds only what it can identify as that passage's replacement and
 * leaves every other passage exactly as it was, reporting which ones kept
 * their original text. It never guesses where unmarked prose belongs.
 */
function bindRangeReplies(
  reply: string,
  source: string,
  spans: ReadonlyArray<SourceSpan>,
  language: "zh" | "en",
  lenient = false,
): { readonly replacements: Record<string, string>; readonly kept: readonly number[] } {
  // What the model says about its own task is not replacement prose.
  const text = stripLeadingAssistantCommentary(reply.replace(/\r\n?/g, "\n").trim().replace(/^```[^\n]*\n([\s\S]*?)\n?```$/u, "$1"));
  const marked = new Map<number, string[]>();
  const unmarked: string[] = [];
  let current = unmarked;
  for (const line of text.split("\n")) {
    const markerLine = line.trim().replace(/^#{1,6}[ \t]+/u, "").replace(/^\*\*(.+)\*\*$/u, "$1");
    const marker = PASSAGE_MARKER.exec(markerLine);
    if (!marker) { current.push(line); continue; }
    const index = Number(marker[1] ?? marker[2] ?? marker[3] ?? marker[4] ?? marker[5]);
    const inline = marker[6]?.trim() ?? "";
    if (index < 1 || index > spans.length) {
      // A marker for a passage that was never asked for has nowhere to go;
      // drop it and the unmarked lines after it rather than leaking them in.
      if (lenient) { current = []; continue; }
      throw proseRejection("WORKER_RESULT_INVALID", language,
        "Use each supplied passage marker once and give a replacement for every passage.",
        "每个给出的段落标记只写一次，并交齐对应的替换正文。");
    }
    const repeated = marked.get(index);
    if (repeated) {
      if (!lenient) {
        throw proseRejection("WORKER_RESULT_INVALID", language,
          "Use each supplied passage marker once and give a replacement for every passage.",
          "每个给出的段落标记只写一次，并交齐对应的替换正文。");
      }
      current = repeated;
      if (inline) current.push(inline);
      continue;
    }
    current = [];
    marked.set(index, current);
    if (inline) current.push(inline);
  }
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const separator = /\S[ \t]*\r?\n[ \t]*\r?\n/.test(source) ? eol + eol : eol;
  const missing: number[] = [];
  const kept: number[] = [];
  const replacements = spans.map((span, position) => {
    const lines = marked.get(position + 1)
      ?? (spans.length === 1 && marked.size === 0 ? unmarked : undefined)
      ?? [];
    const before = nearbyLines(source.slice(0, span.start), -2);
    const after = nearbyLines(source.slice(span.start + span.content.length), 2);
    const paragraphs = stripLeadingAssistantCommentary(lines.join("\n")).split("\n").map((line) => line.trim()).filter(Boolean);
    if (span.canOmit !== undefined && paragraphs.some(line => line.includes(OMIT_PASSAGE))) {
      if (span.canOmit && paragraphs.length === 1 && paragraphs[0] === OMIT_PASSAGE) return [span.field, ""] as const;
      if (!lenient) throw proseRejection("WORKER_RESULT_INVALID", language, "Return the necessary prose for this passage.", "请交回这一处仍需保留的正文。");
      kept.push(position + 1);
      return [span.field, span.content] as const;
    }
    // A model sometimes hands the surrounding lines back along with its replacement.
    const echoes = (line: string | undefined, context: string[]) => line !== undefined && line.length >= ECHO_MIN_CHARS && context.includes(line);
    while (paragraphs.length > 1 && echoes(paragraphs[0], before)) paragraphs.shift();
    while (paragraphs.length > 1 && echoes(paragraphs.at(-1), after)) paragraphs.pop();
    if (paragraphs.length === 0) {
      // The last attempt keeps the passage as it stands rather than losing the edit.
      if (lenient) { kept.push(position + 1); return [span.field, span.content] as const; }
      missing.push(position + 1);
    }
    const core = span.content.trim();
    const lead = span.content.slice(0, span.content.indexOf(core));
    const tail = span.content.slice(lead.length + core.length);
    const indent = /[ \t\u3000]*$/u.exec(lead)![0];
    const replacement = lead + paragraphs.join(separator + indent) + tail;
    // A reply that rewrote the whole chapter must not enter through one cited passage.
    if (overshoots(span, replacement)) {
      if (lenient) { kept.push(position + 1); return [span.field, span.content] as const; }
      throw proseRejection("WORKER_RESULT_INVALID", language,
        "Return only the cited passage's replacement prose, not the whole chapter.",
        "只交被指出的这一处替换正文，不要把整章都交回来。");
    }
    return [span.field, replacement] as const;
  });
  if (missing.length > 0) {
    throw spans.length === 1
      ? proseRejection("WORKER_RESULT_INVALID", language, "the reply contained no replacement prose", "回复里没有替换正文")
      : proseRejection(
          "WORKER_RESULT_INVALID", language,
          `no replacement was found for passage ${missing.join(", ")}; each one needs its own [Passage N] line before it`,
          `没有找到第${missing.join("、")}处的替换正文；每一处前面要单独一行写【第N处】`,
        );
  }
  return { replacements: Object.fromEntries(replacements), kept };
}

/** What a rejected plain-text draft is told; the figures replace the JSON a tool result would carry. */
function rejectionNotice(error: unknown, language: "zh" | "en"): string {
  const failure = error as {
    code?: string; notice?: string; message?: string;
    delivery?: { measurements?: { count?: number; countingMode?: string } };
    adjustment?: { change?: "shorten" | "expand"; atLeast?: number };
    replacementBudget?: ReplacementBudget;
  };
  const english = language === "en";
  let reason = failure.notice ?? failure.message ?? String(error);
  if (failure.code === "CHAPTER_LENGTH_OUT_OF_RANGE" && failure.adjustment?.atLeast !== undefined) {
    const count = failure.delivery?.measurements?.count;
    const words = failure.delivery?.measurements?.countingMode === "en_words";
    const shorter = failure.adjustment.change === "shorten";
    reason = english
      ? `with it the chapter would come to ${count} ${words ? "words" : "characters"}; write at least ${failure.adjustment.atLeast} ${shorter ? "fewer" : "more"}`
      : `用上它全章是${count}${words ? "词" : "字"}，至少要${shorter ? "少" : "多"}写${failure.adjustment.atLeast}${words ? "词" : "字"}`;
  }
  return english
    ? `That draft was not used and the chapter is unchanged: ${reason}. Write it again in full under the same requirements.`
    : `这一稿没有采用，原章没有改动：${reason}。按同样的要求重新完整写一遍。`;
}

/** Tracks the attempt nearest the range; inert without a spec, so length failures propagate. */
function nearestLengthAttempt<T>(spec: LengthSpec | undefined) {
  let nearest: { readonly result: T; readonly gap: number } | undefined;
  return {
    observe(result: T, content: string): void {
      if (!spec) return;
      const gap = chapterLengthGap(countChapterLength(content, spec.countingMode), spec);
      if (!nearest || gap < nearest.gap) nearest = { result, gap };
    },
    recover(error: unknown): { readonly result: T; readonly usage?: undefined } {
      if ((error as { code?: string }).code !== "CHAPTER_LENGTH_OUT_OF_RANGE" || !nearest) throw error;
      return { result: nearest.result };
    },
  };
}

/** With the whole source in context, a low temperature mostly reproduces its sentences. */
function revisionTemperature(mode: ReviseMode): number {
  return mode === "rewrite" || mode === "rework" || mode === "anti-detect" ? 0.7 : 0.3;
}

function buildRevisionProtocol(
  mode: ReviseMode,
  language: "zh" | "en",
  delivery: "tool" | "text-ranges" | "text-chapter" = "tool",
): string {
  const modes: Record<ReviseMode, { readonly en: string; readonly zh: string }> = {
    polish: { en: "Edit wording only; keep facts, events, characters, and causality.", zh: "只改文字表面，保持事实、事件、人物和因果。" },
    rewrite: { en: "Rewrite the affected passages; rewrite the whole chapter only when the instruction spans it. Use the source for story facts. Keep wording that already serves the scene and text that must stay verbatim, such as system prompts. Keep the actions and terms that change a decision; routine procedure or reference facts that need not be revealed here may be passed over without changing what is true.", zh: "重写受影响段落；只有要求跨越整章时才重写整章。以原文为事实来源，同时保留已经自然、有效的表达。系统提示等须原样出现的文字逐字保留。改变人物决定的动作、条件要留；例行流程和不必在此揭示的备查事实可以带过，不等于改动事实。" },
    rework: { en: "Scenes and conflict may be restructured within the supplied authority. Use the source for story facts and carry over effective reactions and wording where they still fit. Keep text that must stay verbatim, such as system prompts.", zh: "可在输入权威范围内重构场景与冲突。以原文为事实来源，原来有效的人物反应和表达能接上就留。系统提示等须原样出现的文字逐字保留。" },
    "anti-detect": { en: "Preserve story facts and causality while restating every sentence: vary sentence shape, word order, wording and paragraphing, and keep no source sentence except text that must stay verbatim such as system prompts.", zh: "修读起来别扭、刻意或重复的地方，保留已经自然的原句。保持剧情事实、人物身份、说话口气、动作顺序和因果。按本书要求必须出现的系统提示及其数字、规则照留。" },
    "spot-fix": { en: "Read the whole chapter, select the source line ranges the request actually needs, then replace those ranges and leave everything outside them untouched. The range follows the problem, not a line count: default to the smallest range; widen to the surrounding text, the whole exchange, a repeated explanation, a broken causal link or an awkward join when that is where the problem sits; and take in the scene or the chapter when the scene or the chapter is what is wrong. If the request flags passages as machine-like or suspected, first find what makes each one read that way, using the activated Skill's revision method, and repair that cause where it sits rather than rewording around it. The result is what the character is doing, seeing, or saying right now — not a ledger, rule sheet, or later projection — and keeps facts, numbers, names, and events. Do not lower the chapter's overall reading quality to satisfy one finding: leave what already reads naturally, with humor or warmth, alone; keep core facts, system rules, character relationships and locked story results unchanged; and introduce no unauthorized setting drift.", zh: "先读完整章，再选这次修订真正需要的原文行范围，然后替换这些范围，范围外的正文保持不动。范围跟着问题走，不按行数硬限：默认只选最小范围；问题落在前后文、一整段对白、一处重复解释、断掉的因果或别扭的衔接上，就把相关范围一起选进来；整场戏或整章表达确实有问题时，可以选到整场或整章。若请求标出检测为机器或疑似的段落，先按已激活 Skill 的修订方法找出每一处读着像机器写的具体原因，在原处对症重写，不是换个说法绕过去。写出来是人物此刻在做什么、看见什么、跟谁说话，不要写成流水账、规则清单或事后推演；事实、数字、人名和事件保持不变。不要为了满足一条审稿意见降低整章的阅读质量：已经自然、有趣、有温度的内容不动；核心事实、系统规则、人物关系和已锁定的剧情结果不变；不引入未经授权的设定漂移。" },
  };
  const deliveries = {
    tool: { en: "Submit the result through the required tool.", zh: "通过指定结果工具提交。" },
    "text-ranges": {
      en: "Line ranges are selected through the tool. The replacement prose is written out as plain text in the form the request asks for, never inside tool arguments.",
      zh: "行范围用工具选定；替换的正文直接写成文字，按随后的交稿要求给出，不放进工具参数。",
    },
    "text-chapter": {
      en: "Reply with the complete revised chapter as plain prose, beginning at its first sentence: no title, commentary, markup or code fence.",
      zh: "直接写出修订后的整章正文，从正文第一句开始：不带章名、说明、标记或代码块。",
    },
  } as const;
  const expressionContract = language === "en"
    ? "Use the author’s current style direction first, then the Work’s stated intent, style guide and book rules, then the active voice Skill and general writing defaults. Judge the cited passage in the full scene. Repair the cause, keeping the living detail, humor or direct feeling that already works. A repeated explanation can simply go when the scene already carries the fact. Keep the story and respect the authorized edit scope."
    : "采用作者当次要求的文风，再依次参考作品的作者意图、文风指南、书规文风条款、已激活的文风 Skill 和通用默认。把指出的问题放回整场戏修，留住原来有用的生活细节、合口气的玩笑和直接的情感。读者已经知道的事，删掉重复说明就可以。保持剧情事实，在本次授权范围内改。";
  return language === "en"
    ? `Revise with the activated professional Skill and governed context. ${modes[mode].en}\n\n${expressionContract}\n\n${deliveries[delivery].en}`
    : `按已激活的专业 Skill 和 governed context 修订。${modes[mode].zh}\n\n${expressionContract}\n\n${deliveries[delivery].zh}`;
}
