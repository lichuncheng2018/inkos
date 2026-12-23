import { sourceLineBodies } from "../utils/source-text.js";

/** Pointers for the reader, never a quality score. Ignore blank display lines. */
export function dialoguePassages(content: string) {
  const runs: { startLine: number; endLine: number; turns: number }[] = [];
  let run: typeof runs[number] | undefined;
  for (const [i, line] of sourceLineBodies(content).entries()) {
    if (!line.trim()) continue;
    if (!/“[^”\n]+”|「[^」\n]+」|"[^"\n]+"/u.test(line)) {
      run = undefined;
      continue;
    }
    if (!run) {
      run = { startLine: i + 1, endLine: i + 1, turns: 0 };
      runs.push(run);
    }
    run.endLine = i + 1;
    run.turns++;
  }
  return runs.filter(r => r.turns >= 4).sort((a,b) => b.turns - a.turns).slice(0, 3);
}

export function foundationFocus(en: boolean) {
  return en
    ? "Derive the world from what the premise makes possible. Separate what the lead can do privately from what others can access. For each major undertaking identify whose need survives, what familiar work becomes redundant, who chooses and whose life changes. Preserve author locks. Concurrent work can happen offstage. Give each chapter a leading causal thread with room for its decisive moment."
    : "从核心设定推演世界。给主角安排机会时先问，熟悉这行的人也知道门道，同行为什么没这么做？按供需、成本、时间和风险推演常行的办法，给主角能抢先一步的具体条件。让配角和对手凭自己的经验争取利益、避险或改变主意。若须众人一起犯傻或巧合接连救场，重想起因。实力与家底变了，花钱、冒险和待人的分寸也会变。保住能力应有的收益，不硬添限制。多件事可以同时发生，每章沿最值得看的那条因果展开，给关键一刻留篇幅。尊重作者锁定的事实和章次。";
}

export function memoFocus(en: boolean) {
  return en
    ? "Make the goal one change the reader can retell. For a pivotal reaction distinguish what experience has taught the character, what just changed and what remains uncertain. Carry the motive into the choice without scripting the reaction. Keep one readable present across time jumps. Put concurrent background results in notes unless they change this choice. Do not trade the defining experience for a list of accomplishments."
    : "目标写成读者看完能复述的一件变化。让人物已有的认知引出选择，接上当场看见的结果和因此改变的下一步。提纲说惊讶或怀疑时，先分清他本来就懂什么、刚发现什么、他究竟在怀疑什么。定场前替每个关键人物想一遍，按他的职业常识、眼下消息和利害，拿更直接的办法比一比。明明有更划算的路却绕远，先看他另有所求还是确有误判的缘由。若只有剧情需要，就在作者允许的范围内改动起因或选择。场次只留影响选择的缘由，别把推敲过程写成台词。时间跳转要能认清眼下，避免一再离开同一场。并行成果不影响这次选择就放备注，已锁定的结果按期兑现。能力能省掉的步骤直接省，让读者亲历最值得看的发现，不能用一串成果替过去。";
}

export function proseFocus(en: boolean) {
  return en
    ? "Give the decisive moment page space. What is new to the reader may be routine to this character. Someone can recognize an opportunity at once yet doubt it will work. Let them react to the actual change in their own voice. Translate outline labels into lived experience, preserving explicitly required wording. Effortless execution can take one sentence. Preserve what it means to this person. Follow the present action across time jumps. Cut conversational loops that add nothing to knowledge, choices, tension, character or relationship before trimming the payoff."
    : "读者第一次听说的事，人物可能早就习以为常。按他的阅历分清认得是什么、信不信真能办到、办成了对他有多大好处。比如，熟悉行价的人也会吃惊这回钱来得这么容易。章纲里的情绪词只提示用意，除指定原文外，让他用自己的口气对眼前的变化作出反应，身世从眼下牵动他的细节带出，别在他要开口或动手的当口插入履历。能从动作读出来就不补解说。能力办事可以一瞬间，人物亲眼看到的变化别缩成产品名、奖品名或成绩清单。跳回过去要接得上眼下的事。先删不改变认知、选择、气氛和关系的来回问答，保住关键一刻的细节、下意识反应和随之而来的行动。别为表现能力另加测试。配角和对手也有自己的算盘，可以不接话、识货却不买、打不过就走。旁白也用视角人物熟悉的说法。普通东西顺口带过，要写细就写他真在意的用处或变化。日常小事可以到此为止，别为凑笑点或伏笔硬添瑕疵、旧账和回报。";
}

export function focusReview(en: boolean) {
  return en
    ? "Use only the prose to retell the main change, what led the character to choose and where the consequence becomes tangible. Identify where a time shift loses the present, a choice ignores available means without motive, or a list replaces the defining experience. Check what would be lost by removing the longest exchanges (dialoguePassages are pointers only). Keep revealing banter. Report issue for a broken causal thread or misplaced emphasis requiring scene replanning, even if every reward is present. Cite the affected lines and name what to preserve. A local cut alone belongs in a local finding."
    : "合上章纲，只凭正文复述主角眼下图什么、凭什么这样选、在哪一刻亲眼看到变化。检查时间跳转是否跟得上，明明有更直接的能力却走老路有无人物动机，核心经历是否只剩一串成果。试删最长的几段问答，看损失了什么。dialoguePassages 只提示位置，能显出人物和关系的对白照留。即使收益全到手，主线断裂、关键选择失去依据或闲谈挤掉主戏而必须重排时，报 issue，引用需要调整的原文，指出应保留的变化。只需局部删改的另报局部问题。";
}
