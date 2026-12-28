import type { EChartsOption, SeriesOption } from "echarts";
import get from "lodash.get";
import {
  buildMultiChartData,
  effectiveChartType,
  hexToRgba,
  type MultiChartData,
} from "./chartSeries";
import type { ChartSeriesConfig } from "./widgetTypes";
import {
  inferChartKeys,
  normalizeDataArray,
  valueToLabel,
  valueToNumber,
} from "../../components/dashboard/widgets/dataHelpers";
import { getChartThemeColors, type ChartThemeColors } from "../theme";
import { escapeXml } from "../svgExport";

export const US_MAP_NAME = "solidflow-us";
export const WORLD_MAP_NAME = "solidflow-world";

export const US_SPECIAL_AREAS: Record<string, { left: number; top: number; width: number }> = {
  Alaska: { left: -127, top: 24, width: 15 },
  Hawaii: { left: -110, top: 25, width: 5 },
  "Puerto Rico": { left: -76, top: 25, width: 2 },
};

const US_EXCLUDED_TERRITORIES = new Set([
  "Guam",
  "American Samoa",
  "Commonwealth of the Northern Mariana Islands",
  "United States Virgin Islands",
]);

export const STATE_ABBR_MAP: Record<string, string> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  PR: "Puerto Rico",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
};

const WORLD_COUNTRY_ALIASES: Record<string, string> = {
  us: "United States of America",
  usa: "United States of America",
  "united states": "United States of America",
  uk: "United Kingdom",
  "great britain": "United Kingdom",
  "russian federation": "Russia",
  "south korea": "South Korea",
  "korea, south": "South Korea",
  "north korea": "North Korea",
  "czech republic": "Czechia",
  bosnia: "Bosnia and Herz.",
  "dominican republic": "Dominican Rep.",
  "central african republic": "Central African Rep.",
  "democratic republic of the congo": "Dem. Rep. Congo",
  drc: "Dem. Rep. Congo",
  "south sudan": "S. Sudan",
  "western sahara": "W. Sahara",
  "ivory coast": "Côte d'Ivoire",
  "cote d'ivoire": "Côte d'Ivoire",
  swaziland: "eSwatini",
  uae: "United Arab Emirates",
};

export const PURPLE_PIE_COLORS = [
  "#a855f7",
  "#6366f1",
  "#ec4899",
  "#f43f5e",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#06b6d4",
];

export const BLUE_PIE_COLORS = [
  "#6366f1",
  "#8b5cf6",
  "#ec4899",
  "#f43f5e",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#06b6d4",
];

const CHART_FONT_FAMILY = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

export interface BuildEChartsOptionParams {
  data: any[];
  dataBySource?: Record<string, any[]>;
  xKey?: string;
  yKey?: string;
  chartType?: string;
  chartSeries?: ChartSeriesConfig[];
  accentColor?: "purple" | "blue";
  theme?: ChartThemeColors;
  /** Registered map feature names for choropleth charts (ensures full region coverage & exact casing). */
  regionNames?: string[];
  /** Explicit chart background color (defaults to "transparent"; set solid color for SVG export). */
  backgroundColor?: string;
  /** Disable animations when rendering offscreen SVG exports. */
  animation?: boolean;
  /** Optional precomputed multi-series payload to avoid recomputation inside components. */
  multiData?: MultiChartData | null;
}

function parseColorLuminance(color: string | undefined): number | null {
  if (!color || typeof color !== "string") return null;
  const trimmed = color.trim();

  if (trimmed.startsWith("#")) {
    let hex = trimmed.slice(1);
    if (hex.length === 3) {
      hex = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
    }
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      }
    }
  }

  const rgbMatch = trimmed.match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  return null;
}

/** Detects whether a ChartThemeColors palette corresponds to light mode. */
export function isLightChartTheme(theme: ChartThemeColors): boolean {
  const cutoutLum = parseColorLuminance(theme.cutout);
  if (cutoutLum !== null) return cutoutLum > 0.5;
  const tooltipLum = parseColorLuminance(theme.tooltip);
  if (tooltipLum !== null) return tooltipLum > 0.5;
  const textLum = parseColorLuminance(theme.text);
  if (textLum !== null) return textLum < 0.45;
  return false;
}

function formatCompactNumber(val: number): string {
  if (!Number.isFinite(val)) return "0";
  const abs = Math.abs(val);
  if (abs >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 10_000) return `${(val / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return Number.isInteger(val) ? String(val) : val.toFixed(2).replace(/\.?0+$/, "");
}

function wrapAlaskaRing(ring: number[][]): number[][] {
  return ring.map((coord) => [coord[0] > 0 ? coord[0] - 360 : coord[0], coord[1]]);
}

function wrapAlaskaGeometry(geometry: any): any {
  if (!geometry || !geometry.coordinates) return geometry;
  if (geometry.type === "Polygon") {
    return {
      ...geometry,
      coordinates: geometry.coordinates.map(wrapAlaskaRing),
    };
  }
  if (geometry.type === "MultiPolygon") {
    return {
      ...geometry,
      coordinates: geometry.coordinates.map((poly: number[][][]) => poly.map(wrapAlaskaRing)),
    };
  }
  return geometry;
}

/**
 * Prepares a GeoJSON FeatureCollection derived from `us-atlas/states-10m.json` for ECharts:
 * - Filters out far-Pacific territories that distort the US bounding box
 * - Wraps Alaska's antimeridian-crossing Aleutian coordinates so Alaska renders cleanly in its inset
 */
export function prepareUsGeoJson(geoJson: any): any {
  if (!geoJson || !Array.isArray(geoJson.features)) return geoJson;
  return {
    ...geoJson,
    features: geoJson.features
      .filter((feat: any) => !US_EXCLUDED_TERRITORIES.has(String(feat?.properties?.name || "")))
      .map((feat: any) =>
        feat?.properties?.name === "Alaska"
          ? { ...feat, geometry: wrapAlaskaGeometry(feat.geometry) }
          : feat
      ),
  };
}

/** Extracts canonical region names from a GeoJSON FeatureCollection. */
export function extractGeoFeatureNames(geoJson: any): string[] {
  if (!geoJson || !Array.isArray(geoJson.features)) return [];
  return geoJson.features
    .map((feat: any) => String(feat?.properties?.name || "").trim())
    .filter(Boolean);
}

/** Resolves a user-supplied region string (state code/name or country alias) to its canonical atlas name. */
export function resolveRegionName(raw: string, isUS: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isUS) {
    const abbr = STATE_ABBR_MAP[trimmed.toUpperCase()];
    if (abbr) return abbr;
  } else {
    const alias = WORLD_COUNTRY_ALIASES[trimmed.toLowerCase()];
    if (alias) return alias;
  }
  return trimmed;
}

function buildBaseTooltip(theme: ChartThemeColors, trigger: "axis" | "item", isLight: boolean, hasBar = false) {
  return {
    trigger,
    confine: true,
    backgroundColor: theme.tooltip,
    borderColor: theme.tooltipBorder,
    borderWidth: 1,
    padding: [8, 12],
    textStyle: {
      color: theme.tooltipText,
      fontSize: 12,
      fontFamily: CHART_FONT_FAMILY,
    },
    ...(trigger === "axis"
      ? {
          axisPointer: {
            type: hasBar ? ("shadow" as const) : ("line" as const),
            lineStyle: {
              color: theme.axis,
              width: 1,
              type: "dashed" as const,
            },
            shadowStyle: {
              color: isLight ? "rgba(99, 102, 241, 0.06)" : "rgba(139, 92, 246, 0.08)",
            },
          },
        }
      : {}),
  };
}

function buildBaseLegend(theme: ChartThemeColors, placement: "top" | "bottom" = "top") {
  const base = {
    type: "scroll" as const,
    icon: "roundRect",
    itemWidth: 10,
    itemHeight: 10,
    itemGap: 12,
    pageIconSize: 10,
    pageButtonItemGap: 4,
    pageButtonGap: 6,
    textStyle: {
      color: theme.text,
      fontSize: 11,
      fontFamily: CHART_FONT_FAMILY,
    },
    pageIconColor: theme.axis,
    pageIconInactiveColor: theme.grid,
    pageTextStyle: {
      color: theme.axis,
      fontSize: 10,
      fontFamily: CHART_FONT_FAMILY,
    },
  };

  if (placement === "bottom") {
    return {
      ...base,
      bottom: 0,
      left: "center" as const,
      padding: [2, 6, 2, 6],
    };
  }

  // Note: ECharts LegendModel uses mergeLayoutParam with ignoreSize=true, which discards
  // `right` whenever `left` is set. Reserving right clearance via `padding` guarantees the
  // scrollable legend and its `< 1/N >` pager stay completely clear of the top-right SVG button.
  return {
    ...base,
    top: 0,
    left: 4,
    padding: [5, 72, 5, 0],
  };
}

function buildCategoryXAxis(labels: string[], theme: ChartThemeColors, boundaryGap: boolean) {
  return {
    type: "category" as const,
    data: labels,
    boundaryGap,
    axisLine: {
      show: true,
      lineStyle: { color: theme.grid },
    },
    axisTick: { show: false },
    axisLabel: {
      color: theme.axis,
      fontSize: 11,
      fontFamily: CHART_FONT_FAMILY,
      hideOverlap: true,
    },
    splitLine: { show: false },
  };
}

function buildValueAxis(
  theme: ChartThemeColors,
  opts?: {
    position?: "left" | "right" | "top" | "bottom";
    showSplitLine?: boolean;
    show?: boolean;
    name?: string;
    fontSize?: number;
  }
) {
  const showSplitLine = opts?.showSplitLine ?? true;
  const fontSize = opts?.fontSize ?? 11;
  return {
    type: "value" as const,
    show: opts?.show ?? true,
    position: opts?.position,
    name: opts?.name,
    nameTextStyle: {
      color: theme.axis,
      fontSize: Math.max(9, fontSize - 1),
      fontFamily: CHART_FONT_FAMILY,
    },
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: {
      color: theme.axis,
      fontSize,
      fontFamily: CHART_FONT_FAMILY,
      hideOverlap: true,
    },
    splitLine: {
      show: showSplitLine,
      lineStyle: {
        color: theme.grid,
        type: "dashed" as const,
      },
    },
  };
}

function buildMultiEChartsOption(
  multi: MultiChartData,
  theme: ChartThemeColors,
  isLight: boolean,
  animation: boolean,
  backgroundColor: string
): EChartsOption {
  const onlyDensity =
    multi.hasDensity && multi.datasets.length > 0 && multi.datasets.every((ds) => ds.xAxisID === "xDensity");
  const hasBar = multi.datasets.some((ds) => ds.type === "bar");
  const hasCategorySeries = multi.datasets.some((ds) => ds.xAxisID !== "xDensity");

  const xAxes: any[] = [
    {
      ...buildCategoryXAxis(multi.labels, theme, hasBar || multi.labels.length <= 1),
      show: !onlyDensity,
    },
  ];
  if (multi.hasDensity) {
    xAxes.push({
      ...buildValueAxis(theme, {
        position: "top",
        showSplitLine: false,
        name: "Distribution",
        fontSize: 9,
      }),
      axisLine: { show: true, lineStyle: { color: theme.grid } },
    });
  }

  const yAxes: any[] = [
    {
      ...buildValueAxis(theme, {
        position: "left",
        showSplitLine: true,
        show: !onlyDensity,
      }),
    },
  ];

  let rightYAxisIndex = 0;
  if (multi.hasRightAxis) {
    rightYAxisIndex = yAxes.length;
    yAxes.push(
      buildValueAxis(theme, {
        position: "right",
        showSplitLine: false,
      })
    );
  }

  let densityYAxisIndex = 0;
  if (multi.hasDensity) {
    densityYAxisIndex = yAxes.length;
    yAxes.push(
      buildValueAxis(theme, {
        position: "right",
        showSplitLine: false,
        show: false,
      })
    );
  }

  const series: SeriesOption[] = multi.datasets.map((ds) => {
    const color =
      typeof ds.borderColor === "string" && ds.borderColor
        ? ds.borderColor
        : typeof ds.pointBackgroundColor === "string" && ds.pointBackgroundColor
          ? ds.pointBackgroundColor
          : typeof ds.backgroundColor === "string" && ds.backgroundColor
            ? ds.backgroundColor
            : "#6366f1";

    // Gaussian KDE Density overlay
    if (ds.xAxisID === "xDensity") {
      const points = (ds.data || []).map((pt: any) =>
        pt && typeof pt === "object" ? [pt.x, pt.y] : pt
      );
      return {
        name: ds.label,
        type: "line",
        data: points,
        xAxisIndex: 1,
        yAxisIndex: densityYAxisIndex,
        smooth: 0.35,
        showSymbol: false,
        lineStyle: { color, width: 2 },
        itemStyle: { color },
        areaStyle: {
          color: typeof ds.backgroundColor === "string" ? ds.backgroundColor : hexToRgba(color, 0.25),
        },
        z: 4,
      };
    }

    const yAxisIndex = ds.yAxisID === "y1" ? rightYAxisIndex : 0;

    // Bubble series
    if (ds.type === "bubble") {
      const bubblePoints = (ds.data || [])
        .filter((pt: any) => pt && typeof pt === "object")
        .map((pt: any) => [pt.x, pt.y, pt.r ?? 6]);

      return {
        name: ds.label,
        type: "scatter",
        xAxisIndex: 0,
        yAxisIndex,
        data: bubblePoints,
        symbolSize: (val: any) => {
          const r = Array.isArray(val) && typeof val[2] === "number" ? val[2] : 6;
          return Math.max(8, Math.min(44, r * 2));
        },
        itemStyle: {
          color: typeof ds.backgroundColor === "string" ? ds.backgroundColor : hexToRgba(color, 0.6),
          borderColor: color,
          borderWidth: 1.5,
        },
        emphasis: {
          scale: 1.15,
        },
        z: 3,
      };
    }

    // Scatter points inside multi chart (showLine === false)
    if (ds.showLine === false) {
      const scatterPoints = (ds.data || []).map((val: any, idx: number) =>
        val === null || val === undefined ? null : [multi.labels[idx] ?? String(idx + 1), val]
      );
      return {
        name: ds.label,
        type: "scatter",
        xAxisIndex: 0,
        yAxisIndex,
        data: scatterPoints.filter((pt) => pt !== null),
        symbolSize: 10,
        itemStyle: {
          color,
          borderColor: theme.cutout,
          borderWidth: 1.5,
        },
        emphasis: {
          scale: 1.3,
        },
        z: 3,
      };
    }

    // Stacked area series
    if (ds.type === "line" && ds.fill === true) {
      return {
        name: ds.label,
        type: "line",
        xAxisIndex: 0,
        yAxisIndex,
        data: ds.data,
        stack: ds.stack || "stacked_area",
        smooth: 0.3,
        showSymbol: multi.labels.length <= 25,
        symbol: "circle",
        symbolSize: 5,
        lineStyle: { color, width: 2 },
        itemStyle: { color, borderColor: theme.cutout, borderWidth: 1 },
        areaStyle: {
          color: typeof ds.backgroundColor === "string" ? ds.backgroundColor : hexToRgba(color, 0.35),
        },
        z: 1,
      };
    }

    // Standard line series
    if (ds.type === "line") {
      return {
        name: ds.label,
        type: "line",
        xAxisIndex: 0,
        yAxisIndex,
        data: ds.data,
        smooth: 0.3,
        connectNulls: Boolean(ds.spanGaps),
        showSymbol: multi.labels.length <= 30,
        symbol: "circle",
        symbolSize: 6,
        lineStyle: { color, width: 2.2 },
        itemStyle: { color, borderColor: theme.cutout, borderWidth: 1.5 },
        z: 3,
      };
    }

    // Bar series
    return {
      name: ds.label,
      type: "bar",
      xAxisIndex: 0,
      yAxisIndex,
      data: ds.data,
      barMaxWidth: 40,
      itemStyle: {
        color: typeof ds.backgroundColor === "string" ? ds.backgroundColor : hexToRgba(color, 0.8),
        borderColor: color,
        borderWidth: 1,
        borderRadius: [4, 4, 0, 0],
      },
      emphasis: {
        itemStyle: {
          shadowBlur: 10,
          shadowColor: isLight ? "rgba(15, 23, 42, 0.16)" : "rgba(0, 0, 0, 0.45)",
        },
      },
      z: 2,
    };
  });

  return {
    backgroundColor,
    animation,
    animationDuration: 450,
    animationEasing: "cubicOut",
    textStyle: {
      fontFamily: CHART_FONT_FAMILY,
      color: theme.text,
    },
    tooltip: buildBaseTooltip(theme, hasCategorySeries ? "axis" : "item", isLight, hasBar),
    legend: buildBaseLegend(theme),
    grid: {
      top: multi.hasDensity ? 52 : 38,
      left: 12,
      right: multi.hasRightAxis ? 14 : 16,
      bottom: 10,
      containLabel: true,
    },
    xAxis: xAxes,
    yAxis: yAxes,
    series,
  };
}

function buildChoroplethEChartsOption(
  data: any[],
  isUS: boolean,
  xKey: string | undefined,
  yKey: string | undefined,
  regionNames: string[] | undefined,
  theme: ChartThemeColors,
  isLight: boolean,
  animation: boolean,
  backgroundColor: string
): EChartsOption {
  const inferred = inferChartKeys(data, xKey, yKey);
  const valueByLowerName = new Map<string, number>();
  const canonicalOrder: Array<{ name: string; value: number }> = [];
  const seenCanonical = new Set<string>();

  for (const item of data) {
    const rawGeo = inferred.xKey ? String(get(item, inferred.xKey) ?? "").trim() : "";
    if (!rawGeo) continue;
    const numVal = inferred.yKey ? valueToNumber(get(item, inferred.yKey), 0) : valueToNumber(item, 0);
    const lower = rawGeo.toLowerCase();
    const canonical = resolveRegionName(rawGeo, isUS);
    const canonicalLower = canonical.toLowerCase();

    if (!valueByLowerName.has(lower)) {
      valueByLowerName.set(lower, numVal);
    }
    if (!valueByLowerName.has(canonicalLower)) {
      valueByLowerName.set(canonicalLower, numVal);
    }
    if (!seenCanonical.has(canonicalLower)) {
      seenCanonical.add(canonicalLower);
      canonicalOrder.push({ name: canonical, value: numVal });
    }
  }

  const mapData =
    Array.isArray(regionNames) && regionNames.length > 0
      ? regionNames.map((featName) => ({
          name: featName,
          value: valueByLowerName.get(featName.toLowerCase()) ?? 0,
        }))
      : canonicalOrder;

  const numericValues = mapData.map((d) => d.value).filter((v) => Number.isFinite(v));
  const minVal = numericValues.length > 0 ? Math.min(0, ...numericValues) : 0;
  const rawMax = numericValues.length > 0 ? Math.max(...numericValues) : 1;
  const maxVal = rawMax > minVal ? rawMax : minVal + 1;

  const metricLabel = inferred.yKey || "Value";

  return {
    backgroundColor,
    animation,
    animationDuration: 450,
    textStyle: {
      fontFamily: CHART_FONT_FAMILY,
      color: theme.text,
    },
    tooltip: {
      ...buildBaseTooltip(theme, "item", isLight),
      formatter: (params: any) => {
        const region = escapeXml(params?.name || "Unknown");
        const val = typeof params?.value === "number" && Number.isFinite(params.value) ? params.value : 0;
        const seriesTitle = escapeXml(params?.seriesName || metricLabel);
        return `<div style="font-weight:600;margin-bottom:2px">${region}</div><div style="opacity:0.85">${seriesTitle}: <strong>${val.toLocaleString()}</strong></div>`;
      },
    },
    visualMap: {
      type: "continuous",
      min: minVal,
      max: maxVal,
      calculable: false,
      orient: "horizontal",
      left: "center",
      bottom: 2,
      itemWidth: 10,
      itemHeight: 88,
      text: [formatCompactNumber(maxVal), formatCompactNumber(minVal)],
      textStyle: {
        color: theme.axis,
        fontSize: 10,
        fontFamily: CHART_FONT_FAMILY,
      },
      inRange: {
        color: isLight
          ? ["#dbeafe", "#818cf8", "#9333ea", "#db2777"]
          : ["#1e293b", "#4f46e5", "#9333ea", "#ec4899"],
      },
    },
    series: [
      {
        name: metricLabel,
        type: "map",
        map: isUS ? US_MAP_NAME : WORLD_MAP_NAME,
        roam: true,
        scaleLimit: { min: 0.85, max: 6 },
        layoutCenter: ["50%", "43%"],
        layoutSize: isUS ? "92%" : "94%",
        itemStyle: {
          areaColor: isLight ? "#e2e8f0" : "#181826",
          borderColor: isLight ? "#94a3b8" : "#2e2e45",
          borderWidth: 0.7,
        },
        emphasis: {
          label: {
            show: true,
            color: theme.tooltipText,
            fontSize: 11,
            fontWeight: 600,
          },
          itemStyle: {
            areaColor: isLight ? "#a855f7" : "#c084fc",
            borderColor: isLight ? "#4c1d95" : "#f5f3ff",
            borderWidth: 1.2,
          },
        },
        select: { disabled: true },
        data: mapData,
      },
    ],
  };
}

/**
 * Pure, deterministic Apache ECharts option builder for all SolidFlow dashboard chart types:
 * `bar`, `line`, `pie`, `doughnut`, `scatter`, `multi`, `choropleth-us`, and `choropleth-world`.
 */
export function buildEChartsOption(params: BuildEChartsOptionParams): EChartsOption {
  const theme = params.theme ?? getChartThemeColors();
  const isLight = isLightChartTheme(theme);
  const animation = params.animation ?? true;
  const backgroundColor = params.backgroundColor ?? "transparent";
  const normalizedData = normalizeDataArray(params.data);
  const effType = effectiveChartType(params.chartType, params.chartSeries);
  const isMixed =
    (effType === "bar" || effType === "line" || effType === "multi") &&
    Array.isArray(params.chartSeries);

  if (isMixed) {
    const multi =
      params.multiData ??
      buildMultiChartData(
        params.dataBySource || normalizedData,
        params.xKey,
        params.chartSeries || []
      );
    if (multi.datasets.length === 0) {
      return {
        backgroundColor,
        animation,
        series: [],
      };
    }
    return buildMultiEChartsOption(multi, theme, isLight, animation, backgroundColor);
  }

  if (normalizedData.length === 0) {
    return {
      backgroundColor,
      animation,
      series: [],
    };
  }

  if (effType === "choropleth-us" || effType === "choropleth-world") {
    return buildChoroplethEChartsOption(
      normalizedData,
      effType === "choropleth-us",
      params.xKey,
      params.yKey,
      params.regionNames,
      theme,
      isLight,
      animation,
      backgroundColor
    );
  }

  const inferred = inferChartKeys(normalizedData, params.xKey, params.yKey);
  const isBlue = params.accentColor === "blue";
  const metricLabel = inferred.yKey || "Value";

  if (effType === "scatter") {
    const points: Array<[number, number]> = [];
    for (let i = 0; i < normalizedData.length; i++) {
      const item = normalizedData[i];
      if (item && typeof item === "object") {
        points.push([
          inferred.xKey ? valueToNumber(get(item, inferred.xKey), i) : i,
          inferred.yKey ? valueToNumber(get(item, inferred.yKey), 0) : valueToNumber(item, 0),
        ]);
      } else {
        points.push([i, valueToNumber(item, 0)]);
      }
    }
    const scatterColor = isBlue ? "#3b82f6" : "#a855f7";
    const xFieldLabel = escapeXml(inferred.xKey || "X");
    const yFieldLabel = escapeXml(metricLabel);

    return {
      backgroundColor,
      animation,
      animationDuration: 450,
      textStyle: {
        fontFamily: CHART_FONT_FAMILY,
        color: theme.text,
      },
      tooltip: {
        ...buildBaseTooltip(theme, "item", isLight),
        formatter: (params: any) => {
          const val = Array.isArray(params?.value) ? params.value : [];
          const xVal =
            typeof val[0] === "number" && Number.isFinite(val[0])
              ? val[0].toLocaleString()
              : escapeXml(val[0] ?? "");
          const yVal =
            typeof val[1] === "number" && Number.isFinite(val[1])
              ? val[1].toLocaleString()
              : escapeXml(val[1] ?? "");
          return `<div style="font-weight:600;margin-bottom:2px">${yFieldLabel}</div><div style="opacity:0.85">${xFieldLabel}: <strong>${xVal}</strong></div><div style="opacity:0.85">${yFieldLabel}: <strong>${yVal}</strong></div>`;
        },
      },
      legend: buildBaseLegend(theme),
      grid: {
        top: 38,
        left: 14,
        right: 18,
        bottom: 12,
        containLabel: true,
      },
      xAxis: buildValueAxis(theme, {
        position: "bottom",
        showSplitLine: true,
      }),
      yAxis: buildValueAxis(theme, {
        position: "left",
        showSplitLine: true,
      }),
      series: [
        {
          name: metricLabel,
          type: "scatter",
          data: points,
          symbolSize: 9,
          itemStyle: {
            color: hexToRgba(scatterColor, 0.82),
            borderColor: scatterColor,
            borderWidth: 1.5,
          },
          emphasis: {
            scale: 1.35,
          },
        },
      ],
    };
  }

  const labels: string[] = [];
  const points: number[] = [];
  for (let i = 0; i < normalizedData.length; i++) {
    const item = normalizedData[i];
    if (item && typeof item === "object") {
      labels.push(inferred.xKey ? valueToLabel(get(item, inferred.xKey), i) : String(i + 1));
      points.push(inferred.yKey ? valueToNumber(get(item, inferred.yKey), 0) : i + 1);
    } else {
      labels.push(String(i + 1));
      points.push(valueToNumber(item, 0));
    }
  }

  if (effType === "pie" || effType === "doughnut") {
    const palette = isBlue ? BLUE_PIE_COLORS : PURPLE_PIE_COLORS;
    const isDoughnut = effType === "doughnut";
    return {
      backgroundColor,
      animation,
      animationDuration: 500,
      textStyle: {
        fontFamily: CHART_FONT_FAMILY,
        color: theme.text,
      },
      tooltip: {
        ...buildBaseTooltip(theme, "item", isLight),
        formatter: "{b}: {c} ({d}%)",
      },
      legend: buildBaseLegend(theme, "bottom"),
      series: [
        {
          name: metricLabel,
          type: "pie",
          radius: isDoughnut ? ["45%", "72%"] : ["0%", "72%"],
          center: ["50%", "42%"],
          avoidLabelOverlap: true,
          padAngle: 1.5,
          itemStyle: {
            borderRadius: 4,
            borderColor: theme.cutout,
            borderWidth: 2,
          },
          label: {
            show: false,
          },
          labelLine: {
            show: false,
          },
          emphasis: {
            scale: true,
            scaleSize: 5,
            itemStyle: {
              shadowBlur: 14,
              shadowColor: isLight ? "rgba(15, 23, 42, 0.2)" : "rgba(0, 0, 0, 0.45)",
            },
          },
          data: labels.map((name, i) => ({
            name,
            value: points[i],
            itemStyle: { color: palette[i % palette.length] },
          })),
        },
      ],
    };
  }

  const isLine = effType === "line";

  if (isLine) {
    const lineColor = isBlue ? "#3b82f6" : "#a855f7";
    return {
      backgroundColor,
      animation,
      animationDuration: 450,
      animationEasing: "cubicOut",
      textStyle: {
        fontFamily: CHART_FONT_FAMILY,
        color: theme.text,
      },
      tooltip: buildBaseTooltip(theme, "axis", isLight, false),
      legend: buildBaseLegend(theme),
      grid: {
        top: 38,
        left: 12,
        right: 16,
        bottom: 10,
        containLabel: true,
      },
      xAxis: buildCategoryXAxis(labels, theme, labels.length <= 1),
      yAxis: buildValueAxis(theme, { position: "left", showSplitLine: true }),
      series: [
        {
          name: metricLabel,
          type: "line",
          data: points,
          smooth: 0.3,
          showSymbol: points.length <= 30,
          symbol: "circle",
          symbolSize: 6,
          lineStyle: {
            color: lineColor,
            width: 2.5,
          },
          itemStyle: {
            color: lineColor,
            borderColor: theme.cutout,
            borderWidth: 1.5,
          },
          areaStyle: {
            color: {
              type: "linear",
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: hexToRgba(lineColor, isLight ? 0.24 : 0.3) },
                { offset: 1, color: hexToRgba(lineColor, 0.02) },
              ],
            },
          },
        },
      ],
    };
  }

  // Default: bar
  const barColor = isBlue ? "#3b82f6" : "#6366f1";
  return {
    backgroundColor,
    animation,
    animationDuration: 450,
    animationEasing: "cubicOut",
    textStyle: {
      fontFamily: CHART_FONT_FAMILY,
      color: theme.text,
    },
    tooltip: buildBaseTooltip(theme, "axis", isLight, true),
    legend: buildBaseLegend(theme),
    grid: {
      top: 38,
      left: 12,
      right: 16,
      bottom: 10,
      containLabel: true,
    },
    xAxis: buildCategoryXAxis(labels, theme, true),
    yAxis: buildValueAxis(theme, { position: "left", showSplitLine: true }),
    series: [
      {
        name: metricLabel,
        type: "bar",
        data: points,
        barMaxWidth: 42,
        itemStyle: {
          color: hexToRgba(barColor, isLight ? 0.85 : 0.8),
          borderColor: barColor,
          borderWidth: 1,
          borderRadius: [5, 5, 0, 0],
        },
        emphasis: {
          itemStyle: {
            color: barColor,
            shadowBlur: 12,
            shadowColor: hexToRgba(barColor, 0.35),
          },
        },
      },
    ],
  };
}
