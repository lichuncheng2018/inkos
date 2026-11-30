import { BaseAgent } from "./base.js";
import type { ChapterMemo, ContextPackage } from "../models/input-governance.js";
import { renderMemoAsNarrativeBlock, renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { numberReviewSource, type Observation } from "../models/observation.js";
import {loadWorkManifest} from '../harness/work-store.js';
import {readArtifactRevision} from '../harness/artifact-reader.js';
import {currentExecutionBaselineWork} from '../harness/execution-evidence.js';
import {chapterDocumentBody} from '../utils/chapter-document.js';
import {changedSourceRegion} from '../utils/source-text.js';
import {chapterReviewContentHash} from '../utils/chapter-review-hash.js';

export const PROCEDURE_DISPLACES_SCENE = "procedure-displaces-scene";
export const CHAPTER_PLAN_DEVIATION = "chapter-plan-deviation";

export interface AuditResult {
  readonly observations: ReadonlyArray<Observation>;
  readonly summary: string;
  readonly unavailable?: boolean;
  readonly reviewedContentHash?: string;
  readonly reviewedArtifact?: {workId:string;artifactId:string;revisionId:string};
  readonly tokenUsage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
}

export class ContinuityAuditor extends BaseAgent {
  get name(): string {
    return "continuity-auditor";
  }

  async auditChapter(
    _bookDir: string,
    chapterContent: string,
    chapterNumber: number,
    _genre: string | undefined,
    options: {
      readonly language: "zh" | "en";
      readonly contextPackage: ContextPackage;
      readonly temperature?: number;
      readonly chapterMemo?: ChapterMemo;
      readonly planOnly?: boolean;
      readonly priorFindings?: readonly Observation[];
    },
  ): Promise<AuditResult> {
    const isEnglish = options.language === "en";
    const reviewProtocol = isEnglish
      ? "Audit this chapter against the activated review Skill and supplied governed context. Identify each observation with a code, assessment and exact numbered source lines. Do not estimate length; the host computes it. Return a concise overall summary. An empty observations array is valid."
      : "按已激活的审稿 Skill 和权威上下文审查本章。为每条观察提交代码、判断以及所给编号原文中的确切证据行。不估算字数，字数由宿主计算。提交简短总结，observations 为空是合法结果。";
    const sceneReview = isEnglish
      ? `Read each exchange as a whole. If several lines or paragraphs enumerate procedures or background without changing anyone's choice, risk or next action, report a quality issue as ${PROCEDURE_DISPLACES_SCENE} and cite the continuous span in the current chapter. Identify the consequential fact or action to keep and what can be passed over. Do not flag a technical detail or figure that actually drives the decision.`
      : `把一场交涉连起来读。若连续多句或多段在逐项念流程、账目或设定，却没有改变谁的决定、风险或下一步行动，用 ${PROCEDURE_DISPLACES_SCENE} 报一条正文质量问题，引用当前章节里受影响的连续行。说清哪条事实或动作改变了局面、必须留下，哪些交代可以带过。不要因为出现技术细节或数字就报问题。`;
    const planSourceId = `chapter-${chapterNumber}-plan`;
    const planReview = isEnglish
      ? `Use ${planSourceId} as the approved scope of this chapter. Compare the draft against the memo's opening, required scenes, outcome and limits. Report ${CHAPTER_PLAN_DEVIATION} with assessment "issue" if it skips or replaces a required event or outcome, treats an unwritten prerequisite as already established, or adds a consequential plot event outside the assigned chapter scope. Foreshadowing, minor connective details and phrasing are allowed. Cite the applicable plan lines and the conflicting draft passage. When an event is missing, cite the nearest draft lines showing where it was skipped or replaced.`
      : `以 ${planSourceId} 为本章已确定的范围，核对开场、必写场景、章末结果和限制。漏写或替换必写事件或结果、把未写前置情节当作已经发生、增加超出本章范围并改变剧情状态的重要事件时，用 ${CHAPTER_PLAN_DEVIATION} 报 issue。合理伏笔、衔接细节和措辞差异可以保留。引用对应章纲行和冲突正文；若是漏写，引用可见跳过或替代发生的相邻正文行。`;
    const systemPrompt = [
      reviewProtocol,
      !options.planOnly && sceneReview,
      options.chapterMemo && planReview,
      options.planOnly && (isEnglish ? "Check only chapter plan compliance." : "此轮只核对正文是否符合章纲。"),
    ].filter(Boolean).join("\n\n");
    const primarySourceId = `chapter-${chapterNumber}`;
    const sources = new Map([[primarySourceId, chapterContent]]);
    if (options.chapterMemo) {
      const memo = renderMemoAsNarrativeBlock(options.chapterMemo, options.language);
      sources.set(planSourceId, [memo.task, memo.notes].filter(Boolean).join("\n\n"));
    }
    if (!options.planOnly) {
      sources.set("governed-context", renderNarrativeSelectedContext(
        options.contextPackage.selectedContext.filter((entry) => !options.chapterMemo || entry.source !== "runtime/chapter_memo"),
        options.language,
      ));
    }
    let reviewedArtifact:AuditResult['reviewedArtifact'];
    let comparison:{scope:'episode_start'|'parent_revision';sourceId:string;before:{revisionId:string;checksum:string};after:{revisionId:string;checksum:string};changedRegion:ReturnType<typeof changedSourceRegion>}|undefined;
    if(this.ctx.bookId && !options.planOnly){
      let work;
      try{work=await loadWorkManifest(this.ctx.projectRoot,this.ctx.bookId);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      const prefix=`source/chapters/${String(chapterNumber).padStart(4,'0')}_`;
      const artifact=work?.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId&&r.path.startsWith(prefix)&&r.path.endsWith('.md')));
      if(work&&artifact?.currentRevisionId){
        const current=await readArtifactRevision({projectRoot:this.ctx.projectRoot,workId:work.id,artifactId:artifact.id,revisionId:artifact.currentRevisionId});
        const body=(text:string)=>chapterDocumentBody(text,chapterNumber,'',options.language);
        // A draft audit must not claim the identity of a different persisted revision.
        if(body(current.bytes.toString('utf8'))===chapterContent){
          reviewedArtifact={workId:work.id,artifactId:artifact.id,revisionId:current.revision.id};
          const baseline=currentExecutionBaselineWork();
          const beforeId=baseline===undefined?current.revision.parentRevisionId:baseline?.id===work.id?baseline.artifacts.find(a=>a.id===artifact.id)?.currentRevisionId:undefined;
          if(beforeId){
            const before=await readArtifactRevision({projectRoot:this.ctx.projectRoot,workId:work.id,artifactId:artifact.id,revisionId:beforeId});
            const beforeText=body(before.bytes.toString('utf8'));
            const sourceId=beforeId===current.revision.id?primarySourceId:`${primarySourceId}@${beforeId}`;
            if(sourceId!==primarySourceId)sources.set(sourceId,beforeText);
            comparison={scope:baseline===undefined?'parent_revision':'episode_start',sourceId,before:{revisionId:beforeId,checksum:before.revision.checksum},after:{revisionId:current.revision.id,checksum:current.revision.checksum},changedRegion:changedSourceRegion(beforeText,chapterContent)};
          }
        }
      }
    }
    const prior = options.priorFindings ?? [];
    const requiredChecks = new Map(prior.map(finding => [finding.code, finding.reviewQuestion ?? finding.summary]));
    const userPrompt = JSON.stringify({ chapterNumber,comparison,
      ...(prior.length ? {previousFindings:prior.map(({code,summary,sourceRefs})=>({code,summary,sourceRefs}))} : {}), sources: [...sources].map(([sourceId, content]) => ({ sourceId, numberedLines: numberReviewSource(content) })) });

    const { result, usage } = await this.submitSourcedReview(
      [
        { role: "system", content: systemPrompt },
        ...(comparison?[{role:'system' as const,content:'Separately check the actual before/current changes against the author-authorized revision region. Classify verified changes outside that region as scope and cite both versions. Classify ordinary content findings as quality and tool/external-operation claims as execution. Missing comparison evidence is unavailable, not a scope violation. A narrow edit request does not narrow a separately requested whole-chapter review.'}]:[]),
        ...(prior.length ? [{role:"system" as const,content:"Use the supplied finding codes for the required checks. Cite the current chapter for each substantive disposition. Use unavailable when the current sources do not settle a check."}] : []),
        { role: "user", content: userPrompt },
      ],
      sources, {
        name: "submit_chapter_review",
        label: isEnglish ? "Submit chapter review" : "提交章节审稿",
        description: isEnglish
          ? "Submit evidence-backed observations only."
          : "只提交有证据的审稿观察。",
      },
      { temperature: options.temperature, maxTokens: Math.min(4096, this.ctx.client.defaults.maxTokens),categoryRequired:!!comparison,requiredChecks,
        validateObservations:observations=>{
          for(const finding of observations){
            if(requiredChecks.has(finding.code) && (finding.category==='scope'||finding.category==='execution'||
              (finding.assessment!=='unavailable' && !finding.sourceRefs.some(ref=>ref.sourceId===primarySourceId)))){
              throw Object.assign(new Error("Reassess this content finding using evidence from the current chapter or report that the evidence is unavailable."),
                {code:"CHAPTER_RECHECK_EVIDENCE_REQUIRED",findingCode:finding.code});
            }
          }
          for (const observation of observations.filter(item => item.code === CHAPTER_PLAN_DEVIATION && item.assessment === "issue")) {
            const ids = new Set(observation.sourceRefs.map(ref => ref.sourceId));
            if (!options.chapterMemo || !ids.has(planSourceId) || !ids.has(primarySourceId)) {
              throw Object.assign(new Error("Chapter plan deviations require citations to both the chapter plan and draft."), { code: "CHAPTER_PLAN_EVIDENCE_REQUIRED" });
            }
          }
          for(const observation of observations.filter(item=>item.category==='scope'&&item.assessment==='issue')){
            const ids=new Set(observation.sourceRefs.map(ref=>ref.sourceId));
            if(!comparison||comparison.before.revisionId===comparison.after.revisionId||!ids.has(comparison.sourceId)||!ids.has(primarySourceId))throw Object.assign(new Error('A scope violation requires distinct verified before/current sources and citations to both.'),{code:'REVIEW_SCOPE_EVIDENCE_REQUIRED'});
          }
        },
      },
    );
    const reviewedContentHash = chapterReviewContentHash(chapterContent,chapterNumber);
    return {
      observations: result.observations.map(observation => ({...observation,targetHash:reviewedContentHash})),
      summary: result.summary,
      tokenUsage: usage,
      reviewedContentHash,
      ...(reviewedArtifact?{reviewedArtifact}:{}),
    };
  }
}
