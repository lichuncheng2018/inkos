import { describe, it, expect } from "vitest";
import { advertisedContextWindow, applyModelTokenLimits, isDeepSeekV4WireCompatId, lookupModel, listEnabledModels } from "../llm/providers/lookup.js";

describe("lookupModel", () => {
  describe("Layer 1（已知 provider 精确查）", () => {
    it("anthropic 下 claude-sonnet-4-6 命中 provider.models", () => {
      const hit = lookupModel("anthropic", "claude-sonnet-4-6");
      expect(hit).toBeDefined();
      expect(hit?.maxOutput).toBe(64_000);
      expect(hit?.contextWindowTokens).toBe(1_000_000);
    });

    it("openai 下 gpt-4o 命中", () => {
      const hit = lookupModel("openai", "gpt-4o");
      expect(hit).toBeDefined();
      expect(hit?.maxOutput).toBe(4096);
      expect(hit?.contextWindowTokens).toBe(128_000);
    });

    it("大小写不敏感", () => {
      const hit = lookupModel("anthropic", "CLAUDE-SONNET-4-6");
      expect(hit?.maxOutput).toBe(64_000);
    });
  });

  describe("Layer 2（全局扫按优先级）", () => {
    it("custom 下 gpt-4o 命中 openai provider", () => {
      const hit = lookupModel("custom", "gpt-4o");
      expect(hit?.maxOutput).toBe(4096);
    });

    it("custom 下 claude-sonnet-4-6 命中 anthropic provider", () => {
      const hit = lookupModel("custom", "claude-sonnet-4-6");
      expect(hit?.maxOutput).toBe(64_000);
    });

    it("未知 id 返回 undefined", () => {
      const hit = lookupModel("custom", "my-private-llm-does-not-exist");
      expect(hit).toBeUndefined();
    });

    it("百炼上的 DeepSeek V4.1 日期后缀吃到官方 V4 输出上限", () => {
      const flash = lookupModel("bailian", "deepseek-v4.1-flash");
      expect(flash?.maxOutput).toBe(393216);
      expect(flash?.contextWindowTokens).toBe(1_000_000);
      expect(lookupModel("bailian", "vanchin/deepseek-v4.1-flash-1017")?.maxOutput).toBe(393216);
      expect(lookupModel("custom", "deepseek-v4.1-pro")?.maxOutput).toBe(393216);
      expect(lookupModel("deepseek", "deepseek-flash")?.maxOutput).toBe(393216);
      expect(lookupModel("custom", "deepseek-flash")?.maxOutput).toBe(393216);
    });
  });

  describe("Layer 2 优先级排序（B 组之后会覆盖更多场景）", () => {
    it("当同 id 在多个 provider 都存在时按 PROVIDER_PRIORITY 排序", () => {
      const hit = lookupModel("custom", "deepseek-chat");
      expect(hit?.maxOutput).toBeGreaterThan(0);
    });
  });
});

describe("Layer 2 优先级（聚合入口精简后）", () => {
  it("deepseek/deepseek-r1-0528 命中保留的 OpenRouter provider", () => {
    const hit = lookupModel("custom", "deepseek/deepseek-r1-0528");
    expect(hit).toBeDefined();
    expect(hit?.maxOutput).toBe(4096);
  });

  it("OpenRouter 专属带后缀 id（:free）命中 openrouter provider", () => {
    const hit = lookupModel("custom", "meta-llama/llama-3.1-8b-instruct:free");
    expect(hit).toBeDefined();
    expect(hit?.maxOutput).toBe(4096);
  });

  it("已下架默认入口的 PPIO 不再参与 provider 精确查找", () => {
    const hit = lookupModel("ppio", "deepseek/deepseek-v3.2");
    expect(hit).toBeUndefined();
  });
});

describe("shared token floor", () => {
  it("floors every model uniformly regardless of model name", () => {
    expect(applyModelTokenLimits(4096, 128_000)).toEqual({
      maxTokens: 64_000,
      contextWindow: 1_000_000,
    });
    expect(applyModelTokenLimits(64_000, 1_000_000)).toEqual({
      maxTokens: 64_000,
      contextWindow: 1_000_000,
    });
    expect(applyModelTokenLimits(16_384, 0)).toEqual({
      maxTokens: 64_000,
      contextWindow: 1_000_000,
    });
  });

  it("keeps a card limit that already exceeds the shared runtime floors", () => {
    expect(applyModelTokenLimits(128_000, 2_000_000)).toEqual({
      maxTokens: 128_000,
      contextWindow: 2_000_000,
    });
    expect(applyModelTokenLimits(393_216, 1_000_000)).toEqual({
      maxTokens: 393_216,
      contextWindow: 1_000_000,
    });
  });

  it("floors the advertised context window at 1M without changing provider cards", () => {
    expect(advertisedContextWindow(undefined)).toBe(1_000_000);
    expect(advertisedContextWindow(0)).toBe(1_000_000);
    expect(advertisedContextWindow(Number.NaN)).toBe(1_000_000);
    expect(advertisedContextWindow(128_000)).toBe(1_000_000);
    expect(advertisedContextWindow(2_000_000)).toBe(2_000_000);
    expect(applyModelTokenLimits(4096, 32_768)).toEqual({
      maxTokens: 64_000,
      contextWindow: 1_000_000,
    });
    // Cards stay exactly as authored; only the runtime policy floors them.
    expect(lookupModel("openai", "gpt-4o")).toMatchObject({ maxOutput: 4096, contextWindowTokens: 128_000 });
    expect(lookupModel("deepseek", "deepseek-v4-pro")).toMatchObject({ maxOutput: 393_216 });
  });

  it("official flash aliases need V4 thinking/max_tokens wire compat", () => {
    expect(isDeepSeekV4WireCompatId("deepseek-flash")).toBe(true);
    expect(isDeepSeekV4WireCompatId("deepseek-v4-flash")).toBe(true);
    expect(isDeepSeekV4WireCompatId("deepseek-v4-pro")).toBe(true);
    expect(isDeepSeekV4WireCompatId("vanchin/deepseek-v4.1-flash-1017")).toBe(true);
    expect(isDeepSeekV4WireCompatId("deepseek-chat")).toBe(true);
    expect(isDeepSeekV4WireCompatId("deepseek-r1")).toBe(false);
  });
});

describe("listEnabledModels", () => {
  it("返回 provider 里 enabled !== false 的 models", () => {
    const models = listEnabledModels("anthropic");
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.enabled !== false)).toBe(true);
  });

  it("未知 service 返回空数组", () => {
    const models = listEnabledModels("nope");
    expect(models).toEqual([]);
  });
});
