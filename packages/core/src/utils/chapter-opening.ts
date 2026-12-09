import { stripLeadingThinkBlock } from "../llm/think-tag-stripper.js";
import { chapterDocumentBody } from "./chapter-document.js";

/**
 * The first chapter's prose body, without the chapter heading or author notes.
 * Only the author-approved opening guard uses it, to compare the draft against
 * the prose the author explicitly approved.
 */
export function openingBody(content: string, language: "zh" | "en"): string {
  const text = stripLeadingThinkBlock(content).replace(/\r\n?/g, "\n").trim();
  return chapterDocumentBody(text, 1, "", language).trim();
}
