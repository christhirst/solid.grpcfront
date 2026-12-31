import { describe, expect, test } from "bun:test";
import * as echarts from "echarts";
import {
  bindDataToEChartsOption,
  createSvgWatermarkGraphics,
  detectRequiredEChartsMaps,
  extractWatermarkConfig,
  isRawEChartsOptionObject,
  parseRawEChartsOption,
  prepareRawEChartsOption,
  rowsTo2DDatasetSource,
} from "./rawECharts";
import { ECHARTS_TEMPLATES } from "./echartsTemplates";
import type { ChartThemeColors } from "../theme";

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

describe("rawECharts", () => {
  test("validates ECharts 6 root keys and rejects unsafe scripts/URLs", () => {
    expect(isRawEChartsOptionObject({ matrix: { x: { data: ["A"] } } })).toBe(true);
    expect(isRawEChartsOptionObject({ graphic: [{ type: "text" }] })).toBe(true);
    expect(isRawEChartsOptionObject({ baseOption: { series: [] } })).toBe(true);
    expect(isRawEChartsOptionObject({ title: "No root" })).toBe(false);

    expect(parseRawEChartsOption({ matrix: { x: { data: ["A"] }, y: { data: ["B"] } } }).option).toBeTruthy();
    expect(parseRawEChartsOption('{"series":[{"type":"bar"}]}').option).toBeTruthy();
    expect(parseRawEChartsOption("not json").error).toContain("Invalid JSON");
    expect(parseRawEChartsOption({ foo: 1 }).error).toContain("must include at least one");

    expect(
      parseRawEChartsOption({
        series: [{ type: "bar", label: { formatter: "function(x){return x;}" } }],
      }).option
    ).toBeNull();
    expect(
      parseRawEChartsOption({
        series: [{ type: "bar", data: [{ url: "vbscript:msgbox(1)" }] }],
      }).option
    ).toBeNull();
    expect(
      parseRawEChartsOption({
        graphic: [{ type: "image", style: { image: "data:image/svg+xml,<svg onload=alert(1)></svg>" } }],
      }).option
    ).toBeNull();
    expect(
      parseRawEChartsOption({
        graphic: [{ type: "image", style: { image: "data:image/svg+xml,%3Csvg%3E%3Cscript%3Ealert(1)%3C/script%3E%3C/svg%3E" } }],
      }).option
    ).toBeNull();
  });

  test("binds live workflow rows via $data, $data_2d, $columns, and auto dataset.source", () => {
    const rows = [
      { city: "Berlin", count: 12 },
      { city: "Munich", count: 8 },
    ];
    expect(rowsTo2DDatasetSource(rows)).toEqual([
      ["city", "count"],
      ["Berlin", 12],
      ["Munich", 8],
    ]);

    const bound = bindDataToEChartsOption(
      {
        dataset: { source: "$data_2d" },
        xAxis: { data: "$columns" },
        series: [{ type: "bar", name: "Items" }],
        customData: "{{data}}",
      },
      rows
    );
    expect(bound.dataset.source).toEqual([
      ["city", "count"],
      ["Berlin", 12],
      ["Munich", 8],
    ]);
    expect(bound.xAxis.data).toEqual(["city", "count"]);
    expect(bound.customData).toEqual(rows);

    const autoDs = bindDataToEChartsOption({ dataset: {}, series: [{ type: "line" }] }, rows);
    expect(autoDs.dataset.source).toEqual(rows);

    const rawDirect = { series: [{ type: "gauge", data: [{ value: 99 }] }] };
    expect(bindDataToEChartsOption({}, [], rawDirect)).toEqual(rawDirect);
  });

  test("detects required US/World map aliases from geo and series", () => {
    const maps = detectRequiredEChartsMaps({
      geo: [{ map: "US" }, { map: "world" }],
      series: [{ type: "map", map: "usa" }, { type: "bar" }],
    });
    expect(maps).toEqual([
      { alias: "US", kind: "us" },
      { alias: "world", kind: "world" },
      { alias: "usa", kind: "us" },
    ]);
  });

  test("themes title/legend arrays, matrix, visualMap, calendar, and expands SVG watermarks", () => {
    const opt = {
      watermark: { text: "SolidFlow", opacity: 0.12, fontSize: 18, rotate: -20 },
      title: [{ text: "Left" }, { text: "Right", textStyle: { color: "#ff0000" } }],
      legend: [{ data: ["A"] }, { data: ["B"] }],
      matrix: {
        x: { data: ["X1"] },
        y: { data: ["Y1"] },
      },
      visualMap: [{ min: 0, max: 10 }],
      calendar: { range: "2026" },
      series: [{ type: "bar", data: [1] }],
    };

    const wm = extractWatermarkConfig(opt);
    expect(wm?.text).toBe("SolidFlow");
    expect(createSvgWatermarkGraphics(wm!, DARK_THEME, 640, 360).length).toBeGreaterThan(0);

    const preparedDark = prepareRawEChartsOption(opt, DARK_THEME, {
      forSvgExport: true,
      svgWidth: 640,
      svgHeight: 360,
      animation: false,
    }) as any;
    expect(preparedDark.watermark).toBeUndefined();
    expect(preparedDark.title[0].textStyle.color).toBe(DARK_THEME.text);
    expect(preparedDark.title[1].textStyle.color).toBe("#ff0000"); // explicit color preserved
    expect(preparedDark.legend[0].textStyle.color).toBe(DARK_THEME.text);
    expect(preparedDark.matrix.x.label.color).toBe(DARK_THEME.text);
    expect(preparedDark.matrix.backgroundStyle.borderColor).toBe(DARK_THEME.grid);
    expect(preparedDark.visualMap[0].textStyle.color).toBe(DARK_THEME.text);
    expect(preparedDark.calendar.dayLabel.color).toBe(DARK_THEME.axis);
    expect(Array.isArray(preparedDark.graphic)).toBe(true);
    expect(preparedDark.graphic.some((g: any) => g.style?.text === "SolidFlow")).toBe(true);

    const preparedLight = prepareRawEChartsOption(
      { backgroundColor: { type: "watermark", text: "Draft" }, series: [{ type: "bar", data: [2] }] },
      LIGHT_THEME,
      { forSvgExport: true }
    ) as any;
    expect(preparedLight.backgroundColor).toBe("transparent");
    expect(preparedLight.graphic.some((g: any) => g.style?.text === "Draft")).toBe(true);
  });

  test("renders EVERY ECharts 6 starter template cleanly via SSR SVG", () => {
    expect(ECHARTS_TEMPLATES.length).toBeGreaterThanOrEqual(16);
    const sampleRows = [
      { category: "Alpha", value: 42 },
      { category: "Beta", value: 68 },
      { category: "Gamma", value: 31 },
    ];

    for (const tpl of ECHARTS_TEMPLATES) {
      const parsed = parseRawEChartsOption(tpl.option);
      expect(parsed.option, `Template ${tpl.id} failed validation: ${parsed.error}`).toBeTruthy();

      const bound = bindDataToEChartsOption(parsed.option!, sampleRows);
      const prepared = prepareRawEChartsOption(bound, DARK_THEME, {
        animation: false,
        forSvgExport: true,
        svgWidth: 640,
        svgHeight: 380,
      });

      const inst = echarts.init(null, null, {
        renderer: "svg",
        ssr: true,
        width: 640,
        height: 380,
      });
      try {
        inst.setOption(prepared);
        const svg = inst.renderToSVGString({ useViewBox: true });
        expect(svg, `Template ${tpl.id} did not emit <svg>`).toContain("<svg");
        expect(svg, `Template ${tpl.id} did not emit </svg>`).toContain("</svg>");
        if (tpl.id === "watermark-composite") {
          expect(svg).toContain("SolidFlow");
        }
        if (tpl.id === "matrix-mbti") {
          expect(svg).toContain("INTJ");
        }
      } finally {
        inst.dispose();
      }
    }
  });
});
