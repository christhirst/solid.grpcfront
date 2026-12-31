import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  lazy,
  onCleanup,
  onMount,
  Show,
  Suspense,
  untrack,
} from "solid-js";
import { isServer } from "solid-js/web";
import {
  Check,
  ClipboardPaste,
  Copy,
  Grid3x3,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-solid";
import {
  buildEChartsOptionFromSpreadsheet,
  coerceSpreadsheetCell,
  DEFAULT_SPREADSHEET_SOURCE,
  parseSpreadsheetText,
  rowsToSpreadsheetMatrix,
  spreadsheetToTsv,
  type SpreadsheetChartPreset,
} from "~/lib/dashboard/spreadsheetParser";
import type { SpreadsheetWidgetConfig, WidgetConfig } from "~/lib/dashboard/widgetTypes";
import { extractLastStep, pollRun } from "~/lib/dashboard/runPolling";

const DashChart = lazy(() => import("~/components/dashboard/widgets/DashChart"));

const CHART_PRESETS: Array<{ value: SpreadsheetChartPreset; label: string }> = [
  { value: "bar", label: "Bar" },
  { value: "line", label: "Line" },
  { value: "area", label: "Area" },
  { value: "pie", label: "Pie" },
  { value: "scatter", label: "Scatter" },
  { value: "radar", label: "Radar" },
  { value: "heatmap", label: "Heatmap" },
  { value: "matrix", label: "Matrix (ECharts 6)" },
  { value: "watermark", label: "Watermark Composite" },
];

export interface SpreadsheetWidgetProps {
  btn: WidgetConfig;
  dashboardId?: string;
  readOnly?: boolean;
  isPreview?: boolean;
  workflow?: any;
  onUpdateConfig?: (next: SpreadsheetWidgetConfig) => void;
}

function cloneMatrix(source: any[][] | undefined): any[][] {
  if (!Array.isArray(source) || source.length === 0) {
    return DEFAULT_SPREADSHEET_SOURCE.map((row) => [...row]);
  }
  return source.map((row) => (Array.isArray(row) ? [...row] : [row]));
}

/**
 * Movable/resizable Dashboard Spreadsheet + Live ECharts 6 widget inspired by
 * `https://echarts.apache.org/en/spreadsheet.html`.
 *
 * Lives exclusively as a GridStack dashboard widget (`widgetType: "spreadsheet"`).
 */
export function SpreadsheetWidget(props: SpreadsheetWidgetProps) {
  const initialCfg = () => props.btn.spreadsheetConfig || {};

  const [source, setSource] = createSignal<any[][]>(cloneMatrix(initialCfg().source));
  let lastEmittedSourceJson = JSON.stringify(untrack(source));
  let disposed = false;
  let cancelPoll: (() => void) | null = null;
  onCleanup(() => {
    disposed = true;
    cancelPoll?.();
    cancelPoll = null;
  });

  const [viewMode, setViewMode] = createSignal<"split" | "chart" | "sheet">(
    initialCfg().viewMode || "split"
  );
  const [chartPreset, setChartPreset] = createSignal<SpreadsheetChartPreset>(
    initialCfg().chartType || "bar"
  );
  const [showPaste, setShowPaste] = createSignal(false);
  const [pasteText, setPasteText] = createSignal("");
  const [copiedJson, setCopiedJson] = createSignal(false);
  const [loadingWorkflow, setLoadingWorkflow] = createSignal(false);
  const [workflowError, setWorkflowError] = createSignal<string | null>(null);

  // Sync external config changes when edited from the dashboard config panel
  createEffect(() => {
    const cfg = props.btn.spreadsheetConfig;
    if (!cfg) return;
    if (cfg.chartType && cfg.chartType !== untrack(chartPreset)) {
      setChartPreset(cfg.chartType);
    }
    if (cfg.viewMode && cfg.viewMode !== untrack(viewMode)) {
      setViewMode(cfg.viewMode);
    }
    if (Array.isArray(cfg.source) && cfg.source.length > 0) {
      const incomingJson = JSON.stringify(cfg.source);
      if (
        incomingJson !== lastEmittedSourceJson &&
        incomingJson !== JSON.stringify(untrack(source))
      ) {
        lastEmittedSourceJson = incomingJson;
        setSource(cloneMatrix(cfg.source));
      }
    }
  });

  const canEdit = createMemo(
    () => !props.readOnly && (initialCfg().editable !== false || Boolean(props.isPreview))
  );

  const emitConfig = (patch: Partial<SpreadsheetWidgetConfig>) => {
    const next: SpreadsheetWidgetConfig = {
      source: untrack(source),
      chartType: untrack(chartPreset),
      viewMode: untrack(viewMode),
      editable: initialCfg().editable !== false,
      watermarkText: initialCfg().watermarkText,
      ...patch,
    };
    lastEmittedSourceJson = JSON.stringify(next.source);
    props.onUpdateConfig?.(next);
  };

  const chartOption = createMemo(() =>
    buildEChartsOptionFromSpreadsheet(source(), chartPreset(), {
      title: props.btn.label,
      watermarkText: initialCfg().watermarkText,
    })
  );

  const loadFromWorkflow = async () => {
    if (isServer || !props.dashboardId || !props.btn.workflowId || !props.btn.id) return;
    cancelPoll?.();
    cancelPoll = null;
    setLoadingWorkflow(true);
    setWorkflowError(null);
    try {
      const res = await fetch(
        `/api/dashboards/${props.dashboardId}/trigger/${props.btn.id}`,
        { method: "POST" }
      );
      if (disposed) return;
      const json = await res.json();
      if (disposed) return;
      if (!res.ok || !json.success) {
        setWorkflowError(json.error || "Failed to execute workflow.");
        setLoadingWorkflow(false);
        return;
      }
      cancelPoll = pollRun(
        json.runId,
        {
          onDone: (logs) => {
            cancelPoll = null;
            if (disposed) return;
            const { data } = extractLastStep(logs);
            const matrix = rowsToSpreadsheetMatrix(data);
            if (matrix.length >= 2) {
              lastEmittedSourceJson = JSON.stringify(matrix);
              setSource(matrix);
              emitConfig({ source: matrix });
            } else {
              setWorkflowError("Workflow returned no tabular rows.");
            }
            setLoadingWorkflow(false);
          },
          onError: (err) => {
            cancelPoll = null;
            if (disposed) return;
            setWorkflowError(err || "Workflow execution failed.");
            setLoadingWorkflow(false);
          },
        },
        { maxAttempts: 60, intervalMs: 1200 }
      );
    } catch (err: any) {
      if (disposed) return;
      setWorkflowError(err?.message || "Failed to load workflow data.");
      setLoadingWorkflow(false);
    }
  };

  onMount(() => {
    if (!isServer && !props.isPreview && props.dashboardId && props.btn.workflowId) {
      void loadFromWorkflow();
    }
  });

  const updateCell = (rowIdx: number, colIdx: number, rawValue: string) => {
    setSource((prev) => {
      const next = prev.map((r) => [...r]);
      if (!next[rowIdx]) return prev;
      next[rowIdx][colIdx] =
        rowIdx === 0 ? rawValue : coerceSpreadsheetCell(rawValue);
      emitConfig({ source: next });
      return next;
    });
  };

  const handleCellPaste = (e: ClipboardEvent, startRow: number, startCol: number) => {
    const text = e.clipboardData?.getData("text/plain") || "";
    if (!text.includes("\t") && !text.includes("\n") && !text.includes("\r")) {
      return; // Let normal single-cell paste proceed
    }
    e.preventDefault();
    const parsed = parseSpreadsheetText(text, { hasHeader: false });
    if (parsed.rows.length === 0) return;

    setSource((prev) => {
      const next = prev.map((r) => [...r]);
      const neededCols = Math.max(
        next[0]?.length || 0,
        startCol + (parsed.rows[0]?.length || 0)
      );
      while (next.length < startRow + parsed.rows.length) {
        next.push(Array(neededCols).fill(""));
      }
      for (let r = 0; r < next.length; r++) {
        while (next[r].length < neededCols) next[r].push("");
      }
      for (let r = 0; r < parsed.rows.length; r++) {
        for (let c = 0; c < parsed.rows[r].length; c++) {
          next[startRow + r][startCol + c] =
            startRow + r === 0
              ? String(parsed.rows[r][c] ?? "")
              : parsed.rows[r][c];
        }
      }
      emitConfig({ source: next });
      return next;
    });
  };

  const applyPastedSheet = () => {
    const parsed = parseSpreadsheetText(pasteText(), { hasHeader: true });
    if (parsed.datasetSource.length < 2) return;
    setSource(parsed.datasetSource);
    emitConfig({ source: parsed.datasetSource });
    setPasteText("");
    setShowPaste(false);
  };

  const addRow = () => {
    setSource((prev) => {
      const cols = prev[0]?.length || 3;
      const newRow = Array.from({ length: cols }, (_, i) => (i === 0 ? `Row ${prev.length}` : 0));
      const next = [...prev.map((r) => [...r]), newRow];
      emitConfig({ source: next });
      return next;
    });
  };

  const removeRow = (rowIdx: number) => {
    if (rowIdx === 0) return;
    setSource((prev) => {
      if (prev.length <= 2) return prev;
      const next = prev.filter((_, i) => i !== rowIdx);
      emitConfig({ source: next });
      return next;
    });
  };

  const addCol = () => {
    setSource((prev) => {
      const nextColIdx = (prev[0]?.length || 0) + 1;
      const next = prev.map((r, ri) => [...r, ri === 0 ? `Col ${nextColIdx}` : 0]);
      emitConfig({ source: next });
      return next;
    });
  };

  const removeCol = (colIdx: number) => {
    setSource((prev) => {
      if ((prev[0]?.length || 0) <= 2) return prev;
      const next = prev.map((r) => r.filter((_, ci) => ci !== colIdx));
      emitConfig({ source: next });
      return next;
    });
  };

  const copyEChartsJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(chartOption(), null, 2));
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 1600);
    } catch {}
  };

  const stopDrag = (e: Event) => {
    e.stopPropagation();
  };

  return (
    <div class="flex h-full min-h-0 w-full flex-col overflow-hidden rounded-2xl border border-cyan-500/25 bg-[#0a1014] p-3 shadow-xl">
      {/* Header Toolbar */}
      <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2">
        <div class="flex min-w-0 items-center gap-2">
          <Grid3x3 size={14} class="shrink-0 text-cyan-400" aria-hidden="true" />
          <h3 class="truncate text-xs font-bold uppercase tracking-wider text-cyan-300">
            {props.btn.label || "Spreadsheet"}
          </h3>
        </div>

        <div
          class="flex flex-wrap items-center gap-1.5"
          onMouseDown={stopDrag}
          onTouchStart={stopDrag}
        >
          {/* View Mode */}
          <div class="inline-flex overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/80 text-[10px]">
            <For each={["split", "sheet", "chart"] as const}>
              {(mode) => (
                <button
                  type="button"
                  onClick={() => {
                    setViewMode(mode);
                    emitConfig({ viewMode: mode });
                  }}
                  class={`px-2 py-1 font-medium capitalize transition-colors ${
                    viewMode() === mode
                      ? "bg-cyan-500/20 text-cyan-200"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  {mode}
                </button>
              )}
            </For>
          </div>

          {/* Chart Preset */}
          <select
            value={chartPreset()}
            onChange={(e) => {
              const next = e.currentTarget.value as SpreadsheetChartPreset;
              setChartPreset(next);
              emitConfig({ chartType: next });
            }}
            class="h-6 rounded-lg border border-zinc-800 bg-zinc-950 px-2 text-[10px] text-zinc-200 focus:border-cyan-500 focus:outline-none"
            aria-label="Spreadsheet chart type"
          >
            <For each={CHART_PRESETS}>
              {(p) => <option value={p.value}>{p.label}</option>}
            </For>
          </select>

          <Show when={canEdit()}>
            <button
              type="button"
              onClick={() => {
                const opening = !showPaste();
                setShowPaste(opening);
                if (opening && !pasteText()) {
                  setPasteText(spreadsheetToTsv(source()));
                }
              }}
              class="inline-flex h-6 items-center gap-1 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2 text-[10px] font-medium text-cyan-200 hover:bg-cyan-500/20 transition-colors"
              title="Paste Excel, Google Sheets, TSV, or CSV data"
            >
              <ClipboardPaste size={11} aria-hidden="true" />
              <span>Paste</span>
            </button>
          </Show>

          <Show when={props.btn.workflowId && props.dashboardId}>
            <button
              type="button"
              onClick={() => void loadFromWorkflow()}
              disabled={loadingWorkflow()}
              class="inline-flex h-6 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 text-[10px] text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 transition-colors"
              title="Refresh rows from bound workflow"
            >
              <RefreshCw
                size={10}
                class={loadingWorkflow() ? "animate-spin" : ""}
                aria-hidden="true"
              />
            </button>
          </Show>

          <button
            type="button"
            onClick={() => void copyEChartsJson()}
            class="inline-flex h-6 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 text-[10px] text-zinc-200 hover:bg-zinc-800 transition-colors"
            title="Copy generated ECharts 6 option JSON"
          >
            <Show when={copiedJson()} fallback={<Copy size={10} aria-hidden="true" />}>
              <Check size={10} class="text-emerald-400" aria-hidden="true" />
            </Show>
            <span>{copiedJson() ? "Copied" : "JSON"}</span>
          </button>
        </div>
      </div>

      <Show when={workflowError()}>
        <div class="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
          {workflowError()}
        </div>
      </Show>

      {/* Paste TSV/CSV Drawer */}
      <Show when={showPaste()}>
        <div
          class="mb-2.5 space-y-2 rounded-xl border border-cyan-500/30 bg-zinc-950/95 p-2.5"
          onMouseDown={stopDrag}
          onTouchStart={stopDrag}
        >
          <div class="text-[10px] font-semibold uppercase tracking-wide text-cyan-300">
            Paste Excel / Google Sheets / CSV / TSV
          </div>
          <textarea
            rows={4}
            class="w-full rounded-lg border border-zinc-800 bg-[#070a0d] p-2 font-mono text-[11px] text-zinc-200 focus:border-cyan-500 focus:outline-none"
            placeholder={"Region\tQ1\tQ2\nNorth\t120\t180\nSouth\t95\t140"}
            value={pasteText()}
            onInput={(e) => setPasteText(e.currentTarget.value)}
          />
          <div class="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setShowPaste(false)}
              class="rounded-md px-2.5 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={applyPastedSheet}
              class="rounded-md bg-cyan-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-cyan-500"
            >
              Apply Data
            </button>
          </div>
        </div>
      </Show>

      {/* Main Content Area: Split / Sheet / Chart */}
      <div
        class={`grid min-h-0 flex-1 gap-2.5 overflow-hidden ${
          viewMode() === "split" ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1"
        }`}
      >
        {/* Editable Sheet Grid */}
        <Show when={viewMode() === "split" || viewMode() === "sheet"}>
          <div
            class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-zinc-800/80 bg-[#090d11]"
            onMouseDown={stopDrag}
            onTouchStart={stopDrag}
          >
            <div class="min-h-0 flex-1 overflow-auto">
              <table class="w-full border-collapse text-xs">
                <thead class="sticky top-0 z-10 bg-zinc-900">
                  <tr>
                    <th class="w-7 border-b border-r border-zinc-800 px-1 py-1 text-[9px] text-zinc-500">
                      #
                    </th>
                    <Index each={source()[0] || []}>
                      {(header, colIdx) => (
                        <th class="min-w-[82px] border-b border-r border-zinc-800 p-0 text-left">
                          <div class="flex items-center">
                            <Show
                              when={canEdit()}
                              fallback={
                                <span class="px-2 py-1.5 font-semibold text-cyan-200">
                                  {String(header() ?? "")}
                                </span>
                              }
                            >
                              <input
                                type="text"
                                class="w-full bg-transparent px-2 py-1.5 font-semibold text-cyan-200 focus:bg-cyan-500/10 focus:outline-none"
                                value={String(header() ?? "")}
                                onInput={(e) => updateCell(0, colIdx, e.currentTarget.value)}
                                onPaste={(e) => handleCellPaste(e, 0, colIdx)}
                              />
                              <Show when={(source()[0]?.length || 0) > 2}>
                                <button
                                  type="button"
                                  onClick={() => removeCol(colIdx)}
                                  class="px-1 text-zinc-600 hover:text-rose-400"
                                  title="Remove column"
                                >
                                  <Trash2 size={10} aria-hidden="true" />
                                </button>
                              </Show>
                            </Show>
                          </div>
                        </th>
                      )}
                    </Index>
                  </tr>
                </thead>
                <tbody>
                  <Index each={source().slice(1)}>
                    {(row, bodyIdx) => {
                      const rowIdx = () => bodyIdx + 1;
                      return (
                        <tr class="hover:bg-zinc-900/40">
                          <td class="border-b border-r border-zinc-800/80 px-1 text-center text-[9px] text-zinc-500">
                            <Show when={canEdit() && source().length > 2} fallback={rowIdx()}>
                              <button
                                type="button"
                                onClick={() => removeRow(rowIdx())}
                                class="text-zinc-500 hover:text-rose-400"
                                title="Remove row"
                              >
                                {rowIdx()}
                              </button>
                            </Show>
                          </td>
                          <Index each={row()}>
                            {(cell, colIdx) => (
                              <td class="border-b border-r border-zinc-800/70 p-0">
                                <Show
                                  when={canEdit()}
                                  fallback={
                                    <span class="block px-2 py-1 font-mono text-[11px] text-zinc-200">
                                      {String(cell() ?? "")}
                                    </span>
                                  }
                                >
                                  <input
                                    type="text"
                                    class="w-full bg-transparent px-2 py-1 font-mono text-[11px] text-zinc-200 focus:bg-cyan-500/10 focus:outline-none"
                                    value={String(cell() ?? "")}
                                    onInput={(e) =>
                                      updateCell(rowIdx(), colIdx, e.currentTarget.value)
                                    }
                                    onPaste={(e) => handleCellPaste(e, rowIdx(), colIdx)}
                                  />
                                </Show>
                              </td>
                            )}
                          </Index>
                        </tr>
                      );
                    }}
                  </Index>
                </tbody>
              </table>
            </div>
            <Show when={canEdit()}>
              <div class="flex items-center gap-2 border-t border-zinc-800/80 bg-zinc-900/70 px-2 py-1 text-[10px]">
                <button
                  type="button"
                  onClick={addRow}
                  class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-800 hover:text-white"
                >
                  <Plus size={10} aria-hidden="true" />
                  <span>Row</span>
                </button>
                <button
                  type="button"
                  onClick={addCol}
                  class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-800 hover:text-white"
                >
                  <Plus size={10} aria-hidden="true" />
                  <span>Column</span>
                </button>
                <span class="ml-auto text-zinc-500">Tip: paste directly from Excel/Sheets</span>
              </div>
            </Show>
          </div>
        </Show>

        {/* Live ECharts 6 Chart Pane */}
        <Show when={viewMode() === "split" || viewMode() === "chart"}>
          <div class="flex min-h-[180px] min-w-0 flex-1 flex-col">
            <Suspense
              fallback={<div class="flex-1 animate-pulse rounded-xl bg-zinc-900/50" />}
            >
              <DashChart
                chartType="echarts"
                echartsOption={chartOption()}
                data={[]}
                height="100%"
                title={props.btn.label || "Spreadsheet Chart"}
              />
            </Suspense>
          </div>
        </Show>
      </div>
    </div>
  );
}

export default SpreadsheetWidget;
