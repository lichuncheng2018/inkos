import { Type, type Static } from "@sinclair/typebox";
import { BaseAgent } from "./base.js";
import { SourcedReviewIndexToolSchema } from "./review-tool.js";
import type { ChapterMemo, ContextPackage } from "../models/input-governance.js";
import { isAuthorDeadlineNote, renderMemoAsNarrativeBlock, renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { numberReviewSource, resolveObservationSources, type Observation } from "../models/observation.js";
import {loadWorkManifest} from '../harness/work-store.js';
import {readArtifactRevision} from '../harness/artifact-reader.js';
import {currentExecutionBaselineWork} from '../harness/execution-evidence.js';
import {chapterDocumentBody} from '../utils/chapter-document.js';
import {changedSourceRegion, sourceLineBodies} from '../utils/source-text.js';
import {chapterReviewContentHash} from '../utils/chapter-review-hash.js';

export const PROCEDURE_DISPLACES_SCENE = "procedure-displaces-scene";
export const PROSE_READABILITY = "prose-readability";
export const CHAPTER_PLAN_DEVIATION = "chapter-plan-deviation";
export const CHAPTER_STRUCTURE_ISSUE = "chapter-structure-issue";
export const SCENE_STRUCTURE_ISSUE = "scene-structure-issue";
export const OPENING_QUALITY = "opening-quality";
export const CHAPTER_OUTCOME = "chapter-outcome";
export const CHAPTER_CAUSALITY = "chapter-causality";
export const CHAPTER_MOMENTUM = "chapter-momentum";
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

const CausalLineRangeSchema = Type.Object({
  startLine: Type.Integer({ minimum: 1 }),
  endLine: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

const CausalClaimSchema = Type.Object({
  label: Type.String({ minLength: 1, maxLength: 48, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
  claim: Type.String({ minLength: 1 }),
  evidence: Type.Array(CausalLineRangeSchema, { maxItems: 4 }),
  contraryEvidence: Type.Array(CausalLineRangeSchema, { maxItems: 4 }),
  contraryEvidenceNote: Type.String({ minLength: 1 }),
  outcomeLines: Type.Array(CausalLineRangeSchema, { maxItems: 4 }),
  inference: Type.String({ minLength: 1 }),
  extent: Type.String({ minLength: 1 }),
  outcome: Type.String({ minLength: 1 }),
  status: Type.Union([
    Type.Literal("supported"),
    Type.Literal("issue"),
    Type.Literal("observation"),
    Type.Literal("unavailable"),
  ]),
  summary: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

const ChapterCausalityAuditSchema = Type.Object({
  disposition: Type.Union([Type.Literal("issue"), Type.Literal("resolved"), Type.Literal("unavailable")]),
  summary: Type.String({ minLength: 1 }),
  dispositionLines: Type.Array(CausalLineRangeSchema, { maxItems: 8 }),
  claims: Type.Array(CausalClaimSchema, { maxItems: 8 }),
}, { additionalProperties: false });

type CausalLineRange = Static<typeof CausalLineRangeSchema>;
type CausalClaim = Static<typeof CausalClaimSchema>;
type ChapterCausalityAudit = Static<typeof ChapterCausalityAuditSchema>;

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
      ? "Audit the chapter as a reader against the activated review Skill and supplied governed context. Keep story appeal, natural language, believable characterization and proportionate emotion, payoff, and desire to continue as separate dimensions; they can disagree. Report concrete reading friction or a specific strength with exact numbered source lines. Do not let one dimension compensate for another or combine them into an overall score. Leave numerical word-position deadlines to the writing stage; the host computes length. An empty observations array is valid when no independent review questions are required; submit an observation for every required question."
      : "结合已激活的审稿 Skill 和权威上下文，以读者身份审查全章。把故事吸引力、语言自然度、人物可信度与情绪合宜度、兑现效果、读者是否想继续看分开判断；这些维度可以各有强弱。只报有原文依据的实际阅读阻力或具体长处，引用确切行。不要让一个维度抵消另一个，也不要合成总分。事件须在第几字前发生，留给写作环节处理；字数由宿主计算。没有必答核对项时 observations 可以为空，每项必答核对都要记录观察。";
    const sceneReview = isEnglish
      ? `Read the exchange or aftermath as a whole. Use the local code only if the existing scene order can stay. When consecutive passages turn into a record of routine tasks or accounts, empty gestures between replies, or question-and-answer exposition without changing a choice, risk, feeling or relationship, report it as ${PROCEDURE_DISPLACES_SCENE} and cite the continuous span in the current chapter, limited to the passages that need the repair. Identify the consequential fact or action to keep and which routine steps can be passed over. Leave genuine character beats and details that drive a decision alone.`
      : `把一场交涉或事后的收尾连起来读。能保留场次组织、只需删减局部时，找出连续几段只在逐项记杂务、账目或设定的地方，也留意对白间反复出现的无用动作、只为交接设定的问答和重复说明的心声。这些内容如果没有影响人物的选择、风险、情绪或关系，又拖住了这场戏，用 ${PROCEDURE_DISPLACES_SCENE} 报一条正文质量问题。引用本章发生问题的最短连续范围。指出哪个事实、决定或人物反应要留下，哪几步可以带过。能显出人物、影响决定或留下有效线索的细节照留。`;
    const readabilityReview = isEnglish
      ? `Read whole scenes in the intended voice: the author’s current direction, the Work’s stated intent and style guide, then the active Skill. Follow what the person can know and attend to, what the reader already understands, and what makes the result matter. Use ${PROSE_READABILITY}-<distinct label> for material friction that can be repaired without changing story facts or events. Explain where the reader lost the thread, where a reaction or line of dialogue stopped sounding like this person, or what the scene had already shown before the narration repeated or defended it. A line that hands over several separate items in one breath reads as a notice rather than a person talking; report it and say which of those items the scene actually needs said aloud. A thought that reacts to something the chapter never established as mattering to this person is ungrounded; report it and name the missing basis rather than asking for the thought to be cut. Direct exposition, reflection, description and a quiet reaction can earn their place. Assess their effect in context. Group repetitions of one problem within a scene into one finding. Quote only the current lines to edit; name the earlier cue, necessary information or useful character beat to keep in the summary. Stylistic alternatives without a material reading cost are observations.`
      : `先按作者当次要求、作品意图和文风指南读完整场，再用已激活的 Skill 补足未约定的地方。顺着视角人物当下所知、所想和彼此的关系，判断读者在哪里看懂了变化、为什么在意它。用 ${PROSE_READABILITY}-具体短标签 报影响阅读且能在保留事实和事件的前提下修顺的问题。说清读者在哪里跟丢了、哪句反应或对白不像眼前这个人，或在旁白重复总结、说明限制之前，读者已经从哪里看明白。一句话里把好几件事一口气交代完，读起来是通知而不是人在说话，按问题报，并说明这几件事里哪一件才是这场戏真正需要说出口的。人物为一个前面从没交代过分量的东西突然心疼、算计或高兴，是没有依据的念头，按问题报并指出缺的是什么依据，而不是要求把这句念头删掉。写景、感慨、直接交代和安静的反应都按当场的作用判断。场内同一原因合成一条，只引用需要编辑的当前正文行，在说明里写清前面已有的铺垫和这处要保留的有效信息或人物反应。可有可无的措辞偏好记作 observation。`;
    const structuralReview = isEnglish
      ? `Classify structural issues before minor prose edits. Use ${CHAPTER_STRUCTURE_ISSUE} with assessment issue when the chapter lacks a consequential attempt or outcome, the ending breaks its causal progression, or multiple routine sequences displace the story's meaningful choices or consequences even though the required outcomes are present. A brief payoff followed by an extended chain of errands or confirmations can be structural without violating the plan. Use ${SCENE_STRUCTURE_ISSUE} with assessment issue if the solution is restructuring one exchange or scene, such as merging separate trips for the same result, restoring a missing causal turn, or reordering what the character learns, reacts to, or does within that scene so their response makes sense. If cutting a few redundant lines can repair the problem without reorganizing the scene, use the local prose code instead. For a scene-level repair, cite the shortest complete scene or exchange that has to be reorganized. For a chapter-level issue, cite the draft lines that demonstrate it. Identify the choices, changes, useful emotion or atmosphere to preserve. Quiet scenes, stylistic preferences and deliberate open questions alone do not qualify. Missing or forbidden plan events use ${CHAPTER_PLAN_DEVIATION}.`
      : `先判断结构，再挑局部表达。用 ${CHAPTER_STRUCTURE_ISSUE} 报 issue 的情形：全章缺少会改变局面的尝试或结果，章末因果脱节，或多个例行场面占据主要篇幅，让有分量的选择、反应和后果没有得到展开。即便章纲该写的结果都出现了，核心结果刚兑现、大段篇幅只剩奔走交接或重复确认，仍可构成此问题。一个场景内须重排或合并场面才能解决的，用 ${SCENE_STRUCTURE_ISSUE} 报 issue，例如为同一结果来回见人、两段对话重复同一个转折、缺失决定结果的行动，或必须调整人物知情、反应与行动的顺序，才能让这一场成立。删掉少量冗句即可解决的才报局部问题。场景问题引用需要重排的最小完整场面或交涉，整章结构问题引用能说明问题的当前正文。指出须保留的选择、后果、情绪或氛围。有意留白、安静场景和文风偏好本身不算问题。章纲事件漏写或越界用 ${CHAPTER_PLAN_DEVIATION}。`;
    const planSourceId = `chapter-${chapterNumber}-plan`;
    const planReview = isEnglish
      ? `Use ${planSourceId} as the approved scope of this chapter. Compare the draft against the memo's opening, required scenes, outcome and limits. Report ${CHAPTER_PLAN_DEVIATION} with assessment "issue" if it skips or replaces a required event or outcome, treats an unwritten prerequisite as already established, or adds a consequential plot event outside the assigned chapter scope. A required event changes power, resources, knowledge, a relationship, risk or direction. Omitting travel, tidying, courtesy, repeated confirmation or how-to is not a deviation. Foreshadowing, minor connective details and phrasing are allowed. Cite the applicable plan lines and the conflicting draft passage. When an event is missing, cite the nearest draft lines showing where it was skipped or replaced.`
      : `以 ${planSourceId} 为本章已确定的范围，核对开场、必写场景、章末结果和限制。漏写或替换必写事件或结果、把未写前置情节当作已经发生、增加超出本章范围并改变剧情状态的重要事件时，用 ${CHAPTER_PLAN_DEVIATION} 报 issue。必写的是改变实力、资源、认知、关系、风险或下一步的事。漏掉赶路、整理、客套、重复确认或手法演示不算偏离。合理伏笔、衔接细节和措辞差异可以保留。引用对应章纲行和冲突正文；若是漏写，引用可见跳过或替代发生的相邻正文行。`;
    const primarySourceId = "chapter-" + chapterNumber;
    const precedingSourceId = "chapter-" + (chapterNumber - 1);
    const autonomousChecks = new Map<string, string>();
    if (options.autonomous) {
      autonomousChecks.set(CHAPTER_CANON, "Check locked rules, anchors, chronology, prerequisites, prior events, character knowledge and the long arc. A chapter number in a planning document alone does not lock an event. Valid new events and earlier payoffs are allowed. Cite the current prose and, for contradictions, the controlling reference. Also check that a stated total is reachable from the stated parts, that a time or speed comparison names a comparable basis, that a capability claim does not exceed what this chapter actually tested, that the character only knows what they could have learned, and that the narration stays inside the established viewpoint. A figure that matches the ledger but is worded so the reader cannot follow it is still an issue. Before calling a figure inconsistent with a ledger, recompute each ledger row from the items that row lists: its net change is the sum of its own income and spending, and the running balance follows from the row above. If the ledger's ending balance and the total stated in the prose agree, the figures are consistent, even when the prose names an intermediate total the ledger does not. Report a contradiction only after that recomputation still disagrees, and quote the row and the arithmetic that disagree.");
      autonomousChecks.set(CHAPTER_OUTCOME, isEnglish
        ? "Identify an actual, perceptible gain or useful change for the protagonist, with exact prose evidence. A mere plan, promised reward or completed routine does not count. The gain has to reach the character: they notice it themselves, or it changes something concrete in their life. If only the narration sums up its meaning or hands the reader an abstract appraisal, report issue and cite those lines. An abstract statement that the character feels settled, relieved or hopeful is the narration appraising them, not their own reaction; it does not settle this check. Also ask whether the reader can feel what the result means to this person. If only a figure, a count or a balance changes and the character has no reaction of their own, report issue. A reaction also needs a basis: if what they react to was never shown to matter to them, say what is missing."
        : "找出主角实际得到、读者能看见的收获或有利变化，并引用确切原文。只是计划、许诺或办完一件例行事务不算。收获要落到人物身上：由他自己发现，或改变了他生活里某件具体的事。如果只是旁白替读者总结意义、给出抽象评价，按 issue 报，并引用那几句。「心里踏实了」「日子有了奔头」这类抽象状态是旁白在给人物下结论，不是人物自己的反应，不能据此判 resolved。还要看读者能不能感到这件事对这个人意味着什么。如果只有数值、次数或余额在变，人物自己没有任何反应，同样按 issue 报。反应还要有依据：如果他反应的那件事前面从没显示出对他有分量，指出缺的是什么。");
      autonomousChecks.set(CHAPTER_MOMENTUM, isEnglish
        ? "Read only the last three paragraphs. Judge whether the chapter reaches a natural endpoint: a concrete open question, an intention or live danger, a landed result, or a reflection that genuinely belongs to the character and adds something. Report issue only for an empty formulaic summary, forced outlook, or repetition that merely ties up what the reader already knows; cite the closing passage. A quiet ending or a meaningful reflection can pass without a new cliffhanger."
        : "只读最后三段。判断全章是否自然收住：可以留下具体的未决问题、人物将要做的事或危险，也可以落在已经兑现的结果或真正属于人物、另有内容的感受上。只有空泛套话式总结、强行展望，或把读者已知内容再收拢复述一遍时才按 issue 报，并引用收尾那几句。安静收尾和有分量的感慨不必另造悬念，可以通过。");
      if (options.publication?.excess) {
        const { actual, maximum } = options.publication.excess;
        autonomousChecks.set(CHAPTER_LENGTH_FIT, "Measured prose length: " + actual + "; normal upper limit: " + maximum + ". Independently test the case for a natural long chapter. If any passage can be materially condensed without losing an earned consequence, decision, evidence or necessary reaction, mark issue, cite the smallest compressible passage(s) and say what must stay. Mark resolved only if reasonable compression or an earlier boundary would sacrifice a necessary story beat; cite the passage that makes the extra space necessary. Canon, payoff and faithful planning by themselves do not justify extra length.");
      }
      if (chapterNumber === 1) autonomousChecks.set(OPENING_QUALITY, "Judge the complete first chapter on whether a first-time reader would read the next one. Evaluate how it opens, how naturally it moves, whether the central premise appears in action, how the characters behave, whether the events hold together, and whether the chapter leaves a reason to continue. Check that people talk like people: an exchange that delivers several separate items in one breath reads as a notice. Check that what a character thinks or feels has a basis the chapter itself established. Use the chapter's own evidence. Do not reward or punish it for how much happens in its first paragraphs; a slow build that earns its turn is as valid as an immediate hook, and a forced hook that crowds the opening is a defect.");
    }
    const systemPrompt = [
      reviewProtocol,
      !options.planOnly && !options.autonomous && structuralReview,
      !options.planOnly && sceneReview,
      !options.planOnly && readabilityReview,
      // The plan is already a source in every mode, so the reviewer can always
      // check the draft against it. Autonomous production skipped the instruction
      // and had no channel for a plan deviation: a draft that contradicts a locked
      // chapter card passed unchallenged.
      options.chapterMemo && planReview,
      options.autonomous && (isEnglish
        ? "This is a publication gate. Report issue for material reading friction, padding, broken character logic, weak outcome, or a hard contradiction. Also report when the ending breaks the chapter's causal progression, or when routine sequences displace the meaningful choices and consequences even though the planned outcomes are present. Report issue when the protagonist only analyses, decides, executes and balances accounts through the whole chapter, so the reader watches a task get finished instead of a person living through it; cite where a real reaction is most missing. Short sentences, direct narration, complete events and a consistent voice are not by themselves evidence of good prose. Do not judge by emotion-word counts, emotion density, interior-monologue share or exclamation marks, and do not ask for more of them. A previously flagged sentence being gone is not evidence that the problem was repaired: if the reader still lacks the person, the feeling or the basis, report issue again and say what the passage needs. When the reader is missing a person, compression is not the fix; say so instead of prescribing a shorter line. Use story-structure for an incoherent premise, sequence or chapter boundary that needs scene replanning. Cite the smallest complete passage a revision should address. A stylistic preference with no material impact is an observation. Use resolved for each required check that passes, unavailable when evidence cannot settle it. Let the story determine a natural endpoint. A length exception alone is never a quality issue."
        : "这是一道发布关口。出现影响阅读的阻力、注水、人物逻辑断裂、收获薄弱或硬性矛盾时，报 issue。章末因果脱节，或章纲该有的结果虽然都在、却有多个例行场面挤占了有分量的选择和后果时，同样报 issue。人物如果整章只在分析、决策、执行和收账，读者看到的是任务被完成而不是一个人在经历这件事，按 issue 报，并引用最缺真实反应的位置。句子短、交代直接、事件齐全、人物声口统一，本身不构成质量良好的证据。不要按情绪词数量、情绪密度、心理描写比例或感叹号数量判断，也不要要求增加这些。上一次被指出的句子消失了，不等于问题修好了：读者如果仍然看不到人、感受不到情绪或找不到依据，照样报 issue，并说明这段需要补的是什么。读者缺的是人时，压缩不是解法，不要开出「压成一句话」的处方。前提、顺序或章界本身不成立、需要重排场次的，用 story-structure。引用修订需要处理的最小完整段落。只有文风偏好、没有实际阅读影响的，记 observation。必答核对通过用 resolved，证据不足以判断用 unavailable。让故事自己决定自然收尾。单纯篇幅超限不算质量问题。"),
      options.planOnly && (isEnglish ? "Check only chapter plan compliance." : "此轮只核对正文是否符合章纲。"),
    ].filter(Boolean).join("\n\n");
    const previousChapter = options.autonomous ? options.publication?.previousChapter : undefined;
    const sources = new Map([[primarySourceId, chapterContent]]);
    if (previousChapter) sources.set(precedingSourceId, previousChapter);
    if (options.chapterMemo) {
      const memo = renderMemoAsNarrativeBlock(options.chapterMemo, options.language);
      const reviewNotes = memo.notes.split("\n").filter(line => !isAuthorDeadlineNote(line, options.language)).join("\n").trim();
      sources.set(planSourceId, [memo.task, reviewNotes].filter(Boolean).join("\n\n"));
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
    const isCausalityCode = (code: string) => code === CHAPTER_CAUSALITY || code.startsWith(`${CHAPTER_CAUSALITY}-`);
    const priorCausalityFindings = (options.priorFindings ?? []).filter(finding => isCausalityCode(finding.code));
    const prior = (options.priorFindings ?? []).filter(finding => finding.code !== CHAPTER_TIMELINE && !isCausalityCode(finding.code));
    const requiredChecks = new Map([
      ...prior.map(finding => [finding.code, finding.reviewQuestion ?? finding.summary] as const),
      ...autonomousChecks,
    ]);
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
            const citesChapter = finding.sourceRefs.some(ref => ref.sourceId === primarySourceId);
            if (finding.code === OPENING_QUALITY && options.autonomous && finding.assessment !== "unavailable" && !citesChapter) {
              throw new Error("The first-chapter check requires evidence from the complete chapter.");
            }
            if (options.autonomous && finding.assessment === "issue" && !citesChapter) {
              throw new Error("An automatic revision requires evidence from the current chapter.");
            }
            if(requiredChecks.has(finding.code) && (finding.category==='scope'||finding.category==='execution'||
              (finding.assessment!=='unavailable' && !citesChapter))){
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
          for (const observation of observations.filter(item => item.assessment === "issue"
            && (item.code === CHAPTER_STRUCTURE_ISSUE || item.code === SCENE_STRUCTURE_ISSUE))) {
            if (!observation.sourceRefs.some(ref => ref.sourceId === primarySourceId)) {
              throw Object.assign(new Error("Structural issues require a citation to the current draft."), { code: "CHAPTER_STRUCTURE_EVIDENCE_REQUIRED" });
            }
          }
          for(const observation of observations.filter(item=>item.category==='scope'&&item.assessment==='issue')){
            const ids=new Set(observation.sourceRefs.map(ref=>ref.sourceId));
            if(!comparison||comparison.before.revisionId===comparison.after.revisionId||!ids.has(comparison.sourceId)||!ids.has(primarySourceId))throw Object.assign(new Error('A scope violation requires distinct verified before/current sources and citations to both.'),{code:'REVIEW_SCOPE_EVIDENCE_REQUIRED'});
          }
        },
      },
    );
    // The causal audit judges what the character can already know, so it needs the
    // chapter memo and the tail of the previous chapter as background, not as evidence.
    const causalBackground = [
      sources.get(planSourceId) ? `本章章策：\n${sources.get(planSourceId)}` : "",
      previousChapter ? `上一章结尾：\n${previousChapter.slice(-1500)}` : "",
    ].filter(Boolean).join("\n\n") || undefined;
    const causalAudit = options.planOnly ? undefined : await this.submitStructured(
      [
        { role: "system", content: isEnglish
          ? `Run a focused causal audit, independent of chapter plan and prose style. Follow each consequential claim through evidence, inference, extent of what was actually checked or acted on, and outcome. For each claim, select exact current line ranges for supporting evidence and the strongest contrary evidence; if no contrary evidence appears, say so explicitly. Line ranges may cite only the current chapter; the chapter memo and the previous chapter are background for what the character already knows and which quantities and states are already established, never evidence. One matching reference supports that single test, not the repeatability of a measurement already observed to vary. Compare the claim's scope with the tested or acted-on scope, and check that relevant objects, quantities and states carry into the outcome. Verification that fits the character's actual reaction is enough; do not demand routine steps a reader can infer. A definite material break is status issue; a contained physical or wording ambiguity that does not change the main result is status observation; a supported chain is supported. Keep distinct claims separate. Previous causal findings, if supplied, are recheck questions only, never evidence. The top-level disposition is issue only if at least one claim is a material issue; limited observations alone leave it resolved. Return the required structured result only.`
          : `做一次聚焦的因果核查，与章纲审查和行文审查分开。对每个有分量的主张，依次核对证据、推断、实际检查或行动覆盖的范围、以及结果。每个主张都用当前章确切行号分别选出支持证据与最强反证；若没有反证，要明确说明没有找到。行号只能引用本章正文；章策和上一章只用来判断人物此刻已经知道什么、哪些数量和状态是既成的，不作为证据引用。一次吻合的对照只支持当次结论，不能证明一个已经表现出波动的测量具有重复性。比较主张范围与实际核验或行动范围，并确认相关物件、数量和状态在结果里接得上。人物已经核对到符合他当时反应的程度就够，不要求补写读者能自然补足的例行核验步骤。确定的实质断点用 status issue；不改变主要结果的局部物理或措辞歧义用 status observation；因果链成立用 supported。彼此独立的主张分开提交。若提供了先前因果意见，只把它们当作待复核问题，不能当成证据。只有至少一条 material issue 时顶层 disposition 才用 issue；只有局部 observation 时仍用 resolved。只返回指定结构化结果。` },
        { role: "user", content: JSON.stringify({
          chapterNumber,
          currentChapter: primarySourceId,
          numberedLines: numberReviewSource(chapterContent),
          ...(causalBackground ? { backgroundForCharacterKnowledge: causalBackground } : {}),
          ...(priorCausalityFindings.length ? { previousCausalQuestions: priorCausalityFindings.map(({ code, summary, sourceRefs }) => ({
            code, question: summary, previousEvidence: (sourceRefs ?? []).map(ref => ref.quote),
          })) } : {}),
        }) },
      ],
      {
        name: "submit_chapter_causality",
        label: isEnglish ? "Submit causal review" : "提交因果审查",
        description: isEnglish
          ? "Submit a structured independent causal audit with exact current-chapter line ranges."
          : "提交独立的结构化因果核查，并引用当前章节的确切行范围。",
        parameters: ChapterCausalityAuditSchema,
        validate: submission => {
          const lines = sourceLineBodies(chapterContent);
          const labels = new Set<string>();
          const validRanges = (ranges: readonly CausalLineRange[]) => ranges.every(range =>
            range.startLine <= range.endLine && range.endLine <= lines.length
            && lines.slice(range.startLine - 1, range.endLine).some(line => line.trim().length > 0));
          if (!validRanges(submission.dispositionLines)) throw Object.assign(
            new Error("Causal disposition cites an invalid current-chapter line range."), { code: "CHAPTER_CAUSALITY_RANGE_INVALID" });
          for (const claim of submission.claims) {
            if (labels.has(claim.label)) throw Object.assign(
              new Error("Causal claims require distinct labels."), { code: "CHAPTER_CAUSALITY_LABEL_DUPLICATE", label: claim.label });
            labels.add(claim.label);
            if (![...claim.evidence, ...claim.contraryEvidence, ...claim.outcomeLines].every(range => validRanges([range]))) throw Object.assign(
              new Error("Causal claim cites an invalid current-chapter line range."), { code: "CHAPTER_CAUSALITY_RANGE_INVALID", label: claim.label });
            if (claim.status === "supported" && !claim.evidence.length) throw Object.assign(
              new Error("A supported causal claim requires source evidence."), { code: "CHAPTER_CAUSALITY_EVIDENCE_REQUIRED", label: claim.label });
            if ((claim.status === "issue" || claim.status === "observation")
              && ![...claim.evidence, ...claim.contraryEvidence, ...claim.outcomeLines].length) throw Object.assign(
              new Error("A causal finding requires current-chapter source lines."), { code: "CHAPTER_CAUSALITY_EVIDENCE_REQUIRED", label: claim.label });
          }
          const hasIssue = submission.claims.some(claim => claim.status === "issue");
          if ((submission.disposition === "issue") !== hasIssue) throw Object.assign(
            new Error("The causal disposition must match the material findings."), { code: "CHAPTER_CAUSALITY_DISPOSITION_MISMATCH" });
          if (submission.disposition === "resolved" && submission.claims.some(claim => claim.status === "unavailable")) throw Object.assign(
            new Error("An unresolved causal claim requires an unavailable disposition."), { code: "CHAPTER_CAUSALITY_DISPOSITION_MISMATCH" });
          if (submission.disposition !== "unavailable" && !submission.dispositionLines.length) throw Object.assign(
            new Error("A causal disposition requires current-chapter evidence."), { code: "CHAPTER_CAUSALITY_EVIDENCE_REQUIRED" });
          return submission;
        },
      },
      { temperature: options.temperature ?? 0.3, maxTokens: Math.min(4096, this.ctx.client.defaults.maxTokens), professionalGuidance: false, includeAuthorRequest: false },
    );
    const causalSourceRefs = (ranges: readonly CausalLineRange[]) => ranges.map(range => ({
      sourceId: primarySourceId, startLine: range.startLine, endLine: range.endLine,
    }));
    // Causal citations keep their line ranges so a repeated quote still binds to the
    // passage the audit cited instead of being dropped as an unsafe edit target.
    const causalRanges: CausalLineRange[][] = causalAudit ? [
      causalAudit.result.dispositionLines,
      ...causalAudit.result.claims.filter(claim => claim.status === "issue" || claim.status === "observation")
        .map(claim => [...claim.evidence, ...claim.outcomeLines]),
    ] : [];
    const causalObservations = causalAudit ? resolveObservationSources([
      {
        code: CHAPTER_CAUSALITY,
        assessment: causalAudit.result.disposition,
        category: "quality",
        summary: causalAudit.result.summary,
        evidence: [],
        sourceRefs: causalSourceRefs(causalAudit.result.dispositionLines),
      },
      ...causalAudit.result.claims.filter(claim => claim.status === "issue" || claim.status === "observation").map(claim => ({
        code: `${CHAPTER_CAUSALITY}-${claim.label}`,
        assessment: claim.status as "issue" | "observation",
        category: "quality" as const,
        summary: [claim.claim, claim.summary, `推断：${claim.inference}`, `范围：${claim.extent}`, `结果：${claim.outcome}`,
          claim.contraryEvidence.length
            ? `反证见第${claim.contraryEvidence.map(range => range.startLine === range.endLine ? range.startLine : `${range.startLine}-${range.endLine}`).join("、")}行：${claim.contraryEvidenceNote}`
            : `反证：${claim.contraryEvidenceNote}`].join("\n"),
        evidence: [],
        // Contrary evidence often sits in another scene. Keep it out of the edit
        // targets so a repair does not rewrite the span between the two passages.
        sourceRefs: causalSourceRefs([...claim.evidence, ...claim.outcomeLines]),
      })),
    ], new Map([[primarySourceId, chapterContent]])).map((observation, index) => ({
      ...observation,
      sourceRefs: observation.sourceRefs.map((reference, referenceIndex) => {
        const range = causalRanges[index]?.[referenceIndex];
        return range ? { ...reference, startLine: range.startLine, endLine: range.endLine } : reference;
      }),
    })) : [];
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
    const observations = [
      ...result.observations.filter(item => item.code !== CHAPTER_TIMELINE && !isCausalityCode(item.code)),
      ...causalObservations,
      ...(chronology ? [chronology] : []),
    ];
    const causalUsage = causalAudit?.usage;
    const timelineUsage = timeline?.usage;
    return {
      observations: observations.map(observation => ({
        ...observation,
        ...(!observation.category && (observation.code === CHAPTER_STRUCTURE_ISSUE || observation.code === SCENE_STRUCTURE_ISSUE)
          ? { category: "quality" as const } : {}),
        ...(!observation.category && (observation.code === CHAPTER_CAUSALITY || observation.code.startsWith(`${CHAPTER_CAUSALITY}-`))
          ? { category: "quality" as const } : {}),
        targetHash: reviewedContentHash,
        ...(options.autonomous ? { origin: "automatic-review" as const } : {}),
      })),
      summary: result.summary,
      ...(causalAudit?.result.disposition === "unavailable" ? { unavailable: true } : {}),
      tokenUsage: {
        promptTokens: usage.promptTokens + (causalUsage?.promptTokens ?? 0) + (timelineUsage?.promptTokens ?? 0),
        completionTokens: usage.completionTokens + (causalUsage?.completionTokens ?? 0) + (timelineUsage?.completionTokens ?? 0),
        totalTokens: usage.totalTokens + (causalUsage?.totalTokens ?? 0) + (timelineUsage?.totalTokens ?? 0),
      },
      reviewedContentHash,
      ...(reviewedArtifact?{reviewedArtifact}:{}),
    };
  }
}
