import { describe, expect, it } from "vitest";
import { DEFAULT_READER_SIMULATOR_MODEL_OVERRIDE, resolveAgentModelOverride } from "../llm/model-override.js";
import { createLLMClient } from "../llm/provider.js";
import { PipelineRunner } from "../pipeline/runner.js";
import type { LLMConfig } from "../models/project.js";

const llm: LLMConfig = {
  provider: "openai",
  service: "custom:阿里云",
  configSource: "studio",
  baseUrl: "https://ws-plzmu33saeovo49i.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  apiKey: "aliyun-key",
  model: "deepseek-v4.1-flash-1017",
  apiFormat: "chat",
  stream: true,
  temperature: 0.7,
  thinkingBudget: 0,
  services: [
    { service: "deepseek", models: ["deepseek-flash"], apiFormat: "chat", stream: true },
    {
      service: "custom",
      name: "启德流",
      baseUrl: "https://756777.xyz",
      models: ["claude-opus-5-5", "claude-sonnet-5-5"],
      apiFormat: "anthropic",
      stream: true,
    },
    {
      service: "custom",
      name: "阿里云",
      baseUrl: "https://ws-plzmu33saeovo49i.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      models: ["deepseek-v4.1-flash-1017"],
      apiFormat: "chat",
      stream: true,
    },
  ],
};

describe("resolveAgentModelOverride", () => {
  it("routes chapter polish independently and inherits the reviser only when unset", () => {
    const base = { client: createLLMClient(llm), model: llm.model, projectRoot: "/tmp" };
    const reviser = { model: "repair", reasoningEffort: "low" as const };
    const inherited = new PipelineRunner({ ...base, modelOverrides: { reviser } });
    expect(inherited.createAgentContext("chapter-polisher")).toMatchObject({ model: "repair", client: { reasoningEffort: "low" } });
    const explicit = new PipelineRunner({ ...base, modelOverrides: {
      reviser, "chapter-polisher": { model: "editor", reasoningEffort: "high" },
    } });
    expect(explicit.createAgentContext("chapter-polisher")).toMatchObject({ model: "editor", client: { reasoningEffort: "high" } });
    expect(explicit.createAgentContext("reviser").model).toBe("repair");
    expect(new PipelineRunner(base).createAgentContext("chapter-polisher").model).toBe(llm.model);
  });

  it("applies xhigh reasoning to the writer while inheriting the active model and endpoint", () => {
    const activeModel = "gpt-6.2-sol";
    const defaultClient = createLLMClient({ ...llm, model: activeModel, baseUrl: "https://active.example.com/v1" });
    const runner = new PipelineRunner({
      client: defaultClient,
      model: activeModel,
      projectRoot: "/tmp",
      defaultLLMConfig: llm,
      modelOverrides: { writer: { reasoningEffort: "xhigh" } },
    });

    const writer = runner.createAgentContext("writer");
    expect(writer.model).toBe(activeModel);
    expect(writer.client._piModel?.baseUrl).toBe(defaultClient._piModel?.baseUrl);
    expect(writer.client.reasoningEffort).toBe("xhigh");
    expect(runner.createAgentContext("planner").client).toBe(defaultClient);
  });

  it("routes reader simulation to DeepSeek by default and honors an explicit project override", () => {
    expect(DEFAULT_READER_SIMULATOR_MODEL_OVERRIDE).toEqual({ service: "deepseek", model: "deepseek-flash" });
    const defaultClient = createLLMClient(llm);
    const defaultRunner = new PipelineRunner({ client: defaultClient, model: llm.model, projectRoot: "/tmp" });
    expect(defaultRunner.createAgentContext("reader-simulator").model).toBe("deepseek-flash");

    const overriddenRunner = new PipelineRunner({
      client: defaultClient,
      model: llm.model,
      projectRoot: "/tmp",
      defaultLLMConfig: llm,
      modelOverrides: { "reader-simulator": "reader-project-model" },
    });
    expect(overriddenRunner.createAgentContext("reader-simulator").model).toBe("reader-project-model");
  });

  it("reuses the default client when the model stays on the same endpoint", () => {
    const resolved = resolveAgentModelOverride({
      override: "deepseek-v4.1-flash-1017",
      llm,
      projectRoot: "/tmp",
      getApiKey: () => "unused",
    });
    expect(resolved).toEqual({ model: "deepseek-v4.1-flash-1017", reuseDefaultClient: true });
  });

  it("routes a catalog model onto its own service, format, and secret", () => {
    const resolved = resolveAgentModelOverride({
      override: "claude-opus-5-5",
      llm,
      projectRoot: "/tmp",
      getApiKey: (service) => service === "custom:启德流" ? "qide-key" : null,
    });
    expect(resolved.reuseDefaultClient).toBe(false);
    expect(resolved.model).toBe("claude-opus-5-5");
    expect(resolved.clientConfig).toMatchObject({
      service: "custom:启德流",
      baseUrl: "https://756777.xyz",
      apiFormat: "anthropic",
      apiKey: "qide-key",
      model: "claude-opus-5-5",
    });
    expect(resolved.cacheKey).toContain("claude-opus-5-5");
    expect(resolved.cacheKey).toContain("anthropic");
  });

  it("uses the selected service credentials even when both configurations share the endpoint and model", () => {
    const selectedService = "custom:备用账号";
    const resolved = resolveAgentModelOverride({
      override: { service: selectedService, model: llm.model },
      llm: {
        ...llm,
        services: [...(llm.services ?? []), {
          service: "custom", name: "备用账号", baseUrl: llm.baseUrl,
          models: [llm.model], apiFormat: "chat", stream: true,
        }],
      },
      projectRoot: "/tmp",
      getApiKey: (service) => service === selectedService ? "selected-key" : null,
    });
    expect(resolved.reuseDefaultClient).toBe(false);
    expect(resolved.clientConfig).toMatchObject({ service: selectedService, baseUrl: llm.baseUrl, apiKey: "selected-key", model: llm.model });
  });

  it("fails for a removed explicit configuration instead of taking a matching model's endpoint", () => {
    expect(() => resolveAgentModelOverride({
      override: { service: "custom:已移除", model: llm.model }, llm, projectRoot: "/tmp",
      getApiKey: () => "removed-key",
    })).toThrow(/custom:已移除/);
  });

  it("does not reuse a DeepSeek client for Sonnet on a different protocol", () => {
    const resolved = resolveAgentModelOverride({
      override: "claude-sonnet-5-5",
      llm,
      projectRoot: "/tmp",
      getApiKey: () => "qide-key",
    });
    expect(resolved.reuseDefaultClient).toBe(false);
    expect(resolved.clientConfig?.apiFormat).toBe("anthropic");
    expect(resolved.clientConfig?.baseUrl).toBe("https://756777.xyz");
  });

  it("honors an explicit service hint when the same model id exists twice", () => {
    const resolved = resolveAgentModelOverride({
      override: { model: "deepseek-flash", service: "deepseek" },
      llm,
      projectRoot: "/tmp",
      getApiKey: (service) => service === "deepseek" ? "official-ds" : null,
    });
    expect(resolved.reuseDefaultClient).toBe(false);
    expect(resolved.clientConfig).toMatchObject({
      service: "deepseek",
      apiKey: "official-ds",
      model: "deepseek-flash",
      apiFormat: "chat",
    });
    expect(resolved.clientConfig?.baseUrl).toContain("deepseek.com");
  });
});
