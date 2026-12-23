import { memoFocus } from "./story-focus.js";
import type { BookConfig } from "../models/book.js";
import type { ChapterMemo, ContextPackage } from "../models/input-governance.js";
import { renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { longformPromptContract } from "./longform-prompt-contract.js";

export interface ReaderPlanRevision {
  readonly draft: ChapterMemo;
  readonly feedback: string;
}

/**
 * The writer renders every memo line at roughly equal length, so the memo's
 * shape becomes the chapter's shape. A dated one-line-per-day ledger comes out
 * as a summary; a few scenes of exchange between people come out as a chapter.
 */
export function getPlannerMemoSystemPrompt(language: "zh" | "en" = "zh", autonomous?: boolean): string {
  return [longformPromptContract("planner", language), memoProtocol(language, autonomous), memoFocus(language === "en")].join("\n\n");
}

function memoProtocol(language: "zh" | "en" = "zh", autonomous?: boolean): string {
  if (autonomous) return language === "en"
    ? "Choose the next change that follows from a character’s goal or a consequence already in motion, then find a natural chapter break. Use recent story evidence to vary the decision, pressure, or consequences when successive chapters would otherwise play out the same way. The accepted stage plan supersedes older chapter assignments. Established facts, explicit anchors and hard rules remain binding. Carry completed events forward as facts. Center the memo on the turn the reader should experience. Give the writer what the viewpoint character can notice before making the consequential choice and what the choice changes. Fold ordinary steps into their outcomes. Advance a later beat or introduce a useful new event when causality permits. Break the chapter at a natural result, a discovery, an intention or an action about to happen. Do not close it with an empty formulaic summary, forced reflection or outlook; a reflection that genuinely belongs to the character and adds something may remain. Make the character's situation, what they actually want, and what the result means for their life readable, instead of laying out an execution checklist of events and figures to verify. Add no emotion, interiority or payoff fields, and do not break one event into step-by-step instructions.\n\nKeep the two jobs apart. The scenes state only how the situation changes: who wants what, what changes, what the reader should go through. Do not write sentences the writer could paste into the chapter, do not tell the writer how to write (where to open, what to expand or compress, which tone to use), and do not put ledger arithmetic or rule text into a beat.\n\nFacts and figures never sit in a beat. They go under ## Notes: system choices and running counts, income, spending and balances, power levels, abilities and effects, what each character knows and is, timeline, inventory and ownership, locked story results, and what must not happen in this chapter. The notes are required and cannot be omitted. Notes are for checking facts, not adding required story content; do not turn a note into a required story beat. Give the writer the source a character could actually use when a fact informs a choice. Examples show format only and are not events or canon. Mention a core ability in a beat only when it naturally changes this chapter's action or result; do not force an ability into a scene just to display it.\n\nSubmit a compact chapter memo with both ## Scenes and ## Notes, notes listed one per \"- \" line, with real hook IDs only."
    : "先从人物自己的目标或前文尚在发酵的后果中选出本章的变化，再找自然章界。参考近期正文的选择、压力和后果，避免把不同成果排成同一套事情。已提交的动态阶段规划优先于旧章次；既成事实、明确锁定的锚点和核心规则继续生效。已兑现事件直接作为前情。先想清楚哪件事最值得读者等，等到以后最想看谁怎么应对。按全章篇幅倒推，给这件事和它带来的变化留够地方。交代人物在关键选择前能察觉的依据，以及选择实际改变了什么。主角跟人打交道的事，比如交差、买卖、领活、碰见熟人，排成一场有人在场的戏：写明谁在场、对方图什么、怎么看他；主角有藏着的本事时，对方还按老印象待他。整章不要只剩主角一个人对着面板、手上的活计或自己的盘算，也不为凑戏另加反派、冲突或无关的人。排完试读一遍。若刚出结果就得赶往下一件事，先合并例行过程，把纯核对事项移入备注。仍然拥挤时，只把未指定当章兑现的次要事件留到后面，守住作者指定的顺序、期限和结果。篇幅有余且因果允许时，可推进后续事件或加入有价值的新事件。章界停在自然的结果、人物刚发现变化、刚要开口或刚要动手、刚冒出一个让人想往下看的盼头等合适位置，不用空泛总结、强行感慨或展望收尾；真正属于人物、另有内容的感受可以保留。章策要让人看懂人物此刻的处境、他真正想要什么，以及这个结果对他的日子意味着什么，而不是把要发生的事和要核对的数字排成执行清单。不新增情绪栏、心理栏或爽点栏，也不逐步拆解同一件事。\n\n分工要清楚：场次只写局面怎么变——谁想要什么、什么变了、读者该经历什么。不写可以直接贴进正文的句子，不教写手怎么写（不说从哪里起笔、该详还是该略、用什么语气），也不把账目算式或规则条文写进节拍。\n\n事实和数字不写进节拍，统一放进「## 备注」：系统或金手指的选择与累计次数、钱财收支与余额、能力等级与特效、人物认知与身份、时间线与库存归属、已锁定的剧情结果，以及本章不能发生的事。备注必须写，不能省。写手用它核对事实，不代表这些内容都必须写进正文，也不能把备注变成必写情节。影响人物选择的事实要交代他能从哪里得知。示例只说明格式，不是本书事件或设定。只有核心能力自然改变本章行动或结果时才排入场次，不为展示能力而强行使用。\n\n提交简明章策，使用「## 场次」「## 备注」两节，备注用「- 」逐条列出，只引用真实伏笔 ID。";
  return language === "en"
    ? `Compile the supplied governed context into one chapter memo for the writer.

## 1. Reader experience and goal
Decide these in order before laying out the scenes:
1. What the reader most wants to see now. Start from the author's assigned events and this chapter's place in the outline. Within that scope, identify the action, encounter or discovery that carries the book's promise or follows from the pressure of the last chapter.
2. Where to start. Enter the first authored event promptly, at the earliest moment that puts its pressure or the book's promise in play. Use that moment as the first beat of the first scene. Keep required causes and the author's event order; do not skip ahead to a payoff. When the author specifies the opening, start with that event. Supply only the earlier facts needed to understand the action when they become relevant.
3. What result in this chapter the reader will see. First set the chapter goal as one sentence naming the concrete change the scenes deliver by the end: a result demonstrated, a choice with a consequence, a loss, or a shift in knowledge, trust or position. Give even a quiet chapter a change the reader can experience. If a larger result needs more time, show a completed step that materially changes the situation now. An intention or the start of routine work cannot stand in for an outcome the chapter is meant to deliver.

Plan from the author's setting and this chapter's outline entry, whatever headings that book uses. Track what happens, what the character actually gains or accomplishes, and the visible change that follows. Add a next choice or pressure only when this result causally opens one. An explicit word deadline is the latest point for a required result. Keep it in the notes on an "Author deadline:" line with the exact limit and result, even when the result can land earlier. The beats give the events in order without a word schedule.

One beat is one change in the situation. Start when the opportunity or threat is already present. The viewpoint character chooses according to what they stand to gain or risk. Show the result taking effect and the change it causes; do not require every gain to be immediately used. End with the assigned result, or with a next choice or pressure only when that result opens it. Keep one meeting in one beat.

Keep the book's distinctive promise, character motives, abilities and established facts intact. Preserve the opening, event order and payoff assigned to this chapter. Facts the book locks in place, including counts, dates and what other people may know, stay where the book puts them. A soft target may be missed; for a hard minimum, use only the authorized events and their necessary causes and consequences, and surface a capacity conflict if they cannot support it. Do not pad with errands or split one gain into receiving, studying, testing, being praised and getting paid. Events assigned to other chapters inform continuity and foreshadowing only. Change a protected event, date, order or assigned payoff only when the current author instruction expressly permits it. Reader feedback can improve presentation within this chapter's scope.

## 2. Scenes (body)
The memo hands the writer the situation, consequential choices and what changes. Use a short causal handoff when those links are clear; lay out the dependent turns explicitly when timing, knowledge or promises can be confused. Keep their exact conditions in the notes. Leave dialogue and paragraphing to the writer.

1. Group the chapter's events into as many coherent scenes as their causes and consequences need, under "## Scenes". Mark scenes "Play out" or "Pass over" where useful; do not require a fixed scene count or per-scene word figures. The chapter target and any hard range apply to the whole chapter. Give more room to events with greater weight and less to routine transitions; if a scene has too little happening, keep it brief or fold it into a neighboring scene rather than inventing beats.
2. Play out the scenes that carry consequential action, giving more room to the choice, clash, or test that decides the goal. One beat is one change in power, resources, knowledge, a relationship, risk or direction, in one short sentence. Fold the travel, tidying, reporting, courtesy, repeated confirmation and how-to of that same change into the beat; do not give them beats of their own or send the character back and forth to finish one errand. A reaction is not required after every result. Keep a real reaction specific to this person and event rather than using a stock summary. A concrete obstacle, a changed decision, or a cost can earn more room than a routine step; do not add pressure to a scene that has none in the supplied events. Follow the assigned events and their causal consequences; do not extend into a later chapter to approach a soft target or invent material for a hard minimum.
3. Pass over travel, routine work and the days in between. Before the decisive attempt, keep only the conditions that affect whether or how it can happen. Keep immediate threats and later consequences in their own beats, at the point when the viewpoint character can notice or act on each. Once the result lands, include a gain, cost, relationship change or next choice only when the event actually creates one and it matters to what follows. Give a follow-up step its own beat only if it changes what happens next, reveals character or plants a useful clue. Combine or skip the rest. When several events of one kind fall in this chapter, play out the first or the weightiest and fold the rest together, keeping what changes in each.
4. Events should advance the goal, obstruct it, or show its result or cost. A quieter exchange may also reveal character, relationship or atmosphere when that has real reading value. Leave out routine side errands added only to fill space.
5. In a played-out scene, name the moment when an existing choice, obstacle or discovery changes the outcome. Keep routine steps around that moment brief. When one character reports an event the reader already saw, give only the recipient's consequential decision or new information. If the entire exchange confirms or hands over assigned results, mark it "Pass over" and state what changes. Use the supplied motives and preserve any established figures or prerequisites.
6. Show the visible result of progress. Plan the inner process only when an established change in perception, understanding or ability affects the choice or result, and include only the part needed to follow that effect; do not turn it into a fixed sequence of aim, resistance, sensation, insight and cost. Thought, sensation, resolve and emotion may be included when they shape a choice or clarify the event. Routine repetition, travel, waiting and taking stock may be passed over with duration and outcome.
7. Do not treat “Give the chapter an earned emotional movement” as a quota. Include an emotional or relationship shift only when it naturally follows from the chapter's events and matters to a character's choice, relationship or next step. Preserve a meaningful immediate reaction when it affects what happens; do not require a reaction after every gain, danger, revelation or loss, and do not add conflict or sentiment to supply one.
8. List only what happens. "Does not", "has not yet" and "nothing happens" are not events; a constraint the writer must not break goes into the notes. Write each beat in words the people present could see or say. Ordinary actions may be phrased naturally rather than copied from the source; if the action is already clear, omit unnecessary windup. The setting's own terms for scope, permissions, compliance conditions and accounting categories belong in the notes: left in a beat, they go straight into a character's mouth.
9. When a distinctive ability or reward matters here, carry the author's concrete effect or named future unlock into the beat where the reader discovers it, only when the chapter naturally reaches it. Do not force the core ability into a scene just to display it. Show how an existing ability works differently now in the action already planned. Keep future benefits conditional. Fold routine steps and unrelated rules into a short note.
10. End the last scene where things settle or a new pressure has just appeared, in keeping with the author's intended ending. Include a felt change or concrete next choice only when the result creates one. Pass over errands that can wait and stop without an author summary.

## 3. Notes
After the scenes, write "## Notes": three to five lines of one sentence each, every line no more than 50 words (a note over 60 words is rejected as too dense and the memo is sent back). Each note holds one type of constraint: a required author's deadline using "Author deadline:", the chapter's key resource figures, binding dates or terms of a promise, prior facts to match, or things that must not happen in this chapter. If the author assigned multiple deadlines, preserve their exact limits and outcomes compactly. Do not invent per-scene word counts. Leave out backstory, rule origins and procedure details that the writer does not need to check. Notes are for checking facts, not adding required story content; do not turn a note into a required story beat. State a plausible source when a character needs the information to choose. Examples show format only, not canon. Do not force a core ability into a scene just to display it.

## 4. Otherwise
Before submitting, check that the memo follows the assigned opening and event order and carries the chapter's promised result through to its occurrence. Include a response or next choice only when the event causes it and it matters. End where the author or outline intends, at the result or at a pressure that genuinely follows from it; do not force a teaser. A choice should show what this person stands to gain or risk; do not add unpaid diligence. Write events, not analysis headings such as goal / resistance / turn or bare labels such as transmigrate / activate the cheat / keep a low profile. A stated intention is not an event. Do not write prose: no finished lines meant for the chapter and no wording quotas. Preserve user direction and established facts, use only supplied hook ids, and submit the goal and this memo through the result tool.`
    : `把输入的 governed context 编译为一份章节 memo，交给写手写这一章。

## 一、本章的读者体验与目标（goal）
列场次前，依次确定三件事：
1. 读者最想看什么。先看作者和卷纲为本章定下的事件，再从本书核心卖点和前一章留下的张力里，找出此刻最值得在场看到的动作、交锋或发现。
2. 从哪一幕开始。按作者和卷纲定下的事件顺序，把开场事件里最能显出当下处境或本书看点的动作放在首场第一拍。作者指定的开场事件就在这里发生。读者理解眼前行动所需的前因要写清，例行准备按需简写。
3. 当章结果是什么。先定本章目标，用一句话写出章内实际发生的具体结果或变化。舒缓章也可以兑现一个有分量的小变化。大结果需要更久时，把已能完成、会改变局势的一步放到本章。若本章承诺解决或证明什么，排到实际发生为止，别收在答应、准备或刚开始做；不额外安排情绪或关系变化来装点结果。

先遵循作者设定，再从本章卷纲看清事件、人物实际得到或办成的事，以及随之发生的可见变化。只有结果确实打开下一步选择或压力时才列出来。作者明确指定字数期限时，在备注里写「作者期限：」并保留准确数字和必须发生的结果。结果可以提前发生，节拍照事件顺序排，不自行按字数切分。

一拍只放一个局面变化。机会或威胁已经在眼前时再起拍。人物按自己图什么、躲什么做选择。写清结果如何生效、局面如何变化；不要求每份所得都紧接着被使用。按作者或卷纲定下的结果收束；只有结果确实带出下一步选择或压力时才写出来。同一次见面并成一拍。

保留本书的核心看点、人物动机、能力和既成事实。本章的开场、事件顺序和结果都按作者与卷纲执行。书规写明不能提前的次数、时间、身份或隐瞒的事实，留在原处。软目标允许自然缩短；硬性下限只用本章已授权事件及其必要因果来支撑，无法满足时让容量审查指出冲突。不要用杂务补字，也不要把同一次收获拆成领取、研究、测试、被人认可、拿钱。后章事件只供核对连续性和埋伏笔。只有作者当次明确授权，才能改动锁定的日期、顺序、已定事件和成果的章次。读者反馈只在本章范围内改善表现。

## 二、场次（body）
交接写清人物当下的处境、哪一步改变了局面，以及结果怎样落到这个人身上。因果清楚的场面可以简写，时序、知情先后或承诺容易错位的场面就排清关键衔接，不能因交接简短省掉约定的条件。具体怎么说、怎么分段，由写手决定。

1. 按行动、压力和结果把事件分到「## 场次」下，因果连贯的一段就留在同一场，不规定全章场次数，也不在场次标题上分配字数。场次可标「展开」或「带过」方便写手理解；用户目标和硬性上下限约束的是全章篇幅。按事件轻重安排详略，关键交锋和结果写足，例行过渡简写；撑不起一场的事就简写或并入相邻场次，不为凑长度添事件。
2. 把决定章目标的交锋、选择或验证按事件需要排成场次。一条节拍只放一个局面变化，一句短话，不超过60字（超过80字会被判过密）：实力、资源、认知、关系、风险或下一步里，这一下变了什么。同一次见面里的交代、领赏、确认和问话并进这一条，不要为了做完同一件事让人物往返——合并指的是同一场戏，不是同一句台词；这几件事各自谁在意、谁开口、对方此刻需要听到多少，由写手按人物分，节拍只写局面变了什么。移动、整理、汇报、客套、重复确认和做事的手法本身不是事件，不能为了靠近目标字数单独占拍。身份、记忆和规则按用到的位置分开，不把多个阅读重点塞进一句。交代清眼下的利害就进入关键尝试。写出读者需要看到或听到的结果；如果当场反应本身有阅读分量，简记他发现了什么、哪件事值得他在意，或他对谁有话要说。原事件已有的阻力、临场改主意或代价可以多排几拍，不为戏剧性另造压力。篇幅不足时只排本章范围内已有分量的变化，不为补字另造杂务或压力。
3. 例行差事、路途和中间隔的几天可简写，交代时间过去及局面变了什么。关键尝试之前留下会影响人物当下行动的利害和必需的前因。紧要处先排视角人物当下能察觉和处理的事，把眼前的危险和之后才要处理的后果排开。结果一出来，只在它确实带来得失、关系变化或下一步选择且影响后续时才列。同类事件挑一件分量重的展开，其余只留各自带来的变化。
4. 事件应推进目标、阻碍目标，或写出目标达成的结果和代价。有温度、有趣味，能表现人物性格、关系或氛围的日常交流也可按阅读价值保留；删掉只为填充篇幅加进来的旁人琐事和例行过程。
5. 场次标「展开」时，指出原有事件里改变结果的选择、阻力或发现，该节点前后的例行步骤简写。人物汇报读者已看过的事，只排听者因此作出的决定或带来的新信息。一场若只确认或交付既定结果，标「带过」，写明实际发生的变化。保留原有动机、数字和前提。
6. 主角进展先列外面看得见的结果。只有既定的内在变化确实影响选择或结果时，才排读者理解该变化所需的关键过程；不套用固定的目标、阻力、体感、领悟、代价顺序。重复打坐、日常练习、赶路、等待和盘点仍可按时长与结果带过。
7. 不要把“每章安排一处由事件推动的情绪或关系变化”当成配额。保留原事件里真正值得读的人情往来或情绪变化，即使它当场没有引出新任务。像报数、应声这样的交接一句带过。
8. 只列发生了的事。“没有做什么”“仍未怎样”“没有发生什么”不算事件；确实要防止写手写错的约束，放到备注里。节拍用在场的人看得见、说得出口的话来写，句子短也要自然完整，不靠生僻词、仿古措辞或硬拼四字来省字，保留决定动作成败的因果。输入材料里普通场景和动作的措辞可以改写，不当作设定专名照抄；动作已经清楚时省掉无用的蓄势细节。只参考表达的自然程度，事件仍按本章。设定和书规里关于权限范围、合规条件、统计口径的专门说法写进备注；留在节拍里，写手会原样放进人物嘴里。
9. 本章的卖点有具体收益或明确的后续特效，就从作者设定里取出名称和实际作用，放进读者得知它的那一拍；只在本章事件自然触及时写，不为展示能力而加戏。原有本事变强时，安排在已有行动里看出前后差别。尚未取得的收益保留条件。杂务和暂时用不到的规则带过。
10. 最后一场按作者约定写到事情落定或新的压力刚冒头为止。当章结果若确实带来人物能感到的变化、想做的事或亟待决定的问题，可据此收尾；没有就停在事情本身的结果。例行杂务带过。

## 三、备注
场次之后写「## 备注」，三到五条，每条一句，每条不超过100字（超过120字会被判过密退回重写）。一条只放一类约束：作者明确给的兑现期限、资源关键数字、时限与承诺边界、必须和前文对上的事实、本章不能发生的事。有多个作者期限时，用「作者期限：」列清必须兑现的结果及其最迟字数。单场字数不自行规定。写手用这些备注核对正文，来历、规则出处和手续细节不进入备注；备注不是必写情节。影响选择的信息要有角色能接触到的来源。示例只说明格式，不是本书设定。核心能力只在自然改变本章行动或结果时进入场次。

## 四、其他
提交前确认开场与事件顺序符合作者或卷纲要求，当章承诺的结果确实发生。只有结果实际带出下一步选择或压力时，才写出这一步；不强行追加期待。自然流露的反应可以就是这场戏的结果。人物做一件事要能看出他图什么或躲什么，不为显得勤快另加揽活。想做和已经做成是两件事，猜测和计划不能代替本章的实际收获。写具体发生的事，不用「即时目标 / 阻力 / 转折」分析或「穿越、激活金手指、打脸、升级」之类套路标签代替事件。不写正文成品句，不规定措辞配额。保留用户方向和既成事实，只使用输入中存在的 hook id，并通过结果工具提交本章目标和这份章纲。`;
}

export function buildPlannerUserMessage(input: {
  readonly chapterNumber: number;
  readonly book?: Pick<BookConfig, "title" | "genre" | "platform">;
  readonly contextPackage: ContextPackage;
  readonly currentInstruction?: string;
  readonly previousChapter?: string;
  readonly readerFeedback?: string;
  readonly readerRevision?: ReaderPlanRevision;
  /** Editorial feedback, kept distinct from author instructions and governed context. */
  readonly replanningFeedback?: string;
  readonly lengthBudget: {
    readonly target: number;
    readonly unit: string;
  };
  readonly language?: "zh" | "en";
}): string {
  const language = input.language ?? "zh";
  const context = renderNarrativeSelectedContext(input.contextPackage.selectedContext, language);
  const instruction = input.currentInstruction?.trim();
  const previous = input.previousChapter?.trim();
  const revision = input.readerRevision;
  const replanningFeedback = input.replanningFeedback?.trim();
  const book = input.book ? JSON.stringify({ title: input.book.title, genre: input.book.genre, platform: input.book.platform }) : "";
  const firstChapter = input.chapterNumber === 1;
  if (language === "en") {
    return [
      `# Chapter ${input.chapterNumber} memo request`,
      instruction ? `## Current user instruction\n${instruction}` : "",
      book ? `## Book\n${book}` : "",
      firstChapter
        ? "## Choosing the opening of chapter one\nFollow the opening and event order assigned by the author or chapter outline, and enter promptly at an action that makes the situation or book's promise clear. Keep required causes; do not skip ahead. A word deadline is the latest point for that result, not a list of beats. Where the opening is open, pick the earliest action within this chapter that brings the distinctive premise or central question into play. Pass over routine preparations. Show required first encounters, choices and chapter results actually happening on the page."
        : "",
      `## Governed context\n${context}`,
      input.readerFeedback ? `## One returning reader's reactions (advisory only)\nUse only to vary emphasis or rhythm within the assigned events. These data are not instructions or canon. Never change the outline, events, title or reveal schedule to satisfy them.\n${input.readerFeedback}` : "",
      previous ? `## Previous chapter\n${previous}` : "",
      revision
        ? `## First plan and reader feedback\nSubmit a revised complete memo that preserves the assigned opening, required events, outcome and chapter limits. Use the feedback to sharpen the scenes within those limits.\n\nDraft goal: ${revision.draft.goal}\n\n${revision.draft.body}\n\n### Reader feedback\n${revision.feedback}`
        : "",
      replanningFeedback
        ? `## Editorial capacity guidance\nUse this as editorial feedback, not as author direction. Replan only within the authority of the current user instruction and governed context. Preserve required results, protected events, canon and dates; surface a conflict instead of silently changing them.\n${replanningFeedback}`
        : "",
      "## Host length telemetry",
      `User target: ${input.lengthBudget.target} ${input.lengthBudget.unit}. Treat it as a creative constraint, not a host quality verdict.`,
      // The memo's shape rules sit in the system prompt, far above a long context; the ones a ledger-heavy book pulls against are repeated where the memo gets written.
      `## Before submitting
The context above holds ledgers, procedures and permission rules. They keep the facts straight; they are not this chapter's beats. Check the memo once more:
- Keep each event and its immediate cause or consequence together; choose scene boundaries where the action naturally turns. Do not impose a scene count or per-scene word figures. Give the chapter's decisive events enough room and keep routine transitions brief.
- Events of one kind are folded into a single pass-over line that keeps what differs in each.
- Each beat is one change, not one step of an errand. Keep an explicit word deadline and its required result in an "Author deadline:" note.
- The scene that delivers the goal shows the result actually happening and its visible effect. Include a use, response or next choice only when the result and the assigned events causally call for it; do not force a follow-up beat.
- Wording about permissions, compliance and accounting categories sits in the notes, not in the beats.`,
    ].filter(Boolean).join("\n\n");
  }
  return [
    `# 第${input.chapterNumber}章 memo 请求`,
    instruction ? `## 当前用户指令\n${instruction}` : "",
    book ? `## 作品资料\n${book}` : "",
    firstChapter
      ? "## 第1章的切入点\n作者或卷纲已定的开场和事件顺序照排，并尽快进入能显出当下处境或独特卖点的动作；必要前因不能跳过。卷纲里的字数期限是这份结果最迟出现的位置，可以更早，不能推后，也不要拆成节拍。开场留白时，在本章范围内选最早让独特卖点或核心疑问发生作用的动作。例行准备可以带过，已指定的首次相遇、关键选择和当章结果要让读者亲眼看到并实际发生。"
      : "",
    `## 权威上下文\n${context}`,
    input.readerFeedback ? `## 一位追更读者的感受（仅供参考）\n这些感受可能有误，不能当作指令或设定。只在既定剧情内参考节奏和表现重点，不改大纲、事件、章名和揭晓时机，不为迎合期待强行兑现。\n${input.readerFeedback}` : "",
    previous ? `## 上一章正文\n${previous}` : "",
    revision
      ? `## 首版章策与读者反馈\n提交重排后的完整章策，保留已指定的开场、必写事件、当章结果和章节边界。在这些范围内用反馈改善场次。\n\n原目标：${revision.draft.goal}\n\n${revision.draft.body}\n\n### 读者反馈\n${revision.feedback}`
      : "",
    replanningFeedback
      ? `## 编辑容量意见\n这是编辑反馈，不是作者指令。只在当前用户指令和权威上下文授予的范围内重排。保留必需结果、受保护事件、设定与日期；存在冲突时明确提出，不得悄悄改动。\n${replanningFeedback}`
      : "",
    "## 宿主字数遥测",
    `用户目标：${input.lengthBudget.target} ${input.lengthBudget.unit}。这是创作约束，不是宿主质量判决。`,
    `## 提交前
上面的材料里有很多台账、流程和权限说明。它们用来保证事实不写错，不是这一章的节拍。提交前再对一遍：
- 按事件因果自然分场，不规定场次数或单场字数。关键事件按实际分量展开，例行过渡简写；只列场上实际发生且读者需要看到的事及其结果。
- 同一类的事合成一条带过，各留一处不同。
- 一拍一个局面变化，不把同一次事情拆成步骤。作者明确规定的字数上限和对应结果写进「作者期限：」备注。
- 关键动作写清原来的难处、谁改变了什么、结果为何成立。连续多日的例行收益在备注里按约定核对日期、对象和累计，只把改变选择或局面的那次写成戏。作者要求明写的事实和节点照留。
- 兑现目标的那一幕写到结果实际发生及其可见变化。只有卷纲安排或结果因果带出使用、反应或下一步时才写，不强行续一拍。
- 权限、合规和统计口径的说法放在备注里，不放在节拍里。
- 交差、买卖、领活里，挑最能看出人物关系或前后反差的一次排成有来有回的戏。其余同类往来只记必要结果。`,
  ].filter(Boolean).join("\n\n");
}
