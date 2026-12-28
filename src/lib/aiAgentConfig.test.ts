import { describe, expect, test } from "bun:test";
import {
  AI_AGENT_SECRET_FIELDS,
  buildPublicAgentStatus,
  canUserAccessAiAgent,
  isPublicDashboardPath,
  resolveAiAgentConfigFromSources,
  sanitizeAiAgentConfigForAdmin,
} from "./aiAgentConfig";
import { buildSolidApiAppPayload } from "./aiAgentClient";
import { buildAccessContext } from "./groupAuth";
import {
  decryptRecordSecrets,
  encryptRecordSecrets,
  generateMasterKeyBase64,
  loadMasterKeyring,
} from "./crypto/envelope";
import { MASKED_SECRET_PLACEHOLDER, isEncryptedSecretValue } from "./vaultRef";

describe("aiAgentConfig", () => {
  test("env defaults activate helper when API_AGENT_URL is set and DB record is absent", () => {
    const cfg = resolveAiAgentConfigFromSources(null, {
      API_AGENT_URL: "http://api-agent:8080/",
      API_AGENT_APP_IDS: "solid-api, audit",
      API_AGENT_MODEL: "gpt-4o-mini",
      API_AGENT_MAX_STEPS: "12",
      API_AGENT_RRM_MODE: "rrm_audit",
      API_AGENT_RRM_NAMESPACE: "solidflow-agent",
    });

    expect(cfg.source).toBe("env");
    expect(cfg.configured).toBe(true);
    expect(cfg.enabled).toBe(true);
    expect(cfg.url).toBe("http://api-agent:8080");
    expect(cfg.defaultAppIds).toEqual(["solid-api", "audit"]);
    expect(cfg.defaultModel).toBe("gpt-4o-mini");
    expect(cfg.defaultMaxSteps).toBe(12);
    expect(cfg.rrmMode).toBe("rrm_audit");
    expect(cfg.rrmNamespace).toBe("solidflow-agent");
  });

  test("unconfigured state when neither DB nor env provides URL", () => {
    const cfg = resolveAiAgentConfigFromSources(null, {});
    expect(cfg.source).toBe("none");
    expect(cfg.configured).toBe(false);
    expect(cfg.enabled).toBe(false);
    expect(cfg.rrmMode).toBe("allow_all");
  });

  test("explicit DB enabled=false overrides env API_AGENT_URL", () => {
    const cfg = resolveAiAgentConfigFromSources(
      { enabled: false, url: "http://db-agent:8080" },
      { API_AGENT_URL: "http://env-agent:8080" }
    );
    expect(cfg.source).toBe("db");
    expect(cfg.enabled).toBe(false);
    expect(cfg.url).toBe("http://db-agent:8080");
  });

  test("canUserAccessAiAgent enforces visibility, roles, and public dashboard suppression", () => {
    const anon = buildAccessContext({ sub: "anonymous", idpRole: "viewer" });
    const viewer = buildAccessContext({ sub: "u1", idpRole: "viewer" });
    const creator = buildAccessContext({ sub: "u2", idpRole: "creator" });
    const admin = buildAccessContext({ sub: "u3", idpRole: "admin" });

    const baseCfg = resolveAiAgentConfigFromSources(
      {
        enabled: true,
        url: "http://api-agent:8080",
        visibility: "authenticated",
        showOnPublicDashboards: false,
      },
      {}
    );

    expect(isPublicDashboardPath("/p/demo")).toBe(true);
    expect(isPublicDashboardPath("/p/ns/slug?foo=1")).toBe(true);
    expect(isPublicDashboardPath("/library")).toBe(false);
    expect(isPublicDashboardPath("/protos")).toBe(false);

    expect(canUserAccessAiAgent(baseCfg, anon, "/library").allowed).toBe(false);
    expect(canUserAccessAiAgent(baseCfg, viewer, "/library").allowed).toBe(true);
    expect(canUserAccessAiAgent(baseCfg, admin, "/p/demo").allowed).toBe(false);

    const roleCfg = resolveAiAgentConfigFromSources(
      {
        enabled: true,
        url: "http://api-agent:8080",
        visibility: "roles",
        allowedRoles: ["admin", "creator"],
        showOnPublicDashboards: true,
      },
      {}
    );
    expect(canUserAccessAiAgent(roleCfg, viewer, "/library").allowed).toBe(false);
    expect(canUserAccessAiAgent(roleCfg, creator, "/workflows").allowed).toBe(true);
    expect(canUserAccessAiAgent(roleCfg, admin, "/p/demo").allowed).toBe(true);

    const allCfg = resolveAiAgentConfigFromSources(
      {
        enabled: true,
        url: "http://api-agent:8080",
        visibility: "all",
        showOnPublicDashboards: true,
      },
      {}
    );
    expect(canUserAccessAiAgent(allCfg, anon, "/p/demo").allowed).toBe(true);

    const status = buildPublicAgentStatus(baseCfg, admin, "/workflows");
    expect(status.available).toBe(true);
    expect(status.canConfigure).toBe(true);
    expect((status as any).url).toBeUndefined();
    expect((status as any).apiAgentAuthToken).toBeUndefined();
  });

  test("encrypts, decrypts, and masks ai_agent_config:main secret fields", () => {
    const keyring = loadMasterKeyring({
      ENCRYPTION_MASTER_KEY_V1: generateMasterKeyBase64(),
      ENCRYPTION_ACTIVE_KEY_VERSION: "v1",
    });

    const encrypted = encryptRecordSecrets(
      "ai_agent_config:main",
      {
        id: "ai_agent_config:main",
        url: "http://api-agent:8080",
        apiAgentAuthToken: "agent-secret-123",
        rrmAuthPassword: "rrm-password-456",
        rrmBearerToken: "rrm-jwt-789",
      },
      null,
      AI_AGENT_SECRET_FIELDS,
      keyring
    );

    expect(isEncryptedSecretValue(encrypted.apiAgentAuthToken)).toBe(true);
    expect(isEncryptedSecretValue(encrypted.rrmAuthPassword)).toBe(true);
    expect(isEncryptedSecretValue(encrypted.rrmBearerToken)).toBe(true);

    // Updating with masked placeholders preserves existing encrypted values
    const preserved = encryptRecordSecrets(
      "ai_agent_config:main",
      {
        id: "ai_agent_config:main",
        url: "http://api-agent:8080",
        apiAgentAuthToken: MASKED_SECRET_PLACEHOLDER,
        rrmAuthPassword: MASKED_SECRET_PLACEHOLDER,
        rrmBearerToken: MASKED_SECRET_PLACEHOLDER,
      },
      encrypted,
      AI_AGENT_SECRET_FIELDS,
      keyring
    );

    const decrypted = decryptRecordSecrets(
      preserved,
      AI_AGENT_SECRET_FIELDS,
      keyring,
      "ai_agent_config:main"
    );
    expect(decrypted.apiAgentAuthToken).toBe("agent-secret-123");
    expect(decrypted.rrmAuthPassword).toBe("rrm-password-456");
    expect(decrypted.rrmBearerToken).toBe("rrm-jwt-789");

    const sanitized = sanitizeAiAgentConfigForAdmin(
      resolveAiAgentConfigFromSources(decrypted, {})
    );
    expect(sanitized.apiAgentAuthToken).toBe(MASKED_SECRET_PLACEHOLDER);
    expect(sanitized.rrmAuthPassword).toBe(MASKED_SECRET_PLACEHOLDER);
    expect(sanitized.rrmBearerToken).toBe(MASKED_SECRET_PLACEHOLDER);
    expect(sanitized.hasApiAgentAuthToken).toBe(true);
    expect(sanitized.hasRrmAuthPassword).toBe(true);
    expect(sanitized.hasRrmBearerToken).toBe(true);
  });

  test("buildSolidApiAppPayload generates valid grpc and mcp configs", () => {
    const grpcPayload = buildSolidApiAppPayload({
      protocol: "grpc",
      slug: "Solid API!",
      endpoint: "http://solid-api:50051",
      useTls: false,
      authType: "basic",
      username: "admin",
      password: "secret",
    });

    expect(grpcPayload.slug).toBe("solid-api");
    expect(grpcPayload.protocol).toBe("grpc");
    expect(grpcPayload.config.endpoint).toBe("http://solid-api:50051");
    expect(grpcPayload.config.use_reflection).toBe(true);
    expect(grpcPayload.config.use_tls).toBe(false);
    expect(grpcPayload.config.auth).toEqual({
      type: "basic",
      username: "admin",
      password: "secret",
    });

    const mcpPayload = buildSolidApiAppPayload({
      protocol: "mcp",
      slug: "solid-api-mcp",
      endpoint: "http://solid-api:50052/mcp",
      authType: "bearer",
      bearerToken: "tok-abc",
    });

    expect(mcpPayload.protocol).toBe("mcp");
    expect(mcpPayload.config.transport).toEqual({
      type: "streamable_http",
      url: "http://solid-api:50052/mcp",
      headers: {},
      auth: { type: "bearer", token: "tok-abc" },
    });

    const nonePayload = buildSolidApiAppPayload({
      protocol: "grpc",
      endpoint: "https://solid-api.internal:50051",
      authType: "none",
    });
    expect(nonePayload.config.use_tls).toBe(true);
    expect(nonePayload.config.auth).toBeUndefined();
  });
});
