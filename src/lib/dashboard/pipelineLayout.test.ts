import { describe, expect, it } from "bun:test";
import type { WorkflowStep } from "~/lib/stepCategories";
import {
  applyLiveEventToStates,
  buildEdgePath,
  computePipelineLayout,
  createIdleSnapshot,
  deriveStepStatesFromRun,
  formatLatency,
  getEdgeVisualState,
  getPipelineStepIcon,
  inferPipelineEdges,
} from "./pipelineLayout";

function step(id: string, type: WorkflowStep["type"] = "rest", sourceStepIds?: string[]): WorkflowStep {
  return { id, type, sourceStepIds };
}

describe("pipelineLayout", () => {
  it("falls back to sequential edges when no sourceStepIds or template dependencies exist", () => {
    const steps = [step("fetch", "rest"), step("transform", "transform"), step("save", "database")];
    const { edges, isLinearFallback } = inferPipelineEdges(steps);

    expect(isLinearFallback).toBe(true);
    expect(edges).toEqual([
      { id: "fetch->transform", sourceId: "fetch", targetId: "transform" },
      { id: "transform->save", sourceId: "transform", targetId: "save" },
    ]);
  });

  it("infers edges from steps.<id> template references when sourceStepIds are absent", () => {
    const steps: WorkflowStep[] = [
      { id: "fetch_user", type: "rest", restUrl: "https://api.example.com/user" },
      { id: "lookup_orders", type: "rest", restUrl: "https://api.example.com/{{ steps.fetch_user.response.id }}" },
    ];
    const { edges, isLinearFallback } = inferPipelineEdges(steps);

    expect(isLinearFallback).toBe(false);
    expect(edges).toEqual([
      { id: "fetch_user->lookup_orders", sourceId: "fetch_user", targetId: "lookup_orders" },
    ]);
  });

  it("lays out fan-out / fan-in diamond DAGs across layers with centered lanes", () => {
    const steps = [
      step("start", "rest"),
      step("branch_a", "grpc", ["start"]),
      step("branch_b", "database", ["start"]),
      step("merge", "transform", ["branch_a", "branch_b"]),
    ];

    const hLayout = computePipelineLayout(steps, "horizontal");
    expect(hLayout.isLinearFallback).toBe(false);
    expect(hLayout.edges.length).toBe(4);

    const byId = new Map(hLayout.nodes.map((n) => [n.id, n]));
    expect(byId.get("start")?.layer).toBe(0);
    expect(byId.get("branch_a")?.layer).toBe(1);
    expect(byId.get("branch_b")?.layer).toBe(1);
    expect(byId.get("merge")?.layer).toBe(2);

    // Layer 0 and Layer 2 (1 node each) should be centered mid-way between branch_a and branch_b.
    const yA = byId.get("branch_a")!.y;
    const yB = byId.get("branch_b")!.y;
    expect(yB).toBeGreaterThan(yA);
    expect(byId.get("start")!.y).toBe((yA + yB) / 2);
    expect(byId.get("merge")!.y).toBe((yA + yB) / 2);

    const vLayout = computePipelineLayout(steps, "vertical");
    const vById = new Map(vLayout.nodes.map((n) => [n.id, n]));
    expect(vById.get("start")!.y).toBeLessThan(vById.get("branch_a")!.y);
    expect(vById.get("branch_a")!.y).toBe(vById.get("branch_b")!.y);
    expect(vById.get("branch_a")!.x).toBeLessThan(vById.get("branch_b")!.x);
    expect(vById.get("merge")!.x).toBe((vById.get("branch_a")!.x + vById.get("branch_b")!.x) / 2);
  });

  it("handles cycles without infinite loops", () => {
    const steps = [step("a", "rest", ["b"]), step("b", "transform", ["a"])];
    const layout = computePipelineLayout(steps, "horizontal");
    expect(layout.nodes.length).toBe(2);
    expect(layout.edges.length).toBe(2);
  });

  it("generates valid SVG edge paths in horizontal and vertical modes", () => {
    const hPath = buildEdgePath({ x: 76, y: 56 }, { x: 228, y: 56 }, "horizontal", 26);
    expect(hPath.startsWith("M 106 56 C ")).toBe(true);
    expect(hPath.endsWith("194 56")).toBe(true);

    const vPath = buildEdgePath({ x: 88, y: 56 }, { x: 88, y: 200 }, "vertical", 26);
    expect(vPath.startsWith("M 88 116 C ")).toBe(true);
    expect(vPath.endsWith("88 166")).toBe(true);
  });

  it("derives success, failed, and skipped states from WorkflowRun records", () => {
    const steps = [step("s1", "rest"), step("s2", "transform", ["s1"]), step("s3", "table", ["s2"])];
    const snap = deriveStepStatesFromRun(steps, {
      id: "workflow_run:r1",
      status: "failed",
      startTime: "2026-01-01T00:00:00.000Z",
      endTime: "2026-01-01T00:00:01.000Z",
      logs: [
        { stepId: "s1", status: "success", latencyMs: 18, response: { ok: true } },
        { stepId: "s2", status: "error", latencyMs: 42, error: "JSONata error" },
      ],
    });

    expect(snap.status).toBe("failed");
    expect(snap.error).toBe("JSONata error");
    expect(snap.steps.s1.status).toBe("success");
    expect(snap.steps.s1.latencyMs).toBe(18);
    expect(snap.steps.s2.status).toBe("failed");
    expect(snap.steps.s2.error).toBe("JSONata error");
    expect(snap.steps.s3.status).toBe("skipped");
  });

  it("transitions step states accurately across live SSE events", () => {
    const steps = [step("s1", "rest"), step("s2", "grpc", ["s1"]), step("s3", "table", ["s2"])];
    let state = createIdleSnapshot(steps);

    state = applyLiveEventToStates(steps, state, {
      type: "workflow_start",
      runId: "run-1",
      data: { startTime: "2026-01-01T00:00:00Z" },
    });
    expect(state.status).toBe("running");
    expect(state.steps.s1.status).toBe("pending");

    state = applyLiveEventToStates(steps, state, {
      type: "step_start",
      data: { stepId: "s1" },
    });
    expect(state.steps.s1.status).toBe("running");
    expect(getEdgeVisualState(state.steps.s1.status, state.steps.s2.status)).toBe("running");

    state = applyLiveEventToStates(steps, state, {
      type: "step_complete",
      data: { stepId: "s1", latencyMs: 25, response: { items: [1] } },
    });
    expect(state.steps.s1.status).toBe("success");
    expect(state.steps.s1.latencyMs).toBe(25);

    state = applyLiveEventToStates(steps, state, {
      type: "step_start",
      data: { stepId: "s2" },
    });
    state = applyLiveEventToStates(steps, state, {
      type: "step_failed",
      data: { stepId: "s2", error: "UNAVAILABLE" },
    });
    expect(state.steps.s2.status).toBe("failed");
    expect(getEdgeVisualState(state.steps.s1.status, state.steps.s2.status)).toBe("failed");

    state = applyLiveEventToStates(steps, state, {
      type: "workflow_failed",
      data: { error: "UNAVAILABLE", endTime: "2026-01-01T00:00:02Z" },
    });
    expect(state.status).toBe("failed");
    expect(state.steps.s3.status).toBe("skipped");
    expect(getEdgeVisualState(state.steps.s2.status, state.steps.s3.status)).toBe("failed");
  });

  it("formats latency strings and step icons cleanly", () => {
    expect(formatLatency(undefined)).toBe("");
    expect(formatLatency(0.4)).toBe("<1ms");
    expect(formatLatency(42)).toBe("42ms");
    expect(formatLatency(1500)).toBe("1.5s");
    expect(formatLatency(12400)).toBe("12s");
    expect(getPipelineStepIcon("grpc")).toBe("⚡");
    expect(getPipelineStepIcon("database")).toBe("🗄️");
    expect(getPipelineStepIcon("table")).toBe("📊");
    expect(getPipelineStepIcon("approval")).toBe("✅");
  });

  it("derives waiting_approval state from paused runs and handles approval_required SSE events", () => {
    const steps = [step("fetch", "rest"), step("gate", "approval", ["fetch"]), step("deploy", "grpc", ["gate"])];
    const snap = deriveStepStatesFromRun(steps, {
      id: "workflow_run:r_wait",
      status: "waiting_approval",
      startTime: "2026-12-04T10:00:00.000Z",
      pendingApproval: {
        stepId: "gate",
        group: "ops.approvers",
        title: "Confirm Prod Deploy",
        requestedAt: "2026-12-04T10:00:05.000Z",
      },
      logs: [
        { stepId: "fetch", status: "success", latencyMs: 12 },
        { stepId: "gate", status: "waiting_approval", request: { group: "ops.approvers" } },
      ],
    });

    expect(snap.status).toBe("waiting_approval");
    expect(snap.steps.fetch.status).toBe("success");
    expect(snap.steps.gate.status).toBe("waiting_approval");
    expect(snap.steps.gate.approvalGroup).toBe("ops.approvers");
    expect(snap.steps.deploy.status).toBe("pending");
    expect(getEdgeVisualState(snap.steps.fetch.status, snap.steps.gate.status)).toBe("waiting_approval");

    let live = createIdleSnapshot(steps);
    live = applyLiveEventToStates(steps, live, {
      type: "approval_required",
      runId: "workflow_run:r_wait",
      data: { stepId: "gate", group: "ops.approvers", title: "Confirm Prod Deploy" },
    });
    expect(live.status).toBe("waiting_approval");
    expect(live.steps.gate.status).toBe("waiting_approval");
    expect(live.steps.gate.approvalGroup).toBe("ops.approvers");

    live = applyLiveEventToStates(steps, live, {
      type: "step_complete",
      data: { stepId: "gate", latencyMs: 5000 },
    });
    expect(live.steps.gate.status).toBe("success");
  });
});
