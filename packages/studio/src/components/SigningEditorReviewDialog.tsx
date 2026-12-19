import { useEffect, useRef, useState } from "react";
import { AlertCircle, BookOpenCheck, Loader2, ShieldCheck, X } from "lucide-react";
import { ApiResponseError, fetchJson } from "../hooks/use-api";
import { tr } from "../lib/app-language";
import type { TFunction } from "../hooks/use-i18n";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";
import type {
  SigningEditorReviewEvidence,
  SigningEditorReviewResponse,
  SigningEditorReviewResult,
  SigningEditorReviewScope,
} from "../shared/signing-editor-review";

function formatRange(numbers: readonly number[], t: TFunction): string {
  if (numbers.length === 0) return tr("无", "None");
  const ranges: string[] = [];
  let start = numbers[0]!;
  let previous = start;
  for (const number of numbers.slice(1)) {
    if (number === previous + 1) {
      previous = number;
      continue;
    }
    ranges.push(start === previous ? String(start) : `${start}–${previous}`);
    start = number;
    previous = number;
  }
  ranges.push(start === previous ? String(start) : `${start}–${previous}`);
  return ranges.join(tr("、", ", "));
}

function scopeSummary(scope: SigningEditorReviewScope): string {
  const included = scope.chapters.length;
  return tr(
    `共 ${scope.totalChapters} 章；实际阅读 ${included} 章（${scope.includedChars.toLocaleString()} 字符）。`,
    `${scope.totalChapters} chapters total; read ${included} (${scope.includedChars.toLocaleString()} characters).`,
  );
}

function evidenceLabel(evidence: SigningEditorReviewEvidence): string {
  return tr(`第${evidence.chapter}章 · ${evidence.chapterTitle}`, `Chapter ${evidence.chapter} · ${evidence.chapterTitle}`);
}

function statusLabel(status: string, t: TFunction): string {
  if (status === "strong") return t("dash.editorReviewStatusStrong");
  if (status === "weak") return t("dash.editorReviewStatusWeak");
  return t("dash.editorReviewStatusOk");
}

function statusClass(status: string): string {
  if (status === "strong") return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25";
  if (status === "weak") return "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30";
  return "bg-secondary/70 text-muted-foreground border-border/60";
}

function scopeModeLabel(mode: "full" | "excerpt", t: TFunction): string {
  return mode === "full" ? t("dash.editorReviewFull") : t("dash.editorReviewExcerpt");
}

export function SigningEditorReviewDialog({ bookId, t, open, onOpenChange }: {
  readonly bookId: string;
  readonly t: TFunction;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [running, setRunning] = useState(false);
  const [review, setReview] = useState<SigningEditorReviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const requestIdRef = useRef(0);
  const startedRef = useRef(false);
  const targetBookIdRef = useRef(bookId);

  useEffect(() => {
    if (open) return;
    requestIdRef.current += 1;
    inFlightRef.current = false;
    startedRef.current = false;
    targetBookIdRef.current = bookId;
    setRunning(false);
    setReview(null);
    setError(null);
  }, [bookId, open]);

  const runReview = async (targetBookId: string, closeOnSuccess = false) => {
    if (!targetBookId || inFlightRef.current) return;
    targetBookIdRef.current = targetBookId;
    inFlightRef.current = true;
    startedRef.current = true;
    const requestId = ++requestIdRef.current;
    setRunning(true);
    setError(null);
    try {
      const response = await fetchJson<SigningEditorReviewResponse>(`/books/${encodeURIComponent(targetBookId)}/editor-review`, { method: "POST" });
      if (requestId !== requestIdRef.current) return;
      setReview(response.review);
      if (closeOnSuccess) onOpenChange(false);
    } catch (failure) {
      if (requestId !== requestIdRef.current) return;
      const message = failure instanceof ApiResponseError
        ? failure.message
        : failure instanceof Error && failure.message ? failure.message : t("dash.editorReviewFailure");
      setError(message || t("dash.editorReviewFailure"));
    } finally {
      if (requestId === requestIdRef.current) {
        setRunning(false);
        inFlightRef.current = false;
      }
    }
  };

  const start = () => {
    if (inFlightRef.current) return;
    if (bookId) {
      void runReview(bookId);
      return;
    }
    inFlightRef.current = true;
    startedRef.current = true;
    const requestId = requestIdRef.current = ++requestIdRef.current;
    setRunning(true);
    setReview(null);
    setError(null);
    void fetchJson<{ books: ReadonlyArray<{ readonly id: string }> }>("/books")
      .then((response) => {
        if (requestId !== requestIdRef.current) return;
        inFlightRef.current = false;
        const firstId = response.books[0]?.id;
        if (!firstId) {
          setRunning(false);
          setError(t("dash.editorReviewFailure"));
          return;
        }
        void runReview(firstId);
      })
      .catch(() => {
        if (requestId !== requestIdRef.current) return;
        inFlightRef.current = false;
        setRunning(false);
        setError(t("dash.editorReviewFailure"));
      });
  };

  const retry = () => {
    setReview(null);
    setError(null);
    if (bookId) void runReview(bookId);
    else start();
  };

  const close = () => {
    if (running) return;
    onOpenChange(false);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (running) return;
    onOpenChange(nextOpen);
  };

  useEffect(() => {
    if (!open) return;
    if (startedRef.current) return;
    startedRef.current = true;
    start();
  }, [bookId, open]);

  const busy = running;
  return (
        <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={false} className="max-h-[88dvh] overflow-y-auto p-5 sm:max-w-2xl">
        <button
          type="button"
          onClick={close}
          disabled={busy}
          aria-label={tr("关闭审稿结果", "Close review")}
          title={t("dash.editorReviewClose")}
          className="absolute top-3 right-3 grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <X size={16} />
        </button>

        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BookOpenCheck size={18} className="text-primary" />
            {t("dash.editorReview")}
          </DialogTitle>
          <DialogDescription>
            {tr("模拟签约编辑只读评估已保存的投稿正文，重点看开篇前三章，兼顾后续。不改稿、不改状态、不投稿。", "A simulated acquiring editor reads your saved submission prose, focusing on the opening three chapters and sampling later ones. No prose, status, or submission is changed.")}
          </DialogDescription>
        </DialogHeader>

        {busy && (
          <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-secondary/30 px-3 py-2.5 text-sm text-muted-foreground" role="status">
            <Loader2 size={16} className="animate-spin text-primary" />
            <span>{t("dash.editorReviewStarting")}</span>
          </div>
        )}

        {error && !busy && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive" role="alert">
            <span className="flex min-w-0 items-start gap-2">
              <AlertCircle size={16} className="mt-0.5 shrink-0" />
              <span className="break-words">{error}</span>
            </span>
            <Button type="button" variant="outline" size="sm" onClick={retry} className="shrink-0">
              {t("dash.editorReviewRetry")}
            </Button>
          </div>
        )}

        {!review && !busy && !error && (
          <div className="space-y-2 rounded-lg border border-border/60 bg-secondary/20 p-4 text-sm text-muted-foreground">
            <p>{tr("点击开始后，会读取这本书已保存的章节正文，并用当前配置的审稿模型生成建议。", "Start the review to read the saved chapter prose and generate advice with the configured review model.")}</p>
            <p className="text-xs">{t("dash.editorReviewRouteHint")}</p>
          </div>
        )}

        {review && !busy && (
          <div className="space-y-4" data-testid="signing-editor-review-report">
            <div className={`rounded-xl border p-4 ${review.shouldSubmitNow ? "border-emerald-500/30 bg-emerald-500/[0.06]" : "border-amber-500/35 bg-amber-500/[0.07]"}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{tr("投稿判断", "Submission call")}</div>
                  <div className="mt-1 text-lg font-bold">
                    {review.shouldSubmitNow ? t("dash.editorReviewSubmitYes") : t("dash.editorReviewSubmitNo")}
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/70 px-2.5 py-1 text-xs text-muted-foreground">
                  <ShieldCheck size={13} />
                  {review.model.source === "override" ? tr("独立路由", "Dedicated route") : t("dash.editorReviewDefaultModel")}
                </span>
              </div>
              <p className="mt-3 break-words text-sm leading-6">{review.summary}</p>
              {review.reasons.length > 0 && (
                <div className="mt-3">
                  <div className="text-xs font-semibold text-muted-foreground">{t("dash.editorReviewReasons")}</div>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6">
                    {review.reasons.map((reason, index) => <li key={index} className="break-words">{reason}</li>)}
                  </ul>
                </div>
              )}
            </div>

            <div className="grid gap-2 rounded-xl border border-border/60 bg-secondary/20 p-3 text-xs sm:grid-cols-2">
              <div>
                <span className="text-muted-foreground">{t("dash.editorReviewModel")}：</span>
                <span className="font-mono break-all">{review.model.name}</span>
                {review.model.service && <span className="ml-1 text-muted-foreground">（{review.model.service}）</span>}
              </div>
              <div className="sm:text-right">
                <span className="text-muted-foreground">{t("dash.editorReviewScope")}：</span>
                <span>{scopeSummary(review.scope)}</span>
              </div>
              <div className="break-words sm:col-span-2">
                {review.scope.truncated ? (
                  <span>{tr("为控制长度，部分章节只提供节选或抽样；未提供的内容未参与审稿。", "To control length, some chapters were supplied as excerpts or sampled; unsupplied content was not reviewed.")}</span>
                ) : (
                  <span>{tr("本次提供的章节均为全文。", "All included chapters were supplied in full.")}</span>
                )}
              </div>
              <div className="sm:col-span-2">
                <div className="grid gap-1 sm:grid-cols-2">
                  <span>{t("dash.editorReviewFocus")}：{formatRange(review.scope.focusChapterNumbers, t)}</span>
                  <span>{t("dash.editorReviewLater")}：{formatRange(review.scope.laterChapterNumbers, t)}</span>
                  {review.scope.omittedChapterNumbers.length > 0 && (
                    <span className="sm:col-span-2 text-amber-800 dark:text-amber-300">
                      {t("dash.editorReviewOmitted")}：{formatRange(review.scope.omittedChapterNumbers, t)}
                    </span>
                  )}
                </div>
                <div className="mt-2 max-h-28 space-y-1 overflow-y-auto rounded-lg border border-border/50 bg-background/60 p-2">
                  {review.scope.chapters.map((chapter) => (
                    <div key={chapter.number} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 break-words">第{chapter.number}章 {chapter.title}</span>
                      <span className="text-muted-foreground">
                        {scopeModeLabel(chapter.mode, t)} · {chapter.includedChars.toLocaleString()}/{chapter.totalChars.toLocaleString()} {tr("字符", "chars")}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <section>
              <h3 className="text-sm font-semibold">{t("dash.editorReviewDimensions")}</h3>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {review.dimensions.map((dimension) => (
                  <div key={dimension.key} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">{dimension.label}</span>
                      <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusClass(dimension.status)}`}>
                        {statusLabel(dimension.status, t)}
                      </span>
                    </div>
                    <p className="mt-1.5 break-words text-xs leading-5 text-muted-foreground">{dimension.comment}</p>
                  </div>
                ))}
              </div>
            </section>

            <section>
              <h3 className="text-sm font-semibold">{t("dash.editorReviewEvidence")}</h3>
              {review.evidence.length === 0 ? (
                <p className="mt-2 text-xs text-muted-foreground">{t("dash.editorReviewNoEvidence")}</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {review.evidence.map((evidence, index) => (
                    <blockquote key={index} className="rounded-lg border border-border/60 border-l-4 border-l-primary/50 bg-secondary/15 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{evidenceLabel(evidence)}</span>
                        {!evidence.verified && (
                          <span className="rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-800 dark:text-amber-300">
                            {t("dash.editorReviewEvidenceUnverified")}
                          </span>
                        )}
                      </div>
                      <p className="mt-2 whitespace-pre-wrap break-words font-serif text-sm leading-6">“{evidence.quote}”</p>
                      {evidence.comment && <p className="mt-1.5 break-words text-xs leading-5 text-muted-foreground">{evidence.comment}</p>}
                    </blockquote>
                  ))}
                </div>
              )}
            </section>

            <section>
              <h3 className="text-sm font-semibold">{t("dash.editorReviewFixes")}</h3>
              {review.priorityFixes.length === 0 ? (
                <p className="mt-2 text-xs text-muted-foreground">{tr("本次没有给出优先修改建议。", "No priority fixes were returned.")}</p>
              ) : (
                <ol className="mt-2 space-y-2">
                  {review.priorityFixes.map((fix) => (
                    <li key={fix.priority} className="rounded-lg border border-border/60 p-3">
                      <div className="text-sm font-medium">{fix.priority}. {fix.title}</div>
                      <p className="mt-1 break-words text-xs leading-5 text-muted-foreground">{fix.action}</p>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            <div className="flex items-start gap-2 rounded-lg border border-border/60 bg-secondary/30 px-3 py-2.5 text-xs leading-5 text-muted-foreground">
              <AlertCircle size={14} className="mt-0.5 shrink-0" />
              <span>{review.disclaimer}</span>
            </div>
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 border-t border-border/50 pt-3 sm:flex-row sm:justify-between">
          <span className="text-xs text-muted-foreground">{t("dash.editorReviewRouteHint")}</span>
          <div className="flex shrink-0 justify-end gap-2">
            {!busy && (
              <Button type="button" variant="outline" onClick={close}>
                {t("dash.editorReviewClose")}
              </Button>
            )}
            {!busy && !error && (
              <Button type="button" onClick={review ? retry : start}>
                {review ? t("dash.editorReviewRetry") : t("dash.editorReviewRun")}
              </Button>
            )}
            {busy && (
              <Button type="button" disabled>
                <Loader2 size={14} className="animate-spin" />
                {t("dash.editorReviewRunning")}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
