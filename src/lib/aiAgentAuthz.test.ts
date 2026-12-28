import { describe, expect, test } from "bun:test";
import { evaluateAiAgentAuthorization } from "./aiAgentAuthz";
import { resolveAiAgentConfigFromSources } from "./aiAgentConfig";
import { createDefaultWorkflowUserContext } from "./groupAuth";

const sampleUser = {
  ...createDefaultWorkflowUserContext(),
  sub: "usr_alice",
  username: "alice",
  email: "alice@example.com",
  authenticated: true,
  role: "admin" as const,
  idpRole: "admin" as const,
  platformRole: "admin" as const,
  groups: ["ops"],
};

describe("aiAgentAuthz", () => {
  test("allow_all bypasses network calls and returns allowed=true, enforced=false", async () => {
    let called = false;
    const cfg = resolveAiAgentConfigFromSources(
      { enabled: true, url: "http://api-agent:8080", rrmMode: "allow_all" },
      {}
    );
    const res = await evaluateAiAgentAuthorization(
      cfg,
      {
        prompt: "Delete everything",
        appIds: ["solid-api"],
        currentPath: "/database",
        streaming: true,
        userContext: sampleUser,
      },
      {
        fetchFn: (async () => {
          called = true;
          throw new Error("Should not call fetch in allow_all mode");
        }) as unknown as typeof fetch,
      }
    );

    expect(called).toBe(false);
    expect(res.allowed).toBe(true);
    expect(res.enforced).toBe(false);
    expect(res.mode).toBe("allow_all");
  });

  test("rrm_enforce calls AuthZEN REST /spaces/{ns}/access/v1/evaluation and allows permit", async () => {
    let capturedUrl = "";
    let capturedBody: any = null;
    let capturedAuth = "";

    const cfg = resolveAiAgentConfigFromSources(
      {
        enabled: true,
        url: "http://api-agent:8080",
        rrmMode: "rrm_enforce",
        rrmProvider: "authzen_rest",
        rrmUrl: "http://rrm:8080",
        rrmNamespace: "solidflow-agent",
        rrmActionName: "agent_prompt",
        rrmResourceType: "AiAgent",
        rrmResourceId: "solidflow",
        rrmAuthType: "basic",
        rrmAuthUsername: "admin",
        rrmAuthPassword: "secret",
      },
      {}
    );

    const res = await evaluateAiAgentAuthorization(
      cfg,
      {
        prompt: "List all dashboards",
        sessionId: "sess-1",
        appIds: ["solid-api"],
        currentPath: "/dashboards",
        streaming: true,
        userContext: sampleUser,
      },
      {
        fetchFn: (async (url: string, init: RequestInit) => {
          capturedUrl = url;
          capturedBody = JSON.parse(String(init.body));
          capturedAuth = String((init.headers as Record<string, string>).Authorization || "");
          return new Response(
            JSON.stringify({
              decision: true,
              context: {
                reason: "Permitted by policy",
                determining_policies: ["allow-admins"],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }) as unknown as typeof fetch,
      }
    );

    expect(capturedUrl).toBe("http://rrm:8080/spaces/solidflow-agent/access/v1/evaluation");
    expect(capturedAuth.startsWith("Basic ")).toBe(true);
    expect(capturedBody.subject.id).toBe("usr_alice");
    expect(capturedBody.action.name).toBe("agent_prompt");
    expect(capturedBody.resource.type).toBe("AiAgent");
    expect(capturedBody.context.prompt).toBe("List all dashboards");
    expect(capturedBody.context.session_id).toBe("sess-1");

    expect(res.allowed).toBe(true);
    expect(res.enforced).toBe(true);
    expect(res.determiningPolicies).toEqual(["allow-admins"]);
  });

  test("rrm_enforce fails closed on deny and on HTTP/network errors", async () => {
    const cfg = resolveAiAgentConfigFromSources(
      {
        enabled: true,
        url: "http://api-agent:8080",
        rrmMode: "rrm_enforce",
        rrmProvider: "authzen_rest",
        rrmUrl: "http://rrm:8080",
        rrmNamespace: "solidflow-agent",
      },
      {}
    );

    const denyRes = await evaluateAiAgentAuthorization(
      cfg,
      {
        prompt: "Drop database",
        appIds: [],
        streaming: false,
        userContext: sampleUser,
      },
      {
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              decision: false,
              context: { reason: "Forbidden action" },
            }),
            { status: 200 }
          )) as unknown as typeof fetch,
      }
    );
    expect(denyRes.allowed).toBe(false);
    expect(denyRes.enforced).toBe(true);
    expect(denyRes.reason).toBe("Forbidden action");

    const errorRes = await evaluateAiAgentAuthorization(
      cfg,
      {
        prompt: "List users",
        appIds: [],
        streaming: false,
        userContext: sampleUser,
      },
      {
        fetchFn: (async () =>
          new Response("Internal Server Error", { status: 500 })) as unknown as typeof fetch,
      }
    );
    expect(errorRes.allowed).toBe(false);
    expect(errorRes.enforced).toBe(true);
    expect(errorRes.reason).toContain("HTTP 500");
  });

  test("rrm_audit returns denial metadata without enforcing block", async () => {
    const cfg = resolveAiAgentConfigFromSources(
      {
        enabled: true,
        url: "http://api-agent:8080",
        rrmMode: "rrm_audit",
        rrmProvider: "authzen_rest",
        rrmUrl: "http://rrm:8080",
        rrmNamespace: "audit-ns",
      },
      {}
    );

    const res = await evaluateAiAgentAuthorization(
      cfg,
      {
        prompt: "List secrets",
        appIds: [],
        streaming: true,
        userContext: sampleUser,
      },
      {
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              decision: false,
              context: { reason: "Would deny in enforce mode" },
            }),
            { status: 200 }
          )) as unknown as typeof fetch,
      }
    );

    expect(res.allowed).toBe(false);
    expect(res.enforced).toBe(false);
    expect(res.mode).toBe("rrm_audit");
    expect(res.reason).toBe("Would deny in enforce mode");
  });
});
