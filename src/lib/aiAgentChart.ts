import type { EChartsOption } from "echarts";
import type { ChartSeriesConfig } from "~/lib/dashboard/widgetTypes";
import type { ChartThemeColors } from "~/lib/theme";
import { isSafeHref } from "~/lib/aiAgentLinks";
import {
  isRawEChartsOptionObject,
  prepareRawEChartsOption,
  sanitizeJsonValue,
} from "~/lib/dashboard/rawECharts";

export { isSafeHref };
export const sanitizeAgentHref = isSafeHref;

/**
 * Client- and server-safe helpers for parsing, extracting, and sanitizing
 * ECharts visualizations rendered inside the SolidFlow AI Helper.
 *
 * Must NOT import server-only modules or runtime `echarts`.
 */

export interface ChartSourceMeta {
  namespace?: string;
  database?: string;
  query?: string;
  connectionId?: string;
}

export interface SolidFlowChartSpec {
  kind: "solidflow";
  title?: string;
  subtitle?: string;
  chartType: string;
  xKey?: string;
  yKey?: string;
  chartSeries?: ChartSeriesConfig[];
  data: any[];
  source?: ChartSourceMeta;
  dashboardUrl?: string;
  dashboardName?: string;
}

export interface RawEChartsSpec {
  kind: "echarts";
  title?: string;
  subtitle?: string;
  option: Record<string, any>;
  source?: ChartSourceMeta;
  dashboardUrl?: string;
  dashboardName?: string;
}

export type AiChartSpec = SolidFlowChartSpec | RawEChartsSpec;

export interface DashboardLinkRef {
  url: string;
  label: string;
  publicUrl?: string;
}

export interface ExtractedToolCharts {
  charts: AiChartSpec[];
  dashboardLinks: DashboardLinkRef[];
}

function tryParseJson(raw: unknown): any {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function parseSourceMeta(raw: any): ChartSourceMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const meta: ChartSourceMeta = {
    namespace:
      typeof raw.namespace === "string" && raw.namespace.trim()
        ? raw.namespace.trim()
        : undefined,
    database:
      typeof raw.database === "string" && raw.database.trim()
        ? raw.database.trim()
        : undefined,
    query:
      typeof raw.query === "string" && raw.query.trim()
        ? raw.query.trim()
        : undefined,
    connectionId:
      typeof raw.connectionId === "string" && raw.connectionId.trim()
        ? raw.connectionId.trim()
        : typeof raw.connection_id === "string" && raw.connection_id.trim()
          ? raw.connection_id.trim()
          : undefined,
  };
  return meta.namespace || meta.database || meta.query || meta.connectionId ? meta : undefined;
}

function normalizeChartTypeClient(raw: unknown): string {
  const clean = String(raw || "bar").trim().toLowerCase();
  if (!clean) return "bar";
  if (clean === "donut") return "doughnut";
  if (clean === "map-us" || clean === "us-map") return "choropleth-us";
  if (clean === "map-world" || clean === "world-map") return "choropleth-world";
  return clean;
}

/**
 * Parses a raw JSON object or string into a validated `AiChartSpec` (`solidflow` or `echarts`).
 */
export function parseAiChartSpec(
  raw: unknown,
  hintKind?: "solidflow" | "echarts"
): AiChartSpec | null {
  const obj = tryParseJson(raw);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }

  const declaredKind =
    typeof obj.kind === "string" ? obj.kind.trim().toLowerCase() : hintKind;

  // Explicit envelope or raw ECharts 6 option (supports series, dataset, matrix, graphic, baseOption)
  if (
    declaredKind === "echarts" ||
    (!declaredKind && (isRawEChartsOptionObject(obj) || obj.option))
  ) {
    const candidateOpt =
      obj.option && typeof obj.option === "object" && !Array.isArray(obj.option)
        ? obj.option
        : obj;

    if (!isRawEChartsOptionObject(candidateOpt)) {
      return null;
    }

    const sanitized = sanitizeJsonValue(candidateOpt);
    if (!sanitized || typeof sanitized !== "object") return null;

    return {
      kind: "echarts",
      title:
        typeof obj.title === "string"
          ? obj.title.trim() || undefined
          : typeof candidateOpt.title?.text === "string"
            ? candidateOpt.title.text.trim() || undefined
            : Array.isArray(candidateOpt.title) && typeof candidateOpt.title[0]?.text === "string"
              ? candidateOpt.title[0].text.trim() || undefined
              : undefined,
      subtitle:
        typeof obj.subtitle === "string" ? obj.subtitle.trim() || undefined : undefined,
      option: sanitized,
      source: parseSourceMeta(obj.source),
      dashboardUrl:
        sanitizeAgentHref(obj.dashboardUrl ?? obj.dashboard_url) ?? undefined,
      dashboardName:
        typeof obj.dashboardName === "string"
          ? obj.dashboardName
          : typeof obj.dashboard_name === "string"
            ? obj.dashboard_name
            : undefined,
    };
  }

  // SolidFlow <DashChart /> spec
  const hasDataArray = Array.isArray(obj.data);
  const hasSeriesArray = Array.isArray(obj.chartSeries) && obj.chartSeries.length > 0;
  if (!hasDataArray && !hasSeriesArray) {
    return null;
  }

  const sourceObj = parseSourceMeta(obj.source);

  return {
    kind: "solidflow",
    title: typeof obj.title === "string" ? obj.title.trim() || undefined : undefined,
    subtitle:
      typeof obj.subtitle === "string" ? obj.subtitle.trim() || undefined : undefined,
    chartType: normalizeChartTypeClient(obj.chartType || obj.chart_type || "bar"),
    xKey:
      typeof obj.xKey === "string"
        ? obj.xKey
        : typeof obj.x_key === "string"
          ? obj.x_key
          : undefined,
    yKey:
      typeof obj.yKey === "string"
        ? obj.yKey
        : typeof obj.y_key === "string"
          ? obj.y_key
          : undefined,
    chartSeries: Array.isArray(obj.chartSeries) ? obj.chartSeries : undefined,
    data: hasDataArray ? obj.data : [],
    source: sourceObj,
    dashboardUrl:
      sanitizeAgentHref(obj.dashboardUrl ?? obj.dashboard_url) ?? undefined,
    dashboardName:
      typeof obj.dashboardName === "string"
        ? obj.dashboardName
        : typeof obj.dashboard_name === "string"
          ? obj.dashboard_name
          : undefined,
  };
}

/**
 * Extracts canonical charts and dashboard links from any `solid-api` tool output
 * (supports MCP direct JSON, MCP `{ content: [{ type: "text", text }] }`, and gRPC
 * string-wrapped `{ chart_spec_json }` / `{ dashboard_url }` responses).
 */
export function extractChartsFromToolOutput(output: unknown): ExtractedToolCharts {
  const charts: AiChartSpec[] = [];
  const dashboardLinks: DashboardLinkRef[] = [];
  const seenUrls = new Set<string>();

  const addLink = (url: unknown, label: unknown, publicUrl?: unknown) => {
    const cleanUrl = sanitizeAgentHref(url);
    if (!cleanUrl) return;
    if (seenUrls.has(cleanUrl)) return;
    seenUrls.add(cleanUrl);
    dashboardLinks.push({
      url: cleanUrl,
      label: typeof label === "string" && label.trim() ? label.trim() : "Open Dashboard",
      publicUrl: sanitizeAgentHref(publicUrl) ?? undefined,
    });
  };

  const tryExtractDashboardCandidate = (candidate: any): boolean => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return false;
    }
    const rawName = typeof candidate.name === "string" ? candidate.name.trim() : "";
    const hasButtons =
      candidate.buttons_json !== undefined ||
      candidate.buttonsJson !== undefined ||
      Array.isArray(candidate.buttons);
    if (!rawName || !hasButtons) return false;

    const rawIdField =
      typeof candidate.id === "string" && candidate.id.trim()
        ? candidate.id.trim()
        : typeof candidate.record_id === "string" && candidate.record_id.trim()
          ? candidate.record_id.trim()
          : typeof candidate.recordId === "string" && candidate.recordId.trim()
            ? candidate.recordId.trim()
            : "";
    if (!rawIdField) return false;
    // Reject SurrealDB record IDs belonging to non-dashboard tables (e.g. "workflow:123")
    if (rawIdField.includes(":") && !rawIdField.startsWith("dashboard:")) return false;

    const dashKey = rawIdField
      .replace(/^dashboard:/, "")
      .replace(/[⟨⟩`]/g, "")
      .trim();
    if (!dashKey) return false;

    const isPublic = Boolean(candidate.is_public ?? candidate.isPublic);
    const ns = typeof candidate.namespace === "string" ? candidate.namespace.trim() : "";
    const slug = typeof candidate.slug === "string" ? candidate.slug.trim() : "";
    const derivedPublicUrl = isPublic
      ? ns && slug
        ? `/p/${encodeURIComponent(ns)}/${encodeURIComponent(slug)}`
        : `/p/${encodeURIComponent(dashKey)}`
      : undefined;

    addLink(`/dashboards/${encodeURIComponent(dashKey)}`, `Open "${rawName}"`, derivedPublicUrl);
    return true;
  };

  const inspectObject = (obj: any) => {
    if (!obj || typeof obj !== "object") return;

    // MCP content array wrapper: { content: [{ type: "text", text: "..." }] }
    if (Array.isArray(obj.content)) {
      for (const item of obj.content) {
        if (item && typeof item.text === "string") {
          const parsedText = tryParseJson(item.text);
          if (parsedText && typeof parsedText === "object") {
            inspectObject(parsedText);
          }
        }
      }
    }

    // Dashboard link from AddChartWidget / add_chart_widget
    const dashUrl = obj.dashboard_url || obj.dashboardUrl;
    const safeDashUrl = sanitizeAgentHref(dashUrl);
    const publicUrl = obj.public_url || obj.publicUrl;
    const dashName =
      obj.dashboard?.name || obj.dashboardName || obj.dashboard_name || obj.title;
    if (dashUrl) {
      addLink(dashUrl, dashName ? `Open "${dashName}"` : "Open Dashboard", publicUrl);
    } else if (!Array.isArray(obj.dashboards)) {
      // Top-level solid-api DashboardMsg (gRPC bare or prefixed `id`) or MCP DashboardRecord (`record_id`)
      if (!tryExtractDashboardCandidate(obj) && obj.dashboard) {
        tryExtractDashboardCandidate(obj.dashboard);
      }
    }

    // Direct canonical envelope (MCP build_chart)
    if (obj.__solidflow_chart__ === true) {
      const spec = parseAiChartSpec(obj);
      if (spec) {
        if (safeDashUrl && !spec.dashboardUrl) spec.dashboardUrl = safeDashUrl;
        if (dashName && !spec.dashboardName) spec.dashboardName = String(dashName);
        charts.push(spec);
      }
      return;
    }

    // Nested chart_spec object (MCP add_chart_widget)
    const nestedSpec = obj.chart_spec || obj.chartSpec;
    if (nestedSpec) {
      const spec = parseAiChartSpec(nestedSpec);
      if (spec) {
        if (safeDashUrl && !spec.dashboardUrl) spec.dashboardUrl = safeDashUrl;
        if (dashName && !spec.dashboardName) spec.dashboardName = String(dashName);
        charts.push(spec);
      }
    }

    // gRPC string-wrapped chart_spec_json (BuildChart / AddChartWidget)
    const specJson = obj.chart_spec_json || obj.chartSpecJson;
    if (typeof specJson === "string" && specJson.trim()) {
      const spec = parseAiChartSpec(specJson);
      if (spec) {
        if (safeDashUrl && !spec.dashboardUrl) spec.dashboardUrl = safeDashUrl;
        if (dashName && !spec.dashboardName) spec.dashboardName = String(dashName);
        charts.push(spec);
      }
    }
  };

  const root = tryParseJson(output);
  if (root && typeof root === "object") {
    inspectObject(root);
  }

  return { charts, dashboardLinks };
}

/**
 * Sanitizes an untrusted raw ECharts JSON option and applies SolidFlow's
 * live dark/light theme defaults without overwriting explicit user styling.
 */
export function sanitizeRawEChartsOption(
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
  return prepareRawEChartsOption(rawOption, theme, opts);
}

/**
 * Generates a stable deduplication key for a chart spec inside a chat turn.
 */
export function chartSpecKey(spec: AiChartSpec): string {
  const title = spec.title || "";
  if (spec.kind === "echarts") {
    return `echarts:${title}:${JSON.stringify(spec.option).slice(0, 120)}`;
  }
  return `solidflow:${spec.chartType}:${title}:${spec.data.length}:${spec.xKey || ""}:${spec.yKey || ""}`;
}
