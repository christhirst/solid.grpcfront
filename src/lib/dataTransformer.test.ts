import { describe, expect, it } from "bun:test";
import {
  collectLoopBodyStepIds,
  detectArrayPaths,
  evaluateFilterRule,
  executeVisualTransform,
  extractItemFields,
  generateEquivalentJsonata,
  mergeTransformSources,
  resolveInputArray,
} from "./dataTransformer";
import type { WorkflowStep } from "./stepCategories";

const SAMPLE_WORKFLOWS_RESPONSE = {
  workflows: [
    { id: "wf_1", name: "Has Doc", description: "Production billing flow", owner: "alice", score: 10, tags: ["prod"] },
    { id: "wf_2", name: "Empty String", description: "", owner: "bob", score: 5, tags: ["dev"] },
    { id: "wf_3", name: "Missing Field", owner: "alice", score: 25, tags: [] },
    { id: "wf_4", name: "Whitespace", description: "   ", owner: "carol", score: 1, tags: ["staging"] },
    { id: "wf_5", name: "Explicit Null", description: null, owner: "bob", score: 15, tags: ["prod", "v2"] },
  ],
};

describe("dataTransformer", () => {
  it("detects array paths and auto-unwraps single array wrapper objects", () => {
    const detected = detectArrayPaths(SAMPLE_WORKFLOWS_RESPONSE);
    expect(detected).toHaveLength(1);
    expect(detected[0].path).toBe("workflows");
    expect(detected[0].count).toBe(5);
    expect(detected[0].sampleFields).toContain("description");

    const autoResolved = resolveInputArray(SAMPLE_WORKFLOWS_RESPONSE);
    expect(autoResolved.resolvedPath).toBe("workflows");
    expect(autoResolved.items).toHaveLength(5);

    const fields = extractItemFields(autoResolved.items);
    expect(fields).toContain("id");
    expect(fields).toContain("description");
  });

  it("filters empty/null fields cleanly with is_empty, is_null, equals, and ANY/ALL logic", () => {
    // 1. Single is_empty rule matches null, missing/undefined, "", and whitespace
    const emptyRes = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      filters: [{ id: "f1", field: "description", operator: "is_empty" }],
    });
    expect(emptyRes.totalInputItems).toBe(5);
    expect(emptyRes.matchedCount).toBe(4);
    expect(Array.isArray(emptyRes.output)).toBe(true);
    expect(emptyRes.output.map((w: any) => w.id)).toEqual(["wf_2", "wf_3", "wf_4", "wf_5"]);

    // 2. Explicit OR: description is_null OR description equals ""
    const orRes = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      filterLogic: "any",
      filters: [
        { id: "f1", field: "description", operator: "is_null" },
        { id: "f2", field: "description", operator: "equals", value: "" },
      ],
    });
    expect(orRes.output.map((w: any) => w.id)).toEqual(["wf_2", "wf_3", "wf_5"]);

    // 3. AND logic across owner & contains
    const andRes = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      filterLogic: "all",
      filters: [
        { id: "f1", field: "owner", operator: "equals", value: "BOB" },
        { id: "f2", field: "tags", operator: "contains", value: "prod" },
      ],
    });
    expect(andRes.output.map((w: any) => w.id)).toEqual(["wf_5"]);
  });

  it("always returns an array for 0, 1, or N matched items unless another outputMode is chosen", () => {
    const zeroMatch = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      filters: [{ id: "f1", field: "id", operator: "equals", value: "does_not_exist" }],
    });
    expect(zeroMatch.output).toEqual([]);

    const oneMatch = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      filters: [{ id: "f1", field: "id", operator: "equals", value: "wf_1" }],
    });
    expect(Array.isArray(oneMatch.output)).toBe(true);
    expect(oneMatch.output).toHaveLength(1);
    expect(oneMatch.output[0].id).toBe("wf_1");

    const countOut = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      filters: [{ id: "f1", field: "description", operator: "is_not_empty" }],
      outputMode: "count",
    });
    expect(countOut.output).toEqual({ count: 1, total: 5 });

    const firstOut = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      sortBy: "score",
      sortDir: "desc",
      outputMode: "first",
    });
    expect(firstOut.output.id).toBe("wf_3");

    const wrappedOut = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      pluckField: "id",
      limit: 2,
      outputMode: "wrap_object",
      wrapKey: "ids",
    });
    expect(wrappedOut.output).toEqual({ ids: ["wf_1", "wf_2"] });
  });

  it("supports regex, numeric comparisons, starts/ends_with, in/not_in, sort, dedupe, and field mapping", () => {
    expect(evaluateFilterRule({ name: "alpha-test" }, { id: "1", field: "name", operator: "starts_with", value: "ALPHA" })).toBe(true);
    expect(evaluateFilterRule({ name: "alpha-test" }, { id: "1", field: "name", operator: "ends_with", value: "test" })).toBe(true);
    expect(evaluateFilterRule({ code: "ERR_404" }, { id: "1", field: "code", operator: "regex", value: "^err_\\d+$" })).toBe(true);
    expect(evaluateFilterRule({ code: "ERR_404" }, { id: "1", field: "code", operator: "regex", value: "[invalid(" })).toBe(false);
    expect(evaluateFilterRule({ score: 15 }, { id: "1", field: "score", operator: "gte", value: "15" })).toBe(true);
    expect(evaluateFilterRule({ role: "admin" }, { id: "1", field: "role", operator: "in", value: "creator, admin" })).toBe(true);
    expect(evaluateFilterRule({ role: "viewer" }, { id: "1", field: "role", operator: "not_in", value: "admin, creator" })).toBe(true);

    const transformed = executeVisualTransform(SAMPLE_WORKFLOWS_RESPONSE, {
      dedupeBy: "owner",
      sortBy: "score",
      sortDir: "desc",
      mapFields: [
        { id: "m1", targetKey: "wfId", sourcePath: "id" },
        { id: "m2", targetKey: "owner", sourcePath: "owner" },
      ],
    });
    expect(transformed.output).toEqual([
      { wfId: "wf_1", owner: "alice" },
      { wfId: "wf_2", owner: "bob" },
      { wfId: "wf_4", owner: "carol" },
    ]);
  });

  it("merges multi-source inputs using concat, merge_object, and keyed strategies", () => {
    const sources = [
      { stepId: "s1", data: { a: 1, nested: { x: true } } },
      { stepId: "s2", data: { b: 2, nested: { y: false } } },
    ];
    expect(mergeTransformSources(sources, "merge_object")).toEqual({
      a: 1,
      b: 2,
      nested: { x: true, y: false },
    });
    expect(mergeTransformSources(sources, "keyed")).toEqual({
      s1: { a: 1, nested: { x: true } },
      s2: { b: 2, nested: { y: false } },
    });
    expect(
      mergeTransformSources(
        [
          { stepId: "s1", data: [1, 2] },
          { stepId: "s2", data: [3] },
        ],
        "concat"
      )
    ).toEqual([1, 2, 3]);
  });

  it("generates array-safe equivalent JSONata and collects loop body steps excluding targets & runAfterLoop", () => {
    const jsonataExpr = generateEquivalentJsonata({
      inputPath: "workflows",
      filterLogic: "all",
      filters: [{ id: "f1", field: "description", operator: "is_empty" }],
      outputMode: "array",
    });
    expect(jsonataExpr).toContain("source.workflows");
    expect(jsonataExpr.startsWith("[") && jsonataExpr.endsWith("]")).toBe(true);

    const steps: WorkflowStep[] = [
      { id: "list", type: "grpc" },
      { id: "filter", type: "transform", sourceStepIds: ["list"] },
      { id: "loop_1", type: "loop", sourceStepIds: ["filter"] },
      { id: "del", type: "grpc", category: "transform", sourceStepIds: ["loop_1"] },
      { id: "audit", type: "rest", category: "transform", sourceStepIds: ["del"] },
      { id: "summary", type: "transform", sourceStepIds: ["del"], runAfterLoop: true },
      { id: "tbl", type: "table", sourceStepIds: ["del"] },
    ];

    expect(collectLoopBodyStepIds("loop_1", steps)).toEqual(["del", "audit"]);
  });
});
