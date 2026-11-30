import { describe, expect, it } from "vitest";
import { applyReasoningEffort, impliedApiFormat, resolveTransportApi } from "../llm/api-format.js";

describe("resolveTransportApi", () => {
  it("honors Chat Completions on a built-in Anthropic preset", () => {
    expect(resolveTransportApi("bailian", "chat", "anthropic-messages")).toBe("openai-completions");
  });

  it("keeps the built-in Anthropic preset when the UI protocol is unset or matches", () => {
    expect(resolveTransportApi("bailian", undefined, "anthropic-messages")).toBe("anthropic-messages");
    expect(resolveTransportApi("bailian", "anthropic", "anthropic-messages")).toBe("anthropic-messages");
  });

  it("does not replace Google's native transport with the Chat Completions UI default", () => {
    expect(resolveTransportApi("google", "chat", "google-generative-ai")).toBe("google-generative-ai");
    expect(impliedApiFormat("google-generative-ai")).toBe("chat");
  });

  it("honors named custom service protocols, including Anthropic Messages", () => {
    expect(resolveTransportApi("custom:百炼 Chat Completions", "chat", undefined)).toBe("openai-completions");
    expect(resolveTransportApi("custom:启德流", "anthropic", undefined)).toBe("anthropic-messages");
  });
});

describe("explicit reasoning effort on the wire", () => {
  it("keeps the request unchanged at the default and enables thinking when a DeepSeek level is picked", () => {
    const payload = { thinking: { type: "disabled" }, temperature: 0.7 };
    expect(applyReasoningEffort(payload, "chat", "deepseek-v4.1-flash", undefined)).toBe(payload);
    expect(applyReasoningEffort(payload, "chat", "deepseek-v4.1-flash", "high")).toEqual({
      thinking: { type: "enabled" }, temperature: 0.7, reasoning_effort: "high",
    });
  });

  it("uses the selected transport's field and preserves other settings in it", () => {
    expect(applyReasoningEffort({ reasoning: { summary: "auto" }, temperature: 0.7 }, "responses", "gpt-6.2-sol", "xhigh"))
      .toEqual({ reasoning: { summary: "auto", effort: "xhigh" } });
    expect(applyReasoningEffort({ output_config: { format: { type: "json_schema" } } }, "anthropic", "claude-sonnet-5", "medium"))
      .toEqual({ output_config: { format: { type: "json_schema" }, effort: "medium" } });
  });
});
