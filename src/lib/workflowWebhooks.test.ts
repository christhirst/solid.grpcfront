import { describe, expect, it } from "bun:test";
import {
  buildWebhookCurlExample,
  buildWebhookUrls,
  createDefaultWebhookConfig,
  extractWebhookInputs,
  normalizeWebhookWorkflowId,
  sanitizeWebhookConfigForClient,
  type WorkflowWebhookConfig,
} from "./workflowWebhooks";
import {
  computeWebhookHmacSignature,
  generateWebhookSecret,
  mergePreservedWebhookSecrets,
  verifyWebhookAuth,
} from "./workflowWebhooks.server";
import { parseBracketTokens } from "./workflowVariableChecker";

describe("workflowWebhooks (client-safe helpers)", () => {
  it("normalizes workflow IDs and constructs default, sync, and async URLs", () => {
    expect(normalizeWebhookWorkflowId("workflow:⟨1245bd07-8c20-4426-ba5c-e92f4b8f570b⟩")).toBe(
      "1245bd07-8c20-4426-ba5c-e92f4b8f570b"
    );
    const urls = buildWebhookUrls("https://ux-ti.com/", "workflow:abc-123");
    expect(urls).toEqual({
      defaultUrl: "https://ux-ti.com/api/webhooks/abc-123",
      syncUrl: "https://ux-ti.com/api/webhooks/abc-123/sync",
      asyncUrl: "https://ux-ti.com/api/webhooks/abc-123/async",
    });
  });

  it("extracts webhook inputs with proper precedence: inputMapping > JSON body > query (stripping token/mode)", () => {
    const inputs = extractWebhookInputs(
      {
        space: "body-space",
        nested: { repo: { name: "solidflow-core" }, items: [{ id: "it-99" }] },
      },
      {
        space: "query-space",
        env: "staging",
        token: "sf_wh_should_be_stripped",
        mode: "sync",
      },
      {
        "X-Tenant-Id": "acme-corp",
        "Content-Type": "application/json",
      },
      {
        space: "body.nested.repo.name",
        firstItem: "body.nested.items.0.id",
        tenant: "headers.x-tenant-id",
        environment: "query.env",
      }
    );

    expect(inputs.token).toBeUndefined();
    expect(inputs.mode).toBeUndefined();
    expect(inputs.env).toBe("staging");
    expect(inputs.space).toBe("solidflow-core");
    expect(inputs.firstItem).toBe("it-99");
    expect(inputs.tenant).toBe("acme-corp");
    expect(inputs.environment).toBe("staging");
  });

  it("sanitizes webhook config by stripping server-only secrets while exposing hasToken", () => {
    const secret = generateWebhookSecret("wf-sanitize-1");
    const persisted: WorkflowWebhookConfig = {
      ...createDefaultWebhookConfig(),
      enabled: true,
      tokenHash: secret.tokenHash,
      hmacSecretEncrypted: secret.hmacSecretEncrypted,
      tokenPrefix: secret.tokenPrefix,
      tokenRotatedAt: secret.tokenRotatedAt,
      triggerCount: 7,
    };

    const clientSafe = sanitizeWebhookConfigForClient(persisted)!;
    expect(clientSafe.hasToken).toBe(true);
    expect(clientSafe.tokenPrefix).toBe(secret.tokenPrefix);
    expect(clientSafe.triggerCount).toBe(7);
    expect((clientSafe as any).tokenHash).toBeUndefined();
    expect((clientSafe as any).hmacSecretEncrypted).toBeUndefined();
  });

  it("generates accurate curl examples for Bearer, custom header, HMAC, and Public modes", () => {
    const bearerCurl = buildWebhookCurlExample({
      origin: "https://ux-ti.com",
      workflowId: "wf-1",
      config: { ...createDefaultWebhookConfig(), enabled: true, authMode: "bearer_token" },
      sampleInputs: { space: "demo" },
      modeOverride: "sync",
    });
    expect(bearerCurl).toContain("https://ux-ti.com/api/webhooks/wf-1/sync");
    expect(bearerCurl).toContain('Authorization: Bearer <YOUR_WEBHOOK_TOKEN>');
    expect(bearerCurl).toContain('{"space":"demo"}');

    const hmacCurl = buildWebhookCurlExample({
      origin: "https://ux-ti.com",
      workflowId: "wf-1",
      config: { ...createDefaultWebhookConfig(), enabled: true, authMode: "hmac_sha256" },
      modeOverride: "async",
    });
    expect(hmacCurl).toContain("https://ux-ti.com/api/webhooks/wf-1/async");
    expect(hmacCurl).toContain("X-Webhook-Signature-256: sha256=<HMAC_SHA256_HEX>");
  });
});

describe("workflowWebhooks.server (auth verification & secret preservation)", () => {
  it("verifies bearer_token via Authorization header, X-Webhook-Token, custom header, and ?token= query", () => {
    const workflowId = "1245bd07-8c20-4426-ba5c-e92f4b8f570b";
    const secret = generateWebhookSecret(workflowId);
    const config: WorkflowWebhookConfig = {
      ...createDefaultWebhookConfig(),
      enabled: true,
      authMode: "bearer_token",
      tokenHash: secret.tokenHash,
      hmacSecretEncrypted: secret.hmacSecretEncrypted,
      tokenPrefix: secret.tokenPrefix,
    };

    // Valid Authorization: Bearer
    expect(
      verifyWebhookAuth({
        workflowId,
        config,
        headers: { Authorization: `Bearer ${secret.plaintextToken}` },
        query: {},
        rawBody: "{}",
      }).valid
    ).toBe(true);

    // Valid X-Webhook-Token
    expect(
      verifyWebhookAuth({
        workflowId,
        config,
        headers: { "X-Webhook-Token": secret.plaintextToken },
        query: {},
        rawBody: "{}",
      }).valid
    ).toBe(true);

    // Valid ?token=
    expect(
      verifyWebhookAuth({
        workflowId,
        config,
        headers: {},
        query: { token: secret.plaintextToken },
        rawBody: "{}",
      }).valid
    ).toBe(true);

    // Valid custom secretHeader
    expect(
      verifyWebhookAuth({
        workflowId,
        config: { ...config, secretHeader: "X-Custom-Hook-Key" },
        headers: { "x-custom-hook-key": secret.plaintextToken },
        query: {},
        rawBody: "{}",
      }).valid
    ).toBe(true);

    // Rejects wrong token and missing token
    expect(
      verifyWebhookAuth({
        workflowId,
        config,
        headers: { Authorization: "Bearer sf_wh_wrong_token_value" },
        query: {},
        rawBody: "{}",
      }).valid
    ).toBe(false);

    expect(
      verifyWebhookAuth({
        workflowId,
        config,
        headers: {},
        query: {},
        rawBody: "{}",
      }).valid
    ).toBe(false);
  });

  it("verifies hmac_sha256 signatures and rejects tampered payloads or wrong workflow AAD", () => {
    const workflowId = "wf-hmac-1";
    const secret = generateWebhookSecret(workflowId);
    const config: WorkflowWebhookConfig = {
      ...createDefaultWebhookConfig(),
      enabled: true,
      authMode: "hmac_sha256",
      tokenHash: secret.tokenHash,
      hmacSecretEncrypted: secret.hmacSecretEncrypted,
    };

    const rawBody = JSON.stringify({ space: "prod-1", action: "sync" });
    const validSig = computeWebhookHmacSignature(secret.plaintextToken, rawBody);

    expect(
      verifyWebhookAuth({
        workflowId,
        config,
        headers: { "X-Webhook-Signature-256": validSig },
        query: {},
        rawBody,
      }).valid
    ).toBe(true);

    // Tampered body fails signature check
    expect(
      verifyWebhookAuth({
        workflowId,
        config,
        headers: { "X-Webhook-Signature-256": validSig },
        query: {},
        rawBody: JSON.stringify({ space: "prod-1", action: "delete" }),
      }).valid
    ).toBe(false);

    // Sealed HMAC secret cannot be decrypted under a different workflow ID (AAD binding)
    expect(
      verifyWebhookAuth({
        workflowId: "wf-other-999",
        config,
        headers: { "X-Webhook-Signature-256": validSig },
        query: {},
        rawBody,
      }).valid
    ).toBe(false);
  });

  it("allows unauthenticated requests only when authMode === 'none'", () => {
    const res = verifyWebhookAuth({
      workflowId: "wf-public",
      config: { ...createDefaultWebhookConfig(), enabled: true, authMode: "none" },
      headers: {},
      query: {},
      rawBody: "{}",
    });
    expect(res.valid).toBe(true);
  });

  it("preserves persisted tokenHash, hmacSecretEncrypted, and trigger counters across client PUT saves", () => {
    const secret = generateWebhookSecret("wf-preserve");
    const existing: WorkflowWebhookConfig = {
      ...createDefaultWebhookConfig(),
      enabled: true,
      mode: "async",
      authMode: "bearer_token",
      tokenHash: secret.tokenHash,
      hmacSecretEncrypted: secret.hmacSecretEncrypted,
      tokenPrefix: secret.tokenPrefix,
      tokenRotatedAt: secret.tokenRotatedAt,
      lastTriggeredAt: "2026-12-17T18:00:00.000Z",
      triggerCount: 42,
    };

    // Client sends sanitized update (plus a spoofed tokenHash attempt that must be ignored)
    const incoming: WorkflowWebhookConfig = {
      enabled: true,
      mode: "sync",
      authMode: "hmac_sha256",
      allowedMethods: ["POST", "PUT"],
      inputMapping: { space: "body.space_id" },
      syncTimeoutMs: 45_000,
      tokenHash: "spoofed_hash_must_be_ignored",
      triggerCount: 0,
    };

    const merged = mergePreservedWebhookSecrets(existing, incoming)!;
    expect(merged.mode).toBe("sync");
    expect(merged.authMode).toBe("hmac_sha256");
    expect(merged.allowedMethods).toEqual(["POST", "PUT"]);
    expect(merged.inputMapping).toEqual({ space: "body.space_id" });
    expect(merged.syncTimeoutMs).toBe(45_000);
    // Preserved server-only fields & counters
    expect(merged.tokenHash).toBe(secret.tokenHash);
    expect(merged.hmacSecretEncrypted).toBe(secret.hmacSecretEncrypted);
    expect(merged.tokenPrefix).toBe(secret.tokenPrefix);
    expect(merged.lastTriggeredAt).toBe("2026-12-17T18:00:00.000Z");
    expect(merged.triggerCount).toBe(42);
  });

  it("classifies {{ webhook.* }} tokens as internal upstream refs (never missing dashboard form fields)", () => {
    const tokens = parseBracketTokens(
      '{"id": "{{ webhook.body.id }}", "event": "{{ webhook.headers.x-event }}", "space": "{{ space }}"}'
    );
    const byName = Object.fromEntries(tokens.map((t) => [t.name, t.direction]));
    expect(byName["webhook.body.id"]).toBe("up");
    expect(byName["webhook.headers.x-event"]).toBe("up");
    expect(byName["space"]).toBe("down");
  });
});
