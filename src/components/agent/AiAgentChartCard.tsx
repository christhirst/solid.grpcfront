import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  onCleanup,
  onMount,
  Show,
  Suspense,
} from "solid-js";
import { isServer, Portal } from "solid-js/web";
import {
  BarChart3,
  Check,
  Download,
  ExternalLink,
  LayoutDashboard,
  Loader2,
  Maximize2,
  X,
} from "lucide-solid";
import type { ECharts, EChartsOption } from "echarts";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  sanitizeRawEChartsOption,
  type AiChartSpec,
  type RawEChartsSpec,
  type SolidFlowChartSpec,
} from "~/lib/aiAgentChart";
import { isLightChartTheme } from "~/lib/dashboard/echartsOption";
import { detectRequiredEChartsMaps } from "~/lib/dashboard/rawECharts";
import { registerChoroplethMap } from "~/components/dashboard/widgets/DashChart";
import { getChartThemeColors, subscribeToThemeChanges } from "~/lib/theme";
import {
  downloadSvgString,
  finalizeEChartsSvg,
  sanitizeSvgFilename,
} from "~/lib/svgExport";

const DashChart = lazy(() => import("~/components/dashboard/widgets/DashChart"));

type EChartsModule = typeof import("echarts");

let echartsModPromise: Promise<EChartsModule> | null = null;
function loadECharts(): Promise<EChartsModule> {
  if (!echartsModPromise) {
    echartsModPromise = import("echarts").catch((err) => {
      echartsModPromise = null;
      throw err;
    });
  }
  return echartsModPromise;
}

function RawEChartsCanvas(props: {
  option: Record<string, any>;
  title?: string;
  height: string;
  onExportReady?: (exportFn: (() => void) | null) => void;
}) {
  let hostEl: HTMLDivElement | undefined;
  const [echartsMod, setEChartsMod] = createSignal<EChartsModule | null>(null);
  const [instance, setInstance] = createSignal<ECharts | null>(null);
  const [mapsReady, setMapsReady] = createSignal(true);
  const [themeRev, setThemeRev] = createSignal(0);

  const requiredMaps = createMemo(() => detectRequiredEChartsMaps(props.option));

  const chartTheme = createMemo(() => {
    themeRev();
    return getChartThemeColors();
  });

  const safeOption = createMemo<EChartsOption>(() =>
    sanitizeRawEChartsOption(props.option, chartTheme())
  );

  createEffect(() => {
    if (isServer) return;
    const maps = requiredMaps();
    if (maps.length === 0) {
      setMapsReady(true);
      return;
    }
    let active = true;
    setMapsReady(false);
    onCleanup(() => {
      active = false;
    });
    Promise.all(maps.map((m) => registerChoroplethMap(m.kind, m.alias)))
      .then(() => {
        if (active) setMapsReady(true);
      })
      .catch(() => {
        if (active) setMapsReady(true);
      });
  });

  onMount(() => {
    if (isServer) return;
    let active = true;
    const unsubTheme = subscribeToThemeChanges(() => setThemeRev((r) => r + 1));

    loadECharts()
      .then((mod) => {
        if (!active || !hostEl) return;
        setEChartsMod(() => mod);
        const chart = mod.init(hostEl, undefined, { renderer: "canvas" });
        setInstance(chart);

        const resize = () => {
          if (!hostEl || chart.isDisposed()) return;
          const w = hostEl.clientWidth;
          const h = hostEl.clientHeight;
          if (w > 0 && h > 0) chart.resize({ width: w, height: h });
        };

        const ro =
          typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
        ro?.observe(hostEl);
        window.addEventListener("resize", resize);
        const raf = window.requestAnimationFrame(resize);

        const doExport = () => {
          if (!hostEl || chart.isDisposed()) return;
          const rect = hostEl.getBoundingClientRect();
          const width = Math.max(320, Math.round(rect.width) || 640);
          const height = Math.max(200, Math.round(rect.height) || 320);
          const theme = chartTheme();
          const bg =
            theme.exportBackground ||
            (isLightChartTheme(theme) ? theme.cutout || "#f8fafc" : theme.canvas || "#101015");
          const offscreen = mod.init(null, null, {
            renderer: "svg",
            ssr: true,
            width,
            height,
          });
          try {
            offscreen.setOption(
              sanitizeRawEChartsOption(props.option, theme, {
                animation: false,
                backgroundColor: "transparent",
                forSvgExport: true,
                svgWidth: width,
                svgHeight: height,
              })
            );
            const rawSvg = offscreen.renderToSVGString({ useViewBox: true });
            const svg = finalizeEChartsSvg(rawSvg, {
              backgroundColor: bg,
              title: props.title,
              width,
              height,
            });
            if (svg) {
              downloadSvgString(svg, sanitizeSvgFilename(props.title || "ai-chart"));
            }
          } finally {
            offscreen.dispose();
          }
        };
        props.onExportReady?.(doExport);

        onCleanup(() => {
          window.cancelAnimationFrame(raf);
          window.removeEventListener("resize", resize);
          ro?.disconnect();
          props.onExportReady?.(null);
          setInstance(null);
          if (!chart.isDisposed()) chart.dispose();
        });
      })
      .catch(() => {});

    onCleanup(() => {
      active = false;
      unsubTheme();
    });
  });

  createEffect(() => {
    const chart = instance();
    const opt = safeOption();
    if (!chart || chart.isDisposed() || !mapsReady()) return;
    chart.setOption(opt, { notMerge: true });
  });

  return (
    <div
      class="relative w-full overflow-hidden rounded-lg border border-zinc-800/70 bg-[#101015] p-2"
      style={{ height: props.height }}
    >
      <Show when={!echartsMod()}>
        <div class="h-full w-full animate-pulse rounded bg-zinc-800/40" />
      </Show>
      <div ref={hostEl} class="h-full w-full min-h-0 min-w-0" />
    </div>
  );
}

interface DashboardListItem {
  id: string;
  name: string;
}

export function AiAgentChartCard(props: {
  spec: AiChartSpec;
  canSaveToDashboard?: boolean;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [showSave, setShowSave] = createSignal(false);
  const [dashboards, setDashboards] = createSignal<DashboardListItem[]>([]);
  const [loadingDash, setLoadingDash] = createSignal(false);
  const [selectedDashId, setSelectedDashId] = createSignal("");
  const [newDashName, setNewDashName] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [saveError, setSaveError] = createSignal<string | null>(null);
  const [savedUrl, setSavedUrl] = createSignal<string | null>(null);
  const [rawExportFn, setRawExportFn] = createSignal<(() => void) | null>(null);

  const effectiveDashboardUrl = createMemo(
    () => savedUrl() || props.spec.dashboardUrl || null
  );
  const chartTypeLabel = createMemo(() =>
    props.spec.kind === "echarts"
      ? "echarts"
      : (props.spec as SolidFlowChartSpec).chartType || "bar"
  );

  const openSavePopover = async () => {
    const next = !showSave();
    setShowSave(next);
    setSaveError(null);
    if (!next || dashboards().length > 0 || isServer) return;
    setLoadingDash(true);
    try {
      const res = await fetch("/api/dashboards", { credentials: "include" });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success && Array.isArray(json.data)) {
        setDashboards(
          json.data
            .filter((d: any) => d?.permissions?.canWrite !== false)
            .map((d: any) => ({
              id: String(d.id || ""),
              name: String(d.name || d.id || "Dashboard"),
            }))
        );
      }
    } catch {} finally {
      setLoadingDash(false);
    }
  };

  const handleSaveToDashboard = async () => {
    if (!selectedDashId() && !newDashName().trim()) {
      setSaveError("Choose a dashboard or enter a new name.");
      return;
    }

    setSaving(true);
    setSaveError(null);
    try {
      const payload =
        props.spec.kind === "echarts"
          ? {
              kind: "echarts",
              dashboardId: selectedDashId() || undefined,
              dashboardName: !selectedDashId() ? newDashName().trim() : undefined,
              label: props.spec.title || "AI ECharts 6 Chart",
              chartType: "echarts",
              echartsOption: (props.spec as RawEChartsSpec).option,
              source: (props.spec as RawEChartsSpec).source,
            }
          : (() => {
              const spec = props.spec as SolidFlowChartSpec;
              return {
                kind: "solidflow",
                dashboardId: selectedDashId() || undefined,
                dashboardName: !selectedDashId() ? newDashName().trim() : undefined,
                label: spec.title || "AI Chart",
                chartType: spec.chartType,
                xKey: spec.xKey,
                yKey: spec.yKey,
                chartSeries: spec.chartSeries,
                data: spec.data,
                source: spec.source,
              };
            })();
      const res = await fetch("/api/agent/charts/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setSaveError(json.error || "Failed to save chart.");
        return;
      }
      setSavedUrl(json.data?.dashboardUrl || null);
      setShowSave(false);
    } catch (err: any) {
      setSaveError(err?.message || "Failed to save chart.");
    } finally {
      setSaving(false);
    }
  };

  onCleanup(() => {
    setExpanded(false);
  });

  createEffect(() => {
    if (!expanded() || isServer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setExpanded(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    onCleanup(() => document.removeEventListener("keydown", onKey, true));
  });

  const renderChartBody = (height: string) => (
    <Show
      when={props.spec.kind === "solidflow"}
      fallback={
        <RawEChartsCanvas
          option={(props.spec as RawEChartsSpec).option}
          title={props.spec.title}
          height={height}
          onExportReady={(fn) => setRawExportFn(() => fn)}
        />
      }
    >
      <Suspense
        fallback={
          <div
            class="w-full animate-pulse rounded-lg bg-zinc-800/40"
            style={{ height }}
          />
        }
      >
        <DashChart
          data={(props.spec as SolidFlowChartSpec).data}
          chartType={(props.spec as SolidFlowChartSpec).chartType}
          xKey={(props.spec as SolidFlowChartSpec).xKey}
          yKey={(props.spec as SolidFlowChartSpec).yKey}
          chartSeries={(props.spec as SolidFlowChartSpec).chartSeries}
          title={props.spec.title}
          height={height}
        />
      </Suspense>
    </Show>
  );

  return (
    <div class="my-2 overflow-hidden rounded-xl border border-zinc-800/90 bg-zinc-950/90 shadow-lg">
      {/* Header */}
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-900/70 px-3 py-2">
        <div class="flex items-center gap-1.5 min-w-0">
          <BarChart3 size={14} class="shrink-0 text-purple-400" aria-hidden="true" />
          <div class="min-w-0">
            <div class="truncate text-xs font-semibold text-white">
              {props.spec.title || "Chart Visualization"}
            </div>
            <Show when={props.spec.subtitle}>
              <div class="truncate text-[10px] text-zinc-400">{props.spec.subtitle}</div>
            </Show>
          </div>
          <Badge variant="purple" size="sm" class="text-[9px] px-1.5 py-0 uppercase shrink-0">
            {chartTypeLabel()}
          </Badge>
        </div>

        <div class="flex items-center gap-1 shrink-0">
          <Show when={props.spec.kind === "echarts" && rawExportFn()}>
            <button
              type="button"
              onClick={() => rawExportFn()?.()}
              class="inline-flex h-6 items-center gap-1 rounded border border-zinc-700/80 bg-zinc-800/80 px-1.5 text-[10px] font-medium text-zinc-200 hover:bg-zinc-700 hover:text-white transition-colors"
              title="Export chart as SVG"
            >
              <Download size={10} aria-hidden="true" />
              <span>SVG</span>
            </button>
          </Show>

          <Show
            when={effectiveDashboardUrl()}
            fallback={
              <Show when={props.canSaveToDashboard !== false}>
                <button
                  type="button"
                  onClick={() => void openSavePopover()}
                  class="inline-flex h-6 items-center gap-1 rounded border border-purple-500/40 bg-purple-600/20 px-1.5 text-[10px] font-medium text-purple-200 hover:bg-purple-600/35 transition-colors"
                  title="Save chart as a widget on a SolidFlow dashboard"
                >
                  <LayoutDashboard size={10} aria-hidden="true" />
                  <span>Save</span>
                </button>
              </Show>
            }
          >
            {(url) => (
              <a
                href={url()}
                rel="external"
                class="inline-flex h-6 items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25 transition-colors"
                title="Open dashboard"
              >
                <Check size={10} aria-hidden="true" />
                <span>Open</span>
                <ExternalLink size={9} aria-hidden="true" />
              </a>
            )}
          </Show>

          <button
            type="button"
            onClick={() => setExpanded(true)}
            class="inline-flex h-6 w-6 items-center justify-center rounded border border-zinc-700/80 bg-zinc-800/80 text-zinc-300 hover:bg-zinc-700 hover:text-white transition-colors"
            title="Expand chart"
            aria-label="Expand chart"
          >
            <Maximize2 size={11} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Save to Dashboard Popover */}
      <Show when={showSave()}>
        <div class="border-b border-zinc-800/80 bg-zinc-900/90 p-3 space-y-2 text-xs">
          <div class="font-semibold text-zinc-200">Save to SolidFlow Dashboard</div>
          <select
            value={selectedDashId()}
            onChange={(e) => setSelectedDashId(e.currentTarget.value)}
            class="flex h-8 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 text-xs text-white"
          >
            <option value="">+ Create a new dashboard...</option>
            <For each={dashboards()}>
              {(d) => <option value={d.id}>{d.name}</option>}
            </For>
          </select>
          <Show when={!selectedDashId()}>
            <Input
              value={newDashName()}
              onInput={(e) => setNewDashName(e.currentTarget.value)}
              placeholder="New dashboard name (e.g. Ops Overview)"
              class="h-8 text-xs rounded-lg"
            />
          </Show>
          <Show when={loadingDash()}>
            <div class="flex items-center gap-1 text-[10px] text-zinc-400">
              <Loader2 size={10} class="animate-spin" />
              <span>Loading dashboards...</span>
            </div>
          </Show>
          <Show when={saveError()}>
            <div class="text-[11px] text-rose-400">{saveError()}</div>
          </Show>
          <div class="flex justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="h-7 px-2 text-xs"
              onClick={() => setShowSave(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              class="h-7 px-2.5 text-xs"
              disabled={saving()}
              onClick={() => void handleSaveToDashboard()}
            >
              <Show when={saving()}>
                <Loader2 size={11} class="animate-spin" />
              </Show>
              <span>{saving() ? "Saving..." : "Save Chart"}</span>
            </Button>
          </div>
        </div>
      </Show>

      {/* Chart Canvas */}
      <div class="p-2">{renderChartBody("240px")}</div>

      {/* Expand Lightbox Modal */}
      <Show when={expanded()}>
        <Portal>
          <div
            class="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
            onClick={() => setExpanded(false)}
          >
            <div
              class="flex flex-col w-[92vw] max-w-5xl h-[78vh] overflow-hidden rounded-2xl border border-zinc-700/80 bg-zinc-950 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div class="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/80 px-5 py-3">
                <div class="flex items-center gap-2 min-w-0">
                  <BarChart3 size={18} class="text-purple-400 shrink-0" aria-hidden="true" />
                  <h3 class="truncate text-base font-bold text-white">
                    {props.spec.title || "Chart Visualization"}
                  </h3>
                  <Badge variant="purple" size="sm" class="uppercase">
                    {chartTypeLabel()}
                  </Badge>
                </div>
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
                  aria-label="Close expanded chart"
                >
                  <X size={18} aria-hidden="true" />
                </button>
              </div>
              <div class="flex-1 min-h-0 p-4">{renderChartBody("100%")}</div>
            </div>
          </div>
        </Portal>
      </Show>
    </div>
  );
}

export default AiAgentChartCard;
