import {describe, it, expect} from "vitest";
import {expandFoundationVolumes,checkStandingRules} from "../agents/foundation-plan.js";
import {renderFoundationVolumes} from "../agents/architect-tool.js";
import {productionAuthority} from "../utils/production-authority.js";

const options: Parameters<typeof expandFoundationVolumes>[0] = {
  target:600, maxTokens:8192, language:"zh",
  volumes:[1,51,106,166,231,296,361,426,486,546].map((start,i,all)=>({
    title:"第"+(i+1)+"卷 · 开张"+i,sections:[{firstChapter:start,lastChapter:(all[i+1]??601)-1,direction:"打通渠道"+i}],
  })),
  arcs:async({first,last},validate)=>validate({arcs:Array.from({length:Math.ceil((last-first+1)/5)},(_,i)=>({
    firstChapter:first+i*5,lastChapter:Math.min(last,first+i*5+4),direction:"递交订单"+i,
  }))}),
  cards:async({first,last,previous},validate)=>{
    if(first>1)expect(previous.at(-1)?.lastChapter).toBe(first-1);
    expect(last-first).toBeLessThan(20);
    return validate({chapters:Array.from({length:last-first+1},(_,i)=>({
      chapter:first+i,title:"交付",action:"厂家发车。",outcome:"签收第"+(first+i)+"单。",
    }))});
  },
};
describe("staged foundation",()=>{
  it("covers 600 separate chapters across uneven volumes and small provider budgets",async()=>{
    const full=await expandFoundationVolumes({...options,maxTokens:2400});
    const text=renderFoundationVolumes(full,"zh");
    expect(text.match(/^### 第\d+章/gm)).toHaveLength(600);
    expect(text).toContain("## 第1卷 · 开张0");
    expect(text).toContain("签收第600单。");
    expect(full.map(v=>v.sections.length)).toEqual([50,55,60,65,65,65,65,60,60,55]);
  });
  it("rejects a single 50-chapter beat",async()=>{
    await expect(expandFoundationVolumes({...options,arcs:async()=>({arcs:options.volumes[0]!.sections})}))
      .rejects.toMatchObject({code:"FOUNDATION_OUTLINE_RANGE_INVALID"});
  });
  it.each(["missing","order","repeat","empty"])("rejects %s cards before publication",async fault=>{
    await expect(expandFoundationVolumes({...options,cards:async(w,validate)=>{
      const result=await options.cards(w,x=>x);
      if(w.first===21) {
        if(fault==="missing")result.chapters.pop();
        if(fault==="order")result.chapters.reverse();
        if(fault==="repeat")result.chapters[0]!.outcome="签收第20单。";
        if(fault==="empty")result.chapters[0]!.outcome="  ";
      }
      return validate(result);
    }})).rejects.toThrow(/FOUNDATION_/);
  });
  it("keeps the sample restriction but excludes the initialization instruction",()=>{
    const bookRules="试写不导入正文；本次不写新章。";
    expect(productionAuthority(bookRules)).toBe("试写不导入正文。");
    expect(productionAuthority("原文。本次只初始化书籍及创作底稿，不写新章。")).toBe("原文。");
    expect(()=>checkStandingRules({bookRules,bookRulesData:{prohibitions:[]}})).toThrow();
    expect(()=>checkStandingRules({bookRules:"",bookRulesData:{prohibitions:["不得挪动，不写新章，不导入试写"]}})).toThrow();
    expect(()=>checkStandingRules({bookRules:"不写新章节中的梦境。",bookRulesData:{prohibitions:[]}})).not.toThrow();
  });
});
