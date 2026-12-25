import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { isServer } from "solid-js/web";
import { Check, Hourglass, Link2, Play, RefreshCw, X } from "lucide-solid";
import StepTypeIcon from "~/components/workflow/StepTypeIcon";
import { Card } from "~/components/ui/card";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { pollRun } from "~/lib/dashboard/runPolling";
import { normalizeId } from "~/lib/dashboard/triggerHelpers";
import type { PipelineOrientation, WidgetConfig } from "~/lib/dashboard/widgetTypes";
import {
  applyLiveEventToStates,
  buildEdgePath,
  computePipelineLayout,
  createIdleSnapshot,
  deriveStepStatesFromRun,
  formatLatency,
  getEdgeVisualState,
  type PipelineEdgeVisualState,
  type PipelineLiveEvent,
  type PipelineRunSnapshot,
  type PipelineStepNode,
  type PipelineStepState,
  type PipelineStepStatus,
} from "~/lib/dashboard/pipelineLayout";

export interface PipelineWidgetProps {
  btn: WidgetConfig;
  workflow?: any;
  dashboardId?: string;
  readOnly?: boolean;
  isPreview?: boolean;
}

function getBubbleClasses(status: PipelineStepStatus, selected: boolean): string {
  const ring = selected ? " ring-2 ring-teal-400 ring-offset-2 ring-offset-[#0e0e15]" : "";
  switch (status) {
    case "success":
      return `border-emerald-400/90 bg-emerald-500/20 text-emerald-100 shadow-[0_0_20px_rgba(16,185,129,0.28)] hover:bg-emerald-500/30${ring}`;
    case "waiting_approval":
      return `border-amber-400/90 bg-amber-500/20 text-amber-100 shadow-[0_0_22px_rgba(245,158,11,0.34)] pulse-ring${ring}`;
    case "failed":
      return `border-rose-400/90 bg-rose-500/20 text-rose-100 shadow-[0_0_20px_rgba(244,63,94,0.32)] hover:bg-rose-500/30${ring}`;
    case "running":
      return `border-sky-400 bg-sky-500/20 text-sky-100 shadow-[0_0_22px_rgba(56,189,248,0.35)] pulse-ring${ring}`;
    case "skipped":
      return `border-dashed border-zinc-600/80 bg-zinc-900/60 text-zinc-500 opacity-65 hover:opacity-90${ring}`;
    case "pending":
    default:
      return `border-zinc-600/80 bg-[#161622] text-zinc-200 hover:border-zinc-400/80 hover:bg-[#1d1d2d]${ring}`;
  }
}

function getEdgeStroke(state: PipelineEdgeVisualState): string {
  switch (state) {
    case "success":
      return "#10b981";
    case "waiting_approval":
      return "#f59e0b";
    case "failed":
      return "#f43f5e";
    case "running":
      return "#38bdf8";
    case "pending":
    default:
      return "#3f3f52";
  }
}

function getStatusLabel(status: PipelineStepStatus): string {
  switch (status) {
    case "success":
      return "Success";
    case "waiting_approval":
      return "Waiting Approval";
    case "failed":
      return "Failed";
    case "running":
      return "Running";
    case "skipped":
      return "Skipped";
    case "pending":
    default:
      return "Pending";
  }
}

function getStatusBadgeVariant(status: PipelineStepStatus): "success" | "destructive" | "blue" | "amber" | "secondary" {
  switch (status) {
    case "success":
      return "success";
    case "waiting_approval":
      return "amber";
    case "failed":
      return "destructive";
    case "running":
      return "blue";
    default:
      return "secondary";
  }
}

function formatRunTimestamp(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function computeRunDuration(startTime?: string, endTime?: string): string {
  if (!startTime || !endTime) return "";
  const start = Date.parse(startTime);
  const end = Date.parse(endTime);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return "";
  return formatLatency(end - start);
}

function formatOutputPreview(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function PipelineWidget(props: PipelineWidgetProps) {
  const cfg = createMemo(() => props.btn.pipelineConfig || {});
  const orientation = createMemo<PipelineOrientation>(() =>
    cfg().orientation === "vertical" ? "vertical" : "horizontal"
  );
  const liveStreamEnabled = createMemo(() => cfg().liveStream !== false);
  const allowTrigger = createMemo(() => cfg().allowTrigger !== false && !props.readOnly);
  const showStepOutput = createMemo(() => cfg().showStepOutput === true);
  const showLatency = createMemo(() => cfg().showLatency !== false);

  const steps = createMemo(() => (Array.isArray(props.workflow?.steps) ? props.workflow.steps : []));
  const layout = createMemo(() => computePipelineLayout(steps(), orientation()));
  const nodeMap = createMemo(() => {
    const map = new Map<string, PipelineStepNode>();
    for (const node of layout().nodes) {
      map.set(node.id, node);
    }
    return map;
  });

  const cleanWfId = createMemo(() => normalizeId(props.btn.workflowId || props.workflow?.id || ""));
  const cleanDashId = createMemo(() =>
    props.dashboardId && props.dashboardId !== "new" ? normalizeId(props.dashboardId) : ""
  );
  const markerPrefix = createMemo(() =>
    `pipe-${String(props.btn.id || "widget").replace(/[^a-zA-Z0-9_-]/g, "")}`
  );

  const [snapshot, setSnapshot] = createSignal<PipelineRunSnapshot>(createIdleSnapshot([]));
  const [loadingLatest, setLoadingLatest] = createSignal(false);
  const [triggering, setTriggering] = createSignal(false);
  const [sseConnected, setSseConnected] = createSignal(false);
  const [selectedStepId, setSelectedStepId] = createSignal<string | null>(null);
  const [triggerError, setTriggerError] = createSignal("");

  let activeFetchController: AbortController | null = null;
  let cancelPoll: (() => void) | undefined;
  let cacheSyncTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    activeFetchController?.abort();
    cancelPoll?.();
    if (cacheSyncTimer) clearTimeout(cacheSyncTimer);
  });

  const fetchLatestRun = async (signal?: AbortSignal) => {
    if (isServer) return;
    const wfId = cleanWfId();
    if (!wfId) {
      setSnapshot(createIdleSnapshot(steps()));
      return;
    }

    const params = new URLSearchParams({ limit: "1", summary: "1" });
    if (cleanDashId()) params.set("dashboard", cleanDashId());
    if (showStepOutput()) params.set("includeOutput", "1");

    setLoadingLatest(true);
    try {
      const res = await fetch(`/api/workflows/${wfId}/run?${params.toString()}`, { signal });
      if (signal?.aborted) return;
      if (!res.ok) return;
      const json = await res.json();
      if (signal?.aborted) return;
      if (json?.success && Array.isArray(json.data) && json.data.length > 0) {
        setSnapshot(deriveStepStatesFromRun(steps(), json.data[0]));
      } else {
        setSnapshot(createIdleSnapshot(steps()));
      }
    } catch {
      // Preserve existing state on transient network/abort errors.
    } finally {
      if (!signal?.aborted) {
        setLoadingLatest(false);
      }
    }
  };

  // Hydrate latest run whenever bound workflow, dashboard, or output visibility changes.
  createEffect(() => {
    const wfId = cleanWfId();
    const _dash = cleanDashId();
    const _out = showStepOutput();
    const currentSteps = steps();

    setSelectedStepId((prev) => (prev && currentSteps.some((s: any) => s?.id === prev) ? prev : null));
    setTriggerError("");

    if (isServer) return;
    activeFetchController?.abort();

    if (!wfId) {
      setSnapshot(createIdleSnapshot(currentSteps));
      return;
    }

    const controller = new AbortController();
    activeFetchController = controller;
    void fetchLatestRun(controller.signal);

    onCleanup(() => {
      controller.abort();
    });
  });

  // Subscribe to persistent workflow SSE stream for live step bubble transitions.
  createEffect(() => {
    const wfId = cleanWfId();
    const dashId = cleanDashId();
    const enabled = liveStreamEnabled();

    if (isServer || !wfId || !enabled) {
      setSseConnected(false);
      return;
    }

    const params = new URLSearchParams({ persistent: "1" });
    if (dashId) params.set("dashboard", dashId);

    const es = new EventSource(`/api/workflows/${wfId}/stream?${params.toString()}`);

    const handleLivePayload = (rawData: string) => {
      try {
        const payload = JSON.parse(rawData) as PipelineLiveEvent;
        setSnapshot((prev) => applyLiveEventToStates(steps(), prev, payload));

        if (
          payload?.type === "workflow_complete" &&
          (payload.data?.fromCache === true || showStepOutput())
        ) {
          if (cacheSyncTimer) clearTimeout(cacheSyncTimer);
          cacheSyncTimer = setTimeout(() => {
            void fetchLatestRun();
          }, 150);
        }
      } catch {
        // Ignore malformed SSE payloads.
      }
    };

    es.onopen = () => setSseConnected(true);
    es.addEventListener("status", () => setSseConnected(true));
    for (const evtName of [
      "workflow_start",
      "step_start",
      "step_complete",
      "step_failed",
      "approval_required",
      "approval_resolved",
      "workflow_complete",
      "workflow_failed",
    ]) {
      es.addEventListener(evtName, (e: Event) => {
        const msg = e as MessageEvent;
        if (typeof msg.data === "string") {
          handleLivePayload(msg.data);
        }
      });
    }
    es.onerror = () => {
      setSseConnected(false);
    };

    onCleanup(() => {
      setSseConnected(false);
      es.close();
    });
  });

  const handleRun = async () => {
    const wfId = cleanWfId();
    if (!wfId || triggering() || snapshot().status === "running" || !allowTrigger()) return;

    setTriggering(true);
    setTriggerError("");

    // Optimistically reset all bubbles to pending/running immediately on click.
    setSnapshot(
      applyLiveEventToStates(steps(), createIdleSnapshot(steps()), {
        type: "workflow_start",
        data: { startTime: new Date().toISOString() },
      })
    );

    try {
      const dashId = cleanDashId();
      const useDashboardTrigger = Boolean(dashId) && !props.isPreview && Boolean(props.btn.id);
      const endpoint = useDashboardTrigger
        ? `/api/dashboards/${dashId}/trigger/${props.btn.id}`
        : `/api/workflows/${wfId}/run`;

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          useDashboardTrigger
            ? { form: {}, workflowId: wfId, ephemeral: true }
            : { form: {}, dashboardId: dashId || undefined }
        ),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Failed to trigger workflow");
      }

      if (!liveStreamEnabled() && json.runId) {
        cancelPoll?.();
        cancelPoll = pollRun(
          json.runId,
          {
            onDone: () => {
              void fetchLatestRun();
            },
            onWaitingApproval: () => {
              void fetchLatestRun();
            },
            onError: () => {
              void fetchLatestRun();
            },
          },
          { maxAttempts: 60, intervalMs: 800 }
        );
      }
    } catch (err: any) {
      setTriggerError(err?.message || "Failed to trigger workflow");
      void fetchLatestRun();
    } finally {
      setTriggering(false);
    }
  };

  const stepCounts = createMemo(() => {
    const stepList = steps();
    const map = snapshot().steps;
    let passed = 0;
    let failed = 0;
    for (const s of stepList) {
      const st = map[s.id]?.status;
      if (st === "success") passed++;
      else if (st === "failed") failed++;
    }
    return { total: stepList.length, passed, failed };
  });

  const overallBadge = createMemo(() => {
    const snap = snapshot();
    const counts = stepCounts();
    if (snap.status === "waiting_approval") {
      return { variant: "amber" as const, text: "Awaiting Approval" };
    }
    if (snap.status === "running") {
      return { variant: "blue" as const, text: "Running" };
    }
    if (snap.status === "failed" || counts.failed > 0) {
      return { variant: "destructive" as const, text: `Failed (${counts.passed}/${counts.total})` };
    }
    if (snap.status === "completed") {
      return { variant: "success" as const, text: `Passed ${counts.passed}/${counts.total}` };
    }
    return { variant: "secondary" as const, text: "Idle" };
  });

  const selectedNode = createMemo<PipelineStepNode | null>(() => {
    const id = selectedStepId();
    if (!id) return null;
    return nodeMap().get(id) || null;
  });

  const selectedState = createMemo<PipelineStepState | null>(() => {
    const id = selectedStepId();
    if (!id) return null;
    return snapshot().steps[id] || { stepId: id, status: "pending" };
  });

  const totalDuration = createMemo(() => computeRunDuration(snapshot().startTime, snapshot().endTime));

  return (
    <Card class="w-full h-full flex flex-col border-[#2a2a3a] bg-[#0e0e15] p-4 shadow-xl overflow-hidden">
      {/* Header */}
      <div class="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-[#2a2a3a]">
        <div class="flex flex-wrap items-center gap-2 min-w-0">
          <Link2 size={16} class="shrink-0 text-teal-300" aria-hidden="true" />
          <h3 class="text-sm font-bold text-white truncate">
            {props.btn.label || props.workflow?.name || "Workflow Pipeline"}
          </h3>
          <Badge variant={overallBadge().variant} class="text-[10px] px-2 py-0.5">
            {overallBadge().text}
          </Badge>
          <Show when={liveStreamEnabled() && sseConnected()}>
            <Badge variant="purple" class="text-[10px] px-2 py-0.5">
              <span class="w-1.5 h-1.5 rounded-full bg-purple-400 animate-ping mr-0.5"></span>
              LIVE
            </Badge>
          </Show>
        </div>

        <div class="flex items-center gap-2">
          <Show when={snapshot().startTime}>
            <span class="hidden sm:inline text-[11px] text-[#8b8b9e] font-mono">
              {formatRunTimestamp(snapshot().endTime || snapshot().startTime)}
              <Show when={totalDuration()}>
                <span> · {totalDuration()}</span>
              </Show>
            </span>
          </Show>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void fetchLatestRun()}
            disabled={!cleanWfId() || loadingLatest()}
            class="min-h-[44px] sm:min-h-[30px] sm:h-7 px-2 text-xs text-[#8b8b9e] hover:text-white"
            title="Refresh latest run"
          >
            <RefreshCw size={13} class={loadingLatest() ? "shrink-0 animate-spin" : "shrink-0"} aria-hidden="true" />
          </Button>

          <Show when={allowTrigger() && cleanWfId()}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleRun()}
              disabled={triggering() || snapshot().status === "running"}
              class="min-h-[44px] sm:min-h-[30px] sm:h-7 px-3 text-xs border-teal-500/30 bg-teal-500/15 text-teal-200 hover:bg-teal-500/25"
            >
              <Show
                when={triggering() || snapshot().status === "running"}
                fallback={
                  <span class="inline-flex items-center gap-1">
                    <Play size={11} class="shrink-0 fill-current" aria-hidden="true" />
                    <span>Run</span>
                  </span>
                }
              >
                <span class="inline-flex items-center gap-1.5">
                  <span class="w-2.5 h-2.5 rounded-full border-2 border-teal-300 border-t-transparent animate-spin"></span>
                  Running
                </span>
              </Show>
            </Button>
          </Show>
        </div>
      </div>

      {/* Trigger / Workflow-level error banner */}
      <Show when={triggerError()}>
        <div class="mb-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {triggerError()}
        </div>
      </Show>

      {/* Bubble Pipeline Graph */}
      <Show
        when={cleanWfId()}
        fallback={
          <div class="flex-1 flex items-center justify-center py-8 text-xs text-[#5b5b6e] italic">
            Bind a workflow to visualize its execution pipeline.
          </div>
        }
      >
        <Show
          when={layout().nodes.length > 0}
          fallback={
            <div class="flex-1 flex items-center justify-center py-8 text-xs text-[#5b5b6e] italic">
              This workflow has no steps configured yet.
            </div>
          }
        >
          <div class="flex-1 overflow-auto rounded-xl border border-[#1e1e2e] bg-[#0a0a0f]/80 p-2">
            <div
              class="relative mx-auto"
              style={{
                width: `${layout().width}px`,
                height: `${layout().height}px`,
              }}
            >
              {/* SVG Connector Layer */}
              <svg
                width={layout().width}
                height={layout().height}
                class="absolute inset-0 pointer-events-none"
                aria-hidden="true"
              >
                <defs>
                  <For each={["pending", "running", "waiting_approval", "success", "failed"] as PipelineEdgeVisualState[]}>
                    {(edgeState) => (
                      <marker
                        id={`${markerPrefix()}-arrow-${edgeState}`}
                        viewBox="0 0 10 10"
                        refX="8"
                        refY="5"
                        markerWidth="6"
                        markerHeight="6"
                        orient="auto-start-reverse"
                      >
                        <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill={getEdgeStroke(edgeState)} />
                      </marker>
                    )}
                  </For>
                </defs>

                <For each={layout().edges}>
                  {(edge) => {
                    const srcNode = () => nodeMap().get(edge.sourceId);
                    const tgtNode = () => nodeMap().get(edge.targetId);
                    const visualState = (): PipelineEdgeVisualState => {
                      const srcStatus = snapshot().steps[edge.sourceId]?.status || "pending";
                      const tgtStatus = snapshot().steps[edge.targetId]?.status || "pending";
                      return getEdgeVisualState(srcStatus, tgtStatus);
                    };
                    const pathD = () => {
                      const s = srcNode();
                      const t = tgtNode();
                      if (!s || !t) return "";
                      return buildEdgePath(s, t, layout().orientation, layout().bubbleRadius);
                    };

                    return (
                      <Show when={pathD()}>
                        <path
                          d={pathD()}
                          fill="none"
                          stroke={getEdgeStroke(visualState())}
                          stroke-width={visualState() === "pending" ? "2" : "2.5"}
                          stroke-linecap="round"
                          stroke-dasharray={visualState() === "running" ? "6 5" : undefined}
                          marker-end={`url(#${markerPrefix()}-arrow-${visualState()})`}
                          class="transition-colors duration-300"
                        >
                          <Show when={visualState() === "running"}>
                            <animate
                              attributeName="stroke-dashoffset"
                              from="22"
                              to="0"
                              dur="0.85s"
                              repeatCount="indefinite"
                            />
                          </Show>
                        </path>
                      </Show>
                    );
                  }}
                </For>
              </svg>

              {/* Step Bubbles Layer */}
              <For each={layout().nodes}>
                {(node) => {
                  const stepState = () => snapshot().steps[node.id] || { stepId: node.id, status: "pending" as const };
                  const status = () => stepState().status;
                  const isSelected = () => selectedStepId() === node.id;
                  const latencyLabel = () => formatLatency(stepState().latencyMs);

                  return (
                    <div
                      class="absolute flex flex-col items-center"
                      style={{
                        left: `${node.x}px`,
                        top: `${node.y - layout().bubbleRadius}px`,
                        transform: "translateX(-50%)",
                      }}
                    >
                      <div class="relative">
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedStepId((prev) => (prev === node.id ? null : node.id))
                          }
                          aria-pressed={isSelected()}
                          aria-label={`${node.label} (${node.stepType}): ${getStatusLabel(status())}`}
                          title={`${node.label} (${node.stepType}) — ${getStatusLabel(status())}${stepState().error ? `: ${stepState().error}` : ""}`}
                          class={`relative w-[52px] h-[52px] rounded-full border-2 flex items-center justify-center text-lg transition-all duration-300 cursor-pointer focus:outline-none ${getBubbleClasses(status(), isSelected())}`}
                        >
                          <StepTypeIcon type={node.stepType} size={18} />
                        </button>

                        {/* Corner status badge */}
                        <Switch>
                          <Match when={status() === "success"}>
                            <span
                              class="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-emerald-500 text-[#052e16] border-2 border-[#0a0a0f] flex items-center justify-center shadow"
                              aria-hidden="true"
                            >
                              <Check size={10} class="shrink-0" stroke-width={3} aria-hidden="true" />
                            </span>
                          </Match>
                          <Match when={status() === "failed"}>
                            <span
                              class="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-rose-500 text-white border-2 border-[#0a0a0f] flex items-center justify-center shadow"
                              aria-hidden="true"
                            >
                              <X size={10} class="shrink-0" stroke-width={3} aria-hidden="true" />
                            </span>
                          </Match>
                          <Match when={status() === "running"}>
                            <span
                              class="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-sky-500 border-2 border-[#0a0a0f] flex items-center justify-center shadow"
                              aria-hidden="true"
                            >
                              <span class="w-2.5 h-2.5 rounded-full border-2 border-white border-t-transparent animate-spin"></span>
                            </span>
                          </Match>
                          <Match when={status() === "waiting_approval"}>
                            <span
                              class="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-amber-500 text-[#050508] border-2 border-[#0a0a0f] flex items-center justify-center shadow"
                              aria-hidden="true"
                            >
                              <Hourglass size={10} class="shrink-0" stroke-width={2.5} aria-hidden="true" />
                            </span>
                          </Match>
                        </Switch>
                      </div>

                      <span
                        class={`mt-1.5 max-w-[128px] truncate text-[11px] font-semibold px-1.5 py-0.5 rounded ${
                          status() === "failed"
                            ? "text-rose-300"
                            : status() === "waiting_approval"
                              ? "text-amber-300"
                              : status() === "success"
                                ? "text-emerald-300"
                                : status() === "running"
                                  ? "text-sky-300"
                                  : "text-zinc-300"
                        }`}
                        title={node.label}
                      >
                        {node.label}
                      </span>

                      <Show when={showLatency() && latencyLabel()}>
                        <span class="text-[10px] font-mono text-[#8b8b9e] leading-tight">
                          {latencyLabel()}
                        </span>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>
      </Show>

      {/* Inline Step Detail Panel */}
      <Show when={selectedNode()}>
        {(node) => {
          const st = () => selectedState() || { stepId: node().id, status: "pending" as const };
          const outText = () => formatOutputPreview(st().responsePreview);
          return (
            <div class="mt-3 rounded-xl border border-[#2a2a3a] bg-[#12121a] p-3 text-xs space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2 min-w-0">
                  <StepTypeIcon type={node().stepType} size={14} />
                  <span class="font-bold text-white font-mono truncate">{node().id}</span>
                  <Badge variant="outline" class="text-[10px] px-1.5 py-0 font-mono">
                    {node().stepType}
                  </Badge>
                  <Badge variant={getStatusBadgeVariant(st().status)} class="text-[10px] px-2 py-0">
                    {getStatusLabel(st().status)}
                  </Badge>
                </div>

                <div class="flex items-center gap-2">
                  <Show when={formatLatency(st().latencyMs)}>
                    <span class="font-mono text-[11px] text-[#8b8b9e]">
                      {formatLatency(st().latencyMs)}
                    </span>
                  </Show>
                  <Show when={st().timestamp}>
                    <span class="font-mono text-[11px] text-[#5b5b6e]">
                      {formatRunTimestamp(st().timestamp)}
                    </span>
                  </Show>
                  <button
                    type="button"
                    onClick={() => setSelectedStepId(null)}
                    class="min-h-[32px] px-1.5 text-[#8b8b9e] hover:text-white transition-colors inline-flex items-center justify-center"
                    aria-label="Close step details"
                  >
                    <X size={13} class="shrink-0" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <Show when={st().status === "waiting_approval"}>
                <div class="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-amber-200 space-y-1">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="font-semibold inline-flex items-center gap-1.5">
                      <Hourglass size={12} class="shrink-0" aria-hidden="true" />
                      <span>
                        Waiting for approval from group{" "}
                        <code class="font-mono text-amber-300">{st().approvalGroup || "configured group"}</code>
                      </span>
                    </span>
                    <a
                      href="/approvals"
                      rel="external"
                      class="font-semibold underline text-amber-200 hover:text-white"
                    >
                      Open Approvals Inbox →
                    </a>
                  </div>
                  <Show when={st().approvalTitle}>
                    <div class="text-xs font-medium text-white">{st().approvalTitle}</div>
                  </Show>
                  <Show when={st().approvalMessage}>
                    <div class="text-[11px] text-zinc-200 whitespace-pre-wrap">{st().approvalMessage}</div>
                  </Show>
                </div>
              </Show>

              <Show when={st().error}>
                <div class="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-rose-300 font-mono text-[11px] break-words">
                  {st().error}
                </div>
              </Show>

              <Show when={showStepOutput() && outText()}>
                <div>
                  <div class="text-[10px] uppercase tracking-wider text-[#8b8b9e] mb-1">
                    Output Preview
                  </div>
                  <pre class="max-h-36 overflow-auto rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-[11px] font-mono text-zinc-300 whitespace-pre-wrap break-words">
                    {outText()}
                  </pre>
                </div>
              </Show>
            </div>
          );
        }}
      </Show>
    </Card>
  );
}

export default PipelineWidget;
