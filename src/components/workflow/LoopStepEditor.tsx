import { createMemo, createSignal, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { Check, Link2, Repeat } from "lucide-solid";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  collectLoopBodyStepIds,
  detectArrayPaths,
  extractItemFields,
  hasInvalidLoopItemsPath,
  mergeTransformSources,
  resolveInputArray,
} from "~/lib/dataTransformer";
import type { WorkflowStep } from "~/lib/stepCategories";

export interface LoopStepEditorProps {
  step: WorkflowStep;
  allSteps: WorkflowStep[];
  runLogs: any[];
  onUpdate: (field: string, value: any) => void;
}

export default function LoopStepEditor(props: LoopStepEditorProps) {
  const [copiedToken, setCopiedToken] = createSignal<string | null>(null);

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

  const rawUpstreamData = createMemo(() => {
    const entries = upstreamEntries();
    if (entries.length === 0) return undefined;
    if (entries.length === 1) return entries[0].data;
    return mergeTransformSources(entries, "concat");
  });

  const detectedArrays = createMemo(() => {
    const raw = rawUpstreamData();
    if (raw === undefined) return [];
    return detectArrayPaths(raw);
  });

  const previewInput = createMemo(() => {
    const raw = rawUpstreamData();
    if (raw === undefined) return null;
    return resolveInputArray(raw, props.step.loopItemsPath);
  });

  const discoveredFields = createMemo(() => {
    const prev = previewInput();
    if (!prev) return [];
    return extractItemFields(prev.items);
  });

  const bodyStepIds = createMemo(() =>
    collectLoopBodyStepIds(props.step.id, props.allSteps || [])
  );

  const bodySteps = createMemo(() => {
    const ids = bodyStepIds();
    const map = new Map((props.allSteps || []).map((s) => [s.id, s]));
    return ids.map((id) => map.get(id)).filter((s): s is WorkflowStep => Boolean(s));
  });

  const itemVarName = () => (props.step.loopItemVar || "item").trim() || "item";

  const isInvalidItemsPath = createMemo(() =>
    hasInvalidLoopItemsPath(props.step.loopItemsPath, itemVarName())
  );

  const exceedsMaxLimit = createMemo(() => {
    const prev = previewInput();
    if (!prev) return false;
    const maxIter = Number(props.step.loopMaxIterations) || 100;
    return prev.items.length > maxIter && (props.step.loopOnLimit || "error") === "error";
  });

  const copyToken = (token: string) => {
    if (isServer || !navigator?.clipboard?.writeText) return;
    navigator.clipboard.writeText(token).catch(() => {});
    setCopiedToken(token);
    setTimeout(() => {
      setCopiedToken((prev) => (prev === token ? null : prev));
    }, 1500);
  };

  return (
    <div class="rounded-xl border border-amber-500/30 bg-[#16120c] p-4 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <p class="text-[11px] font-bold text-amber-300 uppercase tracking-wider flex items-center gap-1.5">
            <Repeat size={13} class="shrink-0" aria-hidden="true" />
            <span>Loop / For Each Item</span>
          </p>
          <Show
            when={previewInput()}
            fallback={
              <Badge variant="outline" class="text-[10px]">
                Run upstream step to preview count
              </Badge>
            }
          >
            {(prev) => (
              <Badge
                variant={prev().items.length > 0 ? "amber" : "secondary"}
                class="text-[10px]"
              >
                {prev().items.length > 0
                  ? `${prev().items.length} items ready`
                  : "0 items (loop body will skip)"}
              </Badge>
            )}
          </Show>
        </div>
        <span class="text-[10px] font-mono text-amber-300/80">
          On error: {(props.step.loopOnError || "stop") === "stop" ? "Stop on first error" : "Continue all"}
        </span>
      </div>

      {/* Items Path & Settings (Input List Selection) */}
      <div class="space-y-3">
        <div>
          <div class="flex flex-wrap items-center justify-between gap-1 mb-1">
            <label class="text-xs font-semibold text-amber-200">
              1. Input List Path (leave blank for root arrays)
            </label>
            <Show when={!props.step.loopItemsPath && previewInput()}>
              <span class="text-[10px] text-emerald-400 font-mono">
                Auto-detected: {previewInput()?.resolvedPath || "(root array)"}
              </span>
            </Show>
          </div>
          <p class="text-[10px] text-[#8b8b9e] mb-1.5">
            Selects which array from the upstream step to iterate over. Leave blank if upstream (e.g. Data Transformer) already returns a list.
          </p>
          <input
            type="text"
            class={`w-full rounded-lg border bg-[#0a0a0f] px-3 py-1.5 text-xs text-white font-mono focus:outline-none ${
              isInvalidItemsPath()
                ? "border-rose-500 focus:border-rose-400"
                : "border-[#2a2a3a] focus:border-amber-500"
            }`}
            placeholder="Leave blank for root array, or e.g. workflows"
            value={props.step.loopItemsPath || ""}
            onInput={(e) =>
              props.onUpdate("loopItemsPath", e.currentTarget.value)
            }
          />
          <Show when={isInvalidItemsPath()}>
            <div class="mt-2 rounded-lg border border-rose-500/40 bg-rose-950/30 p-2.5 flex flex-wrap items-center justify-between gap-2">
              <p class="text-[11px] text-rose-200">
                <span class="font-bold">Invalid Items Array Path:</span>{" "}
                <span class="font-mono">{props.step.loopItemsPath}</span> is an iteration variable and does not exist before the loop starts. Leave this blank for a list, and place{" "}
                <span class="font-mono text-emerald-300">{`{{ ${itemVarName()}.id }}`}</span> inside the downstream step&apos;s request body instead.
              </p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                class="h-7 px-2.5 text-[11px] border-rose-500/40 text-rose-100 hover:bg-rose-500/20"
                onClick={() => props.onUpdate("loopItemsPath", "")}
              >
                Clear Path (Auto-detect)
              </Button>
            </div>
          </Show>
          <Show when={exceedsMaxLimit()}>
            <div class="mt-2 rounded-lg border border-amber-500/40 bg-amber-950/30 p-2.5 text-[11px] text-amber-200">
              <span class="font-bold">Limit Warning:</span> Upstream produced{" "}
              <span class="font-mono font-bold">{previewInput()?.items.length}</span> items, exceeding{" "}
              <span class="font-mono">Max Iterations ({props.step.loopMaxIterations ?? 100})</span>. Raise Max Iterations below or switch{" "}
              <span class="font-semibold">When Exceeding Max</span> to <span class="font-mono">Truncate</span>.
            </div>
          </Show>
          <Show when={detectedArrays().length > 0}>
            <div class="flex flex-wrap items-center gap-1.5 pt-1.5">
              <span class="text-[10px] text-[#8b8b9e]">Detected lists:</span>
              <For each={detectedArrays()}>
                {(arrInfo) => (
                  <button
                    type="button"
                    onClick={() => props.onUpdate("loopItemsPath", arrInfo.path)}
                    class={`px-2 py-0.5 rounded text-[10px] font-mono border transition-colors ${
                      (props.step.loopItemsPath || "") === arrInfo.path
                        ? "bg-amber-600/30 border-amber-500 text-amber-200"
                        : "bg-[#1a1610] border-[#2a2a3a] text-[#b4b4c8] hover:border-amber-500/40"
                    }`}
                  >
                    {arrInfo.path || "(root array)"} ({arrInfo.count})
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>

        {/* Connected Body Steps */}
        <div class="rounded-lg border border-[#2a2a3a]/80 bg-[#0e0b08] p-3 space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold text-amber-200">
              2. Steps Executed Inside Loop Body ({bodySteps().length})
            </span>
            <span class="text-[10px] text-[#7a7a8e]">
              Connect downstream steps from this Loop step
            </span>
          </div>

          <Show
            when={bodySteps().length > 0}
            fallback={
              <p class="text-[11px] text-amber-300/80 italic">
                No downstream steps connected to this loop yet. On the next step (e.g. gRPC DeleteWorkflow), select{" "}
                <span class="font-mono">{props.step.id}</span> under{" "}
                <span class="font-semibold inline-flex items-center gap-1"><Link2 size={11} class="shrink-0" aria-hidden="true" />Connected Upstream Sources</span>.
              </p>
            }
          >
            <div class="flex flex-wrap gap-1.5">
              <For each={bodySteps()}>
                {(bStep) => (
                  <Badge variant="purple" class="font-mono text-[10px]">
                    {bStep.id} ({bStep.methodName || bStep.type || "grpc"})
                  </Badge>
                )}
              </For>
            </div>
          </Show>
        </div>

        {/* Variable Helper Chips */}
        <div class="rounded-lg border border-[#2a2a3a]/80 bg-[#0e0b08] p-3 space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-[11px] font-semibold text-emerald-300">
              3. Variables for Downstream Steps (paste into gRPC / REST / DB body below)
            </span>
            <span class="text-[10px] text-[#6b6b80]">Click to copy</span>
          </div>

          <div class="flex flex-wrap gap-1.5">
            <For
              each={[
                `{{ ${itemVarName()} }}`,
                `{{ ${itemVarName()}.id }}`,
                "{{ loop.index }}",
                "{{ loop.number }}",
                "{{ loop.count }}",
              ]}
            >
              {(tok) => (
                <button
                  type="button"
                  onClick={() => copyToken(tok)}
                  class="px-2 py-0.5 rounded bg-[#141d19] hover:bg-emerald-500/20 border border-emerald-500/30 text-[10px] font-mono text-emerald-300 transition-colors"
                >
                  {tok}
                  <Show when={copiedToken() === tok}>
                    <Check size={11} class="ml-1 inline shrink-0 text-cyan-300" aria-hidden="true" />
                  </Show>
                </button>
              )}
            </For>
            <For each={discoveredFields().filter((f) => f !== "id")}>
              {(fName) => {
                const token = `{{ ${itemVarName()}.${fName} }}`;
                return (
                  <button
                    type="button"
                    onClick={() => copyToken(token)}
                    class="px-2 py-0.5 rounded bg-[#181622] hover:bg-purple-500/20 border border-purple-500/30 text-[10px] font-mono text-purple-200 transition-colors"
                  >
                    {token}
                    <Show when={copiedToken() === token}>
                      <Check size={11} class="ml-1 inline shrink-0 text-cyan-300" aria-hidden="true" />
                    </Show>
                  </button>
                );
              }}
            </For>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <div>
            <label class="mb-1 block text-[11px] text-[#8b8b9e]">
              Item Variable Name
            </label>
            <input
              type="text"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1.5 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
              placeholder="item"
              value={props.step.loopItemVar ?? "item"}
              onInput={(e) =>
                props.onUpdate("loopItemVar", e.currentTarget.value)
              }
            />
          </div>

          <div>
            <label class="mb-1 block text-[11px] text-[#8b8b9e]">
              On Error
            </label>
            <select
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1.5 text-xs text-white focus:border-amber-500 focus:outline-none"
              value={props.step.loopOnError || "stop"}
              onChange={(e) =>
                props.onUpdate(
                  "loopOnError",
                  e.currentTarget.value as "stop" | "continue"
                )
              }
            >
              <option value="stop">Stop on first error (Default)</option>
              <option value="continue">Continue &amp; collect errors</option>
            </select>
          </div>

          <div>
            <label class="mb-1 block text-[11px] text-[#8b8b9e]">
              Concurrency (1 = sequential)
            </label>
            <input
              type="number"
              min="1"
              max="10"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1.5 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
              value={props.step.loopConcurrency ?? 1}
              onInput={(e) =>
                props.onUpdate(
                  "loopConcurrency",
                  Math.min(10, Math.max(1, Number(e.currentTarget.value) || 1))
                )
              }
            />
          </div>

          <div>
            <label class="mb-1 block text-[11px] text-[#8b8b9e]">
              Max Iterations (1-1000)
            </label>
            <input
              type="number"
              min="1"
              max="1000"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1.5 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
              value={props.step.loopMaxIterations ?? 100}
              onInput={(e) =>
                props.onUpdate(
                  "loopMaxIterations",
                  Math.min(
                    1000,
                    Math.max(1, Number(e.currentTarget.value) || 100)
                  )
                )
              }
            />
          </div>

          <div>
            <label class="mb-1 block text-[11px] text-[#8b8b9e]">
              When Exceeding Max
            </label>
            <select
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1.5 text-xs text-white focus:border-amber-500 focus:outline-none"
              value={props.step.loopOnLimit || "error"}
              onChange={(e) =>
                props.onUpdate(
                  "loopOnLimit",
                  e.currentTarget.value as "error" | "truncate"
                )
              }
            >
              <option value="error">Fail with error</option>
              <option value="truncate">Truncate to max items</option>
            </select>
          </div>

          <div>
            <label class="mb-1 block text-[11px] text-[#8b8b9e]">
              Delay Between Items (ms)
            </label>
            <input
              type="number"
              min="0"
              max="60000"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1.5 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
              value={props.step.loopDelayMs ?? 0}
              onInput={(e) =>
                props.onUpdate(
                  "loopDelayMs",
                  Math.min(60000, Math.max(0, Number(e.currentTarget.value) || 0))
                )
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}
