import { describe, expect, test } from "bun:test";
import * as echarts from "echarts";
import {
  chartSpecKey,
  extractChartsFromToolOutput,
  isSafeHref,
  parseAiChartSpec,
  sanitizeAgentHref,
  sanitizeRawEChartsOption,
} from "./aiAgentChart";
import { parseInlineTokens } from "./aiAgentLinks";
import type { ChartThemeColors } from "./theme";

const DARK_THEME: ChartThemeColors = {
  text: "#e2e8f0",
  axis: "#94a3b8",
  grid: "#2a2a3e",
  canvas: "#101015",
  cutout: "#0a0a0f",
  tooltip: "rgba(10, 10, 15, 0.96)",
  tooltipText: "#e8e8ed",
  tooltipBorder: "#2a2a3a",
};

const LIGHT_THEME: ChartThemeColors = {
  text: "#0f172a",
  axis: "#475569",
  grid: "#e2e8f0",
  canvas: "#ffffff",
  cutout: "#f8fafc",
  tooltip: "rgba(255, 255, 255, 0.98)",
  tooltipText: "#0f172a",
  tooltipBorder: "#cbd5e1",
};

describe("aiAgentChart", () => {
  test("parseAiChartSpec handles SolidFlow specs, raw ECharts options, and rejects invalid inputs", () => {
    const sf = parseAiChartSpec(
      JSON.stringify({
        title: "Workflows by Tag",
        chartType: "donut",
        xKey: "tag",
        yKey: "count",
        data: [
          { tag: "ops", count: 5 },
          { tag: "public", count: 3 },
        ],
      }),
      "solidflow"
    );
    expect(sf?.kind).toBe("solidflow");
    if (sf?.kind === "solidflow") {
      expect(sf.chartType).toBe("doughnut");
      expect(sf.data).toHaveLength(2);
      expect(sf.xKey).toBe("tag");
    }

    const raw = parseAiChartSpec(
      {
        title: { text: "System Health" },
        series: [{ type: "gauge", data: [{ value: 82, name: "Health" }] }],
      },
      "echarts"
    );
    expect(raw?.kind).toBe("echarts");
    if (raw?.kind === "echarts") {
      expect(raw.title).toBe("System Health");
      expect(Array.isArray(raw.option.series)).toBe(true);
    }

    const matrix = parseAiChartSpec(
      {
        kind: "echarts",
        title: "MBTI Matrix",
        source: { namespace: "countries", database: "DE", query: "SELECT * FROM mbti;" },
        option: {
          watermark: { text: "SolidFlow" },
          matrix: { x: { data: ["INTJ"] }, y: { data: ["ENFP"] } },
        },
      },
      "echarts"
    );
    expect(matrix?.kind).toBe("echarts");
    if (matrix?.kind === "echarts") {
      expect(matrix.source?.namespace).toBe("countries");
      expect(matrix.source?.database).toBe("DE");
      expect(matrix.option.matrix.x.data).toEqual(["INTJ"]);
    }

    expect(parseAiChartSpec("not json")).toBeNull();
    expect(parseAiChartSpec({ foo: "bar" })).toBeNull();
    expect(parseAiChartSpec({ title: "No series" }, "echarts")).toBeNull();
  });

  test("parseAiChartSpec preserves cross-namespace source.namespace and connectionId", () => {
    const camel = parseAiChartSpec({
      title: "Research Findings",
      chartType: "bar",
      xKey: "year",
      yKey: "cases",
      data: [{ year: "2024", cases: 4 }],
      source: {
        namespace: "countries",
        database: "DE",
        query: "SELECT year, count() AS cases FROM findings GROUP BY year;",
        connectionId: "connection:surreal-main",
      },
    });
    expect(camel?.kind).toBe("solidflow");
    if (camel?.kind === "solidflow") {
      expect(camel.source).toEqual({
        namespace: "countries",
        database: "DE",
        query: "SELECT year, count() AS cases FROM findings GROUP BY year;",
        connectionId: "connection:surreal-main",
      });
    }

    const snake = parseAiChartSpec({
      title: "Research Findings 2",
      chartType: "line",
      data: [{ year: "2025", cases: 7 }],
      source: {
        namespace: "solidflow",
        database: "research",
        query: "SELECT * FROM items;",
        connection_id: "connection:alt-db",
      },
    });
    expect(snake?.kind).toBe("solidflow");
    if (snake?.kind === "solidflow") {
      expect(snake.source?.namespace).toBe("solidflow");
      expect(snake.source?.connectionId).toBe("connection:alt-db");
    }
  });

  test("extractChartsFromToolOutput detects CreateDashboard/UpdateDashboard links (bare gRPC id, prefixed id, and MCP record_id) and ignores list responses", () => {
    // Real gRPC CreateDashboard DashboardMsg with bare UUID key (canonical_id strips "dashboard:")
    const grpcBare = extractChartsFromToolOutput({
      id: "550e8400-e29b-41d4-a716-446655440000",
      name: "Energy Research",
      buttons_json: "[]",
      is_public: false,
    });
    expect(grpcBare.charts).toHaveLength(0);
    expect(grpcBare.dashboardLinks).toEqual([
      {
        url: "/dashboards/550e8400-e29b-41d4-a716-446655440000",
        label: 'Open "Energy Research"',
        publicUrl: undefined,
      },
    ]);

    // Real MCP create_dashboard / update_dashboard DashboardRecord using bare `record_id` + `buttons` array
    const mcpRecord = extractChartsFromToolOutput({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            record_id: "660f9511-f30c-52e5-b827-557766551111",
            name: "MCP Research Board",
            buttons: [],
            isPublic: true,
            namespace: "team-a",
            slug: "research-board",
          }),
        },
      ],
    });
    expect(mcpRecord.dashboardLinks).toEqual([
      {
        url: "/dashboards/660f9511-f30c-52e5-b827-557766551111",
        label: 'Open "MCP Research Board"',
        publicUrl: "/p/team-a/research-board",
      },
    ]);

    // Prefixed SurrealDB RecordId with angle brackets + namespace & slug
    const publicDash = extractChartsFromToolOutput({
      id: "dashboard:⟨def-456⟩",
      name: "Public Energy Report",
      buttons_json: '[{"id":"btn_1"}]',
      is_public: true,
      namespace: "ops",
      slug: "energy-report",
    });
    expect(publicDash.dashboardLinks).toEqual([
      {
        url: "/dashboards/def-456",
        label: 'Open "Public Energy Report"',
        publicUrl: "/p/ops/energy-report",
      },
    ]);

    // Public dashboard without namespace/slug (camelCase fields + buttons array)
    const publicIdOnly = extractChartsFromToolOutput({
      id: "dashboard:ghi-789",
      name: "Quick Board",
      buttons: [],
      isPublic: true,
    });
    expect(publicIdOnly.dashboardLinks).toEqual([
      {
        url: "/dashboards/ghi-789",
        label: 'Open "Quick Board"',
        publicUrl: "/p/ghi-789",
      },
    ]);

    // ListDashboards response must be ignored
    const listResp = extractChartsFromToolOutput({
      dashboards: [
        {
          id: "list-1",
          name: "Listed Dash",
          buttons_json: "[]",
        },
      ],
    });
    expect(listResp.dashboardLinks).toHaveLength(0);

    // Non-dashboard table record ID or object missing buttons_json/buttons must be ignored
    const nonDash = extractChartsFromToolOutput({
      id: "dashboard:meta-only",
      name: "Metadata Only",
    });
    expect(nonDash.dashboardLinks).toHaveLength(0);

    const workflowObj = extractChartsFromToolOutput({
      id: "workflow:wf-1",
      name: "Fake Workflow",
      buttons: [],
    });
    expect(workflowObj.dashboardLinks).toHaveLength(0);
  });

  test("isSafeHref, parseInlineTokens, and chart/link extractors reject XSS and open-redirect hrefs", () => {
    expect(isSafeHref("/dashboards/abc-123")).toBe("/dashboards/abc-123");
    expect(sanitizeAgentHref("/p/ops/report?tab=1")).toBe("/p/ops/report?tab=1");
    expect(isSafeHref("https://example.com/docs")).toBe("https://example.com/docs");
    expect(isSafeHref("http://localhost:3000/dashboards/1")).toBe(
      "http://localhost:3000/dashboards/1"
    );

    for (const unsafe of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "//evil.com/phish",
      "/\\evil.com/phish",
      "/dashboards/a\\b",
      "vbscript:msgbox(1)",
    ]) {
      expect(isSafeHref(unsafe)).toBeNull();
      expect(sanitizeAgentHref(unsafe)).toBeNull();
    }

    // parseInlineTokens renders safe markdown & bare internal paths as links, drops unsafe schemes to plain text
    const tokens = parseInlineTokens(
      "Open [Board](/dashboards/abc-123), [Docs](https://example.com/a), [XSS](javascript:alert(1)), [Data](data:text/html,hi), [Proto](//evil.com), [Slash](/\\evil.com), `/dashboards/code`, and /workflows/wf_1 or /p/ops/sales-2026."
    );
    const links = tokens.filter((t) => t.kind === "link");
    expect(links).toEqual([
      { kind: "link", label: "Board", href: "/dashboards/abc-123", external: false },
      { kind: "link", label: "Docs", href: "https://example.com/a", external: true },
      { kind: "link", label: "/workflows/wf_1", href: "/workflows/wf_1", external: false },
      { kind: "link", label: "/p/ops/sales-2026", href: "/p/ops/sales-2026", external: false },
    ]);
    expect(tokens.filter((t) => t.kind === "code")).toEqual([
      { kind: "code", content: "/dashboards/code" },
    ]);

    // Bare path containing backslash must NOT become a link
    const backslashTokens = parseInlineTokens("Bad /dashboards/foo\\bar path");
    expect(backslashTokens.filter((t) => t.kind === "link")).toHaveLength(0);

    // Fenced chart spec with malicious dashboardUrl must strip dashboardUrl
    const sfSpec = parseAiChartSpec({
      title: "Unsafe Link Chart",
      chartType: "bar",
      data: [{ x: "a", y: 1 }],
      dashboardUrl: "javascript:alert(1)",
    });
    expect(sfSpec?.dashboardUrl).toBeUndefined();

    const ecSpec = parseAiChartSpec(
      {
        series: [{ type: "gauge", data: [{ value: 50 }] }],
        dashboard_url: "/\\evil.com/redirect",
      },
      "echarts"
    );
    expect(ecSpec?.dashboardUrl).toBeUndefined();

    // Tool output with unsafe dashboard_url / public_url must drop unsafe links
    const unsafeOut = extractChartsFromToolOutput({
      dashboard_url: "javascript:alert(1)",
      public_url: "data:text/html,evil",
      chart_spec: {
        __solidflow_chart__: true,
        kind: "solidflow",
        title: "Safe Chart",
        chartType: "bar",
        data: [{ a: 1, b: 2 }],
      },
    });
    expect(unsafeOut.dashboardLinks).toHaveLength(0);
    expect(unsafeOut.charts).toHaveLength(1);
    expect(unsafeOut.charts[0].dashboardUrl).toBeUndefined();

    const mixedOut = extractChartsFromToolOutput({
      dashboard_url: "/dashboards/good-1",
      public_url: "//evil.com/phish",
      title: "Good Dash",
    });
    expect(mixedOut.dashboardLinks).toEqual([
      {
        url: "/dashboards/good-1",
        label: 'Open "Good Dash"',
        publicUrl: undefined,
      },
    ]);
  });

  test("extractChartsFromToolOutput supports MCP direct JSON, gRPC wrappers, and dashboard links", () => {
    // 1. Direct MCP build_chart output
    const mcpDirect = extractChartsFromToolOutput({
      __solidflow_chart__: true,
      version: 1,
      kind: "solidflow",
      title: "Users",
      chartType: "bar",
      xKey: "role",
      yKey: "count",
      data: [{ role: "admin", count: 2 }],
    });
    expect(mcpDirect.charts).toHaveLength(1);
    expect(mcpDirect.charts[0].title).toBe("Users");
    expect(mcpDirect.dashboardLinks).toHaveLength(0);

    // 2. gRPC BuildChart string-wrapped output
    const grpcBuild = extractChartsFromToolOutput({
      chart_spec_json: JSON.stringify({
        __solidflow_chart__: true,
        kind: "echarts",
        title: "Gauge",
        option: { series: [{ type: "gauge", data: [{ value: 75 }] }] },
      }),
      row_count: 0,
      summary: "Prepared",
    });
    expect(grpcBuild.charts).toHaveLength(1);
    expect(grpcBuild.charts[0].kind).toBe("echarts");

    // 3. AddChartWidget output with dashboard_url & preview chart
    const addWidget = extractChartsFromToolOutput({
      dashboard: { id: "dashboard:ops-1", name: "Ops Overview" },
      dashboard_url: "/dashboards/ops-1",
      public_url: "/p/admin/ops",
      chart_spec: {
        __solidflow_chart__: true,
        kind: "solidflow",
        title: "Orders",
        chartType: "line",
        xKey: "day",
        yKey: "total",
        data: [{ day: "Mon", total: 10 }],
      },
    });
    expect(addWidget.charts).toHaveLength(1);
    expect(addWidget.charts[0].dashboardUrl).toBe("/dashboards/ops-1");
    expect(addWidget.dashboardLinks).toEqual([
      {
        url: "/dashboards/ops-1",
        label: 'Open "Ops Overview"',
        publicUrl: "/p/admin/ops",
      },
    ]);

    expect(chartSpecKey(addWidget.charts[0])).toContain("solidflow:line:Orders:1");
  });

  test("sanitizeRawEChartsOption strips unsafe keys/scripts, preserves formatters, and renders SSR SVG", () => {
    const unsafeInput: Record<string, any> = {
      title: { text: "Health Score" },
      tooltip: { formatter: "{b}: {c}%" },
      __proto__: { polluted: true },
      series: [
        {
          type: "gauge",
          detail: { formatter: "{value}%" },
          data: [{ value: 82, name: "Score" }],
          badFn: "function(x) { return alert(x); }",
          badUrl: "javascript:alert(1)",
        },
      ],
    };

    const darkOpt = sanitizeRawEChartsOption(unsafeInput, DARK_THEME, {
      animation: false,
      backgroundColor: "transparent",
    });
    expect((darkOpt as any).backgroundColor).toBe("transparent");
    expect((darkOpt as any).tooltip.formatter).toBe("{b}: {c}%");
    expect((darkOpt as any).tooltip.backgroundColor).toBe(DARK_THEME.tooltip);
    expect((darkOpt as any).series[0].detail.formatter).toBe("{value}%");
    expect((darkOpt as any).series[0].badFn).toBeUndefined();
    expect((darkOpt as any).series[0].badUrl).toBeUndefined();

    const lightOpt = sanitizeRawEChartsOption(unsafeInput, LIGHT_THEME, {
      animation: false,
    });
    expect((lightOpt as any).textStyle.color).toBe(LIGHT_THEME.text);
    expect((lightOpt as any).tooltip.backgroundColor).toBe(LIGHT_THEME.tooltip);

    // Real ECharts SSR SVG render verification
    const inst = echarts.init(null, null, {
      renderer: "svg",
      ssr: true,
      width: 480,
      height: 280,
    });
    try {
      inst.setOption(darkOpt);
      const svg = inst.renderToSVGString({ useViewBox: true });
      expect(svg).toContain("<svg");
      expect(svg).toContain("</svg>");
    } finally {
      inst.dispose();
    }
  });
});
