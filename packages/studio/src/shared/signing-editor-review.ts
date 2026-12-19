export const SIGNING_EDITOR_AGENT = "simulated-signing-editor";

export interface SigningEditorReviewChapterScope {
  readonly number: number;
  readonly title: string;
  readonly totalChars: number;
  readonly includedChars: number;
  readonly mode: "full" | "excerpt";
  readonly excerpt?: "start" | "start-end";
}

export interface SigningEditorReviewScope {
  readonly totalChapters: number;
  readonly focusChapterNumbers: readonly number[];
  readonly laterChapterNumbers: readonly number[];
  readonly omittedChapterNumbers: readonly number[];
  readonly truncated: boolean;
  readonly includedChars: number;
  readonly maxChars: number;
  readonly chapters: readonly SigningEditorReviewChapterScope[];
}

export interface SigningEditorReviewDimension {
  readonly key: string;
  readonly label: string;
  readonly status: "strong" | "ok" | "weak";
  readonly comment: string;
}

export interface SigningEditorReviewEvidence {
  readonly chapter: number;
  readonly chapterTitle: string;
  readonly quote: string;
  readonly comment: string;
  readonly verified: boolean;
}

export interface SigningEditorReviewFix {
  readonly priority: number;
  readonly title: string;
  readonly action: string;
}

export interface SigningEditorReviewModel {
  readonly name: string;
  readonly service?: string;
  readonly source: "override" | "default";
}

export interface SigningEditorReviewResult {
  readonly shouldSubmitNow: boolean;
  readonly summary: string;
  readonly reasons: readonly string[];
  readonly dimensions: readonly SigningEditorReviewDimension[];
  readonly evidence: readonly SigningEditorReviewEvidence[];
  readonly priorityFixes: readonly SigningEditorReviewFix[];
  readonly disclaimer: string;
  readonly model: SigningEditorReviewModel;
  readonly scope: SigningEditorReviewScope;
}

export interface SigningEditorReviewResponse {
  readonly bookId: string;
  readonly review: SigningEditorReviewResult;
}
