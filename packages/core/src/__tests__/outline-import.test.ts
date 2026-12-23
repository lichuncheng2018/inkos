import {mkdir,mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {it,expect} from "vitest";
import {createWorkManifest,loadWorkManifest,saveWorkManifest} from "../harness/work-store.js";
import {syncWorkSourceArtifacts} from "../harness/source-sync.js";
import {importBookOutline} from "../harness/outline-import.js";

it("imports a complete plan with its rules, retains the previous map and rejects stale edits",async()=>{
  const projectRoot=await mkdtemp(join(tmpdir(),"inkos-outline-"));
  const workId="example";
  const root=join(projectRoot,"works/example");
  try {
    await saveWorkManifest(projectRoot,createWorkManifest({id:workId,title:"Test",profileId:"longform-novel",language:"en"}));
    await mkdir(join(root,"source"),{recursive:true});
    const now=new Date().toISOString();
    const original=await syncWorkSourceArtifacts({projectRoot,workId,accept:true,writes:[
      {relativePath:"works/example/source/book.json",content:JSON.stringify({id:workId,title:"Test",genre:"other",status:"outlining",targetChapters:2,chapterWordCount:800,language:"en",createdAt:now,updatedAt:now})},
      ...["outline/volume_map.md","book_rules.md","book_rules.json","brief.md"].map(name=>({relativePath:"works/example/source/story/"+name,content:"old"})),
    ]});
    const expectedRevisions=Object.fromEntries(original.artifacts.map(a=>[a.revisions[0]!.path.replace("source/story/",""),a.currentRevisionId]));
    const chapters=[{chapter:1,title:"Open",action:"Mara looks down.",outcome:"She finds a key."},{chapter:2,title:"Close",action:"She unlocks the door.",outcome:"Her brother goes free."}];
    const input={expectedRevisions,volumes:[{title:"Lock",summary:"Breakout",chapters}],rules:{bookRules:"Keep the key.",bookRulesData:{version:"2",prohibitions:[],enableFullCastTracking:true,allowedDeviations:[]}}};
    await expect(importBookOutline(projectRoot,workId,{...input,expectedRevisions:{...expectedRevisions,"book_rules.json":"stale"}})).rejects.toMatchObject({code:"ARTIFACT_REVISION_CONFLICT"});
    expect(await readFile(join(root,"source/story/outline/volume_map.md"),"utf8")).toBe("old");
    await expect(importBookOutline(projectRoot,workId,{...input,volumes:[{...input.volumes[0],chapters:chapters.slice(1)}]})).rejects.toMatchObject({code:"FOUNDATION_CHAPTER_ORDER"});
    expect(await importBookOutline(projectRoot,workId,input)).toMatchObject({volumes:1,chapters:2});
    expect(await readFile(join(root,"source/story/outline/volume_map.md"),"utf8")).toContain("### Chapter 2 · Close");
    expect(await readFile(join(root,"source/story/brief.md"),"utf8")).toBe("old");
    const saved=await loadWorkManifest(projectRoot,workId);
    const previous=saved.artifacts.find(a=>a.revisions[0]!.path.endsWith("volume_map.md"))!.revisions[0]!;
    expect(await readFile(join(root,previous.snapshotPath!),"utf8")).toBe("old");
    await expect(importBookOutline(projectRoot,workId,input)).rejects.toMatchObject({code:"ARTIFACT_REVISION_CONFLICT"});
  } finally {await rm(projectRoot,{recursive:true,force:true});}
});
