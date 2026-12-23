import { useState } from "react";
import { AlertCircle, Check, Circle, LoaderCircle, Minus } from "lucide-react";
import type { ChapterProductionProgress as Progress, ChapterProductionStage } from "@actalk/inkos-core";
import type { Message, ToolExecution } from "../../store/chat/types";

const stages: ReadonlyArray<[ChapterProductionStage, string, string]> = [
  ["prepare", "规划本章", "Plan chapter"],
  ["replan", "重新规划", "Replan"],
  ["draft", "写正文", "Draft"],
  ["draft-revision", "重写正文", "Redraft"],
  ["review", "审稿", "Review"],
  ["cleanup", "去 AI 味", "Prose cleanup"],
  ["final-check", "正文复核", "Final review"],
  ["polish", "整章精修", "Editorial polish"],
  ["polish-check", "精修复核", "Review polished prose"],
  ["save", "保存正文", "Save prose"],
];

const stageStatus = {
  running: [LoaderCircle, "进行中", "In progress", "text-primary", "animate-spin"],
  completed: [Check, "已完成", "Completed", "text-foreground", "text-emerald-500"],
  unchanged: [Check, "已执行，正文无变化", "Ran, prose unchanged", "text-foreground", "text-emerald-500"],
  unavailable: [AlertCircle, "未完成，已继续", "Unavailable, continued", "text-amber-500", ""],
  reverted: [AlertCircle, "已保留审稿后的原稿", "Reviewed draft restored", "text-amber-500", ""],
  interrupted: [AlertCircle, "已中断", "Interrupted", "text-amber-500", ""],
  skipped: [Minus, "无需复核", "No recheck needed", "text-muted-foreground", ""],
  pending: [Circle, "待执行", "Pending", "text-muted-foreground", ""],
  unstarted: [Circle, "未执行", "Did not run", "text-muted-foreground", ""],
} as const;

function isRunning(execution: ToolExecution) {
  return execution.status === "running" || execution.status === "processing";
}

export function findChapterProduction(messages: ReadonlyArray<Message>) {
  let latest: { execution: ToolExecution; progress: Progress } | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const executions = messages[index]?.toolExecutions ?? [];
    for (let i = executions.length - 1; i >= 0; i -= 1) {
      const execution = executions[i]!;
      if (execution.tool.split("__").at(-1) !== "write_chapters") continue;
      const progress = (execution.details as { chapterProduction?: Progress } | undefined)?.chapterProduction;
      if (!Array.isArray(progress?.chapters)) continue;
      const match = { execution, progress };
      if (isRunning(execution) && progress.completedCount < progress.requestedCount) return match;
      latest ??= match;
    }
  }
  return latest;
}

export function ChapterProductionProgress({ execution, progress, isZh }: {
  execution: ToolExecution;
  progress: Progress;
  isZh: boolean;
}) {
  const [requestedChapter, setRequestedChapter] = useState<number | null>(null);
  const { chapters, startChapterNumber, requestedCount, completedCount } = progress;
  const current = chapters.at(-1);
  const selected = chapters.find((chapter) => chapter.chapterNumber === requestedChapter) ?? current;
  const chapterNumber = selected?.chapterNumber ?? startChapterNumber;
  const batch = requestedCount > 1;
  const incomplete = completedCount < requestedCount;
  const running = incomplete && isRunning(execution);
  const interrupted = incomplete && execution.status === "error";
  const completion = selected?.completion;
  const chapterLabel = (number: number) => isZh ? `第 ${number} 章` : `Chapter ${number}`;

  return (
    <section aria-label={isZh ? "写章流程" : "Chapter production"} className="mt-2 rounded-xl border border-border/50 bg-secondary/15 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-foreground">{batch ? (isZh ? "连续写章" : "Chapter batch") : chapterLabel(chapterNumber)}</span>
        <span aria-live="polite" className="text-muted-foreground">
          {batch ? (isZh ? `已保存 ${completedCount}/${requestedCount} 章` : `${completedCount}/${requestedCount} saved`)
            : completedCount > 0 ? (isZh ? "已保存" : "Saved")
            : running ? (isZh ? "进行中" : "In progress") : null}
          {interrupted ? (batch ? " · " : "") + (isZh ? "已中断" : "Interrupted") : null}
        </span>
        {batch ? (
          <div className="ms-auto flex items-center gap-2">
            {requestedChapter !== null && current && (
              <button type="button" onClick={() => setRequestedChapter(null)} className="text-primary hover:underline">
                {running ? (isZh ? "跟随进度" : "Follow progress") : (isZh ? "最新一章" : "Latest chapter")}
              </button>
            )}
            <select
              aria-label={isZh ? "查看章节流程" : "View chapter progress"}
              className="rounded-md border border-border/60 bg-popover px-1.5 py-0.5 text-foreground disabled:opacity-75"
              value={chapterNumber}
              disabled={chapters.length < 2}
              onChange={(event) => {
                const number = Number(event.target.value);
                setRequestedChapter(number === current?.chapterNumber ? null : number);
              }}
            >
              {chapters.length === 0 && <option value={startChapterNumber}>{chapterLabel(startChapterNumber)}</option>}
              {chapters.map((chapter) => <option key={chapter.chapterNumber} value={chapter.chapterNumber}>{chapterLabel(chapter.chapterNumber)}</option>)}
            </select>
          </div>
        ) : null}
      </div>
      <ol className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        {stages.map(([stage, zh, en]) => {
          const recorded = selected?.stages[stage];
          // Only historical runs can have an automatic polish stage.
          if (!recorded && (stage === "polish" || stage === "polish-check")) return null;
          const state = recorded === "running" && !running ? "interrupted" : recorded
            ?? (selected?.stages.save ? "skipped" : interrupted ? "unstarted" : "pending");
          const [Icon, statusZh, statusEn, color, animation] = stageStatus[state];
          const label = isZh ? zh : en;
          const status = isZh ? statusZh : statusEn;
          return (
            <li key={stage} title={`${label} · ${status}`} className={`inline-flex items-center gap-1 whitespace-nowrap ${color}`}>
              <Icon size={13} aria-hidden="true" className={animation} />
              <span>{label}</span>
              {state === "unavailable" || state === "reverted" || state === "interrupted" || state === "unchanged"
                ? <span>· {status}</span> : <span className="sr-only"> · {status}</span>}
            </li>
          );
        })}
      </ol>
      {completion && (
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1" aria-live="polite">
          <span className={completion.qualityStatus === "checks_passed" ? "text-emerald-600 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}>
            {completion.qualityStatus === "checks_passed" ? (isZh ? "正文检查通过" : "Prose checks passed")
              : completion.qualityStatus === "needs_attention" ? (isZh ? "正文需注意" : "Prose needs attention")
              : (isZh ? "正文检查不可用" : "Prose checks unavailable")}
          </span>
          <span className={completion.stateProjection === "pending" ? "text-amber-700 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"}>
            {completion.stateProjection === "pending" ? (isZh ? "状态投影待同步" : "Story state projection pending")
              : selected === current ? (isZh ? "状态已同步，可续写" : "Story state synchronized, ready to continue")
              : (isZh ? "本章状态已同步" : "Chapter state synchronized")}
          </span>
        </div>
      )}
    </section>
  );
}
