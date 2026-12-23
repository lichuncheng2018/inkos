import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";
import {BookRulesSchema} from "../models/book-rules.js";
import {StateManager} from "../state/manager.js";
import {renderFoundationVolumes} from "../agents/architect-tool.js";
import {chapterSection,checkStandingRules,validateChapterCards} from "../agents/foundation-plan.js";
import {loadWorkManifest} from "./work-store.js";
import {syncWorkSourceArtifacts} from "./source-sync.js";

const text = z.string().trim().min(1);
const line = text.regex(/^[^\r\n]+$/u);
const outlineImport = z.object({
  expectedRevisions:z.record(text),
  volumes:z.array(z.object({
    title:line, summary:line,
    chapters:z.array(z.object({chapter:z.number().int().positive(),title:line,action:line,outcome:line}).strict()).min(1),
  }).strict()).min(1),
  rules:z.object({bookRules:text,bookRulesData:BookRulesSchema}).strict().optional(),
  authorIntent:text.optional(),
  brief:text.optional(),
  storyFrame:text.optional(),
}).strict();

/** Accept an already planned book through the same card checks and Markdown
 * renderer as the architect. Commit supporting changes with the map or none. */
export async function importBookOutline(projectRoot:string, workId:string, body:unknown) {
  const input = outlineImport.parse(body);
  const state = new StateManager(projectRoot);
  await state.loadBookConfig(workId);
  const release = await state.acquireBookLock(workId);
  try {
    const book = await state.loadBookConfig(workId);
    const work = await loadWorkManifest(projectRoot,workId);
    validateChapterCards({chapters:input.volumes.flatMap(v=>v.chapters)},1,book.targetChapters,new Map());
    const volumes = input.volumes.map(v=>({
      title:v.title,summary:v.summary,sections:v.chapters.map(card=>chapterSection(card,book.language)),
    }));
    const files:Record<string,string> = {"outline/volume_map.md":renderFoundationVolumes(volumes,book.language)};
    if (input.rules) {
      const rules = checkStandingRules(input.rules);
      files["book_rules.md"] = rules.bookRules;
      files["book_rules.json"] = JSON.stringify(rules.bookRulesData,null,2);
    }
    if (input.authorIntent) files["author_intent.md"] = input.authorIntent;
    if (input.brief) files["brief.md"] = input.brief;
    if (input.storyFrame) files["outline/story_frame.md"] = input.storyFrame;
    const writes = [];
    for (const [file,content] of Object.entries(files)) {
      const path = "source/story/"+file;
      const current = work.artifacts.flatMap(a=>a.revisions.filter(r=>r.id===a.currentRevisionId && r.path===path))[0];
      const relativePath = join("works",workId,path);
      if (!current || input.expectedRevisions[file]!==current.id ||
          current.checksum!=="sha256:"+createHash("sha256").update(await readFile(join(projectRoot,relativePath))).digest("hex")) {
        throw Object.assign(new Error("Check current revision of "+file),{code:"ARTIFACT_REVISION_CONFLICT"});
      }
      writes.push({relativePath,content:content+"\n"});
    }
    const result = await syncWorkSourceArtifacts({projectRoot,workId,accept:true,writes});
    return {volumes:volumes.length,chapters:book.targetChapters,updatedAt:result.updatedAt};
  } finally {
    await release();
  }
}
