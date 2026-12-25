import { createMemo, For, Show } from "solid-js";
import { GitMerge, Shield } from "lucide-solid";
import StepTypeIcon from "~/components/workflow/StepTypeIcon";
import { mergeTransformSources, type MergeStrategy } from "~/lib/dataTransformer";
import { analyzeWorkflowGraphTopology, getStepVisualTheme } from "~/lib/workflowGraphVisuals";
import type { WorkflowStep } from "~/lib/stepCategories";

export interface JoinStepEditorProps {
  step: WorkflowStep;
  allSteps: WorkflowStep[];
  runLogs: any[];
  onUpdate: (field: string, value: any) => void;
}

const MERGE_STRATEGY_OPTIONS: Array<{
  value: MergeStrategy;
  label: string;
  hint: string;
}> = [
  {
    value: "keyed",
    label: "Keyed Object ({ branchA: ..., branchB: ... })",
    hint: "Preserves each parallel branch under its step ID or custom alias.",
  },
  {
    value: "merge_object",
    label: "Deep Merge Objects ({ ...branchA, ...branchB })",
    hint: "Combines plain JSON objects from all branches into one object.",
  },
  {
    value: "concat",
    label: "Concatenate Lists ([...branchA, ...branchB])",
    hint: "Appends items from all branch arrays into a single combined list.",
  },
  {
    value: "zip_by_key",
    label: "Join Arrays by Key Field (SQL-like Left / Inner Join)",
    hint: "Matches records across branches sharing a field such as id or email.",
  },
  {
    value: "array",
    label: "Ordered Array ([branchA, branchB])",
    hint: "Keeps each branch output as an ordered array element.",
  },
];

export default function JoinStepEditor(props: JoinStepEditorProps) {
  const topology = createMemo(() => analyzeWorkflowGraphTopology(props.allSteps || []));
  const strategy = createMemo<MergeStrategy>(() => props.step.mergeStrategy || "keyed");

  const connectedBranches = createMemo(() => {
    const srcIds = Array.isArray(props.step.sourceStepIds) ? props.step.sourceStepIds : [];
    const topo = topology();
    return srcIds.map((srcId, idx) => {
      const srcStep = (props.allSteps || []).find((s) => s.id === srcId);
      const theme = getStepVisualTheme(srcStep?.type, srcStep?.category);
      const edgeMeta = topo.edges[`${srcId}->${props.step.id}`];
      return {
        stepId: srcId,
        stepType: srcStep?.type,
        index: idx + 1,
        icon: theme.icon,
        protocol: srcStep?.methodName || theme.shortTag,
        color: edgeMeta?.color || "#86efac",
        branchIndex: edgeMeta?.branchIndex ?? idx + 1,
        skipFailure: Boolean(srcStep?.skipFailure),
      };
    });
  });

  const activeStrategyInfo = createMemo(
    () =>
      MERGE_STRATEGY_OPTIONS.find((opt) => opt.value === strategy()) || MERGE_STRATEGY_OPTIONS[0]
  );

  const livePreview = createMemo(() => {
    const srcIds = Array.isArray(props.step.sourceStepIds) ? props.step.sourceStepIds : [];
    const logs = Array.isArray(props.runLogs) ? props.runLogs : [];
    const entries: Array<{ stepId: string; data: any }> = [];
    for (const srcId of srcIds) {
      const log = logs.find((l: any) => l?.stepId === srcId);
      if (log && log.response !== undefined) {
        entries.push({ stepId: srcId, data: log.response });
      }
    }
    if (entries.length === 0) return null;
    try {
      return mergeTransformSources(entries, strategy(), {
        branchAliases: props.step.joinBranchAliases,
        joinKeyField: props.step.joinKeyField,
        joinMode: props.step.joinMode || "left",
        preserveShapeForSingleSource: true,
      });
    } catch {
      return null;
    }
  });

  const updateBranchAlias = (srcStepId: string, alias: string) => {
    const current = { ...(props.step.joinBranchAliases || {}) };
    if (alias.trim()) {
      current[srcStepId] = alias;
    } else {
      delete current[srcStepId];
    }
    props.onUpdate("joinBranchAliases", current);
  };

  return (
    <div class="space-y-4 rounded-xl border border-emerald-500/30 bg-emerald-950/10 p-4">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/20 pb-2.5">
        <div class="flex items-center gap-2">
          <GitMerge size={16} class="shrink-0 text-emerald-300" aria-hidden="true" />
          <div>
            <div class="text-xs font-bold uppercase tracking-wider text-emerald-300">
              Join / Merge Parallel Branches
            </div>
            <div class="text-[11px] text-[#8b8b9e]">
              Waits for all connected upstream branches to complete, then combines their outputs.
            </div>
          </div>
        </div>
        <span class="rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-bold text-emerald-200">
          {connectedBranches().length}{" "}
          {connectedBranches().length === 1 ? "Branch" : "Branches"} Connected
        </span>
      </div>

      {/* Connected Branches Color-Coded List */}
      <div class="space-y-2">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-[#94a3b8]">
          Incoming Branches (matches Visual Graph line colors)
        </div>
        <Show
          when={connectedBranches().length > 0}
          fallback={
            <div class="rounded-lg border border-dashed border-emerald-500/30 bg-[#0d0d16] p-3 text-xs text-[#8b8b9e]">
              Connect 2 or more upstream steps above (or drag wires into this node in the Visual Graph) to merge parallel branches.
            </div>
          }
        >
          <div class="space-y-1.5">
            <For each={connectedBranches()}>
              {(branch) => (
                <div
                  class="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-[#0d0d16] px-2.5 py-2"
                  style={{ "border-color": `${branch.color}55` }}
                >
                  <div class="flex items-center gap-2 min-w-0">
                    <span
                      class="inline-block h-2.5 w-2.5 rounded-full shrink-0"
                      style={{ background: branch.color, "box-shadow": `0 0 8px ${branch.color}` }}
                    />
                    <span
                      class="text-[10px] font-bold px-1.5 py-0.5 rounded border shrink-0"
                      style={{
                        color: branch.color,
                        "border-color": `${branch.color}55`,
                        background: `${branch.color}18`,
                      }}
                    >
                      Branch {branch.branchIndex}
                    </span>
                    <StepTypeIcon type={branch.stepType} size={12} />
                    <span class="font-mono text-xs text-white truncate">{branch.stepId}</span>
                    <span class="text-[10px] text-[#8b8b9e] truncate">({branch.protocol})</span>
                    <Show when={branch.skipFailure}>
                      <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/35">
                        skip_failure
                      </span>
                    </Show>
                  </div>

                  <Show when={strategy() === "keyed" || strategy() === "merge_object"}>
                    <div class="flex items-center gap-1.5">
                      <label class="text-[10px] text-[#8b8b9e] shrink-0">Key Alias:</label>
                      <input
                        type="text"
                        class="w-32 rounded border border-[#2a2a3a] bg-[#141420] px-2 py-0.5 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-emerald-400 outline-none"
                        placeholder={branch.stepId}
                        value={props.step.joinBranchAliases?.[branch.stepId] || ""}
                        onInput={(e) => updateBranchAlias(branch.stepId, e.currentTarget.value)}
                      />
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>

      {/* Merge Strategy Selector */}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="sm:col-span-2">
          <label class="mb-1 block text-xs font-semibold text-emerald-200">
            Merge Strategy
          </label>
          <select
            class="w-full rounded-lg border border-[#2a2a3a] bg-[#141420] px-3 py-2 text-xs text-white focus:border-emerald-400 outline-none"
            value={strategy()}
            onChange={(e) => props.onUpdate("mergeStrategy", e.currentTarget.value)}
          >
            <For each={MERGE_STRATEGY_OPTIONS}>
              {(opt) => <option value={opt.value}>{opt.label}</option>}
            </For>
          </select>
          <p class="mt-1 text-[11px] text-[#8b8b9e]">{activeStrategyInfo().hint}</p>
        </div>

        {/* Key-Based Join Fields */}
        <Show when={strategy() === "zip_by_key"}>
          <div>
            <label class="mb-1 block text-xs font-semibold text-emerald-200">
              Match Key Field
            </label>
            <input
              type="text"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#141420] px-3 py-1.5 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-emerald-400 outline-none"
              placeholder="e.g. id or user.id"
              value={props.step.joinKeyField || "id"}
              onInput={(e) => props.onUpdate("joinKeyField", e.currentTarget.value)}
            />
          </div>
          <div>
            <label class="mb-1 block text-xs font-semibold text-emerald-200">
              Join Mode
            </label>
            <select
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#141420] px-3 py-1.5 text-xs text-white focus:border-emerald-400 outline-none"
              value={props.step.joinMode || "left"}
              onChange={(e) => props.onUpdate("joinMode", e.currentTarget.value)}
            >
              <option value="left">Left Join (keep all Branch 1 items, enrich matches)</option>
              <option value="inner">Inner Join (keep only items matching all branches)</option>
            </select>
          </div>
        </Show>
      </div>

      {/* Windmill-style Skip Failure on Incoming Parallel Branches */}
      <div class="rounded-lg border border-amber-500/25 bg-amber-950/15 p-3 flex items-start justify-between gap-3">
        <div>
          <div class="text-xs font-semibold text-amber-200 flex items-center gap-1.5">
            <Shield size={13} class="shrink-0" aria-hidden="true" />
            <span>Skip failing branches (Windmill-style)</span>
          </div>
          <p class="text-[11px] text-[#9ca3af] mt-0.5">
            By default, any failing branch aborts the workflow. Enable this to skip failed incoming branches so Join still merges the surviving branches (failed branch errors are logged in metadata).
          </p>
        </div>
        <label class="inline-flex items-center cursor-pointer shrink-0 pt-0.5">
          <input
            type="checkbox"
            checked={Boolean(props.step.joinSkipFailure)}
            onChange={(e) => props.onUpdate("joinSkipFailure", e.currentTarget.checked)}
            class="h-4 w-4 rounded border-[#2a2a3a] bg-[#0a0a0f] text-amber-500 focus:ring-amber-500"
          />
        </label>
      </div>

      {/* Live Preview from Last Run */}
      <Show when={livePreview() !== null}>
        <div class="space-y-1">
          <div class="text-[10px] font-bold uppercase tracking-wider text-emerald-300">
            Live Merged Output Preview (from last run)
          </div>
          <pre class="max-h-44 overflow-auto rounded-lg border border-emerald-500/25 bg-[#0a0a0f] p-2.5 text-[11px] font-mono text-emerald-200 custom-scrollbar">
            {JSON.stringify(livePreview(), null, 2)}
          </pre>
        </div>
      </Show>
    </div>
  );
}
