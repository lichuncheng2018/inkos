import type { ContextPackage } from "../models/input-governance.js";

type Entry = ContextPackage["selectedContext"][number];

// Match complete, verbatim prose lines only. Never collapse short dialogue,
// numbered evidence, structured tables or blocks of manuscript text.
export function dedupeLongformParagraphs(text: string, seen = new Set<string>()): string {
  return text.split("\n").filter(line => {
    const value = line.trim();
    if (value.length < 30 || /^(?:#{1,6}\s|\||\d+\t|[“「"]|(?:来源行|引用行|source lines?|cited at)[:：])/iu.test(value)) return true;
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  }).join("\n");
}

/** Operate on the selected projection, before wrapping it in labels or splitting
 * out the author prefix. Keep sources intact for provenance and citation. */
export function distinctLongformReferences() {
  const seen = new Set<string>();
  return (entry: Entry): Entry => {
    if (!entry.excerpt || !/^story\/(?:(?:author_intent|current_focus|book_rules|brief)\.md|outline\/(?:story_frame|volume_map)\.md)(?:#|$)/u.test(entry.source)) return entry;
    const excerpt = dedupeLongformParagraphs(entry.excerpt, seen);
    return excerpt === entry.excerpt ? entry : { ...entry, excerpt };
  };
}
