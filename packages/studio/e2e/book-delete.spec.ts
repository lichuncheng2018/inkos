import { expect, test, type Page } from "@playwright/test";

const bookId = "delete-regression";
const bookTitle = "回归书稿";
const booksUrl = `/api/v1/books/${bookId}`;
const busyReason = "book has an active episode: ep-1";
const failureReason = "删除失败：磁盘写入失败";

type Entry = {
  readonly name: string;
  readonly hash: string;
  readonly firstFailure: { readonly status: number; readonly error: string };
  readonly openDelete: (page: Page) => Promise<void>;
};

const entries: ReadonlyArray<Entry> = [
  {
    name: "dashboard",
    hash: "#/",
    firstFailure: { status: 409, error: busyReason },
    openDelete: async (page) => {
      await page.getByRole("button", { name: "书籍操作" }).click();
      await page.getByRole("button", { name: "删除书籍" }).click();
    },
  },
  {
    name: "book settings",
    hash: `#/book/${bookId}/settings`,
    firstFailure: { status: 500, error: failureReason },
    openDelete: async (page) => {
      await page.getByRole("button", { name: "删除书籍" }).click();
    },
  },
];

async function mockApi(page: Page, firstFailure: { status: number; error: string }) {
  let deleted = false;
  let deleteAttempts = 0;
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();

    if (path === "/api/v1/project") {
      return route.fulfill({ json: { language: "zh", languageExplicit: true } });
    }
    if (path === "/api/v1/books" && method === "GET") {
      return route.fulfill({ json: { books: deleted ? [] : [{ id: bookId, title: bookTitle, genre: "玄幻", status: "active", chaptersWritten: 2, language: "zh" }] } });
    }
    if (path === booksUrl && method === "DELETE") {
      deleteAttempts += 1;
      if (deleteAttempts === 1) {
        return route.fulfill({ status: firstFailure.status, json: { error: firstFailure.error } });
      }
      deleted = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (path === booksUrl && method === "GET") {
      return route.fulfill({ json: {
        book: { id: bookId, title: bookTitle, genre: "玄幻", status: "active", chapterWordCount: 500, language: "zh" },
        chapters: [],
        nextChapter: 1,
      } });
    }
    if (path === "/api/v1/works") return route.fulfill({ json: { works: [] } });
    if (path === "/api/v1/services") return route.fulfill({ json: { services: [] } });
    if (path.endsWith("/events")) {
      return route.fulfill({ status: 404, json: { error: "no event stream" } });
    }
    return route.fulfill({ status: 404, json: { error: "not a fixture endpoint" } });
  });
}

for (const entry of entries) {
  test(`keeps the book when deletion from ${entry.name} fails, then succeeds on retry`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await mockApi(page, entry.firstFailure);
    await page.goto(`/${entry.hash}`);
    await expect(page.getByText(bookTitle).first()).toBeVisible();

    // 第一次删除：失败，书籍仍在，路由不变。
    await entry.openDelete(page);
    await page.getByRole("button", { name: "删除", exact: true }).click();
    const alert = page.getByRole("alert");
    await expect(alert).toBeVisible();
    if (entry.firstFailure.status === 409) {
      await expect(alert).toContainText("请先停止当前任务");
    } else {
      await expect(alert.locator("p").first()).toContainText("删除");
      await expect(alert).toContainText(failureReason);
    }
    await expect(page.getByText(bookTitle).first()).toBeVisible();
    expect(new URL(page.url()).hash).toBe(entry.hash);
    await page.getByRole("button", { name: "关闭提示" }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);

    // 第二次删除：成功，书库清空。
    await entry.openDelete(page);
    await page.getByRole("button", { name: "删除", exact: true }).click();
    const status = page.getByRole("status");
    await expect(status).toContainText(bookTitle);
    await expect(page.getByText("还没有书")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });
}
