import { describe, expect, it } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import * as loader from "@grpc/proto-loader";
import * as net from "node:net";
import protobuf from "protobufjs";
import descriptor from "protobufjs/ext/descriptor/index.js";
import { buildAccessContext } from "./groupAuth";
import {
  buildExecutionWaves,
  decideWorkflowApproval,
  emitWorkflowEvent,
  evaluatePayload,
  normalizeWorkflowChannelId,
  runWorkflowBackground,
  safeJsonParseWithEscapes,
  sweepExpiredApprovals,
  workflowStreamManager,
  type WorkflowDefinition,
  type WorkflowStep,
} from "./workflowEngine";

function createMockDb(
  initialWorkflows: Record<string, any> = {},
  initialConnections: Record<string, any> = {}
) {
  const queries: Array<{ sql: string; vars?: Record<string, any> }> = [];
  const runs = new Map<string, any>();
  const workflows = new Map<string, any>(Object.entries(initialWorkflows));
  const connections = new Map<string, any>(Object.entries(initialConnections));
  const normalizeKey = (raw: any): string => {
    const str = typeof raw === "object" && raw !== null ? String(raw) : String(raw || "");
    const stripped = str.includes(":") ? str.split(":").slice(1).join(":") : str;
    return stripped.replace(/[⟨⟩]/g, "").trim();
  };

  return {
    queries,
    runs,
    workflows,
    query: async (sql: string, vars?: Record<string, any>) => {
      queries.push({ sql, vars });
      if (sql.startsWith("CREATE $id CONTENT $data") && vars?.id) {
        const key = normalizeKey(vars.id);
        runs.set(key, { id: `workflow_run:${key}`, ...structuredClone(vars.data) });
      } else if (sql.startsWith("UPDATE $id CONTENT $data") && vars?.id) {
        const key = normalizeKey(vars.id);
        runs.set(key, { id: `workflow_run:${key}`, ...structuredClone(vars.data) });
      } else if (sql.startsWith("UPDATE $id MERGE $data") && vars?.id) {
        const key = normalizeKey(vars.id);
        const existing = runs.get(key) || {};
        runs.set(key, { ...existing, ...structuredClone(vars.data), id: `workflow_run:${key}` });
      } else if (sql.includes("FROM workflow_run WHERE status = 'waiting_approval'")) {
        const waiting = Array.from(runs.values())
          .filter((r) => r.status === "waiting_approval")
          .map((r) => structuredClone(r));
        return [waiting];
      }
      return [[]];
    },
    select: async (thing: any) => {
      const str = typeof thing === "object" && thing !== null ? String(thing) : String(thing || "");
      const key = normalizeKey(thing);
      if (str.startsWith("workflow_run:") || (!str.startsWith("workflow:") && runs.has(key))) {
        const rec = runs.get(key);
        return rec ? structuredClone(rec) : null;
      }
      if (str.startsWith("connection:") || connections.has(key)) {
        const conn = connections.get(key);
        return conn ? structuredClone(conn) : null;
      }
      if (str.startsWith("workflow:") || workflows.has(key)) {
        const wf = workflows.get(key);
        return wf ? structuredClone(wf) : null;
      }
      return [];
    },
  };
}

describe("runWorkflowBackground", () => {
  it("completes a multi-step workflow and persists terminal context without ReferenceError", async () => {
    const mockDb = createMockDb();
    const workflow: WorkflowDefinition = {
      id: "workflow:test-wf-1",
      name: "Test Multi-Step Workflow",
      direction: "read",
      protoContent: "",
      serverAddress: "localhost:50051",
      useTls: false,
      steps: [
        {
          id: "step_1",
          type: "transform",
          service: "",
          method: "",
          requestBodyTemplate: "{}",
          transformExpression: '{"items": [{"name": "alpha", "score": 10}, {"name": "beta", "score": 20}]}',
          variables: [{ name: "items", alias: "score_list", direction: "up" }],
        },
        {
          id: "step_2",
          type: "table",
          service: "",
          method: "",
          requestBodyTemplate: "{}",
          sourceStepIds: ["step_1"],
          dataPath: "items",
        },
      ],
    };

    await runWorkflowBackground(workflow, "workflow_run:run-101", { form: { env: "prod" } }, mockDb);

    const createCalls = mockDb.queries.filter((q) => q.sql.startsWith("CREATE $id CONTENT $data"));
    const mergeCalls = mockDb.queries.filter((q) => q.sql.startsWith("UPDATE $id MERGE $data"));
    const terminalUpdateCalls = mockDb.queries.filter((q) => q.sql.startsWith("UPDATE $id CONTENT $data"));

    expect(createCalls.length).toBe(1);
    expect(mergeCalls.length).toBeLessThanOrEqual(2);
    expect(terminalUpdateCalls.length).toBe(1);

    const finalData = terminalUpdateCalls[0].vars?.data;
    expect(finalData.status).toBe("completed");
    expect(finalData.endTime).toBeDefined();
    expect(finalData.context.form).toEqual({ env: "prod" });
    expect(finalData.context.steps.step_1.response).toEqual({
      items: [
        { name: "alpha", score: 10 },
        { name: "beta", score: 20 },
      ],
    });
    expect(finalData.context.variables.score_list).toEqual([
      { name: "alpha", score: 10 },
      { name: "beta", score: 20 },
    ]);
    expect(finalData.context.__stepLiteralVars).toBeUndefined();
    expect(finalData.context.__vaultRefs).toBeUndefined();
  });

  it("persists failed status and context when a step fails", async () => {
    const mockDb = createMockDb();
    const workflow: WorkflowDefinition = {
      id: "workflow:test-wf-fail",
      name: "Test Failing Workflow",
      direction: "read",
      protoContent: "",
      serverAddress: "localhost:50051",
      useTls: false,
      steps: [
        {
          id: "step_bad",
          type: "transform",
          service: "",
          method: "",
          requestBodyTemplate: "{}",
          transformExpression: "$$$invalid_jsonata(((",
        },
      ],
    };

    await runWorkflowBackground(workflow, "workflow_run:run-102", { form: { target: "test" } }, mockDb);

    const terminalUpdateCalls = mockDb.queries.filter((q) => q.sql.startsWith("UPDATE $id CONTENT $data"));
    expect(terminalUpdateCalls.length).toBe(1);

    const finalData = terminalUpdateCalls[0].vars?.data;
    expect(finalData.status).toBe("failed");
    expect(finalData.endTime).toBeDefined();
    expect(finalData.context.form).toEqual({ target: "test" });
    expect(finalData.logs.length).toBe(1);
    expect(finalData.logs[0].status).toBe("error");
  });

  it("serves cached response on cache hit for read workflows with cacheTtlSeconds", async () => {
    const mockDb1 = createMockDb();
    const workflow: WorkflowDefinition & { cacheTtlSeconds?: number } = {
      id: "workflow:test-wf-cached",
      name: "Test Cached Read Workflow",
      direction: "read",
      cacheTtlSeconds: 30,
      protoContent: "",
      serverAddress: "localhost:50051",
      useTls: false,
      steps: [
        {
          id: "step_1",
          type: "transform",
          service: "",
          method: "",
          requestBodyTemplate: "{}",
          transformExpression: '{"cachedValue": 42}',
        },
      ],
    };

    // First run populates cache
    await runWorkflowBackground(workflow, "workflow_run:run-201", { form: { key: "k1" } }, mockDb1);
    expect(mockDb1.queries.filter((q) => q.sql.startsWith("UPDATE $id CONTENT $data")).length).toBe(1);

    // Second run with same input hits cache (0 intermediate step merges, 1 terminal update, fromCache event)
    const events: any[] = [];
    const listener = (evt: any) => events.push(evt);
    workflowStreamManager.on("run:workflow_run:run-202", listener);
    const mockDb2 = createMockDb();
    try {
      await runWorkflowBackground(workflow, "workflow_run:run-202", { form: { key: "k1" } }, mockDb2);
    } finally {
      workflowStreamManager.off("run:workflow_run:run-202", listener);
    }
    expect(mockDb2.queries.filter((q) => q.sql.startsWith("UPDATE $id MERGE $data")).length).toBe(0);
    expect(events.some((e) => e.type === "workflow_complete" && e.data?.fromCache === true)).toBe(true);

    const terminalUpdates = mockDb2.queries.filter((q) => q.sql.startsWith("UPDATE $id CONTENT $data"));
    expect(terminalUpdates.length).toBe(1);
    expect(terminalUpdates[0].vars?.data.status).toBe("completed");
    expect(terminalUpdates[0].vars?.data.context.steps.step_1.response).toEqual({ cachedValue: 42 });
  });

  it("converts plain JSON objects to google.protobuf.Struct wire format and back cleanly", async () => {
    const { jsonToProtoStruct, protoStructToJson, toAuthzenGrpcRequest, fromAuthzenGrpcResponse } = await import("./authzenProto");

    const sample = {
      role: "admin",
      level: 3,
      active: true,
      noneVal: null,
      tags: ["ops", "sre"],
      nested: { department: "platform" },
    };

    const wireStruct = jsonToProtoStruct(sample);
    expect(wireStruct.fields.role).toEqual({ string_value: "admin" });
    expect(wireStruct.fields.level).toEqual({ number_value: 3 });
    expect(wireStruct.fields.active).toEqual({ bool_value: true });
    expect(wireStruct.fields.noneVal).toEqual({ null_value: 0 });
    expect(wireStruct.fields.tags).toEqual({
      list_value: { values: [{ string_value: "ops" }, { string_value: "sre" }] },
    });

    const roundTrip = protoStructToJson(wireStruct);
    expect(roundTrip).toEqual(sample);

    const grpcReq = toAuthzenGrpcRequest({
      subject: { type: "user", id: "u-123", properties: { groups: ["admins"] } },
      action: { name: "can_write" },
      resource: { type: "route", id: "r-1" },
      context: { ip: "127.0.0.1" },
    });
    expect(grpcReq.subject.properties.fields.groups.list_value.values[0].string_value).toBe("admins");
    expect(grpcReq.context.fields.ip.string_value).toBe("127.0.0.1");

    const grpcResp = fromAuthzenGrpcResponse({
      decision: true,
      context: { fields: { reason: { string_value: "matched policy" } } },
    });
    expect(grpcResp).toEqual({
      decision: true,
      context: { reason: "matched policy" },
    });
  });

  it("interpolates {{ $user.* }} variables and exposes $user in JSONata transform steps", async () => {
    const mockDb = createMockDb();
    const workflow: WorkflowDefinition = {
      id: "workflow:test-user-context",
      name: "User Context Test",
      direction: "read",
      protoContent: "",
      serverAddress: "localhost:50051",
      useTls: false,
      steps: [
        {
          id: "step_user_transform",
          type: "transform",
          service: "",
          method: "",
          requestBodyTemplate: "{}",
          transformExpression: '{"sub": $user.sub, "claimOrg": $user.oidc.claims.org, "groups": $user.userdata.groups}',
        },
      ],
    };

    const sampleUser = {
      authenticated: true,
      sub: "user-42",
      username: "alice",
      name: "Alice Smith",
      email: "alice@example.com",
      roles: ["editor"],
      groups: ["eng", "security"],
      namespace: "ns_prod",
      oidc: {
        claims: { sub: "user-42", org: "deepmind", acr: "phr" },
        header: { alg: "RS256" },
      },
      userdata: {
        id: "user-42",
        username: "alice",
        name: "Alice Smith",
        email: "alice@example.com",
        roles: ["editor"],
        groups: ["eng", "security"],
        namespace: "ns_prod",
        accessibleWorkflows: ["*"],
        accessibleDashboards: ["*"],
        accessibleDatabases: ["*"],
        accessibleConnections: ["*"],
      },
    };

    await runWorkflowBackground(
      workflow,
      "workflow_run:run-user-1",
      { form: {}, $user: sampleUser },
      mockDb
    );

    const terminalUpdates = mockDb.queries.filter((q) => q.sql.startsWith("UPDATE $id CONTENT $data"));
    expect(terminalUpdates.length).toBe(1);
    const finalData = terminalUpdates[0].vars?.data;
    expect(finalData.status).toBe("completed");
    expect(finalData.context.steps.step_user_transform.response).toEqual({
      sub: "user-42",
      claimOrg: "deepmind",
      groups: ["eng", "security"],
    });
  });

  it("enforces AuthZEN/Cerbos deny decision when authzOnDeny is 'enforce' and continues when 'continue'", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (url.includes("/access/v1/evaluation")) {
          const isAdmin = body?.subject?.properties?.role === "admin";
          return new Response(
            JSON.stringify({
              decision: isAdmin,
              context: { evaluatedBy: "authzen-mock", subjectId: body?.subject?.id },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }) as typeof fetch;

      const sampleUser = {
        authenticated: true,
        sub: "user-guest",
        username: "guest",
        name: "Guest",
        email: "guest@example.com",
        roles: ["viewer"],
        groups: ["guests"],
        namespace: "default",
        oidc: { claims: { role: "guest" } },
        userdata: {
          id: "user-guest",
          username: "guest",
          name: "Guest",
          email: "guest@example.com",
          roles: ["viewer"],
          groups: ["guests"],
          namespace: "default",
          accessibleWorkflows: [],
          accessibleDashboards: [],
          accessibleDatabases: [],
          accessibleConnections: [],
        },
      };

      // 1. Test authzOnDeny = "enforce" (default) -> workflow fails and downstream step is skipped
      const mockDbEnforce = createMockDb();
      const enforceWorkflow: WorkflowDefinition = {
        id: "workflow:test-authz-enforce",
        name: "AuthZ Enforce Workflow",
        direction: "write",
        protoContent: "",
        serverAddress: "localhost:50051",
        useTls: false,
        steps: [
          {
            id: "check_access",
            type: "authz",
            service: "",
            method: "",
            requestBodyTemplate: "{}",
            authzProvider: "authzen_rest",
            authzOnDeny: "enforce",
            restUrl: "http://pdp.local/access/v1/evaluation",
            authzSubjectType: "user",
            authzSubjectId: "{{ $user.sub }}",
            authzSubjectProperties: "{{ $user.oidc.claims }}",
            authzActionName: "delete_record",
            authzResourceType: "record",
            authzResourceId: "{{ form.record_id }}",
          },
          {
            id: "downstream_action",
            type: "transform",
            service: "",
            method: "",
            requestBodyTemplate: "{}",
            transformExpression: '{"executed": true}',
          },
        ],
      };

      await runWorkflowBackground(
        enforceWorkflow,
        "workflow_run:run-authz-enforce",
        { form: { record_id: "rec-99" }, $user: sampleUser },
        mockDbEnforce
      );

      const enforceFinal = mockDbEnforce.queries.find((q) => q.sql.startsWith("UPDATE $id CONTENT $data"))?.vars?.data;
      expect(enforceFinal.status).toBe("failed");
      expect(enforceFinal.context.steps.check_access.response.decision).toBe(false);
      expect(enforceFinal.context.steps.downstream_action).toBeUndefined();

      // 2. Test authzOnDeny = "continue" -> workflow completes and downstream step can inspect steps.check_access.response.decision
      const mockDbContinue = createMockDb();
      const continueWorkflow: WorkflowDefinition = {
        ...enforceWorkflow,
        id: "workflow:test-authz-continue",
        steps: [
          {
            ...enforceWorkflow.steps[0],
            authzOnDeny: "continue",
          },
          {
            id: "downstream_action",
            type: "transform",
            service: "",
            method: "",
            requestBodyTemplate: "{}",
            transformExpression: '{"wasAllowed": steps.check_access.response.decision, "subjectId": steps.check_access.response.context.subjectId}',
          },
        ],
      };

      await runWorkflowBackground(
        continueWorkflow,
        "workflow_run:run-authz-continue",
        { form: { record_id: "rec-99" }, $user: sampleUser },
        mockDbContinue
      );

      const continueFinal = mockDbContinue.queries.find((q) => q.sql.startsWith("UPDATE $id CONTENT $data"))?.vars?.data;
      expect(continueFinal.status).toBe("completed");
      expect(continueFinal.context.steps.check_access.response.decision).toBe(false);
      expect(continueFinal.context.steps.downstream_action.response).toEqual({
        wasAllowed: false,
        subjectId: "user-guest",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("repairs 7+ fallback_models templates with missing quote, trailing comma, or unquoted placeholders and expands list variables", async () => {
    // 1. Unclosed trailing quote + trailing commas (matching the 7-model snippet from TODO.md)
    const rawWithBrokenQuote = `{
      "model": "qwen3.8-flash",
      "fallback_models": [
        "qwen3.5-flash-2026-02-23",
        "qwen3.5-omni-flash",
        "qwen3-omni-flash-2025-12-01",
        "qwen3.5-omni-flash-2026-03-15",
        "qwen3.5-flash",
        "qwen3.6-flash-2026-04-16",
        "qwen3.6-flash
      ],
    }`;
    const parsedBroken = safeJsonParseWithEscapes(rawWithBrokenQuote);
    expect(parsedBroken.fallback_models).toHaveLength(7);
    expect(parsedBroken.fallback_models[6]).toBe("qwen3.6-flash");

    // 2. Unquoted placeholder and bracketed list expansion
    const unquotedTemplate = `{
      "model": "{{ model }}",
      "fallback_models": {{ fallback_models }}
    }`;
    const parsedUnquoted = safeJsonParseWithEscapes(unquotedTemplate);
    const models = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];
    expect(
      evaluatePayload(parsedUnquoted, {
        form: { model: "primary-m", fallback_models: models },
      })
    ).toEqual({
      model: "primary-m",
      fallback_models: models,
    });

    // 3. Array wrapper ["{{ fallback_models }}"] with list array or comma string
    const wrappedTemplate = {
      fallback_models: ["{{ fallback_models }}"],
    };
    expect(
      evaluatePayload(wrappedTemplate, {
        form: { fallback_models: models },
      })
    ).toEqual({ fallback_models: models });

    expect(
      evaluatePayload(wrappedTemplate, {
        form: { fallback_models: "m1, m2, m3, m4, m5" },
      })
    ).toEqual({ fallback_models: ["m1", "m2", "m3", "m4", "m5"] });
  });

  it("propagates step timeoutMs to REST requests and attaches ISO timestamps to run logs", async () => {
    const originalFetch = globalThis.fetch;
    let observedSignal: AbortSignal | undefined;
    let observedBody: any;
    try {
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        observedSignal = init?.signal ?? undefined;
        observedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const mockDb = createMockDb();
      const workflow: WorkflowDefinition = {
        id: "workflow:test-timeout-list",
        name: "Timeout & List Step",
        direction: "read",
        protoContent: "",
        serverAddress: "localhost:50051",
        useTls: false,
        steps: [
          {
            id: "rest_step",
            type: "rest",
            restMethod: "POST",
            restUrl: "http://example.local/api",
            timeoutMs: 120000,
            requestBodyTemplate: JSON.stringify({
              fallback_models: ["{{ fallback_models }}"],
            }),
          } as any,
        ],
      };

      await runWorkflowBackground(
        workflow,
        "workflow_run:run-timeout-list",
        { form: { fallback_models: ["m1", "m2", "m3", "m4", "m5"] } },
        mockDb
      );

      const finalData = mockDb.queries.find((q) => q.sql.startsWith("UPDATE $id CONTENT $data"))?.vars?.data;
      expect(finalData.status).toBe("completed");
      expect(observedSignal).toBeDefined();
      expect(observedBody).toEqual({ fallback_models: ["m1", "m2", "m3", "m4", "m5"] });
      expect(typeof finalData.logs[0].timestamp).toBe("string");
      expect(Number.isNaN(Date.parse(finalData.logs[0].timestamp))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("executes independent read steps in parallel waves while keeping logs deterministic", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        await new Promise((r) => setTimeout(r, 100));
        return new Response(JSON.stringify({ url }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const mockDb = createMockDb();
      const workflow: WorkflowDefinition = {
        id: "workflow:test-parallel-waves",
        name: "Parallel Read Waves",
        direction: "read",
        protoContent: "",
        serverAddress: "localhost:50051",
        useTls: false,
        steps: [
          { id: "s1", type: "rest", restMethod: "GET", restUrl: "http://mock.local/1" } as any,
          { id: "s2", type: "rest", restMethod: "GET", restUrl: "http://mock.local/2" } as any,
          { id: "s3", type: "rest", restMethod: "GET", restUrl: "http://mock.local/3" } as any,
          {
            id: "t1",
            type: "transform",
            sourceStepIds: ["s1", "s2", "s3"],
            requestBodyTemplate: "{}",
            transformExpression: '{"urls": sources.url}',
          } as any,
        ],
      };

      const start = Date.now();
      await runWorkflowBackground(workflow, "workflow_run:run-parallel-1", {}, mockDb);
      const elapsed = Date.now() - start;

      // 3x 100ms in parallel should finish well under 240ms (vs >300ms sequential)
      expect(elapsed).toBeLessThan(240);

      const finalData = mockDb.queries.find((q) => q.sql.startsWith("UPDATE $id CONTENT $data"))?.vars?.data;
      expect(finalData.status).toBe("completed");
      expect(finalData.logs.map((l: any) => l.stepId)).toEqual(["s1", "s2", "s3", "t1"]);
      expect(finalData.context.steps.t1.response).toEqual({
        urls: ["http://mock.local/1", "http://mock.local/2", "http://mock.local/3"],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("runs unconnected write-direction steps concurrently and keeps connected write-direction steps strictly sequential", async () => {
    const originalFetch = globalThis.fetch;
    try {
      let inFlight = 0;
      let maxConcurrent = 0;
      const timings: Record<string, { start: number; end: number }> = {};

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const key = String(input);
        inFlight++;
        if (inFlight > maxConcurrent) maxConcurrent = inFlight;
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 45));
        const end = Date.now();
        inFlight--;
        timings[key] = { start, end };
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      // 1. Unconnected write steps run concurrently
      const mockDbConcurrent = createMockDb();
      const unconnectedWf: WorkflowDefinition = {
        id: "workflow:test-write-concurrent",
        name: "Unconnected Write Steps",
        direction: "write",
        protoContent: "",
        serverAddress: "localhost:50051",
        useTls: false,
        steps: [
          { id: "w1", type: "rest", direction: "write", restMethod: "POST", restUrl: "http://mock.local/w1", requestBodyTemplate: "{}" } as any,
          { id: "w2", type: "rest", direction: "write", restMethod: "POST", restUrl: "http://mock.local/w2", requestBodyTemplate: "{}" } as any,
        ],
      };

      await runWorkflowBackground(unconnectedWf, "workflow_run:run-write-conc", {}, mockDbConcurrent);
      expect(maxConcurrent).toBe(2);
      expect(timings["http://mock.local/w2"].start).toBeLessThan(timings["http://mock.local/w1"].end);

      // 2. Connected write steps (sourceStepIds) run strictly sequentially
      inFlight = 0;
      maxConcurrent = 0;
      const mockDbSeq = createMockDb();
      const connectedWf: WorkflowDefinition = {
        ...unconnectedWf,
        id: "workflow:test-write-seq",
        steps: [
          { id: "c1", type: "rest", direction: "write", restMethod: "POST", restUrl: "http://mock.local/c1", requestBodyTemplate: "{}" } as any,
          { id: "c2", type: "rest", direction: "write", restMethod: "POST", restUrl: "http://mock.local/c2", sourceStepIds: ["c1"], requestBodyTemplate: "{}" } as any,
        ],
      };

      await runWorkflowBackground(connectedWf, "workflow_run:run-write-seq", {}, mockDbSeq);
      expect(maxConcurrent).toBe(1);
      expect(timings["http://mock.local/c2"].start).toBeGreaterThanOrEqual(timings["http://mock.local/c1"].end);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("respects template-only {{ steps.s1.response }} dependencies without sourceStepIds", async () => {
    const originalFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith("/first")) {
          await new Promise((r) => setTimeout(r, 40));
          return new Response(JSON.stringify({ nextPath: "item-42" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const steps = [
        { id: "s1", type: "rest", restMethod: "GET", restUrl: "http://mock.local/first" } as any,
        { id: "s2", type: "rest", restMethod: "GET", restUrl: "http://mock.local/{{ steps.s1.response.nextPath }}" } as any,
      ];
      expect(buildExecutionWaves(steps, "read").map((w) => w.map((s) => s.id))).toEqual([["s1"], ["s2"]]);

      const mockDb = createMockDb();
      await runWorkflowBackground(
        {
          id: "workflow:test-template-dep",
          name: "Template Dep",
          direction: "read",
          protoContent: "",
          serverAddress: "localhost:50051",
          useTls: false,
          steps,
        },
        "workflow_run:run-template-dep",
        {},
        mockDb
      );

      expect(seenUrls).toEqual(["http://mock.local/first", "http://mock.local/item-42"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves full un-truncated payloads on terminal save even with large responses", async () => {
    const mockDb = createMockDb();
    const bigString = "x".repeat(6000);
    const workflow: WorkflowDefinition = {
      id: "workflow:test-large-terminal",
      name: "Large Payload Terminal",
      direction: "read",
      protoContent: "",
      serverAddress: "localhost:50051",
      useTls: false,
      steps: [
        {
          id: "big_step",
          type: "transform",
          requestBodyTemplate: "{}",
          transformExpression: `{"blob": "${bigString}"}`,
        } as any,
      ],
    };

    await runWorkflowBackground(workflow, "workflow_run:run-large-1", {}, mockDb);
    const terminal = mockDb.queries.find((q) => q.sql.startsWith("UPDATE $id CONTENT $data"))?.vars?.data;
    expect(terminal.status).toBe("completed");
    expect(terminal.logs[0].response.blob.length).toBe(6000);
    expect(terminal.logs[0].response.__truncated).toBeUndefined();
  });

  it("normalizes wf: channel IDs and emits workflow_failed on step abort", async () => {
    expect(normalizeWorkflowChannelId("workflow:abc-123")).toBe("abc-123");
    expect(normalizeWorkflowChannelId("workflow:⟨abc-456⟩")).toBe("abc-456");

    const mockDb = createMockDb();
    const wfEvents: Array<{ type: string; data: any }> = [];
    const runEvents: Array<{ type: string; data: any }> = [];
    const onWf = (p: any) => wfEvents.push({ type: p.type, data: p.data });
    const onRun = (p: any) => runEvents.push({ type: p.type, data: p.data });

    workflowStreamManager.on("wf:test-sse-fail", onWf);
    workflowStreamManager.on("run:workflow_run:run-sse-fail", onRun);

    try {
      const workflow: WorkflowDefinition = {
        id: "workflow:test-sse-fail",
        name: "SSE Failure Emission",
        direction: "read",
        protoContent: "",
        serverAddress: "localhost:50051",
        useTls: false,
        steps: [
          {
            id: "step_ok",
            type: "transform",
            requestBodyTemplate: "{}",
            transformExpression: '{"ok": true}',
          } as any,
          {
            id: "step_boom",
            type: "transform",
            sourceStepIds: ["step_ok"],
            requestBodyTemplate: "{}",
            transformExpression: "$error('boom failed')",
          } as any,
          {
            id: "step_after",
            type: "transform",
            sourceStepIds: ["step_boom"],
            requestBodyTemplate: "{}",
            transformExpression: "$",
          } as any,
        ],
      };

      await runWorkflowBackground(workflow, "workflow_run:run-sse-fail", {}, mockDb);

      expect(wfEvents.map((e) => e.type)).toEqual([
        "workflow_start",
        "step_start",
        "step_complete",
        "step_start",
        "step_failed",
        "workflow_failed",
      ]);
      expect(runEvents.some((e) => e.type === "workflow_failed")).toBe(true);
      const wfFailEvt = wfEvents.find((e) => e.type === "workflow_failed");
      expect(wfFailEvt?.data?.status).toBe("failed");
    } finally {
      workflowStreamManager.off("wf:test-sse-fail", onWf);
      workflowStreamManager.off("run:workflow_run:run-sse-fail", onRun);
    }
  });

  it("pauses on approval step and resumes downstream steps only after group member approves", async () => {
    const workflow: WorkflowDefinition = {
      id: "workflow:wf-approval-1",
      name: "Deploy With Approval",
      direction: "read",
      protoContent: "",
      serverAddress: "localhost:50051",
      useTls: false,
      steps: [
        {
          id: "prepare",
          type: "transform",
          requestBodyTemplate: "{}",
          transformExpression: '{"env": form.env, "build": "v42"}',
        } as any,
        {
          id: "gate_1",
          type: "approval",
          sourceStepIds: ["prepare"],
          approvalGroup: "ops.approvers",
          approvalTitle: "Deploy {{ steps.prepare.response.build }}?",
          approvalMessage: "Target env: {{ form.env }}",
        } as any,
        {
          id: "after_approve",
          type: "transform",
          sourceStepIds: ["gate_1"],
          requestBodyTemplate: "{}",
          transformExpression:
            '{"approvedBy": steps.gate_1.response.decidedBy.username, "comment": steps.gate_1.response.comment, "build": steps.prepare.response.build}',
        } as any,
      ],
    };
    const mockDb = createMockDb({ "wf-approval-1": workflow });
    const events: string[] = [];
    const onWf = (p: any) => events.push(p.type);
    workflowStreamManager.on("wf:wf-approval-1", onWf);

    try {
      await runWorkflowBackground(
        workflow,
        "workflow_run:run-app-1",
        {
          form: { env: "prod" },
          $user: { sub: "req-user", username: "requester", roles: ["user"], groups: [] },
          __triggerOrigin: {
            source: "dashboard",
            dashboardId: "dashboard:dash-1",
            dashboardName: "Prod Deploy",
            dashboardDescription: "Release controls",
          },
        },
        mockDb
      );

      const pausedRun = mockDb.runs.get("run-app-1");
      expect(pausedRun.status).toBe("waiting_approval");
      expect(pausedRun.triggerOrigin.dashboardName).toBe("Prod Deploy");
      expect(pausedRun.triggerOrigin.dashboardDescription).toBe("Release controls");
      expect(pausedRun.pendingApproval.group).toBe("ops.approvers");
      expect(pausedRun.pendingApproval.title).toBe("Deploy v42?");
      expect(pausedRun.pendingApproval.message).toBe("Target env: prod");
      expect(pausedRun.logs.map((l: any) => [l.stepId, l.status])).toEqual([
        ["prepare", "success"],
        ["gate_1", "waiting_approval"],
      ]);
      expect(pausedRun.context.steps.after_approve).toBeUndefined();
      expect(events).toContain("approval_required");

      // Parent-group member ("ops") approves
      const approverCtx = buildAccessContext({
        sub: "lead-1",
        username: "ops-lead",
        idpRole: "user",
        dbClaims: ["ops:use"],
      });
      const res = await decideWorkflowApproval({
        db: mockDb,
        runId: "workflow_run:run-app-1",
        decision: "approved",
        comment: "Looks safe",
        ctx: approverCtx,
        awaitResume: true,
      });

      expect(res.ok).toBe(true);
      const completedRun = mockDb.runs.get("run-app-1");
      expect(completedRun.status).toBe("completed");
      expect(completedRun.pendingApproval).toBeNull();
      expect(completedRun.approvalHistory.length).toBe(1);
      expect(completedRun.approvalHistory[0].decision).toBe("approved");
      expect(completedRun.context.steps.after_approve.response).toEqual({
        approvedBy: "ops-lead",
        comment: "Looks safe",
        build: "v42",
      });
      expect(completedRun.logs.map((l: any) => [l.stepId, l.status])).toEqual([
        ["prepare", "success"],
        ["gate_1", "success"],
        ["after_approve", "success"],
      ]);
      expect(events).toContain("workflow_complete");
    } finally {
      workflowStreamManager.off("wf:wf-approval-1", onWf);
    }
  });

  it("handles rejection, self-approval blocking, unauthorized approvers, multi-gate workflows, and timeout expiry", async () => {
    const workflow: WorkflowDefinition = {
      id: "workflow:wf-approval-multi",
      name: "Two Gate Approval",
      direction: "read",
      protoContent: "",
      serverAddress: "localhost:50051",
      useTls: false,
      steps: [
        {
          id: "s1",
          type: "transform",
          requestBodyTemplate: "{}",
          transformExpression: '{"step": 1}',
        } as any,
        {
          id: "gate_a",
          type: "approval",
          sourceStepIds: ["s1"],
          approvalGroup: "qa",
          approvalDisallowSelf: true,
        } as any,
        {
          id: "gate_b",
          type: "approval",
          sourceStepIds: ["gate_a"],
          approvalGroup: "security",
          approvalTimeoutMinutes: 5,
        } as any,
        {
          id: "final",
          type: "transform",
          sourceStepIds: ["gate_b"],
          requestBodyTemplate: "{}",
          transformExpression: '{"done": true}',
        } as any,
      ],
    };

    const mockDb = createMockDb({ "wf-approval-multi": workflow });
    await runWorkflowBackground(
      workflow,
      "workflow_run:run-multi-1",
      { $user: { sub: "u_req", username: "req", roles: ["user"], groups: ["qa"] } },
      mockDb
    );
    expect(mockDb.runs.get("run-multi-1").pendingApproval.stepId).toBe("gate_a");

    // 1. Outsider is rejected with 403
    const outsider = buildAccessContext({ sub: "u_out", username: "out", idpRole: "user", dbClaims: ["sales:use"] });
    const outRes = await decideWorkflowApproval({
      db: mockDb,
      runId: "run-multi-1",
      decision: "approved",
      ctx: outsider,
      awaitResume: true,
    });
    expect(outRes.ok).toBe(false);
    expect(outRes.status).toBe(403);

    // 2. Self-approval is blocked with 403
    const selfCtx = buildAccessContext({ sub: "u_req", username: "req", idpRole: "admin", dbClaims: ["qa:manager"] });
    const selfRes = await decideWorkflowApproval({
      db: mockDb,
      runId: "run-multi-1",
      decision: "approved",
      ctx: selfCtx,
      awaitResume: true,
    });
    expect(selfRes.ok).toBe(false);
    expect(selfRes.status).toBe(403);
    expect(mockDb.runs.get("run-multi-1").status).toBe("waiting_approval");

    // 3. Different QA member approves -> advances and pauses at gate_b
    const qaCtx = buildAccessContext({ sub: "u_qa", username: "qa-lead", idpRole: "user", dbClaims: ["qa:use"] });
    const appA = await decideWorkflowApproval({
      db: mockDb,
      runId: "run-multi-1",
      decision: "approved",
      ctx: qaCtx,
      awaitResume: true,
    });
    expect(appA.ok).toBe(true);
    const midRun = mockDb.runs.get("run-multi-1");
    expect(midRun.status).toBe("waiting_approval");
    expect(midRun.pendingApproval.stepId).toBe("gate_b");
    expect(midRun.context.steps.final).toBeUndefined();

    // 4. Rejecting at gate_b fails the run and skips final step
    const secCtx = buildAccessContext({ sub: "u_sec", username: "sec-eng", idpRole: "user", dbClaims: ["security:use"] });
    const rejB = await decideWorkflowApproval({
      db: mockDb,
      runId: "run-multi-1",
      decision: "rejected",
      comment: "Missing CVE scan",
      ctx: secCtx,
      awaitResume: true,
    });
    expect(rejB.ok).toBe(true);
    const failedRun = mockDb.runs.get("run-multi-1");
    expect(failedRun.status).toBe("failed");
    expect(failedRun.pendingApproval).toBeNull();
    expect(failedRun.context.steps.final).toBeUndefined();
    expect(failedRun.logs.find((l: any) => l.stepId === "gate_b")?.status).toBe("error");

    // 5. Expiration sweep fails overdue approvals and returns 410 on late decision
    await runWorkflowBackground(workflow, "workflow_run:run-exp-1", {}, mockDb);
    const expRun = mockDb.runs.get("run-exp-1");
    expRun.pendingApproval.expiresAt = "2020-01-01T00:00:00.000Z";
    const lateRes = await decideWorkflowApproval({
      db: mockDb,
      runId: "run-exp-1",
      decision: "approved",
      ctx: qaCtx,
      awaitResume: true,
    });
    expect(lateRes.ok).toBe(false);
    expect(lateRes.status).toBe(410);
    expect(mockDb.runs.get("run-exp-1").status).toBe("failed");

    // Sweep also cleans up any expired runs
    await runWorkflowBackground(workflow, "workflow_run:run-exp-2", {}, mockDb);
    mockDb.runs.get("run-exp-2").pendingApproval.expiresAt = "2020-01-01T00:00:00.000Z";
    const swept = await sweepExpiredApprovals(mockDb);
    expect(swept).toBe(1);
    expect(mockDb.runs.get("run-exp-2").status).toBe("failed");
    expect(mockDb.runs.get("run-exp-2").approvalHistory[0].decision).toBe("expired");
  });

  it("runs ListWorkflows -> Visual Filter -> Loop -> DeleteWorkflow end-to-end via real gRPC and executes post-loop step once", async () => {
    const grpc = await import("@grpc/grpc-js");
    const protoLoader = await import("@grpc/proto-loader");
    const { writeFileSync, rmSync, mkdtempSync } = await import("fs");
    const { join } = await import("path");
    const { tmpdir } = await import("os");

    const wfProto = `
      syntax = "proto3";
      package wfbatch.v1;
      message Empty {}
      message WorkflowItem {
        string id = 1;
        string name = 2;
        string description = 3;
      }
      message ListWorkflowsResponse {
        repeated WorkflowItem workflows = 1;
      }
      message DeleteWorkflowRequest {
        string id = 1;
      }
      message DeleteResponse {
        bool deleted = 1;
        string id = 2;
      }
      service WorkflowService {
        rpc ListWorkflows (Empty) returns (ListWorkflowsResponse);
        rpc DeleteWorkflow (DeleteWorkflowRequest) returns (DeleteResponse);
      }
    `;

    const tmpDir = mkdtempSync(join(tmpdir(), "wf-loop-test-"));
    const deletedIds: string[] = [];
    const server = new grpc.Server();

    try {
      const protoPath = join(tmpDir, "wf.proto");
      writeFileSync(protoPath, wfProto, "utf-8");
      const pkgDef = await protoLoader.load(protoPath, {
        keepCase: true,
        longs: String,
        enums: String,
        bytes: String,
        defaults: true,
        oneofs: true,
      });
      const grpcObj: any = grpc.loadPackageDefinition(pkgDef);

      server.addService(grpcObj.wfbatch.v1.WorkflowService.service, {
        ListWorkflows: (_call: any, cb: any) => {
          cb(null, {
            workflows: [
              { id: "wf_keep", name: "Documented", description: "Has docs" },
              { id: "wf_empty", name: "Blank Desc", description: "" },
              { id: "wf_ws", name: "Spaces Desc", description: "   " },
            ],
          });
        },
        DeleteWorkflow: (call: any, cb: any) => {
          const id = call.request?.id;
          if (id === "wf_fail") {
            cb({ code: grpc.status.PERMISSION_DENIED, details: "Locked workflow" });
            return;
          }
          deletedIds.push(id);
          cb(null, { deleted: true, id });
        },
      });

      const port = await new Promise<number>((resolve, reject) => {
        server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, boundPort) =>
          err ? reject(err) : resolve(boundPort)
        );
      });

      const wf: WorkflowDefinition = {
        id: "workflow:batch-cleanup",
        name: "Cleanup Empty Workflows",
        direction: "write",
        protoContent: wfProto,
        serverAddress: `127.0.0.1:${port}`,
        useTls: false,
        steps: [
          {
            id: "step_list",
            type: "grpc",
            category: "source",
            direction: "read",
            serviceName: "wfbatch.v1.WorkflowService",
            methodName: "ListWorkflows",
            requestBodyTemplate: "{}",
          },
          {
            id: "step_filter",
            type: "transform",
            sourceStepIds: ["step_list"],
            transformMode: "visual",
            transformFilters: [{ id: "f1", field: "description", operator: "is_empty" }],
          },
          {
            id: "step_loop",
            type: "loop",
            sourceStepIds: ["step_filter"],
            loopItemVar: "item",
            loopOnError: "stop",
          },
          {
            id: "step_delete",
            type: "grpc",
            category: "transform",
            direction: "write",
            sourceStepIds: ["step_loop"],
            serviceName: "wfbatch.v1.WorkflowService",
            methodName: "DeleteWorkflow",
            requestBodyTemplate: '{"id": "{{ item.id }}"}',
          },
          {
            id: "step_summary",
            type: "transform",
            sourceStepIds: ["step_delete"],
            runAfterLoop: true,
            transformMode: "visual",
            transformOutputMode: "count",
          },
        ],
      };

      const mockDb = createMockDb({ "batch-cleanup": wf });
      await runWorkflowBackground(wf, "workflow_run:run-loop-e2e", {}, mockDb);

      const saved = mockDb.runs.get("run-loop-e2e");
      expect(saved.status).toBe("completed");
      expect(deletedIds).toEqual(["wf_empty", "wf_ws"]);
      expect(saved.context.steps.step_loop.response.succeeded).toBe(2);
      expect(saved.context.steps.step_loop.response.failed).toBe(0);
      expect(saved.context.steps.step_delete.response).toEqual([
        { deleted: true, id: "wf_empty" },
        { deleted: true, id: "wf_ws" },
      ]);
      expect(saved.context.steps.step_summary.response).toEqual({ count: 2, total: 2 });
    } finally {
      server.forceShutdown();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips loop body on 0 matched items and honors default stop vs continue on error", async () => {
    const emptyWf: WorkflowDefinition = {
      id: "workflow:loop-empty",
      name: "Loop Empty",
      direction: "write",
      protoContent: "",
      serverAddress: "127.0.0.1:50051",
      useTls: false,
      steps: [
        {
          id: "src",
          type: "transform",
          transformMode: "jsonata",
          transformExpression: '{"items": [{"id": "a", "keep": true}]}',
        },
        {
          id: "flt",
          type: "transform",
          sourceStepIds: ["src"],
          transformMode: "visual",
          transformFilters: [{ id: "f1", field: "keep", operator: "equals", value: "false" }],
        },
        {
          id: "lp",
          type: "loop",
          sourceStepIds: ["flt"],
        },
        {
          id: "body_step",
          type: "transform",
          sourceStepIds: ["lp"],
          transformMode: "jsonata",
          transformExpression: "$error('should not run when 0 items match')",
        },
      ],
    };

    const db1 = createMockDb({ "loop-empty": emptyWf });
    await runWorkflowBackground(emptyWf, "workflow_run:run-loop-empty", {}, db1);
    const r1 = db1.runs.get("run-loop-empty");
    expect(r1.status).toBe("completed");
    expect(r1.context.steps.lp.response.total).toBe(0);
    expect(r1.context.steps.body_step.response).toEqual([]);

    // Default loopOnError = "stop" aborts immediately on first failing item
    const stopWf: WorkflowDefinition = {
      id: "workflow:loop-stop",
      name: "Loop Stop On Error",
      direction: "write",
      protoContent: "",
      serverAddress: "127.0.0.1:50051",
      useTls: false,
      steps: [
        {
          id: "src",
          type: "transform",
          transformMode: "jsonata",
          transformExpression: '[{"id": 1, "bad": false}, {"id": 2, "bad": true}, {"id": 3, "bad": false}]',
        },
        {
          id: "lp",
          type: "loop",
          sourceStepIds: ["src"],
          // loopOnError intentionally omitted to verify default === "stop"
        },
        {
          id: "work",
          type: "transform",
          sourceStepIds: ["lp"],
          transformMode: "jsonata",
          transformExpression: 'item.bad ? $error("boom on item 2") : {"done": item.id}',
        },
      ],
    };

    const db2 = createMockDb({ "loop-stop": stopWf });
    await runWorkflowBackground(stopWf, "workflow_run:run-loop-stop", {}, db2);
    const r2 = db2.runs.get("run-loop-stop");
    expect(r2.status).toBe("failed");
    expect(r2.context.steps.lp.response.executed).toBe(2);
    expect(r2.context.steps.lp.response.succeeded).toBe(1);
    expect(r2.context.steps.lp.response.failed).toBe(1);

    // Explicitly setting loopOnError = "continue" runs all remaining items
    const contWf: WorkflowDefinition = {
      ...stopWf,
      id: "workflow:loop-cont",
      steps: stopWf.steps.map((s) => (s.id === "lp" ? { ...s, loopOnError: "continue" as const } : s)),
    };
    const db3 = createMockDb({ "loop-cont": contWf });
    await runWorkflowBackground(contWf, "workflow_run:run-loop-cont", {}, db3);
    const r3 = db3.runs.get("run-loop-cont");
    expect(r3.status).toBe("completed");
    expect(r3.context.steps.lp.response.executed).toBe(3);
    expect(r3.context.steps.lp.response.succeeded).toBe(2);
    expect(r3.context.steps.lp.response.failed).toBe(1);
  });

  it("supports maxIterations limit behavior, parallel concurrency, and mergeStrategy on transform", async () => {
    const wf: WorkflowDefinition = {
      id: "workflow:loop-conc",
      name: "Parallel Loop & Merge",
      direction: "read",
      protoContent: "",
      serverAddress: "127.0.0.1:50051",
      useTls: false,
      steps: [
        {
          id: "s1",
          type: "transform",
          transformMode: "jsonata",
          transformExpression: '{"rows": [{"v": 1}, {"v": 2}]}',
        },
        {
          id: "s2",
          type: "transform",
          transformMode: "jsonata",
          transformExpression: '{"extra": "ok"}',
        },
        {
          id: "merged",
          type: "transform",
          sourceStepIds: ["s1", "s2"],
          mergeStrategy: "merge_object",
          transformMode: "visual",
          transformInputPath: "rows",
        },
        {
          id: "lp",
          type: "loop",
          sourceStepIds: ["merged"],
          loopConcurrency: 2,
          loopMaxIterations: 1,
          loopOnLimit: "truncate",
        },
        {
          id: "each",
          type: "transform",
          sourceStepIds: ["lp"],
          transformMode: "jsonata",
          transformExpression: '{"doubled": item.v * 2, "num": loop.number}',
        },
      ],
    };

    const db = createMockDb({ "loop-conc": wf });
    await runWorkflowBackground(wf, "workflow_run:run-loop-conc", {}, db);
    const r = db.runs.get("run-loop-conc");
    expect(r.status).toBe("completed");
    expect(r.context.steps.merged.response).toEqual([{ v: 1 }, { v: 2 }]);
    expect(r.context.steps.lp.response.truncated).toBe(true);
    expect(r.context.steps.each.response).toEqual([{ doubled: 2, num: 1 }]);
  });

  it("cleans workflow: prefix and backticks in visual transform before looping downstream requests", async () => {
    const calledUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ deleted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const wf: WorkflowDefinition = {
        id: "workflow:clean-id-loop",
        name: "Clean ID Loop",
        direction: "write",
        protoContent: "",
        serverAddress: "127.0.0.1:50051",
        useTls: false,
        steps: [
          {
            id: "list_wf",
            type: "transform",
            transformMode: "jsonata",
            transformExpression:
              '{"workflows": [{"id": "workflow:`11111111-1111-1111-1111-111111111111`", "description": ""}, {"id": "workflow:`22222222-2222-2222-2222-222222222222`", "description": "keep"}, {"id": "workflow:`33333333-3333-3333-3333-333333333333`", "description": null}]}',
          },
          {
            id: "clean_wf",
            type: "transform",
            sourceStepIds: ["list_wf"],
            transformMode: "visual",
            transformFilters: [{ id: "f1", field: "description", operator: "is_empty" }],
            transformFieldEdits: [
              { id: "e1", field: "id", op: "strip_prefix", find: "workflow:" },
              { id: "e2", field: "id", op: "trim_chars", find: "`⟨⟩" },
            ],
          },
          {
            id: "lp",
            type: "loop",
            sourceStepIds: ["clean_wf"],
            loopItemVar: "item",
          },
          {
            id: "del_wf",
            type: "rest",
            category: "source", // verify even legacy category:"source" with sourceStepIds works inside loop
            sourceStepIds: ["lp"],
            restMethod: "DELETE",
            restUrl: "http://mock.local/workflows/{{ item.id }}",
          },
        ],
      };

      const db = createMockDb({ "clean-id-loop": wf });
      await runWorkflowBackground(wf, "workflow_run:run-clean-id-loop", {}, db);
      const r = db.runs.get("run-clean-id-loop");
      expect(r.status).toBe("completed");
      expect(calledUrls).toEqual([
        "http://mock.local/workflows/11111111-1111-1111-1111-111111111111",
        "http://mock.local/workflows/33333333-3333-3333-3333-333333333333",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails fast with clear errors on circular step dependencies or iteration variable in loopItemsPath", async () => {
    const calledUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      // 1. Cycle between loop and downstream delete step must fail fast without executing delete
      const cyclicWf: WorkflowDefinition = {
        id: "workflow:cyclic-loop",
        name: "Cyclic Loop",
        direction: "write",
        protoContent: "",
        serverAddress: "127.0.0.1:50051",
        useTls: false,
        steps: [
          { id: "src", type: "transform", transformMode: "jsonata", transformExpression: '[{"id":"a"}]' },
          { id: "lp", type: "loop", sourceStepIds: ["src", "del"] },
          { id: "del", type: "rest", sourceStepIds: ["lp"], restMethod: "DELETE", restUrl: "http://mock.local/{{ item.id }}" },
        ],
      };

      const dbCycle = createMockDb({ "cyclic-loop": cyclicWf });
      await runWorkflowBackground(cyclicWf, "workflow_run:run-cyclic", {}, dbCycle);
      const rCycle = dbCycle.runs.get("run-cyclic");
      expect(rCycle.status).toBe("failed");
      expect(calledUrls).toEqual([]);
      expect(rCycle.logs.some((l: any) => String(l.error || "").includes("Circular step dependency"))).toBe(true);

      // 2. loopItemsPath = "{{ item.id }}" must fail fast with guidance
      const badPathWf: WorkflowDefinition = {
        id: "workflow:bad-loop-path",
        name: "Bad Loop Path",
        direction: "write",
        protoContent: "",
        serverAddress: "127.0.0.1:50051",
        useTls: false,
        steps: [
          { id: "src", type: "transform", transformMode: "jsonata", transformExpression: '[{"id":"a"}]' },
          { id: "lp", type: "loop", sourceStepIds: ["src"], loopItemsPath: "{{ item.id }}" },
          { id: "del", type: "rest", sourceStepIds: ["lp"], restMethod: "DELETE", restUrl: "http://mock.local/{{ item.id }}" },
        ],
      };

      const dbBadPath = createMockDb({ "bad-loop-path": badPathWf });
      await runWorkflowBackground(badPathWf, "workflow_run:run-bad-path", {}, dbBadPath);
      const rBadPath = dbBadPath.runs.get("run-bad-path");
      expect(rBadPath.status).toBe("failed");
      expect(calledUrls).toEqual([]);
      expect(rBadPath.logs.some((l: any) => String(l.error || "").includes("iteration variable"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("supports per-step Dry Run on external steps (single and inside Loop) without executing outbound calls", async () => {
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ shouldNotRun: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const wf: WorkflowDefinition = {
        id: "workflow:dry-run-suite",
        name: "Dry Run Suite",
        direction: "write",
        protoContent: "",
        serverAddress: "127.0.0.1:50051",
        useTls: false,
        steps: [
          {
            id: "list_src",
            type: "transform",
            transformMode: "jsonata",
            transformExpression:
              '{"workflows": [{"id": "workflow:`aaa-111`", "description": ""}, {"id": "workflow:`bbb-222`", "description": "keep"}, {"id": "workflow:`ccc-333`", "description": null}]}',
          },
          {
            id: "clean_tf",
            type: "transform",
            sourceStepIds: ["list_src"],
            transformMode: "visual",
            transformFilters: [{ id: "f1", field: "description", operator: "is_empty" }],
            transformFieldEdits: [
              { id: "e1", field: "id", op: "strip_prefix", find: "workflow:" },
              { id: "e2", field: "id", op: "trim_chars", find: "`⟨⟩" },
            ],
          },
          {
            id: "lp",
            type: "loop",
            sourceStepIds: ["clean_tf"],
            loopItemVar: "item",
          },
          {
            id: "del_grpc",
            type: "grpc",
            dryRun: true,
            sourceStepIds: ["lp"],
            serviceName: "solid.v1.WorkflowService",
            methodName: "DeleteWorkflow",
            headersTemplate: '{"Authorization": "Bearer super-secret-token", "X-Trace": "t-{{ loop.number }}"}',
            requestBodyTemplate: '{"id": "{{ item.id }}"}',
          },
          {
            id: "http_dry",
            type: "rest",
            dryRun: true,
            runAfterLoop: true,
            sourceStepIds: ["lp"],
            restMethod: "POST",
            restUrl: "https://example.invalid/audit",
            headersTemplate: '{"Authorization": "Bearer secret-http", "X-Env": "dev"}',
            requestBodyTemplate: '{"count": "{{ steps.lp.response.total }}"}',
          },
          {
            id: "db_dry",
            type: "database",
            dryRun: true,
            sourceStepIds: ["http_dry"],
            databaseNs: "solidflow",
            databaseName: "main",
            requestBodyTemplate: "DELETE workflow WHERE description = '';",
          },
          {
            id: "s3_dry",
            type: "s3",
            dryRun: true,
            sourceStepIds: ["db_dry"],
            s3Bucket: "my-bucket",
            s3Prefix: "exports/",
          },
        ],
      };

      const db = createMockDb({ "dry-run-suite": wf });
      await runWorkflowBackground(wf, "workflow_run:run-dry-suite", {}, db);
      const r = db.runs.get("run-dry-suite");

      expect(r.status).toBe("completed");
      expect(fetchCalls).toBe(0);

      const grpcLog = r.logs.find((l: any) => l.stepId === "del_grpc");
      expect(grpcLog.dryRun).toBe(true);
      expect(grpcLog.meta.dryRun).toBe(true);
      expect(grpcLog.meta.target.methodName).toBe("DeleteWorkflow");
      expect(grpcLog.meta.target.headers.Authorization).toBe("[redacted]");
      expect(grpcLog.request.payloads).toEqual([
        { id: "aaa-111" },
        { id: "ccc-333" },
      ]);

      const httpLog = r.logs.find((l: any) => l.stepId === "http_dry");
      expect(httpLog.dryRun).toBe(true);
      expect(httpLog.request.url).toBe("https://example.invalid/audit");
      expect(httpLog.request.headers.Authorization).toBe("[redacted]");
      expect(httpLog.request.headers["X-Env"]).toBe("dev");
      expect(httpLog.request.body).toEqual({ count: 2 });

      const dbLog = r.logs.find((l: any) => l.stepId === "db_dry");
      expect(dbLog.dryRun).toBe(true);
      expect(dbLog.request).toBe("DELETE workflow WHERE description = '';");

      const s3Log = r.logs.find((l: any) => l.stepId === "s3_dry");
      expect(s3Log.dryRun).toBe(true);
      expect(s3Log.request.bucket).toBe("my-bucket");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("concurrent unconnected execution, connected sequential order & workflow/step default variables", () => {
  it("runs unconnected gRPC steps concurrently and connected gRPC steps (CreateSpace -> DeleteSpace) sequentially", () => {
    const unconnectedSteps: WorkflowStep[] = [
      {
        id: "create_space",
        type: "grpc",
        serviceName: "rrm.v1.AdminService",
        methodName: "CreateSpace",
        sourceStepIds: [],
        requestBodyTemplate: '{"space_id": "{{ space }}"}',
      },
      {
        id: "delete_space",
        type: "grpc",
        serviceName: "rrm.v1.AdminService",
        methodName: "DeleteSpace",
        sourceStepIds: [],
        requestBodyTemplate: '{"space_id": "{{ space }}"}',
      },
    ];
    expect(buildExecutionWaves(unconnectedSteps, "read").map((w) => w.map((s) => s.id))).toEqual([
      ["create_space", "delete_space"],
    ]);
    expect(buildExecutionWaves(unconnectedSteps, "write").map((w) => w.map((s) => s.id))).toEqual([
      ["create_space", "delete_space"],
    ]);

    const connectedSteps: WorkflowStep[] = [
      unconnectedSteps[0],
      {
        ...unconnectedSteps[1],
        sourceStepIds: ["create_space"],
      },
    ];
    expect(buildExecutionWaves(connectedSteps, "read").map((w) => w.map((s) => s.id))).toEqual([
      ["create_space"],
      ["delete_space"],
    ]);

    // Control-flow & security gates remain strict sequential barriers
    const gatedSteps: WorkflowStep[] = [
      { id: "a", type: "rest", restMethod: "GET", restUrl: "https://example.invalid/a" },
      { id: "gate_approval", type: "approval" },
      { id: "gate_authz", type: "authz" },
      { id: "gate_oauth", type: "oauth_token" },
      { id: "gate_loop", type: "loop" },
      { id: "b", type: "rest", restMethod: "POST", restUrl: "https://example.invalid/b" },
    ];
    expect(buildExecutionWaves(gatedSteps, "read").map((w) => w.map((s) => s.id))).toEqual([
      ["a"],
      ["gate_approval"],
      ["gate_authz"],
      ["gate_oauth"],
      ["gate_loop"],
      ["b"],
    ]);
  });

  it("runs unconnected REST calls concurrently and connected REST calls sequentially", () => {
    const unconnectedRest: WorkflowStep[] = [
      { id: "post_1", type: "rest", restMethod: "POST", restUrl: "https://example.invalid/a" },
      { id: "del_2", type: "rest", restMethod: "DELETE", restUrl: "https://example.invalid/a" },
    ];
    expect(buildExecutionWaves(unconnectedRest, "read").map((w) => w.map((s) => s.id))).toEqual([
      ["post_1", "del_2"],
    ]);

    const connectedRest: WorkflowStep[] = [
      { id: "post_1", type: "rest", restMethod: "POST", restUrl: "https://example.invalid/a" },
      { id: "del_2", type: "rest", restMethod: "DELETE", restUrl: "https://example.invalid/a", sourceStepIds: ["post_1"] },
    ];
    expect(buildExecutionWaves(connectedRest, "read").map((w) => w.map((s) => s.id))).toEqual([
      ["post_1"],
      ["del_2"],
    ]);
  });

  it("aborts downstream connected step when upstream step fails, while unconnected steps fire together", async () => {
    const originalFetch = globalThis.fetch;
    try {
      const connectedCalled: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        connectedCalled.push(url);
        if (url.endsWith("/create")) {
          return new Response("already exists", { status: 409 });
        }
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      // Connected: s1 -> s2 aborts s2 when s1 fails
      const connectedWf: WorkflowDefinition = {
        id: "workflow:seq-abort",
        name: "Create then Delete (Connected)",
        direction: "read",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          { id: "s1", type: "rest", restMethod: "POST", restUrl: "http://mock.local/create", requestBodyTemplate: "{}" },
          { id: "s2", type: "rest", restMethod: "DELETE", restUrl: "http://mock.local/delete", sourceStepIds: ["s1"], requestBodyTemplate: "{}" },
        ],
      };

      const db1 = createMockDb({ "seq-abort": connectedWf });
      await runWorkflowBackground(connectedWf, "workflow_run:run-seq-abort", {}, db1);
      expect(db1.runs.get("run-seq-abort").status).toBe("failed");
      expect(connectedCalled).toEqual(["http://mock.local/create"]);

      // Unconnected: both s1 and s2 launch concurrently in Wave 1
      const unconnectedCalled: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        unconnectedCalled.push(url);
        if (url.endsWith("/create")) {
          return new Response("already exists", { status: 409 });
        }
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const unconnectedWf: WorkflowDefinition = {
        ...connectedWf,
        id: "workflow:conc-wave1",
        steps: [
          { id: "s1", type: "rest", restMethod: "POST", restUrl: "http://mock.local/create", requestBodyTemplate: "{}" },
          { id: "s2", type: "rest", restMethod: "DELETE", restUrl: "http://mock.local/delete", requestBodyTemplate: "{}" },
        ],
      };
      const db2 = createMockDb({ "conc-wave1": unconnectedWf });
      await runWorkflowBackground(unconnectedWf, "workflow_run:run-conc-wave1", {}, db2);
      expect(db2.runs.get("run-conc-wave1").status).toBe("failed");
      expect(unconnectedCalled.sort()).toEqual(["http://mock.local/create", "http://mock.local/delete"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("resolves workflow/step defaults & aliases during direct runs, and always lets Dashboard form inputs overwrite them", async () => {
    const wf: WorkflowDefinition = {
      id: "workflow:var-defaults",
      name: "Variable Defaults",
      direction: "read",
      protoContent: "",
      serverAddress: "rrm.local:50051",
      useTls: false,
      variables: [
        { id: "v_space", name: "space", alias: "sp", direction: "down", type: "string", defaultValue: "test_space" },
        { id: "v_limit", name: "limit", direction: "down", type: "number", defaultValue: "25" },
        { id: "v_dry", name: "enabled", direction: "down", type: "boolean", defaultValue: true },
      ],
      steps: [
        {
          id: "step_create",
          type: "grpc",
          dryRun: true,
          serviceName: "rrm.v1.AdminService",
          methodName: "CreateSpace",
          requestBodyTemplate: '{"space_id": "{{ space }}", "limit": {{ limit }}, "enabled": {{ enabled }}}',
        },
        {
          id: "step_delete_alias",
          type: "grpc",
          dryRun: true,
          serviceName: "rrm.v1.AdminService",
          methodName: "DeleteSpace",
          requestBodyTemplate: '{"space_id": "{{ sp }}", "from_form_prefix": "{{ form.space }}"}',
        },
        {
          id: "step_override",
          type: "grpc",
          dryRun: true,
          serviceName: "rrm.v1.AdminService",
          methodName: "DeleteSpace",
          requestBodyTemplate: '{"space_id": "{{ space }}"}',
          variables: [
            { id: "sv_override", name: "space", direction: "down", defaultValue: "step3_override" },
          ],
        },
      ],
    };

    // 1. Direct workflow run (no Dashboard form): uses workflow defaults, alias `sp`, `form.space` fallback, and step3 override
    const dbDirect = createMockDb({ "var-defaults": wf });
    await runWorkflowBackground(wf, "workflow_run:run-direct", {}, dbDirect);
    const directRun = dbDirect.runs.get("run-direct");
    expect(directRun.status).toBe("completed");
    expect(directRun.logs.find((l: any) => l.stepId === "step_create").request).toEqual({
      space_id: "test_space",
      limit: 25,
      enabled: true,
    });
    expect(directRun.logs.find((l: any) => l.stepId === "step_delete_alias").request).toEqual({
      space_id: "test_space",
      from_form_prefix: "test_space",
    });
    expect(directRun.logs.find((l: any) => l.stepId === "step_override").request).toEqual({
      space_id: "step3_override",
    });

    // 2. Dashboard form submission: ALWAYS overwrites workflow AND step overrides (including false & 0)
    const dbDash = createMockDb({ "var-defaults": wf });
    await runWorkflowBackground(
      wf,
      "workflow_run:run-dash",
      { form: { space: "prod_space", limit: 0, enabled: false } },
      dbDash
    );
    const dashRun = dbDash.runs.get("run-dash");
    expect(dashRun.status).toBe("completed");
    expect(dashRun.logs.find((l: any) => l.stepId === "step_create").request).toEqual({
      space_id: "prod_space",
      limit: 0,
      enabled: false,
    });
    expect(dashRun.logs.find((l: any) => l.stepId === "step_delete_alias").request).toEqual({
      space_id: "prod_space",
      from_form_prefix: "prod_space",
    });
    expect(dashRun.logs.find((l: any) => l.stepId === "step_override").request).toEqual({
      space_id: "prod_space",
    });
  });
});

describe("Fork & Join parallel execution, Windmill skip_failure, and Timer step", () => {
  it("executes Pattern 1 (parallel branches + Transformer -> Join) and Pattern 2 (Fork to mutating branches -> Join) concurrently", async () => {
    const originalFetch = globalThis.fetch;
    let inFlight = 0;
    let maxConcurrent = 0;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;

        if (url.endsWith("/start")) {
          return new Response(JSON.stringify({ tenant: "acme" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/branch-a")) {
          return new Response(JSON.stringify([{ id: "1", name: "Alpha" }, { id: "2", name: "" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/branch-b")) {
          return new Response(JSON.stringify([{ id: "1", score: 99 }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ url }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      // Pattern 1: [REST A -> Transform] parallel with [REST B] -> Join (zip_by_key on id)
      const wf1: WorkflowDefinition = {
        id: "workflow:pattern-1",
        name: "Parallel Start Join",
        direction: "read",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          { id: "src_a", type: "rest", restMethod: "GET", restUrl: "http://mock.local/branch-a" },
          {
            id: "tf_a",
            type: "transform",
            sourceStepIds: ["src_a"],
            transformMode: "visual",
            transformFilters: [{ id: "f1", field: "name", operator: "is_not_empty" }],
          },
          { id: "src_b", type: "rest", restMethod: "GET", restUrl: "http://mock.local/branch-b" },
          {
            id: "join_ab",
            type: "join",
            sourceStepIds: ["tf_a", "src_b"],
            mergeStrategy: "zip_by_key",
            joinKeyField: "id",
            joinMode: "inner",
          },
        ],
      };

      const db1 = createMockDb({ "pattern-1": wf1 });
      await runWorkflowBackground(wf1, "workflow_run:run-p1", {}, db1);
      const run1 = db1.runs.get("run-p1");
      expect(run1.status).toBe("completed");
      expect(maxConcurrent).toBeGreaterThanOrEqual(2);
      expect(run1.logs.find((l: any) => l.stepId === "join_ab").response).toEqual([
        { id: "1", name: "Alpha", score: 99 },
      ]);

      // Pattern 2: Start -> Fork into 2 POST (mutating) sibling branches -> Join (keyed with aliases)
      inFlight = 0;
      maxConcurrent = 0;
      const wf2: WorkflowDefinition = {
        id: "workflow:pattern-2",
        name: "Fork Split Join",
        direction: "read",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          { id: "start", type: "rest", restMethod: "GET", restUrl: "http://mock.local/start" },
          { id: "fork_db", type: "rest", restMethod: "POST", sourceStepIds: ["start"], restUrl: "http://mock.local/db", requestBodyTemplate: '{"t":"{{ steps.start.response.tenant }}"}' },
          { id: "fork_grpc", type: "rest", restMethod: "POST", sourceStepIds: ["start"], restUrl: "http://mock.local/grpc", requestBodyTemplate: '{"t":"{{ steps.start.response.tenant }}"}' },
          {
            id: "join_fork",
            type: "join",
            sourceStepIds: ["fork_db", "fork_grpc"],
            mergeStrategy: "keyed",
            joinBranchAliases: { fork_db: "dbResult", fork_grpc: "grpcResult" },
          },
        ],
      };

      expect(buildExecutionWaves(wf2.steps, "read").map((w) => w.map((s) => s.id))).toEqual([
        ["start"],
        ["fork_db", "fork_grpc"],
        ["join_fork"],
      ]);

      const db2 = createMockDb({ "pattern-2": wf2 });
      await runWorkflowBackground(wf2, "workflow_run:run-p2", {}, db2);
      const run2 = db2.runs.get("run-p2");
      expect(run2.status).toBe("completed");
      expect(maxConcurrent).toBeGreaterThanOrEqual(2);
      expect(run2.logs.find((l: any) => l.stepId === "join_fork").response).toEqual({
        dbResult: { url: "http://mock.local/db" },
        grpcResult: { url: "http://mock.local/grpc" },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("supports Windmill-style skipFailure on a parallel branch and joinSkipFailure on Join", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/boom")) {
          return new Response("upstream exploded", { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true, from: "healthy" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const wf: WorkflowDefinition = {
        id: "workflow:windmill-skip",
        name: "Windmill Skip Failure",
        direction: "read",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          { id: "bad_src", type: "rest", restMethod: "GET", restUrl: "http://mock.local/boom", skipFailure: true },
          { id: "bad_tf", type: "transform", sourceStepIds: ["bad_src"], transformExpression: "$" },
          { id: "good_src", type: "rest", restMethod: "GET", restUrl: "http://mock.local/good" },
          {
            id: "join_resilient",
            type: "join",
            sourceStepIds: ["bad_tf", "good_src"],
            mergeStrategy: "keyed",
            joinBranchAliases: { bad_tf: "bad", good_src: "good" },
          },
        ],
      };

      const db = createMockDb({ "windmill-skip": wf });
      await runWorkflowBackground(wf, "workflow_run:run-skip", {}, db);
      const run = db.runs.get("run-skip");
      expect(run.status).toBe("completed");

      const badSrcLog = run.logs.find((l: any) => l.stepId === "bad_src");
      expect(badSrcLog.status).toBe("error");
      expect(badSrcLog.meta?.skippedFailure).toBe(true);

      const badTfLog = run.logs.find((l: any) => l.stepId === "bad_tf");
      expect(badTfLog.meta?.skippedDueToUpstream).toBe("bad_src");

      const joinLog = run.logs.find((l: any) => l.stepId === "join_resilient");
      expect(joinLog.status).toBe("success");
      expect(joinLog.response).toEqual({ good: { ok: true, from: "healthy" } });
      expect(joinLog.meta?.skippedErrors?.bad_tf).toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("pauses for configured duration in Timer step (including template variable delay) and forwards upstream response", async () => {
    const wf: WorkflowDefinition = {
      id: "workflow:timer-flow",
      name: "Timer Delay Flow",
      direction: "read",
      protoContent: "",
      serverAddress: "",
      useTls: false,
      variables: [
        { id: "v_delay", name: "delay_ms", direction: "down", type: "number", defaultValue: 35 },
      ],
      steps: [
        {
          id: "seed",
          type: "transform",
          transformMode: "jsonata",
          transformExpression: '{"space_id": "temp_space"}',
        },
        {
          id: "wait_step",
          type: "timer",
          sourceStepIds: ["seed"],
          timerDuration: "{{ delay_ms }}",
          timerUnit: "ms",
          timerPassThrough: true,
        },
        {
          id: "after_wait",
          type: "grpc",
          dryRun: true,
          sourceStepIds: ["wait_step"],
          serviceName: "rrm.v1.AdminService",
          methodName: "DeleteSpace",
          requestBodyTemplate: '{"space_id": "{{ steps.wait_step.response.space_id }}"}',
        },
      ],
    };

    const started = Date.now();
    const db = createMockDb({ "timer-flow": wf });
    await runWorkflowBackground(wf, "workflow_run:run-timer", {}, db);
    const elapsed = Date.now() - started;

    const run = db.runs.get("run-timer");
    expect(run.status).toBe("completed");
    expect(elapsed).toBeGreaterThanOrEqual(30);

    const timerLog = run.logs.find((l: any) => l.stepId === "wait_step");
    expect(timerLog.stepType).toBe("timer");
    expect(timerLog.meta.requestedMs).toBe(35);
    expect(timerLog.response).toEqual({ space_id: "temp_space" });

    const afterLog = run.logs.find((l: any) => l.stepId === "after_wait");
    expect(afterLog.request).toEqual({ space_id: "temp_space" });
  });
});

describe("Auth Connection + Authentication step (one login → many steps & secret redaction)", () => {
  it("logs in once using an empty-credential Auth Connection + dashboard form vars, reuses token across multiple downstream steps, and redacts persisted secrets", async () => {
    const originalFetch = globalThis.fetch;
    const issuedToken = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJuc3VzZXIiLCJ0b2tlbiI6ImxpdmUifQ.signature1234567890";
    let tokenEndpointCalls = 0;
    let capturedTokenAuth = "";
    let capturedTokenBody = "";
    const downstreamAuthHeaders: Record<string, string | null> = {};

    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const hdrs = new Headers(init?.headers || {});
        if (url === "http://idp.local/realms/master/protocol/openid-connect/token") {
          tokenEndpointCalls++;
          capturedTokenAuth = hdrs.get("authorization") || "";
          capturedTokenBody = String(init?.body || "");
          return Response.json({ access_token: issuedToken, token_type: "Bearer" });
        }
        if (url === "http://api.local/step-a" || url === "http://api.local/step-b") {
          downstreamAuthHeaders[url] = hdrs.get("authorization");
          return Response.json({ ok: true, endpoint: url });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

      // Saved Auth Connection: has endpoint + client creds, but leaves username & password EMPTY
      const authConn = {
        id: "connection:auth-ferriskey",
        name: "FerrisKey Auth",
        type: "oauth",
        authType: "oauth",
        oauthProvider: true,
        tokenUrl: "http://idp.local/realms/master/protocol/openid-connect/token",
        tokenMethod: "POST",
        tokenAuthScheme: "basic",
        tokenContentType: "application/x-www-form-urlencoded",
        tokenGrantType: "password",
        tokenClientId: "external-admin-api",
        tokenClientSecret: "client-secret-xyz",
        tokenScope: "openid",
        tokenPath: "access_token",
        tokenHeaderPrefix: "Bearer ",
      };

      // Note: intentionally place step_use_auth_step BEFORE step_login to verify automatic topological ordering!
      const wf: WorkflowDefinition = {
        id: "workflow:one-login-many-steps",
        name: "One Login Many Steps",
        direction: "read",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          {
            id: "step_use_auth_step",
            type: "rest",
            restMethod: "GET",
            restUrl: "http://api.local/step-a",
            authType: "auth_step",
            authStepId: "step_login",
            authTokenVar: "rrm_token",
          },
          {
            id: "step_login",
            type: "oauth_token",
            authConnectionId: "connection:auth-ferriskey",
            tokenUsername: "{{ login_user }}",
            tokenPassword: "{{ login_pass }}",
            tokenOutputVar: "rrm_token",
          },
          {
            id: "step_use_bearer_var",
            type: "rest",
            restMethod: "POST",
            restUrl: "http://api.local/step-b",
            authType: "bearer",
            bearerToken: "{{ rrm_token }}",
            requestBodyTemplate: '{"actor": "{{ login_user }}"}',
          },
        ],
      };

      const db = createMockDb(
        { "one-login-many-steps": wf },
        { "auth-ferriskey": authConn }
      );

      await runWorkflowBackground(
        wf,
        "workflow_run:run-one-login",
        { form: { login_user: "nsuser", login_pass: "EndUserSecret!9" }, login_user: "nsuser", login_pass: "EndUserSecret!9" },
        db
      );

      const run = db.runs.get("run-one-login");
      expect(run.status).toBe("completed");
      // Exactly ONE login call to the IdP (no premature prefetch!)
      expect(tokenEndpointCalls).toBe(1);
      expect(capturedTokenAuth).toBe(
        `Basic ${Buffer.from("external-admin-api:client-secret-xyz").toString("base64")}`
      );
      const tokenParams = new URLSearchParams(capturedTokenBody);
      expect(tokenParams.get("grant_type")).toBe("password");
      expect(tokenParams.get("username")).toBe("nsuser");
      expect(tokenParams.get("password")).toBe("EndUserSecret!9");

      // Both downstream steps received the exact single extracted Bearer token
      expect(downstreamAuthHeaders["http://api.local/step-a"]).toBe(`Bearer ${issuedToken}`);
      expect(downstreamAuthHeaders["http://api.local/step-b"]).toBe(`Bearer ${issuedToken}`);

      // Persisted workflow_run context & logs MUST redact end-user password & mask raw token
      const serializedRun = JSON.stringify(run);
      expect(serializedRun).not.toContain("EndUserSecret!9");
      expect(serializedRun).not.toContain(issuedToken);
      expect(run.context.form.login_pass).toBe("[redacted]");
      expect(run.context.form.login_user).toBe("nsuser");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Runtime gRPC server reflection fallback", () => {
  it("auto-reflects a live gRPC server when no proto/descriptorSet is saved, caches reflection per run, and reports clear errors on reflection failure", async () => {
    const files = [
      {
        name: "echo.proto",
        package: "demo.v1",
        syntax: "proto3",
        service: [
          {
            name: "EchoService",
            method: [{ name: "Say", inputType: ".demo.v1.Msg", outputType: ".demo.v1.Msg" }],
          },
        ],
        messageType: [
          {
            name: "Msg",
            field: [{ name: "text", number: 1, label: 1, type: 9 }],
          },
        ],
      },
    ];
    const wire = protobuf.parse(
      `syntax = "proto3";
       message Request { string file_by_filename = 3; string file_containing_symbol = 4; optional string list_services = 7; }
       message Response { Files file_descriptor_response = 4; Services list_services_response = 6; Error error_response = 7; }
       message Files { repeated bytes file_descriptor_proto = 1; }
       message Services { repeated Service service = 1; }
       message Service { string name = 1; }
       message Error { int32 error_code = 1; string error_message = 2; }`,
      { keepCase: true }
    ).root;
    const reqType = wire.lookupType("Request");
    const resType = wire.lookupType("Response");

    let listServicesCount = 0;
    const receivedAuthHeaders: string[] = [];
    const server = new grpc.Server();
    const def = loader.loadFileDescriptorSetFromBuffer(
      Buffer.from(descriptor.FileDescriptorSet.encode({ file: files }).finish())
    );
    server.addService(def["demo.v1.EchoService"] as grpc.ServiceDefinition, {
      Say: (call: any, callback: any) => {
        receivedAuthHeaders.push(String(call.metadata.get("authorization")[0] || ""));
        callback(null, { text: `echo:${call.request.text}` });
      },
    });
    server.addService(
      {
        ServerReflectionInfo: {
          path: "/grpc.reflection.v1.ServerReflection/ServerReflectionInfo",
          requestStream: true,
          responseStream: true,
          requestSerialize: (value: any) => Buffer.from(reqType.encode(value).finish()),
          requestDeserialize: (bytes: Buffer) => reqType.toObject(reqType.decode(bytes)),
          responseSerialize: (value: any) => Buffer.from(resType.encode(value).finish()),
          responseDeserialize: (bytes: Buffer) => resType.toObject(resType.decode(bytes)),
        },
      },
      {
        ServerReflectionInfo: (call: any) => {
          call.on("error", () => {});
          call.on("data", (request: any) => {
            if ("list_services" in request) {
              listServicesCount++;
              call.write({
                list_services_response: {
                  service: [{ name: "demo.v1.EchoService" }],
                },
              });
            } else {
              call.write({
                file_descriptor_response: {
                  file_descriptor_proto: [descriptor.FileDescriptorProto.encode(files[0]).finish()],
                },
              });
            }
          });
        },
      }
    );

    const port = await new Promise<number>((resolve, reject) =>
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, boundPort) =>
        err ? reject(err) : resolve(boundPort)
      )
    );
    const addr = `127.0.0.1:${port}`;
    const originalFetch = globalThis.fetch;

    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input) === "http://idp.local/token") {
          return Response.json({ access_token: "live-reflected-token", token_type: "Bearer" });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

      const authConn = {
        id: "connection:auth-ref",
        name: "Auth Ref",
        type: "oauth",
        authType: "oauth",
        oauthProvider: true,
        tokenUrl: "http://idp.local/token",
        tokenMethod: "POST",
        tokenGrantType: "client_credentials",
        tokenClientId: "cid",
        tokenClientSecret: "csec",
        tokenPath: "access_token",
      };

      // Workflow has NO protoContent and NO grpcDescriptorSet on either gRPC step
      const wf: WorkflowDefinition = {
        id: "workflow:runtime-reflect",
        name: "Runtime Reflection Test",
        direction: "write",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          {
            id: "step_auth",
            type: "oauth_token",
            authConnectionId: "connection:auth-ref",
            tokenOutputVar: "auth_token",
          },
          {
            id: "step_grpc_1",
            type: "grpc",
            connectionMode: "custom",
            serverAddress: addr,
            serviceName: "demo.v1.EchoService",
            methodName: "Say",
            authType: "auth_step",
            authStepId: "step_auth",
            authTokenVar: "auth_token",
            requestBodyTemplate: '{"text": "first"}',
          },
          {
            id: "step_grpc_2",
            type: "grpc",
            connectionMode: "custom",
            serverAddress: addr,
            serviceName: "demo.v1.EchoService",
            methodName: "Say",
            sourceStepIds: ["step_grpc_1"],
            authType: "auth_step",
            authStepId: "step_auth",
            authTokenVar: "auth_token",
            requestBodyTemplate: '{"text": "{{ steps.step_grpc_1.response.text }}"}',
          },
        ],
      };

      const db = createMockDb({ "runtime-reflect": wf }, { "auth-ref": authConn });
      await runWorkflowBackground(wf, "workflow_run:run-reflect-ok", {}, db);
      const run = db.runs.get("run-reflect-ok");
      expect(run.status).toBe("completed");
      expect(listServicesCount).toBe(1); // Reflection cached per run across both steps!
      expect(receivedAuthHeaders).toEqual([
        "Bearer live-reflected-token",
        "Bearer live-reflected-token",
      ]);
      const log1 = run.logs.find((l: any) => l.stepId === "step_grpc_1");
      const log2 = run.logs.find((l: any) => l.stepId === "step_grpc_2");
      expect(log1.response).toEqual({ text: "echo:first" });
      expect(log2.response).toEqual({ text: "echo:echo:first" });

      // Unreachable host with no .proto should surface clear reflection fallback error
      const failWf: WorkflowDefinition = {
        id: "workflow:runtime-reflect-fail",
        name: "Runtime Reflection Fail Test",
        direction: "read",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          {
            id: "step_unreachable",
            type: "grpc",
            connectionMode: "custom",
            serverAddress: "127.0.0.1:1",
            serviceName: "demo.v1.EchoService",
            methodName: "Say",
            requestBodyTemplate: '{"text": "hi"}',
          },
        ],
      };
      const dbFail = createMockDb({ "runtime-reflect-fail": failWf });
      await runWorkflowBackground(failWf, "workflow_run:run-reflect-fail", {}, dbFail);
      const failRun = dbFail.runs.get("run-reflect-fail");
      expect(failRun.status).toBe("failed");
      const failLog = failRun.logs.find((l: any) => l.stepId === "step_unreachable");
      expect(String(failLog?.error || "")).toContain(
        "No .proto schema provided and live gRPC reflection on '127.0.0.1:1' failed:"
      );
    } finally {
      globalThis.fetch = originalFetch;
      server.forceShutdown();
    }
  });

  it("preserves comma-containing string variables inside JSON arrays while still expanding list variables, and auto-refreshes stale cached gRPC descriptors", async () => {
    // 1. Comma-containing Cedar policy string inside array MUST NOT be split on commas
    const cedar = "permit(   principal,   action,   resource );";
    expect(
      evaluatePayload(
        { ns_policies: ["{{ pol }}"] },
        { form: { pol: cedar } }
      )
    ).toEqual({
      ns_policies: [cedar],
    });

    // Explicit list-typed variables and JSON array strings still expand cleanly
    expect(
      evaluatePayload(
        { custom_tags: ["{{ my_list }}"], json_tags: ["{{ my_json_arr }}"] },
        {
          form: { my_list: "alpha, beta, gamma", my_json_arr: '["x", "y"]' },
          __listVarNames: new Set(["my_list"]),
        }
      )
    ).toEqual({
      custom_tags: ["alpha", "beta", "gamma"],
      json_tags: ["x", "y"],
    });

    // 2. Stale cached descriptor (missing new 'kind' field) auto-refreshes via live reflection
    const oldFile = {
      name: "policy.proto",
      package: "demo.v1",
      syntax: "proto3",
      service: [
        {
          name: "PolicyService",
          method: [{ name: "Upsert", inputType: ".demo.v1.UpsertReq", outputType: ".demo.v1.UpsertRes" }],
        },
      ],
      messageType: [
        {
          name: "UpsertReq",
          field: [{ name: "policy_id", number: 1, label: 1, type: 9 }],
        },
        {
          name: "UpsertRes",
          field: [{ name: "saved_kind", number: 1, label: 1, type: 9 }],
        },
      ],
    };

    const newFile = {
      name: "policy.proto",
      package: "demo.v1",
      syntax: "proto3",
      service: [
        {
          name: "PolicyService",
          method: [{ name: "Upsert", inputType: ".demo.v1.UpsertReq", outputType: ".demo.v1.UpsertRes" }],
        },
      ],
      messageType: [
        {
          name: "UpsertReq",
          field: [
            { name: "policy_id", number: 1, label: 1, type: 9 },
            { name: "kind", number: 2, label: 1, type: 9 },
          ],
        },
        {
          name: "UpsertRes",
          field: [{ name: "saved_kind", number: 1, label: 1, type: 9 }],
        },
      ],
    };

    const staleDescriptorSet = Buffer.from(
      descriptor.FileDescriptorSet.encode({ file: [oldFile] }).finish()
    ).toString("base64");

    const wire = protobuf.parse(
      `syntax = "proto3";
       message Request { string file_by_filename = 3; string file_containing_symbol = 4; optional string list_services = 7; }
       message Response { Files file_descriptor_response = 4; Services list_services_response = 6; Error error_response = 7; }
       message Files { repeated bytes file_descriptor_proto = 1; }
       message Services { repeated Service service = 1; }
       message Service { string name = 1; }
       message Error { int32 error_code = 1; string error_message = 2; }`,
      { keepCase: true }
    ).root;
    const reqType = wire.lookupType("Request");
    const resType = wire.lookupType("Response");

    let receivedKind = "";
    const server = new grpc.Server();
    const liveDef = loader.loadFileDescriptorSetFromBuffer(
      Buffer.from(descriptor.FileDescriptorSet.encode({ file: [newFile] }).finish())
    );
    server.addService(liveDef["demo.v1.PolicyService"] as grpc.ServiceDefinition, {
      Upsert: (call: any, callback: any) => {
        receivedKind = String(call.request.kind || "");
        callback(null, { saved_kind: receivedKind });
      },
    });
    server.addService(
      {
        ServerReflectionInfo: {
          path: "/grpc.reflection.v1.ServerReflection/ServerReflectionInfo",
          requestStream: true,
          responseStream: true,
          requestSerialize: (value: any) => Buffer.from(reqType.encode(value).finish()),
          requestDeserialize: (bytes: Buffer) => reqType.toObject(reqType.decode(bytes)),
          responseSerialize: (value: any) => Buffer.from(resType.encode(value).finish()),
          responseDeserialize: (bytes: Buffer) => resType.toObject(resType.decode(bytes)),
        },
      },
      {
        ServerReflectionInfo: (call: any) => {
          call.on("error", () => {});
          call.on("data", (request: any) => {
            if ("list_services" in request) {
              call.write({
                list_services_response: { service: [{ name: "demo.v1.PolicyService" }] },
              });
            } else {
              call.write({
                file_descriptor_response: {
                  file_descriptor_proto: [descriptor.FileDescriptorProto.encode(newFile).finish()],
                },
              });
            }
          });
        },
      }
    );

    const port = await new Promise<number>((resolve, reject) =>
      server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, boundPort) =>
        err ? reject(err) : resolve(boundPort)
      )
    );

    try {
      const wf: WorkflowDefinition = {
        id: "workflow:stale-desc-refresh",
        name: "Stale Descriptor Refresh",
        direction: "write",
        protoContent: "",
        serverAddress: "",
        useTls: false,
        steps: [
          {
            id: "step_upsert",
            type: "grpc",
            connectionMode: "custom",
            serverAddress: `127.0.0.1:${port}`,
            serviceName: "demo.v1.PolicyService",
            methodName: "Upsert",
            grpcDescriptorSet: staleDescriptorSet,
            grpcSchemaConnectionId: "custom",
            requestBodyTemplate: '{"policy_id": "1", "kind": "POLICY_KIND_APP"}',
          },
        ],
      };
      const db = createMockDb({ "stale-desc-refresh": wf });
      await runWorkflowBackground(wf, "workflow_run:run-stale-refresh", {}, db);
      const run = db.runs.get("run-stale-refresh");
      expect(run.status).toBe("completed");
      expect(receivedKind).toBe("POLICY_KIND_APP");
      const log = run.logs.find((l: any) => l.stepId === "step_upsert");
      expect(log.response).toEqual({ saved_kind: "POLICY_KIND_APP" });
    } finally {
      server.forceShutdown();
    }
  });

  it("caps gRPC reflection timeout to grpc_stream step timeoutMs and logs latencyMs", async () => {
    const tcpServer = net.createServer(() => {
      /* hold TCP open without answering reflection */
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
    const tcpPort = (tcpServer.address() as net.AddressInfo).port;

    try {
      const wf: WorkflowDefinition = {
        id: "workflow:stream-refl-timeout",
        name: "Stream Reflection Timeout",
        direction: "read",
        protoContent: "",
        serverAddress: `127.0.0.1:${tcpPort}`,
        useTls: false,
        steps: [
          {
            id: "step_stream",
            type: "grpc_stream",
            connectionMode: "custom",
            serverAddress: `127.0.0.1:${tcpPort}`,
            serviceName: "demo.v1.StreamService",
            methodName: "Watch",
            requestBodyTemplate: "{}",
            timeoutMs: 1200,
          },
        ],
      };
      const db = createMockDb({ "stream-refl-timeout": wf });
      const t0 = Date.now();
      await runWorkflowBackground(wf, "workflow_run:run-stream-refl-timeout", {}, db);
      const elapsed = Date.now() - t0;

      const run = db.runs.get("run-stream-refl-timeout");
      expect(run.status).toBe("failed");
      expect(elapsed).toBeLessThan(2200);
      const log = run.logs.find((l: any) => l.stepId === "step_stream");
      expect(log.status).toBe("error");
      expect(typeof log.latencyMs).toBe("number");
      expect(log.latencyMs).toBeGreaterThanOrEqual(1000);
      expect(log.latencyMs).toBeLessThan(2200);
    } finally {
      tcpServer.close();
    }
  });

  it("canonicalizes legacy run:<uuid> IDs onto run:workflow_run:<uuid> in emitWorkflowEvent", () => {
    const received: any[] = [];
    const listener = (payload: any) => received.push(payload);
    workflowStreamManager.on("run:workflow_run:legacy-123", listener);
    try {
      emitWorkflowEvent("run:legacy-123", "workflow:wf-legacy", "workflow_failed", {
        error: "DEADLINE_EXCEEDED",
      });
      expect(received).toHaveLength(1);
      expect(received[0].runId).toBe("workflow_run:legacy-123");
      expect(received[0].type).toBe("workflow_failed");
    } finally {
      workflowStreamManager.off("run:workflow_run:legacy-123", listener);
    }
  });
});
