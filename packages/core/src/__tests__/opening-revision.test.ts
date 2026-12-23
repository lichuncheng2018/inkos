import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { importOpeningRevision } from "../harness/opening-revision.js";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { loadRuntimeStateSnapshot, loadRuntimeStateSnapshotAtChapter } from "../state/runtime-state-store.js";
import { readProductionPlan } from "../pipeline/production-plan.js";
import { listChapterVersions } from "../state/chapter-workspace.js";

it("replaces only the sole chapter, resets its review and binds the new state to the exact replacement", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "inkos-opening-"));
  const workId = "example";
  const dir = join(projectRoot, "works", workId, "source");
  try {
    await saveWorkManifest(projectRoot, createWorkManifest({id:workId,title:"Test",profileId:"longform-novel",language:"zh"}));
    await mkdir(dir, {recursive: true});
    const now = new Date().toISOString();
    const files: Record<string, string> = {
      "book.json": JSON.stringify({id:workId,title:"Test",genre:"other",status:"active",targetChapters:2,
        chapterWordCount:2000, maxChapterLength:2500, language:"zh",createdAt:now,updatedAt:now}),
      "chapters/index.json": JSON.stringify([{number:1,title:"钥匙",createdAt:now,updatedAt:now,observations:[],
        wordCount:3, provenance:"generated", reviewedContentHash:"old"}]),
      "chapters/0001_钥匙.md":"# 第1章 钥匙\n\n旧稿。",
      "brief.md":"old",
    };
    for (const name of ["brief.md","author_intent.md","outline/story_frame.md","outline/volume_map.md","current_focus.md",
      "book_rules.md","book_rules.json","snapshots/1/production_plan.json","runtime/chapter-0001.reader.json"])
      files["story/"+name] = "old";
    for (const prefix of ["story/", "story/snapshots/0/", "story/snapshots/1/"]) {
      files[prefix+"state/manifest.json"] = JSON.stringify({schemaVersion:2,language:"zh",lastAppliedChapter:0,projectionVersion:1});
      files[prefix+"state/hooks.json"] = '{"hooks":[]}';
      files[prefix+"state/current_state.json"] = '{"chapter":0,"facts":[]}';
      files[prefix+"state/chapter_summaries.json"] = '{"rows":[]}';
      for (const file of ["pending_hooks.md","current_state.md","chapter_summaries.md"]) files[prefix+file] = "old";
    }
    const work = await syncWorkSourceArtifacts({projectRoot,workId,accept:true,
      writes:Object.entries(files).map(([path,content]) => ({relativePath:"works/example/source/"+path,content}))});
    const content = "她拿到了钥匙。";
    const input = {
      expectedUpdatedAt:work.updatedAt,content,goal:"取得钥匙",premise:"钥匙",authorIntent:"找人",focus:"开门",
      storyFrame:"找人",volumeMap:"去开门",bookRules:"门锁着",roles:[],
      bookRulesData:{version:"2",prohibitions:[],enableFullCastTracking:true,allowedDeviations:[]},
      summary:{chapter:1,title:"钥匙",characters:"她",events:content,stateChanges:"有了钥匙",hookActivity:"",mood:"",chapterType:""},
      facts:[{subject:"她",predicate:"持有",object:"钥匙"}], initialHooks:[], advancedHooks:[],
      completed:[{event:"得手",quote:content}],nextChapter:"开门",remainingStage:"找到人",
    };
    await expect(importOpeningRevision(projectRoot,workId,{...input,content:content.repeat(500)}))
      .rejects.toMatchObject({code:"CHAPTER_LENGTH_OUT_OF_RANGE"});
    await expect(importOpeningRevision(projectRoot,workId,{...input,content:"别的故事。"}))
      .rejects.toMatchObject({code:"FOUNDATION_OPENING_INVALID"});
    expect(await readFile(join(dir,"brief.md"),"utf8")).toBe("old");
    await importOpeningRevision(projectRoot,workId,input);
    expect(await listChapterVersions(dir,1)).toHaveLength(1);
    const [chapter] = JSON.parse(await readFile(join(dir,"chapters/index.json"),"utf8"));
    expect(chapter.provenance).toBe("edited");
    expect(chapter.reviewedContentHash).toBeUndefined();
    const state = await loadRuntimeStateSnapshot(dir);
    expect(state).toEqual(await loadRuntimeStateSnapshotAtChapter({bookDir:dir,chapterNumber:1,language:"zh"}));
    expect((await readProductionPlan(dir,1,state))?.excerpt).toContain("开门");
    await expect(importOpeningRevision(projectRoot,workId,input)).rejects.toMatchObject({code:"ARTIFACT_REVISION_CONFLICT"});
    await writeFile(join(dir,"chapters/0002_后续.md"),"后续");
    const {updatedAt} = JSON.parse(await readFile(join(dir,"../work.json"),"utf8"));
    await expect(importOpeningRevision(projectRoot,workId,{...input,expectedUpdatedAt:updatedAt}))
      .rejects.toMatchObject({code:"ARTIFACT_REVISION_CONFLICT"});
  } finally { await rm(projectRoot,{recursive:true,force:true}); }
});
