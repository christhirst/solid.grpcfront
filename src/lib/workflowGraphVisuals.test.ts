import { describe, expect, it } from "bun:test";
import { isExternalStepType, type WorkflowStep } from "./stepCategories";
import {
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
});
