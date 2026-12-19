import { expect, test, type Page } from "@playwright/test";

const bookId = "editor-review-e2e";
const reviewUrl = `/api/v1/books/${bookId}/editor-review`;

const review = {
  shouldSubmitNow: false,
  summary: "开篇冲突抓人，但说明句和口语来回切换，配角说话不够像本人。建议先统一文风再投。",
  reasons: ["首章开得快，系统卖点明确。", "第2章起说明句偏多，代入感变弱。"],
  dimensions: [
    { key: "clarity", label: "表达清晰度", status: "ok", comment: "主事件能跟住。" },
    { key: "style_consistency", label: "文风统一", status: "weak", comment: "口语和说明文混用。" },
    { key: "immersion", label: "代入感", status: "ok", comment: "主角有压力。" },
    { key: "character_voice", label: "人物辨识", status: "weak", comment: "配角口吻相近。" },
    { key: "selling_point", label: "卖点", status: "strong", comment: "系统很快兑现。" },
    { key: "read_on", label: "追读动力", status: "ok", comment: "章末有悬念。" },
  ],
  evidence: [
    { chapter: 1, chapterTitle: "撞见妖鼠", quote: "一个月才挣三块下品灵石，跟这么大只耗子拼命？", comment: "人物处境一句话立住。", verified: true },
    { chapter: 2, chapterTitle: "清晨", quote: "他决定先盘点收益再作计较。", comment: "这句像说明文，偏离首章口吻。", verified: true },
  ],
  priorityFixes: [
    { priority: 1, title: "统一叙述口吻", action: "把第2章的说明句改成更口语的动作和想法。" },
    { priority: 2, title: "拉开配角对白", action: "给师姐和掌柜不同的用词习惯。" },
  ],
  disclaimer: "这是模拟签约编辑意见，仅供投稿前自查参考，不代表任何投稿平台，也不构成签约或过稿承诺。",
  model: { name: "editor-review-model", source: "override", service: "custom:编辑模型" },
  scope: {
    totalChapters: 5,
    focusChapterNumbers: [1, 2, 3],
    laterChapterNumbers: [4, 5],
    omittedChapterNumbers: [],
    truncated: true,
    includedChars: 18050,
    maxChars: 45600,
    chapters: [
      { number: 1, title: "撞见妖鼠", totalChars: 2500, includedChars: 2500, mode: "full" },
      { number: 2, title: "清晨", totalChars: 2400, includedChars: 2400, mode: "full" },
      { number: 3, title: "盘点", totalChars: 2300, includedChars: 2300, mode: "full" },
      { number: 4, title: "入门", totalChars: 2500, includedChars: 1500, mode: "excerpt", excerpt: "start" },
      { number: 5, title: "长老", totalChars: 2500, includedChars: 1500, mode: "excerpt", excerpt: "start" },
    ],
  },
};

async function mockDashboard(page: Page, options: { failFirst?: boolean; hold?: Promise<void> } = {}) {
  let calls = 0;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/v1/project") {
      return route.fulfill({ json: { language: "zh", languageExplicit: true } });
    }
    if (url.pathname === "/api/v1/books") {
      return route.fulfill({ json: { books: [{ id: bookId, title: "每天九选三", genre: "玄幻", status: "active", chaptersWritten: 5, language: "zh" }], incompleteWorkIds: [] } });
    }
    if (url.pathname === "/api/v1/works") return route.fulfill({ json: { works: [] } });
    if (url.pathname === "/api/v1/services") return route.fulfill({ json: { services: [] } });
    if (url.pathname === "/api/v1/services/config") return route.fulfill({ json: { services: [] } });
    if (url.pathname === "/api/v1/project/model-overrides") return route.fulfill({ json: { overrides: {} } });
    if (url.pathname === "/api/v1/project/default-model") return route.fulfill({ json: { service: "custom:Fixture", defaultModel: "fixture" } });
    if (url.pathname === "/api/v1/project/research-search") return route.fulfill({ json: { researchSearch: {} } });
    if (url.pathname === "/api/v1/project/notify") return route.fulfill({ json: { channels: [] } });
    if (url.pathname === "/api/v1/project/detection") return route.fulfill({ json: { detection: null } });
    if (url.pathname === "/api/v1/skills") return route.fulfill({ json: { skills: [] } });
    if (url.pathname.endsWith("/events")) return route.fulfill({ status: 404, json: { error: "no events" } });
    if (url.pathname === reviewUrl && route.request().method() === "POST") {
      calls += 1;
      if (options.hold && calls === 1) await options.hold;
      if (options.failFirst && calls === 1) {
        return route.fulfill({ status: 502, json: { error: { code: "EDITOR_REVIEW_MODEL_FAILED", message: "模型暂时不可用，请重试" } } });
      }
      return route.fulfill({ json: { bookId, review } });
    }
    return route.fulfill({ status: 404, json: { error: "not a fixture" } });
  });
  return { calls: () => calls, pageErrors };
}

test("runs a read-only simulated editor review from the books list with busy state and retry", async ({ page }) => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const fixture = await mockDashboard(page, { failFirst: true, hold });
  await page.goto("/#/");
  await expect(page.getByRole("main").getByRole("button", { name: "每天九选三", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "模拟签约编辑审稿" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("正在读取已保存正文并请模型审稿…")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "审稿中…" })).toBeDisabled();
  release();
  await expect(dialog.getByRole("alert")).toContainText("模型暂时不可用，请重试");
  await expect(dialog.getByRole("button", { name: "重试" })).toBeVisible();

  await dialog.getByRole("button", { name: "重试" }).click();
  await expect(dialog.getByText("建议先修改再投稿")).toBeVisible();
  await expect(dialog.getByText("独立路由")).toBeVisible();
  await expect(dialog.getByText("editor-review-model")).toBeVisible();
  await expect(dialog.getByText("一个月才挣三块下品灵石，跟这么大只耗子拼命？")).toBeVisible();
  await expect(dialog.getByText("统一叙述口吻")).toBeVisible();
  await expect(dialog.getByText("不代表任何投稿平台")).toBeVisible();
  await expect(dialog.getByText("第4章 入门")).toBeVisible();
  await expect(dialog.getByText("节选 · 1,500/2,500 字符").first()).toBeVisible();
  expect(fixture.calls()).toBe(2);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(fixture.pageErrors).toEqual([]);
});

test("shows the unverified quote warning and dimension statuses", async ({ page }) => {
  const fixture = await mockDashboard(page);
  const fakeReview = {
    ...review,
    evidence: [{ ...review.evidence[0]!, verified: false }],
  };
  await page.route(`**${reviewUrl}`, async (route) => {
    if (route.request().method() === "POST") return route.fulfill({ json: { bookId, review: fakeReview } });
    return route.fallback();
  });
  await page.goto("/#/");
  await page.getByRole("button", { name: "模拟签约编辑审稿" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("建议先修改再投稿")).toBeVisible();
  await expect(dialog.getByText("模型引文未在已保存正文中逐字匹配，请自行核对。")).toBeVisible();
  await expect(dialog.getByText("需加强")).toHaveCount(2);
  expect(fixture.pageErrors).toEqual([]);
});
