import type { EChartsOption } from "echarts";
import type { ChartThemeColors } from "~/lib/theme";

/**
 * Client- and server-safe helpers for full Apache ECharts 6 JSON options:
 * - Pure-JSON safety validation & XSS sanitization (no JS eval/functions)
 * - Declarative tiled watermarks (offscreen <canvas> pattern in browser,
 *   repeating rotated graphic text elements for SSR SVG exports)
 * - Live workflow data binding ("$data", "$data_2d", "$columns", auto dataset.source)
 * - On-demand US/World map requirement detection
 * - Non-destructive dark/light theme defaults for all ECharts 6 coordinate systems
 *
 * Must NOT import server-only modules or runtime `echarts`.
 */

export interface WatermarkConfig {
  text: string;
  color?: string;
  opacity?: number;
  fontSize?: number;
  fontFamily?: string;
  rotate?: number;
  width?: number;
  height?: number;
}

export type EChartsOptionInput = Record<string, any> | string | null | undefined;

export interface RequiredEChartsMap {
  alias: string;
  kind: "us" | "world";
}

const FORBIDDEN_OPTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SOLIDFLOW_DEFAULT_COLORS = [
  "#a855f7",
  "#6366f1",
  "#ec4899",
  "#14b8a6",
  "#f59e0b",
  "#3b82f6",
  "#84cc16",
  "#f43f5e",
];

const CHART_FONT_FAMILY =
  "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

const US_MAP_ALIASES = new Set(["solidflow-us", "us", "usa", "united states", "united states of america"]);
const WORLD_MAP_ALIASES = new Set(["solidflow-world", "world"]);

function isPlainObject(val: unknown): val is Record<string, any> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * Returns true if `val` is a plain object that looks like an ECharts 6 option.
 */
export function isRawEChartsOptionObject(val: unknown): val is Record<string, any> {
  if (!isPlainObject(val)) return false;
  return (
    "series" in val ||
    "dataset" in val ||
    "matrix" in val ||
    "graphic" in val ||
    "baseOption" in val
  );
}

export function isUnsafeOptionString(val: string): boolean {
  const low = val.trim().toLowerCase();
  if (
    low.startsWith("function(") ||
    low.startsWith("function (") ||
    low.includes("javascript:") ||
    low.includes("vbscript:") ||
    low.includes("data:text/html") ||
    low.includes("=> {")
  ) {
    return true;
  }
  if (low.includes("data:image/svg+xml")) {
    let decoded = low;
    try {
      decoded = decodeURIComponent(low);
    } catch {
      // Keep raw lowercase string if malformed percent-encoding
    }
    if (decoded.includes("<script") || /\son[a-z]+\s*=/.test(decoded)) {
      return true;
    }
  }
  return false;
}

/**
 * Recursively strips forbidden keys, functions, and unsafe strings from a JSON option value.
 */
export function sanitizeJsonValue(val: any): any {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === "boolean" || t === "number") {
    return Number.isFinite(val) || t === "boolean" ? val : undefined;
  }
  if (t === "string") {
    return isUnsafeOptionString(val) ? undefined : val;
  }
  if (t === "function" || t === "symbol" || t === "bigint") {
    return undefined;
  }
  if (Array.isArray(val)) {
    const out: any[] = [];
    for (const item of val) {
      const cleaned = sanitizeJsonValue(item);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (t === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_OPTION_KEYS.has(k)) continue;
      const cleaned = sanitizeJsonValue(v);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return undefined;
}

function findUnsafeReason(value: unknown, path = "$"): string | null {
  if (typeof value === "string") {
    if (isUnsafeOptionString(value)) {
      return `Unsafe script or URL is not permitted at ${path}.`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const reason = findUnsafeReason(value[i], `${path}[${i}]`);
      if (reason) return reason;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_OPTION_KEYS.has(k)) {
        return `Forbidden key "${k}" at ${path}.`;
      }
      const reason = findUnsafeReason(v, `${path}.${k}`);
      if (reason) return reason;
    }
  }
  return null;
}

/**
 * Parses and strictly validates an ECharts 6 JSON option string or object.
 */
export function parseRawEChartsOption(
  raw: EChartsOptionInput
): { option: Record<string, any> | null; error?: string } {
  if (raw === null || raw === undefined) {
    return { option: null, error: "ECharts option is empty." };
  }

  let parsed: any = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { option: null, error: "ECharts option JSON is empty." };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err: any) {
      return {
        option: null,
        error: `Invalid JSON: ${err?.message || "unable to parse option"}.`,
      };
    }
  }

  if (!isPlainObject(parsed)) {
    return { option: null, error: "ECharts option must be a JSON object." };
  }

  if (!isRawEChartsOptionObject(parsed)) {
    return {
      option: null,
      error:
        'ECharts option must include at least one of "series", "dataset", "matrix", "graphic", or "baseOption".',
    };
  }

  const unsafe = findUnsafeReason(parsed);
  if (unsafe) {
    return { option: null, error: unsafe };
  }

  const cleaned = sanitizeJsonValue(parsed);
  if (!isPlainObject(cleaned)) {
    return { option: null, error: "ECharts option could not be sanitized." };
  }

  return { option: cleaned };
}

/**
 * Converts an array of row objects into a 2D `[headers, ...values]` array for ECharts `dataset.source`.
 */
export function rowsTo2DDatasetSource(rows: any[]): any[][] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const headerSet = new Set<string>();
  const objectRows: Record<string, any>[] = [];

  for (const row of rows) {
    if (Array.isArray(row)) {
      return rows.map((r) => (Array.isArray(r) ? [...r] : [r]));
    }
    if (isPlainObject(row)) {
      objectRows.push(row);
      for (const k of Object.keys(row)) {
        headerSet.add(k);
      }
    }
  }

  if (objectRows.length === 0) return [];
  const headers = Array.from(headerSet);
  const out: any[][] = [headers];
  for (const row of objectRows) {
    out.push(headers.map((h) => (row[h] !== undefined ? row[h] : null)));
  }
  return out;
}

function collectColumns(rows: any[]): string[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const cols = new Set<string>();
  for (const row of rows) {
    if (isPlainObject(row)) {
      for (const k of Object.keys(row)) {
        cols.add(k);
      }
    }
  }
  return Array.from(cols);
}

function substituteDataPlaceholders(
  val: any,
  rows: any[],
  rows2d: any[][],
  columns: string[]
): any {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "$data" || trimmed === "{{data}}") {
      return rows;
    }
    if (trimmed === "$data_2d" || trimmed === "{{data_2d}}") {
      return rows2d;
    }
    if (trimmed === "$columns" || trimmed === "{{columns}}") {
      return columns;
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => substituteDataPlaceholders(item, rows, rows2d, columns));
  }
  if (isPlainObject(val)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = substituteDataPlaceholders(v, rows, rows2d, columns);
    }
    return out;
  }
  return val;
}

/**
 * Binds live workflow rows into an ECharts 6 option declaratively:
 * - If `option` is absent/empty and `rawResponse` is itself a valid ECharts option, returns it directly.
 * - Replaces exact string placeholders "$data"/"{{data}}", "$data_2d"/"{{data_2d}}", "$columns"/"{{columns}}".
 * - Auto-injects `rows` into `dataset.source` (or `dataset[0].source`) when omitted.
 */
export function bindDataToEChartsOption(
  option: Record<string, any> | null | undefined,
  data?: any[],
  rawResponse?: any
): Record<string, any> {
  if (
    (!option || Object.keys(option).length === 0) &&
    isRawEChartsOptionObject(rawResponse)
  ) {
    return rawResponse;
  }

  const base = isPlainObject(option) ? option : {};
  const rows = Array.isArray(data) ? data : [];
  const rows2d = rowsTo2DDatasetSource(rows);
  const columns = collectColumns(rows);

  const bound = substituteDataPlaceholders(base, rows, rows2d, columns) as Record<string, any>;

  if (rows.length > 0 && bound.dataset !== undefined) {
    if (isPlainObject(bound.dataset) && bound.dataset.source === undefined) {
      bound.dataset = { ...bound.dataset, source: rows };
    } else if (
      Array.isArray(bound.dataset) &&
      bound.dataset.length > 0 &&
      isPlainObject(bound.dataset[0]) &&
      bound.dataset[0].source === undefined
    ) {
      bound.dataset = [
        { ...bound.dataset[0], source: rows },
        ...bound.dataset.slice(1),
      ];
    }
  }

  return bound;
}

/**
 * Scans an ECharts option (`geo` and `series[*].map`) for US or World map references
 * so TopoJSON assets can be registered on demand under the exact alias used by the option.
 */
export function detectRequiredEChartsMaps(option: Record<string, any>): RequiredEChartsMap[] {
  if (!isPlainObject(option)) return [];
  const found = new Map<string, RequiredEChartsMap>();

  const inspectMapName = (rawMap: unknown) => {
    if (typeof rawMap !== "string") return;
    const alias = rawMap.trim();
    if (!alias || found.has(alias)) return;
    const low = alias.toLowerCase();
    if (US_MAP_ALIASES.has(low)) {
      found.set(alias, { alias, kind: "us" });
    } else if (WORLD_MAP_ALIASES.has(low)) {
      found.set(alias, { alias, kind: "world" });
    }
  };

  if (isPlainObject(option.geo)) {
    inspectMapName(option.geo.map);
  } else if (Array.isArray(option.geo)) {
    for (const g of option.geo) {
      if (isPlainObject(g)) inspectMapName(g.map);
    }
  }

  if (Array.isArray(option.series)) {
    for (const s of option.series) {
      if (isPlainObject(s)) inspectMapName(s.map);
    }
  }

  return Array.from(found.values());
}

/**
 * Extracts declarative watermark configuration from either top-level `option.watermark`
 * or `option.backgroundColor: { type: "watermark", text, ... }`.
 */
export function extractWatermarkConfig(option: Record<string, any>): WatermarkConfig | null {
  if (!isPlainObject(option)) return null;

  const parseObj = (raw: any): WatermarkConfig | null => {
    if (typeof raw === "string") {
      const text = raw.trim();
      return text ? { text } : null;
    }
    if (!isPlainObject(raw)) return null;
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (!text) return null;
    return {
      text,
      color: typeof raw.color === "string" && raw.color.trim() ? raw.color.trim() : undefined,
      opacity:
        typeof raw.opacity === "number" && Number.isFinite(raw.opacity)
          ? Math.min(Math.max(raw.opacity, 0.02), 1)
          : undefined,
      fontSize:
        typeof raw.fontSize === "number" && Number.isFinite(raw.fontSize) && raw.fontSize > 0
          ? Math.min(Math.max(raw.fontSize, 8), 96)
          : undefined,
      fontFamily:
        typeof raw.fontFamily === "string" && raw.fontFamily.trim()
          ? raw.fontFamily.trim()
          : undefined,
      rotate:
        typeof raw.rotate === "number" && Number.isFinite(raw.rotate)
          ? raw.rotate
          : undefined,
      width:
        typeof raw.width === "number" && Number.isFinite(raw.width) && raw.width > 0
          ? Math.min(Math.max(raw.width, 60), 800)
          : undefined,
      height:
        typeof raw.height === "number" && Number.isFinite(raw.height) && raw.height > 0
          ? Math.min(Math.max(raw.height, 40), 800)
          : undefined,
    };
  };

  if (option.watermark !== undefined) {
    const parsed = parseObj(option.watermark);
    if (parsed) return parsed;
  }

  if (
    isPlainObject(option.backgroundColor) &&
    String(option.backgroundColor.type || "").toLowerCase() === "watermark"
  ) {
    return parseObj(option.backgroundColor);
  }

  return null;
}

/**
 * Creates a repeating offscreen `<canvas>` pattern matching Apache ECharts' `c=watermark` example.
 * Returns `null` during SSR.
 */
export function createCanvasWatermarkPattern(
  wm: WatermarkConfig,
  theme: ChartThemeColors
): Record<string, any> | null {
  if (typeof document === "undefined") return null;
  const text = (wm.text || "").trim();
  if (!text) return null;

  const width = wm.width ?? 220;
  const height = wm.height ?? 140;
  const fontSize = wm.fontSize ?? 16;
  const opacity = wm.opacity ?? 0.14;
  const rotateDeg = wm.rotate ?? -25;
  const fontFamily = wm.fontFamily || CHART_FONT_FAMILY;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.clearRect(0, 0, width, height);
  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.translate(width / 2, height / 2);
  ctx.rotate((rotateDeg * Math.PI) / 180);
  ctx.font = `600 ${fontSize}px ${fontFamily}`;
  ctx.fillStyle = wm.color || theme.text;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, 0, 0);
  ctx.restore();

  return {
    type: "pattern",
    image: canvas,
    repeat: "repeat",
  };
}

/**
 * Generates repeating low-opacity rotated ECharts `graphic` text elements so
 * SSR SVG exports preserve declarative watermarks without DOM `<canvas>`.
 */
export function createSvgWatermarkGraphics(
  wm: WatermarkConfig,
  theme: ChartThemeColors,
  width = 640,
  height = 360
): any[] {
  const text = (wm.text || "").trim();
  if (!text) return [];

  const stepX = wm.width ?? 220;
  const stepY = wm.height ?? 140;
  const fontSize = wm.fontSize ?? 16;
  const opacity = wm.opacity ?? 0.14;
  const rotateDeg = wm.rotate ?? -25;
  const rotationRad = (-rotateDeg * Math.PI) / 180;
  const fontFamily = wm.fontFamily || CHART_FONT_FAMILY;
  const color = wm.color || theme.text;

  const items: any[] = [];
  const maxCols = Math.min(Math.ceil(width / stepX) + 1, 10);
  const maxRows = Math.min(Math.ceil(height / stepY) + 1, 10);

  for (let row = 0; row < maxRows; row++) {
    for (let col = 0; col < maxCols; col++) {
      items.push({
        type: "text",
        silent: true,
        z: -10,
        left: col * stepX + Math.round(stepX * 0.15),
        top: row * stepY + Math.round(stepY * 0.35),
        rotation: rotationRad,
        style: {
          text,
          fill: color,
          opacity,
          font: `600 ${fontSize}px ${fontFamily}`,
        },
      });
    }
  }
  return items;
}

function mapOneOrMany(val: any, fn: (item: Record<string, any>) => Record<string, any>): any {
  if (Array.isArray(val)) {
    return val.map((item) => (isPlainObject(item) ? fn(item) : item));
  }
  if (isPlainObject(val)) {
    return fn(val);
  }
  return val;
}

function mergeAxisTheme(axis: any, theme: ChartThemeColors): any {
  return mapOneOrMany(axis, (item) => ({
    ...item,
    axisLabel: {
      color: theme.axis,
      ...(item.axisLabel || {}),
    },
    axisLine: {
      ...(item.axisLine || {}),
      lineStyle: {
        color: theme.grid,
        ...(item.axisLine?.lineStyle || {}),
      },
    },
    splitLine: {
      ...(item.splitLine || {}),
      lineStyle: {
        color: theme.grid,
        ...(item.splitLine?.lineStyle || {}),
      },
    },
    nameTextStyle: {
      color: theme.axis,
      ...(item.nameTextStyle || {}),
    },
  }));
}

function mergeMatrixSectionTheme(section: any, theme: ChartThemeColors): any {
  if (!isPlainObject(section)) return section;
  return {
    ...section,
    label: {
      color: theme.text,
      ...(section.label || {}),
    },
    itemStyle: {
      borderColor: theme.grid,
      ...(section.itemStyle || {}),
    },
  };
}

function mergeMatrixTheme(matrix: any, theme: ChartThemeColors): any {
  return mapOneOrMany(matrix, (m) => ({
    ...m,
    backgroundStyle: {
      borderColor: theme.grid,
      ...(m.backgroundStyle || {}),
    },
    ...(m.x ? { x: mergeMatrixSectionTheme(m.x, theme) } : {}),
    ...(m.y ? { y: mergeMatrixSectionTheme(m.y, theme) } : {}),
    ...(m.body ? { body: mergeMatrixSectionTheme(m.body, theme) } : {}),
    ...(m.corner ? { corner: mergeMatrixSectionTheme(m.corner, theme) } : {}),
  }));
}

/**
 * Sanitizes a pure-JSON ECharts 6 option, expands declarative watermarks
 * (canvas pattern in browser, graphic text grid for SVG export), and applies
 * non-destructive dark/light theme defaults across all ECharts 6 components.
 */
export function prepareRawEChartsOption(
  rawOption: Record<string, any>,
  theme: ChartThemeColors,
  opts?: {
    animation?: boolean;
    backgroundColor?: string;
    forSvgExport?: boolean;
    svgWidth?: number;
    svgHeight?: number;
  }
): EChartsOption {
  const clean = (sanitizeJsonValue(rawOption) || {}) as Record<string, any>;
  const watermark = extractWatermarkConfig(clean);

  // Strip non-ECharts declarative watermark key before passing option to ECharts
  const rest: Record<string, any> = { ...clean };
  delete rest.watermark;

  let resolvedBg: any = opts?.backgroundColor ?? rest.backgroundColor ?? "transparent";
  if (
    isPlainObject(resolvedBg) &&
    String(resolvedBg.type || "").toLowerCase() === "watermark"
  ) {
    resolvedBg = opts?.backgroundColor ?? "transparent";
  }

  let extraWatermarkGraphics: any[] = [];
  if (watermark) {
    if (opts?.forSvgExport) {
      extraWatermarkGraphics = createSvgWatermarkGraphics(
        watermark,
        theme,
        opts.svgWidth ?? 640,
        opts.svgHeight ?? 360
      );
    } else if (typeof document !== "undefined") {
      const pattern = createCanvasWatermarkPattern(watermark, theme);
      if (pattern) {
        resolvedBg = pattern;
      }
    }
  }

  const result: Record<string, any> = {
    color: SOLIDFLOW_DEFAULT_COLORS,
    ...rest,
    backgroundColor: resolvedBg,
    textStyle: {
      color: theme.text,
      fontFamily: CHART_FONT_FAMILY,
      ...(rest.textStyle || {}),
    },
  };

  if (opts?.animation !== undefined) {
    result.animation = opts.animation;
  }

  if (extraWatermarkGraphics.length > 0) {
    const existingGraphic = rest.graphic;
    if (Array.isArray(existingGraphic)) {
      result.graphic = [...extraWatermarkGraphics, ...existingGraphic];
    } else if (isPlainObject(existingGraphic)) {
      result.graphic = [...extraWatermarkGraphics, existingGraphic];
    } else {
      result.graphic = extraWatermarkGraphics;
    }
  }

  if (rest.tooltip !== false) {
    result.tooltip = {
      backgroundColor: theme.tooltip,
      borderColor: theme.tooltipBorder,
      borderWidth: 1,
      textStyle: {
        color: theme.tooltipText,
        fontFamily: CHART_FONT_FAMILY,
        ...(isPlainObject(rest.tooltip?.textStyle) ? rest.tooltip.textStyle : {}),
      },
      ...(isPlainObject(rest.tooltip) ? rest.tooltip : {}),
    };
  }

  if (rest.legend !== undefined) {
    result.legend = mapOneOrMany(rest.legend, (leg) => ({
      ...leg,
      textStyle: {
        color: theme.text,
        ...(leg.textStyle || {}),
      },
    }));
  }

  if (rest.title !== undefined) {
    result.title = mapOneOrMany(rest.title, (t) => ({
      ...t,
      textStyle: {
        color: theme.text,
        fontSize: 13,
        fontWeight: 600,
        ...(t.textStyle || {}),
      },
      subtextStyle: {
        color: theme.axis,
        ...(t.subtextStyle || {}),
      },
    }));
  }

  if (rest.xAxis !== undefined) result.xAxis = mergeAxisTheme(rest.xAxis, theme);
  if (rest.yAxis !== undefined) result.yAxis = mergeAxisTheme(rest.yAxis, theme);
  if (rest.angleAxis !== undefined) result.angleAxis = mergeAxisTheme(rest.angleAxis, theme);
  if (rest.radiusAxis !== undefined) result.radiusAxis = mergeAxisTheme(rest.radiusAxis, theme);
  if (rest.singleAxis !== undefined) result.singleAxis = mergeAxisTheme(rest.singleAxis, theme);
  if (rest.parallelAxis !== undefined) result.parallelAxis = mergeAxisTheme(rest.parallelAxis, theme);

  if (rest.radar !== undefined) {
    result.radar = mapOneOrMany(rest.radar, (r) => ({
      ...r,
      axisName: {
        color: theme.axis,
        ...(r.axisName || {}),
      },
      splitLine: {
        ...(r.splitLine || {}),
        lineStyle: {
          color: theme.grid,
          ...(r.splitLine?.lineStyle || {}),
        },
      },
    }));
  }

  if (rest.visualMap !== undefined) {
    result.visualMap = mapOneOrMany(rest.visualMap, (vm) => ({
      ...vm,
      textStyle: {
        color: theme.text,
        ...(vm.textStyle || {}),
      },
    }));
  }

  if (rest.calendar !== undefined) {
    result.calendar = mapOneOrMany(rest.calendar, (cal) => ({
      ...cal,
      itemStyle: {
        borderColor: theme.grid,
        ...(cal.itemStyle || {}),
      },
      dayLabel: {
        color: theme.axis,
        ...(cal.dayLabel || {}),
      },
      monthLabel: {
        color: theme.text,
        ...(cal.monthLabel || {}),
      },
      yearLabel: {
        color: theme.text,
        ...(cal.yearLabel || {}),
      },
    }));
  }

  if (rest.matrix !== undefined) {
    result.matrix = mergeMatrixTheme(rest.matrix, theme);
  }

  if (rest.geo !== undefined) {
    result.geo = mapOneOrMany(rest.geo, (g) => ({
      ...g,
      itemStyle: {
        borderColor: theme.grid,
        ...(g.itemStyle || {}),
      },
    }));
  }

  return result as EChartsOption;
}
