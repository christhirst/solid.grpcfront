import { describe, expect, test } from "bun:test";
import * as echarts from "echarts";
import {
  buildEChartsOptionFromSpreadsheet,
  DEFAULT_SPREADSHEET_SOURCE,
  parseSpreadsheetText,
  rowsToSpreadsheetMatrix,
  spreadsheetToTsv,
  type SpreadsheetChartPreset,
} from "./spreadsheetParser";
import { prepareRawEChartsOption } from "./rawECharts";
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

describe("spreadsheetParser", () => {
  test("parses Excel TSV with numbers and thousands separators", () => {
    const tsv = "Region\tQ1\tQ2\nNorth\t1,200\t1500.5\nSouth\t900\t01234";
    const parsed = parseSpreadsheetText(tsv);
    expect(parsed.delimiter).toBe("\t");
    expect(parsed.headers).toEqual(["Region", "Q1", "Q2"]);
    expect(parsed.rows).toEqual([
      ["North", 1200, 1500.5],
      ["South", 900, "01234"],
    ]);
    expect(parsed.objects[0]).toEqual({ Region: "North", Q1: 1200, Q2: 1500.5 });
  });

  test("parses RFC-4180 CSV with quoted commas and escaped quotes", () => {
    const csv = 'Name,Note,Score\n"Alpha, Inc.","Say ""hi""",42\nBeta,Plain,18.5';
    const parsed = parseSpreadsheetText(csv);
    expect(parsed.delimiter).toBe(",");
    expect(parsed.rows).toEqual([
      ["Alpha, Inc.", 'Say "hi"', 42],
      ["Beta", "Plain", 18.5],
    ]);
  });

  test("parses semicolon CSV with European decimal comma", () => {
    const csv = "Stadt;Wert\nBerlin;12,5\nMunich;9,25";
    const parsed = parseSpreadsheetText(csv);
    expect(parsed.delimiter).toBe(";");
    expect(parsed.rows).toEqual([
      ["Berlin", 12.5],
      ["Munich", 9.25],
    ]);
  });

  test("round-trips workflow rows <-> spreadsheet matrix <-> TSV", () => {
    const rows = [
      { category: "A", count: 10 },
      { category: "B", count: 25 },
    ];
    const matrix = rowsToSpreadsheetMatrix(rows);
    expect(matrix).toEqual([
      ["category", "count"],
      ["A", 10],
      ["B", 25],
    ]);
    const tsv = spreadsheetToTsv(matrix);
    expect(tsv).toBe("category\tcount\nA\t10\nB\t25");
  });

  test("renders EVERY spreadsheet chart preset cleanly via ECharts 6 SSR SVG", () => {
    const presets: SpreadsheetChartPreset[] = [
      "bar",
      "line",
      "area",
      "pie",
      "scatter",
      "radar",
      "heatmap",
      "matrix",
      "watermark",
    ];
    for (const preset of presets) {
      const opt = buildEChartsOptionFromSpreadsheet(DEFAULT_SPREADSHEET_SOURCE, preset, {
        title: `Test ${preset}`,
        watermarkText: preset === "watermark" ? "SolidFlow" : undefined,
      });
      const prepared = prepareRawEChartsOption(opt, DARK_THEME, {
        animation: false,
        forSvgExport: true,
        svgWidth: 600,
        svgHeight: 360,
      });

      const inst = echarts.init(null, null, {
        renderer: "svg",
        ssr: true,
        width: 600,
        height: 360,
      });
      try {
        inst.setOption(prepared);
        const svg = inst.renderToSVGString({ useViewBox: true });
        expect(svg, `Preset ${preset} did not emit <svg>`).toContain("<svg");
        expect(svg, `Preset ${preset} did not emit </svg>`).toContain("</svg>");
        if (preset === "watermark") {
          expect(svg).toContain("SolidFlow");
        }
      } finally {
        inst.dispose();
      }
    }
  });
});
