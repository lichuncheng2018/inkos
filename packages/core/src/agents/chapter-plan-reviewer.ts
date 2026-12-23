import { Type, type Static } from "@sinclair/typebox";
import { BaseAgent } from "./base.js";
import { SourcedReviewIndexToolSchema } from "./review-tool.js";
import { recordExecutionEvidence } from "../harness/execution-evidence.js";
import type { BookConfig } from "../models/book.js";
import type { ChapterMemo } from "../models/input-governance.js";
import type { LengthSpec } from "../models/length-governance.js";
import { numberReviewSource, resolveObservationSources } from "../models/observation.js";
import { splitChapterMemoBody } from "../utils/narrative-control.js";
import { sourceLineBodies } from "../utils/source-text.js";
import { previousChapterTail } from "../utils/writer-context.js";
import { longformPromptContract } from "./longform-prompt-contract.js";

const ChapterPlanReviewToolSchema = Type.Object({
  premiseOpeningLine: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
    description: "In chapter one, the later eligible event that shows the distinctive premise if the drafted opening is routine setup and the prerequisites can be briefly backfilled. Otherwise return null.",
  }),
  openingLine: Type.Integer({ minimum: 1, description: "The numbered event from eligibleOpeningLines that should be the first beat on the page." }),
  capacity: Type.Optional(Type.Object({
    status: Type.Union([Type.Literal("enough"), Type.Literal("revise"), Type.Literal("conflict")]),
    reason: Type.String({ minLength: 1 }),
    suggestedTarget: Type.Optional(Type.Integer({ minimum: 1 })),
  })),
  ...SourcedReviewIndexToolSchema.properties,
});

export interface ChapterPlanCapacityGuidance {
  readonly status: "enough" | "revise" | "conflict";
  readonly reason: string;
  /** In the counting mode supplied with the plan; only use for a soft target. */
  readonly suggestedTarget?: number;
}

export interface ChapterPlanReviewResult {
  readonly feedback: string;
  readonly capacity?: ChapterPlanCapacityGuidance;
}

export class ChapterPlanReviewerAgent extends BaseAgent {
  get name(): string {
    return "chapter-plan-reviewer";
  }

  async reviewPlan(input: {
    readonly book: Pick<BookConfig, "title" | "genre" | "platform" | "language">;
    readonly memo: ChapterMemo;
    readonly previousEnding?: string;
    readonly lengthSpec?: LengthSpec;
    readonly protectedBoundaries?: string;
  }): Promise<ChapterPlanReviewResult> {
    const { book, memo } = input;
    const isEnglish = book.language === "en";
    const { scenes, notes } = splitChapterMemoBody(memo.body);
    const sourceId = `chapter-${memo.chapter}-plan`;
    const lines = sourceLineBodies(scenes)
      .map((text, index) => ({ number: index + 1, text: text.trim() }))
      .filter(({ text }) => text && !text.startsWith("#"));
    const beats = lines.filter(({ text }) => /^(?:[-*+]|\d+[.)])\s+/u.test(text));
    const openingBeats = new Map((beats.length ? beats : lines).map(({ number, text }) => [number, text]));
    const firstBeat = openingBeats.keys().next().value;
    if (firstBeat === undefined) return { feedback: "" };

    const system = longformPromptContract("plan-reviewer", isEnglish ? "en" : "zh") + "\n\n" + (isEnglish
      ? `Read this chapter plan as a prospective reader using only the book information, preceding chapter's ending, and visible scene beats. With a length budget, decide story capacity before choosing the opening. An outcome can be important and still need only a short exchange. If an expanded aftermath consists of delivering, granting or confirming outcomes already provided by the plan, mentally combine them into that exchange before judging capacity. A few outcomes in a single exchange do not supply separate scene material. Favor a shorter soft target if that leaves mostly setup or routine; never invent suspicion, resistance, or delays to justify a longer one. Then compare the drafted opening against the strongest later entry moment. Choose the exact first beat from eligibleOpeningLines and return its number in openingLine, even if there are no other issues. In chapter one, first identify an event that brings the book's distinctive premise onto the page. Ask whether the drafted opening would still happen the same way if that premise were removed. If it would, and a later event brings the premise into play with prerequisites that can be briefly backfilled, choose that later event over the routine setup. The earliest event in time need not be the first on the page. If the book is building a deliberate mystery, choose the action that puts the central question in play.
For chapter one, if the current opening is routine setup independent of the book's premise and a later premise event can be shown up front, return that event in premiseOpeningLine. This specific finding takes precedence over openingLine. First contact, a sudden discovery, or the appearance of what makes the book distinctive already puts the premise in play. In that case keep that entry moment and let its consequence pay off later in the chapter. Use null when the opening already puts the premise in play, no eligible premise event is available, or this is a later chapter.
Then check what meaningful result the chapter delivers and what question the ending leaves. Distinguish the must-have result (the change the author assigned or promised) from how much page space its depiction needs. Give consequential changes enough room to be understood; summarize routine steps briefly. Judge whether the story material can naturally sustain the proposed length after routine, repeated or connective steps are collapsed. For enough, identify what sustains the chapter on both sides of any early payoff: a distinct choice, resistance, meaningful character reaction, discovery, or consequence already permitted by the material. Merely listing several outcomes from one brief exchange does not demonstrate capacity. Use revise if a smaller soft target or a consequential beat within the authorized scope would fit. Use conflict if the hard range cannot be met without padding or changing protected events, canon or dates and there is no permitted material to develop. A latest-by deadline is not a quota or a reason to shift a result later. Do not invent fixed beat counts or ratios. The stated target is soft; hard minimum and maximum, if supplied, are boundaries. If a different target within those boundaries would help, include suggestedTarget. If the plan needs a change within the author's authority, explain it in reason. If it would require changing protected material, surface the conflict plainly. Report up to two material scene issues, citing exact numbered lines. Quiet outcomes can work without a cliffhanger. Use existing events and prerequisites.`
      : `按目标读者的视角读章策，只依据作品资料、上章结尾和本章可见节拍。有篇幅要求时先判剧情容量，再选开场。结果重要也可能一句就够。若标「展开」的收尾只是在交付、核验、发放或确认已经安排好的结果，判断容量前先把它们合成一次简短交接；同一次交接给出几项所得，不会变成几场戏。剩下主要是过渡和例行事务时，优先下调软目标，不能假设原文没有给出的疑心、刁难、阻力或拖延。再比较当前开场和后面最值得直接切入的事件，再从 eligibleOpeningLines 指定一个真正的首拍，在 openingLine 返回准确行号。即便没有其他问题，也必须选首拍。第1章先找出独特卖点真正出现在纸面上的动作，再问：去掉这本书的独特设定，原开场是否还会照样发生？若会，而后面有卖点实际出场的动作，且前提可以简短补叙，就选后者作首拍。普通故障或测试的流程顺畅，也照此判断。作品有意留谜时，选能把核心疑问摆到读者眼前的动作。
首章如果开场只是普通铺垫，后面已有可直接切入的卖点事件，在 premiseOpeningLine 单独填那个事件的准确行号。这一项优先于 openingLine。主角首次遭遇、发现或启动作品独有的事物，已经让卖点登场。这种开场保留首拍，效果随后在章内兑现。开场已体现卖点，或后面没有可直接切入的事件，或正在审查后续章节，则填 null。
再判断当章有什么可见的变化、章尾留下什么具体问题。区分必需结果（作者指派或承诺的局面变化）与呈现它需要的篇幅：关键变化给足读者理解的空间，例行步骤简要带过。先在心里合并例行、重复、衔接步骤，再判断留下的剧情能否自然支撑目标篇幅。填 enough 时，具体说明早早兑现核心结果之后，还有哪项有分量的选择、阻碍、人物反应、发现或后果能支撑其余篇幅。同一场简短交接里并列好几个结果，不能证明有足够剧情。能调低软目标或在授权范围内发展有效事件时填 revise。若硬性篇幅只能靠注水，且范围内无足够事件可发展，或者必须更动受保护的事件、设定或日期才能满足要求，填 conflict。最迟期限只是结果不得晚于的时间，不是配额，也不能据此把结果推迟。不要发明固定节拍数或比例。当前目标是软目标；若提供硬性上下限，它们是调整边界。目标在边界内调整会有帮助时，提供 suggestedTarget。需要在作者权限内调整时，在 reason 说明建议；会触碰受保护内容时明确指出冲突。最多报告两处场次问题，每条引用准确行号。安静结果也成立，不强加悬念。沿用已有事件及其因果前提，避免编造情节或挑正文措辞。其他场次顺畅时，observations 可以为空。`);
    const user = JSON.stringify({
      book: { title: book.title, genre: book.genre, platform: book.platform },
      chapterNumber: memo.chapter,
      goal: memo.goal,
      previousEnding: previousChapterTail(input.previousEnding),
      scopeNotes: notes,
      protectedBoundaries: input.protectedBoundaries?.trim() || undefined,
      eligibleOpeningLines: [...openingBeats.keys()],
      ...(input.lengthSpec ? { lengthBudget: {
        target: input.lengthSpec.target,
        unit: input.lengthSpec.countingMode === "en_words" ? "words" : "字",
        hardMinimum: input.lengthSpec.minChapterLength,
        hardMaximum: input.lengthSpec.maxChapterLength,
      } } : {}),
      plan: { sourceId, numberedLines: numberReviewSource(scenes) },
    });
    const sources = new Map([[sourceId, scenes]]);
    const resolveFindings = (observations: Static<typeof ChapterPlanReviewToolSchema>["observations"]) =>
      resolveObservationSources(observations.map((item) => ({ ...item, evidence: [] })), sources);
    const { result } = await this.submitStructured(
      [{ role: "system", content: system + "\n" + (isEnglish
        ? "Check for overload as well as padding. If unrelated showcases or flashbacks crowd out the defining choice, return revise with the thread to keep and optional material to defer. Respect fixed events."
        : "也查剧情过载。若并列展示、反复倒叙或解释挤掉关键选择，填 revise，指出要保住的因果和能延后的非指定支线。主角做了能力早能代办的事时，核对动机。尊重锁定事项。") }, { role: "user", content: user }],
      {
        name: "submit_chapter_plan_review",
        label: isEnglish ? "Review chapter plan as a reader" : "盲读章策",
        description: isEnglish ? "Choose the first beat and submit sourced feedback on the scene plan." : "指定开场首拍并提交有章策依据的反馈。",
        parameters: ChapterPlanReviewToolSchema,
        validate: (submitted) => {
          if (!openingBeats.has(submitted.openingLine)) {
            throw new Error("openingLine must be one of the event lines in eligibleOpeningLines.");
          }
          if (memo.chapter === 1 && submitted.premiseOpeningLine !== null && !openingBeats.has(submitted.premiseOpeningLine)) {
            throw new Error("premiseOpeningLine must be null or one of the event lines in eligibleOpeningLines.");
          }
          if (input.lengthSpec && !submitted.capacity) {
            throw new Error("capacity is required when lengthSpec is supplied.");
          }
          if (input.lengthSpec && submitted.capacity?.suggestedTarget !== undefined) {
            const target = submitted.capacity.suggestedTarget;
            if ((input.lengthSpec.minChapterLength !== undefined && target < input.lengthSpec.minChapterLength)
              || (input.lengthSpec.maxChapterLength !== undefined && target > input.lengthSpec.maxChapterLength)) {
              throw new Error("suggestedTarget must stay within the supplied hard length bounds.");
            }
          }
          resolveFindings(submitted.observations);
          return submitted;
        },
      },
      {
        temperature: 0.35,
        maxTokens: Math.min(4096, this.ctx.client.defaults.maxTokens),
        professionalGuidance: false,
        includeAuthorRequest: false,
      },
    );

    const selectedOpening = memo.chapter === 1 ? result.premiseOpeningLine ?? result.openingLine : result.openingLine;
    recordExecutionEvidence("chapter-plan-opening", {
      chapterNumber: memo.chapter, originalOpeningLine: firstBeat, selectedOpeningLine: selectedOpening,
    });
    const opening = selectedOpening === firstBeat ? "" : isEnglish
      ? `If the author leaves the opening order open, consider this suggestion: Open on the action at line ${selectedOpening}. Keep any earlier event the author assigned to the opening and any cause the reader needs to follow this action.\n> ${openingBeats.get(selectedOpening)}`
      : `若作者留出了调整开场顺序的余地，可考虑这个切入点：首场第一拍从第${selectedOpening}行的动作开始。作者指定的开场和读者理解动作所需的前因照原顺序写。\n> ${openingBeats.get(selectedOpening)}`;
    const findings = resolveFindings(result.observations)
      .filter((issue) => issue.assessment === "issue" && issue.summary.trim())
      .slice(0, 2)
      .map((issue) => [issue.summary.trim(), ...issue.sourceRefs.map((ref) => `> ${ref.quote}`)].join("\n"));
    return {
      feedback: [opening, ...findings].filter(Boolean).join("\n\n"),
      ...(result.capacity ? { capacity: result.capacity } : {}),
    };
  }
}
