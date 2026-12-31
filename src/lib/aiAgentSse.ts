/**
 * Client- and server-safe SSE frame parser, api-agent event types, and
 * page-context prefix helpers. Must NOT import server-only modules.
 */

export type ApiAgentProtocol = "http" | "grpc" | "mcp";

export interface ApiAgentManagedApp {
  id: string;
  slug: string;
  name: string;
  description: string;
  protocol: ApiAgentProtocol;
  config: Record<string, any>;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface ApiAgentDiscoveredTool {
  id: string;
  app_id: string;
  app_slug: string;
  name: string;
  qualified_name: string;
  description: string;
  protocol: ApiAgentProtocol;
  input_schema: Record<string, any>;
  metadata: Record<string, any>;
  updated_at: string;
}

export interface ApiAgentToolCallRecord {
  call_id: string;
  app_id: string;
  app_slug: string;
  tool_name: string;
  protocol: ApiAgentProtocol;
  arguments: any;
  output?: any;
  error?: string;
  success: boolean;
  duration_ms: number;
  timestamp: string;
}

export interface ApiAgentChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{ id: string; name: string; arguments: string }>;
  tool_call_id?: string | null;
  name?: string | null;
}

export interface ApiAgentSession {
  id: string;
  title?: string | null;
  app_ids: string[];
  messages: ApiAgentChatMessage[];
  created_at: string;
  updated_at: string;
}

export interface ApiAgentRun {
  id: string;
  session_id: string;
  prompt: string;
  app_ids: string[];
  status: "running" | "completed" | "failed";
  final_response?: string | null;
  tool_calls: ApiAgentToolCallRecord[];
  error?: string | null;
  created_at: string;
  completed_at?: string | null;
}

export type AgentStreamEvent =
  | {
      event: "authz";
      mode: "allow_all" | "rrm_audit" | "rrm_enforce" | string;
      allowed: boolean;
      enforced?: boolean;
      namespace?: string;
      reason?: string;
      determining_policies?: string[];
      latencyMs?: number;
    }
  | {
      event: "run_started";
      run_id: string;
      session_id: string;
      timestamp: string;
    }
  | {
      event: "thinking";
      run_id: string;
      session_id: string;
      step: number;
      message?: string | null;
      timestamp: string;
    }
  | {
      event: "tool_call_started";
      run_id: string;
      session_id: string;
      call_id: string;
      app_id: string;
      app_slug: string;
      tool_name: string;
      protocol: ApiAgentProtocol;
      arguments: any;
      timestamp: string;
    }
  | {
      event: "tool_call_progress";
      run_id: string;
      session_id: string;
      call_id: string;
      app_id: string;
      app_slug: string;
      tool_name: string;
      elapsed_ms: number;
      message?: string | null;
      timestamp: string;
    }
  | {
      event: "tool_call_completed";
      run_id: string;
      session_id: string;
      call_id: string;
      app_id: string;
      app_slug: string;
      tool_name: string;
      protocol: ApiAgentProtocol;
      output?: any;
      error?: string | null;
      success: boolean;
      duration_ms: number;
      timestamp: string;
    }
  | {
      event: "completed";
      run_id: string;
      session_id: string;
      final_response: string;
      timestamp: string;
    }
  | {
      event: "failed";
      run_id: string;
      session_id: string;
      error: string;
      timestamp: string;
    }
  | {
      event: "error";
      error: string;
      code?: string;
    };

export interface SseFrame {
  event: string;
  data: string;
}

/**
 * Incremental Server-Sent Events parser safe for arbitrary chunk boundaries.
 */
export class SseFrameParser {
  private buffer = "";

  push(chunk: string): SseFrame[] {
    if (!chunk) return [];
    this.buffer += chunk;
    const frames: SseFrame[] = [];

    // Split on blank line (\r\n\r\n or \n\n), keeping trailing partial frame in buffer
    while (true) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match) break;
      const rawBlock = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const parsed = parseRawSseBlock(rawBlock);
      if (parsed) frames.push(parsed);
    }

    return frames;
  }

  flush(): SseFrame[] {
    const remaining = this.buffer;
    this.buffer = "";
    const parsed = parseRawSseBlock(remaining);
    return parsed ? [parsed] : [];
  }
}

function parseRawSseBlock(rawBlock: string): SseFrame | null {
  if (!rawBlock) return null;
  const lines = rawBlock.split(/\r?\n/);
  let eventName = "message";
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      // Empty line or SSE comment (e.g. ": heartbeat")
      continue;
    }
    const colonIdx = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    if (field === "event") {
      eventName = value || "message";
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  return {
    event: eventName,
    data: dataLines.join("\n"),
  };
}

export function parseAgentStreamFrame(frame: SseFrame): AgentStreamEvent | null {
  if (!frame.data) return null;
  try {
    const parsed = JSON.parse(frame.data);
    if (!parsed || typeof parsed !== "object") return null;
    const eventType = typeof parsed.event === "string" ? parsed.event : frame.event;

    switch (eventType) {
      case "authz":
      case "run_started":
      case "thinking":
      case "tool_call_started":
      case "tool_call_progress":
      case "tool_call_completed":
      case "completed":
      case "failed":
      case "error":
        return { ...parsed, event: eventType } as AgentStreamEvent;
      default:
        return null;
    }
  } catch {
    if (frame.event === "error") {
      return { event: "error", error: frame.data };
    }
    return null;
  }
}

export const PAGE_CONTEXT_START = "[SolidFlow Context]";
export const PAGE_CONTEXT_END = "[/SolidFlow Context]";

export interface PageContextInfo {
  path?: string;
  title?: string;
  role?: string;
  username?: string;
  includeChartHint?: boolean;
}

export function buildAgentSystemPrompt(ctx?: PageContextInfo | null): string {
  const sections: string[] = [
    "You are the SolidFlow AI Helper orchestrating tools across registered apps.",
    [
      "Research & Visualization Guidance:",
      "- If the user asks to research a topic and visualize or build a diagram/dashboard, first call `ai-agent` (`ResearchDataset` for fast/thorough structured research, or `StartAutonomousResearch` + `GetAutonomousResearchStatus` for deep multi-round research) to gather factual structured rows, columns, sources, and SurrealDB location (`namespace`, `database`, `table_name`, `suggested_query`, `records_json`).",
      "- Next, use `solid-api` (`BuildChart` for an inline preview and/or `AddChartWidget` / `CreateDashboard` to persist a dashboard widget). For live widgets, pass `namespace`, `database`, and `suggested_query` (as `query`); fall back to `data_json` when static rows are preferred. Apply any user-requested `color` (such as `red`, `blue`, `emerald`, `purple`, `slate`).",
      "- Full Apache ECharts 6 support (pure JSON only — NEVER emit JS functions): use `BuildChart(kind=\"echarts\", echarts_option_json=...)` or fenced ```echarts blocks for inline preview, and `AddChartWidget(chart_type=\"echarts\", echarts_option_json=...)` to persist ANY ECharts 6 visualization on a dashboard. Supported pure-JSON features include: `matrix` coordinate system (MBTI/compatibility grids, tables with embedded charts), declarative `watermark: { text, opacity?, fontSize?, rotate?, color? }` (rendered as tiled canvas pattern & SVG graphic), `graphic`, multi-`grid`/`pie`/`title` composites, `sankey`, `heatmap`, `treemap`, `sunburst`, `radar`, `gauge`, `funnel`, `calendar`, `graph`, `candlestick`, `boxplot`, `parallel`, `chord`, and live SurrealQL bindings (`\"$data\"` row objects, `\"$data_2d\"` 2D dataset.source, `\"$columns\"` headers) when `query` is also provided. Use string templates (`\"{b}: {c}\"`), `rich`, `encode`, `visualMap`, and `dataset.transform` instead of JS callbacks.",
      "- Movable Spreadsheet widget: to place an interactive spreadsheet + ECharts widget on a dashboard, add a button with `widgetType: \"spreadsheet\"` and `spreadsheetConfig: { source: [[headers...], [rows...]], chartType: \"bar\"|\"line\"|\"area\"|\"pie\"|\"scatter\"|\"radar\"|\"heatmap\"|\"matrix\"|\"watermark\", viewMode: \"split\"|\"sheet\"|\"chart\", editable: true, watermarkText?: \"...\" }` via `CreateDashboard` / `UpdateDashboard`.",
      "- After creating or updating a dashboard, include a direct link `/dashboards/<id>` (and public `/p/...` URL when published) in your response.",
    ].join("\n"),
  ];

  if (ctx) {
    const meta: string[] = [];
    if (ctx.path?.trim()) meta.push(`path: ${ctx.path.trim()}`);
    if (ctx.title?.trim()) meta.push(`page_title: ${ctx.title.trim()}`);
    if (ctx.username?.trim()) meta.push(`user: ${ctx.username.trim()}`);
    if (ctx.role?.trim()) meta.push(`role: ${ctx.role.trim()}`);
    if (meta.length > 0) {
      sections.push(`Current SolidFlow Context:\n${meta.join("\n")}`);
    }
  }

  return sections.join("\n\n");
}

export function attachPageContextToPrompt(
  prompt: string,
  ctx?: PageContextInfo | null
): string {
  const cleanPrompt = (prompt || "").trim();
  if (!ctx || !cleanPrompt) return cleanPrompt;

  const lines: string[] = [];
  if (ctx.path?.trim()) lines.push(`path: ${ctx.path.trim()}`);
  if (ctx.title?.trim()) lines.push(`page_title: ${ctx.title.trim()}`);
  if (ctx.username?.trim()) lines.push(`user: ${ctx.username.trim()}`);
  if (ctx.role?.trim()) lines.push(`role: ${ctx.role.trim()}`);
  if (ctx.includeChartHint) {
    lines.push(
      "charts: To show an interactive ECharts chart inline, prefer solid-api's build_chart tool (or add_chart_widget to save a chart widget onto a SolidFlow dashboard). For external app data or custom ECharts types (gauge, radar, heatmap, treemap, funnel), emit a fenced ```solidflow-chart or ```echarts JSON block."
    );
  }

  if (lines.length === 0) return cleanPrompt;
  return `${PAGE_CONTEXT_START}\n${lines.join("\n")}\n${PAGE_CONTEXT_END}\n\n${cleanPrompt}`;
}

export function stripPageContextPrefix(content: string): string {
  if (typeof content !== "string") return "";
  const trimmed = content.trimStart();
  if (!trimmed.startsWith(PAGE_CONTEXT_START)) return content;
  const endIdx = trimmed.indexOf(PAGE_CONTEXT_END);
  if (endIdx === -1) return content;
  return trimmed.slice(endIdx + PAGE_CONTEXT_END.length).replace(/^\s+/, "");
}
