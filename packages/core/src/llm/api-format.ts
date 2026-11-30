import type { Api } from "@mariozechner/pi-ai";
import type { ReasoningEffort } from "../models/project.js";
import { isDeepSeekV4WireCompatId } from "./providers/lookup.js";

export const LLM_API_FORMATS = ["chat", "responses", "anthropic"] as const;

export type LLMApiFormat = typeof LLM_API_FORMATS[number];

export function isLLMApiFormat(value: unknown): value is LLMApiFormat {
  return typeof value === "string" && (LLM_API_FORMATS as readonly string[]).includes(value);
}

export function toPiApi(format: LLMApiFormat): Api {
  if (format === "anthropic") return "anthropic-messages";
  if (format === "responses") return "openai-responses";
  return "openai-completions";
}

export function impliedApiFormat(presetApi: string | undefined): LLMApiFormat {
  if (presetApi === "anthropic-messages") return "anthropic";
  if (presetApi === "openai-responses") return "responses";
  return "chat";
}

export function applyReasoningEffort(
  payload: unknown,
  format: LLMApiFormat,
  model: string,
  effort: ReasoningEffort | undefined,
): unknown {
  if (!effort || !payload || typeof payload !== "object") return payload;

  const body = { ...(payload as Record<string, unknown>) };
  if (isDeepSeekV4WireCompatId(model)) {
    if (format === "responses") delete body.thinking;
    else body.thinking = { type: "enabled" };
  }
  if (format !== "anthropic" && /(?:^|\/)(?:gpt-[56](?:[.:-]|$)|o[134](?:-|$))/i.test(model)) {
    delete body.temperature;
    if (format === "chat" && body.max_tokens !== undefined) {
      body.max_completion_tokens ??= body.max_tokens;
      delete body.max_tokens;
    }
  }
  if (format === "chat") return { ...body, reasoning_effort: effort };

  const key = format === "responses" ? "reasoning" : "output_config";
  const settings = body[key];
  return { ...body, [key]: { ...(settings && typeof settings === "object" ? settings : {}), effort } };
}

export function resolveTransportApi(
  service: string,
  apiFormat: LLMApiFormat | undefined,
  presetApi: string | undefined,
): Api {
  const custom = service === "custom" || service.startsWith("custom:");
  if (custom) return toPiApi(apiFormat ?? "chat");
  if (apiFormat && apiFormat !== impliedApiFormat(presetApi)) return toPiApi(apiFormat);
  return (presetApi ?? "openai-completions") as Api;
}
