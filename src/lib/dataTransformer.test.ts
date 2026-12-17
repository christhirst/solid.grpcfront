import { describe, expect, it } from "bun:test";
import {
  applyFieldEdits,
  applyStringOp,
  collectLoopBodyStepIds,
  detectArrayPaths,
  detectStepCycles,
  evaluateFilterRule,
  executeVisualTransform,
  extractItemFields,
  generateEquivalentJsonata,
  getDownstreamStepIds,
  hasInvalidLoopItemsPath,
  mergeTransformSources,
  resolveInputArray,
} from "./dataTransformer";
import { getStepCategory, isDualRoleStepType, type WorkflowStep } from "./stepCategories";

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

  it("applies string delete, find/replace, regex, prefix/suffix, trim_chars, and case ops immutably", () => {
    const raw = {
      workflows: [
        { id: "workflow:`134611a3-a432-44a5-901c-87d2fee92d03`", description: "", meta: { tag: "  PROD-Env  " } },
        { id: "workflow:⟨aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee⟩", description: null, meta: { tag: "  dev-env " } },
        { id: "workflow:`keep-me`", description: "documented", meta: { tag: "prod" } },
      ],
    };

    const res = executeVisualTransform(raw, {
      filters: [{ id: "f1", field: "description", operator: "is_empty" }],
      fieldEdits: [
        { id: "e1", field: "id", op: "strip_prefix", find: "workflow:" },
        { id: "e2", field: "id", op: "trim_chars", find: "`⟨⟩" },
        { id: "e3", field: "meta.tag", op: "trim" },
        { id: "e4", field: "meta.tag", op: "lowercase" },
        { id: "e5", field: "id", op: "prepend", replace: "wf_", targetField: "prefixedId" },
      ],
    });

    expect(res.matchedCount).toBe(2);
    expect(res.output[0].id).toBe("134611a3-a432-44a5-901c-87d2fee92d03");
    expect(res.output[1].id).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(res.output[0].meta.tag).toBe("prod-env");
    expect(res.output[1].meta.tag).toBe("dev-env");
    expect(res.output[0].prefixedId).toBe("wf_134611a3-a432-44a5-901c-87d2fee92d03");

    // Verify original upstream objects were not mutated
    expect(raw.workflows[0].id).toBe("workflow:`134611a3-a432-44a5-901c-87d2fee92d03`");
    expect(raw.workflows[0].meta.tag).toBe("  PROD-Env  ");
  });

  it("supports delete, replace, regex_replace, strip_suffix, uppercase, append, and primitive string arrays", () => {
    expect(applyStringOp("Workflow:abc-Workflow:", { id: "1", field: "", op: "delete", find: "workflow:" })).toBe("abc-");
    expect(applyStringOp("Workflow:abc-workflow:", { id: "2", field: "", op: "delete", find: "workflow:", caseSensitive: true })).toBe("Workflow:abc-");
    expect(applyStringOp("foo-BAR-foo", { id: "3", field: "", op: "replace", find: "foo", replace: "$1" })).toBe("$1-BAR-$1");
    expect(applyStringOp("workflow:`abc-123`", { id: "4", field: "", op: "regex_replace", find: "^workflow:[`⟨]?|[`⟩]$", replace: "" })).toBe("abc-123");
    expect(applyStringOp("report.json", { id: "5", field: "", op: "strip_suffix", find: ".json" })).toBe("report");
    expect(applyStringOp("hello", { id: "6", field: "", op: "uppercase" })).toBe("HELLO");
    expect(applyStringOp("abc", { id: "7", field: "", op: "append", replace: ".txt" })).toBe("abc.txt");
    expect(applyStringOp(null, { id: "8", field: "", op: "delete", find: "x" })).toBeNull();
    expect(applyStringOp(42, { id: "9", field: "", op: "replace", find: "4", replace: "5" })).toBe(42);

    const prim = executeVisualTransform(["workflow:`one`", "workflow:`two`"], {
      fieldEdits: [
        { id: "p1", field: "", op: "delete", find: "workflow:" },
        { id: "p2", field: "", op: "trim_chars", find: "`" },
      ],
    });
    expect(prim.output).toEqual(["one", "two"]);

    // Verify fieldEdits run before mapFields and pluckField
    const mapped = executeVisualTransform([{ id: "workflow:`xyz`" }], {
      fieldEdits: [
        { id: "m1", field: "id", op: "delete", find: "workflow:" },
        { id: "m2", field: "id", op: "delete", find: "`" },
      ],
      mapFields: [{ id: "mf1", targetKey: "clean_id", sourcePath: "id" }],
    });
    expect(mapped.output).toEqual([{ clean_id: "xyz" }]);

    // Verify applyFieldEdits leaves non-matching regex intact without throwing
    expect(applyFieldEdits({ id: "abc" }, [{ id: "badre", field: "id", op: "regex_replace", find: "[unclosed", replace: "" }])).toEqual({ id: "abc" });
  });

  it("includes fieldEdits when generating equivalent JSONata", () => {
    const expr = generateEquivalentJsonata({
      inputPath: "workflows",
      filters: [{ id: "f1", field: "description", operator: "is_empty" }],
      fieldEdits: [
        { id: "e1", field: "id", op: "strip_prefix", find: "workflow:" },
        { id: "e2", field: "id", op: "trim_chars", find: "`" },
      ],
      outputMode: "array",
    });
    expect(expr).toContain("$merge");
    expect(expr).toContain("$replace");
    expect(expr).toContain("workflow:");
  });

  it("computes downstream step IDs, detects cycles, validates loopItemsPath, and promotes connected dual-role steps", () => {
    const dag: WorkflowStep[] = [
      { id: "list", type: "grpc", category: "source", sourceStepIds: [] },
      { id: "flt", type: "transform", sourceStepIds: ["list"] },
      { id: "lp", type: "loop", sourceStepIds: ["flt"] },
      { id: "del", type: "grpc", category: "source", sourceStepIds: ["lp"] },
    ];
    expect(detectStepCycles(dag)).toEqual([]);
    expect(Array.from(getDownstreamStepIds("lp", dag))).toEqual(["del"]);
    expect(Array.from(getDownstreamStepIds("list", dag)).sort()).toEqual(["del", "flt", "lp"]);

    // Dual-role gRPC step with upstream source auto-promotes from "source" to "transform"
    expect(isDualRoleStepType("grpc")).toBe(true);
    expect(isDualRoleStepType("loop")).toBe(false);
    expect(isDualRoleStepType("table")).toBe(false);
    expect(getStepCategory("grpc", "source", ["lp"])).toBe("transform");
    expect(getStepCategory("grpc", "source", [])).toBe("source");

    // 2-step cycle (like loop <-> delete)
    const cyclic: WorkflowStep[] = [
      { id: "list", type: "grpc", sourceStepIds: [] },
      { id: "flt", type: "transform", sourceStepIds: ["list"] },
      { id: "lp", type: "loop", sourceStepIds: ["flt", "del"] },
      { id: "del", type: "grpc", sourceStepIds: ["lp"] },
    ];
    const cycles = detectStepCycles(cyclic);
    expect(cycles.length).toBe(1);
    expect(cycles[0]).toContain("lp");
    expect(cycles[0]).toContain("del");

    // Self-loop cycle
    expect(detectStepCycles([{ id: "self", type: "transform", sourceStepIds: ["self"] }])).toEqual([["self", "self"]]);

    // Invalid loopItemsPath detection
    expect(hasInvalidLoopItemsPath("{{ item.id }}")).toBe(true);
    expect(hasInvalidLoopItemsPath("{{ $item }}")).toBe(true);
    expect(hasInvalidLoopItemsPath("{{ loop.index }}")).toBe(true);
    expect(hasInvalidLoopItemsPath("{{ wf.id }}", "wf")).toBe(true);
    expect(hasInvalidLoopItemsPath("workflows")).toBe(false);
    expect(hasInvalidLoopItemsPath("")).toBe(false);
  });

  it("merges parallel Join branches with keyed aliases, array tuple, and zip_by_key left/inner joins", () => {
    const branchA = [
      { id: "u1", name: "Alice" },
      { id: "u2", name: "Bob" },
    ];
    const branchB = [{ id: "u1", role: "admin", active: true }];

    expect(
      mergeTransformSources(
        [
          { stepId: "step_grpc", data: branchA },
          { stepId: "step_http", data: branchB },
        ],
        "keyed",
        { branchAliases: { step_grpc: "users", step_http: "roles" } }
      )
    ).toEqual({ users: branchA, roles: branchB });

    expect(
      mergeTransformSources(
        [
          { stepId: "a", data: { ok: 1 } },
          { stepId: "b", data: { ok: 2 } },
        ],
        "array"
      )
    ).toEqual([{ ok: 1 }, { ok: 2 }]);

    expect(
      mergeTransformSources(
        [
          { stepId: "a", data: branchA },
          { stepId: "b", data: branchB },
        ],
        "zip_by_key",
        { joinKeyField: "id", joinMode: "left" }
      )
    ).toEqual([
      { id: "u1", name: "Alice", role: "admin", active: true },
      { id: "u2", name: "Bob" },
    ]);

    expect(
      mergeTransformSources(
        [
          { stepId: "a", data: branchA },
          { stepId: "b", data: branchB },
        ],
        "zip_by_key",
        { joinKeyField: "id", joinMode: "inner" }
      )
    ).toEqual([{ id: "u1", name: "Alice", role: "admin", active: true }]);
  });
});
