import { useState } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export interface ThinkingOption {
  key: string;
  name: string;
}

export interface ModelOption {
  value: string;
  label: string;
  /** 该模型是否支持思考；缺省视为支持。 */
  thinking?: boolean;
  /** 该模型支持的思考等级；缺省用默认三档。 */
  thinkingLevels?: ThinkingOption[];
}

export const DEFAULT_THINKING_OPTIONS: ThinkingOption[] = [
  { key: 'low', name: '低' },
  { key: 'medium', name: '中' },
  { key: 'high', name: '高' },
];

/** 关闭思考的档位 key：任何模型都可落到该档。 */
export const THINKING_OFF = 'off';

/** 取模型支持的思考等级：不支持思考返回空数组，未自定义等级时用默认三档。 */
export function levelsOfModel(option: ModelOption): ThinkingOption[] {
  if (option.thinking === false) return [];
  return option.thinkingLevels && option.thinkingLevels.length > 0
    ? option.thinkingLevels
    : DEFAULT_THINKING_OPTIONS;
}

/**
 * 切换模型时思考等级的落位规则（会话级默认值优先）：
 * - 模型不支持思考 → 关闭；
 * - 当前档位在新模型上仍然可用 → 沿用当前档位；
 * - 否则 → 新模型的默认档（其等级列表首项）。
 */
export function resolveThinkingLevel(option: ModelOption, currentLevel: string): string {
  const levels = levelsOfModel(option);
  if (levels.length === 0) return THINKING_OFF;
  if (currentLevel === THINKING_OFF) return THINKING_OFF;
  if (levels.some((lv) => lv.key === currentLevel)) return currentLevel;
  return levels[0].key;
}

export interface ModelThinkingSelectProps {
  modelOptions: ModelOption[];
  selectedModelId: string;
  thinkingLevel: string;
  /** 同时切换模型与思考等级（等级总是显式确定，避免换模型时被静默丢弃）。 */
  onChange: (modelId: string, thinkingLevel: string) => void;
  disabled?: boolean;
}

/**
 * 模型 + 思考等级选择器：单按钮，两级菜单。
 *
 * 一级是模型列表：点击即切换模型，思考等级按落位规则自动带上（无需先选等级）；
 * 二级子菜单列出该模型的全部档位（含关闭），用于切换后显式微调。
 */
export default function ModelThinkingSelect({
  modelOptions,
  selectedModelId,
  thinkingLevel,
  onChange,
  disabled,
}: ModelThinkingSelectProps) {
  const [open, setOpen] = useState(false);
  const current = modelOptions.find((m) => m.value === selectedModelId);
  const currentLevels = current ? levelsOfModel(current) : DEFAULT_THINKING_OPTIONS;
  const levelName = thinkingLevel === THINKING_OFF
    ? '思考关闭'
    : currentLevels.find((o) => o.key === thinkingLevel)?.name || thinkingLevel;

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="inline-flex h-7 max-w-[320px] items-center gap-1.5 rounded-full border border-border bg-background px-3 text-[11px] text-foreground transition-colors hover:bg-muted/60 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:opacity-50"
        >
          <span className="truncate">{current?.label || '选择模型'}</span>
          <span className="text-muted-foreground">·</span>
          <span className="shrink-0 text-muted-foreground">{levelName}</span>
          <ChevronRight className="size-3 shrink-0 rotate-90 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel className="text-xs text-muted-foreground">模型与思考等级</DropdownMenuLabel>
        {modelOptions.map((option) => {
          const levels = levelsOfModel(option);
          const selected = option.value === selectedModelId;
          // 不支持思考的模型只有"关闭"一档：一级直接选中，不展开子菜单
          if (levels.length === 0) {
            return (
              <DropdownMenuItem
                key={option.value}
                className="text-xs"
                onSelect={() => onChange(option.value, THINKING_OFF)}
              >
                <span className="flex-1 truncate">{option.label}</span>
                {selected && <Check className="size-3.5 text-primary" />}
              </DropdownMenuItem>
            );
          }
          return (
            <DropdownMenuSub key={option.value}>
              <DropdownMenuSubTrigger
                className="text-xs"
                onClick={(event) => {
                  // 一级点击 = 直接切换模型并按落位规则带上思考等级；
                  // 二级面板只用于切换后显式微调，不再是切换模型的前置步骤。
                  event.preventDefault();
                  onChange(option.value, resolveThinkingLevel(option, thinkingLevel));
                  setOpen(false);
                }}
              >
                <span className="flex-1 truncate">{option.label}</span>
                {selected && <Check className="size-3.5 text-primary" />}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={selected ? thinkingLevel : ''}
                  onValueChange={(level) => onChange(option.value, level)}
                >
                  <DropdownMenuRadioItem value={THINKING_OFF} className="text-xs">
                    关闭
                  </DropdownMenuRadioItem>
                  {levels.map((lv) => (
                    <DropdownMenuRadioItem key={lv.key} value={lv.key} className="text-xs">
                      {lv.name || lv.key}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
