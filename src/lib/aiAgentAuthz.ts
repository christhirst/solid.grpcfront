import { RecordId } from "surrealdb";
import {
  AUTHZEN_PROTO_CONTENT,
  RRM_AUTHZ_PROTO_CONTENT,
  normalizeAuthzResponse,
  toAuthzenGrpcRequest,
  type NormalizedAuthzInput,
} from "~/lib/authzenProto";
import {
  fetchPreRequestToken,
  getCaCertContent,
  normalizeConnection,
} from "~/lib/connections";
import { decryptRecordSecrets } from "~/lib/crypto/envelope";
import { getDb } from "~/lib/db";
import { executeGrpcCall } from "~/lib/grpcExecutor";
import type { WorkflowUserContext } from "~/lib/groupAuth";
import { CONNECTION_SECRET_FIELDS } from "~/lib/vaultRef";
import type {
  AiAgentAuthzMode,
  AiAgentConfig,
  AiAgentRrmProvider,
} from "~/lib/aiAgentConfig";

export interface AiAgentAuthzRequest {
  prompt: string;
  sessionId?: string;
  appIds: string[];
  currentPath?: string;
  streaming: boolean;
  userContext: WorkflowUserContext;
}

export interface AiAgentAuthzDecision {
  allowed: boolean;
  enforced: boolean;
  mode: AiAgentAuthzMode;
  provider?: AiAgentRrmProvider;
  namespace?: string;
  reason: string;
  determiningPolicies?: string[];
  errors?: string[];
  latencyMs?: number;
}

export interface AiAgentAuthzDeps {
  fetchFn?: typeof fetch;
  grpcCallFn?: typeof executeGrpcCall;
  resolveConnectionFn?: (connectionId: string) => Promise<any | null>;
  resolveCaCertFn?: (caId?: string) => Promise<string | undefined>;
}

const ACCEPT_ALL_VALUES = new Set(["accept_all", "__accept_all__"]);
const DEFAULT_RRM_TIMEOUT_MS = 10_000;

async function defaultResolveConnection(connectionId: string): Promise<any | null> {
  const cleanId = connectionId.includes(":")
    ? connectionId.split(":").slice(1).join(":")
    : connectionId;
  if (!cleanId) return null;

  const db = await getDb();
  const rawRes = await db.select(new RecordId("connection", cleanId));
  const raw = Array.isArray(rawRes) ? rawRes[0] : rawRes;
  if (!raw) return null;

  const normalized = normalizeConnection({ ...raw, id: `connection:${cleanId}` });
  const decrypted = decryptRecordSecrets(
    normalized as Record<string, any>,
    CONNECTION_SECRET_FIELDS,
    undefined,
    `connection:${cleanId}`
  );
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  return resolveObjectSecrets(decrypted);
}

function normalizeHttpBaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

function parseJsonObjectSafe(raw: unknown): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = String(v);
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Evaluates whether a user prompt is permitted by the configured RRM namespace.
 *
 * - `allow_all` (default): immediately allows with zero external network calls.
 * - `rrm_audit`: calls RRM and returns the decision/metadata without blocking (`enforced: false`).
 * - `rrm_enforce`: calls RRM and fails closed (`enforced: true`) on deny, timeout, or error.
 */
export async function evaluateAiAgentAuthorization(
  cfg: AiAgentConfig,
  input: AiAgentAuthzRequest,
  deps?: AiAgentAuthzDeps
): Promise<AiAgentAuthzDecision> {
  if (cfg.rrmMode === "allow_all") {
    return {
      allowed: true,
      enforced: false,
      mode: "allow_all",
      reason: "Agent authorization is in Allow All mode (unrestricted).",
    };
  }

  const enforced = cfg.rrmMode === "rrm_enforce";
  const provider: AiAgentRrmProvider = cfg.rrmProvider || "authzen_rest";
  const spaceId = (cfg.rrmNamespace || "").trim();
  const startedAt = Date.now();

  if (!spaceId) {
    return {
      allowed: false,
      enforced,
      mode: cfg.rrmMode,
      provider,
      reason: "RRM namespace (space_id) is required when RRM policy guard is enabled.",
      errors: ["Missing rrmNamespace"],
      latencyMs: Date.now() - startedAt,
    };
  }

  try {
    const resolveConnectionFn = deps?.resolveConnectionFn ?? defaultResolveConnection;
    const resolveCaCertFn = deps?.resolveCaCertFn ?? getCaCertContent;
    const fetchFn = deps?.fetchFn ?? fetch;
    const grpcCallFn = deps?.grpcCallFn ?? executeGrpcCall;

    let targetRestUrl = (cfg.rrmUrl || "").trim();
    let targetServerAddress = "";
    let useTls = false;
    let caId = cfg.rrmCaId;
    let acceptInvalidCert = Boolean(cfg.rrmAcceptInvalidCert);
    let authHeaderName = "Authorization";
    let authHeaderValue = "";
    let metadata: Record<string, string> = {};

    if (cfg.rrmConnectionId) {
      const conn = await resolveConnectionFn(cfg.rrmConnectionId);
      if (conn) {
        if (conn.url && !targetRestUrl) targetRestUrl = String(conn.url);
        if (conn.serverAddress) targetServerAddress = String(conn.serverAddress);
        if (!targetServerAddress && conn.url) {
          targetServerAddress = String(conn.url).replace(/^https?:\/\//i, "").split("/")[0] || "";
        }
        if (conn.useTls !== undefined) useTls = Boolean(conn.useTls);
        if (conn.caId && !caId) caId = String(conn.caId);
        if (conn.acceptInvalidCert !== undefined && !cfg.rrmAcceptInvalidCert) {
          acceptInvalidCert = Boolean(conn.acceptInvalidCert);
        }
        if (conn.tokenHeaderName) authHeaderName = String(conn.tokenHeaderName);
        metadata = {
          ...parseJsonObjectSafe(conn.headers),
          ...parseJsonObjectSafe(conn.metadata),
        };

        if (conn.authType === "basic" && (conn.username || conn.password)) {
          const encoded = Buffer.from(`${conn.username || ""}:${conn.password || ""}`).toString("base64");
          authHeaderValue = `Basic ${encoded}`;
        } else if (conn.authType === "bearer" && conn.bearerToken) {
          authHeaderValue = `Bearer ${conn.bearerToken}`;
        } else if (conn.authType === "oauth" && conn.tokenUrl) {
          const tokenRes = await fetchPreRequestToken(conn);
          if (!tokenRes.success || !tokenRes.token) {
            throw new Error(tokenRes.error || "Failed to acquire OAuth token for RRM connection.");
          }
          const prefix = conn.tokenHeaderPrefix !== undefined ? conn.tokenHeaderPrefix : "Bearer ";
          authHeaderValue = `${prefix}${tokenRes.token}`;
        }
      }
    }

    if (!targetServerAddress && targetRestUrl) {
      targetServerAddress = targetRestUrl.replace(/^https?:\/\//i, "").split("/")[0] || "";
      if (targetRestUrl.toLowerCase().startsWith("https://")) {
        useTls = true;
      }
    }

    // Inline auth overrides take precedence over saved connection credentials
    if (cfg.rrmAuthType === "basic" && (cfg.rrmAuthUsername || cfg.rrmAuthPassword)) {
      const encoded = Buffer.from(
        `${cfg.rrmAuthUsername || ""}:${cfg.rrmAuthPassword || ""}`
      ).toString("base64");
      authHeaderValue = `Basic ${encoded}`;
    } else if (cfg.rrmAuthType === "bearer" && cfg.rrmBearerToken) {
      authHeaderValue = `Bearer ${cfg.rrmBearerToken}`;
    }

    if (authHeaderValue) {
      metadata[authHeaderName] = authHeaderValue;
    }

    const userCtx = input.userContext;
    const sInput: NormalizedAuthzInput = {
      spaceId,
      subjectType: "User",
      subjectId: userCtx?.sub || userCtx?.username || "anonymous",
      subjectProperties: {
        username: userCtx?.username || "",
        email: userCtx?.email || "",
        platform_role: userCtx?.platformRole || "viewer",
        idp_role: userCtx?.idpRole || "viewer",
        groups: userCtx?.groups || [],
        active_grants: userCtx?.activeGrants || [],
        oidc_claims: userCtx?.oidc?.claims || {},
        userdata: userCtx?.userdata || {},
      },
      actionName: (cfg.rrmActionName || "agent_prompt").trim() || "agent_prompt",
      actionProperties: {
        streaming: input.streaming,
        app_ids: input.appIds,
      },
      resourceType: (cfg.rrmResourceType || "AiAgent").trim() || "AiAgent",
      resourceId: (cfg.rrmResourceId || "solidflow").trim() || "solidflow",
      resourceProperties: {
        current_path: input.currentPath || "",
        app_ids: input.appIds,
      },
      context: {
        prompt: input.prompt,
        session_id: input.sessionId || "",
        current_path: input.currentPath || "",
        timestamp: new Date().toISOString(),
      },
    };

    const isAcceptAll = Boolean(acceptInvalidCert || (caId && ACCEPT_ALL_VALUES.has(caId)));
    const caCert = caId && !isAcceptAll ? await resolveCaCertFn(caId) : undefined;
    let rawResponse: any;

    if (provider === "authzen_rest") {
      const baseUrl = normalizeHttpBaseUrl(targetRestUrl);
      if (!baseUrl) {
        throw new Error("RRM AuthZEN REST URL is not configured.");
      }
      let finalUrl = baseUrl;
      try {
        const parsed = new URL(baseUrl);
        if (!parsed.pathname || parsed.pathname === "/") {
          parsed.pathname = `/spaces/${encodeURIComponent(spaceId)}/access/v1/evaluation`;
          finalUrl = parsed.toString();
        }
      } catch {}

      const body = {
        subject: {
          type: sInput.subjectType,
          id: sInput.subjectId,
          properties: sInput.subjectProperties,
        },
        action: {
          name: sInput.actionName,
          properties: sInput.actionProperties,
        },
        resource: {
          type: sInput.resourceType,
          id: sInput.resourceId,
          properties: sInput.resourceProperties,
        },
        context: sInput.context,
      };

      const fetchOpts: any = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...metadata,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(DEFAULT_RRM_TIMEOUT_MS),
      };
      if (caCert || isAcceptAll) {
        fetchOpts.tls = {
          ...(caCert ? { ca: caCert } : {}),
          rejectUnauthorized: !isAcceptAll,
        };
      }

      const res = await fetchFn(finalUrl, fetchOpts);
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`RRM returned HTTP ${res.status}: ${text.slice(0, 300)}`);
      }
      rawResponse = text ? JSON.parse(text) : {};
    } else if (provider === "authzen_grpc") {
      if (!targetServerAddress) {
        throw new Error("RRM gRPC server address is not configured.");
      }
      const grpcRes = await grpcCallFn({
        protoContent: AUTHZEN_PROTO_CONTENT,
        serverAddress: targetServerAddress,
        useTls: useTls || Boolean(caCert) || isAcceptAll,
        caCert,
        acceptInvalidCert: isAcceptAll,
        serviceName: "authzen.authorization.v1.AuthorizationService",
        methodName: "AccessEvaluation",
        requestBody: toAuthzenGrpcRequest({
          space_id: sInput.spaceId,
          subject: {
            type: sInput.subjectType,
            id: sInput.subjectId,
            properties: sInput.subjectProperties,
          },
          action: {
            name: sInput.actionName,
            properties: sInput.actionProperties,
          },
          resource: {
            type: sInput.resourceType,
            id: sInput.resourceId,
            properties: sInput.resourceProperties,
          },
          context: sInput.context,
        }),
        metadata,
        timeoutMs: DEFAULT_RRM_TIMEOUT_MS,
      });
      if (!grpcRes.success) {
        throw new Error(grpcRes.error || "RRM AuthZEN gRPC call failed.");
      }
      rawResponse = grpcRes.data;
    } else {
      // rrm_grpc
      if (!targetServerAddress) {
        throw new Error("RRM gRPC server address is not configured.");
      }
      const grpcRes = await grpcCallFn({
        protoContent: RRM_AUTHZ_PROTO_CONTENT,
        serverAddress: targetServerAddress,
        useTls: useTls || Boolean(caCert) || isAcceptAll,
        caCert,
        acceptInvalidCert: isAcceptAll,
        serviceName: "rrm.v1.AuthorizationService",
        methodName: "Authorize",
        requestBody: {
          space_id: sInput.spaceId,
          principal: {
            entity_type: sInput.subjectType,
            entity_id: sInput.subjectId,
          },
          action: {
            entity_type: "Action",
            entity_id: sInput.actionName,
          },
          resource: {
            entity_type: sInput.resourceType,
            entity_id: sInput.resourceId,
          },
          context_json: JSON.stringify({
            ...sInput.context,
            subject_properties: sInput.subjectProperties,
            action_properties: sInput.actionProperties,
            resource_properties: sInput.resourceProperties,
          }),
          additional_entities: [],
        },
        metadata,
        timeoutMs: DEFAULT_RRM_TIMEOUT_MS,
      });
      if (!grpcRes.success) {
        throw new Error(grpcRes.error || "RRM native gRPC call failed.");
      }
      rawResponse = grpcRes.data;
    }

    const normalized = normalizeAuthzResponse(provider, rawResponse, sInput.actionName);
    const latencyMs = Date.now() - startedAt;

    if (!normalized.allowed) {
      console.warn(
        `[AI Agent Authz] RRM denied prompt (mode=${cfg.rrmMode}, space=${spaceId}, user=${sInput.subjectId}, reason=${normalized.reason || "Deny"})`
      );
    }

    return {
      allowed: normalized.allowed,
      enforced,
      mode: cfg.rrmMode,
      provider,
      namespace: spaceId,
      reason:
        normalized.reason ||
        (normalized.allowed ? "Allowed by RRM policy" : "Denied by RRM policy"),
      determiningPolicies: normalized.determining_policies,
      errors: normalized.errors,
      latencyMs,
    };
  } catch (err: any) {
    const latencyMs = Date.now() - startedAt;
    const message = err?.message || "RRM policy evaluation failed.";
    console.warn(
      `[AI Agent Authz] RRM error (mode=${cfg.rrmMode}, space=${spaceId}): ${message}`
    );
    return {
      allowed: false,
      enforced,
      mode: cfg.rrmMode,
      provider,
      namespace: spaceId,
      reason: message,
      errors: [message],
      latencyMs,
    };
  }
}
