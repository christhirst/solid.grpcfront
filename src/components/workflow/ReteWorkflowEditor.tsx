import { createSignal, createMemo, onMount, onCleanup, Show, For, createEffect } from "solid-js";
import { isServer } from "solid-js/web";
import { NodeEditor, GetSchemes, ClassicPreset } from "rete";
import { AreaPlugin, AreaExtensions } from "rete-area-plugin";
import { ConnectionPlugin, Presets as ConnectionPresets } from "rete-connection-plugin";
import { SolidPlugin, Presets as SolidPresets, SolidArea2D } from "solid-rete-plugin";
import { WorkflowStep, getStepCategory, isDualRoleStepType, isExternalStepType, StepCategory } from "~/lib/stepCategories";
import { collectLoopBodyStepIds } from "~/lib/dataTransformer";
import {
  analyzeWorkflowGraphTopology,
  describeGraphEdge,
  getStepVisualTheme,
  summarizeStepForNode,
  type StepVisualTheme,
  type WorkflowGraphTopology,
} from "~/lib/workflowGraphVisuals";
import { buildWorkflowGraphSvg, downloadSvgString, type WorkflowSvgConnection, type WorkflowSvgNode } from "~/lib/svgExport";
import {
  computeWorkflowAutoLayout,
  computeWorkflowEdgePath,
  HORIZONTAL_NODE_HEIGHT,
  HORIZONTAL_NODE_WIDTH,
  VERTICAL_NODE_HEIGHT,
  VERTICAL_NODE_WIDTH,
  type GraphOrientation,
} from "~/lib/workflowGraphLayout";
import { Badge } from "~/components/ui/badge";
import { IconButton, Menu, MenuItem, MenuLabel, MenuSeparator, StatusDot } from "~/components/workflow/editorUi";
import StepTypeIcon from "~/components/workflow/StepTypeIcon";
import {
  Check,
  ChevronDown,
  Columns3,
  Download,
  FlaskConical,
  GitFork,
  GitMerge,
  Hourglass,
  Inbox,
  LayoutGrid,
  Maximize2,
  Plus,
  Repeat,
  Rows3,
  Shuffle,
  SkipForward,
  Target,
  Trash2,
  X,
  Zap,
} from "lucide-solid";

const dataSocket = new ClassicPreset.Socket("data");

export interface ConnectedTargetBadge {
  id: string;
  stepType?: string;
  icon: string;
  label: string;
  color: string;
  dryRun?: boolean;
}

function cleanConnId(raw?: string): string {
  return String(raw || "")
    .replace(/^connection:/, "")
    .replace(/[⟨⟩`]/g, "")
    .trim();
}

export class StepNode extends ClassicPreset.Node {
  width = 310;
  height = 230;
  stepId: string;
  stepType: string;
  category: StepCategory;
  step: WorkflowStep;
  inputKeys: string[] = [];
  connectionName?: string;
  insideLoopId?: string;
  runAfterLoopId?: string;
  loopBodyTargets: ConnectedTargetBadge[] = [];
  outgoingTargets: ConnectedTargetBadge[] = [];
  incomingBranches: Array<{ sourceId: string; label: string; color: string }> = [];
  isFork = false;
  isJoin = false;
  forkCount = 0;
  joinCount = 0;
  lastRunStatus?: "success" | "error" | "waiting_approval" | "dry_run";
  lastRunLatencyMs?: number;
  lastRunPayloadCount?: number;

  constructor(step: WorkflowStep) {
    const cat = getStepCategory(step.type, step.category, step.sourceStepIds);
    const typeInfo = getStepDisplayInfo(step.type || "grpc", cat);
    const directionTag = step.direction === "write" ? " [Write]" : step.direction === "read" ? " [Read]" : "";
    const categoryTag = cat === "target" ? " (Target)" : cat === "transform" ? " (Transform)" : " (Source)";
    super(`${step.id || "Step"}${directionTag}${categoryTag}`);
    this.stepId = step.id;
    this.stepType = step.type || "grpc";
    this.category = cat;
    this.step = { ...step, category: this.category };

    this.setupSocketsByCategory();
  }

  refreshVisualMeta(
    allSteps: WorkflowStep[],
    connectionsList?: any[],
    runLogs?: any[],
    topology?: WorkflowGraphTopology
  ) {
    const topo = topology || analyzeWorkflowGraphTopology(allSteps);
    const connLookupId = cleanConnId(this.step.connectionId || this.step.authConnectionId);
    if (connLookupId && Array.isArray(connectionsList)) {
      const matched = connectionsList.find((c: any) => cleanConnId(c?.id) === connLookupId);
      this.connectionName = matched?.name || undefined;
    } else {
      this.connectionName = undefined;
    }

    // Determine Fork (fan-out) and Join (fan-in) status + color-coded incoming branch metadata
    const incomingEdges = topo.incomingByStep[this.stepId] || [];
    const outgoingEdges = topo.outgoingByStep[this.stepId] || [];
    this.forkCount = outgoingEdges.length;
    this.joinCount = incomingEdges.length;
    this.isFork = topo.forkStepIds.has(this.stepId);
    this.isJoin = topo.joinStepIds.has(this.stepId);

    this.incomingBranches = incomingEdges.map((edge, idx) => {
      const srcStep = allSteps.find((s) => s.id === edge.sourceId);
      const srcTheme = getStepVisualTheme(srcStep?.type, srcStep?.category);
      const alias = this.step.joinBranchAliases?.[edge.sourceId]?.trim();
      const shortName = alias || srcStep?.methodName || srcTheme.shortTag;
      return {
        sourceId: edge.sourceId,
        label: `B${edge.branchIndex} · ${shortName}`,
        color: edge.color,
      };
    });

    // Update input socket labels to reflect connected branches & keep an open slot on Join nodes
    this.inputKeys.forEach((key, idx) => {
      const inputObj = this.inputs[key];
      if (!inputObj) return;
      const br = this.incomingBranches[idx];
      if (br) {
        inputObj.label = br.label;
      } else if (this.stepType === "join") {
        inputObj.label = `+ Branch ${idx + 1}`;
      } else if (this.category === "source") {
        inputObj.label = "Input (Optional)";
      } else if (this.category === "target") {
        inputObj.label = this.inputKeys.length > 1 ? `Target Input ${idx + 1}` : "Target Input";
      } else {
        inputObj.label = this.inputKeys.length > 1 ? `Input ${idx + 1}` : "Input";
      }
    });

    // Determine whether this node runs inside or after a parent Loop step
    this.insideLoopId = undefined;
    this.runAfterLoopId = undefined;
    if (this.category !== "target") {
      for (const candidate of allSteps) {
        if (candidate?.type !== "loop" || candidate.id === this.stepId) continue;
        if (collectLoopBodyStepIds(candidate.id, allSteps).includes(this.stepId)) {
          this.insideLoopId = candidate.id;
          break;
        }
        if (this.step.runAfterLoop && (this.step.sourceStepIds || []).includes(candidate.id)) {
          this.runAfterLoopId = candidate.id;
          break;
        }
      }
    }

    // If this node is a Loop, summarize its connected body steps
    this.loopBodyTargets = [];
    if (this.stepType === "loop") {
      const bodyIds = collectLoopBodyStepIds(this.stepId, allSteps);
      for (const bId of bodyIds) {
        const bStep = allSteps.find((s) => s.id === bId);
        if (!bStep) continue;
        const t = getStepVisualTheme(bStep.type, bStep.category);
        const detail = bStep.methodName || (bStep.type === "rest" ? bStep.restMethod || "HTTP" : "") || t.shortTag;
        const edgeColor = topo.edges[`${this.stepId}->${bStep.id}`]?.color || t.accentHex;
        this.loopBodyTargets.push({
          id: bStep.id,
          stepType: bStep.type,
          icon: t.icon,
          label: `${t.shortTag}${detail && detail !== t.shortTag ? ` · ${detail}` : ""}`,
          color: edgeColor,
          dryRun: Boolean(bStep.dryRun && isExternalStepType(bStep.type)),
        });
      }
    }

    // Summarize direct downstream targets connected to this node (colored with each branch's light line color)
    this.outgoingTargets = [];
    for (const candidate of allSteps) {
      if (candidate.id === this.stepId) continue;
      if ((candidate.sourceStepIds || []).includes(this.stepId)) {
        const t = getStepVisualTheme(candidate.type, candidate.category);
        const detail =
          candidate.methodName ||
          (candidate.type === "rest" ? candidate.restMethod || "" : "") ||
          (candidate.type === "s3" ? candidate.s3Bucket || "" : "") ||
          (candidate.type === "timer" ? `${candidate.timerDuration ?? 5}${candidate.timerUnit || "s"}` : "");
        const edgeColor = topo.edges[`${this.stepId}->${candidate.id}`]?.color || t.accentHex;
        this.outgoingTargets.push({
          id: candidate.id,
          stepType: candidate.type,
          icon: t.icon,
          label: detail ? `${t.shortTag} · ${detail}` : t.shortTag,
          color: edgeColor,
          dryRun: Boolean(candidate.dryRun && isExternalStepType(candidate.type)),
        });
      }
    }

    // Refresh output socket label (shows Fork ×N when fanning out)
    if (this.outputs["data"]) {
      this.outputs["data"].label = this.getOutputSocketLabel();
    }

    // Attach latest execution status if available
    this.lastRunStatus = undefined;
    this.lastRunLatencyMs = undefined;
    this.lastRunPayloadCount = undefined;
    if (Array.isArray(runLogs) && runLogs.length > 0) {
      const log = runLogs.find((l: any) => l?.stepId === this.stepId);
      if (log) {
        this.lastRunStatus = log.dryRun || log.meta?.dryRun ? "dry_run" : log.status;
        this.lastRunLatencyMs = typeof log.latencyMs === "number" ? log.latencyMs : undefined;
        if (Array.isArray(log.request?.payloads)) {
          this.lastRunPayloadCount = log.request.payloads.length;
        }
      }
    }
  }

  getOutputSocketLabel(): string {
    if (this.stepType === "loop") return "For Each Item →";
    if (this.stepType === "join") return this.isFork ? `Fork Merged ×${this.forkCount} →` : "Merged Output →";
    if (this.stepType === "timer") return this.isFork ? `Fork After Delay ×${this.forkCount} →` : "After Delay →";
    if (this.isFork) return `Fork ×${this.forkCount} →`;
    if (this.stepType === "transform" || this.stepType === "text_transform") return "Transformed Data →";
    if (isExternalStepType(this.stepType)) return this.category === "source" ? "Data Output →" : "Response →";
    return "Output →";
  }

  setupSocketsByCategory() {
    // 1. SOURCES: Starts the flow. Dual-role service steps (gRPC/REST/DB/S3/AuthZ) also keep an
    // optional Input socket so users can connect an upstream Loop/Transform directly on the canvas.
    if (this.category === "source") {
      if (isDualRoleStepType(this.stepType)) {
        const key = "source_1";
        if (!this.inputs[key]) {
          this.addInput(key, new ClassicPreset.Input(dataSocket, "Input (Optional)", true));
          this.inputKeys.push(key);
        }
      }
      if (!this.outputs["data"]) {
        this.addOutput("data", new ClassicPreset.Output(dataSocket, this.getOutputSocketLabel()));
      } else {
        this.outputs["data"].label = this.getOutputSocketLabel();
      }
      return;
    }

    // 2. TRANSFORMS & SERVICE CALLS (gRPC, HTTP, Database, Loop, Join, Timer, Data Transformer):
    if (this.category === "transform") {
      const sources = this.step.sourceStepIds || [];
      const minSockets = this.stepType === "join" ? Math.max(sources.length + 1, 2) : Math.max(sources.length, 1);
      for (let i = 1; i <= minSockets; i++) {
        const key = `source_${i}`;
        const label =
          this.stepType === "join"
            ? i <= sources.length
              ? `Branch ${i}`
              : `+ Branch ${i}`
            : minSockets > 1
              ? `Input ${i}`
              : "Input";
        if (!this.inputs[key]) {
          this.addInput(key, new ClassicPreset.Input(dataSocket, label, true));
          this.inputKeys.push(key);
        } else {
          this.inputs[key].label = label;
        }
      }

      if (!this.outputs["data"]) {
        this.addOutput("data", new ClassicPreset.Output(dataSocket, this.getOutputSocketLabel()));
      } else {
        this.outputs["data"].label = this.getOutputSocketLabel();
      }
      return;
    }

    // 3. TARGETS: Visual terminal sinks. STRICTLY NO OUTPUT SOCKETS. Cannot start a flow.
    if (this.category === "target") {
      const sources = this.step.sourceStepIds || [];
      const count = Math.max(sources.length, 1);
      for (let i = 1; i <= count; i++) {
        const key = `source_${i}`;
        const label = count > 1 ? `Target Input ${i}` : "Target Input";
        if (!this.inputs[key]) {
          this.addInput(key, new ClassicPreset.Input(dataSocket, label, true));
          this.inputKeys.push(key);
        }
      }
      return;
    }
  }

  addExtraSourceSocket(): string {
    const newIdx = this.inputKeys.filter(k => k.startsWith("source_")).length + 1;
    const newKey = `source_${newIdx}`;
    if (!this.inputs[newKey]) {
      const label = this.category === "target" ? `Target Input ${newIdx}` : `Input ${newIdx}`;
      this.addInput(newKey, new ClassicPreset.Input(dataSocket, label, true));
      this.inputKeys.push(newKey);
    }
    return newKey;
  }
}

function WorkflowSocket() {
  return <div class="wf-graph-socket" title="Drag to connect steps" />;
}

function createWorkflowStepNodeCard(opts: {
  getSelectedStepId: () => string | null;
  getOrientation: () => GraphOrientation;
  getStepIndex: (stepId: string) => number;
}) {
  return function WorkflowStepNodeCard(props: { data: StepNode; emit: any }) {
    const theme = createMemo<StepVisualTheme>(() =>
      getStepVisualTheme(props.data.stepType, props.data.category)
    );
    const summary = createMemo(() =>
      summarizeStepForNode(props.data.step, props.data.connectionName)
    );
    const isDryRun = () => Boolean(props.data.step?.dryRun && isExternalStepType(props.data.stepType));
    const isLoop = () => props.data.stepType === "loop";
    const isJoinStep = () => props.data.stepType === "join";
    const isTimer = () => props.data.stepType === "timer";
    const isTransform = () => props.data.stepType === "transform" || props.data.stepType === "text_transform";
    const isSelected = () => opts.getSelectedStepId() === props.data.stepId || Boolean(props.data.selected);
    const isVertical = () => opts.getOrientation() === "vertical";
    const stepNumber = () => {
      const idx = opts.getStepIndex(props.data.stepId);
      return idx >= 0 ? idx + 1 : 0;
    };
    const cardWidth = () => (isVertical() ? VERTICAL_NODE_WIDTH : HORIZONTAL_NODE_WIDTH);
    const inputEntries = createMemo(() => Object.entries(props.data.inputs || {}).filter(([, v]) => Boolean(v)));
    const outputEntries = createMemo(() => Object.entries(props.data.outputs || {}).filter(([, v]) => Boolean(v)));

    const roleChip = () => {
      if (props.data.category === "target") return "TARGET";
      if (isLoop()) return "ITERATOR";
      if (isJoinStep()) return "JOIN";
      if (isTimer()) return "DELAY";
      if (isTransform()) return "LOGIC";
      return props.data.category === "source" ? "SOURCE" : "STEP";
    };

    return (
      <div
        data-testid="node"
        data-archetype={theme().archetype}
        data-dry-run={isDryRun() ? "true" : "false"}
        data-selected={isSelected() ? "true" : "false"}
        class={`wf-graph-node ${isSelected() ? "selected" : ""} ${isVertical() ? "wf-graph-node--vertical" : ""} ${props.data.lastRunStatus === "error" ? "wf-graph-node--error" : ""} ${isLoop() ? "wf-graph-node--loop" : ""} ${isJoinStep() || props.data.isJoin ? "wf-graph-node--join" : ""} ${isTimer() ? "wf-graph-node--timer" : ""} ${isDryRun() ? "wf-graph-node--dryrun" : ""}`}
        style={{
          width: `${cardWidth()}px`,
          "border-color": isDryRun() ? "#f59e0b" : theme().borderColor,
          "--wf-accent": theme().accentHex,
          "--wf-socket-color": isDryRun() ? "#f59e0b" : theme().socketColor,
        }}
      >
        {/* Vertical Mode: Top Input Sockets */}
        <Show when={isVertical() && inputEntries().length > 0}>
          <div class="wf-graph-ports-top">
            <For each={inputEntries()}>
              {([key, input], idx) => {
                const branchMeta = () => props.data.incomingBranches?.[idx()];
                return (
                  <div
                    class="wf-graph-port wf-graph-port--top"
                    data-testid={`input-${key}`}
                    title={branchMeta() ? `From ${branchMeta()!.sourceId} (${branchMeta()!.label})` : input!.label || "Input"}
                    style={branchMeta() ? { "--wf-port-color": branchMeta()!.color } : undefined}
                  >
                    <SolidPresets.classic.RefSocket
                      name="input-socket"
                      side="input"
                      socketKey={key}
                      nodeId={props.data.id}
                      emit={props.emit}
                      payload={input!.socket}
                    />
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        {/* Top Color Accent Bar */}
        <div
          class="wf-graph-node__bar"
          style={{ background: isDryRun() ? "repeating-linear-gradient(90deg, #f59e0b 0 8px, #06b6d4 8px 16px)" : theme().accentHex }}
        />

        {/* Header Band */}
        <div class="wf-graph-node__header" style={{ background: theme().headerBg }}>
          <div class="flex items-center gap-1.5 min-w-0">
            <Show when={stepNumber() > 0}>
              <span class="px-1.5 py-0.5 rounded bg-black/35 text-[9px] font-mono font-bold text-[#e2e8f0] border border-white/10 shrink-0">
                #{stepNumber()}
              </span>
            </Show>
            <span class="wf-node-icon shrink-0 flex items-center" style={{ color: theme().badgeText }}>
              <StepTypeIcon type={props.data.stepType} size={14} />
            </span>
            <span
              class="wf-node-protocol px-1.5 py-0.5 rounded text-[9px] font-extrabold tracking-wider uppercase shrink-0"
              style={{ background: theme().badgeBg, color: theme().badgeText }}
            >
              {theme().protocolLabel}
            </span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <Show when={props.data.isFork}>
              <span
                class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-extrabold uppercase tracking-wider bg-emerald-500/20 text-emerald-200 border border-emerald-400/45"
                title={`Splits into ${props.data.forkCount} parallel branches`}
              >
                <GitFork size={9} class="shrink-0" aria-hidden="true" />
                <span>×{props.data.forkCount}</span>
              </span>
            </Show>
            <Show when={props.data.isJoin && props.data.joinCount >= 2}>
              <span
                class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-extrabold uppercase tracking-wider bg-teal-500/20 text-teal-200 border border-teal-400/45"
                title={`Joins ${props.data.joinCount} incoming branches`}
              >
                <GitMerge size={9} class="shrink-0" aria-hidden="true" />
                <span>×{props.data.joinCount}</span>
              </span>
            </Show>
            <Show when={props.data.step?.skipFailure || props.data.step?.joinSkipFailure}>
              <span
                class="px-1.5 py-0.5 rounded text-[8.5px] font-bold uppercase bg-amber-500/15 text-amber-200 border border-amber-400/35"
                title="Skip failure enabled (Windmill-style): errors are skipped without failing sibling branches"
              >
                skip err
              </span>
            </Show>
            <Show when={isDryRun()}>
              <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-extrabold uppercase tracking-wider bg-amber-500/25 text-amber-200 border border-amber-400/50">
                <FlaskConical size={9} class="shrink-0" aria-hidden="true" />
                <span>DRY</span>
              </span>
            </Show>
            <Show when={!isDryRun() && props.data.lastRunStatus}>
              <span
                class={`inline-flex items-center justify-center px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                  props.data.lastRunStatus === "dry_run"
                    ? "bg-amber-500/20 text-amber-200"
                    : props.data.lastRunStatus === "success"
                      ? "bg-emerald-500/20 text-emerald-300"
                      : props.data.lastRunStatus === "waiting_approval"
                        ? "bg-amber-500/20 text-amber-300"
                        : "bg-rose-500/20 text-rose-300"
                }`}
                title={
                  props.data.lastRunPayloadCount !== undefined
                    ? `${props.data.lastRunPayloadCount} payload(s)`
                    : props.data.lastRunLatencyMs !== undefined
                      ? `${props.data.lastRunLatencyMs}ms`
                      : props.data.lastRunStatus
                }
              >
                <Show
                  when={props.data.lastRunStatus === "dry_run"}
                  fallback={
                    <Show
                      when={props.data.lastRunStatus === "success"}
                      fallback={
                        <Show
                          when={props.data.lastRunStatus === "waiting_approval"}
                          fallback={<X size={10} class="shrink-0" aria-hidden="true" />}
                        >
                          <Hourglass size={10} class="shrink-0" aria-hidden="true" />
                        </Show>
                      }
                    >
                      <Check size={10} class="shrink-0" aria-hidden="true" />
                    </Show>
                  }
                >
                  <FlaskConical size={10} class="shrink-0" aria-hidden="true" />
                </Show>
              </span>
            </Show>
            <Show
              when={isSelected()}
              fallback={
                <span class="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-white/5 text-[#9ca3af] border border-white/10">
                  {roleChip()}
                </span>
              }
            >
              <span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-purple-500/30 text-purple-100 border border-purple-400/60">
                Editing →
              </span>
            </Show>
          </div>
        </div>

        {/* Inside-Loop Ribbon */}
        <Show when={props.data.insideLoopId}>
          <div class="px-3 py-1 bg-amber-500/15 border-b border-amber-500/30 flex items-center gap-1.5 text-[10px] font-semibold text-amber-200">
            <Repeat size={11} class="shrink-0" aria-hidden="true" />
            <span class="truncate">Runs inside Loop ({props.data.insideLoopId})</span>
          </div>
        </Show>
        <Show when={!props.data.insideLoopId && props.data.runAfterLoopId}>
          <div class="px-3 py-1 bg-emerald-500/12 border-b border-emerald-500/25 flex items-center gap-1.5 text-[10px] font-semibold text-emerald-200">
            <SkipForward size={11} class="shrink-0" aria-hidden="true" />
            <span class="truncate">Runs once after Loop ({props.data.runAfterLoopId})</span>
          </div>
        </Show>

        {/* Main Content */}
        <div class={`px-3 ${isVertical() ? "py-2.5" : "py-2.5"} space-y-1.5`}>
          <div class="min-w-0">
            <div class="text-[10px] font-mono text-[#8b8b9e] truncate">{props.data.stepId}</div>
            <div class="text-xs font-bold text-white truncate mt-0.5" title={summary().headline}>
              {summary().headline}
            </div>
            <Show when={summary().subtitle}>
              <div class="text-[10px] text-[#9ca3af] truncate mt-0.5">{summary().subtitle}</div>
            </Show>
          </div>

          <Show when={summary().pills.length > 0}>
            <div class="flex flex-wrap gap-1">
              <For each={summary().pills}>
                {(pill) => (
                  <span class="px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-[9.5px] font-mono text-[#cbd5e1]">
                    {pill}
                  </span>
                )}
              </For>
            </div>
          </Show>

          {/* Loop Body Preview Box */}
          <Show when={isLoop()}>
            <div class="rounded-lg border border-dashed border-amber-500/45 bg-amber-950/25 px-2 py-1.5 space-y-1">
              <div class="text-[9px] font-bold uppercase tracking-wider text-amber-300 flex items-center justify-between">
                <span class="inline-flex items-center gap-1">
                  <Repeat size={10} class="shrink-0" aria-hidden="true" />
                  <span>Loop Body Steps</span>
                </span>
                <span>{props.data.loopBodyTargets.length}</span>
              </div>
              <Show
                when={props.data.loopBodyTargets.length > 0}
                fallback={
                  <div class="text-[9.5px] italic text-amber-200/70">
                    Connect output to a gRPC / HTTP / DB step
                  </div>
                }
              >
                <div class="flex flex-wrap gap-1">
                  <For each={props.data.loopBodyTargets}>
                    {(bt) => (
                      <span
                        class="wf-node-target-chip inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9.5px] font-semibold border"
                        style={{
                          "border-color": `${bt.color}66`,
                          background: `${bt.color}1f`,
                          color: "#f8fafc",
                        }}
                      >
                        <StepTypeIcon type={bt.stepType} size={10} />
                        <span class="truncate max-w-[140px]">{bt.label}</span>
                        <Show when={bt.dryRun}>
                          <FlaskConical size={10} class="shrink-0 text-amber-300" aria-hidden="true" />
                        </Show>
                      </span>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>

        {/* Horizontal Mode: Left/Right Sockets Area */}
        <Show when={!isVertical()}>
          <div class="wf-graph-node__sockets px-3 py-2 border-t border-white/10 flex items-center justify-between gap-2">
            <div class="flex flex-col gap-1.5 min-w-0">
              <For each={inputEntries()}>
                {([key, input], idx) => {
                  const branchMeta = () => props.data.incomingBranches?.[idx()];
                  return (
                    <div
                      class="wf-graph-port wf-graph-port--in"
                      data-testid={`input-${key}`}
                      style={branchMeta() ? { "--wf-port-color": branchMeta()!.color } : undefined}
                    >
                      <SolidPresets.classic.RefSocket
                        name="input-socket"
                        side="input"
                        socketKey={key}
                        nodeId={props.data.id}
                        emit={props.emit}
                        payload={input!.socket}
                      />
                      <span
                        class="wf-node-port-label text-[10px] font-semibold truncate"
                        style={{ color: branchMeta() ? branchMeta()!.color : "#9ca3af" }}
                        title={branchMeta() ? `Connected from ${branchMeta()!.sourceId}` : input!.label || "Input"}
                      >
                        {input!.label || "Input"}
                      </span>
                    </div>
                  );
                }}
              </For>
            </div>
            <div class="flex flex-col items-end gap-1.5 min-w-0">
              <For each={outputEntries()}>
                {([key, output]) => (
                  <div class="wf-graph-port wf-graph-port--out" data-testid={`output-${key}`}>
                    <span class="text-[10px] font-semibold text-[#cbd5e1] truncate">{output!.label || "Output"}</span>
                    <SolidPresets.classic.RefSocket
                      name="output-socket"
                      side="output"
                      socketKey={key}
                      nodeId={props.data.id}
                      emit={props.emit}
                      payload={output!.socket}
                    />
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>

        {/* Connected-To / Fork-Branches Protocol Footer */}
        <Show when={props.data.outgoingTargets.length > 0 && !isLoop()}>
          <div class={`px-3 py-1.5 border-t border-white/10 bg-black/25 flex flex-wrap items-center gap-1 rounded-b-[14px] ${isVertical() ? "pb-2.5" : ""}`}>
            <span class="text-[9px] uppercase tracking-wider text-[#94a3b8] font-semibold mr-0.5">
              {props.data.isFork ? "⑂ Forks:" : "To:"}
            </span>
            <For each={props.data.outgoingTargets}>
              {(tgt) => (
                <span
                  class="wf-node-target-chip inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-semibold border"
                  style={{
                    "border-color": `${tgt.color}88`,
                    background: `${tgt.color}22`,
                    color: "#f8fafc",
                  }}
                  title={`Connected to ${tgt.id}`}
                >
                  <span class="inline-block w-1.5 h-1.5 rounded-full shrink-0" style={{ background: tgt.color }} />
                  <StepTypeIcon type={tgt.stepType} size={10} />
                  <span class="truncate max-w-[120px]">{tgt.label}</span>
                  <Show when={tgt.dryRun}>
                    <FlaskConical size={10} class="shrink-0 text-amber-300" aria-hidden="true" />
                  </Show>
                </span>
              )}
            </For>
          </div>
        </Show>

        {/* Vertical Mode: Bottom Output Socket */}
        <Show when={isVertical() && outputEntries().length > 0}>
          <div class="wf-graph-ports-bottom">
            <For each={outputEntries()}>
              {([key, output]) => (
                <div
                  class="wf-graph-port wf-graph-port--bottom"
                  data-testid={`output-${key}`}
                  title={output!.label || "Output"}
                >
                  <SolidPresets.classic.RefSocket
                    name="output-socket"
                    side="output"
                    socketKey={key}
                    nodeId={props.data.id}
                    emit={props.emit}
                    payload={output!.socket}
                  />
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    );
  };
}

function createWorkflowConnectionEdge(
  getNodeById: (id: string) => StepNode | undefined,
  getTopology: () => WorkflowGraphTopology,
  getOrientation: () => GraphOrientation
) {
  return function WorkflowConnectionEdge(props: { data: ClassicPreset.Connection<StepNode, StepNode> }) {
    const connCtx = SolidPresets.classic.useConnection();
    const edgeDesc = createMemo(() => {
      const srcNode = getNodeById(props.data.source);
      const tgtNode = getNodeById(props.data.target);
      const topo = getTopology();
      const edgeMeta =
        srcNode && tgtNode ? topo.edges[`${srcNode.stepId}->${tgtNode.stepId}`] : undefined;
      return describeGraphEdge(srcNode?.step, tgtNode?.step, edgeMeta);
    });
    const edgePath = createMemo(() => {
      const s = connCtx.start?.();
      const e = connCtx.end?.();
      if (s && e) {
        return computeWorkflowEdgePath(s, e, getOrientation());
      }
      return connCtx.path?.() || "";
    });
    const midpoint = createMemo(() => {
      const s = connCtx.start?.();
      const e = connCtx.end?.();
      if (!s || !e) return null;
      return { x: (s.x + e.x) / 2, y: (s.y + e.y) / 2 };
    });
    const markerId = () => `wf-arrow-${String(props.data.id || "c").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const pillWidth = createMemo(() => {
      const len = edgeDesc().label.length;
      return Math.max(74, Math.min(200, len * 6.6 + 20));
    });

    return (
      <Show when={edgePath()}>
        <svg
          class={`wf-graph-connection ${edgeDesc().isLoopEdge ? "wf-graph-connection--loop" : ""} ${edgeDesc().isDryRunTarget ? "wf-graph-connection--dryrun" : ""}`}
          data-testid="connection"
          style={{
            overflow: "visible",
            position: "absolute",
            "pointer-events": "none",
            width: "9999px",
            height: "9999px",
          }}
        >
          <defs>
            <marker
              id={markerId()}
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill={edgeDesc().color} />
            </marker>
          </defs>
          {/* Wide invisible hover target */}
          <path
            d={edgePath()}
            fill="none"
            stroke="transparent"
            stroke-width="14"
            style={{ "pointer-events": "stroke" }}
          />
          {/* Visible styled edge */}
          <path
            class="wf-edge-path"
            d={edgePath()}
            fill="none"
            stroke={edgeDesc().color}
            stroke-width={edgeDesc().isLoopEdge ? "3.5" : "3"}
            stroke-linecap="round"
            stroke-dasharray={edgeDesc().dashed ? "9 5" : undefined}
            marker-end={`url(#${markerId()})`}
            style={{ "pointer-events": "stroke" }}
          />
          {/* Midpoint protocol / loop label pill */}
          <Show when={edgeDesc().label ? midpoint() : null}>
            {(mid) => (
              <g
                class="wf-edge-pill"
                transform={`translate(${mid().x}, ${mid().y})`}
                style={{ "pointer-events": "none" }}
              >
                <rect
                  x={-pillWidth() / 2}
                  y={-11}
                  width={pillWidth()}
                  height={22}
                  rx={11}
                  fill="#0e0e18"
                  fill-opacity="0.94"
                  stroke={edgeDesc().color}
                  stroke-width="1.25"
                />
                <text
                  x="0"
                  y="3.5"
                  text-anchor="middle"
                  fill="#f8fafc"
                  font-size="10"
                  font-weight="700"
                  font-family="Inter, system-ui, sans-serif"
                >
                  {edgeDesc().label}
                </text>
              </g>
            )}
          </Show>
        </svg>
      </Show>
    );
  };
}

type Schemes = GetSchemes<
  StepNode,
  ClassicPreset.Connection<StepNode, StepNode>
>;
type AreaExtra = SolidArea2D<Schemes>;

export interface ReteWorkflowEditorProps {
  steps: WorkflowStep[];
  graph?: { nodes?: any[]; connections?: any[]; position?: [number, number]; zoom?: number; orientation?: GraphOrientation };
  connections?: any[];
  runLogs?: any[];
  orientation?: GraphOrientation;
  onOrientationChange?: (orientation: GraphOrientation) => void;
  onStepsChange: (steps: WorkflowStep[]) => void;
  onGraphChange?: (graph: any) => void;
  onSelectStep?: (stepId: string) => void;
  onAddStep?: (type: string, explicitCategory?: StepCategory, connectFromStepId?: string) => string | void;
  selectedStepId?: string;
  isExecuting?: boolean;
  fillHeight?: boolean;
  flowInputsCount?: number;
  linkedDashboardsCount?: number;
  webhookEnabled?: boolean;
  isFlowInputsSelected?: boolean;
  onSelectFlowInputs?: () => void;
}

export function getStepDisplayInfo(type: string, category?: StepCategory) {
  const cat = category || getStepCategory(type);
  switch (type) {
    case "table":
      return { category: "target" as StepCategory, label: "Table Target", icon: "table", color: "emerald", border: "border-emerald-500", text: "text-emerald-400", bg: "bg-emerald-500/10" };
    case "chart":
      return { category: "target" as StepCategory, label: "Chart Target", icon: "chart", color: "pink", border: "border-pink-500", text: "text-pink-400", bg: "bg-pink-500/10" };
    case "infographic":
      return { category: "target" as StepCategory, label: "Infographic Target", icon: "infographic", color: "rose", border: "border-rose-500", text: "text-rose-400", bg: "bg-rose-500/10" };
    case "transform":
      return { category: "transform" as StepCategory, label: "Data Transformer", icon: "transform", color: "purple", border: "border-purple-500", text: "text-purple-400", bg: "bg-purple-500/10" };
    case "loop":
      return { category: "transform" as StepCategory, label: "Loop (For Each)", icon: "loop", color: "amber", border: "border-amber-500", text: "text-amber-400", bg: "bg-amber-500/10" };
    case "join":
      return { category: "transform" as StepCategory, label: "Join / Merge", icon: "join", color: "emerald", border: "border-emerald-500", text: "text-emerald-400", bg: "bg-emerald-500/10" };
    case "timer":
      return { category: "transform" as StepCategory, label: "Timer / Delay", icon: "timer", color: "sky", border: "border-sky-500", text: "text-sky-400", bg: "bg-sky-500/10" };
    case "text_transform":
      return { category: "transform" as StepCategory, label: "Text / Regex Pipeline", icon: "text_transform", color: "purple", border: "border-purple-500", text: "text-purple-400", bg: "bg-purple-500/10" };
    case "rest":
      return {
        category: cat,
        label: cat === "transform" ? "REST Call (Transform)" : "HTTP / REST Source",
        icon: "rest",
        color: cat === "transform" ? "purple" : "cyan",
        border: cat === "transform" ? "border-purple-500" : "border-cyan-500",
        text: cat === "transform" ? "text-purple-400" : "text-cyan-400",
        bg: cat === "transform" ? "bg-purple-500/10" : "bg-cyan-500/10"
      };
    case "database":
      return {
        category: cat,
        label: cat === "transform" ? "DB Mutation / Query (Transform)" : "Database Source",
        icon: "database",
        color: cat === "transform" ? "purple" : "amber",
        border: cat === "transform" ? "border-purple-500" : "border-amber-500",
        text: cat === "transform" ? "text-purple-400" : "text-amber-400",
        bg: cat === "transform" ? "bg-purple-500/10" : "bg-amber-500/10"
      };
    case "s3":
      return {
        category: cat,
        label: cat === "transform" ? "S3 File Selector (Transform)" : "S3 Storage Files",
        icon: "s3",
        color: cat === "transform" ? "purple" : "amber",
        border: cat === "transform" ? "border-purple-500" : "border-amber-500",
        text: cat === "transform" ? "text-purple-400" : "text-amber-400",
        bg: cat === "transform" ? "bg-purple-500/10" : "bg-amber-500/10"
      };
    case "authz":
      return {
        category: cat,
        label: cat === "transform" ? "Authorization Gate (PDP)" : "Authorization Check (PDP)",
        icon: "authz",
        color: cat === "transform" ? "purple" : "emerald",
        border: cat === "transform" ? "border-purple-500" : "border-emerald-500",
        text: cat === "transform" ? "text-purple-400" : "text-emerald-400",
        bg: cat === "transform" ? "bg-purple-500/10" : "bg-emerald-500/10"
      };
    case "approval":
      return {
        category: "transform" as StepCategory,
        label: "Approval Gate",
        icon: "approval",
        color: "amber",
        border: "border-amber-500",
        text: "text-amber-400",
        bg: "bg-amber-500/10"
      };
    case "grpc_stream":
    case "rest_stream":
    case "surreal_live":
      return {
        category: cat,
        label: cat === "transform" ? "Stream Processor (Transform)" : "Realtime Stream Source",
        icon: "stream",
        color: "violet",
        border: "border-violet-500",
        text: "text-violet-400",
        bg: "bg-violet-500/10"
      };
    default:
      return {
        category: cat,
        label: cat === "transform" ? "gRPC Service Call (Transform)" : "gRPC Source",
        icon: "grpc",
        color: cat === "transform" ? "purple" : "blue",
        border: cat === "transform" ? "border-purple-500" : "border-blue-500",
        text: cat === "transform" ? "text-purple-400" : "text-blue-400",
        bg: cat === "transform" ? "bg-purple-500/10" : "bg-blue-500/10"
      };
  }
}

export default function ReteWorkflowEditor(props: ReteWorkflowEditorProps) {
  let containerRef!: HTMLDivElement;
  let editorRootRef!: HTMLDivElement;
  let addMenuRef: HTMLDivElement | undefined;
  let forkMenuRef: HTMLDivElement | undefined;
  let editor: NodeEditor<Schemes> | null = null;
  let area: AreaPlugin<Schemes, AreaExtra> | null = null;
  let isInternalSync = false;
  let hasDoneInitialLayout = false;
  let canvasHasFocus = false;
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let layoutTimer: ReturnType<typeof setTimeout> | undefined;

  const [nodeCount, setNodeCount] = createSignal(0);
  const [connectionCount, setConnectionCount] = createSignal(0);
  const [showAddMenu, setShowAddMenu] = createSignal(false);
  const [showForkMenu, setShowForkMenu] = createSignal(false);
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(
    props.isFlowInputsSelected ? null : props.selectedStepId || null
  );
  const [localOrientation, setLocalOrientation] = createSignal<GraphOrientation>(
    props.orientation || "vertical"
  );
  const [topologyState, setTopologyState] = createSignal<WorkflowGraphTopology>(
    analyzeWorkflowGraphTopology(props.steps || [])
  );

  const currentOrientation = (): GraphOrientation => props.orientation || localOrientation();

  // Keep local selected node highlight synchronized with parent props
  createEffect(() => {
    if (props.isFlowInputsSelected) {
      setSelectedNodeId(null);
      return;
    }
    const incoming = props.selectedStepId || null;
    if (incoming !== selectedNodeId()) {
      setSelectedNodeId(incoming);
    }
  });

  // Keep local orientation synced with controlled prop
  createEffect(() => {
    const incoming = props.orientation;
    if (incoming && incoming !== localOrientation()) {
      setLocalOrientation(incoming);
    }
  });

  // Refresh Rete node/connection geometry when orientation toggles
  let prevOrientation: GraphOrientation | null = null;
  createEffect(() => {
    const next = currentOrientation();
    if (prevOrientation === null) {
      prevOrientation = next;
      return;
    }
    if (next === prevOrientation) return;
    prevOrientation = next;
    if (!editor || !area) return;
    const isVert = next === "vertical";
    for (const node of editor.getNodes()) {
      node.width = isVert ? VERTICAL_NODE_WIDTH : HORIZONTAL_NODE_WIDTH;
      node.height = isVert ? VERTICAL_NODE_HEIGHT : HORIZONTAL_NODE_HEIGHT;
      area.update("node", node.id);
    }
    setTimeout(() => {
      handleAutoArrange(next);
    }, 50);
  });

  const handleSetOrientation = (next: GraphOrientation) => {
    if (next === currentOrientation()) return;
    setLocalOrientation(next);
    props.onOrientationChange?.(next);
  };

  const selectedNodeCategory = createMemo(() => {
    const sel = selectedNodeId();
    if (!sel) return null;
    const st = (props.steps || []).find((s) => s.id === sel);
    if (!st) return null;
    return getStepCategory(st.type, st.category, st.sourceStepIds);
  });

  const getCategoryCounts = () => {
    let sources = 0;
    let transforms = 0;
    let targets = 0;
    (props.steps || []).forEach(s => {
      const c = getStepCategory(s.type, s.category, s.sourceStepIds);
      if (c === "source") sources++;
      else if (c === "transform") transforms++;
      else if (c === "target") targets++;
    });
    return { sources, transforms, targets };
  };

  const saveGraphLayoutOnly = () => {
    if (!editor || !area || !props.onGraphChange) return;
    const nodes = editor.getNodes();
    const connections = editor.getConnections();
    const nodePositions = nodes.map(node => {
      const view = area?.nodeViews.get(node.id);
      return {
        id: node.id,
        stepId: node.stepId,
        position: view?.position || { x: 0, y: 0 },
      };
    });

    const serializedConnections = connections.map(c => ({
      id: c.id,
      source: c.source,
      sourceOutput: c.sourceOutput,
      target: c.target,
      targetInput: c.targetInput,
    }));

    props.onGraphChange({
      nodes: nodePositions,
      connections: serializedConnections,
      zoom: area.area.transform.k,
      position: [area.area.transform.x, area.area.transform.y],
      orientation: currentOrientation(),
    });
  };

  const scheduleSyncConnectionsToSteps = (delayMs = 40) => {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncConnectionsToSteps, delayMs);
  };

  const syncConnectionsToSteps = () => {
    clearTimeout(syncTimer);
    if (!editor || isInternalSync) return;
    isInternalSync = true;

    try {
      const connections = editor.getConnections();
      setConnectionCount(connections.length);

      const nodes = editor.getNodes();
      setNodeCount(nodes.length);

      // Map upstream source steps to target/transform steps
      const stepSourceMap: Record<string, string[]> = {};
      for (const conn of connections) {
        const sourceNode = editor.getNode(conn.source);
        const targetNode = editor.getNode(conn.target);
        if (sourceNode && targetNode) {
          if (!stepSourceMap[targetNode.stepId]) {
            stepSourceMap[targetNode.stepId] = [];
          }
          if (!stepSourceMap[targetNode.stepId].includes(sourceNode.stepId)) {
            stepSourceMap[targetNode.stepId].push(sourceNode.stepId);
          }
        }
      }

      // Update steps list (auto-promoting/demoting dual-role service steps based on incoming wires)
      const updatedSteps = nodes.map(node => {
        const sources = stepSourceMap[node.stepId] || [];
        const cat = isDualRoleStepType(node.stepType)
          ? (sources.length > 0 ? "transform" : "source")
          : getStepCategory(node.stepType, node.category, sources);
        node.category = cat;
        return {
          ...node.step,
          id: node.stepId,
          type: node.stepType as any,
          category: cat,
          sourceStepIds: sources,
        };
      });

      const nextTopo = analyzeWorkflowGraphTopology(updatedSteps);
      setTopologyState(nextTopo);
      for (const node of nodes) {
        node.step = updatedSteps.find((s) => s.id === node.stepId) || node.step;
        node.setupSocketsByCategory();
        node.refreshVisualMeta(updatedSteps, props.connections, props.runLogs, nextTopo);
        area?.update("node", node.id);
      }
      for (const c of connections) {
        area?.update("connection", c.id);
      }

      props.onStepsChange(updatedSteps);

      // Save graph layout
      if (props.onGraphChange && area) {
        const nodePositions = nodes.map(node => {
          const view = area?.nodeViews.get(node.id);
          return {
            id: node.id,
            stepId: node.stepId,
            position: view?.position || { x: 0, y: 0 },
          };
        });

        const serializedConnections = connections.map(c => ({
          id: c.id,
          source: c.source,
          sourceOutput: c.sourceOutput,
          target: c.target,
          targetInput: c.targetInput,
        }));

        props.onGraphChange({
          nodes: nodePositions,
          connections: serializedConnections,
          zoom: area.area.transform.k,
          position: [area.area.transform.x, area.area.transform.y],
          orientation: currentOrientation(),
        });
      }
    } finally {
      isInternalSync = false;
    }
  };

  // Synchronize Rete graph whenever external props.steps changes
  const syncFromExternalSteps = async (stepsList: WorkflowStep[]) => {
    if (!editor || !area || isInternalSync) return;
    isInternalSync = true;
    let shouldAutoArrange = false;

    try {
      const orient = currentOrientation();
      const isVert = orient === "vertical";
      const currentNodes = editor.getNodes();
      const nodeByStepId = new Map<string, StepNode>();
      for (const node of currentNodes) {
        nodeByStepId.set(node.stepId, node);
      }

      // Track removed node positions so a 1-to-1 Step ID rename keeps the exact canvas position
      const validStepIds = new Set(stepsList.map(s => s.id));
      const removedPositions: Array<{ stepId: string; pos: { x: number; y: number } }> = [];
      for (const node of currentNodes) {
        if (!validStepIds.has(node.stepId)) {
          const view = area.nodeViews.get(node.id);
          if (view?.position) {
            removedPositions.push({ stepId: node.stepId, pos: { ...view.position } });
          }
        }
      }

      const missingSteps = stepsList.filter((s) => !nodeByStepId.has(s.id));
      const isSingleRename = removedPositions.length === 1 && missingSteps.length === 1;

      // Saved coordinates map (only honored if orientation matches)
      const savedGraph = props.graph;
      const savedMatchesOrientation =
        Boolean(savedGraph?.nodes && savedGraph.nodes.length > 0) &&
        (savedGraph?.orientation === orient || (!savedGraph?.orientation && orient === "horizontal"));
      const savedPosByStepId = new Map<string, { x: number; y: number }>();
      if (savedMatchesOrientation && Array.isArray(savedGraph?.nodes)) {
        for (const gn of savedGraph!.nodes!) {
          if (gn?.stepId && gn?.position && Number.isFinite(gn.position.x) && Number.isFinite(gn.position.y)) {
            savedPosByStepId.set(gn.stepId, { x: gn.position.x, y: gn.position.y });
          }
        }
      }

      const nextTopo = analyzeWorkflowGraphTopology(stepsList);
      setTopologyState(nextTopo);

      // 1. Add missing nodes or update existing nodes
      let usedSavedCoords = false;
      for (let i = 0; i < stepsList.length; i++) {
        const step = stepsList[i];
        let node = nodeByStepId.get(step.id);
        if (!node) {
          node = new StepNode(step);
          node.width = isVert ? VERTICAL_NODE_WIDTH : HORIZONTAL_NODE_WIDTH;
          node.height = isVert ? VERTICAL_NODE_HEIGHT : HORIZONTAL_NODE_HEIGHT;
          node.refreshVisualMeta(stepsList, props.connections, props.runLogs, nextTopo);
          await editor.addNode(node);
          nodeByStepId.set(step.id, node);

          if (isSingleRename) {
            await area.translate(node.id, removedPositions[0].pos);
          } else if (!hasDoneInitialLayout && savedPosByStepId.has(step.id)) {
            usedSavedCoords = true;
            await area.translate(node.id, savedPosByStepId.get(step.id)!);
          } else {
            // Place newly added nodes cleanly relative to their first upstream parent
            const firstSrcId = (step.sourceStepIds || [])[0];
            const parentNode = firstSrcId ? nodeByStepId.get(firstSrcId) : undefined;
            const parentPos = parentNode ? area.nodeViews.get(parentNode.id)?.position : undefined;
            if (parentNode && parentPos) {
              const siblingCount = editor
                .getConnections()
                .filter((c) => c.source === parentNode.id).length;
              const pos = isVert
                ? { x: parentPos.x + siblingCount * 340, y: parentPos.y + 280 }
                : { x: parentPos.x + 500, y: parentPos.y + siblingCount * 305 };
              await area.translate(node.id, pos);
            } else {
              const pos = isVert
                ? { x: 80 + (i % 2) * 340, y: 72 + Math.floor(i / 2) * 280 }
                : { x: node.category === "source" ? 80 : node.category === "transform" ? 580 : 1080, y: 80 + i * 305 };
              await area.translate(node.id, pos);
            }
          }
        } else {
          node.step = { ...step };
          node.stepType = step.type || "grpc";
          node.category = getStepCategory(step.type, step.category, step.sourceStepIds);
          node.width = isVert ? VERTICAL_NODE_WIDTH : HORIZONTAL_NODE_WIDTH;
          node.height = isVert ? VERTICAL_NODE_HEIGHT : HORIZONTAL_NODE_HEIGHT;
          node.setupSocketsByCategory();
          node.refreshVisualMeta(stepsList, props.connections, props.runLogs, nextTopo);
          await area.update("node", node.id);
        }
      }

      // 2. Remove nodes that are no longer in stepsList
      for (const node of currentNodes) {
        if (!validStepIds.has(node.stepId)) {
          const conns = editor.getConnections().filter(c => c.source === node.id || c.target === node.id);
          for (const c of conns) {
            await editor.removeConnection(c.id);
          }
          await editor.removeNode(node.id);
          nodeByStepId.delete(node.stepId);
        }
      }

      // 3. Sync connections according to step.sourceStepIds
      const currentConns = editor.getConnections();
      const desiredConnKeys = new Set<string>();

      for (const step of stepsList) {
        const targetNode = nodeByStepId.get(step.id);
        if (!targetNode) continue;
        const sources = step.sourceStepIds || [];

        for (let idx = 0; idx < sources.length; idx++) {
          const srcId = sources[idx];
          const sourceNode = nodeByStepId.get(srcId);
          if (!sourceNode) continue;

          desiredConnKeys.add(`${sourceNode.id}->${targetNode.id}`);

          // Check if connection already exists
          const exists = currentConns.some(c => c.source === sourceNode.id && c.target === targetNode.id);
          if (!exists) {
            // Find or allocate input socket
            let inputKey = targetNode.inputKeys[idx];
            if (!inputKey || !targetNode.inputs[inputKey]) {
              inputKey = targetNode.addExtraSourceSocket();
            }
            const outputKey = Object.keys(sourceNode.outputs)[0] || "data";
            try {
              await editor.addConnection(
                new ClassicPreset.Connection(sourceNode, outputKey, targetNode, inputKey)
              );
            } catch (err) {
              console.warn("[Rete] Could not add connection from sync:", err);
            }
          }
        }
      }

      // 4. Remove connections that were unselected / disconnected
      for (const conn of editor.getConnections()) {
        const srcNode = editor.getNode(conn.source);
        const tgtNode = editor.getNode(conn.target);
        if (srcNode && tgtNode) {
          const key = `${srcNode.id}->${tgtNode.id}`;
          if (!desiredConnKeys.has(key)) {
            await editor.removeConnection(conn.id);
          } else {
            await area.update("connection", conn.id);
          }
        }
      }

      setNodeCount(editor.getNodes().length);
      setConnectionCount(editor.getConnections().length);

      if (!hasDoneInitialLayout && stepsList.length > 0 && area) {
        hasDoneInitialLayout = true;
        if (!usedSavedCoords) {
          shouldAutoArrange = true;
        } else {
          setTimeout(() => {
            if (area && editor) {
              AreaExtensions.zoomAt(area, editor.getNodes());
            }
          }, 150);
        }
      }
    } finally {
      isInternalSync = false;
    }

    if (shouldAutoArrange) {
      setTimeout(() => {
        handleAutoArrange(currentOrientation());
      }, 60);
    }
  };

  const initializeEditor = async () => {
    if (isServer || !containerRef) return;

    containerRef.innerHTML = "";

    editor = new NodeEditor<Schemes>();
    area = new AreaPlugin<Schemes, AreaExtra>(containerRef);
    const connection = new ConnectionPlugin<any, AreaExtra>();
    const render = new SolidPlugin<Schemes, AreaExtra>();

    // Configure custom visual presets for distinct Loop, Join, Timer, Transform, External, and Target nodes/edges
    const CustomNodeCard = createWorkflowStepNodeCard({
      getSelectedStepId: () => (props.isFlowInputsSelected ? null : props.selectedStepId || selectedNodeId()),
      getOrientation: currentOrientation,
      getStepIndex: (stepId) => (props.steps || []).findIndex((s) => s.id === stepId),
    });
    const CustomConnectionEdge = createWorkflowConnectionEdge(
      (id) => editor?.getNode(id),
      () => topologyState(),
      currentOrientation
    );
    render.addPreset(
      SolidPresets.classic.setup({
        customize: {
          node: () => CustomNodeCard,
          connection: () => CustomConnectionEdge,
          socket: () => WorkflowSocket,
        },
      }) as any
    );
    connection.addPreset(ConnectionPresets.classic.setup() as any);

    editor.use(area);
    area.use(connection);
    area.use(render as any);

    const wouldCreateCycle = (sourceNodeId: string, targetNodeId: string): boolean => {
      if (!editor) return false;
      if (sourceNodeId === targetNodeId) return true;
      const visited = new Set<string>([targetNodeId]);
      const queue: string[] = [targetNodeId];
      const conns = editor.getConnections();
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const c of conns) {
          if (c.source === cur) {
            if (c.target === sourceNodeId) return true;
            if (!visited.has(c.target)) {
              visited.add(c.target);
              queue.push(c.target);
            }
          }
        }
      }
      return false;
    };

    // Event listeners
    editor.addPipe((context) => {
      if (context.type === "connectioncreate" && !isInternalSync) {
        if (wouldCreateCycle(context.data.source, context.data.target)) {
          return undefined;
        }
      }
      if (
        context.type === "connectioncreated" ||
        context.type === "connectionremoved" ||
        context.type === "nodecreated" ||
        context.type === "noderemoved"
      ) {
        if (!isInternalSync) {
          scheduleSyncConnectionsToSteps(40);
        }
      }
      return context;
    });

    area.addPipe((context) => {
      if (context.type === "nodetranslated") {
        clearTimeout(layoutTimer);
        layoutTimer = setTimeout(saveGraphLayoutOnly, 150);
      }
      if (context.type === "nodepicked") {
        const node = editor?.getNode(context.data.id);
        if (node) {
          setSelectedNodeId(node.stepId);
          if (props.onSelectStep) props.onSelectStep(node.stepId);
        }
      }
      return context;
    });

    // Populate initial steps
    if (props.steps && props.steps.length > 0) {
      await syncFromExternalSteps(props.steps);
    }
  };

  // Deep reactive effect: Synchronize Rete graph whenever step topology or visual config changes
  let lastTrackKey = "";
  createEffect(() => {
    const stepsSnapshot = (props.steps || []).map(s => ({
      id: s.id,
      type: s.type,
      category: getStepCategory(s.type, s.category, s.sourceStepIds),
      direction: s.direction || "",
      dryRun: Boolean(s.dryRun),
      skipFailure: Boolean(s.skipFailure),
      joinSkipFailure: Boolean(s.joinSkipFailure),
      mergeStrategy: s.mergeStrategy || "",
      joinKeyField: s.joinKeyField || "",
      joinMode: s.joinMode || "",
      joinBranchAliases: s.joinBranchAliases || null,
      timerDuration: s.timerDuration ?? null,
      timerUnit: s.timerUnit || "",
      timerPassThrough: s.timerPassThrough !== false,
      runAfterLoop: Boolean(s.runAfterLoop),
      sourceStepIds: [...(s.sourceStepIds || [])],
      serviceName: s.serviceName || "",
      methodName: s.methodName || "",
      restMethod: s.restMethod || "",
      restUrl: s.restUrl || "",
      s3Bucket: s.s3Bucket || "",
      connectionId: s.connectionId || "",
      transformMode: s.transformMode || "",
      filterCount: (s.transformFilters || []).length,
      editCount: (s.transformFieldEdits || []).length,
      mapCount: (s.transformMapFields || []).length,
      limit: s.transformLimit ?? null,
      loopItemVar: s.loopItemVar || "",
      loopItemsPath: s.loopItemsPath || "",
      loopMaxIterations: s.loopMaxIterations ?? null,
    }));
    const connKey = (props.connections || []).map((c: any) => `${c?.id}:${c?.name}`).join(",");
    const logKey = (props.runLogs || []).map((l: any) => `${l?.stepId}:${l?.status}:${Boolean(l?.dryRun || l?.meta?.dryRun)}`).join(",");
    const trackKey = `${JSON.stringify(stepsSnapshot)}|${connKey}|${logKey}`;

    if (editor && area && trackKey && trackKey !== lastTrackKey) {
      lastTrackKey = trackKey;
      syncFromExternalSteps(props.steps || []);
    }
  });

  onMount(() => {
    initializeEditor();

    const handleDocPointerDown = (e: PointerEvent) => {
      if (editorRootRef && editorRootRef.contains(e.target as Node)) {
        canvasHasFocus = true;
      } else {
        canvasHasFocus = false;
      }
      if (showAddMenu() && addMenuRef && !addMenuRef.contains(e.target as Node)) {
        setShowAddMenu(false);
      }
      if (showForkMenu() && forkMenuRef && !forkMenuRef.contains(e.target as Node)) {
        setShowForkMenu(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowAddMenu(false);
        setShowForkMenu(false);
        return;
      }
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      if (!canvasHasFocus) return;
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.tagName === "BUTTON" ||
          (active as HTMLElement).isContentEditable)
      ) {
        return;
      }
      if (selectedNodeId()) {
        e.preventDefault();
        handleDeleteSelected();
      }
    };

    document.addEventListener("pointerdown", handleDocPointerDown);
    window.addEventListener("keydown", handleKeyDown);
    onCleanup(() => {
      document.removeEventListener("pointerdown", handleDocPointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    });
  });

  onCleanup(() => {
    if (area) area.destroy();
  });

  const handleAddNode = async (
    type: string,
    explicitCategory?: StepCategory,
    connectFromStepId?: string
  ) => {
    setShowAddMenu(false);
    setShowForkMenu(false);

    if (props.onAddStep) {
      const createdId = props.onAddStep(type, explicitCategory, connectFromStepId);
      if (createdId) {
        setSelectedNodeId(createdId);
      }
      return;
    }

    if (!editor || !area) return;

    const sourceIds = connectFromStepId ? [connectFromStepId] : [];
    const cat =
      sourceIds.length > 0 && isDualRoleStepType(type)
        ? "transform"
        : explicitCategory || getStepCategory(type, undefined, sourceIds);
    const newStepId = `step_${Math.random().toString(36).substr(2, 9)}`;
    const newStep: WorkflowStep = {
      id: newStepId,
      type: type as any,
      category: cat,
      serviceName: "",
      methodName: "",
      requestBodyTemplate: "{}",
      sourceStepIds: sourceIds,
      chartType: "bar",
      infographicTemplate: "list-row-simple-horizontal-arrow",
      transformExpression: "$",
      transformType: "jsonata",
      ...(type === "join"
        ? {
            mergeStrategy: "keyed" as const,
            joinMode: "left" as const,
            joinBranchAliases: {},
            joinSkipFailure: false,
          }
        : {}),
      ...(type === "timer"
        ? {
            timerDuration: 5,
            timerUnit: "s" as const,
            timerPassThrough: true,
          }
        : {}),
      ...(type === "transform"
        ? {
            transformMode: "visual" as const,
            transformFilterLogic: "all" as const,
            transformFilters: [],
            transformOutputMode: "array" as const,
          }
        : {}),
      ...(type === "loop"
        ? {
            loopItemsPath: "",
            loopItemVar: "item",
            loopOnError: "stop" as const,
            loopConcurrency: 1,
            loopMaxIterations: 100,
            loopOnLimit: "error" as const,
            loopDelayMs: 0,
          }
        : {}),
      textInputPath: "",
      textPipelineMode: "pipeline",
      textPipelineCommand: `sed 's/\\\\n/\\n/g; s/["[],]//g' | grep -v '^[[:space:]]*$'`,
      textOutputFormat: "string",
      ...(type === "authz"
        ? {
            authzProvider: "authzen_grpc" as const,
            authzOnDeny: "enforce" as const,
            authzSpaceId: "default",
            authzSubjectType: "user",
            authzSubjectId: "{{ $user.username }}",
            authzSubjectProperties: JSON.stringify(
              {
                oidc_claims: "{{ $user.oidc.claims }}",
                userdata: "{{ $user.userdata }}",
                roles: "{{ $user.userdata.groups }}",
                platform_role: "{{ $user.userdata.platformRole }}",
              },
              null,
              2
            ),
            authzActionName: "access",
            authzActionProperties: "{}",
            authzResourceType: "workflow",
            authzResourceId: "default",
            authzResourceProperties: "{}",
            authzContext: "{}",
          }
        : {}),
    };

    const node = new StepNode(newStep);
    await editor.addNode(node);

    // Place new node cleanly next to its fork parent (below existing siblings) or by category column
    let viewPos = {
      x: (cat === "source" ? 80 : cat === "transform" ? 440 : 800) + Math.random() * 40,
      y: -area.area.transform.y / area.area.transform.k + 120 + Math.random() * 60,
    };

    if (connectFromStepId) {
      const parentNode = editor.getNodes().find((n) => n.stepId === connectFromStepId);
      if (parentNode) {
        const parentView = area.nodeViews.get(parentNode.id);
        const existingChildren = editor
          .getConnections()
          .filter((c) => c.source === parentNode.id)
          .map((c) => area?.nodeViews.get(c.target)?.position)
          .filter(Boolean) as Array<{ x: number; y: number }>;
        const px = parentView?.position?.x ?? 80;
        const py = parentView?.position?.y ?? 100;
        const maxSiblingY =
          existingChildren.length > 0
            ? Math.max(...existingChildren.map((p) => p.y))
            : py - 290;
        viewPos = {
          x: px + 490,
          y: existingChildren.length > 0 ? maxSiblingY + 290 : py,
        };

        const outputKey = Object.keys(parentNode.outputs)[0] || "data";
        const inputKey = node.inputKeys[0] || node.addExtraSourceSocket();
        try {
          isInternalSync = true;
          await editor.addConnection(
            new ClassicPreset.Connection(parentNode, outputKey, node, inputKey)
          );
        } finally {
          isInternalSync = false;
        }
      }
    }
    await area.translate(node.id, viewPos);

    setSelectedNodeId(newStepId);
    if (props.onSelectStep) props.onSelectStep(newStepId);

    syncConnectionsToSteps();
  };

  const handleDeleteSelected = async () => {
    if (!editor || !selectedNodeId()) return;
    const node = editor.getNodes().find(n => n.stepId === selectedNodeId());
    if (node) {
      isInternalSync = true;
      try {
        const connections = editor.getConnections().filter(
          c => c.source === node.id || c.target === node.id
        );
        for (const c of connections) {
          await editor.removeConnection(c.id);
        }
        await editor.removeNode(node.id);
        setSelectedNodeId(null);
      } finally {
        isInternalSync = false;
      }
      syncConnectionsToSteps();
    }
  };

  const handleAutoArrange = async (overrideOrientation?: GraphOrientation) => {
    if (!area || !editor) return;
    try {
      const nodes = editor.getNodes();
      if (nodes.length === 0) return;
      const orient = overrideOrientation || currentOrientation();
      const isVert = orient === "vertical";

      const connections = editor.getConnections();
      const layoutNodes = nodes.map((n) => ({ id: n.id, category: n.category }));
      const layoutEdges = connections.map((c) => ({ source: c.source, target: c.target }));
      const positions = computeWorkflowAutoLayout(layoutNodes, layoutEdges, orient);

      for (const node of nodes) {
        node.width = isVert ? VERTICAL_NODE_WIDTH : HORIZONTAL_NODE_WIDTH;
        node.height = isVert ? VERTICAL_NODE_HEIGHT : HORIZONTAL_NODE_HEIGHT;
        const pos = positions[node.id];
        if (pos) {
          await area.translate(node.id, pos);
        }
        await area.update("node", node.id);
      }
      for (const c of connections) {
        await area.update("connection", c.id);
      }

      await AreaExtensions.zoomAt(area, editor.getNodes());
      saveGraphLayoutOnly();
    } catch (e) {
      console.warn("Auto arrange failed:", e);
    }
  };

  const handleFitView = () => {
    if (area && editor) {
      AreaExtensions.zoomAt(area, editor.getNodes());
    }
  };

  const handleExportSvg = () => {
    if (isServer) return;
    let svgNodes: WorkflowSvgNode[] = [];
    let svgConnections: WorkflowSvgConnection[] = [];

    if (editor && area) {
      const nodes = editor.getNodes();
      const topo = analyzeWorkflowGraphTopology(nodes.map((n) => n.step));
      svgNodes = nodes.map((node, idx) => {
        const view = area?.nodeViews.get(node.id);
        const pos = view?.position || { x: idx * 380, y: 120 };
        const theme = getStepVisualTheme(node.stepType, node.category);
        const summary = summarizeStepForNode(node.step, node.connectionName);
        return {
          id: node.id,
          stepId: node.stepId,
          type: node.stepType,
          category: node.category,
          direction: node.step.direction,
          x: pos.x,
          y: pos.y,
          width: node.width || 310,
          height: node.height || 180,
          subtitle: summary.headline || summary.subtitle,
          accentHex: theme.accentHex,
          protocolLabel: `${theme.icon} ${theme.protocolLabel}`,
          dryRun: Boolean(node.step.dryRun && isExternalStepType(node.stepType)),
          insideLoop: Boolean(node.insideLoopId),
          isFork: topo.forkStepIds.has(node.stepId),
          isJoin: topo.joinStepIds.has(node.stepId),
          forkCount: topo.outDegree[node.stepId] || 0,
          joinCount: topo.inDegree[node.stepId] || 0,
          pills: summary.pills,
        };
      });
      svgConnections = editor
        .getConnections()
        .map((c) => {
          const src = editor?.getNode(c.source);
          const dst = editor?.getNode(c.target);
          if (!src || !dst) return null;
          const edgeMeta = topo.edges[`${src.stepId}->${dst.stepId}`];
          const desc = describeGraphEdge(src.step, dst.step, edgeMeta);
          return {
            fromNodeId: src.id,
            toNodeId: dst.id,
            color: desc.color,
            label: desc.label,
            dashed: desc.dashed,
          };
        })
        .filter(Boolean) as WorkflowSvgConnection[];
    } else {
      const stepsList = props.steps || [];
      const topo = analyzeWorkflowGraphTopology(stepsList);
      svgNodes = stepsList.map((s, idx) => {
        const cat = getStepCategory(s.type, s.category, s.sourceStepIds);
        const theme = getStepVisualTheme(s.type, cat);
        const summary = summarizeStepForNode(s);
        return {
          id: s.id,
          stepId: s.id,
          type: s.type || "grpc",
          category: cat,
          direction: s.direction,
          x: (idx % 3) * 380 + 60,
          y: Math.floor(idx / 3) * 240 + 80,
          subtitle: summary.headline || summary.subtitle,
          accentHex: theme.accentHex,
          protocolLabel: `${theme.icon} ${theme.protocolLabel}`,
          dryRun: Boolean(s.dryRun && isExternalStepType(s.type)),
          isFork: topo.forkStepIds.has(s.id),
          isJoin: topo.joinStepIds.has(s.id),
          forkCount: topo.outDegree[s.id] || 0,
          joinCount: topo.inDegree[s.id] || 0,
          pills: summary.pills,
        };
      });
      const stepMap = new Map(stepsList.map((s) => [s.id, s]));
      for (const s of stepsList) {
        for (const srcId of s.sourceStepIds || []) {
          const desc = describeGraphEdge(stepMap.get(srcId), s, topo.edges[`${srcId}->${s.id}`]);
          svgConnections.push({
            fromNodeId: srcId,
            toNodeId: s.id,
            color: desc.color,
            label: desc.label,
            dashed: desc.dashed,
          });
        }
      }
    }

    const svg = buildWorkflowGraphSvg(svgNodes, svgConnections, {
      title: "Workflow Diagram",
      orientation: currentOrientation(),
    });
    downloadSvgString(svg, "workflow-diagram.svg");
  };

  return (
    <div
      ref={editorRootRef}
      onPointerDown={() => { canvasHasFocus = true; }}
      class={`relative flex flex-col w-full ${
        props.fillHeight
          ? "flex-1 min-h-0 h-full"
          : "h-[620px] rounded-2xl border border-[#2a2a3a] shadow-2xl"
      } bg-[#0c0c14] ${props.isExecuting ? "workflow-executing" : ""}`}
    >
      {/* Pinned Windmill-Style Flow Inputs Bar */}
      <Show when={props.onSelectFlowInputs}>
        <div class="relative shrink-0 px-3 pt-2.5 pb-1.5 border-b border-white/[0.06] bg-[#0e0e16]/95 z-20">
          <button
            type="button"
            onClick={() => {
              setShowAddMenu(false);
              setShowForkMenu(false);
              props.onSelectFlowInputs?.();
            }}
            class={`w-full rounded-xl px-3 py-2 border text-left transition-all flex items-center justify-between gap-2 cursor-pointer ${
              props.isFlowInputsSelected
                ? "border-purple-500/60 bg-purple-500/10 ring-1 ring-purple-500/30"
                : "border-white/[0.08] bg-[#101018] hover:border-white/[0.16] hover:bg-white/[0.04]"
            }`}
          >
            <div class="flex items-center gap-2 min-w-0 flex-wrap">
              <Inbox size={14} class={props.isFlowInputsSelected ? "text-purple-300 shrink-0" : "text-zinc-400 shrink-0"} />
              <span class="text-xs font-semibold text-zinc-100 shrink-0">Flow Inputs &amp; Triggers</span>
              <Badge variant="neutral" size="sm" class="shrink-0">
                {props.flowInputsCount || 0} {(props.flowInputsCount || 0) === 1 ? "input" : "inputs"}
              </Badge>
              <Show when={(props.linkedDashboardsCount || 0) > 0}>
                <Badge variant="blue" size="sm" class="shrink-0">
                  {props.linkedDashboardsCount} dash
                </Badge>
              </Show>
              <Show when={props.webhookEnabled}>
                <Badge variant="success" size="sm" class="shrink-0">
                  <StatusDot status="success" pulse={true} />
                  Webhook
                </Badge>
              </Show>
            </div>
            <span
              class={`text-[11px] font-medium shrink-0 ${
                props.isFlowInputsSelected ? "text-purple-300" : "text-zinc-500"
              }`}
            >
              {props.isFlowInputsSelected ? "Editing" : "Configure →"}
            </span>
          </button>
        </div>
      </Show>

      {/* Compact Canvas Toolbar */}
      <div class="relative shrink-0 z-30 px-3 py-2 border-b border-white/[0.06] bg-[#0e0e16]/95 flex flex-wrap items-center justify-between gap-2">
        {/* Left Action Buttons */}
        <div class="flex flex-wrap items-center gap-1.5">
          {/* Add Node Dropdown */}
          <div ref={addMenuRef} class="relative">
            <button
              type="button"
              onClick={() => {
                setShowForkMenu(false);
                setShowAddMenu(!showAddMenu());
              }}
              class="h-8 px-2.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold flex items-center gap-1 shadow-sm shadow-purple-600/25 transition-colors"
            >
              <Plus size={14} />
              <span>Add step</span>
              <ChevronDown size={13} class="opacity-80" />
            </button>

            <Show when={showAddMenu()}>
              <div class="wf-floating-menu absolute left-0 mt-2 w-72 max-h-[min(65vh,max(200px,calc(100dvh-19rem)))] overflow-y-auto custom-scrollbar rounded-2xl bg-[#181824] border border-[#2a2a3a] shadow-2xl z-50 py-1 divide-y divide-[#2a2a3a]/50">
                {/* 1. SOURCES */}
                <div class="p-1">
                  <div class="px-3 py-1.5 text-[10px] font-bold text-blue-400 uppercase tracking-wider flex items-center gap-1.5">
                    <Download size={11} class="shrink-0" aria-hidden="true" />
                    <span>1. SOURCES</span>
                    <span class="text-[9px] text-[#5b5b6e] font-normal">(Start Flow)</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleAddNode("grpc", "source")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-blue-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="grpc" size={13} /> <span>gRPC Request</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("rest", "source")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-cyan-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="rest" size={13} /> <span>HTTP / REST API</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("database", "source")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-amber-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="database" size={13} /> <span>Database / SurrealQL</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("s3", "source")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-amber-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="s3" size={13} /> <span>S3 Storage (Filenames / URIs)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("oauth_token", "source")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-rose-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="oauth_token" size={13} /> <span>Authentication (Login / OAuth)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("authz", "source")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-emerald-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="authz" size={13} /> <span>Authorization (AuthZEN / Cerbos)</span>
                  </button>
                </div>

                {/* 2. TRANSFORMS & SERVICE CALLS */}
                <div class="p-1">
                  <div class="px-3 py-1.5 text-[10px] font-bold text-purple-400 uppercase tracking-wider flex items-center gap-1.5">
                    <Shuffle size={11} class="shrink-0" aria-hidden="true" />
                    <span>2. TRANSFORMS &amp; SERVICES</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleAddNode("approval", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-amber-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="approval" size={13} /> <span>Approval Gate (Wait for Group)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("transform", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-purple-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="transform" size={13} /> <span>Data Transformer (Filter / Map)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("loop", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-amber-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="loop" size={13} /> <span>Loop (For Each Item)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("join", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-emerald-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="join" size={13} /> <span>Join / Merge Parallel Branches</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("timer", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-sky-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="timer" size={13} /> <span>Timer / Delay</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("text_transform", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-fuchsia-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="text_transform" size={13} /> <span>Text / Regex Pipeline (sed / grep / PEM)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("grpc", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-blue-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="grpc" size={13} /> <span>gRPC Service Call (Transform)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("rest", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-cyan-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="rest" size={13} /> <span>HTTP / REST Call (Transform)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("database", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-amber-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="database" size={13} /> <span>Database Mutation / Query</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("s3", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-amber-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="s3" size={13} /> <span>S3 File Selector (Transform)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("authz", "transform")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-emerald-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="authz" size={13} /> <span>Authorization Gate (AuthZEN / Cerbos)</span>
                  </button>
                </div>

                {/* 3. TARGETS */}
                <div class="p-1">
                  <div class="px-3 py-1.5 text-[10px] font-bold text-emerald-400 uppercase tracking-wider flex items-center gap-1.5">
                    <Target size={11} class="shrink-0" aria-hidden="true" />
                    <span>3. TARGETS</span>
                    <span class="text-[9px] text-[#5b5b6e] font-normal">(Terminal Sinks)</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleAddNode("table", "target")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-emerald-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="table" size={13} /> <span>Data Table</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("chart", "target")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-pink-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="chart" size={13} /> <span>Chart Visualizer</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddNode("infographic", "target")}
                    class="w-full text-left px-3 py-1.5 hover:bg-[#222234] text-xs text-rose-300 rounded-lg flex items-center gap-2"
                  >
                    <StepTypeIcon type="infographic" size={13} /> <span>AntV Infographic Diagram</span>
                  </button>
                </div>
              </div>
            </Show>
          </div>

          {/* Grouped View Menu: Orientation, Auto arrange, Fit, Export SVG */}
          <Menu
            align="start"
            preserveFocus={false}
            trigger={(api) => (
              <button
                type="button"
                onClick={api.toggle}
                class="h-8 px-2.5 rounded-lg bg-[#0c0c14] hover:bg-white/[0.06] text-zinc-300 hover:text-white text-xs font-medium flex items-center gap-1.5 border border-white/[0.08] hover:border-white/[0.16] transition-colors"
                title="Graph layout, orientation, and export options"
              >
                <LayoutGrid size={13} />
                <span>View</span>
                <ChevronDown size={13} class="text-zinc-500" />
              </button>
            )}
          >
            <MenuLabel>Orientation</MenuLabel>
            <MenuItem
              icon={<Rows3 size={13} />}
              right={currentOrientation() === "vertical" ? <Check size={12} class="text-purple-400" /> : undefined}
              title="Top-to-Bottom vertical flow"
              onSelect={() => handleSetOrientation("vertical")}
            >
              Vertical (top to bottom)
            </MenuItem>
            <MenuItem
              icon={<Columns3 size={13} />}
              right={currentOrientation() === "horizontal" ? <Check size={12} class="text-purple-400" /> : undefined}
              title="Left-to-Right horizontal flow"
              onSelect={() => handleSetOrientation("horizontal")}
            >
              Horizontal (left to right)
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              icon={<Zap size={13} />}
              title="Automatically arrange nodes in the active orientation"
              onSelect={() => handleAutoArrange()}
            >
              Auto arrange
            </MenuItem>
            <MenuItem
              icon={<Maximize2 size={13} />}
              title="Fit graph to view"
              onSelect={handleFitView}
            >
              Fit to view
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              icon={<Download size={13} />}
              title="Export workflow diagram as vector SVG"
              onSelect={handleExportSvg}
            >
              Export SVG
            </MenuItem>
          </Menu>

          <Show when={selectedNodeId()}>
            <Show when={selectedNodeCategory() !== "target"}>
              <div ref={forkMenuRef} class="relative">
                <button
                  type="button"
                  onClick={() => {
                    setShowAddMenu(false);
                    setShowForkMenu((prev) => !prev);
                  }}
                  class="h-8 px-2.5 rounded-lg bg-[#0c0c14] hover:bg-emerald-500/15 text-emerald-300 text-xs font-medium flex items-center gap-1.5 border border-white/[0.08] hover:border-emerald-500/40 transition-colors"
                  title="Fork a new parallel branch from the selected node"
                >
                  <GitFork size={13} />
                  <span>Fork</span>
                </button>
                <Show when={showForkMenu()}>
                  <div class="wf-floating-menu absolute left-0 mt-2 w-56 rounded-xl bg-[#14141f] border border-white/[0.1] shadow-2xl shadow-black/60 z-50 p-1.5 space-y-0.5">
                    <div class="px-2.5 py-1 text-[11px] font-semibold text-zinc-400 uppercase tracking-wider truncate">
                      Split from {selectedNodeId()}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleAddNode("grpc", "transform", selectedNodeId() || undefined)}
                      class="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.06] text-xs text-zinc-200 rounded-lg flex items-center gap-2"
                    >
                      <span>gRPC Call</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddNode("rest", "transform", selectedNodeId() || undefined)}
                      class="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.06] text-xs text-zinc-200 rounded-lg flex items-center gap-2"
                    >
                      <span>HTTP / REST Call</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddNode("database", "transform", selectedNodeId() || undefined)}
                      class="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.06] text-xs text-zinc-200 rounded-lg flex items-center gap-2"
                    >
                      <span>Database Query / Mutation</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddNode("transform", "transform", selectedNodeId() || undefined)}
                      class="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.06] text-xs text-zinc-200 rounded-lg flex items-center gap-2"
                    >
                      <span>Data Transformer</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddNode("timer", "transform", selectedNodeId() || undefined)}
                      class="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.06] text-xs text-zinc-200 rounded-lg flex items-center gap-2"
                    >
                      <span>Timer / Delay</span>
                    </button>
                  </div>
                </Show>
              </div>
            </Show>
            <IconButton
              variant="subtle"
              label="Delete selected step"
              onClick={handleDeleteSelected}
              class="text-zinc-400 hover:text-rose-400 hover:border-rose-500/40 hover:bg-rose-500/10"
            >
              <Trash2 size={14} />
            </IconButton>
          </Show>
        </div>

        {/* Right Info: Quiet 3-Category Counts */}
        <div class="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400 px-1.5">
          <span title="Sources">{getCategoryCounts().sources} src</span>
          <span class="text-zinc-600">·</span>
          <span title="Transforms">{getCategoryCounts().transforms} trf</span>
          <span class="text-zinc-600">·</span>
          <span title="Targets">{getCategoryCounts().targets} out</span>
        </div>
      </div>

      {/* Rete Canvas Mount Target */}
      <div class={`relative flex-1 min-h-0 w-full overflow-hidden ${props.fillHeight ? "" : "rounded-b-2xl"}`}>
        <div
          ref={containerRef}
          class="w-full h-full cursor-grab active:cursor-grabbing select-none"
          style={{
            "background-image": `radial-gradient(circle at 1px 1px, var(--theme-workflow-dot) 1px, transparent 0)`,
            "background-size": "24px 24px",
          }}
        />

        {/* Quiet Bottom Category Legend */}
        <div class="absolute bottom-2.5 left-2.5 z-10 pointer-events-none">
          <div class="inline-flex flex-wrap items-center gap-3 bg-[#0a0a0f]/85 backdrop-blur px-2.5 py-1 rounded-lg border border-white/[0.08] text-[11px] text-zinc-400">
            <span class="inline-flex items-center gap-1.5">
              <span class="w-2 h-2 rounded-full bg-blue-400" />
              Source
            </span>
            <span class="inline-flex items-center gap-1.5">
              <span class="w-2 h-2 rounded-full bg-purple-400" />
              Transform
            </span>
            <span class="inline-flex items-center gap-1.5">
              <span class="w-2 h-2 rounded-full bg-emerald-400" />
              Target
            </span>
            <span class="inline-flex items-center gap-1.5">
              <span class="w-2 h-2 rounded-full bg-amber-400" />
              Dry run
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
