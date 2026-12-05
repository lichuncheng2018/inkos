import { Type, type Static } from "@sinclair/typebox";
import { runWorkerAgentTool } from "../agent/worker-agent.js";
import type { BookConfig } from "../models/book.js";
import { OPENING_MAX_CHARACTERS } from "../utils/chapter-opening.js";
import { currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import { prepareWorkerMessages, type AgentContext } from "./base.js";

const OpeningDesignSchema = Type.Object({
  decision: Type.String({ minLength: 1 }),
  scene: Type.String({ minLength: 1 }),
  constraints: Type.Array(Type.String({ minLength: 1 })),
  voice: Type.String({ minLength: 1 }),
});

export type OpeningDesign = Static<typeof OpeningDesignSchema>;

export async function designChapterOpening(ctx: AgentContext, book: BookConfig, sources: Record<string, string>, instruction?: string): Promise<OpeningDesign> {
  const authorRequest = currentExecutionAuthorRequest();
  const task = book.language === "en"
    ? `Design the opening of a ${book.genre} serial, within ${OPENING_MAX_CHARACTERS} non-whitespace characters of eventual prose. In decision, compare the straightforward telling of the planned events with a materially different way to stage or reveal them. Compare what the reader knows, feels or wants to see at the end of each approach. Choose which effect is more specific to this character and premise. A changed relationship, discovery, atmosphere or a consequential choice can all carry interest. If the events are locked, change the entry point, distribution of information or focus within those events. Keep the required results and do not manufacture a cliffhanger. A promised benefit whose outcome is already known can give direction, but explain what in the scene gives the reader a reason to care about getting there.

Pass only the chosen approach in scene: where to enter, what produces the turn, and what the reader carries out of it. Put all applicable author-mandated facts, exact values, required wording and opening deadlines in constraints. Include hard limits that affect this scene even when they need not be mentioned on the page. Summarize the author's voice direction in voice. The author request governs this operation and the standing author intent governs canon. Use the outline to fill gaps. The writer receives the chosen scene, constraints, voice and style guide. Include indispensable context, with no later scenes, review procedure or sample prose.`
    : `为这部${book.genre}连载设计一段可在${OPENING_MAX_CHARACTERS}个非空白字符内写成的开篇。在 decision 比较一遍按规划顺序直接讲，和一种真正不同的场面组织或揭示方式。两种写法结束时，读者分别已经知道什么、感到什么、还想亲眼看什么？选能让读者对这个人物、这部作品更有兴趣的一种。关系变化、发现、氛围和有后果的选择都能产生兴趣。作者锁定事件时，从切入点、信息给出的时机和人物注意力里找空间，守住既定结果，别硬造悬念。若未来收益已经明说，找出哪处当场经历能让读者在意接下来怎么走到那里。

scene 只交付选中的场面，说明起笔、局面如何转过来、读者带着什么感受或问题离开。在 constraints 完整保留适用于开篇的作者必写事实、精确数值、指定原话和期限，也保留会约束这场戏但无需在正文解释的硬边界。在 voice 提炼作者指定的叙述口吻。当前作者原话决定本轮任务，作者长期意图决定正典，卷纲用于补全未定内容。写手会收到选中的场面、约束、口吻和文风指南。带齐现场必须知道的信息，排除首章后续场次、审核流程和试写正文。`;
  const maxTokens = Math.min(8192, ctx.client.defaults.maxTokens);
  const messages = await prepareWorkerMessages(ctx, [
    { role: "system", content: task },
    { role: "user", content: JSON.stringify({ title: book.title, platform: book.platform, authorRequest, instruction, ...sources }) },
  ], maxTokens, "opening-designer", true, "planner", false);
  return runWorkerAgentTool(ctx.client, ctx.model, messages, {
    name: "submit_opening_design",
    label: "Submit opening scene design",
    description: "Hand off one opening scene and its applicable author constraints before prose is drafted.",
    parameters: OpeningDesignSchema,
    maxTurns: 2,
    validate: (design) => {
      if (!design.decision.trim() || !design.scene.trim() || !design.voice.trim() || design.constraints.some(constraint => !constraint.trim())) {
        throw new Error("Submit a scene decision, a usable scene, voice direction and nonempty constraints.");
      }
      return design;
    },
  }, { maxTokens, signal: ctx.signal });
}
