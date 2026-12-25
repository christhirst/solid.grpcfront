import { createMemo, createSignal, For, Show } from "solid-js";
import { Lock, Shuffle, Sparkles, X } from "lucide-solid";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  detectArrayPaths,
  executeVisualTransform,
  extractItemFields,
  generateEquivalentJsonata,
  isUnaryFilterOperator,
  mergeTransformSources,
  resolveInputArray,
  type TransformFieldEdit,
  type TransformFieldMapping,
  type TransformFilterOperator,
  type TransformFilterRule,
  type TransformOutputMode,
  type TransformStringOpType,
  type VisualTransformConfig,
} from "~/lib/dataTransformer";
import type { WorkflowStep } from "~/lib/stepCategories";

export interface TransformStepEditorProps {
  step: WorkflowStep;
  runLogs: any[];
  onUpdate: (field: string, value: any) => void;
  onUpdateMany: (patch: Record<string, any>) => void;
}

const FILTER_OPERATOR_OPTIONS: Array<{
  value: TransformFilterOperator;
  label: string;
}> = [
  { value: "is_empty", label: "is empty / null" },
  { value: "is_not_empty", label: "is not empty" },
  { value: "is_null", label: "is null / missing" },
  { value: "is_not_null", label: "is not null" },
  { value: "equals", label: "equals (=)" },
  { value: "not_equals", label: "not equals (!=)" },
  { value: "contains", label: "contains" },
  { value: "not_contains", label: "does not contain" },
  { value: "starts_with", label: "starts with" },
  { value: "ends_with", label: "ends with" },
  { value: "regex", label: "matches regex" },
  { value: "gt", label: "greater than (>)" },
  { value: "gte", label: "greater or equal (>=)" },
  { value: "lt", label: "less than (<)" },
  { value: "lte", label: "less or equal (<=)" },
  { value: "in", label: "in list (comma separated)" },
  { value: "not_in", label: "not in list (comma separated)" },
];

const STRING_OP_OPTIONS: Array<{
  value: TransformStringOpType;
  label: string;
}> = [
  { value: "delete", label: "Delete / Remove text" },
  { value: "replace", label: "Find & Replace" },
  { value: "regex_replace", label: "Regex Find & Replace" },
  { value: "strip_prefix", label: "Remove prefix" },
  { value: "strip_suffix", label: "Remove suffix" },
  { value: "trim_chars", label: "Strip edge characters" },
  { value: "trim", label: "Trim whitespace" },
  { value: "lowercase", label: "Lowercase" },
  { value: "uppercase", label: "Uppercase" },
  { value: "prepend", label: "Prepend text" },
  { value: "append", label: "Append text" },
];

const UNARY_STRING_OPS = new Set<TransformStringOpType>([
  "trim",
  "lowercase",
  "uppercase",
]);

const CASE_SENSITIVE_STRING_OPS = new Set<TransformStringOpType>([
  "delete",
  "replace",
  "regex_replace",
  "strip_prefix",
  "strip_suffix",
]);

export default function TransformStepEditor(props: TransformStepEditorProps) {
  const [showShapeOptions, setShowShapeOptions] = createSignal(false);

  const hasVisualConfig = createMemo(() => {
    const s = props.step;
    return Boolean(
      s.transformInputPath ||
        (Array.isArray(s.transformFilters) && s.transformFilters.length > 0) ||
        (Array.isArray(s.transformFieldEdits) && s.transformFieldEdits.length > 0) ||
        (Array.isArray(s.transformMapFields) && s.transformMapFields.length > 0) ||
        s.transformPluckField ||
        s.transformSortBy ||
        s.transformDedupeBy ||
        s.transformLimit ||
        s.transformOutputMode
    );
  });

  const activeMode = createMemo<"visual" | "jsonata">(() => {
    const explicit = props.step.transformMode;
    if (explicit === "visual" || explicit === "jsonata") return explicit;
    if (hasVisualConfig()) return "visual";
    const expr = (props.step.transformExpression || "").trim();
    if (expr && expr !== "$") return "jsonata";
    return "visual";
  });

  const upstreamEntries = createMemo(() => {
    const srcIds = Array.isArray(props.step.sourceStepIds)
      ? props.step.sourceStepIds
      : [];
    const logs = Array.isArray(props.runLogs) ? props.runLogs : [];
    const entries: Array<{ stepId: string; data: any }> = [];
    for (const srcId of srcIds) {
      const log = logs.find((l: any) => l?.stepId === srcId);
      if (log && log.response !== undefined) {
        entries.push({ stepId: srcId, data: log.response });
      }
    }
    return entries;
  });

  const mergedUpstream = createMemo(() => {
    const entries = upstreamEntries();
    if (entries.length === 0) return undefined;
    if (entries.length === 1) return entries[0].data;
    return mergeTransformSources(entries, props.step.mergeStrategy || "concat");
  });

  const detectedArrays = createMemo(() => {
    const raw = mergedUpstream();
    if (raw === undefined) return [];
    return detectArrayPaths(raw);
  });

  const resolvedPreviewInput = createMemo(() => {
    const raw = mergedUpstream();
    if (raw === undefined) return { items: [], resolvedPath: "" };
    return resolveInputArray(raw, props.step.transformInputPath);
  });

  const discoveredFields = createMemo(() => {
    return extractItemFields(resolvedPreviewInput().items);
  });

  const visualConfig = createMemo<VisualTransformConfig>(() => ({
    inputPath: props.step.transformInputPath,
    filterLogic: props.step.transformFilterLogic || "all",
    filters: Array.isArray(props.step.transformFilters)
      ? props.step.transformFilters
      : [],
    fieldEdits: Array.isArray(props.step.transformFieldEdits)
      ? props.step.transformFieldEdits
      : [],
    mapFields: Array.isArray(props.step.transformMapFields)
      ? props.step.transformMapFields
      : [],
    pluckField: props.step.transformPluckField,
    sortBy: props.step.transformSortBy,
    sortDir: props.step.transformSortDir || "asc",
    dedupeBy: props.step.transformDedupeBy,
    limit: props.step.transformLimit,
    outputMode: props.step.transformOutputMode || "array",
    wrapKey: props.step.transformWrapKey,
  }));

  const livePreview = createMemo(() => {
    const raw = mergedUpstream();
    if (raw === undefined) return null;
    try {
      return executeVisualTransform(raw, visualConfig());
    } catch {
      return null;
    }
  });

  const formattedPreviewText = createMemo(() => {
    const res = livePreview();
    if (!res) return "";
    try {
      const text = JSON.stringify(res.output, null, 2);
      return text.length > 4000
        ? `${text.slice(0, 4000)}\n... (truncated preview)`
        : text;
    } catch {
      return String(res.output);
    }
  });

  const datalistId = () => `transform-fields-${props.step.id}`;

  const addFilterRule = (preset?: { field?: string; operator?: TransformFilterOperator; value?: string }) => {
    const fields = discoveredFields();
    const defaultField =
      preset?.field ??
      (fields.includes("description") ? "description" : fields[0] || "");
    const current: TransformFilterRule[] = Array.isArray(props.step.transformFilters)
      ? props.step.transformFilters
      : [];
    const next: TransformFilterRule[] = [
      ...current,
      {
        id: `flt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        field: defaultField,
        operator: preset?.operator || "is_empty",
        value: preset?.value ?? "",
        caseSensitive: false,
      },
    ];
    props.onUpdateMany({
      transformMode: "visual",
      transformFilters: next,
    });
  };

  const updateFilterRule = (
    ruleId: string,
    patch: Partial<TransformFilterRule>
  ) => {
    const current: TransformFilterRule[] = Array.isArray(props.step.transformFilters)
      ? props.step.transformFilters
      : [];
    props.onUpdate(
      "transformFilters",
      current.map((r) => (r.id === ruleId ? { ...r, ...patch } : r))
    );
  };

  const removeFilterRule = (ruleId: string) => {
    const current: TransformFilterRule[] = Array.isArray(props.step.transformFilters)
      ? props.step.transformFilters
      : [];
    props.onUpdate(
      "transformFilters",
      current.filter((r) => r.id !== ruleId)
    );
  };

  const addFieldEdit = (preset?: Partial<TransformFieldEdit>) => {
    const fields = discoveredFields();
    const defaultField =
      preset?.field ??
      (fields.includes("id") ? "id" : fields[0] || "");
    const current: TransformFieldEdit[] = Array.isArray(props.step.transformFieldEdits)
      ? props.step.transformFieldEdits
      : [];
    const next: TransformFieldEdit[] = [
      ...current,
      {
        id: `edt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        field: defaultField,
        op: preset?.op || "delete",
        find: preset?.find ?? "",
        replace: preset?.replace ?? "",
        caseSensitive: preset?.caseSensitive ?? false,
        targetField: preset?.targetField ?? "",
      },
    ];
    props.onUpdateMany({
      transformMode: "visual",
      transformFieldEdits: next,
    });
  };

  const addCleanRecordIdPreset = () => {
    const fields = discoveredFields();
    const targetField = fields.includes("id") ? "id" : fields[0] || "id";
    const sampleItem = resolvedPreviewInput().items[0];
    const sampleVal =
      sampleItem && typeof sampleItem === "object"
        ? String(sampleItem[targetField] ?? "")
        : typeof sampleItem === "string"
          ? sampleItem
          : "";
    const prefixMatch = sampleVal.match(/^([a-zA-Z0-9_]+:)/);
    const detectedPrefix = prefixMatch ? prefixMatch[1] : "";
    const current: TransformFieldEdit[] = Array.isArray(props.step.transformFieldEdits)
      ? props.step.transformFieldEdits
      : [];
    const stamp = Date.now();
    const next: TransformFieldEdit[] = [
      ...current,
      detectedPrefix
        ? {
            id: `edt_${stamp}_p`,
            field: targetField,
            op: "strip_prefix",
            find: detectedPrefix,
            replace: "",
            caseSensitive: false,
            targetField: "",
          }
        : {
            id: `edt_${stamp}_p`,
            field: targetField,
            op: "regex_replace",
            find: "^[^:]+:",
            replace: "",
            caseSensitive: false,
            targetField: "",
          },
      {
        id: `edt_${stamp}_c`,
        field: targetField,
        op: "trim_chars",
        find: "`⟨⟩",
        replace: "",
        caseSensitive: false,
        targetField: "",
      },
    ];
    props.onUpdateMany({
      transformMode: "visual",
      transformFieldEdits: next,
    });
  };

  const updateFieldEdit = (
    editId: string,
    patch: Partial<TransformFieldEdit>
  ) => {
    const current: TransformFieldEdit[] = Array.isArray(props.step.transformFieldEdits)
      ? props.step.transformFieldEdits
      : [];
    props.onUpdate(
      "transformFieldEdits",
      current.map((e) => (e.id === editId ? { ...e, ...patch } : e))
    );
  };

  const removeFieldEdit = (editId: string) => {
    const current: TransformFieldEdit[] = Array.isArray(props.step.transformFieldEdits)
      ? props.step.transformFieldEdits
      : [];
    props.onUpdate(
      "transformFieldEdits",
      current.filter((e) => e.id !== editId)
    );
  };

  const addMapField = () => {
    const current: TransformFieldMapping[] = Array.isArray(
      props.step.transformMapFields
    )
      ? props.step.transformMapFields
      : [];
    const firstField = discoveredFields()[0] || "";
    props.onUpdate("transformMapFields", [
      ...current,
      {
        id: `map_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        targetKey: firstField,
        sourcePath: firstField,
      },
    ]);
  };

  const updateMapField = (
    mapId: string,
    patch: Partial<TransformFieldMapping>
  ) => {
    const current: TransformFieldMapping[] = Array.isArray(
      props.step.transformMapFields
    )
      ? props.step.transformMapFields
      : [];
    props.onUpdate(
      "transformMapFields",
      current.map((m) => (m.id === mapId ? { ...m, ...patch } : m))
    );
  };

  const removeMapField = (mapId: string) => {
    const current: TransformFieldMapping[] = Array.isArray(
      props.step.transformMapFields
    )
      ? props.step.transformMapFields
      : [];
    props.onUpdate(
      "transformMapFields",
      current.filter((m) => m.id !== mapId)
    );
  };

  const handleConvertToJsonata = () => {
    const expr = generateEquivalentJsonata(visualConfig());
    props.onUpdateMany({
      transformMode: "jsonata",
      transformExpression: expr,
    });
  };

  return (
    <div class="rounded-xl border border-purple-500/30 bg-[#120e1c] p-4 space-y-4">
      <datalist id={datalistId()}>
        <For each={discoveredFields()}>
          {(fieldName) => <option value={fieldName} />}
        </For>
      </datalist>

      {/* Header + Mode Switcher */}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <p class="text-[11px] font-bold text-purple-300 uppercase tracking-wider flex items-center gap-1.5">
            <Shuffle size={13} class="shrink-0" aria-hidden="true" />
            <span>Data Transformer</span>
          </p>
          <Show when={upstreamEntries().length === 0}>
            <Badge variant="amber" class="text-[10px]">
              Connect an upstream step above
            </Badge>
          </Show>
        </div>

        <div class="inline-flex rounded-lg border border-purple-500/30 bg-[#0a0a0f] p-0.5">
          <button
            type="button"
            onClick={() => props.onUpdate("transformMode", "visual")}
            class={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
              activeMode() === "visual"
                ? "bg-purple-600 text-white shadow-sm"
                : "text-[#8b8b9e] hover:text-white"
            }`}
          >
            Visual Builder
          </button>
          <button
            type="button"
            onClick={() => props.onUpdate("transformMode", "jsonata")}
            class={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
              activeMode() === "jsonata"
                ? "bg-purple-600 text-white shadow-sm"
                : "text-[#8b8b9e] hover:text-white"
            }`}
          >
            JSONata (Advanced)
          </button>
        </div>
      </div>

      {/* VISUAL BUILDER TAB */}
      <Show
        when={activeMode() === "visual"}
        fallback={
          <div class="space-y-3">
            <div>
              <label class="mb-1 block text-xs text-[#8b8b9e]">
                Quick Presets
              </label>
              <div class="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => props.onUpdate("transformExpression", "$")}
                  class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2e2640] border border-purple-500/20 text-[10px] text-purple-200"
                >
                  Pass Through ($)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdate(
                      "transformExpression",
                      "[source.workflows[$not($exists(description)) or description = null or $trim($string(description)) = '']]"
                    )
                  }
                  class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2e2640] border border-purple-500/20 text-[10px] text-purple-200"
                >
                  Filter Empty/Null Description
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdate(
                      "transformExpression",
                      "[\n  source[status = 'ACTIVE']\n]"
                    )
                  }
                  class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2e2640] border border-purple-500/20 text-[10px] text-purple-200"
                >
                  Filter Array (Safe)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdate(
                      "transformExpression",
                      'source.{\n  "id": id,\n  "name": name\n}'
                    )
                  }
                  class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2e2640] border border-purple-500/20 text-[10px] text-purple-200"
                >
                  Map Fields
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdate(
                      "transformExpression",
                      "$toPem(source.data.ca_chain ? source.data.ca_chain : source)"
                    )
                  }
                  class="inline-flex items-center gap-1 px-2 py-1 rounded bg-fuchsia-950/60 hover:bg-fuchsia-900/60 border border-fuchsia-500/30 text-[10px] text-fuchsia-200"
                >
                  <Lock size={10} class="shrink-0" aria-hidden="true" />
                  <span>OpenBao Cert ($toPem)</span>
                </button>
              </div>
            </div>

            <Show when={discoveredFields().length > 0}>
              <div>
                <div class="text-[10px] text-[#8b8b9e] mb-1">
                  Upstream Fields (from last run):
                </div>
                <div class="flex flex-wrap gap-1">
                  <For each={discoveredFields()}>
                    {(fName) => (
                      <span class="px-1.5 py-0.5 rounded bg-[#1a1628] border border-purple-500/20 text-[10px] font-mono text-purple-200">
                        {fName}
                      </span>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <div>
              <label class="mb-1 flex items-center justify-between text-xs text-[#8b8b9e]">
                <span>Transformation Expression</span>
                <span class="text-[9px] text-[#5b5b6e]">
                  Helpers: $toPem, $sed, $grep, $unescape, $base64Decode, $pipeline
                </span>
              </label>
              <textarea
                class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-3 text-xs text-purple-200 font-mono focus:border-purple-500 focus:outline-none resize-y"
                rows="6"
                placeholder="$"
                value={props.step.transformExpression || "$"}
                onInput={(e) =>
                  props.onUpdate("transformExpression", e.currentTarget.value)
                }
              />
            </div>
          </div>
        }
      >
        {/* 1. Input List Path */}
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <label class="text-xs font-medium text-[#c8c8d8]">
              1. Input List Path (optional)
            </label>
            <Show when={!props.step.transformInputPath && resolvedPreviewInput().resolvedPath}>
              <span class="text-[10px] text-emerald-400 font-mono">
                Auto-detected: {resolvedPreviewInput().resolvedPath}
              </span>
            </Show>
          </div>
          <input
            type="text"
            class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-3 py-1.5 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
            placeholder="Auto (e.g. workflows, data.items, or leave blank)"
            value={props.step.transformInputPath || ""}
            onInput={(e) =>
              props.onUpdate("transformInputPath", e.currentTarget.value)
            }
          />
          <Show when={detectedArrays().length > 0}>
            <div class="flex flex-wrap items-center gap-1.5 pt-1">
              <span class="text-[10px] text-[#8b8b9e]">Detected lists:</span>
              <For each={detectedArrays()}>
                {(arrInfo) => (
                  <button
                    type="button"
                    onClick={() =>
                      props.onUpdate("transformInputPath", arrInfo.path)
                    }
                    class={`px-2 py-0.5 rounded text-[10px] font-mono border transition-colors ${
                      (props.step.transformInputPath || "") === arrInfo.path
                        ? "bg-purple-600/30 border-purple-500 text-purple-200"
                        : "bg-[#1a1628] border-[#2a2a3a] text-[#b4b4c8] hover:border-purple-500/40"
                    }`}
                  >
                    {arrInfo.path || "(root)"} ({arrInfo.count})
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>

        {/* 2. Filter Conditions */}
        <div class="rounded-lg border border-[#2a2a3a]/80 bg-[#0d0a15] p-3 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="text-xs font-semibold text-purple-200">
                2. Filter Items
              </span>
              <Show when={(props.step.transformFilters || []).length > 1}>
                <div class="inline-flex rounded border border-[#2a2a3a] bg-[#0a0a0f] p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => props.onUpdate("transformFilterLogic", "all")}
                    class={`px-2 py-0.5 rounded ${
                      (props.step.transformFilterLogic || "all") === "all"
                        ? "bg-purple-600 text-white"
                        : "text-[#8b8b9e] hover:text-white"
                    }`}
                  >
                    Match ALL (AND)
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onUpdate("transformFilterLogic", "any")}
                    class={`px-2 py-0.5 rounded ${
                      props.step.transformFilterLogic === "any"
                        ? "bg-purple-600 text-white"
                        : "text-[#8b8b9e] hover:text-white"
                    }`}
                  >
                    Match ANY (OR)
                  </button>
                </div>
              </Show>
            </div>

            <div class="flex items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                class="h-7 px-2.5 text-[11px]"
                onClick={() => addFilterRule()}
              >
                + Add Filter
              </Button>
            </div>
          </div>

          <Show
            when={(props.step.transformFilters || []).length > 0}
            fallback={
              <p class="text-[11px] text-[#6b6b80] italic">
                No filters configured — all items pass through. Click "+ Add Filter" (e.g.{" "}
                <span class="font-mono text-purple-300">description is empty / null</span>).
              </p>
            }
          >
            <div class="space-y-2">
              <For each={props.step.transformFilters || []}>
                {(rule) => (
                  <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center rounded-lg bg-[#141020] p-2 border border-[#2a2a3a]/70">
                    <div class="sm:col-span-4">
                      <input
                        type="text"
                        list={datalistId()}
                        class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                        placeholder="Field (e.g. description)"
                        value={rule.field}
                        onInput={(e) =>
                          updateFilterRule(rule.id, {
                            field: e.currentTarget.value,
                          })
                        }
                      />
                    </div>
                    <div class="sm:col-span-4">
                      <select
                        class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-purple-200 focus:border-purple-500 focus:outline-none"
                        value={rule.operator}
                        onChange={(e) =>
                          updateFilterRule(rule.id, {
                            operator: e.currentTarget.value as TransformFilterOperator,
                          })
                        }
                      >
                        <For each={FILTER_OPERATOR_OPTIONS}>
                          {(opt) => (
                            <option value={opt.value}>{opt.label}</option>
                          )}
                        </For>
                      </select>
                    </div>
                    <div class="sm:col-span-3">
                      <Show
                        when={!isUnaryFilterOperator(rule.operator)}
                        fallback={
                          <span class="block text-[10px] text-[#6b6b80] italic px-1">
                            Matches null &amp; &quot;&quot;
                          </span>
                        }
                      >
                        <input
                          type="text"
                          class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                          placeholder="Value..."
                          value={rule.value || ""}
                          onInput={(e) =>
                            updateFilterRule(rule.id, {
                              value: e.currentTarget.value,
                            })
                          }
                        />
                      </Show>
                    </div>
                    <div class="sm:col-span-1 flex justify-end">
                      <button
                        type="button"
                        onClick={() => removeFilterRule(rule.id)}
                        title="Remove filter"
                        class="p-1 rounded text-[#6b6b80] hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                      >
                        <X size={14} class="shrink-0" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>

        {/* 3. Edit / Clean Text Fields (Find & Replace / Delete) */}
        <div class="rounded-lg border border-[#2a2a3a]/80 bg-[#0d0a15] p-3 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="text-xs font-semibold text-purple-200">
                3. Edit / Clean Text Fields (Find &amp; Replace / Delete)
              </span>
              <Show when={(props.step.transformFieldEdits || []).length > 0}>
                <Badge variant="purple" class="text-[10px]">
                  {(props.step.transformFieldEdits || []).length} edit{(props.step.transformFieldEdits || []).length === 1 ? "" : "s"}
                </Badge>
              </Show>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={addCleanRecordIdPreset}
                class="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#1b152a] hover:bg-purple-500/20 border border-purple-500/30 text-[10px] font-medium text-purple-200 transition-colors"
                title="Strip table prefix (e.g. workflow:) and surrounding backticks/brackets from ID"
              >
                <Sparkles size={10} class="shrink-0" aria-hidden="true" />
                <span>Clean Record ID</span>
              </button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                class="h-7 px-2.5 text-[11px]"
                onClick={() => addFieldEdit({ op: "delete" })}
              >
                + Add Text Edit
              </Button>
            </div>
          </div>

          <Show
            when={(props.step.transformFieldEdits || []).length > 0}
            fallback={
              <p class="text-[11px] text-[#6b6b80] italic">
                Optional — remove prefixes (e.g. <span class="font-mono text-purple-300">workflow:</span>), strip backticks, or find &amp; replace text/regex inside any field before passing items downstream.
              </p>
            }
          >
            <div class="space-y-2">
              <For each={props.step.transformFieldEdits || []}>
                {(edit) => {
                  const needsFindAndReplace = () =>
                    edit.op === "replace" || edit.op === "regex_replace";
                  const isUnary = () => UNARY_STRING_OPS.has(edit.op);
                  const supportsCase = () => CASE_SENSITIVE_STRING_OPS.has(edit.op);
                  const isPrependAppend = () =>
                    edit.op === "prepend" || edit.op === "append";
                  const findPlaceholder = () => {
                    switch (edit.op) {
                      case "delete":
                        return "Text to delete (e.g. workflow:)";
                      case "replace":
                        return "Find text...";
                      case "regex_replace":
                        return "Regex pattern (e.g. ^workflow:|`)";
                      case "strip_prefix":
                        return "Prefix (e.g. workflow:)";
                      case "strip_suffix":
                        return "Suffix...";
                      case "trim_chars":
                        return "Edge chars (e.g. `⟨⟩)";
                      default:
                        return "Text...";
                    }
                  };

                  return (
                    <div class="rounded-lg bg-[#141020] p-2.5 border border-[#2a2a3a]/70 space-y-2">
                      <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                        <div class="sm:col-span-3">
                          <input
                            type="text"
                            list={datalistId()}
                            class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                            placeholder="Field (e.g. id)"
                            value={edit.field}
                            onInput={(e) =>
                              updateFieldEdit(edit.id, {
                                field: e.currentTarget.value,
                              })
                            }
                          />
                        </div>
                        <div class="sm:col-span-3">
                          <select
                            class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-purple-200 focus:border-purple-500 focus:outline-none"
                            value={edit.op}
                            onChange={(e) =>
                              updateFieldEdit(edit.id, {
                                op: e.currentTarget.value as TransformStringOpType,
                              })
                            }
                          >
                            <For each={STRING_OP_OPTIONS}>
                              {(opt) => (
                                <option value={opt.value}>{opt.label}</option>
                              )}
                            </For>
                          </select>
                        </div>

                        <div class={needsFindAndReplace() ? "sm:col-span-5" : "sm:col-span-5"}>
                          <Show
                            when={!isUnary()}
                            fallback={
                              <span class="block text-[10px] text-[#7a7a92] italic px-1">
                                Applied directly to <span class="font-mono text-purple-300">{edit.field || "item"}</span>
                              </span>
                            }
                          >
                            <Show
                              when={needsFindAndReplace()}
                              fallback={
                                <Show
                                  when={isPrependAppend()}
                                  fallback={
                                    <div class="flex items-center gap-1.5">
                                      <input
                                        type="text"
                                        class="flex-1 min-w-0 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                                        placeholder={findPlaceholder()}
                                        value={edit.find || ""}
                                        onInput={(e) =>
                                          updateFieldEdit(edit.id, {
                                            find: e.currentTarget.value,
                                          })
                                        }
                                      />
                                      <Show when={supportsCase()}>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            updateFieldEdit(edit.id, {
                                              caseSensitive: !edit.caseSensitive,
                                            })
                                          }
                                          title={
                                            edit.caseSensitive
                                              ? "Case-sensitive (click to ignore case)"
                                              : "Case-insensitive (click to match exact case)"
                                          }
                                          class={`px-1.5 py-1 rounded border text-[10px] font-mono transition-colors ${
                                            edit.caseSensitive
                                              ? "bg-purple-600/30 border-purple-500 text-purple-200"
                                              : "bg-[#0a0a0f] border-[#2a2a3a] text-[#6b6b80] hover:text-white"
                                          }`}
                                        >
                                          Aa
                                        </button>
                                      </Show>
                                    </div>
                                  }
                                >
                                  <input
                                    type="text"
                                    class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                                    placeholder={edit.op === "prepend" ? "Text to prepend..." : "Text to append..."}
                                    value={edit.replace ?? edit.find ?? ""}
                                    onInput={(e) =>
                                      updateFieldEdit(edit.id, {
                                        replace: e.currentTarget.value,
                                      })
                                    }
                                  />
                                </Show>
                              }
                            >
                              <div class="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  class="flex-1 min-w-0 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                                  placeholder={findPlaceholder()}
                                  value={edit.find || ""}
                                  onInput={(e) =>
                                    updateFieldEdit(edit.id, {
                                      find: e.currentTarget.value,
                                    })
                                  }
                                />
                                <span class="text-[#6b6b80] text-xs">→</span>
                                <input
                                  type="text"
                                  class="flex-1 min-w-0 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-emerald-200 font-mono focus:border-purple-500 focus:outline-none"
                                  placeholder="Replace (blank = delete)"
                                  value={edit.replace || ""}
                                  onInput={(e) =>
                                    updateFieldEdit(edit.id, {
                                      replace: e.currentTarget.value,
                                    })
                                  }
                                />
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateFieldEdit(edit.id, {
                                      caseSensitive: !edit.caseSensitive,
                                    })
                                  }
                                  title={
                                    edit.caseSensitive
                                      ? "Case-sensitive (click to ignore case)"
                                      : "Case-insensitive (click to match exact case)"
                                  }
                                  class={`px-1.5 py-1 rounded border text-[10px] font-mono transition-colors ${
                                    edit.caseSensitive
                                      ? "bg-purple-600/30 border-purple-500 text-purple-200"
                                      : "bg-[#0a0a0f] border-[#2a2a3a] text-[#6b6b80] hover:text-white"
                                  }`}
                                >
                                  Aa
                                </button>
                              </div>
                            </Show>
                          </Show>
                        </div>

                        <div class="sm:col-span-1 flex justify-end">
                          <button
                            type="button"
                            onClick={() => removeFieldEdit(edit.id)}
                            title="Remove text edit"
                            class="p-1 rounded text-[#6b6b80] hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                          >
                            <X size={14} class="shrink-0" aria-hidden="true" />
                          </button>
                        </div>
                      </div>

                      <div class="flex items-center gap-2 text-[10px] text-[#7a7a92]">
                        <span>Save result as (optional):</span>
                        <input
                          type="text"
                          class="w-44 rounded border border-[#2a2a3a]/70 bg-[#0a0a0f] px-2 py-0.5 text-[10px] text-purple-200 font-mono focus:border-purple-500 focus:outline-none"
                          placeholder={`In place (${edit.field || "item"})`}
                          value={edit.targetField || ""}
                          onInput={(e) =>
                            updateFieldEdit(edit.id, {
                              targetField: e.currentTarget.value,
                            })
                          }
                        />
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>

        {/* 4. Shape, Sort, Limit & Output (Collapsible) */}
        <div class="rounded-lg border border-[#2a2a3a]/80 bg-[#0d0a15] overflow-hidden">
          <button
            type="button"
            onClick={() => setShowShapeOptions(!showShapeOptions())}
            class="w-full px-3 py-2 flex items-center justify-between text-xs font-medium text-[#b4b4c8] hover:text-white hover:bg-[#171226] transition-colors"
          >
            <span>4. Shape, Sort, Limit &amp; Output (Optional)</span>
            <span class="text-[10px] text-purple-300">
              {showShapeOptions() ? "Hide ▲" : "Configure ▾"}
            </span>
          </button>

          <Show when={showShapeOptions()}>
            <div class="p-3 pt-1 border-t border-[#2a2a3a]/60 space-y-3">
              <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                <div>
                  <label class="mb-1 block text-[10px] text-[#8b8b9e]">
                    Output Mode
                  </label>
                  <select
                    class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-white focus:border-purple-500 focus:outline-none"
                    value={props.step.transformOutputMode || "array"}
                    onChange={(e) =>
                      props.onUpdate(
                        "transformOutputMode",
                        e.currentTarget.value as TransformOutputMode
                      )
                    }
                  >
                    <option value="array">Array (Default)</option>
                    <option value="first">First Matched Item</option>
                    <option value="count">Count Summary</option>
                    <option value="wrap_object">Wrapped Object</option>
                  </select>
                </div>

                <div>
                  <label class="mb-1 block text-[10px] text-[#8b8b9e]">
                    Pluck Single Field (optional)
                  </label>
                  <input
                    type="text"
                    list={datalistId()}
                    class="w-full rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                    placeholder="e.g. id"
                    value={props.step.transformPluckField || ""}
                    onInput={(e) =>
                      props.onUpdate("transformPluckField", e.currentTarget.value)
                    }
                  />
                </div>

                <div>
                  <label class="mb-1 block text-[10px] text-[#8b8b9e]">
                    Sort By
                  </label>
                  <div class="flex gap-1">
                    <input
                      type="text"
                      list={datalistId()}
                      class="flex-1 min-w-0 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                      placeholder="field"
                      value={props.step.transformSortBy || ""}
                      onInput={(e) =>
                        props.onUpdate("transformSortBy", e.currentTarget.value)
                      }
                    />
                    <select
                      class="rounded border border-[#2a2a3a] bg-[#0a0a0f] px-1.5 py-1 text-xs text-white focus:border-purple-500 focus:outline-none"
                      value={props.step.transformSortDir || "asc"}
                      onChange={(e) =>
                        props.onUpdate("transformSortDir", e.currentTarget.value)
                      }
                    >
                      <option value="asc">Asc</option>
                      <option value="desc">Desc</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label class="mb-1 block text-[10px] text-[#8b8b9e]">
                    Dedupe By / Limit
                  </label>
                  <div class="flex gap-1">
                    <input
                      type="text"
                      list={datalistId()}
                      class="flex-1 min-w-0 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                      placeholder="dedupe"
                      value={props.step.transformDedupeBy || ""}
                      onInput={(e) =>
                        props.onUpdate("transformDedupeBy", e.currentTarget.value)
                      }
                    />
                    <input
                      type="number"
                      min="1"
                      class="w-16 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                      placeholder="Max"
                      value={props.step.transformLimit ?? ""}
                      onInput={(e) => {
                        const raw = e.currentTarget.value;
                        props.onUpdate(
                          "transformLimit",
                          raw === "" ? undefined : Number(raw)
                        );
                      }}
                    />
                  </div>
                </div>
              </div>

              <Show when={props.step.transformOutputMode === "wrap_object"}>
                <div>
                  <label class="mb-1 block text-[10px] text-[#8b8b9e]">
                    Wrapper Property Name
                  </label>
                  <input
                    type="text"
                    class="w-full sm:w-64 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                    placeholder="items"
                    value={props.step.transformWrapKey || ""}
                    onInput={(e) =>
                      props.onUpdate("transformWrapKey", e.currentTarget.value)
                    }
                  />
                </div>
              </Show>

              {/* Optional Field Mapping */}
              <div class="pt-2 border-t border-[#2a2a3a]/60 space-y-2">
                <div class="flex items-center justify-between">
                  <span class="text-[11px] font-medium text-[#c8c8d8]">
                    Select / Rename Output Fields (optional)
                  </span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    class="h-6 px-2 text-[10px]"
                    onClick={addMapField}
                  >
                    + Add Output Field
                  </Button>
                </div>
                <For each={props.step.transformMapFields || []}>
                  {(m) => (
                    <div class="flex items-center gap-2">
                      <input
                        type="text"
                        class="flex-1 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-white font-mono focus:border-purple-500 focus:outline-none"
                        placeholder="Output key (e.g. workflow_id)"
                        value={m.targetKey}
                        onInput={(e) =>
                          updateMapField(m.id, { targetKey: e.currentTarget.value })
                        }
                      />
                      <span class="text-[#6b6b80] text-xs">←</span>
                      <input
                        type="text"
                        list={datalistId()}
                        class="flex-1 rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2 py-1 text-xs text-purple-200 font-mono focus:border-purple-500 focus:outline-none"
                        placeholder="Source field (e.g. id)"
                        value={m.sourcePath}
                        onInput={(e) =>
                          updateMapField(m.id, { sourcePath: e.currentTarget.value })
                        }
                      />
                      <button
                        type="button"
                        onClick={() => removeMapField(m.id)}
                        class="p-1 text-[#6b6b80] hover:text-rose-400"
                        title="Remove mapping"
                      >
                        <X size={13} class="shrink-0" aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>
        </div>

        {/* 4. Live Preview */}
        <div class="rounded-lg border border-[#2a2a3a]/80 bg-[#090710] p-3 space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="text-[11px] font-bold text-[#c8c8d8] uppercase tracking-wider">
                Live Preview
              </span>
              <Show when={livePreview()}>
                {(res) => (
                  <Badge variant="success" class="text-[10px]">
                    Matched {res().matchedCount} of {res().totalInputItems} items
                  </Badge>
                )}
              </Show>
            </div>
            <button
              type="button"
              onClick={handleConvertToJsonata}
              class="text-[10px] text-purple-300 hover:text-purple-200 underline underline-offset-2"
              title="Convert visual filter/mapping rules into editable JSONata"
            >
              Convert to JSONata
            </button>
          </div>

          <Show
            when={livePreview()}
            fallback={
              <p class="text-[11px] text-[#6b6b80] italic">
                Run the upstream step once (without saving using top-nav Run) to preview matched items live.
              </p>
            }
          >
            <pre class="text-[11px] font-mono text-emerald-300 bg-[#05040a] rounded border border-[#2a2a3a]/50 p-2.5 max-h-44 overflow-auto whitespace-pre-wrap break-all">
              {formattedPreviewText()}
            </pre>
          </Show>
        </div>
      </Show>
    </div>
  );
}
