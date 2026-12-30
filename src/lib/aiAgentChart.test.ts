import { describe, expect, test } from "bun:test";
import * as echarts from "echarts";
import {
  chartSpecKey,
  extractChartsFromToolOutput,
  parseAiChartSpec,
  sanitizeRawEChartsOption,
} from "./aiAgentChart";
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

    expect(parseAiChartSpec("not json")).toBeNull();
    expect(parseAiChartSpec({ foo: "bar" })).toBeNull();
    expect(parseAiChartSpec({ title: "No series" }, "echarts")).toBeNull();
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
