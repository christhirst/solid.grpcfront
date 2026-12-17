import type { WorkflowStep } from "~/lib/stepCategories";
import type { PipelineOrientation } from "~/lib/dashboard/widgetTypes";

export type PipelineStepStatus = "pending" | "running" | "waiting_approval" | "success" | "failed" | "skipped";

export type PipelineEdgeVisualState = "pending" | "running" | "waiting_approval" | "success" | "failed";

export interface PipelineEdge {
  id: string;
  sourceId: string;
  targetId: string;
}

export interface PipelineStepNode {
  step: WorkflowStep;
  id: string;
  label: string;
  stepType: string;
  icon: string;
  layer: number;
  lane: number;
  x: number;
  y: number;
}

export interface PipelineLayout {
  nodes: PipelineStepNode[];
  edges: PipelineEdge[];
  width: number;
  height: number;
  bubbleRadius: number;
  orientation: PipelineOrientation;
  isLinearFallback: boolean;
}

export interface PipelineStepState {
  stepId: string;
  status: PipelineStepStatus;
  latencyMs?: number;
  error?: string;
  timestamp?: string;
  responsePreview?: unknown;
  approvalGroup?: string;
  approvalTitle?: string;
  approvalMessage?: string;
  expiresAt?: string;
}

export interface PipelineRunSnapshot {
  runId?: string;
  status: "idle" | "running" | "waiting_approval" | "completed" | "failed";
  startTime?: string;
  endTime?: string;
  error?: string;
  steps: Record<string, PipelineStepState>;
}

export const PIPELINE_BUBBLE_RADIUS = 26;

export function getPipelineStepIcon(type?: string): string {
  switch (type) {
    case "table":
      return "📊";
    case "chart":
      return "📈";
    case "infographic":
      return "🦋";
    case "transform":
      return "🔀";
    case "text_transform":
      return "🧪";
    case "loop":
      return "🔁";
    case "join":
      return "⑃";
    case "timer":
      return "⏱️";
    case "rest":
      return "🌐";
    case "database":
      return "🗄️";
    case "s3":
      return "🪣";
    case "authz":
      return "🛡️";
    case "oauth_token":
      return "🔑";
    case "approval":
      return "✅";
    case "grpc_stream":
    case "rest_stream":
    case "surreal_live":
      return "📡";
    default:
      return "⚡";
  }
}

export function formatStepLabel(step: WorkflowStep): string {
  const id = String(step?.id || "").trim();
  return id || "Step";
}

export function formatLatency(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1) return "<1ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  return secs < 10 ? `${secs.toFixed(1)}s` : `${Math.round(secs)}s`;
}

/**
 * Derive directed edges between workflow steps from `sourceStepIds` or `steps.<id>` template
 * references, falling back to a sequential chain when no explicit connections exist.
 */
export function inferPipelineEdges(steps: WorkflowStep[]): {
  edges: PipelineEdge[];
  isLinearFallback: boolean;
} {
  if (!Array.isArray(steps) || steps.length <= 1) {
    return { edges: [], isLinearFallback: false };
  }

  const validIds = new Set(steps.map((s) => s.id).filter(Boolean));
  const seenKeys = new Set<string>();
  const edges: PipelineEdge[] = [];

  const pushEdge = (sourceId: string, targetId: string) => {
    if (!sourceId || !targetId || sourceId === targetId) return;
    if (!validIds.has(sourceId) || !validIds.has(targetId)) return;
    const key = `${sourceId}->${targetId}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    edges.push({ id: key, sourceId, targetId });
  };

  for (const step of steps) {
    if (!step?.id) continue;
    const explicit = Array.isArray(step.sourceStepIds) ? step.sourceStepIds : [];
    if (explicit.length > 0) {
      for (const srcId of explicit) {
        pushEdge(srcId, step.id);
      }
      continue;
    }

    let serialized = "";
    try {
      serialized = JSON.stringify(step);
    } catch {
      serialized = "";
    }
    if (serialized) {
      for (const match of serialized.matchAll(/\bsteps\.([a-zA-Z0-9_-]+)/g)) {
        pushEdge(match[1], step.id);
      }
    }
  }

  if (edges.length === 0) {
    for (let i = 1; i < steps.length; i++) {
      pushEdge(steps[i - 1].id, steps[i].id);
    }
    return { edges, isLinearFallback: true };
  }

  return { edges, isLinearFallback: false };
}

/**
 * Lay out workflow steps into topological layers with symmetrically centered parallel lanes.
 */
export function computePipelineLayout(
  steps: WorkflowStep[],
  orientation: PipelineOrientation = "horizontal"
): PipelineLayout {
  if (!Array.isArray(steps) || steps.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: 0,
      height: 0,
      bubbleRadius: PIPELINE_BUBBLE_RADIUS,
      orientation,
      isLinearFallback: false,
    };
  }

  const { edges, isLinearFallback } = inferPipelineEdges(steps);
  const layerById = new Map<string, number>();
  for (const step of steps) {
    layerById.set(step.id, 0);
  }

  // Longest-path layering capped at steps.length - 1 relaxations to stay cycle-safe.
  const maxIterations = Math.max(1, steps.length - 1);
  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;
    for (const edge of edges) {
      const srcLayer = layerById.get(edge.sourceId) ?? 0;
      const tgtLayer = layerById.get(edge.targetId) ?? 0;
      if (srcLayer + 1 > tgtLayer) {
        layerById.set(edge.targetId, Math.min(maxIterations, srcLayer + 1));
        changed = true;
      }
    }
    if (!changed) break;
  }

  const layers = new Map<number, WorkflowStep[]>();
  let maxLayer = 0;
  for (const step of steps) {
    const layer = layerById.get(step.id) ?? 0;
    if (layer > maxLayer) maxLayer = layer;
    const bucket = layers.get(layer) || [];
    bucket.push(step);
    layers.set(layer, bucket);
  }

  let maxLaneCount = 1;
  for (const bucket of layers.values()) {
    if (bucket.length > maxLaneCount) maxLaneCount = bucket.length;
  }

  const radius = PIPELINE_BUBBLE_RADIUS;
  const colGap = 152;
  const rowGap = orientation === "horizontal" ? 114 : 144;
  const padX = orientation === "horizontal" ? 76 : 88;
  const padY = 56;
  const bottomExtra = 38;

  const nodes: PipelineStepNode[] = [];
  for (let layerIdx = 0; layerIdx <= maxLayer; layerIdx++) {
    const bucket = layers.get(layerIdx) || [];
    const laneOffset = (maxLaneCount - bucket.length) / 2;

    bucket.forEach((step, laneIdx) => {
      const centeredLane = laneOffset + laneIdx;
      const x =
        orientation === "horizontal"
          ? padX + layerIdx * colGap
          : padX + centeredLane * colGap;
      const y =
        orientation === "horizontal"
          ? padY + centeredLane * rowGap
          : padY + layerIdx * rowGap;

      nodes.push({
        step,
        id: step.id,
        label: formatStepLabel(step),
        stepType: step.type || "grpc",
        icon: getPipelineStepIcon(step.type),
        layer: layerIdx,
        lane: laneIdx,
        x,
        y,
      });
    });
  }

  const layerCount = maxLayer + 1;
  const width =
    orientation === "horizontal"
      ? padX * 2 + Math.max(0, layerCount - 1) * colGap
      : padX * 2 + Math.max(0, maxLaneCount - 1) * colGap;
  const height =
    orientation === "horizontal"
      ? padY * 2 + Math.max(0, maxLaneCount - 1) * rowGap + bottomExtra
      : padY * 2 + Math.max(0, layerCount - 1) * rowGap + bottomExtra;

  return {
    nodes,
    edges,
    width,
    height,
    bubbleRadius: radius,
    orientation,
    isLinearFallback,
  };
}

/**
 * Generate a smooth cubic Bezier SVG path connecting two bubble centers at their rims.
 */
export function buildEdgePath(
  src: { x: number; y: number },
  tgt: { x: number; y: number },
  orientation: PipelineOrientation,
  radius: number = PIPELINE_BUBBLE_RADIUS
): string {
  if (orientation === "vertical") {
    const labelClearance = 34;
    if (tgt.y > src.y + radius) {
      const x1 = src.x;
      const y1 = src.y + radius + labelClearance;
      const x2 = tgt.x;
      const y2 = tgt.y - radius - 8;
      const dy = Math.max(18, Math.abs(y2 - y1) * 0.48);
      return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
    }
    const x1 = src.x + (tgt.x >= src.x ? radius + 4 : -(radius + 4));
    const y1 = src.y;
    const x2 = tgt.x + (tgt.x >= src.x ? -(radius + 8) : radius + 8);
    const y2 = tgt.y;
    const arcY = Math.min(y1, y2) - 42;
    return `M ${x1} ${y1} C ${x1} ${arcY}, ${x2} ${arcY}, ${x2} ${y2}`;
  }

  if (tgt.x > src.x + radius) {
    const x1 = src.x + radius + 4;
    const y1 = src.y;
    const x2 = tgt.x - radius - 8;
    const y2 = tgt.y;
    const dx = Math.max(28, Math.abs(x2 - x1) * 0.45);
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }

  // Backward or same-layer edge: curve smoothly above the bubbles.
  const x1 = src.x;
  const y1 = src.y - radius - 4;
  const x2 = tgt.x;
  const y2 = tgt.y - radius - 8;
  const arcY = Math.min(y1, y2) - 36;
  return `M ${x1} ${y1} C ${x1} ${arcY}, ${x2} ${arcY}, ${x2} ${y2}`;
}

export function getEdgeVisualState(
  sourceStatus: PipelineStepStatus,
  targetStatus: PipelineStepStatus
): PipelineEdgeVisualState {
  if (sourceStatus === "failed" || targetStatus === "failed") {
    return "failed";
  }
  if (sourceStatus === "waiting_approval" || targetStatus === "waiting_approval") {
    return "waiting_approval";
  }
  if (sourceStatus === "running" || targetStatus === "running") {
    return "running";
  }
  if (sourceStatus === "success" && targetStatus === "success") {
    return "success";
  }
  return "pending";
}

export function createIdleSnapshot(steps: WorkflowStep[]): PipelineRunSnapshot {
  const stepStates: Record<string, PipelineStepState> = {};
  for (const step of steps || []) {
    if (!step?.id) continue;
    stepStates[step.id] = {
      stepId: step.id,
      status: "pending",
    };
  }
  return {
    status: "idle",
    steps: stepStates,
  };
}

/**
 * Derive per-step bubble statuses from a persisted WorkflowRun record.
 */
export function deriveStepStatesFromRun(
  steps: WorkflowStep[],
  run: any
): PipelineRunSnapshot {
  const base = createIdleSnapshot(steps);
  if (!run || typeof run !== "object") {
    return base;
  }

  const logs = Array.isArray(run.logs) ? run.logs : [];
  const latestLogByStep = new Map<string, any>();
  let systemError: string | undefined;

  for (const log of logs) {
    if (!log || typeof log !== "object") continue;
    if (log.stepId === "SYSTEM" && log.status === "error" && log.error) {
      systemError = String(log.error);
      continue;
    }
    if (log.stepId) {
      latestLogByStep.set(log.stepId, log);
    }
  }

  const runStatus: PipelineRunSnapshot["status"] =
    run.status === "running" ||
    run.status === "waiting_approval" ||
    run.status === "completed" ||
    run.status === "failed"
      ? run.status
      : "idle";

  const pending = run.pendingApproval && typeof run.pendingApproval === "object" ? run.pendingApproval : null;
  let firstError: string | undefined = systemError;
  for (const step of steps || []) {
    if (!step?.id) continue;
    const log = latestLogByStep.get(step.id);
    const isPendingHere = runStatus === "waiting_approval" && pending?.stepId === step.id;
    if (!log) {
      if (isPendingHere) {
        base.steps[step.id] = {
          stepId: step.id,
          status: "waiting_approval",
          approvalGroup: pending.group ? String(pending.group) : undefined,
          approvalTitle: pending.title ? String(pending.title) : undefined,
          approvalMessage: pending.message ? String(pending.message) : undefined,
          expiresAt: pending.expiresAt ? String(pending.expiresAt) : undefined,
          timestamp: pending.requestedAt ? String(pending.requestedAt) : undefined,
        };
      } else {
        base.steps[step.id] = {
          stepId: step.id,
          status: runStatus === "failed" ? "skipped" : "pending",
        };
      }
      continue;
    }

    const mappedStatus: PipelineStepStatus =
      isPendingHere || log.status === "waiting_approval"
        ? "waiting_approval"
        : log.status === "error"
          ? "failed"
          : "success";
    if (mappedStatus === "failed" && !firstError && log.error) {
      firstError = String(log.error);
    }

    base.steps[step.id] = {
      stepId: step.id,
      status: mappedStatus,
      latencyMs: typeof log.latencyMs === "number" ? log.latencyMs : undefined,
      error: log.error ? String(log.error) : undefined,
      timestamp: log.timestamp ? String(log.timestamp) : undefined,
      responsePreview: log.response !== undefined ? log.response : undefined,
      ...(mappedStatus === "waiting_approval"
        ? {
            approvalGroup: pending?.group || log.request?.group,
            approvalTitle: pending?.title || log.request?.title,
            approvalMessage: pending?.message || log.request?.message,
            expiresAt: pending?.expiresAt || log.request?.expiresAt,
          }
        : {}),
    };
  }

  return {
    runId: run.id ? String(run.id) : undefined,
    status: runStatus,
    startTime: run.startTime ? String(run.startTime) : undefined,
    endTime: run.endTime ? String(run.endTime) : undefined,
    error: firstError,
    steps: base.steps,
  };
}

export interface PipelineLiveEvent {
  type?: string;
  runId?: string;
  timestamp?: string;
  data?: any;
}

/**
 * Pure reducer applying a workflow SSE event onto the current PipelineRunSnapshot.
 */
export function applyLiveEventToStates(
  steps: WorkflowStep[],
  prev: PipelineRunSnapshot,
  event: PipelineLiveEvent
): PipelineRunSnapshot {
  const eventType = event?.type;
  const data = event?.data || {};
  const ts = data.timestamp || event?.timestamp;

  if (eventType === "workflow_start") {
    const reset = createIdleSnapshot(steps);
    return {
      runId: data.runId || event.runId || prev.runId,
      status: "running",
      startTime: data.startTime || ts || new Date().toISOString(),
      steps: reset.steps,
    };
  }

  const nextSteps: Record<string, PipelineStepState> = { ...prev.steps };
  for (const step of steps || []) {
    if (step?.id && !nextSteps[step.id]) {
      nextSteps[step.id] = { stepId: step.id, status: "pending" };
    }
  }

  if (eventType === "step_start") {
    const stepId = data.stepId;
    if (stepId) {
      nextSteps[stepId] = {
        ...(nextSteps[stepId] || { stepId }),
        stepId,
        status: "running",
        error: undefined,
        timestamp: ts,
      };
    }
    return {
      ...prev,
      runId: event.runId || prev.runId,
      status: "running",
      steps: nextSteps,
    };
  }

  if (eventType === "approval_required") {
    const stepId = data.stepId;
    if (stepId) {
      const existing = nextSteps[stepId] || { stepId, status: "pending" as const };
      nextSteps[stepId] = {
        ...existing,
        stepId,
        status: "waiting_approval",
        approvalGroup: data.group ? String(data.group) : existing.approvalGroup,
        approvalTitle: data.title ? String(data.title) : existing.approvalTitle,
        approvalMessage: data.message ? String(data.message) : existing.approvalMessage,
        expiresAt: data.expiresAt ? String(data.expiresAt) : existing.expiresAt,
        error: undefined,
        timestamp: data.requestedAt || ts || existing.timestamp,
      };
    }
    return {
      ...prev,
      runId: data.runId || event.runId || prev.runId,
      status: "waiting_approval",
      steps: nextSteps,
    };
  }

  if (eventType === "approval_resolved") {
    const stepId = data.stepId;
    if (stepId && data.decision === "approved") {
      const existing = nextSteps[stepId] || { stepId, status: "pending" as const };
      nextSteps[stepId] = {
        ...existing,
        stepId,
        status: "success",
        timestamp: ts || existing.timestamp,
      };
    }
    return {
      ...prev,
      runId: data.runId || event.runId || prev.runId,
      status: data.decision === "approved" ? "running" : prev.status,
      steps: nextSteps,
    };
  }

  if (eventType === "step_complete") {
    const stepId = data.stepId;
    if (stepId) {
      const existing = nextSteps[stepId] || { stepId, status: "pending" as const };
      nextSteps[stepId] = {
        ...existing,
        stepId,
        status: "success",
        latencyMs: typeof data.latencyMs === "number" ? data.latencyMs : existing.latencyMs,
        error: undefined,
        timestamp: ts || existing.timestamp,
        responsePreview: data.response !== undefined ? data.response : existing.responsePreview,
      };
    }
    return {
      ...prev,
      runId: event.runId || prev.runId,
      steps: nextSteps,
    };
  }

  if (eventType === "step_failed") {
    const stepId = data.stepId;
    const errMsg = data.error ? String(data.error) : "Step failed";
    if (stepId) {
      const existing = nextSteps[stepId] || { stepId, status: "pending" as const };
      nextSteps[stepId] = {
        ...existing,
        stepId,
        status: "failed",
        error: errMsg,
        timestamp: ts || existing.timestamp,
      };
    }
    return {
      ...prev,
      runId: event.runId || prev.runId,
      error: prev.error || errMsg,
      steps: nextSteps,
    };
  }

  if (eventType === "workflow_failed") {
    for (const [id, st] of Object.entries(nextSteps)) {
      if (st.status === "pending" || st.status === "running") {
        nextSteps[id] = { ...st, status: "skipped" };
      }
    }
    return {
      ...prev,
      runId: data.runId || event.runId || prev.runId,
      status: "failed",
      endTime: data.endTime || ts,
      error: data.error ? String(data.error) : prev.error,
      steps: nextSteps,
    };
  }

  if (eventType === "workflow_complete") {
    return {
      ...prev,
      runId: data.runId || event.runId || prev.runId,
      status: "completed",
      endTime: data.endTime || ts,
      error: undefined,
      steps: nextSteps,
    };
  }

  return prev;
}
