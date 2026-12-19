import { useEffect, useRef, useState } from "react";
import { Bell, Bot, ChevronDown, FolderUp, MessageSquare, Radar, Search, Settings2, Plus, Trash2 } from "lucide-react";
import type { ReasoningEffort } from "@actalk/inkos-core";
import { fetchJson, postApi, putApi, useApi } from "../hooks/use-api";
import { usePreferencesStore } from "../store/preferences";
import type { Theme } from "../hooks/use-theme";
import type { TFunction } from "../hooks/use-i18n";
import { useColors } from "../hooks/use-colors";
import { CHAPTER_LOCAL_WRITE_AGENT } from "../shared/chapter-local-write";
import { SIGNING_EDITOR_AGENT } from "../shared/signing-editor-review";
import {
  buildDetectionConfig,
  buildModelOverrides,
  buildNotifyChannel,
  changeOverrideService,
  DEFAULT_DETECTION,
  detectionDraftFromConfig,
  notifyDraftFromChannel,
  NOTIFY_TYPES,
  overrideDraftFromConfig,
  REASONING_EFFORTS,
  type DetectionDraft,
  type NotifyChannelDraft,
  type NotifyType,
  type OverrideRow,
} from "./project-settings-model";
import {
  serializeSkillFolder,
  type StudioSkill,
} from "./skill-ui-state";

interface Nav {
  toDashboard: () => void;
  toServices: () => void;
}

type NoticeTone = "success" | "error" | "info";

interface SkillsResponse {
  readonly skills: ReadonlyArray<StudioSkill>;
  readonly diagnostics?: ReadonlyArray<{ readonly path?: string; readonly message?: string }>;
}

interface ConfiguredService {
  readonly service: string;
  readonly name?: string;
  readonly models?: ReadonlyArray<string>;
}

interface ResearchSearchDraft {
  readonly enabled: boolean;
  readonly provider: "tavily" | "custom";
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly apiKeyEnv: string;
}

const DEFAULT_RESEARCH_SEARCH: ResearchSearchDraft = {
  enabled: false,
  provider: "tavily",
  baseUrl: "",
  apiKey: "",
  apiKeyEnv: "TAVILY_API_KEY",
};

const MODEL_ROUTE_AGENTS = [
  ["writer", "写手"],
  ["auditor", "审稿员"],
  ["reviser", "修订员"],
  ["chapter-polisher", "整章精修"],
  [CHAPTER_LOCAL_WRITE_AGENT, "局部编写"],
  [SIGNING_EDITOR_AGENT, "模拟签约编辑审稿"],
  ["chapter-plan-reviewer", "章策读者审查"],
  ["reader-simulator", "读者模拟器"],
  ["architect", "设定架构师"],
  ["radar", "市场雷达"],
  ["chapter-analyzer", "章节分析器"],
  ["planner", "规划师"],
  ["composer", "上下文整理"],
  ["state-validator", "状态校验员"],
  ["stateValidator", "状态校验员"],
  ["fanfic-canon-importer", "原作设定导入"],
  ["forecast", "剧情预测"],
  ["film-authoring", "影视创作"],
  ["short-outline", "短篇大纲"],
  ["short-writer", "短篇写手"],
  ["short-draft-review", "短篇审稿"],
  ["short-package", "短篇包装"],
  ["short-reviser", "短篇修订"],
  ["script-creation", "剧本创作"],
  ["storyboard-creation", "分镜创作"],
  ["interactive-film-creation", "互动影游创作"],
  ["play", "互动叙事"],
  ["translation", "翻译"],
] as const;

// Smooth open/close via grid-template-rows (same trick as the sidebar).
function Collapse({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <div className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
      <div className="overflow-hidden">{children}</div>
    </div>
  );
}

function SettingsCard({
  title,
  description,
  icon,
  children,
}: {
  title: string;
  description: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-border/50 bg-card/70 p-5 shadow-sm space-y-4">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 rounded-xl bg-primary/10 p-2 text-primary">{icon}</div>
        <div>
          <h2 className="text-base font-bold">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground leading-relaxed">{description}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

const fieldClass = "w-full rounded-lg border border-border bg-secondary/30 px-3 py-2 text-sm outline-none focus:border-primary/50";
const routeColumnsClass = "@min-[48rem]:grid-cols-[minmax(0,1.15fr)_minmax(0,0.9fr)_minmax(0,1.35fr)_minmax(8.5rem,0.65fr)_2.25rem]";
const routeFieldClass = "h-9 w-full min-w-0 rounded-md border border-border/65 bg-background/60 px-2.5 text-sm outline-none transition-colors hover:border-border focus:border-primary/60 focus:ring-2 focus:ring-primary/15";
const MANUAL_MODEL_OPTION = ":manual-model";

const REASONING_EFFORT_LABEL_KEYS = {
  low: "settings.reasoningEffortLow",
  medium: "settings.reasoningEffortMedium",
  high: "settings.reasoningEffortHigh",
  xhigh: "settings.reasoningEffortXhigh",
} as const satisfies Record<(typeof REASONING_EFFORTS)[number], string>;

function ReasoningEffortSelect({ value, onChange, disabled, t }: {
  value: ReasoningEffort | undefined;
  onChange: (effort: ReasoningEffort | undefined) => void;
  disabled: boolean;
  t: TFunction;
}) {
  return (
    <label className="col-span-2 flex min-w-0 items-center gap-2 @min-[48rem]:col-span-1">
      <span className="shrink-0 text-xs text-muted-foreground @min-[48rem]:sr-only">{t("settings.reasoningEffort")}</span>
      <span className="relative min-w-0 flex-1">
        <select
          value={value ?? ""}
          onChange={(e) => onChange(REASONING_EFFORTS.find((effort) => effort === e.target.value))}
          disabled={disabled}
          aria-label={t("settings.reasoningEffort")}
          className={`${routeFieldClass} appearance-none pr-8 text-ellipsis disabled:opacity-50`}
        >
          <option value="">{t("settings.reasoningEffortDefault")}</option>
          {REASONING_EFFORTS.map((effort) => (
            <option key={effort} value={effort}>{t(REASONING_EFFORT_LABEL_KEYS[effort])}</option>
          ))}
        </select>
        <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted-foreground" />
      </span>
    </label>
  );
}

export function ProjectSettings({ nav, theme, t }: { nav: Nav; theme: Theme; t: TFunction }) {
  const c = useColors(theme);
  const isZh = t("nav.connected") === "\u5DF2\u8FDE\u63A5";
  const { data: overridesData, refetch: refetchOverrides } = useApi<{ overrides: Record<string, unknown> }>("/project/model-overrides");
  const { data: serviceConfigData, refetch: refetchServiceConfig } = useApi<{ services: ReadonlyArray<ConfiguredService> }>("/services/config");
  const { data: defaultModelData, refetch: refetchDefaultModel } = useApi<{ service: string | null; defaultModel: string | null }>("/project/default-model");
  const { data: researchSearchData, refetch: refetchResearchSearch } = useApi<{ researchSearch: Partial<ResearchSearchDraft> }>("/project/research-search");
  const { data: notifyData, refetch: refetchNotify } = useApi<{ channels: unknown[] }>("/project/notify");
  const { data: detectionData, refetch: refetchDetection } = useApi<{ detection: unknown | null }>("/project/detection");
  const { data: skillsData, refetch: refetchSkills } = useApi<SkillsResponse>("/skills");
  const [defaultService, setDefaultService] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [manualDefaultModel, setManualDefaultModel] = useState(false);
  const [researchSearch, setResearchSearch] = useState<ResearchSearchDraft>({ ...DEFAULT_RESEARCH_SEARCH });
  const [overrideRows, setOverrideRows] = useState<OverrideRow[]>([]);
  const selectedAgents = new Set(overrideRows.map(row => row.agent));
  const [notifyChannels, setNotifyChannels] = useState<NotifyChannelDraft[]>([]);
  const [det, setDet] = useState<DetectionDraft>({ ...DEFAULT_DETECTION });
  const [notice, setNotice] = useState<{ tone: NoticeTone; message: string } | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const skillFolderInputRef = useRef<HTMLInputElement>(null);
  const toolDetailsDefaultOpen = usePreferencesStore((s) => s.toolDetailsDefaultOpen);
  const setToolDetailsDefaultOpen = usePreferencesStore((s) => s.setToolDetailsDefaultOpen);
  const skills = skillsData?.skills ?? [];
  const routeServices = (serviceConfigData?.services ?? []).map((entry) => ({
    id: entry.service === "custom" ? `custom:${entry.name ?? "Custom"}` : entry.service,
    label: entry.name ?? (entry.service === "custom" ? "Custom" : entry.service),
    models: entry.models ?? [],
  }));
  const defaultServiceConfig = routeServices.find((service) => service.id === defaultService);
  const defaultModelOptions = defaultServiceConfig?.models ?? [];

  useEffect(() => {
    if (!overridesData) return;
    setOverrideRows(Object.entries(overridesData.overrides ?? {}).map(([agent, value]) => overrideDraftFromConfig(agent, value)));
  }, [overridesData]);

  useEffect(() => {
    if (!defaultModelData) return;
    setDefaultService(defaultModelData.service ?? "");
    setDefaultModel(defaultModelData.defaultModel ?? "");
    setManualDefaultModel(false);
  }, [defaultModelData]);

  useEffect(() => {
    if (!researchSearchData) return;
    const raw = researchSearchData.researchSearch ?? {};
    setResearchSearch({
      ...DEFAULT_RESEARCH_SEARCH,
      ...raw,
      provider: raw.provider === "custom" ? "custom" : "tavily",
      baseUrl: raw.baseUrl ?? "",
      apiKey: raw.apiKey ?? "",
      apiKeyEnv: raw.apiKeyEnv ?? "TAVILY_API_KEY",
    });
  }, [researchSearchData]);

  useEffect(() => {
    if (!notifyData) return;
    setNotifyChannels((notifyData.channels ?? []).map(notifyDraftFromChannel));
  }, [notifyData]);

  useEffect(() => {
    if (!detectionData) return;
    setDet(detectionDraftFromConfig(detectionData.detection));
  }, [detectionData]);

  const runSave = async (key: string, work: () => Promise<void>, success: string) => {
    setSaving(key);
    setNotice(null);
    try {
      await work();
      setNotice({ tone: "success", message: success });
    } catch (e) {
      setNotice({ tone: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(null);
    }
  };

  const importSkillFolder = async (files: FileList | null) => {
    if (!files?.length) return;
    await runSave("skill-import", async () => {
      const serialized = await serializeSkillFolder(files);
      await postApi("/skills/import", { files: serialized });
      await refetchSkills();
    }, isZh ? "Skill 文件夹已导入" : "Skill folder imported");
  };

  const updateChannel = (index: number, patch: Partial<NotifyChannelDraft>) => {
    setNotifyChannels((prev) => prev.map((ch, i) => (i === index ? { ...ch, ...patch } : ch)));
  };

  return (
    <div className="space-y-8">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <button onClick={nav.toDashboard} className={c.link}>{t("bread.home")}</button>
        <span className="text-border">/</span>
        <span>{t("settings.title")}</span>
      </div>

      <div className="space-y-2">
        <h1 className="font-serif text-3xl flex items-center gap-3">
          <Settings2 size={28} className="text-primary" />
          {t("settings.title")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("settings.subtitle")}</p>
      </div>

      {notice && (
        <div
          className={`rounded-xl px-4 py-3 text-sm ${
            notice.tone === "error"
              ? "bg-destructive/10 text-destructive"
              : notice.tone === "info"
                ? "bg-secondary text-muted-foreground"
                : "bg-emerald-500/10 text-emerald-600"
          }`}
        >
          {notice.message}
        </div>
      )}

      {/* Chat UI preferences — applied immediately, persisted in this browser's localStorage */}
      <SettingsCard title={t("settings.chatUi")} description={t("settings.chatUiHint")} icon={<MessageSquare size={18} />}>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={toolDetailsDefaultOpen}
            onChange={(e) => setToolDetailsDefaultOpen(e.target.checked)}
          />
          {t("settings.toolDetailsDefaultOpen")}
        </label>
        <p className="text-xs text-muted-foreground">{t("settings.toolDetailsDefaultOpenHint")}</p>
      </SettingsCard>

      <details className="group rounded-2xl border border-border/50 bg-card/70 p-5 shadow-sm">
        <summary className="flex cursor-pointer list-none items-start gap-3 [&::-webkit-details-marker]:hidden">
          <span className="mt-0.5 rounded-xl bg-primary/10 p-2 text-primary"><Bot size={18} aria-hidden="true" /></span>
          <span className="flex-1">
            <span className="block text-base font-bold">Agent Skills</span>
            <span className="mt-1 block text-sm leading-relaxed text-muted-foreground">
              {isZh ? "导入标准 SKILL.md 专业能力包。Chat 可以按意图自主使用，也可以在输入框用 + 号强制启用。" : "Import standard SKILL.md expertise packages. Chat can choose a skill from intent, or you can force one from the + menu."}
            </span>
          </span>
          <ChevronDown size={16} aria-hidden="true" className="mt-1 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
        </summary>
        <div className="mt-4 space-y-3">
          {skillsData?.diagnostics?.length ? (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              <div className="font-semibold">{isZh ? "部分外部 Skill 未加载" : "Some external skills were not loaded"}</div>
              {skillsData.diagnostics.slice(0, 8).map((item, index) => (
                <div key={`${item.path ?? "skill"}-${index}`} className="mt-1 break-all">
                  {item.path ? `${item.path}: ` : ""}{item.message ?? (isZh ? "格式无效" : "Invalid format")}
                </div>
              ))}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 bg-secondary/20 p-3">
            <div>
              <div className="text-sm font-semibold">{isZh ? "导入外部 Skill" : "Import external skill"}</div>
              <p className="mt-1 text-xs text-muted-foreground">
                {isZh
                  ? "兼容 AgentSkills / OpenClaw：选择包含 SKILL.md 的完整文件夹，静态参考资料会一并导入；脚本不会自动执行。"
                  : "AgentSkills / OpenClaw compatible: select a complete folder containing SKILL.md. Static references are imported; scripts are never auto-executed."}
              </p>
            </div>
            <button
              type="button"
              onClick={() => skillFolderInputRef.current?.click()}
              disabled={saving === "skill-import"}
              className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-sm font-semibold text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary disabled:opacity-40"
            >
              <FolderUp size={16} />
              {saving === "skill-import"
                ? (isZh ? "导入中..." : "Importing...")
                : (isZh ? "选择 Skill 文件夹" : "Choose skill folder")}
            </button>
            <input
              ref={skillFolderInputRef}
              type="file"
              multiple
              className="hidden"
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              onChange={(event) => {
                void importSkillFolder(event.currentTarget.files);
                event.currentTarget.value = "";
              }}
            />
          </div>
          {skills.length === 0 ? (
            <p className="text-xs text-muted-foreground italic">{isZh ? "还没有 Skill。" : "No skills yet."}</p>
          ) : (
            <div className="grid gap-2 md:grid-cols-2">
              {skills.map((skill) => (
                <div key={skill.id} className="rounded-xl border border-border/60 bg-secondary/20 p-3">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <div className="truncate text-sm font-semibold">{skill.name}</div>
                        <span className="rounded-full bg-background px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                          {skill.source ?? "skill"}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground/70">@{skill.id}</div>
                      <p className="mt-1 text-xs leading-5 text-muted-foreground">{skill.description || (isZh ? "无说明" : "No description")}</p>
                    </div>
                    {skill.editable ? (
                      <button
                        type="button"
                        onClick={() => runSave(`delete-skill:${skill.id}`, async () => {
                          await fetchJson(`/skills/${encodeURIComponent(skill.id)}`, { method: "DELETE" });
                          await refetchSkills();
                        }, isZh ? "Skill 已删除" : "Skill deleted")}
                        className="shrink-0 rounded-lg p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
                        aria-label={isZh ? `删除 ${skill.name}` : `Delete ${skill.name}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </details>

      {/* Model routing — per-agent model overrides */}
      <SettingsCard title={t("settings.modelOverrides")} description={t("settings.modelOverridesHint")} icon={<Bot size={18} />}>
        {overrideRows.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border/60 px-3 py-4 text-xs text-muted-foreground">{t("settings.noOverrides")}</p>
        ) : (
          <div className="@container rounded-xl border border-border/60 scheme-light dark:scheme-dark">
            <div aria-hidden="true" className={`${routeColumnsClass} hidden gap-x-3 rounded-t-xl border-b border-border/60 bg-secondary/40 px-4 py-2.5 text-xs font-medium text-muted-foreground @min-[48rem]:grid`}>
              <span className="px-2.5">Agent</span>
              <span className="px-2.5">{t("settings.routeServiceLabel")}</span>
              <span className="px-2.5">{t("settings.modelId")}</span>
              <span className="px-2.5">{t("settings.reasoningEffort")}</span>
            </div>
            <ul role="list" className="divide-y divide-border/50">
              {overrideRows.map((row, i) => {
                const agentEntry = MODEL_ROUTE_AGENTS.find(([agent]) => agent === row.agent);
                const agentLabel = isZh ? agentEntry?.[1] : undefined;
                const selectedService = routeServices.find((service) => service.id === row.service);
                const models = selectedService?.models ?? [];
                const modelListId = `agent-route-models-${i}`;
                return (
                  <li key={i} className={`${routeColumnsClass} grid grid-cols-[minmax(0,1fr)_2.25rem] items-center gap-x-3 gap-y-2 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-secondary/20`}>
                    <div className="relative flex min-h-9 min-w-0 items-center gap-2 rounded-md px-2.5 py-0.5 transition-colors hover:bg-secondary/50 focus-within:ring-2 focus-within:ring-primary/30">
                      <div aria-hidden="true" className="pointer-events-none min-w-0 flex-1 wrap-anywhere">
                        <div className={`text-sm/5 ${row.agent ? "font-medium" : "text-muted-foreground"}`}>
                          {agentLabel ?? (row.agent || t("settings.agentName"))}
                        </div>
                        {agentLabel && <div className="font-mono text-xs/4 text-muted-foreground">{row.agent}</div>}
                      </div>
                      <ChevronDown size={14} aria-hidden="true" className="pointer-events-none shrink-0 text-muted-foreground" />
                      <select
                        value={row.agent}
                        onChange={(e) => {
                          const agent = e.target.value;
                          setOverrideRows((prev) => prev.map((r, j) => (j === i ? { ...r, agent } : r)));
                        }}
                        aria-label={t("settings.agentName")}
                        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                      >
                        <option value="">{t("settings.agentName")}</option>
                        {row.agent && !agentEntry && <option value={row.agent}>{row.agent}</option>}
                        {MODEL_ROUTE_AGENTS.map(([agent, zhLabel]) => (
                          <option key={agent} value={agent} disabled={agent !== row.agent && selectedAgents.has(agent)}>
                            {agent}（{agent === CHAPTER_LOCAL_WRITE_AGENT ? t("reader.localWrite")
                            : !isZh && agent === SIGNING_EDITOR_AGENT ? "Simulated signing editor review"
                            : !isZh && agent === "chapter-polisher" ? "Editorial polish" : zhLabel}）
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="relative col-span-2 min-w-0 @min-[48rem]:col-span-1">
                      <select
                        value={row.service}
                        onChange={(e) => {
                          const service = e.target.value;
                          setOverrideRows((prev) => prev.map((r, j) => (j === i ? changeOverrideService(r, service) : r)));
                        }}
                        aria-label={t("settings.routeService")}
                        title={selectedService?.label ?? (row.service || t("settings.autoService"))}
                        className={`${routeFieldClass} appearance-none pr-8 text-ellipsis`}
                      >
                        <option value="">{t("settings.autoService")}</option>
                        {row.service && !selectedService && <option value={row.service}>{row.service}</option>}
                        {routeServices.map((service) => <option key={service.id} value={service.id}>{service.label}</option>)}
                      </select>
                      <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted-foreground" />
                    </div>
                    <div className="col-span-2 min-w-0 @min-[48rem]:col-span-1">
                      <input
                        value={row.model}
                        onChange={(e) => setOverrideRows((prev) => prev.map((r, j) => (j === i ? { ...r, model: e.target.value } : r)))}
                        aria-label={t("settings.modelId")}
                        title={row.model || undefined}
                        list={models.length ? modelListId : undefined}
                        placeholder={row.agent === "chapter-plan-reviewer" && !row.model.trim()
                          ? (isZh ? "未单独设置时继承读者模拟器" : "Inherits reader-simulator when unset")
                          : row.agent === "chapter-polisher" && !row.model.trim() && !row.reasoningEffort
                          ? (isZh ? "未单独设置时继承修订员" : "Inherits reviser when unset")
                          : t("settings.modelId")}
                        className={`${routeFieldClass} font-mono text-ellipsis`}
                      />
                    </div>
                    <ReasoningEffortSelect
                      value={row.reasoningEffort}
                      onChange={(reasoningEffort) => setOverrideRows((prev) => prev.map((r, j) => (j === i ? { ...r, reasoningEffort } : r)))}
                      disabled={saving === "overrides"}
                      t={t}
                    />
                    {models.length > 0 && <datalist id={modelListId}>{models.map((model) => <option key={model} value={model} />)}</datalist>}
                    <button
                      type="button"
                      onClick={() => setOverrideRows((prev) => prev.filter((_, j) => j !== i))}
                      className="col-start-2 row-start-1 grid size-9 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive @min-[48rem]:col-start-5"
                      aria-label={t("settings.removeOverride")}
                      title={t("settings.removeOverride")}
                    >
                      <Trash2 size={15} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => setOverrideRows((prev) => [...prev, { agent: "", service: "", model: "" }])}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium ${c.btnSecondary}`}
          >
            <Plus size={14} /> {t("settings.addOverride")}
          </button>
          <button
            onClick={() => runSave("overrides", async () => {
              await putApi("/project/model-overrides", { overrides: buildModelOverrides(overrideRows) });
              await refetchOverrides();
            }, t("settings.saved"))}
            disabled={saving === "overrides"}
            className={`rounded-lg px-4 py-2 text-sm font-bold ${c.btnPrimary} disabled:opacity-40`}
          >
            {saving === "overrides" ? t("config.saving") : t("config.save")}
          </button>
          <button onClick={nav.toServices} className={`rounded-lg px-4 py-2 text-sm font-bold ${c.btnSecondary}`}>
            {t("settings.openModelConfig")}
          </button>
        </div>
        <div className="rounded-xl border border-border/60 bg-secondary/20 p-3 space-y-2">
          <div>
            <div className="text-sm font-semibold">{t("settings.globalDefaultModel")}</div>
            <p className="mt-1 text-xs text-muted-foreground">{t("settings.globalDefaultModelHint")}</p>
          </div>
          <div className="grid items-start gap-2 md:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)_auto]">
            {routeServices.length > 0 ? (
              <select
                value={defaultService}
                onChange={(e) => {
                  const service = e.target.value;
                  const models = routeServices.find((entry) => entry.id === service)?.models ?? [];
                  setDefaultService(service);
                  setDefaultModel((model) => models.includes(model) ? model : "");
                  setManualDefaultModel(false);
                }}
                aria-label={t("settings.routeService")}
                className={`${fieldClass} min-w-0`}
              >
                <option value="" disabled>{t("settings.routeService")}</option>
                {defaultService && !defaultServiceConfig && <option value={defaultService}>{defaultService}</option>}
                {routeServices.map((service) => <option key={service.id} value={service.id}>{service.label}</option>)}
              </select>
            ) : (
              <input
                value={defaultService}
                onChange={(e) => setDefaultService(e.target.value)}
                placeholder={t("settings.serviceId")}
                className={`${fieldClass} font-mono`}
              />
            )}
            <div className="min-w-0 space-y-2">
              {defaultModelOptions.length > 0 && (
                <select
                  value={manualDefaultModel ? MANUAL_MODEL_OPTION : defaultModel}
                  onChange={(e) => {
                    const model = e.target.value;
                    setManualDefaultModel(model === MANUAL_MODEL_OPTION);
                    if (model !== MANUAL_MODEL_OPTION) setDefaultModel(model);
                  }}
                  aria-label={t("settings.selectModel")}
                  className={`${fieldClass} min-w-0`}
                >
                  <option value="" disabled>{t("settings.selectModel")}</option>
                  {defaultModel && !manualDefaultModel && !defaultModelOptions.includes(defaultModel) && (
                    <option value={defaultModel}>{defaultModel}</option>
                  )}
                  {defaultModelOptions.map((model) => <option key={model} value={model}>{model}</option>)}
                  <option value={MANUAL_MODEL_OPTION}>{t("settings.manualModel")}</option>
                </select>
              )}
              {(manualDefaultModel || defaultModelOptions.length === 0) && (
                <input
                  value={defaultModel}
                  onChange={(e) => setDefaultModel(e.target.value)}
                  placeholder={t("settings.modelId")}
                  className={`${fieldClass} font-mono`}
                />
              )}
            </div>
            <button
              onClick={() => runSave("default-model", async () => {
                await putApi("/project/default-model", {
                  service: defaultService.trim() || undefined,
                  defaultModel: defaultModel.trim(),
                });
                await Promise.all([refetchDefaultModel(), refetchServiceConfig()]);
              }, t("settings.saved"))}
              disabled={saving === "default-model" || !defaultModel.trim()}
              className={`rounded-lg px-4 py-2 text-sm font-bold ${c.btnPrimary} disabled:opacity-40`}
            >
              {saving === "default-model" ? t("config.saving") : t("config.save")}
            </button>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        title={isZh ? "联网研究搜索服务" : "Research Search Provider"}
        description={isZh ? "给 research_web 配置外部搜索 API。未配置时仍可用服务器环境变量 TAVILY_API_KEY 作为兜底。" : "Configure the external search API used by research_web. If unset, the server may still use TAVILY_API_KEY as a fallback."}
        icon={<Search size={18} />}
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={researchSearch.enabled}
            onChange={(e) => setResearchSearch((prev) => ({ ...prev, enabled: e.target.checked }))}
          />
          {isZh ? "启用项目级搜索配置" : "Enable project-level search config"}
        </label>
        <Collapse open={researchSearch.enabled}>
          <div className="grid gap-2 pt-1 md:grid-cols-2">
            <label className="space-y-1 text-xs text-muted-foreground">
              <span>{isZh ? "搜索服务" : "Provider"}</span>
              <select
                value={researchSearch.provider}
                onChange={(e) => setResearchSearch((prev) => ({ ...prev, provider: e.target.value === "custom" ? "custom" : "tavily" }))}
                className={fieldClass}
              >
                <option value="tavily">Tavily</option>
                <option value="custom">Custom / Tavily-compatible</option>
              </select>
            </label>
            <label className="space-y-1 text-xs text-muted-foreground">
              <span>{isZh ? "API Key 环境变量名" : "API key env var"}</span>
              <input
                value={researchSearch.apiKeyEnv}
                onChange={(e) => setResearchSearch((prev) => ({ ...prev, apiKeyEnv: e.target.value }))}
                placeholder="TAVILY_API_KEY"
                className={`${fieldClass} font-mono`}
              />
            </label>
            <label className="space-y-1 text-xs text-muted-foreground md:col-span-2">
              <span>{isZh ? "Base URL（可选，自定义兼容端点）" : "Base URL (optional custom compatible endpoint)"}</span>
              <input
                value={researchSearch.baseUrl}
                onChange={(e) => setResearchSearch((prev) => ({ ...prev, baseUrl: e.target.value }))}
                placeholder="https://api.tavily.com/search"
                className={`${fieldClass} font-mono`}
              />
            </label>
            <label className="space-y-1 text-xs text-muted-foreground md:col-span-2">
              <span>{isZh ? "API Key（可选；留空则读环境变量）" : "API key (optional; leave blank to use env var)"}</span>
              <input
                value={researchSearch.apiKey}
                onChange={(e) => setResearchSearch((prev) => ({ ...prev, apiKey: e.target.value }))}
                type="password"
                placeholder={isZh ? "可直接填 key，或只填环境变量名" : "Paste key, or use env var only"}
                className={`${fieldClass} font-mono`}
              />
            </label>
          </div>
        </Collapse>
        <button
          onClick={() => runSave("research-search", async () => {
            const next = {
              enabled: researchSearch.enabled,
              provider: researchSearch.provider,
              ...(researchSearch.baseUrl.trim() ? { baseUrl: researchSearch.baseUrl.trim() } : {}),
              ...(researchSearch.apiKey.trim() ? { apiKey: researchSearch.apiKey.trim() } : {}),
              ...(researchSearch.apiKeyEnv.trim() ? { apiKeyEnv: researchSearch.apiKeyEnv.trim() } : {}),
            };
            await putApi("/project/research-search", { researchSearch: next });
            await refetchResearchSearch();
          }, t("settings.saved"))}
          disabled={saving === "research-search"}
          className={`rounded-lg px-4 py-2 text-sm font-bold ${c.btnPrimary} disabled:opacity-40`}
        >
          {saving === "research-search" ? t("config.saving") : t("config.save")}
        </button>
      </SettingsCard>

      {/* Notification channels */}
      <SettingsCard title={t("settings.notify")} description={t("settings.notifyHint")} icon={<Bell size={18} />}>
        <div className="space-y-3">
          {notifyChannels.length === 0 && (
            <p className="text-xs text-muted-foreground italic">{t("settings.noChannels")}</p>
          )}
          {notifyChannels.map((ch, i) => (
            <div key={i} className="rounded-xl border border-border/60 bg-secondary/20 p-3 space-y-2">
              <div className="flex items-center gap-2">
                <select
                  value={ch.type}
                  onChange={(e) => updateChannel(i, { type: e.target.value as NotifyType })}
                  className="rounded-lg border border-border bg-background px-3 py-1.5 text-sm outline-none"
                >
                  {NOTIFY_TYPES.map((nt) => <option key={nt.value} value={nt.value}>{nt.label}</option>)}
                </select>
                <div className="flex-1" />
                <button
                  onClick={() => setNotifyChannels((prev) => prev.filter((_, j) => j !== i))}
                  className="rounded-lg p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
                  aria-label="remove"
                >
                  <Trash2 size={15} />
                </button>
              </div>
              {ch.type === "telegram" && (
                <div className="grid grid-cols-2 gap-2">
                  <input value={ch.botToken ?? ""} onChange={(e) => updateChannel(i, { botToken: e.target.value })} placeholder="botToken" className={`${fieldClass} font-mono`} />
                  <input value={ch.chatId ?? ""} onChange={(e) => updateChannel(i, { chatId: e.target.value })} placeholder="chatId" className={`${fieldClass} font-mono`} />
                </div>
              )}
              {(ch.type === "feishu" || ch.type === "wechat-work") && (
                <input value={ch.webhookUrl ?? ""} onChange={(e) => updateChannel(i, { webhookUrl: e.target.value })} placeholder="webhookUrl" className={`${fieldClass} font-mono`} />
              )}
              {ch.type === "webhook" && (
                <div className="grid grid-cols-2 gap-2">
                  <input value={ch.url ?? ""} onChange={(e) => updateChannel(i, { url: e.target.value })} placeholder="url" className={`${fieldClass} font-mono`} />
                  <input value={ch.secret ?? ""} onChange={(e) => updateChannel(i, { secret: e.target.value })} placeholder="secret (可选)" className={`${fieldClass} font-mono`} />
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setNotifyChannels((prev) => [...prev, { type: "feishu" }])}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium ${c.btnSecondary}`}
          >
            <Plus size={14} /> {t("settings.addChannel")}
          </button>
          <button
            onClick={() => runSave("notify", async () => {
              await putApi("/project/notify", { channels: notifyChannels.map(buildNotifyChannel) });
              await refetchNotify();
            }, t("settings.saved"))}
            disabled={saving === "notify"}
            className={`rounded-lg px-4 py-2 text-sm font-bold ${c.btnPrimary} disabled:opacity-40`}
          >
            {saving === "notify" ? t("config.saving") : t("config.save")}
          </button>
        </div>
      </SettingsCard>

      {/* AIGC detection */}
      <SettingsCard title={t("settings.detection")} description={t("settings.detectionHint")} icon={<Radar size={18} />}>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={det.enabled} onChange={(e) => setDet((d) => ({ ...d, enabled: e.target.checked }))} />
          {t("settings.detectionEnable")}
        </label>
        <Collapse open={det.enabled}>
          <div className="space-y-2 pt-1">
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-muted-foreground space-y-1">
                <span>{t("settings.detectionProvider")}</span>
                <select value={det.provider} onChange={(e) => setDet((d) => ({ ...d, provider: e.target.value }))} className={fieldClass}>
                  <option value="custom">custom</option>
                  <option value="gptzero">gptzero</option>
                  <option value="originality">originality</option>
                </select>
              </label>
              <label className="text-xs text-muted-foreground space-y-1">
                <span>{t("settings.detectionApiKeyEnv")}</span>
                <input value={det.apiKeyEnv} onChange={(e) => setDet((d) => ({ ...d, apiKeyEnv: e.target.value }))} placeholder="DETECTOR_API_KEY" className={`${fieldClass} font-mono`} />
              </label>
            </div>
            <label className="text-xs text-muted-foreground space-y-1 block">
              <span>{t("settings.detectionApiUrl")}</span>
              <input value={det.apiUrl} onChange={(e) => setDet((d) => ({ ...d, apiUrl: e.target.value }))} placeholder="https://..." className={`${fieldClass} font-mono`} />
            </label>
          </div>
        </Collapse>
        <button
          onClick={() => runSave("detection", async () => {
            const payload = { detection: buildDetectionConfig(det) };
            await fetchJson("/project/detection", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
            await refetchDetection();
          }, t("settings.saved"))}
          disabled={saving === "detection"}
          className={`rounded-lg px-4 py-2 text-sm font-bold ${c.btnPrimary} disabled:opacity-40`}
        >
          {saving === "detection" ? t("config.saving") : t("config.save")}
        </button>
      </SettingsCard>
    </div>
  );
}
