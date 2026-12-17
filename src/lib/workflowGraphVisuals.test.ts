import { describe, expect, it } from "bun:test";
import { isExternalStepType, type WorkflowStep } from "./stepCategories";
import {
  LIGHT_EDGE_PALETTE,
  analyzeWorkflowGraphTopology,
  describeGraphEdge,
  getStepVisualTheme,
  summarizeStepForNode,
} from "./workflowGraphVisuals";

describe("workflowGraphVisuals & external step classification", () => {
  it("classifies external outbound step types accurately for Dry Run toggle", () => {
    const externalTypes = [
      undefined,
      "grpc",
      "grpc_stream",
      "rest",
      "rest_stream",
      "database",
      "surreal_live",
      "s3",
      "authz",
      "oauth_token",
    ];
    for (const t of externalTypes) {
      expect(isExternalStepType(t)).toBe(true);
    }

    const internalTypes = [
      "transform",
      "text_transform",
      "loop",
      "approval",
      "table",
      "chart",
      "infographic",
    ];
    for (const t of internalTypes) {
      expect(isExternalStepType(t)).toBe(false);
    }
  });

  it("assigns distinct visual archetypes and themes for loop, transform, external protocols, and targets", () => {
    expect(getStepVisualTheme("loop").archetype).toBe("loop");
    expect(getStepVisualTheme("loop").accentHex).toBe("#f59e0b");

    expect(getStepVisualTheme("transform").archetype).toBe("transform");
    expect(getStepVisualTheme("transform").accentHex).toBe("#a855f7");

    expect(getStepVisualTheme("grpc").accentHex).toBe("#3b82f6");
    expect(getStepVisualTheme("rest").accentHex).toBe("#06b6d4");
    expect(getStepVisualTheme("database").accentHex).toBe("#14b8a6");
    expect(getStepVisualTheme("s3").accentHex).toBe("#f97316");
    expect(getStepVisualTheme("table").archetype).toBe("target");
  });

  it("summarizes Loop, Transform, gRPC, HTTP, SurrealDB, and S3 nodes cleanly", () => {
    const loopSummary = summarizeStepForNode({
      id: "lp",
      type: "loop",
      loopItemVar: "wf",
      loopMaxIterations: 200,
      loopOnError: "stop",
    });
    expect(loopSummary.pills).toContain("{{ wf }}");
    expect(loopSummary.pills).toContain("max 200");

    const tfSummary = summarizeStepForNode({
      id: "tf",
      type: "transform",
      transformMode: "visual",
      transformFilters: [{ id: "1", field: "description", operator: "is_empty" }],
      transformFieldEdits: [{ id: "2", field: "id", op: "strip_prefix", find: "workflow:" }],
      transformLimit: 10,
    });
    expect(tfSummary.pills).toContain("1 filter");
    expect(tfSummary.pills).toContain("1 text edit");
    expect(tfSummary.pills).toContain("limit 10");

    const grpcSummary = summarizeStepForNode(
      {
        id: "del",
        type: "grpc",
        serviceName: "solid.v1.WorkflowService",
        methodName: "DeleteWorkflow",
        direction: "write",
      },
      "solid-api"
    );
    expect(grpcSummary.headline).toBe("WorkflowService.DeleteWorkflow");
    expect(grpcSummary.subtitle).toContain("solid-api");
    expect(grpcSummary.pills).toContain("📤 Write");
  });

  it("annotates graph edges for Loop -> gRPC (Dry Run), HTTP, SurrealDB, and S3 connections", () => {
    const loopStep: WorkflowStep = { id: "lp", type: "loop" };
    const grpcDry: WorkflowStep = { id: "del", type: "grpc", dryRun: true };
    const restStep: WorkflowStep = { id: "http", type: "rest" };
    const dbStep: WorkflowStep = { id: "db", type: "database" };
    const s3Step: WorkflowStep = { id: "s3", type: "s3" };
    const tfStep: WorkflowStep = { id: "tf", type: "transform" };

    const loopToGrpc = describeGraphEdge(loopStep, grpcDry);
    expect(loopToGrpc.isLoopEdge).toBe(true);
    expect(loopToGrpc.isDryRunTarget).toBe(true);
    expect(loopToGrpc.dashed).toBe(true);
    expect(loopToGrpc.label).toContain("For Each");
    expect(loopToGrpc.label).toContain("gRPC");
    expect(loopToGrpc.label).toContain("🧪");

    expect(describeGraphEdge(tfStep, restStep).label).toContain("HTTP");
    expect(describeGraphEdge(tfStep, dbStep).label).toContain("SurrealDB");
    expect(describeGraphEdge(tfStep, s3Step).label).toContain("S3");
  });

  it("assigns distinct branch-coherent light colors for Parallel Start -> Join (Pattern 1) and Fork -> Parallel -> Join (Pattern 2)", () => {
    // Pattern 1: gRPC (green) -> Transformer (green) -> Join, parallel HTTP (sky) -> Join -> Table (amber)
    const pattern1: WorkflowStep[] = [
      { id: "grpc_1", type: "grpc", sourceStepIds: [] },
      { id: "http_1", type: "rest", sourceStepIds: [] },
      { id: "tf_1", type: "transform", sourceStepIds: ["grpc_1"] },
      { id: "join_1", type: "join", sourceStepIds: ["tf_1", "http_1"], mergeStrategy: "keyed" },
      { id: "tbl_1", type: "table", sourceStepIds: ["join_1"] },
    ];
    const topo1 = analyzeWorkflowGraphTopology(pattern1);
    expect(topo1.joinStepIds.has("join_1")).toBe(true);
    expect(topo1.edges["grpc_1->tf_1"].color).toBe(LIGHT_EDGE_PALETTE[0]);
    expect(topo1.edges["tf_1->join_1"].color).toBe(LIGHT_EDGE_PALETTE[0]); // stays light green along branch 1
    expect(topo1.edges["http_1->join_1"].color).toBe(LIGHT_EDGE_PALETTE[1]); // distinct light sky for branch 2
    expect(topo1.edges["join_1->tbl_1"].color).toBe(LIGHT_EDGE_PALETTE[2]); // fresh light color after Join

    // Pattern 2: Start -> Fork to DB + gRPC -> Join
    const pattern2: WorkflowStep[] = [
      { id: "start_1", type: "grpc", sourceStepIds: [] },
      { id: "db_1", type: "database", sourceStepIds: ["start_1"] },
      { id: "grpc_2", type: "grpc", sourceStepIds: ["start_1"] },
      { id: "join_2", type: "join", sourceStepIds: ["db_1", "grpc_2"] },
    ];
    const topo2 = analyzeWorkflowGraphTopology(pattern2);
    expect(topo2.forkStepIds.has("start_1")).toBe(true);
    expect(topo2.joinStepIds.has("join_2")).toBe(true);
    expect(topo2.edges["start_1->db_1"].isForkEdge).toBe(true);
    expect(topo2.edges["start_1->grpc_2"].isForkEdge).toBe(true);
    expect(topo2.edges["start_1->db_1"].color).not.toBe(topo2.edges["start_1->grpc_2"].color);
    expect(topo2.edges["db_1->join_2"].color).toBe(topo2.edges["start_1->db_1"].color);
    expect(topo2.edges["grpc_2->join_2"].color).toBe(topo2.edges["start_1->grpc_2"].color);

    const forkEdgeDesc = describeGraphEdge(pattern2[0], pattern2[1], topo2.edges["start_1->db_1"]);
    expect(forkEdgeDesc.color).toBe(topo2.edges["start_1->db_1"].color);
    expect(forkEdgeDesc.label).toContain("Branch 1");

    // Themes & summaries for join & timer
    expect(getStepVisualTheme("join").archetype).toBe("join");
    expect(getStepVisualTheme("timer").archetype).toBe("timer");
    const joinSummary = summarizeStepForNode({
      id: "join_2",
      type: "join",
      sourceStepIds: ["db_1", "grpc_2"],
      mergeStrategy: "zip_by_key",
      joinKeyField: "user_id",
      joinMode: "inner",
      joinSkipFailure: true,
    });
    expect(joinSummary.headline).toContain("user_id");
    expect(joinSummary.pills).toContain("inner");
    expect(joinSummary.pills).toContain("skip_failure");

    const timerSummary = summarizeStepForNode({
      id: "tm_1",
      type: "timer",
      timerDuration: 3,
      timerUnit: "s",
      timerPassThrough: true,
    });
    expect(timerSummary.headline).toBe("Wait 3s");
    expect(timerSummary.pills).toContain("pass-through");
  });
});
