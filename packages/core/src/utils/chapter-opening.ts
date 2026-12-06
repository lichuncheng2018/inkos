import { createHash } from "node:crypto";
import { stripLeadingThinkBlock } from "../llm/think-tag-stripper.js";
import { chapterDocumentBody } from "./chapter-document.js";

/**
 * The first chapter's prose body, without the chapter heading or author notes.
 * Chapter one is reviewed as a complete chapter, so no character limit applies.
 */
export function openingBody(content: string, language: "zh" | "en"): string {
  const text = stripLeadingThinkBlock(content).replace(/\r\n?/g, "\n").trim();
  return chapterDocumentBody(text, 1, "", language).trim();
}

/** Identifies the reviewed first-chapter prose so a review is only reused for unchanged text. */
export function chapterOpeningHash(content: string, language: "zh" | "en"): string {
  return `sha256:${createHash("sha256").update(openingBody(content, language)).digest("hex")}`;
}
