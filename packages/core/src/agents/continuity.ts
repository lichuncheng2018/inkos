import { dialoguePassages, focusReview } from "./story-focus.js";
import { Type } from "@sinclair/typebox";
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
import {isUnpunctuatedDialogue} from '../utils/prose-lint.js';
import { longformPromptContract } from './longform-prompt-contract.js';

export const PROCEDURE_DISPLACES_SCENE = "procedure-displaces-scene";
export const PROSE_READABILITY = "prose-readability";
export const CHARACTER_REACTION = `${PROSE_READABILITY}-character-reaction`;
export const DIALOGUE_REPLY = `${PROSE_READABILITY}-dialogue-reply`;
export const DIALOGUE_ENDING = `${PROSE_READABILITY}-dialogue-ending`;
export const CHAPTER_PLAN_DEVIATION = "chapter-plan-deviation";
export const CHAPTER_STRUCTURE_ISSUE = "chapter-structure-issue";
export const SCENE_STRUCTURE_ISSUE = "scene-structure-issue";
export const OPENING_QUALITY = "opening-quality";
export const STORY_STRUCTURE = "story-structure";
export const CHAPTER_OUTCOME = "chapter-outcome";
export const CHAPTER_MOMENTUM = "chapter-momentum";
export const CHAPTER_CANON = "chapter-canon";
export const CHAPTER_DECISION = "chapter-decision";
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
  readonly baseline?: { readonly content: string; readonly passed: readonly Pick<Observation, "code" | "summary">[] };
  readonly polishFollowUp?: boolean;
  readonly previousChapter?: string;
  readonly excess?: { readonly actual: number; readonly maximum: number };
  /** Original prose supplied only to compare editorial polish; never current-chapter evidence. */
  readonly polishComparison?: string;
}

// Match whole lines in order. Inserting a paragraph must not reopen every
// later line, and a repeated sentence can only consume one prior occurrence.
export function changedChapterLines(before: string, after: string): number[] {
  const positions = new Map<string, number[]>();
  sourceLineBodies(before).forEach((line, index) => {
    if (!line.trim()) return;
    const matches = positions.get(line) ?? [];
    matches.push(index);
    positions.set(line, matches);
  });
  let previous = -1;
  return sourceLineBodies(after).flatMap((line, index) => {
    if (!line.trim()) return [];
    const match = positions.get(line)?.find(position => position > previous);
    if (match === undefined) return [index + 1];
    previous = match;
    return [];
  });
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
    const reviewProtocol = longformPromptContract("reviewer", isEnglish ? "en" : "zh") + "\n\n" + (isEnglish
      ? "Audit the chapter as a reader against the activated review Skill and supplied governed context. Keep story appeal, natural language, believable characterization and proportionate emotion, payoff, and desire to continue as separate dimensions; they can disagree. Report concrete reading friction or a specific strength with exact numbered source lines. Do not let one dimension compensate for another or combine them into an overall score. Leave numerical word-position deadlines to the writing stage; the host computes length. An empty observations array is valid when no independent review questions are required; submit an observation for every required question."
      : "结合已激活的审稿 Skill 和权威上下文，以读者身份审查全章。把故事吸引力、语言自然度、人物可信度与情绪合宜度、兑现效果、读者是否想继续看分开判断；这些维度可以各有强弱。只报有原文依据的实际阅读阻力或具体长处，引用确切行。不要让一个维度抵消另一个，也不要合成总分。事件须在第几字前发生，留给写作环节处理；字数由宿主计算。没有必答核对项时 observations 可以为空，每项必答核对都要记录观察。");
    const sceneReview = isEnglish
      ? `Read the exchange or aftermath as a whole. Use the local code only if the existing scene order can stay. When consecutive passages turn into a record of routine tasks or accounts, empty gestures between replies, or question-and-answer exposition without changing a choice, risk, feeling or relationship, report it as ${PROCEDURE_DISPLACES_SCENE} and cite the continuous span in the current chapter, limited to the passages that need the repair. Identify the consequential fact or action to keep and which routine steps can be passed over. Leave genuine character beats and details that drive a decision alone.`
      : `把一场交涉或事后的收尾连起来读。能保留场次组织、只需删减局部时，找出连续几段只在逐项记杂务、账目或设定的地方，也留意对白间反复出现的无用动作、只为交接设定的问答和重复说明的心声。这些内容如果没有影响人物的选择、风险、情绪或关系，又拖住了这场戏，用 ${PROCEDURE_DISPLACES_SCENE} 报一条正文质量问题。引用本章发生问题的最短连续范围。指出哪个事实、决定或人物反应要留下，哪几步可以带过。能显出人物、影响决定或留下有效线索的细节照留。`;
    const readabilityReview = isEnglish
      ? `Read whole scenes in the intended voice: the author’s current direction, the Work’s stated intent and style guide, then the active Skill. Follow what the person can know and attend to, what the reader already understands, and what makes the result matter. Use ${PROSE_READABILITY}-<distinct label> for material friction that can be repaired without changing story facts or events. Explain where the reader lost the thread, where a reaction or line of dialogue stopped sounding like this person, or what the scene had already shown before the narration repeated or defended it. A line that hands over several separate items in one breath reads as a notice rather than a person talking. Only report it as an issue when a single speech dumps several unrelated rules, errands or plot items in one breath like a posted notice; concisely stating the routine terms of one transaction in a sentence or two is natural, and minor phrasing stiffness is an observation. A thought that reacts to something the chapter never established as mattering to this person is ungrounded; report it and name the missing basis rather than asking for the thought to be cut. Direct exposition, reflection, description and a quiet reaction can earn their place. Assess their effect in context. Group repetitions of one problem within a scene into one finding. Quote only the current lines to edit; name the earlier cue, necessary information or useful character beat to keep in the summary. Stylistic alternatives without a material reading cost are observations.`
      : `先按作者当次要求、作品意图和文风指南读完整场，再用已激活的 Skill 补足未约定的地方。顺着视角人物当下所知、所想和彼此的关系，判断读者在哪里看懂了变化、为什么在意它。用 ${PROSE_READABILITY}-具体短标签 报影响阅读且能在保留事实和事件的前提下修顺的问题。说清读者在哪里跟丢了、哪句反应或对白不像眼前这个人，或在旁白重复总结、说明限制之前，读者已经从哪里看明白。一句话里把好几件事一口气交代完，读起来是通知而不是人在说话。只有同一句里硬塞进多项互不相干的规则、任务和行程、读起来像宣读通知时，才按问题报；同一笔买卖或一件事的几项简要条件一两句带过不算问题，轻微口气生硬记作 observation。人物为一个前面从没交代过分量的东西突然心疼、算计或高兴，是没有依据的念头，按问题报并指出缺的是什么依据，而不是要求把这句念头删掉。写景、感慨、直接交代和安静的反应都按当场的作用判断。场内同一原因合成一条，只引用需要编辑的当前正文行，在说明里写清前面已有的铺垫和这处要保留的有效信息或人物反应。违背作者或本书已经明确的文风时，按最小具体原文报局部问题，包括用修辞替代直接叙述、替人物加工心理，或在段尾、章尾再盘点一遍；一般措辞取舍仍可记作 observation。`;
    const structuralReview = isEnglish
      ? `Classify structural issues before minor prose edits. Use ${CHAPTER_STRUCTURE_ISSUE} with assessment issue when the chapter lacks a consequential attempt or outcome, the ending breaks its causal progression, or multiple routine sequences displace the story's meaningful choices or consequences even though the required outcomes are present. A brief payoff followed by an extended chain of errands or confirmations can be structural without violating the plan. Use ${SCENE_STRUCTURE_ISSUE} with assessment issue if the solution is restructuring one exchange or scene, such as merging separate trips for the same result, restoring a missing causal turn, or reordering what the character learns, reacts to, or does within that scene so their response makes sense. If cutting a few redundant lines can repair the problem without reorganizing the scene, use the local prose code instead. For a scene-level repair, cite the shortest complete scene or exchange that has to be reorganized. For a chapter-level issue, cite the draft lines that demonstrate it. Identify the choices, changes, useful emotion or atmosphere to preserve. Quiet scenes, stylistic preferences and deliberate open questions alone do not qualify. Missing or forbidden plan events use ${CHAPTER_PLAN_DEVIATION}.`
      : `先判断结构，再挑局部表达。用 ${CHAPTER_STRUCTURE_ISSUE} 报 issue 的情形：全章缺少会改变局面的尝试或结果，章末因果脱节，或多个例行场面占据主要篇幅，让有分量的选择、反应和后果没有得到展开。即便章纲该写的结果都出现了，核心结果刚兑现、大段篇幅只剩奔走交接或重复确认，仍可构成此问题。一个场景内须重排或合并场面才能解决的，用 ${SCENE_STRUCTURE_ISSUE} 报 issue，例如为同一结果来回见人、两段对话重复同一个转折、缺失决定结果的行动，或必须调整人物知情、反应与行动的顺序，才能让这一场成立。删掉少量冗句即可解决的才报局部问题。场景问题引用需要重排的最小完整场面或交涉，整章结构问题引用能说明问题的当前正文。指出须保留的选择、后果、情绪或氛围。有意留白、安静场景和文风偏好本身不算问题。章纲事件漏写或越界用 ${CHAPTER_PLAN_DEVIATION}。`;
    const planSourceId = `chapter-${chapterNumber}-plan`;
    const planReview = isEnglish
      ? `Use ${planSourceId} as the approved scope of this chapter. Compare the draft against the memo's opening, required scenes, outcome and limits. Report ${CHAPTER_PLAN_DEVIATION} with assessment "issue" if it skips or replaces a required event or outcome, treats an unwritten prerequisite as already established, or adds a consequential plot event outside the assigned chapter scope. A required event changes power, resources, knowledge, a relationship, risk or direction. Omitting travel, tidying, courtesy, repeated confirmation or how-to is not a deviation. Foreshadowing, minor connective details and phrasing are allowed. Cite the applicable plan lines and the conflicting draft passage. When an event is missing, cite the nearest draft lines showing where it was skipped or replaced.`
      : `以 ${planSourceId} 为本章已确定的范围，核对开场、必写场景、章末结果和限制。漏写或替换必写事件或结果、把未写前置情节当作已经发生、增加超出本章范围并改变剧情状态的重要事件时，用 ${CHAPTER_PLAN_DEVIATION} 报 issue。必写的是改变实力、资源、认知、关系、风险或下一步的事。漏掉赶路、整理、客套、重复确认或手法演示不算偏离。合理伏笔、衔接细节和措辞差异可以保留。引用对应章纲行和冲突正文；若是漏写，引用可见跳过或替代发生的相邻正文行。`;
    const primarySourceId = "chapter-" + chapterNumber;
    const precedingSourceId = "chapter-" + (chapterNumber - 1);
    const chapterRepairRefs = !!options.autonomous && !options.planOnly;
    const baseline = chapterRepairRefs ? options.publication?.baseline : undefined;
    const recheck = baseline && { passed: baseline.passed, changedLines: changedChapterLines(baseline.content, chapterContent) };
    const autonomousChecks = new Map<string, string>();
    const reactionReview = isEnglish
      ? "Read the pivotal reaction in context, including narration and inner speech. Identify what the character already knows from experience, what changed and what they actually doubt or welcome. A sound decision or an outline label alone cannot establish this. Report issue only when the text makes them rediscover familiar facts for exposition or a biographical aside and emotion label obscure what actually surprised them even after reading the full scene. Explain the mismatch with evidence. Cite only the reaction for repair, keeping the setup as context. Recognizing something while doubting its effect, rhetorical questions, deliberate pretense, real uncertainty and understated reactions can all fit. Resolve plausible readings, mere preferences and chapters without such a beat. Never infer ignorance from punctuation or the reader's first encounter."
      : "单看关键反应，连着前后文读叙述、心声和对白。用正文指出按他的经历本来就懂什么、此刻新在哪里、到底在惊喜或怀疑什么。决定合理、章纲有情绪标签都不能代替判断。为交代背景让人物重新学常识，或把身世和情绪标签塞进关键一刻，读完整场仍分不清他在质疑常识还是新变化，确实妨碍代入才报 issue。说明原文哪两点接不上，只改反应，已知依据留作上下文。认得事物却怀疑效果、熟悉行价却惊讶于得来容易、反问、装傻、真有信息差、反应克制都可能合理。读者初见或一个问号不能证明人物无知。语境已能看懂、仅口味偏好或没有关键反应，报 resolved，不要求补心理戏。";
    const decisionReview = isEnglish
      ? "For each pivotal choice by the protagonist or another participant, check whether the chapter establishes what they know, the motive that makes this choice theirs, and whether they use or deliberately refrain from using a core ability in a way consistent with its limits and their aims. Do not require the ability to be used when a credible reason supports restraint, and do not let a side character's reasonable choice or explanation conceal a missing protagonist decision. If a consequential choice reads like a checklist, unexplained jump or generic procedure, report issue under this code and identify the missing basis. Cite the exact current lines showing the choice and the nearest lines establishing or omitting its basis. For a preference alone or no pivotal choice, mark this check resolved and briefly explain. Use a separate observation for optional suggestions."
      : "核对主角的关键选择，也查左右成败的配角和对手。按各自当时所知、职业常识、实力和真实利害判断。交易看双方为何愿意，取胜看优势从何而来，弃用现成能力看有何顾虑或别的收益。即使章纲这样安排，若关键转折全靠人物忘掉常识、无故舍近求远或接连巧合代劳，用本项报 issue，引用选择及其前提的确切正文行，点明因果断在哪里。不要拿事后最优解要求人物，情报不足、感情、风险偏好都能使人犯错。能从处境看懂就不要求自述。仅有偏好或没有关键决策时标 resolved，建议另记 observation。";
    if (options.autonomous) {
      autonomousChecks.set(CHAPTER_CANON, "Check locked rules, anchors, chronology, prerequisites, prior events, character knowledge and the long arc. A chapter number in a planning document alone does not lock an event. Valid new events and earlier payoffs are allowed. Cite the current prose and, for contradictions, the controlling reference. Also check that a stated total is reachable from the stated parts, that a time or speed comparison names a comparable basis, that a capability claim does not exceed what this chapter actually tested, that the character only knows what they could have learned, and that the narration stays inside the established viewpoint. If established facts agree and only the wording, a hypothetical or dialogue is ambiguous, resolve chapter-canon and report the local ambiguity separately as prose-readability-clarity. Keep actual contradictions as chapter-canon issues. Before calling a figure inconsistent with a ledger, recompute each ledger row from the items that row lists: its net change is the sum of its own income and spending, and the running balance follows from the row above. If the ledger's ending balance and the total stated in the prose agree, the figures are consistent, even when the prose names an intermediate total the ledger does not. Report a contradiction only after that recomputation still disagrees, and quote the row and the arithmetic that disagree.");
      autonomousChecks.set(CHAPTER_DECISION, decisionReview);
      if (!options.planOnly) {
        autonomousChecks.set(CHARACTER_REACTION, reactionReview);
        autonomousChecks.set(STORY_STRUCTURE, focusReview(isEnglish));
      }
      autonomousChecks.set(CHAPTER_OUTCOME, isEnglish
        ? "Identify an actual, perceptible gain or useful change for the protagonist, with exact prose evidence. A mere plan, promised reward or completed routine does not count. The gain has to reach the character: they notice it themselves, or it changes something concrete in their life. If only the narration sums up its meaning or hands the reader an abstract appraisal, report issue and cite those lines. An abstract statement that the character feels settled, relieved or hopeful is the narration appraising them, not their own reaction; it does not settle this check. Also ask whether the reader can feel what the result means to this person. If only a figure, a count or a balance changes and the character has no reaction of their own, report issue. A reaction also needs a basis: if what they react to was never shown to matter to them, say what is missing. Once the chapter's main gain clearly lands in the protagonist's concrete situation and own reaction, mark resolved; a secondary beat or bonus milestone not separately demonstrated is at most an observation, not an issue blocking the chapter."
        : "用正文证据核对本章最重要的结果有没有发生，主角的处境、力量或能做的事有了什么实质变化。缺少关键结果，或只有数字改变、看不出实际所得，报 issue。主结果已经发生且实际所得明确，本项用 resolved。读者能否感到它的分量另按下文审读。次要收益未单独展开，至多记 observation。");
      autonomousChecks.set(CHAPTER_MOMENTUM, isEnglish
        ? "Read only the last three paragraphs. Judge whether the chapter reaches a natural endpoint: a concrete open question, an intention or live danger, a landed result, or a reflection that genuinely belongs to the character and adds something. Report issue only for an empty formulaic summary, forced outlook, or repetition that merely ties up what the reader already knows; cite the closing passage. A quiet ending or a meaningful reflection can pass without a new cliffhanger."
        : "只读最后三段。判断全章是否自然收住：可以留下具体的未决问题、人物将要做的事或危险，也可以落在已经兑现的结果或真正属于人物、另有内容的感受上。只有空泛套话式总结、强行展望，或把读者已知内容再收拢复述一遍时才按 issue 报，并引用收尾那几句。安静收尾和有分量的感慨不必另造悬念，可以通过。");
      if (options.publication?.excess) {
        const { actual, maximum } = options.publication.excess;
        autonomousChecks.set(CHAPTER_LENGTH_FIT, "Measured prose length: " + actual + "; normal upper limit: " + maximum + ". Independently test the case for a natural long chapter. If any passage can be materially condensed without losing an earned consequence, decision, evidence or necessary reaction, mark issue, cite the smallest compressible passage(s) and say what must stay. Mark resolved only if reasonable compression or an earlier boundary would sacrifice a necessary story beat; cite the passage that makes the extra space necessary. Canon, payoff and faithful planning by themselves do not justify extra length.");
      }
      if (chapterNumber === 1) autonomousChecks.set(OPENING_QUALITY, "Judge the complete first chapter on whether a first-time reader would read the next one. Evaluate how it opens, how naturally it moves, whether the central premise appears in action, how the characters behave, whether the events hold together, and whether the chapter leaves a reason to continue. Check that people talk like people: an exchange that delivers several separate items in one breath reads as a notice. Check that what a character thinks or feels has a basis the chapter itself established. Use the chapter's own evidence. Do not reward or punish it for how much happens in its first paragraphs; a slow build that earns its turn is as valid as an immediate hook, and a forced hook that crowds the opening is a defect.");
    }
    const reviewChineseProse = !isEnglish && !options.planOnly;
    const dialogueLines = reviewChineseProse ? sourceLineBodies(chapterContent).flatMap((text, index) =>
      isUnpunctuatedDialogue(text) ? [index + 1] : []) : [];
    const systemPrompt = [
      reviewProtocol,
      chapterRepairRefs && (isEnglish
        ? `For each issue mark the smallest current ${primarySourceId} passages to change with purpose=repair. Mark supporting excerpts, successful passages and surrounding context as context. Cite the opposing fact of an explicit contradiction as conflict and explain both facts in the summary. Only repair lines may be edited.`
        : `每条 issue 的 sourceRefs 中，只给确需修改的最小正文行（${primarySourceId}）标 purpose=repair。铺垫、优点、前后文和其他佐证标 context。明确矛盾的另一方标 conflict，在说明里指出两处事实为何不能同时成立。只有 repair 行允许改动。`),
      recheck && (isEnglish
        ? "Review the entire current chapter. Recheck prior issues and the effects of changedLines. Keep passed checks resolved on unchanged text unless a newly identified contradiction is supported by a separate conflict citation. Do not reopen a check for a preference or a different interpretation of the same evidence."
        : "复核当前全文，重点看上轮问题、changedLines 及其影响。上轮 passed 中已通过且原文未改的部分保持 resolved，除非有新发现的明确矛盾并另引 conflict 证据。不能因为换个角度读或个人偏好推翻已通过的判断。"),
      options.publication?.polishFollowUp && (isEnglish
        ? "Focus on previousFindings and the surrounding edits. Complete all mandatory checks and flag new factual, plot or structural contradictions. Treat unrelated wording suggestions as observations only."
        : "本轮只补修了上一轮的问题。重点复核 previousFindings 和改动前后文，完成全部必答核对，仍要报告新出现的事实、剧情或结构矛盾。不要另找润色点，其他措辞建议仅记 observation。"),
      !options.planOnly && !options.autonomous && structuralReview,
      !options.planOnly && !options.autonomous && !options.chapterMemo && !options.publication && `${CHARACTER_REACTION}: ${reactionReview}`,
      !options.planOnly && !options.publication?.polishFollowUp && sceneReview,
      !options.planOnly && !options.publication?.polishFollowUp && readabilityReview,
      !options.planOnly && !options.publication?.polishFollowUp && (isEnglish
        ? `Check pivotal replies separately from the plot outcome. What did the listener actually hear, already know and want from this person? When a reply needs an unstated premise or inaccessible knowledge and breaks the exchange, report ${DIALOGUE_REPLY} as a local issue if the facts can stay. Explain the preceding cue and missing link in the summary. Cite only the reply to change. Leave plausible evasions, misunderstandings, jokes, short answers and minor preferences alone.`
        : `剧情结果成立也要单看关键对白。站在听者这边读上一句，他听到了什么，本来知道什么，此刻想从对方那里得到什么？答话非得补一个没说过的条件、知道别人的私密念头，或只为交代设定而违背自己的处境，读者因此接不上且不改事实就能修时，用 ${DIALOGUE_REPLY} 报局部 issue。上句的意思、缺的前提和要保留的用意写在说明里，只引用需要改的答话。有意回避、听岔、打趣能从语境看懂就保留。普通短答、口气稍平、仅仅有别的说法都不报。`),
      reviewChineseProse && `只凭正文读一遍，不拿章纲替读者补空。说话人、动作对象、位置或关键因果不清时，必须用 ${PROSE_READABILITY}-clarity，不要另起标签。指出哪一步接不上、读者可能误解成什么。叙述突然换成操作说明、逐日结算或旁观者汇报时，必须用 ${PROSE_READABILITY}-voice，不要另起标签。指出从哪句开始变调、丢了人物眼下的什么打算。这两项按实际阅读影响报 issue，保存前必须修好。保留关键事实和必要数字。人物各有声口、紧张时节奏变化、独立面板和简明过渡本身都不算变调。`,
      reviewChineseProse && `逐处核对日常用词和回忆。时间要读者自己换算才知道还剩多久、物件和动作被硬缩成生造简称、动词和物件搭不上时，用 ${PROSE_READABILITY}-wording 报局部 issue。回忆只为渲染苦处，堆完身世又替人物总结，冲淡了他眼下的顾虑时，用 ${PROSE_READABILITY}-backstory 报局部 issue。引用具体原文，说清哪里费解或多余、哪些事实要留。尊重作品特意保留的时代口吻、专名和逐字引文，能解释人物选择的生活细节照留。`,
      dialogueLines.length > 0 && `当前正文疑似漏标点的行有 ${dialogueLines.join("、")}。按上下文逐行核对。`,
      // The plan is already a source in every mode, so the reviewer can always
      // check the draft against it. Autonomous production skipped the instruction
      // and had no channel for a plan deviation: a draft that contradicts a locked
      // chapter card passed unchallenged.
      options.chapterMemo && planReview,
      options.autonomous && !options.publication?.polishFollowUp && (isEnglish
        ? "This is a publication gate. Report issue for material reading friction, padding, broken character logic, weak outcome, or a hard contradiction. Also report when the ending breaks the chapter's causal progression, or when routine sequences displace the meaningful choices and consequences even though the planned outcomes are present. Report issue when the protagonist only analyses, decides, executes and balances accounts through the whole chapter, so the reader watches a task get finished instead of a person living through it; cite where a real reaction is most missing. Short sentences, direct narration, complete events and a consistent voice are not by themselves evidence of good prose. Do not judge by emotion-word counts, emotion density, interior-monologue share or exclamation marks, and do not ask for more of them. A previously flagged sentence being gone is not evidence that the problem was repaired: if the reader still lacks the person, the feeling or the basis, report issue again and say what the passage needs. When the reader is missing a person, compression is not the fix; say so instead of prescribing a shorter line. Use story-structure for an incoherent premise, sequence or chapter boundary that needs scene replanning. Cite the smallest complete passage a revision should address. A stylistic preference with no material impact is an observation. Use resolved for each required check that passes, unavailable when evidence cannot settle it. Let the story determine a natural endpoint. A length exception alone is never a quality issue."
        : "这是一道发布关口。先当追更读者通读，想想最期待哪一刻、最想跳过哪里、读完还惦记什么。出现注水、人物逻辑断裂、章末因果脱节或硬性矛盾时，报 issue。例行过程挤掉重要选择或后果时，指出哪段可以让出篇幅。\n\n对照前面铺垫的难处和事后真正改变的事。若最值得等的结果只报了一声就转场，读者看不出它对这个人的分量，用 prose-readability-payoff 报局部 issue，引用转场前后需要修的最小段落，说明能接住哪处已有铺垫。急事未了要读到脱险后再判。人物的选择、用法、一句实在话或旁人的反应已让人感到差别，就不要求补心理戏。若一段对白换谁说都一样，人物只顾替读者介绍信息，指出哪句违背了双方的交情或目的。正常问价、作者惯用的梗和明确约定的标点照留。没有实际问题不必找补。\n\n句子短、交代直接、事件齐全、人物声口统一，本身不构成质量良好的证据。不要按情绪词数量、情绪密度、心理描写比例或感叹号数量判断，也不要要求增加这些。上一次被指出的句子消失了，不等于问题修好了：复核时再读修改处前后，原来的阅读障碍还在就照样报 issue，说明哪里仍然脱节。前提、顺序或章界本身不成立、需要重排场次的，用 story-structure。引用修订需要处理的最小完整段落。违背作者或本书已经明确的文风时，按最小具体原文报 issue；一般措辞取舍、没有实际阅读影响的，记 observation。必答核对通过用 resolved，证据不足以判断用 unavailable。让故事自己决定自然收尾。单纯篇幅超限不算质量问题。"),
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
    const isCausalityCode = (code: string) => code === "chapter-causality" || code.startsWith("chapter-causality-");
    const prior = (options.priorFindings ?? []).filter(finding => finding.code !== CHAPTER_TIMELINE && !isCausalityCode(finding.code));
    const requiredChecks = new Map([
      ...prior.map(finding => [finding.code, finding.reviewQuestion ?? finding.summary] as const),
      ...autonomousChecks,
    ]);
    if (!options.planOnly && !options.autonomous && (options.chapterMemo || options.publication)) {
      requiredChecks.set(CHAPTER_DECISION, decisionReview);
      requiredChecks.set(CHARACTER_REACTION, reactionReview);
    }
    if (dialogueLines.length) {
      requiredChecks.set(DIALOGUE_ENDING, "当前正文中独立成段的完整对白是否在引号内按语气收句？缺句末标点报 issue，逐处只引用确实漏标点的当前行，修订只补标点。排除引用的词条、面板、话被打断和作者或作品明确约定的特殊写法。旧稿曾漏标点不算约定。已修好或无误报 resolved，无法判断报 unavailable。");
    }
    if (!options.publication?.excess && prior.some(finding => finding.code === CHAPTER_LENGTH_FIT)) {
      requiredChecks.set(CHAPTER_LENGTH_FIT, "Recheck the specific passages previously found compressible. Use this chapter as evidence for whether the compression preserved the necessary story and removed the cited repetition.");
    }
    const userPrompt = JSON.stringify({ chapterNumber,comparison,recheck,
      ...(options.publication?.polishComparison ? { polishComparison: options.publication.polishComparison } : {}),
      ...(!options.planOnly ? { dialoguePassages: dialoguePassages(chapterContent) } : {}),
      ...(prior.length ? {previousFindings:prior.map(({code,summary,sourceRefs})=>({code,summary,sourceRefs}))} : {}), sources: [...sources].map(([sourceId, content]) => ({ sourceId, numberedLines: numberReviewSource(content) })) });

    const { result, usage } = await this.submitSourcedReview(
      [
        { role: "system", content: systemPrompt },
        ...(options.publication?.polishComparison ? [{ role: "system" as const, content: isEnglish
          ? "The separate polishComparison field is the original prose, supplied only to compare editorial changes. It is not current-chapter evidence and must never be cited as proof of a current issue or pass. Check whether a meaningful character reaction or the basis for a pivotal choice was lost in the polished current chapter. Equivalent expression is acceptable. For material loss, report prose-readability-voice or chapter-decision, cite only the current lines that show the loss, and identify the original beat to preserve in the summary. Minor stylistic differences are observations."
          : "单独提供的 polishComparison 是精修前原文，只用于比较精修改动，绝不是当前正文证据，不得引用它证明当前问题或通过。核对精修后的当前正文是否丢掉了有价值的人物反应或关键选择依据；等效表达可以保留。确有重大损失时，用 prose-readability-voice 或 chapter-decision 报 issue，只引用当前正文中体现损失的位置，并在说明中指出原文哪处人物反应或选择依据应保留。轻微文风差异只记 observation。" }] : []),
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
      { temperature: options.temperature, maxTokens: Math.min(16_384, this.ctx.client.defaults.maxTokens),categoryRequired:!!comparison,requiredChecks,chapterRepairRefs,authorVoice:!options.planOnly,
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
            if (chapterRepairRefs && finding.assessment === "issue") {
              const targets = finding.sourceRefs.filter(ref => ref.purpose === "repair");
              if (!targets.length || targets.some(ref => ref.sourceId !== primarySourceId)) {
                throw new Error(`CHAPTER_REPAIR_TARGET_REQUIRED: mark only the current ${primarySourceId} lines needing an edit with purpose=repair. Mark background as context.`);
              }
              if (recheck?.passed.some(item => item.code === finding.code)) {
                const changed = targets.every(ref => recheck.changedLines.some(line => line >= ref.startLine! && line <= ref.endLine!));
                const conflict = finding.sourceRefs.some(ref => ref.purpose === "conflict" && targets.every(target =>
                  target.quote !== ref.quote && (ref.sourceId !== primarySourceId || ref.endLine! < target.startLine! || ref.startLine! > target.endLine!)));
                if (!changed && !conflict) {
                  throw new Error(`CHAPTER_RECHECK_CONFLICT_REQUIRED: ${finding.code} already passed. Keep it resolved or cite the separate conflicting fact with purpose=conflict and explain the contradiction.`);
                }
              }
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
    const readTimeline = (finding: Parameters<typeof resolveObservationSources>[0][number]) =>
      resolveObservationSources([finding], new Map([[precedingSourceId, previousChapter ?? ""], [primarySourceId, chapterContent]]))[0]!;
    const retrospectiveLines = previousChapter ? sourceLineBodies(chapterContent).flatMap((text, index) =>
      retrospectiveTime.test(text) ? [{ line: index + 1, text }] : []) : [];
    const recent = retrospectiveLines.filter(({ text }) => previousDay.test(text) && !severalDaysBack.test(text));
    const earlier = retrospectiveLines.filter(({ text }) => severalDaysBack.test(text) && !previousDay.test(text));
    // A pair can only be formed from the two supplied groups. Constraining the
    // line numbers to the real groups stops a hallucinated pair from failing
    // validation forever and pausing production over a schema slip.
    const hasComparablePairs = recent.length > 0 && earlier.length > 0;
    const timelineParameters = hasComparablePairs
      ? Type.Object({
        ...TimelineReview.properties,
        sameSceneEventPairs: Type.Array(Type.Object({
          previousDayLine: Type.Union(recent.map(item => Type.Literal(item.line))),
          severalDaysBackLine: Type.Union(earlier.map(item => Type.Literal(item.line))),
        }, { additionalProperties: false }), { description: TimelineReview.properties.sameSceneEventPairs.description }),
      }, { additionalProperties: false })
      : Type.Object({
        ...TimelineReview.properties,
        sameSceneEventPairs: Type.Array(Type.Object({
          previousDayLine: Type.Integer({ minimum: 1 }),
          severalDaysBackLine: Type.Integer({ minimum: 1 }),
        }, { additionalProperties: false }), { maxItems: 0,
          description: "Must be an empty array [] because at least one of previousDay or severalDaysBack is empty." }),
      }, { additionalProperties: false });
    const timeline = previousChapter ? await this.submitStructured(
      [
        { role: "system", content: isEnglish
          ? "Audit prose chronology only. Judge elapsed time in the scene where a claim is made, and allow intelligible flashbacks and subjective character impressions. " + (hasComparablePairs
            ? "Pair only lines from the two supplied time reference groups."
            : "At least one timeReferenceGroup is empty, so return sameSceneEventPairs: [].")
          : "只审正文日序，使用中文给出判断。以时间说法出现的当下场景为基准，允许能对上的回叙和人物主观感受。账目、写法与章纲属于其他审核。" + (hasComparablePairs
            ? "只允许在给出的两组时间参考行之间配对。"
            : "timeReferenceGroups 中至少一组为空，请将 sameSceneEventPairs 设为 []。") },
        { role: "user", content: JSON.stringify({ question: TIMELINE_QUESTION, currentChapter: primarySourceId, precedingChapter: precedingSourceId,
          retrospectiveLines, timeReferenceGroups: { previousDay: recent, severalDaysBack: earlier },
          sources: [{ sourceId: precedingSourceId, numberedLines: numberReviewSource(previousChapter) },
            { sourceId: primarySourceId, numberedLines: numberReviewSource(chapterContent) }] }) },
      ],
      { name: "submit_chapter_timeline", label: isEnglish ? "Submit chronology review" : "提交章节日序核对",
        description: "Submit the chronology judgment and inclusive source line ranges in this call.",
        parameters: timelineParameters,
        maxTurns: 5,
        normalize: raw => {
          if (hasComparablePairs || !raw || typeof raw !== "object") return raw;
          return { ...(raw as Record<string, unknown>), sameSceneEventPairs: [] };
        },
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
            throw new Error(`Use only lines from the two supplied time reference groups for same-scene event pairs. `
              + `previousDay=[${recent.map(line => line.line).join(",")}], severalDaysBack=[${earlier.map(line => line.line).join(",")}]`);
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
      ...(chronology ? [chronology] : []),
    ];
    const timelineUsage = timeline?.usage;
    return {
      observations: observations.map(observation => ({
        ...observation,
        ...(!observation.category && (observation.code === CHAPTER_STRUCTURE_ISSUE || observation.code === SCENE_STRUCTURE_ISSUE)
          ? { category: "quality" as const } : {}),
        targetHash: reviewedContentHash,
        ...(options.autonomous ? { origin: "automatic-review" as const } : {}),
      })),
      summary: result.summary,
      tokenUsage: {
        promptTokens: usage.promptTokens + (timelineUsage?.promptTokens ?? 0),
        completionTokens: usage.completionTokens + (timelineUsage?.completionTokens ?? 0),
        totalTokens: usage.totalTokens + (timelineUsage?.totalTokens ?? 0),
      },
      reviewedContentHash,
      ...(reviewedArtifact?{reviewedArtifact}:{}),
    };
  }
}
