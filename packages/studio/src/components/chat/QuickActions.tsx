import {
  Zap,
  Search,
  FileOutput,
  TrendingUp,
  BookOpen,
} from "lucide-react";

export type QuickActionIntent = "write_next" | "reader_revision";

export interface QuickActionsProps {
  readonly onAction: (command: string, requestedIntent?: QuickActionIntent) => void;
  readonly disabled: boolean;
  readonly isZh: boolean;
}

interface ChipDef {
  readonly icon: React.ReactNode;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly commandZh: string;
  readonly commandEn: string;
  readonly titleZh?: string;
  readonly titleEn?: string;
  readonly requestedIntent?: QuickActionIntent;
}

const CHIPS: ReadonlyArray<ChipDef> = [
  {
    icon: <Zap size={12} />,
    labelZh: "写下一章",
    labelEn: "Write next",
    commandZh: "写下一章",
    commandEn: "write next",
    requestedIntent: "write_next",
  },
  {
    icon: <BookOpen size={12} />,
    labelZh: "读者模拟与修订",
    labelEn: "Reader pass",
    commandZh: "对最新一章执行读者模拟并按反馈修订",
    commandEn: "run a reader pass on the latest chapter and revise from its feedback",
    titleZh: "模拟一位目标读者读最新已保存章节，只修复被引用的读者问题。",
    titleEn: "Simulate a target reader on the latest saved chapter and repair only the cited reader issues.",
    requestedIntent: "reader_revision",
  },
  {
    icon: <Search size={12} />,
    labelZh: "审计",
    labelEn: "Audit",
    commandZh: "审计",
    commandEn: "audit",
  },
  {
    icon: <FileOutput size={12} />,
    labelZh: "导出",
    labelEn: "Export",
    commandZh: "导出全书",
    commandEn: "export book",
  },
  {
    icon: <TrendingUp size={12} />,
    labelZh: "市场雷达",
    labelEn: "Market radar",
    commandZh: "扫描市场趋势",
    commandEn: "scan market trends",
  },
];

export function QuickActions({ onAction, disabled, isZh }: QuickActionsProps) {
  return (
    <div className="flex gap-2 overflow-x-auto px-1 py-1">
      {CHIPS.map((chip) => {
        const label = isZh ? chip.labelZh : chip.labelEn;
        const command = isZh ? chip.commandZh : chip.commandEn;
        const title = isZh ? chip.titleZh : chip.titleEn;
        return (
          <button
            key={label}
            type="button"
            title={title}
            onClick={() => onAction(command, chip.requestedIntent)}
            disabled={disabled}
            className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-secondary/50 border border-border/30 text-xs font-medium text-muted-foreground hover:text-primary hover:border-primary/30 hover:bg-primary/5 transition-all disabled:opacity-40 disabled:pointer-events-none group"
          >
            <span className="group-hover:scale-110 transition-transform">{chip.icon}</span>
            {label}
          </button>
        );
      })}
    </div>
  );
}
