import { Type } from "@sinclair/typebox";
import { BaseAgent } from "./base.js";
import { SourcedReviewIndexToolSchema } from "./review-tool.js";
import type { ChapterMemo, ContextPackage } from "../models/input-governance.js";
import { renderMemoAsNarrativeBlock, renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { numberReviewSource, resolveObservationSources, type Observation } from "../models/observation.js";
import {loadWorkManifest} from '../harness/work-store.js';
import {readArtifactRevision} from '../harness/artifact-reader.js';
import {currentExecutionBaselineWork} from '../harness/execution-evidence.js';
import {chapterDocumentBody} from '../utils/chapter-document.js';
import {changedSourceRegion, sourceLineBodies} from '../utils/source-text.js';
import { chapterOpeningExcerpt, resolveLengthCountingMode } from "../utils/length-metrics.js";
import {chapterReviewContentHash} from '../utils/chapter-review-hash.js';

export const PROCEDURE_DISPLACES_SCENE = "procedure-displaces-scene";
export const CHAPTER_PLAN_DEVIATION = "chapter-plan-deviation";
export const OPENING_QUALITY = "opening-quality";
export const CHAPTER_OUTCOME = "chapter-outcome";
export const CHAPTER_CANON = "chapter-canon";
export const CHAPTER_TIMELINE = "chapter-timeline";
export const CHAPTER_LENGTH_FIT = "chapter-length-fit";

const TIMELINE_QUESTION = "Compare every surfaced retrospective reference to the same event, including references later in the same scene. Reconcile elapsed days first. Two references in the same scene that place one event a day apart versus several days apart can directly contradict each other, even without calendar dates. Resolve each claim at its own scene time and corroborate against the preceding chapter. Do not add an elapsed day at a chapter break. Treat approximate time-of-day wording as material only if it changes causal order or an established constraint. For a contradiction cite only the incorrect passage first and the shortest passage establishing the actual timing second. For compatibility cite matching sources, or cite the scene boundary if no claim can be compared.";

const retrospectiveTime = /昨[日天夜晚]|前[日夜天晚]|[几数两三四五六七八九十\d]+个?[天日夜周月年]以?前|\b(?:yesterday|last (?:night|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:hours?|days?|nights?|weeks?|months?|years?) (?:ago|earlier))\b/iu;
const previousDay = /昨[日天夜晚]|\b(?:yesterday|last night)\b/iu;
const severalDaysBack = /(?:[几数两二三四五六七八九十]+|[2-9]|\d{2,})[天日]以?前|\b(?:a few|several|two|three|four|five|six|seven|eight|nine|ten|[2-9]|\d{2,}) days (?:ago|earlier)\b/iu;
const TimelineReview = Type.Object({
  assessment: Type.Union([Type.Literal("issue"), Type.Literal("resolved"), Type.Literal("unavailable")]),
  summary: Type.String({ minLength: 1 }),
  sourceRefs: SourcedReviewIndexToolSchema.properties.observations.items.properties.sourceRefs,
  sameSceneEventPairs: Type.Array(Type.Object({
    previousDayLine: Type.Integer({ minimum: 1 }),
    severalDaysBackLine: Type.Integer({ minimum: 1 }),
  }, { additionalProperties: false }), {
    description: "Pair lines from the two provided reference groups only when both refer to the very same occurrence from the same scene time. Include a pair even if your overall judgment is compatible. Use an empty array when no pair shares an event and scene time.",
  }),
}, { additionalProperties: false });

export interface PublicationReview {
  readonly previousChapter?: string;
  readonly excess?: { readonly actual: number; readonly maximum: number };
}

export interface AuditResult {
  readonly observations: ReadonlyArray<Observation>;
  readonly summary: string;
  readonly unavailable?: boolean;
  readonly reviewedContentHash?: string;
  readonly publicationReviewKey?: string;
  readonly reviewedArtifact?: {workId:string;artifactId:string;revisionId:string};
  readonly tokenUsage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
}

export class ContinuityAuditor extends BaseAgent {
  get name(): string {
    return "continuity-auditor";
  }

  async auditChapter(
    _bookDir: string,
    chapterContent: string,
    chapterNumber: number,
    _genre: string | undefined,
    options: {
      readonly language: "zh" | "en";
      readonly contextPackage: ContextPackage;
      readonly temperature?: number;
      readonly chapterMemo?: ChapterMemo;
      readonly planOnly?: boolean;
      readonly autonomous?: boolean;
      readonly publication?: PublicationReview;
      readonly priorFindings?: readonly Observation[];
    },
  ): Promise<AuditResult> {
    const isEnglish = options.language === "en";
    const reviewProtocol = isEnglish
      ? "Audit this chapter against the activated review Skill and supplied governed context. Identify each observation with a code, assessment and exact numbered source lines. Do not estimate length; the host computes it. Return a concise overall summary. An empty observations array is valid."
      : "按已激活的审稿 Skill 和权威上下文审查本章。为每条观察提交代码、判断以及所给编号原文中的确切证据行。不估算字数，字数由宿主计算。提交简短总结，observations 为空是合法结果。";
    const sceneReview = isEnglish
      ? `Read each exchange as a whole. If several lines or paragraphs enumerate procedures or background without changing anyone's choice, risk or next action, report a quality issue as ${PROCEDURE_DISPLACES_SCENE} and cite the continuous span in the current chapter. Identify the consequential fact or action to keep and what can be passed over. Do not flag a technical detail or figure that actually drives the decision.`
      : `把一场交涉连起来读。若连续多句或多段在逐项念流程、账目或设定，却没有改变谁的决定、风险或下一步行动，用 ${PROCEDURE_DISPLACES_SCENE} 报一条正文质量问题，引用当前章节里受影响的连续行。说清哪条事实或动作改变了局面、必须留下，哪些交代可以带过。不要因为出现技术细节或数字就报问题。`;
    const planSourceId = `chapter-${chapterNumber}-plan`;
    const planReview = isEnglish
      ? `Use ${planSourceId} as the approved scope of this chapter. Compare the draft against the memo's opening, required scenes, outcome and limits. Report ${CHAPTER_PLAN_DEVIATION} with assessment "issue" if it skips or replaces a required event or outcome, treats an unwritten prerequisite as already established, or adds a consequential plot event outside the assigned chapter scope. Foreshadowing, minor connective details and phrasing are allowed. Cite the applicable plan lines and the conflicting draft passage. When an event is missing, cite the nearest draft lines showing where it was skipped or replaced.`
      : `以 ${planSourceId} 为本章已确定的范围，核对开场、必写场景、章末结果和限制。漏写或替换必写事件或结果、把未写前置情节当作已经发生、增加超出本章范围并改变剧情状态的重要事件时，用 ${CHAPTER_PLAN_DEVIATION} 报 issue。合理伏笔、衔接细节和措辞差异可以保留。引用对应章纲行和冲突正文；若是漏写，引用可见跳过或替代发生的相邻正文行。`;
    const primarySourceId = "chapter-" + chapterNumber;
    const precedingSourceId = "chapter-" + (chapterNumber - 1);
    const autonomousChecks = new Map<string, string>();
    if (options.autonomous) {
      autonomousChecks.set(CHAPTER_CANON, "Check locked rules, anchors, chronology, prerequisites, prior events, character knowledge and the long arc. A chapter number in a planning document alone does not lock an event. Valid new events and earlier payoffs are allowed. Cite the current prose and, for contradictions, the controlling reference.");
      autonomousChecks.set(CHAPTER_OUTCOME, "Identify an actual, perceptible gain or useful change for the protagonist, with exact prose evidence. A mere plan, promised reward or completed routine does not count.");
      if (options.publication?.excess) {
        const { actual, maximum } = options.publication.excess;
        autonomousChecks.set(CHAPTER_LENGTH_FIT, "Measured prose length: " + actual + "; normal upper limit: " + maximum + ". Independently test the case for a natural long chapter. If any passage can be materially condensed without losing an earned consequence, decision, evidence or necessary reaction, mark issue, cite the smallest compressible passage(s) and say what must stay. Mark resolved only if reasonable compression or an earlier boundary would sacrifice a necessary story beat; cite the passage that makes the extra space necessary. Canon, payoff and faithful planning by themselves do not justify extra length.");
      }
      if (chapterNumber === 1) autonomousChecks.set(OPENING_QUALITY, "Judge the actual first 500 characters (or words in English) on whether a first-time reader would continue. Evaluate immersion, character, premise and the immediate payoff. Use opening evidence, independent of the rest of the chapter.");
    }
    const systemPrompt = [
      reviewProtocol,
      !options.planOnly && sceneReview,
      options.chapterMemo && !options.autonomous && planReview,
      options.autonomous && "This is a publication gate. Report issue for material reading friction, padding, broken character logic, weak outcome, or a hard contradiction. Use story-structure for an incoherent premise, sequence or chapter boundary that needs scene replanning. Cite the smallest complete passage a revision should address. A stylistic preference with no material impact is an observation. Use resolved for each required check that passes, unavailable when evidence cannot settle it. Let the story determine a natural endpoint. A length exception alone is never a quality issue.",
      options.planOnly && (isEnglish ? "Check only chapter plan compliance." : "此轮只核对正文是否符合章纲。"),
    ].filter(Boolean).join("\n\n");
    const previousChapter = options.autonomous ? options.publication?.previousChapter : undefined;
    const sources = new Map([[primarySourceId, chapterContent]]);
    if (previousChapter) sources.set(precedingSourceId, previousChapter);
    const openingSourceId = primarySourceId + "-opening";
    const openingExcerpt = options.autonomous && chapterNumber === 1 ? chapterOpeningExcerpt(chapterContent, resolveLengthCountingMode(options.language)) : undefined;
    if (openingExcerpt) sources.set(openingSourceId, openingExcerpt);
    if (options.chapterMemo) {
      const memo = renderMemoAsNarrativeBlock(options.chapterMemo, options.language);
      sources.set(planSourceId, [memo.task, memo.notes].filter(Boolean).join("\n\n"));
    }
    if (!options.planOnly) {
      sources.set("governed-context", renderNarrativeSelectedContext(
        options.contextPackage.selectedContext.filter((entry) => !options.chapterMemo || entry.source !== "runtime/chapter_memo"),
        options.language,
      ));
    }
    let reviewedArtifact:AuditResult['reviewedArtifact'];
    let comparison:{scope:'episode_start'|'parent_revision';sourceId:string;before:{revisionId:string;checksum:string};after:{revisionId:string;checksum:string};changedRegion:ReturnType<typeof changedSourceRegion>}|undefined;
    if(this.ctx.bookId && !options.planOnly){
      let work;
      try{work=await loadWorkManifest(this.ctx.projectRoot,this.ctx.bookId);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      const prefix=`source/chapters/${String(chapterNumber).padStart(4,'0')}_`;
      const artifact=work?.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId&&r.path.startsWith(prefix)&&r.path.endsWith('.md')));
      if(work&&artifact?.currentRevisionId){
        const current=await readArtifactRevision({projectRoot:this.ctx.projectRoot,workId:work.id,artifactId:artifact.id,revisionId:artifact.currentRevisionId});
        const body=(text:string)=>chapterDocumentBody(text,chapterNumber,'',options.language);
        // A draft audit must not claim the identity of a different persisted revision.
        if(body(current.bytes.toString('utf8'))===chapterContent){
          reviewedArtifact={workId:work.id,artifactId:artifact.id,revisionId:current.revision.id};
          const baseline=currentExecutionBaselineWork();
          const beforeId=baseline===undefined?current.revision.parentRevisionId:baseline?.id===work.id?baseline.artifacts.find(a=>a.id===artifact.id)?.currentRevisionId:undefined;
          if(beforeId){
            const before=await readArtifactRevision({projectRoot:this.ctx.projectRoot,workId:work.id,artifactId:artifact.id,revisionId:beforeId});
            const beforeText=body(before.bytes.toString('utf8'));
            const sourceId=beforeId===current.revision.id?primarySourceId:`${primarySourceId}@${beforeId}`;
            if(sourceId!==primarySourceId)sources.set(sourceId,beforeText);
            comparison={scope:baseline===undefined?'parent_revision':'episode_start',sourceId,before:{revisionId:beforeId,checksum:before.revision.checksum},after:{revisionId:current.revision.id,checksum:current.revision.checksum},changedRegion:changedSourceRegion(beforeText,chapterContent)};
          }
        }
      }
    }
    const prior = (options.priorFindings ?? []).filter(finding => finding.code !== CHAPTER_TIMELINE);
    const requiredChecks = new Map([...prior.map(finding => [finding.code, finding.reviewQuestion ?? finding.summary] as const), ...autonomousChecks]);
    if (!options.publication?.excess && prior.some(finding => finding.code === CHAPTER_LENGTH_FIT)) {
      requiredChecks.set(CHAPTER_LENGTH_FIT, "Recheck the specific passages previously found compressible. Use this chapter as evidence for whether the compression preserved the necessary story and removed the cited repetition.");
    }
    const userPrompt = JSON.stringify({ chapterNumber,comparison,
      ...(prior.length ? {previousFindings:prior.map(({code,summary,sourceRefs})=>({code,summary,sourceRefs}))} : {}), sources: [...sources].map(([sourceId, content]) => ({ sourceId, numberedLines: numberReviewSource(content) })) });

    const { result, usage } = await this.submitSourcedReview(
      [
        { role: "system", content: systemPrompt },
        ...(comparison?[{role:'system' as const,content:'Separately check the actual before/current changes against the author-authorized revision region. Classify verified changes outside that region as scope and cite both versions. Classify ordinary content findings as quality and tool/external-operation claims as execution. Missing comparison evidence is unavailable, not a scope violation. A narrow edit request does not narrow a separately requested whole-chapter review.'}]:[]),
        ...(prior.length ? [{role:"system" as const,content:"Use the supplied finding codes for the required checks. Cite the current chapter for each substantive disposition. Use unavailable when the current sources do not settle a check."}] : []),
        { role: "user", content: userPrompt },
      ],
      sources, {
        name: "submit_chapter_review",
        label: isEnglish ? "Submit chapter review" : "提交章节审稿",
        description: isEnglish
          ? "Submit evidence-backed observations only."
          : "只提交有证据的审稿观察。",
      },
      { temperature: options.temperature, maxTokens: Math.min(4096, this.ctx.client.defaults.maxTokens),categoryRequired:!!comparison,requiredChecks,
        validateObservations:observations=>{
          for(const finding of observations){
            if (autonomousChecks.has(finding.code) && finding.assessment === "observation") {
              throw new Error("A publication check must be resolved, issue or unavailable.");
            }
            const citesOpening = finding.code === OPENING_QUALITY && openingExcerpt && finding.sourceRefs.some(ref =>
              (ref.sourceId === primarySourceId || ref.sourceId === openingSourceId) && openingExcerpt.includes(ref.quote));
            if (finding.code === OPENING_QUALITY && options.autonomous && finding.assessment !== "unavailable" && !citesOpening) {
              throw new Error("The opening check requires evidence from the actual first 500 units.");
            }
            if (options.autonomous && finding.assessment === "issue" && !citesOpening && !finding.sourceRefs.some(ref => ref.sourceId === primarySourceId)) {
              throw new Error("An automatic revision requires evidence from the current chapter.");
            }
            if(requiredChecks.has(finding.code) && (finding.category==='scope'||finding.category==='execution'||
              (finding.assessment!=='unavailable' && !citesOpening && !finding.sourceRefs.some(ref=>ref.sourceId===primarySourceId)))){
              throw Object.assign(new Error("Reassess this content finding using evidence from the current chapter or report that the evidence is unavailable."),
                {code:"CHAPTER_RECHECK_EVIDENCE_REQUIRED",findingCode:finding.code});
            }
          }
          for (const observation of observations.filter(item => item.code === CHAPTER_PLAN_DEVIATION && item.assessment === "issue")) {
            const ids = new Set(observation.sourceRefs.map(ref => ref.sourceId));
            if (!options.chapterMemo || !ids.has(planSourceId) || !ids.has(primarySourceId)) {
              throw Object.assign(new Error("Chapter plan deviations require citations to both the chapter plan and draft."), { code: "CHAPTER_PLAN_EVIDENCE_REQUIRED" });
            }
          }
          for(const observation of observations.filter(item=>item.category==='scope'&&item.assessment==='issue')){
            const ids=new Set(observation.sourceRefs.map(ref=>ref.sourceId));
            if(!comparison||comparison.before.revisionId===comparison.after.revisionId||!ids.has(comparison.sourceId)||!ids.has(primarySourceId))throw Object.assign(new Error('A scope violation requires distinct verified before/current sources and citations to both.'),{code:'REVIEW_SCOPE_EVIDENCE_REQUIRED'});
          }
        },
      },
    );
    const readTimeline = (finding: Parameters<typeof resolveObservationSources>[0][number]) =>
      resolveObservationSources([finding], new Map([[precedingSourceId, previousChapter ?? ""], [primarySourceId, chapterContent]]))[0]!;
    const retrospectiveLines = previousChapter ? sourceLineBodies(chapterContent).flatMap((text, index) =>
      retrospectiveTime.test(text) ? [{ line: index + 1, text }] : []) : [];
    const recent = retrospectiveLines.filter(({ text }) => previousDay.test(text) && !severalDaysBack.test(text));
    const earlier = retrospectiveLines.filter(({ text }) => severalDaysBack.test(text) && !previousDay.test(text));
    const timeline = previousChapter ? await this.submitStructured(
      [
        { role: "system", content: isEnglish
          ? "Audit prose chronology only. Judge elapsed time in the scene where a claim is made, and allow intelligible flashbacks and subjective character impressions."
          : "只审正文日序，使用中文给出判断。以时间说法出现的当下场景为基准，允许能对上的回叙和人物主观感受。账目、写法与章纲属于其他审核。" },
        { role: "user", content: JSON.stringify({ question: TIMELINE_QUESTION, currentChapter: primarySourceId, precedingChapter: precedingSourceId,
          retrospectiveLines, timeReferenceGroups: { previousDay: recent, severalDaysBack: earlier },
          sources: [{ sourceId: precedingSourceId, numberedLines: numberReviewSource(previousChapter) },
            { sourceId: primarySourceId, numberedLines: numberReviewSource(chapterContent) }] }) },
      ],
      { name: "submit_chapter_timeline", label: isEnglish ? "Submit chronology review" : "提交章节日序核对",
        description: "Submit the chronology judgment and inclusive source line ranges in this call.",
        parameters: TimelineReview,
        validate: result => {
          const { sameSceneEventPairs, ...submission } = result;
          const finding = readTimeline({ ...submission, code: CHAPTER_TIMELINE, evidence: [] });
          const currentQuotes = new Set(finding.sourceRefs.filter(ref => ref.sourceId === primarySourceId).map(ref => ref.quote));
          if (finding.assessment !== "unavailable" && !currentQuotes.size) {
            throw new Error("A timeline disposition requires evidence from the current chapter.");
          }
          if (finding.assessment === "issue" && (finding.sourceRefs[0]?.sourceId !== primarySourceId ||
            (currentQuotes.size < 2 && !finding.sourceRefs.some(ref => ref.sourceId === precedingSourceId)))) {
            throw new Error("Cite the incorrect current passage first and its contradictory passage second.");
          }
          if (sameSceneEventPairs.some(pair => !recent.some(line => line.line === pair.previousDayLine)
            || !earlier.some(line => line.line === pair.severalDaysBackLine))) {
            throw new Error("Use only lines from the two supplied time reference groups for same-scene event pairs.");
          }
          return result;
        } },
      { temperature: options.temperature, maxTokens: Math.min(2048, this.ctx.client.defaults.maxTokens), professionalGuidance: false },
    ) : undefined;
    let chronology: Observation | undefined;
    if (timeline) {
      const { sameSceneEventPairs, ...submission } = timeline.result;
      const pair = sameSceneEventPairs[0];
      const sourceLine = (line: number) => ({ sourceId: primarySourceId, startLine: line, endLine: line });
      chronology = readTimeline({ code: CHAPTER_TIMELINE, evidence: [], reviewQuestion: TIMELINE_QUESTION, ...(pair ? {
        assessment: "issue",
        summary: isEnglish ? "In the same scene, the same event is described as occurring on the previous day and several days ago."
          : "同一场景回指同一事件，一处说在昨日或昨夜，另一处却说在数日前。",
        sourceRefs: [sourceLine(pair.severalDaysBackLine), sourceLine(pair.previousDayLine)],
      } : submission) });
    }
    const reviewedContentHash = chapterReviewContentHash(chapterContent,chapterNumber);
    const observations = chronology
      ? [...result.observations.filter(item => item.code !== CHAPTER_TIMELINE), chronology]
      : result.observations;
    return {
      observations: observations.map(observation => ({...observation,targetHash:reviewedContentHash,...(options.autonomous ? { origin:"automatic-review" as const } : {})})),
      summary: result.summary,
      tokenUsage: timeline ? { promptTokens: usage.promptTokens + timeline.usage.promptTokens,
        completionTokens: usage.completionTokens + timeline.usage.completionTokens,
        totalTokens: usage.totalTokens + timeline.usage.totalTokens } : usage,
      reviewedContentHash,
      ...(reviewedArtifact?{reviewedArtifact}:{}),
    };
  }
}
