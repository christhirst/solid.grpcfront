/**
 * Pure, client- and server-safe spreadsheet parser & ECharts 6 option builder.
 * Powers the movable/resizable Dashboard Spreadsheet widget (`widgetType: "spreadsheet"`).
 *
 * Supports pasting Excel / Google Sheets TSV, comma-delimited CSV (RFC-4180 quotes),
 * and semicolon-delimited CSV, converting them into live ECharts `dataset.source` arrays.
 */

export type SpreadsheetChartPreset =
  | "bar"
  | "line"
  | "area"
  | "pie"
  | "scatter"
  | "radar"
  | "heatmap"
  | "matrix"
  | "watermark";

export interface ParsedSpreadsheet {
  headers: string[];
  rows: any[][];
  datasetSource: any[][];
  objects: Record<string, any>[];
  delimiter: "\t" | "," | ";";
}

export const DEFAULT_SPREADSHEET_SOURCE: any[][] = [
  ["Region", "Q1", "Q2", "Q3", "Q4"],
  ["North", 120, 180, 150, 210],
  ["South", 95, 140, 210, 185],
  ["East", 150, 165, 140, 230],
  ["West", 160, 130, 195, 175],
];

function detectDelimiter(raw: string): "\t" | "," | ";" {
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) || "";
  if (firstLine.includes("\t")) return "\t";
  const countChar = (ch: string) => {
    let inQuotes = false;
    let count = 0;
    for (let i = 0; i < firstLine.length; i++) {
      const c = firstLine[i];
      if (c === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes && c === ch) {
        count++;
      }
    }
    return count;
  };
  const commas = countChar(",");
  const semis = countChar(";");
  return semis > commas ? ";" : ",";
}

function splitDelimitedLine(raw: string, delimiter: "\t" | "," | ";"): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else if (ch === "\n" || ch === "\r") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  row.push(cell);
  rows.push(row);

  // Drop trailing completely empty rows
  while (rows.length > 0 && rows[rows.length - 1].every((c) => c.trim() === "")) {
    rows.pop();
  }
  return rows;
}

export function coerceSpreadsheetCell(raw: unknown, delimiter?: "\t" | "," | ";"): any {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === "boolean") return raw;
  if (raw === null || raw === undefined) return "";
  const trimmed = String(raw).trim();
  if (!trimmed) return "";

  // Preserve leading-zero identifiers like zip codes ("01234")
  if (/^0\d+$/.test(trimmed)) return trimmed;

  // Handle plain numbers (e.g. "42", "-3.14", "1e5")
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }

  // Handle European/US thousands separators when not conflicting with delimiter
  if (delimiter !== "," && /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed.replace(/,/g, ""));
    if (Number.isFinite(num)) return num;
  }
  if (delimiter === ";" && /^-?\d+(,\d+)$/.test(trimmed)) {
    const num = Number(trimmed.replace(",", "."));
    if (Number.isFinite(num)) return num;
  }

  return trimmed;
}

/**
 * Parses Excel/Google Sheets TSV or CSV text into structured headers, rows,
 * ECharts 2D `dataset.source`, and row objects.
 */
export function parseSpreadsheetText(
  raw: string,
  opts?: { delimiter?: "auto" | "\t" | "," | ";"; hasHeader?: boolean }
): ParsedSpreadsheet {
  const input = String(raw || "").replace(/^\uFEFF/, "");
  const delimiter: "\t" | "," | ";" =
    opts?.delimiter && opts.delimiter !== "auto"
      ? opts.delimiter
      : detectDelimiter(input);

  const rawRows = splitDelimitedLine(input, delimiter);
  if (rawRows.length === 0) {
    return {
      headers: [],
      rows: [],
      datasetSource: [],
      objects: [],
      delimiter,
    };
  }

  const maxCols = rawRows.reduce((max, r) => Math.max(max, r.length), 0);
  const normalizedRows = rawRows.map((r) => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push("");
    return padded;
  });

  const hasHeader = opts?.hasHeader !== false;
  const headers = hasHeader
    ? normalizedRows[0].map((h, i) => h.trim() || `Col ${i + 1}`)
    : Array.from({ length: maxCols }, (_, i) => `Col ${i + 1}`);

  const bodyRaw = hasHeader ? normalizedRows.slice(1) : normalizedRows;
  const rows = bodyRaw.map((r) => r.map((cell) => coerceSpreadsheetCell(cell, delimiter)));
  const datasetSource: any[][] = [headers, ...rows];
  const objects = rows.map((r) => {
    const obj: Record<string, any> = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = r[i];
    }
    return obj;
  });

  return {
    headers,
    rows,
    datasetSource,
    objects,
    delimiter,
  };
}

/**
 * Converts live workflow row objects into a 2D `[headers, ...values]` spreadsheet matrix.
 */
export function rowsToSpreadsheetMatrix(rows: any[]): any[][] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  if (rows.every((r) => Array.isArray(r))) {
    return rows.map((r) => [...r]);
  }
  const headerSet = new Set<string>();
  const objRows: Record<string, any>[] = [];
  for (const r of rows) {
    if (r && typeof r === "object" && !Array.isArray(r)) {
      objRows.push(r);
      for (const k of Object.keys(r)) headerSet.add(k);
    }
  }
  if (objRows.length === 0) return [];
  const headers = Array.from(headerSet);
  const out: any[][] = [headers];
  for (const obj of objRows) {
    out.push(
      headers.map((h) => {
        const v = obj[h];
        if (v === undefined || v === null) return "";
        if (typeof v === "object") return JSON.stringify(v);
        return v;
      })
    );
  }
  return out;
}

/**
 * Serializes a 2D spreadsheet `dataset.source` matrix back to TSV for clipboard copy.
 */
export function spreadsheetToTsv(source: any[][]): string {
  if (!Array.isArray(source)) return "";
  return source
    .map((row) =>
      (Array.isArray(row) ? row : [row])
        .map((cell) => {
          if (cell === null || cell === undefined) return "";
          const str = String(cell);
          return str.replace(/\r?\n|\t/g, " ");
        })
        .join("\t")
    )
    .join("\n");
}

function toNumber(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Converts a 2D spreadsheet matrix (`[headers, ...rows]`) into a complete pure-JSON
 * Apache ECharts 6 option object for the selected visualization preset.
 */
export function buildEChartsOptionFromSpreadsheet(
  source: any[][],
  preset: SpreadsheetChartPreset = "bar",
  opts?: { title?: string; watermarkText?: string }
): Record<string, any> {
  const safeSource =
    Array.isArray(source) && source.length >= 2 && Array.isArray(source[0])
      ? source
      : DEFAULT_SPREADSHEET_SOURCE;

  const headers = safeSource[0].map((h, i) => String(h ?? `Col ${i + 1}`));
  const body = safeSource.slice(1);
  const numSeriesCount = Math.max(headers.length - 1, 1);
  const titleText = opts?.title?.trim() || "";
  const wmText = opts?.watermarkText?.trim() || "";
  const withWm = (opt: Record<string, any>) =>
    wmText
      ? {
          ...opt,
          watermark: { text: wmText, opacity: 0.14, fontSize: 16, rotate: -25 },
        }
      : opt;

  switch (preset) {
    case "pie":
      return withWm({
        ...(titleText ? { title: { text: titleText, left: "center" } } : {}),
        tooltip: { trigger: "item", formatter: "{b}: {c} ({d}%)" },
        legend: { bottom: 0, type: "scroll" },
        dataset: { source: safeSource },
        series: [
          {
            type: "pie",
            radius: ["36%", "66%"],
            center: ["50%", "48%"],
            encode: {
              itemName: headers[0],
              value: headers[1] || headers[0],
            },
            label: { formatter: "{b}: {d}%" },
          },
        ],
      });

    case "scatter":
      return withWm({
        ...(titleText ? { title: { text: titleText, left: "center" } } : {}),
        tooltip: { trigger: "item" },
        legend: { bottom: 0, type: "scroll" },
        grid: { top: titleText ? 42 : 24, left: 48, right: 20, bottom: 42 },
        dataset: { source: safeSource },
        xAxis: { type: headers.length >= 3 ? "value" : "category", name: headers.length >= 3 ? headers[1] : headers[0] },
        yAxis: { type: "value", name: headers.length >= 3 ? headers[2] : headers[1] },
        series:
          headers.length >= 3
            ? [
                {
                  type: "scatter",
                  symbolSize: 12,
                  name: `${headers[1]} vs ${headers[2]}`,
                  encode: { x: headers[1], y: headers[2], tooltip: headers.slice(0, 3) },
                },
              ]
            : [
                {
                  type: "scatter",
                  symbolSize: 12,
                  name: headers[1] || "Value",
                  encode: { x: headers[0], y: headers[1] || headers[0] },
                },
              ],
      });

    case "radar": {
      const valueHeaders = headers.slice(1);
      const effectiveCols = valueHeaders.length > 0 ? valueHeaders : [headers[0]];
      const indicators = effectiveCols.map((col, idx) => {
        const colIndex = valueHeaders.length > 0 ? idx + 1 : 0;
        const maxVal = body.reduce((m, row) => Math.max(m, Math.abs(toNumber(row[colIndex]))), 10);
        return { name: col, max: Math.ceil(maxVal * 1.2) || 10 };
      });
      return withWm({
        ...(titleText ? { title: { text: titleText, left: "center" } } : {}),
        tooltip: { trigger: "item" },
        legend: { bottom: 0, type: "scroll" },
        radar: { indicator: indicators, radius: "60%", center: ["50%", "50%"] },
        series: [
          {
            type: "radar",
            data: body.map((row) => ({
              name: String(row[0] ?? "Row"),
              value: effectiveCols.map((_, idx) =>
                toNumber(row[valueHeaders.length > 0 ? idx + 1 : 0])
              ),
            })),
          },
        ],
      });
    }

    case "heatmap": {
      const xCols = headers.slice(1);
      const yRows = body.map((r) => String(r[0] ?? ""));
      const points: [number, number, number][] = [];
      let minVal = Infinity;
      let maxVal = -Infinity;
      for (let yi = 0; yi < body.length; yi++) {
        for (let xi = 0; xi < xCols.length; xi++) {
          const v = toNumber(body[yi][xi + 1]);
          points.push([xi, yi, v]);
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
        }
      }
      if (!Number.isFinite(minVal)) minVal = 0;
      if (!Number.isFinite(maxVal) || maxVal === minVal) maxVal = minVal + 1;
      return withWm({
        ...(titleText ? { title: { text: titleText, left: "center" } } : {}),
        tooltip: { position: "top" },
        grid: { top: titleText ? 40 : 20, left: 72, right: 24, bottom: 56 },
        xAxis: { type: "category", data: xCols, splitArea: { show: true } },
        yAxis: { type: "category", data: yRows, splitArea: { show: true } },
        visualMap: {
          min: minVal,
          max: maxVal,
          orient: "horizontal",
          left: "center",
          bottom: 4,
          inRange: { color: ["#1e1b4b", "#6366f1", "#a855f7", "#f43f5e"] },
        },
        series: [
          {
            type: "heatmap",
            data: points,
            label: { show: true },
          },
        ],
      });
    }

    case "matrix": {
      const xCols = headers.slice(1);
      const yRows = body.map((r) => String(r[0] ?? ""));
      const bodyData: any[] = [];
      let maxVal = 1;
      for (let yi = 0; yi < body.length; yi++) {
        for (let xi = 0; xi < xCols.length; xi++) {
          const raw = body[yi][xi + 1];
          bodyData.push({
            coord: [xi, yi],
            value: raw !== undefined && raw !== null ? String(raw) : "",
          });
          const num = toNumber(raw);
          if (Math.abs(num) > maxVal) maxVal = Math.abs(num);
        }
      }
      return withWm({
        ...(titleText ? { title: { text: titleText, left: "center" } } : {}),
        tooltip: { trigger: "item" },
        matrix: {
          top: titleText ? 44 : 18,
          left: 16,
          right: 16,
          bottom: 18,
          x: {
            data: xCols.length > 0 ? xCols : [headers[0]],
          },
          y: {
            data: yRows.length > 0 ? yRows : ["Row 1"],
          },
          corner: {
            data: [{ coord: [-1, -1], value: headers[0] }],
          },
          body: {
            data: bodyData,
          },
        },
      });
    }

    case "watermark": {
      const rowTotals = body.map((r) => ({
        name: String(r[0] ?? ""),
        value: r.slice(1).reduce((sum: number, c: any) => sum + toNumber(c), 0),
      }));
      const colTotals = headers.slice(1).map((col, idx) => ({
        name: col,
        value: body.reduce((sum: number, r: any[]) => sum + toNumber(r[idx + 1]), 0),
      }));
      return {
        watermark: {
          text: wmText || "SolidFlow",
          opacity: 0.14,
          fontSize: 18,
          rotate: -25,
        },
        tooltip: {},
        title: [
          {
            text: titleText || "Spreadsheet Composite",
            left: "28%",
            top: 8,
            textAlign: "center",
          },
          {
            text: "Row Totals",
            left: "76%",
            top: 8,
            textAlign: "center",
          },
          {
            text: "Column Totals",
            left: "76%",
            top: "52%",
            textAlign: "center",
          },
        ],
        grid: [{ top: 44, left: 72, right: "44%", bottom: 32 }],
        xAxis: [{ type: "value", gridIndex: 0 }],
        yAxis: [
          {
            type: "category",
            gridIndex: 0,
            data: rowTotals.map((r) => r.name),
          },
        ],
        series: [
          {
            name: "Total",
            type: "bar",
            xAxisIndex: 0,
            yAxisIndex: 0,
            data: rowTotals.map((r) => r.value),
            label: { show: true, position: "right" },
          },
          {
            name: "Row Share",
            type: "pie",
            radius: [0, "26%"],
            center: ["76%", "30%"],
            data: rowTotals,
            label: { formatter: "{b}: {d}%" },
          },
          {
            name: "Column Share",
            type: "pie",
            radius: [0, "26%"],
            center: ["76%", "76%"],
            data: colTotals,
            label: { formatter: "{b}: {d}%" },
          },
        ],
      };
    }

    case "line":
    case "area":
    case "bar":
    default: {
      const seriesType = preset === "area" ? "line" : preset;
      return withWm({
        ...(titleText ? { title: { text: titleText, left: "center" } } : {}),
        tooltip: { trigger: "axis" },
        legend: { bottom: 0, type: "scroll" },
        grid: { top: titleText ? 42 : 24, left: 48, right: 20, bottom: 42 },
        dataset: { source: safeSource },
        xAxis: { type: "category" },
        yAxis: { type: "value" },
        series: Array.from({ length: numSeriesCount }, (_, idx) => ({
          type: seriesType,
          name: headers[idx + 1] || headers[0],
          smooth: seriesType === "line",
          ...(preset === "area" ? { areaStyle: { opacity: 0.25 } } : {}),
          encode: { x: headers[0], y: headers[idx + 1] || headers[0] },
        })),
      });
    }
  }
}
