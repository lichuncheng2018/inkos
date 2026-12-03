import { useEffect, useState } from "react";
import { Loader2, PencilLine } from "lucide-react";
import { ApiResponseError, fetchJson, invalidateApiPaths } from "../hooks/use-api";
import { tr } from "../lib/app-language";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";

interface RevisionIssue {
  readonly id: string;
  readonly summary: string;
  readonly evidence: ReadonlyArray<string>;
  readonly executable?: boolean;
  readonly reason?: string;
}

interface RevisionIssues {
  readonly reviewedContentHash: string;
  readonly issues: ReadonlyArray<RevisionIssue>;
}

export function QuickChapterRevision({ bookId, chapterNumber, showChapterNumber = false, disabled = false }: {
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly showChapterNumber?: boolean;
  readonly disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<RevisionIssues | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const bookPath = `/books/${encodeURIComponent(bookId)}`;
  const chapterPath = `${bookPath}/chapters/${chapterNumber}`;

  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    setLoading(true);
    setReview(null);
    setSelected([]);
    void fetchJson<RevisionIssues>(`${chapterPath}/revision-issues`, { signal: request.signal })
      .then((issues) => {
        if (!request.signal.aborted) setReview(issues);
      })
      .catch((failure: unknown) => {
        if (!request.signal.aborted) {
          setError(failure instanceof Error ? failure.message : tr("加载审稿问题失败", "Couldn't load review issues"));
        }
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [chapterPath, open, refresh]);

  const submit = async () => {
    if (!review || selected.length === 0 || loading || submitting || disabled) return;
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const result = await fetchJson<{ changed: boolean }>(`${bookPath}/revise/${chapterNumber}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selection: { reviewedContentHash: review.reviewedContentHash, issueIds: selected },
        }),
      });
      setNotice(result.changed ? tr("已保存修订。", "Revision saved.") : tr("本次修订未改动正文。", "No changes to the chapter."));
      setReview(null);
      setSelected([]);
      setRefresh((value) => value + 1);
      invalidateApiPaths(["/api/v1/books", `/api/v1${bookPath}`, `/api/v1${chapterPath}`, `/api/v1${chapterPath}/workspace`]);
    } catch (failure) {
      if (failure instanceof ApiResponseError && failure.status === 409) {
        setReview(null);
        setSelected([]);
        setError(tr("正文或审稿意见已更新，请重新勾选。", "The chapter or review has changed. Select the issues again."));
        setRefresh((value) => value + 1);
      } else {
        setError(failure instanceof Error ? failure.message : tr("修订失败", "Revision failed"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => {
      if (submitting) return;
      if (nextOpen) {
        setLoading(true);
        setReview(null);
        setSelected([]);
        setNotice("");
        setError("");
      }
      setOpen(nextOpen);
    }}>
      <DialogTrigger disabled={disabled} render={<Button type="button" variant="outline" size="sm" />}>
        <PencilLine aria-hidden="true" />
        {showChapterNumber
          ? tr(`第 ${chapterNumber} 章快捷修订`, `Quick revision · Chapter ${chapterNumber}`)
          : tr("快捷修订", "Quick revision")}
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{tr(`第 ${chapterNumber} 章快捷修订`, `Quick revision · Chapter ${chapterNumber}`)}</DialogTitle>
          <DialogDescription>{tr("勾选要修订的审稿问题。", "Select the review issues to revise.")}</DialogDescription>
        </DialogHeader>
        {notice && <p className="text-sm text-emerald-700 dark:text-emerald-400" role="status">{notice}</p>}
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        {loading && (
          <p className="inline-flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {tr("正在加载审稿问题…", "Loading review issues…")}
          </p>
        )}
        {!loading && review?.issues.length === 0 && (
          <p className="text-sm text-muted-foreground">{tr("当前版本没有可快捷修订的审稿问题。", "No review issues are available for quick revision in this version.")}</p>
        )}
        {review && review.issues.length > 0 && (
          <fieldset disabled={submitting} className="max-h-[48dvh] min-w-0 space-y-2 overflow-y-auto pr-1">
            <legend className="sr-only">{tr("审稿问题", "Review issues")}</legend>
            {review.issues.map((issue) => (
              <label key={issue.id} className="grid grid-cols-[auto_1fr] items-start gap-2.5 rounded-lg border border-border/60 p-3 has-[:checked]:border-primary/45 has-[:checked]:bg-primary/5">
                <input
                  type="checkbox"
                  className="mt-1 size-4 accent-primary"
                  disabled={issue.executable === false}
                  checked={selected.includes(issue.id)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelected((ids) => checked ? [...ids, issue.id] : ids.filter((id) => id !== issue.id));
                  }}
                />
                <span className="min-w-0 break-words leading-relaxed">
                  <span>{issue.summary}</span>
                  {issue.evidence.map((quote, index) => (
                    <span key={index} className="mt-1 block whitespace-pre-wrap border-l-2 border-border pl-2 text-xs text-muted-foreground">{quote}</span>
                  ))}
                  {issue.reason && <span className="mt-1 block text-xs text-muted-foreground">{issue.reason}</span>}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={submitting}>
            {tr("关闭", "Close")}
          </Button>
          {!loading && !review && error && !submitting && (
            <Button type="button" variant="outline" onClick={() => { setError(""); setRefresh((value) => value + 1); }}>
              {tr("重新加载", "Reload")}
            </Button>
          )}
          <Button type="button" onClick={() => void submit()} disabled={!review || selected.length === 0 || loading || submitting || disabled}>
            {submitting && <Loader2 className="animate-spin" aria-hidden="true" />}
            {submitting ? tr("正在修订…", "Revising…") : tr(`修订所选（${selected.length}）`, `Revise selected (${selected.length})`)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
