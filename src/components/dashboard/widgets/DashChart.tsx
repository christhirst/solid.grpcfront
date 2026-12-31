import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { Download } from "lucide-solid";
import type { ECharts, EChartsOption } from "echarts";
import { buildMultiChartData, effectiveChartType } from "~/lib/dashboard/chartSeries";
import {
  US_MAP_NAME,
  US_SPECIAL_AREAS,
  WORLD_MAP_NAME,
  buildEChartsOption,
  extractGeoFeatureNames,
  isLightChartTheme,
  prepareUsGeoJson,
} from "~/lib/dashboard/echartsOption";
import {
  bindDataToEChartsOption,
  detectRequiredEChartsMaps,
  isRawEChartsOptionObject,
  parseRawEChartsOption,
  prepareRawEChartsOption,
  type EChartsOptionInput,
} from "~/lib/dashboard/rawECharts";
import type { ChartSeriesConfig } from "~/lib/dashboard/widgetTypes";
import { getChartThemeColors, subscribeToThemeChanges } from "~/lib/theme";
import { downloadSvgString, finalizeEChartsSvg, sanitizeSvgFilename } from "~/lib/svgExport";
import { DashTimeline } from "./DashTimeline";
import { normalizeDataArray } from "./dataHelpers";

type EChartsModule = typeof import("echarts");

// Cached module & map registration promises shared across chart widgets
let echartsModPromise: Promise<EChartsModule> | null = null;
let usMapPromise: Promise<string[]> | null = null;
let worldMapPromise: Promise<string[]> | null = null;

function loadECharts(): Promise<EChartsModule> {
  if (!echartsModPromise) {
    echartsModPromise = import("echarts").catch((err) => {
      echartsModPromise = null;
      throw err;
    });
  }
  return echartsModPromise;
}

export async function registerChoroplethMap(kind: "us" | "world", alias?: string): Promise<string[]> {
  if (kind === "us") {
    if (!usMapPromise) {
      usMapPromise = Promise.all([
        loadECharts(),
        import("topojson-client"),
        fetch("https://cdn.jsdelivr.net/npm/us-atlas/states-10m.json").then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        }),
      ])
        .then(([echarts, topojson, topo]) => {
          const rawGeo = topojson.feature(topo, topo.objects.states) as any;
          const preparedGeo = prepareUsGeoJson(rawGeo);
          if (!echarts.getMap(US_MAP_NAME)) {
            echarts.registerMap(US_MAP_NAME, preparedGeo, US_SPECIAL_AREAS);
          }
          if (alias && alias !== US_MAP_NAME && !echarts.getMap(alias)) {
            echarts.registerMap(alias, preparedGeo, US_SPECIAL_AREAS);
          }
          return extractGeoFeatureNames(preparedGeo);
        })
        .catch((err) => {
          usMapPromise = null;
          throw err;
        });
    }
    const regions = await usMapPromise;
    if (alias && alias !== US_MAP_NAME) {
      const echarts = await loadECharts();
      if (!echarts.getMap(alias)) {
        const base = echarts.getMap(US_MAP_NAME);
        if (base?.geoJson) {
          echarts.registerMap(alias, base.geoJson as any, US_SPECIAL_AREAS);
        }
      }
    }
    return regions;
  }

  if (!worldMapPromise) {
    worldMapPromise = Promise.all([
      loadECharts(),
      import("topojson-client"),
      fetch("https://cdn.jsdelivr.net/npm/world-atlas/countries-110m.json").then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      }),
    ])
      .then(([echarts, topojson, topo]) => {
        const geo = topojson.feature(topo, topo.objects.countries) as any;
        if (!echarts.getMap(WORLD_MAP_NAME)) {
          echarts.registerMap(WORLD_MAP_NAME, geo);
        }
        if (alias && alias !== WORLD_MAP_NAME && !echarts.getMap(alias)) {
          echarts.registerMap(alias, geo);
        }
        return extractGeoFeatureNames(geo);
      })
      .catch((err) => {
        worldMapPromise = null;
        throw err;
      });
  }
  const regions = await worldMapPromise;
  if (alias && alias !== WORLD_MAP_NAME) {
    const echarts = await loadECharts();
    if (!echarts.getMap(alias)) {
      const base = echarts.getMap(WORLD_MAP_NAME);
      if (base?.geoJson) {
        echarts.registerMap(alias, base.geoJson as any);
      }
    }
  }
  return regions;
}

interface EChartsCanvasProps {
  echarts: EChartsModule;
  option: EChartsOption;
}

function EChartsCanvas(props: EChartsCanvasProps) {
  let hostEl!: HTMLDivElement;
  const [instance, setInstance] = createSignal<ECharts | null>(null);

  onMount(() => {
    if (isServer || !hostEl) return;

    const initOpts: { renderer: "canvas"; width?: number; height?: number } = {
      renderer: "canvas",
    };
    if (hostEl.clientWidth === 0) initOpts.width = 300;
    if (hostEl.clientHeight === 0) initOpts.height = 200;

    const chart = props.echarts.init(hostEl, undefined, initOpts);
    setInstance(chart);

    const resizeChart = () => {
      if (!hostEl || chart.isDisposed()) return;
      const w = hostEl.clientWidth;
      const h = hostEl.clientHeight;
      if (w > 0 && h > 0) {
        chart.resize({ width: w, height: h });
      }
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(resizeChart) : null;
    resizeObserver?.observe(hostEl);
    if (hostEl.parentElement) {
      resizeObserver?.observe(hostEl.parentElement);
    }
    window.addEventListener("resize", resizeChart);

    const rafId = window.requestAnimationFrame(resizeChart);

    onCleanup(() => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resizeChart);
      resizeObserver?.disconnect();
      setInstance(null);
      if (!chart.isDisposed()) {
        chart.dispose();
      }
    });
  });

  createEffect(() => {
    const chart = instance();
    const option = props.option;
    if (!chart || chart.isDisposed()) return;
    chart.setOption(option, { notMerge: true });
  });

  return <div ref={hostEl} class="w-full h-full flex-1 min-h-0 min-w-0 overflow-hidden" />;
}

export interface DashChartProps {
  data: any[];
  dataBySource?: Record<string, any[]>;
  xKey?: string;
  yKey?: string;
  chartType?: string;
  chartSeries?: ChartSeriesConfig[];
  echartsOption?: EChartsOptionInput;
  rawResponse?: any;
  height?: string;
  accentColor?: "purple" | "blue";
  emptySeriesHint?: string;
  title?: string;
}

export function DashChart(props: DashChartProps) {
  let containerRef!: HTMLDivElement;
  const normalizedData = createMemo(() => normalizeDataArray(props.data));
  const effType = createMemo(() => effectiveChartType(props.chartType, props.chartSeries));
  const isCustomECharts = createMemo(() => effType() === "echarts");
  const isChoropleth = createMemo(
    () => effType() === "choropleth-us" || effType() === "choropleth-world"
  );
  const isMixedChart = createMemo(
    () =>
      (effType() === "bar" || effType() === "line" || effType() === "multi") &&
      Array.isArray(props.chartSeries)
  );
  const multiData = createMemo(() =>
    isMixedChart()
      ? buildMultiChartData(props.dataBySource || normalizedData(), props.xKey, props.chartSeries || [])
      : null
  );

  const parsedCustomOption = createMemo(() => {
    if (!isCustomECharts()) return { option: null as Record<string, any> | null, error: undefined as string | undefined };
    const hasExplicit =
      props.echartsOption !== undefined &&
      props.echartsOption !== null &&
      !(typeof props.echartsOption === "string" && props.echartsOption.trim() === "");
    if (!hasExplicit && isRawEChartsOptionObject(props.rawResponse)) {
      return parseRawEChartsOption(props.rawResponse);
    }
    return parseRawEChartsOption(props.echartsOption);
  });

  const boundCustomOption = createMemo(() => {
    const parsed = parsedCustomOption();
    if (!parsed.option) return null;
    return bindDataToEChartsOption(parsed.option, normalizedData(), props.rawResponse);
  });

  const requiredCustomMaps = createMemo(() => {
    const bound = boundCustomOption();
    return bound ? detectRequiredEChartsMaps(bound) : [];
  });

  const [echartsMod, setEChartsMod] = createSignal<EChartsModule | null>(null);
  const [loadedMap, setLoadedMap] = createSignal<{ kind: "us" | "world"; regions: string[] } | null>(
    null
  );
  const [customMapsReady, setCustomMapsReady] = createSignal(true);
  const [mapLoadError, setMapLoadError] = createSignal<string | null>(null);
  const [themeRevision, setThemeRevision] = createSignal(0);

  const chartTheme = createMemo(() => {
    themeRevision();
    return getChartThemeColors();
  });

  onMount(() => {
    if (isServer) return;
    let active = true;
    const unsubscribe = subscribeToThemeChanges(() =>
      setThemeRevision((revision) => revision + 1)
    );
    loadECharts()
      .then((mod) => {
        if (active) setEChartsMod(() => mod);
      })
      .catch(() => {});

    onCleanup(() => {
      active = false;
      unsubscribe();
    });
  });

  createEffect(() => {
    if (isServer) return;
    if (isCustomECharts()) {
      const maps = requiredCustomMaps();
      if (maps.length === 0) {
        setCustomMapsReady(true);
        setMapLoadError(null);
        return;
      }
      let active = true;
      setCustomMapsReady(false);
      setMapLoadError(null);
      onCleanup(() => {
        active = false;
      });
      Promise.all(maps.map((m) => registerChoroplethMap(m.kind, m.alias)))
        .then(() => {
          if (active) setCustomMapsReady(true);
        })
        .catch((err) => {
          if (active) {
            setMapLoadError(err instanceof Error ? err.message : "Failed to load map assets");
          }
        });
      return;
    }

    const type = effType();
    if (type !== "choropleth-us" && type !== "choropleth-world") {
      setMapLoadError(null);
      return;
    }

    const kind: "us" | "world" = type === "choropleth-us" ? "us" : "world";
    if (loadedMap()?.kind === kind) {
      setMapLoadError(null);
      return;
    }

    let active = true;
    setMapLoadError(null);
    onCleanup(() => {
      active = false;
    });

    registerChoroplethMap(kind)
      .then((regions) => {
        if (!active) return;
        setLoadedMap({ kind, regions });
      })
      .catch((err) => {
        if (!active) return;
        setMapLoadError(err instanceof Error ? err.message : "Failed to load map assets");
      });
  });

  const mapRegionNames = createMemo(() => {
    const type = effType();
    const loaded = loadedMap();
    if (type === "choropleth-us" && loaded?.kind === "us") return loaded.regions;
    if (type === "choropleth-world" && loaded?.kind === "world") return loaded.regions;
    return null;
  });

  const hasChartData = createMemo(() => {
    if (isCustomECharts()) {
      return Boolean(boundCustomOption());
    }
    const m = multiData();
    return normalizedData().length > 0 || (isMixedChart() && Boolean(m && m.datasets.length > 0));
  });

  const chartOption = createMemo<EChartsOption>(() => {
    if (isCustomECharts()) {
      const bound = boundCustomOption();
      if (!bound) return {};
      return prepareRawEChartsOption(bound, chartTheme());
    }
    return buildEChartsOption({
      data: normalizedData(),
      dataBySource: props.dataBySource,
      xKey: props.xKey,
      yKey: props.yKey,
      chartType: props.chartType,
      chartSeries: props.chartSeries,
      accentColor: props.accentColor,
      theme: chartTheme(),
      regionNames: mapRegionNames() ?? undefined,
      multiData: multiData(),
    });
  });

  const isFullHeight = createMemo(() => (props.height || "").trim() === "100%");

  const containerClass = createMemo(() => {
    const base =
      "relative flex flex-col bg-[#101015] p-3 rounded border border-[#2a2a3a]/50 w-full";
    if (effType() === "timeline") return base;
    return isFullHeight() ? `${base} flex-1 h-full min-h-[160px]` : `${base} min-h-0`;
  });

  const containerStyle = createMemo(() => {
    if (effType() === "timeline") return "";
    return `height:${props.height || "250px"}`;
  });

  const emptySeriesMessage = createMemo(
    () => props.emptySeriesHint || "Add a Y field to at least one series to display this chart."
  );

  const canExportChartSvg = createMemo(
    () =>
      effType() !== "timeline" &&
      Boolean(echartsMod()) &&
      hasChartData() &&
      (!isChoropleth() || Boolean(mapRegionNames())) &&
      (!isCustomECharts() || customMapsReady()) &&
      (!isMixedChart() || Boolean(multiData()?.datasets.length))
  );

  const handleExportSvg = () => {
    if (isServer || !containerRef) return;
    const echarts = echartsMod();
    if (!echarts) return;

    const rect = containerRef.getBoundingClientRect();
    const width = Math.max(320, Math.round(rect.width) || 640);
    const height = Math.max(200, Math.round(rect.height) || 320);
    const theme = chartTheme();
    const exportBg =
      theme.exportBackground ||
      (isLightChartTheme(theme) ? theme.cutout || "#f8fafc" : theme.canvas || "#101015");

    const exportOption: EChartsOption = isCustomECharts()
      ? prepareRawEChartsOption(boundCustomOption() || {}, theme, {
          animation: false,
          backgroundColor: "transparent",
          forSvgExport: true,
          svgWidth: width,
          svgHeight: height,
        })
      : buildEChartsOption({
          data: normalizedData(),
          dataBySource: props.dataBySource,
          xKey: props.xKey,
          yKey: props.yKey,
          chartType: props.chartType,
          chartSeries: props.chartSeries,
          accentColor: props.accentColor,
          theme,
          regionNames: mapRegionNames() ?? undefined,
          backgroundColor: "transparent",
          animation: false,
          multiData: multiData(),
        });

    const offscreen = echarts.init(null, null, {
      renderer: "svg",
      ssr: true,
      width,
      height,
    });
    try {
      offscreen.setOption(exportOption);
      const rawSvg = offscreen.renderToSVGString({ useViewBox: true });
      const svg = finalizeEChartsSvg(rawSvg, {
        backgroundColor: exportBg,
        title: props.title,
        width,
        height,
      });
      if (!svg) return;
      downloadSvgString(svg, sanitizeSvgFilename(props.title || `${effType()}-chart`));
    } finally {
      offscreen.dispose();
    }
  };

  return (
    <div ref={containerRef} class={containerClass()} style={containerStyle()}>
      <Show when={canExportChartSvg()}>
        <button
          type="button"
          onClick={handleExportSvg}
          class="absolute top-2 right-2 z-10 px-2 py-1 rounded-lg bg-[#181824]/90 hover:bg-[#252535] text-[#c8c8d8] hover:text-white border border-[#2a2a3a] text-[10px] font-semibold flex items-center gap-1 shadow-md transition-colors"
          title="Export chart as vector SVG"
          aria-label="Export SVG"
        >
          <Download size={11} class="shrink-0" aria-hidden="true" />
          <span>SVG</span>
        </button>
      </Show>
      <Show
        when={effType() === "timeline"}
        fallback={
          <Show
            when={hasChartData()}
            fallback={
              <p class="text-xs text-[#5a5a6e]">
                {isCustomECharts() && parsedCustomOption().error
                  ? parsedCustomOption().error
                  : "No valid array data for chart"}
              </p>
            }
          >
            <Show
              when={(!isChoropleth() || Boolean(mapRegionNames())) && (!isCustomECharts() || customMapsReady())}
              fallback={
                <Show
                  when={mapLoadError()}
                  fallback={<p class="text-xs text-[#8b8b9e] animate-pulse">Loading map assets...</p>}
                >
                  <p class="text-xs text-red-400">Failed to load map assets ({mapLoadError()})</p>
                </Show>
              }
            >
              <Show
                when={!isMixedChart() || Boolean(multiData()?.datasets.length)}
                fallback={
                  <p class="py-8 text-center text-xs text-[#8b8b9e]">{emptySeriesMessage()}</p>
                }
              >
                <Show
                  when={echartsMod()}
                  fallback={<div class="w-full flex-1 min-h-0 animate-pulse rounded bg-[#181824]/40" />}
                >
                  {(mod) => <EChartsCanvas echarts={mod()} option={chartOption()} />}
                </Show>
              </Show>
            </Show>
          </Show>
        }
      >
        <DashTimeline
          data={props.data}
          xKey={props.xKey}
          yKey={props.yKey}
          height={props.height}
          title={props.title}
        />
      </Show>
    </div>
  );
}

export default DashChart;
