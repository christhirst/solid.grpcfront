import { createEffect, createMemo, createSignal, For, lazy, Match, Show, Suspense, Switch, untrack } from "solid-js";
import { AlertCircle, CheckCircle2, Code2, LayoutGrid, Sparkles, X } from "lucide-solid";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { TabsList, TabsTrigger } from "~/components/ui/tabs";
import { ECHARTS_TEMPLATES, type EChartsTemplateItem } from "~/lib/dashboard/echartsTemplates";
import {
  extractWatermarkConfig,
  parseRawEChartsOption,
  type EChartsOptionInput,
} from "~/lib/dashboard/rawECharts";

const DashChart = lazy(() => import("~/components/dashboard/widgets/DashChart"));

export interface EChartsOptionEditorProps {
  value?: EChartsOptionInput;
  onChange: (next: Record<string, any> | string) => void;
  previewData?: any[];
  title?: string;
}

function formatOptionValue(val: EChartsOptionInput): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return "";
  }
}

/**
 * Reusable pure-JSON Apache ECharts 6 option editor used in the Dashboard and
 * Workflow editors when `chartType === "echarts"`.
 *
 * Includes:
 * - Option JSON editor with live validation & watermark quick controls
 * - ECharts 6 template gallery (matrix-mbti, watermark composite, sankey, etc.)
 * - Live interactive preview powered by `<DashChart chartType="echarts" />`
 */
export function EChartsOptionEditor(props: EChartsOptionEditorProps) {
  const [activeTab, setActiveTab] = createSignal<"json" | "templates">("json");
  const [categoryFilter, setCategoryFilter] = createSignal<string>("All");
  const [draftText, setDraftText] = createSignal(formatOptionValue(props.value));
  const [lastEmitted, setLastEmitted] = createSignal<string | null>(null);

  // Sync external updates (e.g. initial load or template reset) without clobbering active typing
  createEffect(() => {
    const incoming = props.value;
    const formatted = formatOptionValue(incoming);
    if (formatted !== untrack(lastEmitted) && formatted !== untrack(draftText)) {
      setDraftText(formatted);
    }
  });

  const isEmpty = createMemo(() => draftText().trim().length === 0);
  const validation = createMemo(() => parseRawEChartsOption(draftText()));
  const currentWatermark = createMemo(() =>
    validation().option ? extractWatermarkConfig(validation().option!) : null
  );

  const categories = createMemo(() => {
    const set = new Set<string>(["All"]);
    for (const tpl of ECHARTS_TEMPLATES) set.add(tpl.category);
    return Array.from(set);
  });

  const filteredTemplates = createMemo(() => {
    const cat = categoryFilter();
    if (cat === "All") return ECHARTS_TEMPLATES;
    return ECHARTS_TEMPLATES.filter((t) => t.category === cat);
  });

  const emitText = (nextText: string) => {
    setDraftText(nextText);
    const parsed = parseRawEChartsOption(nextText);
    if (parsed.option) {
      const normalized = JSON.stringify(parsed.option, null, 2);
      setLastEmitted(normalized);
      props.onChange(parsed.option);
    } else {
      setLastEmitted(nextText);
      props.onChange(nextText);
    }
  };

  const handleFormat = () => {
    const parsed = parseRawEChartsOption(draftText());
    if (!parsed.option) return;
    const formatted = JSON.stringify(parsed.option, null, 2);
    setDraftText(formatted);
    setLastEmitted(formatted);
    props.onChange(parsed.option);
  };

  const applyTemplate = (tpl: EChartsTemplateItem) => {
    const cloned = JSON.parse(JSON.stringify(tpl.option));
    const formatted = JSON.stringify(cloned, null, 2);
    setDraftText(formatted);
    setLastEmitted(formatted);
    props.onChange(cloned);
    setActiveTab("json");
  };

  const updateWatermark = (patch: { text?: string; opacity?: number } | null) => {
    const parsed = validation().option;
    if (!parsed) return;
    const next = { ...parsed };
    if (patch === null) {
      delete next.watermark;
    } else {
      const existing = extractWatermarkConfig(next) || {
        text: "",
        opacity: 0.14,
        fontSize: 18,
        rotate: -25,
      };
      const mergedText = patch.text !== undefined ? patch.text : existing.text;
      if (!mergedText.trim()) {
        delete next.watermark;
      } else {
        next.watermark = {
          ...existing,
          text: mergedText,
          ...(patch.opacity !== undefined ? { opacity: patch.opacity } : {}),
        };
      }
    }
    const formatted = JSON.stringify(next, null, 2);
    setDraftText(formatted);
    setLastEmitted(formatted);
    props.onChange(next);
  };

  return (
    <div class="col-span-full space-y-3 rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-3.5">
      {/* Header & Tabs */}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <Sparkles size={15} class="text-purple-400 shrink-0" aria-hidden="true" />
          <span class="text-xs font-semibold text-white">Apache ECharts 6 Option (Pure JSON)</span>
          <Switch>
            <Match when={validation().option}>
              <Badge variant="success" size="sm" class="gap-1">
                <CheckCircle2 size={10} aria-hidden="true" />
                <span>Valid</span>
              </Badge>
            </Match>
            <Match when={isEmpty()}>
              <Badge variant="neutral" size="sm">
                <span>Empty</span>
              </Badge>
            </Match>
            <Match when={!validation().option}>
              <Badge variant="destructive" size="sm" class="gap-1">
                <AlertCircle size={10} aria-hidden="true" />
                <span>Invalid</span>
              </Badge>
            </Match>
          </Switch>
        </div>

        <TabsList>
          <TabsTrigger active={activeTab() === "json"} onClick={() => setActiveTab("json")}>
            <Code2 size={12} class="mr-1" aria-hidden="true" />
            <span>Option JSON</span>
          </TabsTrigger>
          <TabsTrigger
            active={activeTab() === "templates"}
            onClick={() => setActiveTab("templates")}
          >
            <LayoutGrid size={12} class="mr-1" aria-hidden="true" />
            <span>Templates ({ECHARTS_TEMPLATES.length})</span>
          </TabsTrigger>
        </TabsList>
      </div>

      {/* Tab 1: Option JSON */}
      <Show when={activeTab() === "json"}>
        <div class="space-y-2.5">
          {/* Quick Watermark Bar */}
          <div class="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2">
            <span class="text-[11px] font-medium text-zinc-400 shrink-0">Watermark:</span>
            <Input
              class="h-7 flex-1 min-w-[140px] rounded-md text-xs"
              placeholder="e.g. SolidFlow Confidential"
              value={currentWatermark()?.text || ""}
              disabled={!validation().option}
              onInput={(e) => updateWatermark({ text: e.currentTarget.value })}
            />
            <label class="flex items-center gap-1.5 text-[11px] text-zinc-400 shrink-0">
              <span>Opacity</span>
              <input
                type="number"
                min="0.02"
                max="0.8"
                step="0.02"
                value={currentWatermark()?.opacity ?? 0.14}
                disabled={!currentWatermark()}
                onInput={(e) => {
                  const n = Number(e.currentTarget.value);
                  if (Number.isFinite(n)) updateWatermark({ opacity: n });
                }}
                class="h-7 w-16 rounded-md border border-zinc-700 bg-zinc-950 px-1.5 text-xs text-white disabled:opacity-40"
              />
            </label>
            <Show when={currentWatermark()}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="h-7 px-2 text-xs text-zinc-400 hover:text-white"
                onClick={() => updateWatermark(null)}
                title="Clear watermark"
              >
                <X size={12} aria-hidden="true" />
              </Button>
            </Show>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              class="h-7 px-2.5 text-xs ml-auto"
              onClick={handleFormat}
              disabled={!validation().option}
            >
              Format JSON
            </Button>
          </div>

          <textarea
            rows={12}
            spellcheck={false}
            class="w-full resize-y rounded-lg border border-zinc-800 bg-[#0a0a0f] p-3 font-mono text-xs leading-relaxed text-purple-100 placeholder:text-zinc-600 focus:border-purple-500 focus:outline-none"
            placeholder={`{\n  "title": { "text": "My ECharts 6 Chart", "left": "center" },\n  "watermark": { "text": "SolidFlow", "opacity": 0.12 },\n  "dataset": { "source": "$data" },\n  "xAxis": { "type": "category" },\n  "yAxis": { "type": "value" },\n  "series": [{ "type": "bar" }]\n}`}
            value={draftText()}
            onInput={(e) => emitText(e.currentTarget.value)}
          />

          <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <Show
              when={!isEmpty() && validation().error}
              fallback={
                <span class="text-zinc-400">
                  Live workflow bindings:{" "}
                  <code class="font-mono text-purple-300">"$data"</code> (row objects),{" "}
                  <code class="font-mono text-purple-300">"$data_2d"</code> (2D table),{" "}
                  <code class="font-mono text-purple-300">"$columns"</code> (headers).
                </span>
              }
            >
              {(err) => <span class="text-rose-400">{err()}</span>}
            </Show>
          </div>
        </div>
      </Show>

      {/* Tab 2: ECharts 6 Templates */}
      <Show when={activeTab() === "templates"}>
        <div class="space-y-2.5">
          <div class="flex flex-wrap gap-1.5">
            <For each={categories()}>
              {(cat) => (
                <button
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  class={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    categoryFilter() === cat
                      ? "border-purple-500/60 bg-purple-500/20 text-purple-200"
                      : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-white"
                  }`}
                >
                  {cat}
                </button>
              )}
            </For>
          </div>
          <div class="grid max-h-72 grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
            <For each={filteredTemplates()}>
              {(tpl) => (
                <button
                  type="button"
                  onClick={() => applyTemplate(tpl)}
                  class="flex flex-col items-start gap-1 rounded-lg border border-zinc-800/90 bg-zinc-900/60 p-3 text-left transition-colors hover:border-purple-500/60 hover:bg-purple-500/10"
                >
                  <div class="flex w-full items-center justify-between gap-2">
                    <span class="truncate text-xs font-semibold text-white">{tpl.name}</span>
                    <Badge variant="outline" size="sm" class="shrink-0 text-[9px] px-1.5 py-0">
                      {tpl.category}
                    </Badge>
                  </div>
                  <p class="line-clamp-2 text-[11px] text-zinc-400">{tpl.description}</p>
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      {/* Live Preview */}
      <Show when={validation().option}>
        <div class="space-y-1.5 border-t border-zinc-800/70 pt-3">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Live Preview
          </div>
          <Suspense
            fallback={<div class="h-[260px] animate-pulse rounded-lg bg-zinc-900/60" />}
          >
            <DashChart
              chartType="echarts"
              echartsOption={validation().option!}
              data={props.previewData || []}
              height="260px"
              title={props.title || "ECharts 6 Preview"}
            />
          </Suspense>
        </div>
      </Show>
    </div>
  );
}

export default EChartsOptionEditor;
