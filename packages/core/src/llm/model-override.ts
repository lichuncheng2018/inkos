import type { LLMApiFormat } from "./api-format.js";
import { impliedApiFormat } from "./api-format.js";
import { getServiceApiKeySync } from "./secrets.js";
import { resolveServicePreset } from "./service-presets.js";
import type { AgentLLMOverride, LLMConfig } from "../models/project.js";
import type { LLMClient } from "./provider.js";

export interface CatalogServiceEntry {
  readonly service: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly models?: readonly string[];
  readonly apiFormat?: LLMApiFormat;
  readonly stream?: boolean;
  readonly temperature?: number;
}

export interface ResolvedAgentOverride {
  readonly model: string;
  readonly reuseDefaultClient: boolean;
  readonly clientConfig?: LLMConfig;
  readonly cacheKey?: string;
}

export const DEFAULT_READER_SIMULATOR_MODEL_OVERRIDE: AgentLLMOverride = {
  service: "deepseek",
  model: "deepseek-flash",
};

export function catalogServiceKey(entry: Pick<CatalogServiceEntry, "service" | "name">): string {
  return entry.service === "custom" ? `custom:${entry.name ?? "Custom"}` : entry.service;
}

export function resolveAgentModelOverride(input: {
  readonly override: string | AgentLLMOverride;
  readonly llm?: LLMConfig;
  readonly defaultModel?: string;
  readonly projectRoot: string;
  readonly getApiKey?: (serviceKey: string) => string | null;
}): ResolvedAgentOverride {
  const { override, llm, projectRoot } = input;
  const objectOverride = typeof override === "object" ? override : undefined;
  const specifiedModel = typeof override === "string" ? override : override.model;
  const model = specifiedModel ?? input.defaultModel ?? llm?.model;
  if (!model) throw new Error("An agent override requires an active model.");
  const inheritRoute = !specifiedModel && !objectOverride?.service && !objectOverride?.baseUrl
    && !objectOverride?.apiFormat && !objectOverride?.provider && !objectOverride?.apiKeyEnv
    && objectOverride?.stream === undefined;
  if (!llm || inheritRoute) {
    return { model, reuseDefaultClient: true };
  }

  const entry = findCatalogEntry(llm, model, {
    service: objectOverride?.service,
    baseUrl: objectOverride?.baseUrl,
  });
  const serviceKey = objectOverride?.service
    ?? (entry ? catalogServiceKey(entry) : llm.service);
  const usesDefaultService = !objectOverride?.service || serviceKey === llm.service;
  const preset = resolveServicePreset(baseServiceId(serviceKey));
  const apiFormat = objectOverride?.apiFormat
    ?? entry?.apiFormat
    ?? impliedApiFormat(preset?.api)
    ?? llm.apiFormat
    ?? "chat";
  const stream = objectOverride?.stream ?? entry?.stream ?? llm.stream ?? true;
  const baseUrl = objectOverride?.baseUrl
    || entry?.baseUrl
    || preset?.baseUrl
    || (usesDefaultService ? llm.baseUrl : undefined);
  if (!baseUrl) throw new Error(`No endpoint is configured for model service "${serviceKey}".`);

  const useDefaultApiKey = usesDefaultService && sameLlmEndpoint(llm, { baseUrl, apiFormat, stream });
  const apiKey = resolveOverrideApiKey({
    override: objectOverride,
    serviceKey,
    llm,
    projectRoot,
    useDefaultApiKey,
    getApiKey: input.getApiKey,
  });

  if (useDefaultApiKey && !objectOverride?.apiKeyEnv && (!objectOverride?.provider || objectOverride.provider === llm.provider)) {
    return { model, reuseDefaultClient: true };
  }

  const provider = objectOverride?.provider
    ?? (serviceKey === "custom" || serviceKey.startsWith("custom:")
      ? "custom"
      : apiFormat === "anthropic" ? "anthropic" : "openai");
  const clientConfig: LLMConfig = {
    ...llm,
    provider,
    service: serviceKey,
    baseUrl,
    apiKey,
    model,
    apiFormat,
    stream,
    ...(entry?.temperature !== undefined ? { temperature: entry.temperature } : {}),
  };
  const apiKeySource = objectOverride?.apiKeyEnv
    ? `env:${objectOverride.apiKeyEnv}`
    : `service:${serviceKey}`;
  return {
    model,
    reuseDefaultClient: false,
    clientConfig,
    cacheKey: [provider, serviceKey, baseUrl, apiKeySource, `stream:${stream}`, `format:${apiFormat}`, model].join("|"),
  };
}

export function withAgentReasoningEffort(
  client: LLMClient,
  override: string | AgentLLMOverride,
): LLMClient {
  const effort = typeof override === "object" ? override.reasoningEffort : undefined;
  return effort ? { ...client, reasoningEffort: effort } : client;
}

function findCatalogEntry(
  llm: LLMConfig,
  model: string,
  hints: { readonly service?: string; readonly baseUrl?: string },
): CatalogServiceEntry | undefined {
  const services = catalogEntries(llm);
  if (hints.service) {
    return services.find((entry) => catalogServiceKey(entry) === hints.service)
      ?? services.find((entry) => entry.service === hints.service);
  }
  if (hints.baseUrl) {
    const byUrl = services.find((entry) => normalizeBaseUrl(entry.baseUrl ?? "") === normalizeBaseUrl(hints.baseUrl ?? ""));
    if (byUrl) return byUrl;
  }
  const needle = model.toLowerCase();
  const matches = services.filter((entry) =>
    (entry.models ?? []).some((id) => id.toLowerCase() === needle)
  );
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];
  return matches.find((entry) => catalogServiceKey(entry) === llm.service) ?? matches[0];
}

function catalogEntries(llm: LLMConfig): CatalogServiceEntry[] {
  return Array.isArray(llm.services) ? llm.services : [];
}

function baseServiceId(serviceKey: string): string {
  return serviceKey.startsWith("custom:") ? "custom" : serviceKey;
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function sameLlmEndpoint(
  llm: LLMConfig,
  target: { readonly baseUrl: string; readonly apiFormat: LLMApiFormat; readonly stream: boolean },
): boolean {
  const currentFormat = llm.apiFormat ?? "chat";
  const currentStream = llm.stream ?? true;
  return normalizeBaseUrl(llm.baseUrl) === normalizeBaseUrl(target.baseUrl)
    && currentFormat === target.apiFormat
    && currentStream === target.stream;
}

function resolveOverrideApiKey(input: {
  readonly override?: AgentLLMOverride;
  readonly serviceKey: string;
  readonly llm: LLMConfig;
  readonly projectRoot: string;
  readonly useDefaultApiKey: boolean;
  readonly getApiKey?: (serviceKey: string) => string | null;
}): string {
  if (input.override?.apiKeyEnv) {
    return process.env[input.override.apiKeyEnv] ?? "";
  }
  if (input.useDefaultApiKey) return input.llm.apiKey ?? "";
  const readKey = input.getApiKey ?? ((serviceKey: string) => getServiceApiKeySync(input.projectRoot, serviceKey));
  return readKey(input.serviceKey) ?? "";
}
