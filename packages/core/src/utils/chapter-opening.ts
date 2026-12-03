import { createHash } from "node:crypto";
import { stripLeadingThinkBlock } from "../llm/think-tag-stripper.js";
import { chapterDocumentBody } from "./chapter-document.js";

export const OPENING_MAX_CHARACTERS = 500;

export function openingBody(content: string, language: "zh" | "en"): string {
  const text = stripLeadingThinkBlock(content).replace(/\r\n?/g, "\n").trim();
  return chapterDocumentBody(text, 1, "", language).trim();
}

export function openingCharacterCount(content: string, language: "zh" | "en"): number {
  return Array.from(openingBody(content, language).replace(/\s/gu, "")).length;
}

export function chapterOpeningExcerpt(content: string, language: "zh" | "en"): string {
  const body = openingBody(content, language);
  let length = 0;
  let end = 0;
  for (const character of body) {
    end += character.length;
    if (!/\s/u.test(character) && ++length === OPENING_MAX_CHARACTERS) break;
  }
  return body.slice(0, end);
}

export function chapterOpeningHash(content: string, language: "zh" | "en"): string {
  return `sha256:${createHash("sha256").update(chapterOpeningExcerpt(content, language)).digest("hex")}`;
}
