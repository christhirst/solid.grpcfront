import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";
import {
  DARK_CHART_THEME_COLORS,
  LIGHT_CHART_THEME_COLORS,
  getChartThemeColors,
} from "../theme";
import { finalizeEChartsSvg } from "../svgExport";
import {
  BLUE_PIE_COLORS,
  PURPLE_PIE_COLORS,
  US_MAP_NAME,
  WORLD_MAP_NAME,
  buildEChartsOption,
  extractGeoFeatureNames,
  isLightChartTheme,
  prepareUsGeoJson,
  resolveRegionName,
} from "./echartsOption";

const DARK_THEME = getChartThemeColors("dark");
const LIGHT_THEME = getChartThemeColors("light");

describe("isLightChartTheme", () => {
  it("distinguishes dark and light chart palettes", () => {
    expect(isLightChartTheme(DARK_THEME)).toBe(false);
    expect(isLightChartTheme(LIGHT_THEME)).toBe(true);
  });
});

describe("buildEChartsOption — standard cartesian & polar charts", () => {
  const sampleRows = [
    { month: "Jan", revenue: 120, cost: 80 },
    { month: "Feb", revenue: 190, cost: 95 },
    { month: "Mar", revenue: 160, cost: 110 },
  ];

  it("builds a bar chart option with inferred keys and theme tokens", () => {
    const opt = buildEChartsOption({
      data: sampleRows,
      xKey: "month",
      yKey: "revenue",
      chartType: "bar",
      theme: DARK_THEME,
    });

    const xAxis = opt.xAxis as any;
    const yAxis = opt.yAxis as any;
    const series = opt.series as any[];

    expect(xAxis.type).toBe("category");
    expect(xAxis.data).toEqual(["Jan", "Feb", "Mar"]);
    expect(xAxis.axisLabel.color).toBe(DARK_THEME.axis);
    expect(yAxis.splitLine.lineStyle.color).toBe(DARK_THEME.grid);
    expect(series).toHaveLength(1);
    expect(series[0].type).toBe("bar");
    expect(series[0].name).toBe("revenue");
    expect(series[0].data).toEqual([120, 190, 160]);
    expect((opt.tooltip as any).backgroundColor).toBe(DARK_THEME.tooltip);
    expect((opt.tooltip as any).textStyle.color).toBe(DARK_THEME.tooltipText);
    expect((opt.tooltip as any).confine).toBe(true);
  });

  it("builds a line chart with gradient area fill and light theme tokens", () => {
    const opt = buildEChartsOption({
      data: sampleRows,
      xKey: "month",
      yKey: "revenue",
      chartType: "line",
      accentColor: "blue",
      theme: LIGHT_THEME,
    });

    const xAxis = opt.xAxis as any;
    const series = opt.series as any[];

    expect(xAxis.boundaryGap).toBe(false);
    expect(series[0].type).toBe("line");
    expect(series[0].smooth).toBe(0.3);
    expect(series[0].lineStyle.color).toBe("#3b82f6");
    expect(series[0].areaStyle.color.type).toBe("linear");
    expect((opt.legend as any).textStyle.color).toBe(LIGHT_THEME.text);
    expect((opt.tooltip as any).backgroundColor).toBe(LIGHT_THEME.tooltip);
  });

  it("uses boundaryGap=true for single-point line charts", () => {
    const opt = buildEChartsOption({
      data: [{ month: "Jan", revenue: 42 }],
      xKey: "month",
      yKey: "revenue",
      chartType: "line",
      theme: DARK_THEME,
    });

    expect((opt.xAxis as any).boundaryGap).toBe(true);
  });

  it("builds pie and doughnut charts with appropriate inner/outer radii and slice colors", () => {
    const pieOpt = buildEChartsOption({
      data: sampleRows,
      xKey: "month",
      yKey: "revenue",
      chartType: "pie",
      theme: DARK_THEME,
    });
    const pieSeries = (pieOpt.series as any[])[0];
    expect(pieSeries.type).toBe("pie");
    expect(pieSeries.radius).toEqual(["0%", "72%"]);
    expect(pieSeries.center).toEqual(["50%", "42%"]);
    expect((pieOpt.legend as any).bottom).toBe(0);
    expect((pieOpt.legend as any).left).toBe("center");
    expect(pieSeries.label.show).toBe(false);
    expect(pieSeries.labelLine.show).toBe(false);
    expect(pieSeries.itemStyle.borderColor).toBe(DARK_THEME.cutout);
    expect(pieSeries.data[0]).toMatchObject({
      name: "Jan",
      value: 120,
      itemStyle: { color: PURPLE_PIE_COLORS[0] },
    });

    const doughnutOpt = buildEChartsOption({
      data: sampleRows,
      xKey: "month",
      yKey: "revenue",
      chartType: "doughnut",
      accentColor: "blue",
      theme: LIGHT_THEME,
    });
    const doughnutSeries = (doughnutOpt.series as any[])[0];
    expect(doughnutSeries.radius).toEqual(["45%", "72%"]);
    expect(doughnutSeries.center).toEqual(["50%", "42%"]);
    expect((doughnutOpt.legend as any).bottom).toBe(0);
    expect(doughnutSeries.label.show).toBe(false);
    expect(doughnutSeries.labelLine.show).toBe(false);
    expect(doughnutSeries.itemStyle.borderColor).toBe(LIGHT_THEME.cutout);
    expect(doughnutSeries.data[0].itemStyle.color).toBe(BLUE_PIE_COLORS[0]);
  });

  it("keeps narrow scroll-legend pagers clear of the top-right SVG export button", () => {
    // 1) Top-aligned cartesian multi legend reserves right clearance via padding (not ignored `right`)
    const narrowMultiOpt = buildEChartsOption({
      data: [
        { m: "Jan", a: 10, b: 20, c: 30, d: 40, e: 50 },
        { m: "Feb", a: 15, b: 25, c: 35, d: 45, e: 55 },
      ],
      xKey: "m",
      chartType: "multi",
      chartSeries: [
        { label: "Revenue", yKey: "a", type: "bar" },
        { label: "Baseline", yKey: "b", type: "line" },
        { label: "Margin", yKey: "c", type: "line", axis: "right" },
        { label: "Target", yKey: "d", type: "line" },
        { label: "Forecast", yKey: "e", type: "line" },
      ],
      theme: DARK_THEME,
      animation: false,
    });
    expect((narrowMultiOpt.legend as any).padding).toEqual([5, 72, 5, 0]);
    expect((narrowMultiOpt.legend as any).right).toBeUndefined();

    const multiInst = echarts.init(null, null, { renderer: "svg", ssr: true, width: 210, height: 139 });
    try {
      multiInst.setOption(narrowMultiOpt);
      const lm = (multiInst as any).getModel().getComponent("legend", 0);
      const view = (multiInst as any).getViewOfComponentModel(lm);
      const ctrl = view._controllerGroup;
      const ctrlRect = ctrl.getBoundingRect();
      const ctrlRightEdge = view.group.x + ctrl.x + ctrlRect.x + ctrlRect.width;
      expect(210 - ctrlRightEdge).toBeGreaterThanOrEqual(70);
    } finally {
      multiInst.dispose();
    }

    // 2) Pie/doughnut places scroll legend at bottom center, completely clear of the top-right button
    const narrowDoughnutOpt = buildEChartsOption({
      data: [
        { name: "gRPC", val: 42 },
        { name: "REST", val: 28 },
        { name: "GraphQL", val: 14 },
        { name: "Surreal", val: 10 },
        { name: "WS", val: 6 },
      ],
      xKey: "name",
      yKey: "val",
      chartType: "doughnut",
      theme: DARK_THEME,
      animation: false,
    });
    const doughnutInst = echarts.init(null, null, { renderer: "svg", ssr: true, width: 210, height: 139 });
    try {
      doughnutInst.setOption(narrowDoughnutOpt);
      const lm = (doughnutInst as any).getModel().getComponent("legend", 0);
      const view = (doughnutInst as any).getViewOfComponentModel(lm);
      expect(view.group.y).toBeGreaterThan(100);
    } finally {
      doughnutInst.dispose();
    }
  });

  it("keeps pie/doughnut outer callout labels hidden to avoid legend overlap on compact tiles", () => {
    const slices = Array.from({ length: 4 }, (_, i) => ({
      label: `Category ${i + 1}`,
      value: (i + 1) * 10,
    }));
    const opt = buildEChartsOption({
      data: slices,
      xKey: "label",
      yKey: "value",
      chartType: "doughnut",
      theme: DARK_THEME,
    });
    expect((opt.series as any[])[0].label.show).toBe(false);
    expect((opt.series as any[])[0].labelLine.show).toBe(false);
    expect((opt.tooltip as any).formatter).toBe("{b}: {c} ({d}%)");
  });

  it("builds a scatter chart with clean axes and escaped xKey/yKey tooltip details", () => {
    const opt = buildEChartsOption({
      data: [
        { latency: 12, throughput: 500 },
        { latency: 25, throughput: 820 },
      ],
      xKey: "latency",
      yKey: "throughput",
      chartType: "scatter",
      theme: DARK_THEME,
    });

    expect((opt.xAxis as any).type).toBe("value");
    expect((opt.yAxis as any).type).toBe("value");
    expect((opt.xAxis as any).name).toBeUndefined();
    expect((opt.yAxis as any).name).toBeUndefined();
    const s = (opt.series as any[])[0];
    expect(s.type).toBe("scatter");
    expect(s.data).toEqual([
      [12, 500],
      [25, 820],
    ]);
    const tipHtml = (opt.tooltip as any).formatter({ value: [12, 500] });
    expect(tipHtml).toContain("latency");
    expect(tipHtml).toContain("throughput");
    expect(tipHtml).toContain("500");
  });

  it("supports primitive numeric arrays without object keys", () => {
    const opt = buildEChartsOption({
      data: [10, 25, 40],
      chartType: "bar",
      theme: DARK_THEME,
    });

    expect((opt.xAxis as any).data).toEqual(["1", "2", "3"]);
    expect((opt.series as any[])[0].data).toEqual([10, 25, 40]);
  });
});

describe("buildEChartsOption — multi-series charts", () => {
  it("builds mixed bar + line dual Y-axis chart with custom colors", () => {
    const opt = buildEChartsOption({
      data: [
        { year: "2023", deaths: 120, rate: 0.7 },
        { year: "2024", deaths: 150, rate: 0.9 },
      ],
      xKey: "year",
      chartType: "multi",
      chartSeries: [
        { label: "Deaths", yKey: "deaths", type: "bar", axis: "left", color: "#ff4444" },
        { label: "Rate", yKey: "rate", type: "line", axis: "right", color: "#22c55e" },
      ],
      theme: DARK_THEME,
    });

    const yAxes = opt.yAxis as any[];
    const series = opt.series as any[];

    expect(Array.isArray(yAxes)).toBe(true);
    expect(yAxes).toHaveLength(2);
    expect(yAxes[0].position).toBe("left");
    expect(yAxes[1].position).toBe("right");
    expect(yAxes[1].splitLine.show).toBe(false);

    expect(series).toHaveLength(2);
    expect(series[0]).toMatchObject({
      name: "Deaths",
      type: "bar",
      yAxisIndex: 0,
      data: [120, 150],
    });
    expect(series[1]).toMatchObject({
      name: "Rate",
      type: "line",
      yAxisIndex: 1,
      data: [0.7, 0.9],
      connectNulls: true,
    });
    expect(series[1].lineStyle.color).toBe("#22c55e");
  });

  it("supports per-series dataBySource even when top-level data is empty", () => {
    const opt = buildEChartsOption({
      data: [],
      dataBySource: {
        wf_rev: [
          { month: "Jan", revenue: 100 },
          { month: "Feb", revenue: 140 },
        ],
        wf_cost: [
          { month: "Feb", cost: 70 },
          { month: "Mar", cost: 90 },
        ],
      },
      xKey: "month",
      chartType: "multi",
      chartSeries: [
        { label: "Revenue", yKey: "revenue", type: "bar", workflowId: "wf_rev" },
        { label: "Cost", yKey: "cost", type: "line", workflowId: "wf_cost", axis: "right" },
      ],
      theme: LIGHT_THEME,
    });

    const xAxes = opt.xAxis as any[];
    const series = opt.series as any[];
    expect(xAxes[0].data).toEqual(["Jan", "Feb", "Mar"]);
    expect(series[0].data).toEqual([100, 140, 0]);
    expect(series[1].data).toEqual([null, 70, 90]);
    expect(series[1].yAxisIndex).toBe(1);
  });

  it("supports stacked area, scatter, bubble, and KDE density overlays", () => {
    const rows = [
      { period: "Q1", base: 30, extra: 10, score: 45, weight: 12 },
      { period: "Q2", base: 40, extra: 20, score: 55, weight: 20 },
      { period: "Q3", base: 50, extra: 15, score: 65, weight: 16 },
    ];

    const opt = buildEChartsOption({
      data: rows,
      xKey: "period",
      chartType: "multi",
      chartSeries: [
        { label: "Base", yKey: "base", type: "area", color: "#6366f1" },
        { label: "Extra", yKey: "extra", type: "area", color: "#a855f7" },
        { label: "Points", yKey: "score", type: "scatter", color: "#f59e0b" },
        { label: "Weight", yKey: "score", type: "bubble", rKey: "weight", color: "#ec4899" },
        { label: "Score Dist", yKey: "score", type: "density", color: "#14b8a6" },
      ],
      theme: DARK_THEME,
    });

    const xAxes = opt.xAxis as any[];
    const yAxes = opt.yAxis as any[];
    const series = opt.series as any[];

    expect(xAxes).toHaveLength(2);
    expect(xAxes[1].position).toBe("top");
    expect(xAxes[1].name).toBe("Distribution");
    expect(yAxes.length).toBeGreaterThanOrEqual(2);

    expect(series[0]).toMatchObject({ type: "line", stack: "stacked_area" });
    expect(series[0].areaStyle).toBeDefined();
    expect(series[1]).toMatchObject({ type: "line", stack: "stacked_area" });
    expect(series[2]).toMatchObject({
      type: "scatter",
      data: [
        ["Q1", 45],
        ["Q2", 55],
        ["Q3", 65],
      ],
    });
    expect(series[3].type).toBe("scatter");
    expect(typeof series[3].symbolSize).toBe("function");
    expect(series[3].symbolSize(["Q1", 45, 12])).toBe(24);
    expect(series[4]).toMatchObject({
      type: "line",
      xAxisIndex: 1,
      showSymbol: false,
    });
    expect(series[4].data.length).toBeGreaterThan(10);
  });

  it("returns empty series when chartSeries is explicitly empty", () => {
    const opt = buildEChartsOption({
      data: [{ x: "A", y: 10 }],
      chartType: "bar",
      chartSeries: [],
      theme: DARK_THEME,
    });
    expect(opt.series).toEqual([]);
  });
});

describe("buildEChartsOption — choropleth US & World maps", () => {
  it("resolves US state abbreviations and populates registered region names", () => {
    const opt = buildEChartsOption({
      data: [
        { state: "CA", incidents: 85 },
        { state: "tx", incidents: 42 },
        { state: "DC", incidents: 12 },
      ],
      xKey: "state",
      yKey: "incidents",
      chartType: "choropleth-us",
      regionNames: ["California", "Texas", "District of Columbia", "Alaska"],
      theme: DARK_THEME,
    });

    const mapSeries = (opt.series as any[])[0];
    const visualMap = opt.visualMap as any;

    expect(mapSeries.type).toBe("map");
    expect(mapSeries.map).toBe(US_MAP_NAME);
    expect(mapSeries.roam).toBe(true);
    expect(mapSeries.data).toEqual([
      { name: "California", value: 85 },
      { name: "Texas", value: 42 },
      { name: "District of Columbia", value: 12 },
      { name: "Alaska", value: 0 },
    ]);
    expect(visualMap.orient).toBe("horizontal");
    expect(visualMap.left).toBe("center");
    expect(visualMap.bottom).toBe(2);
    expect(visualMap.min).toBe(0);
    expect(visualMap.max).toBe(85);
    expect(visualMap.inRange.color[0]).toBe("#1e293b");

    const tooltipHtml = (opt.tooltip as any).formatter({
      name: "California",
      value: 85,
      seriesName: "incidents",
    });
    expect(tooltipHtml).toContain("California");
    expect(tooltipHtml).toContain("85");

    const escapedTooltipHtml = (opt.tooltip as any).formatter({
      name: '<img src=x onerror="alert(1)">',
      value: 12,
      seriesName: "a&b<c>",
    });
    expect(escapedTooltipHtml).not.toContain("<img");
    expect(escapedTooltipHtml).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(escapedTooltipHtml).toContain("a&amp;b&lt;c&gt;");
  });

  it("supports World choropleth aliases and light theme color ramp", () => {
    const opt = buildEChartsOption({
      data: [
        { country: "USA", users: 500 },
        { country: "UK", users: 240 },
        { country: "Germany", users: 310 },
      ],
      xKey: "country",
      yKey: "users",
      chartType: "choropleth-world",
      regionNames: ["United States of America", "United Kingdom", "Germany", "France"],
      theme: LIGHT_THEME,
    });

    const mapSeries = (opt.series as any[])[0];
    const visualMap = opt.visualMap as any;

    expect(mapSeries.map).toBe(WORLD_MAP_NAME);
    expect(mapSeries.data).toEqual([
      { name: "United States of America", value: 500 },
      { name: "United Kingdom", value: 240 },
      { name: "Germany", value: 310 },
      { name: "France", value: 0 },
    ]);
    expect(visualMap.inRange.color[0]).toBe("#dbeafe");
    expect(mapSeries.itemStyle.areaColor).toBe("#e2e8f0");
  });

  it("prepareUsGeoJson filters far Pacific territories and wraps Alaska antimeridian coordinates", () => {
    const fakeGeo = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "Alaska" },
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [179.5, 51.9],
                  [-179.2, 52.0],
                ],
              ],
            ],
          },
        },
        {
          type: "Feature",
          properties: { name: "Guam" },
          geometry: { type: "Polygon", coordinates: [[[144.8, 13.4]]] },
        },
        {
          type: "Feature",
          properties: { name: "California" },
          geometry: { type: "Polygon", coordinates: [[[-120.5, 37.2]]] },
        },
      ],
    };

    const prepared = prepareUsGeoJson(fakeGeo);
    const names = extractGeoFeatureNames(prepared);
    expect(names).toEqual(["Alaska", "California"]);

    const alaskaCoords = prepared.features[0].geometry.coordinates[0][0];
    expect(alaskaCoords[0][0]).toBeCloseTo(-180.5, 5);
    expect(alaskaCoords[1][0]).toBeCloseTo(-179.2, 5);
    expect(resolveRegionName("ny", true)).toBe("New York");
    expect(resolveRegionName("usa", false)).toBe("United States of America");
  });
});

describe("buildEChartsOption — edge cases & ECharts SSR SVG render verification", () => {
  it("handles empty, null, JSON-string, and nested SurrealDB array inputs gracefully", () => {
    expect(buildEChartsOption({ data: [], chartType: "bar", theme: DARK_THEME }).series).toEqual([]);
    expect(buildEChartsOption({ data: null as any, chartType: "line", theme: DARK_THEME }).series).toEqual([]);

    const wrappedOpt = buildEChartsOption({
      data: [[{ label: "Alpha", count: 7 }, { label: "Beta", count: 14 }]],
      chartType: "bar",
      theme: DARK_THEME,
    });
    expect((wrappedOpt.xAxis as any).data).toEqual(["Alpha", "Beta"]);
    expect((wrappedOpt.series as any[])[0].data).toEqual([7, 14]);

    const jsonStrOpt = buildEChartsOption({
      data: '[{"name":"One","value":5},{"name":"Two","value":9}]' as any,
      chartType: "pie",
      theme: DARK_THEME,
    });
    expect((jsonStrOpt.series as any[])[0].data).toHaveLength(2);
  });

  it("renders valid vector SVG via ECharts SSR renderer for bar, line, doughnut, scatter, and multi options", () => {
    const cases = [
      buildEChartsOption({
        data: [{ x: "A", y: 10 }, { x: "B", y: 25 }],
        chartType: "bar",
        theme: DARK_THEME,
        backgroundColor: DARK_THEME.canvas,
        animation: false,
      }),
      buildEChartsOption({
        data: [{ x: "A", y: 10 }, { x: "B", y: 25 }],
        chartType: "line",
        theme: LIGHT_THEME,
        backgroundColor: "#ffffff",
        animation: false,
      }),
      buildEChartsOption({
        data: [{ x: "A", y: 40 }, { x: "B", y: 60 }],
        chartType: "doughnut",
        theme: DARK_THEME,
        backgroundColor: DARK_THEME.canvas,
        animation: false,
      }),
      buildEChartsOption({
        data: [{ x: 1, y: 5 }, { x: 2, y: 15 }],
        chartType: "scatter",
        theme: DARK_THEME,
        backgroundColor: DARK_THEME.canvas,
        animation: false,
      }),
      buildEChartsOption({
        data: [
          { period: "P1", bars: 12, trend: 0.4, area: 5 },
          { period: "P2", bars: 19, trend: 0.8, area: 9 },
        ],
        xKey: "period",
        chartType: "multi",
        chartSeries: [
          { label: "Bars", yKey: "bars", type: "bar" },
          { label: "Trend", yKey: "trend", type: "line", axis: "right" },
          { label: "Area", yKey: "area", type: "area" },
        ],
        theme: DARK_THEME,
        backgroundColor: DARK_THEME.canvas,
        animation: false,
      }),
    ];

    for (const option of cases) {
      const instance = echarts.init(null, null, {
        renderer: "svg",
        ssr: true,
        width: 480,
        height: 260,
      });
      try {
        instance.setOption(option);
        const rawSvg = instance.renderToSVGString({ useViewBox: true });
        const finalized = finalizeEChartsSvg(rawSvg, {
          backgroundColor:
            option === cases[1]
              ? LIGHT_CHART_THEME_COLORS.exportBackground
              : DARK_CHART_THEME_COLORS.exportBackground,
          title: "Test Chart",
          width: 480,
          height: 260,
        });
        expect(finalized).toContain("<svg");
        expect(finalized).toContain("<title>Test Chart</title>");
        expect(finalized).toContain('viewBox="0 0 480 260"');
        expect(finalized).toContain("</svg>");
        expect(finalized.length).toBeGreaterThan(200);
      } finally {
        instance.dispose();
      }
    }
  });
});
