import jsonata from "jsonata";
import get from "lodash.get";
import { createHash } from "node:crypto";
import { getDb } from "~/lib/db";
import { installConsoleTimestamps } from "~/lib/logger";
import { executeGrpcCall, executeGrpcStreamCall } from "~/lib/grpcExecutor";
import { reflectGrpcServices } from "~/lib/grpcReflection";
import { inspectDescriptorRequestCompatibility } from "~/lib/grpcSchemaCodec";
import { executeHttpStreamCall } from "~/lib/httpExecutor";
import { parseProtoContent } from "~/lib/protoParser";
import { parseListFieldValue } from "~/lib/dashboard/widgetTypes";

installConsoleTimestamps();
import { RecordId } from "surrealdb";
import * as Sentry from "@sentry/node";
import { EventEmitter } from "events";
import { normalizeConnection, fetchPreRequestToken } from "~/lib/connections";
import { listS3Objects, buildS3ListResult, toS3ObjectItem } from "~/lib/s3Executor";
import { resolveSubPath } from "~/lib/dashboard/widgetConditions";
import { executeTextTransform, registerJsonataTextFunctions, coerceToText } from "~/lib/textProcessor";
import { resolveObjectSecrets, readVaultSecret, isVaultSecretRef, STEP_SECRET_FIELDS } from "~/lib/openbao";
import { publishEvent, getCache, setCache, acquireLock, releaseLock } from "~/lib/cache/redis";
import { createDefaultWorkflowUserContext, normalizeGroupName, type EffectiveAccessContext } from "~/lib/groupAuth";
import {
  computeApprovalExpiresAt,
  evaluateApprovalPermission,
  isApprovalExpired,
  type ApprovalDecision,
  type ApprovalRecord,
  type PendingApprovalInfo,
  type RunTriggerOrigin,
} from "~/lib/workflowApproval";
import {
  AUTHZEN_PROTO_CONTENT,
  RRM_AUTHZ_PROTO_CONTENT,
  buildCerbosRestPayload,
  normalizeAuthzResponse,
  type AuthzProvider,
  type AuthzOnDeny,
  type NormalizedAuthzInput,
} from "~/lib/authzenProto";
import { getStepCategory, isExternalStepType, type StepCategory, type WorkflowStep, type StepVariable } from "./stepCategories";
import { resolveWorkflowVariableDefaults } from "./workflowVariableChecker";
import type { WorkflowWebhookConfig } from "./workflowWebhooks";
import {
  collectLoopBodyStepIds,
  detectStepCycles,
  executeVisualTransform,
  hasInvalidLoopItemsPath,
  mergeTransformSources,
  resolveInputArray,
} from "./dataTransformer";
export {
  collectLoopBodyStepIds,
  getStepCategory,
  type StepCategory,
  type WorkflowStep,
  type StepVariable,
  type ApprovalDecision,
  type ApprovalRecord,
  type PendingApprovalInfo,
  type RunTriggerOrigin,
};


export const workflowStreamManager = new EventEmitter();
workflowStreamManager.setMaxListeners(200);

// ---------------------------------------------------------------------------
// Module-level caches for workflow execution
// ---------------------------------------------------------------------------

const MAX_JSONATA_CACHE = 200;
const jsonataCache = new Map<string, any>();

function getCompiledJsonata(exprString: string): any {
  const existing = jsonataCache.get(exprString);
  if (existing) {
    jsonataCache.delete(exprString);
    jsonataCache.set(exprString, existing);
    return existing;
  }
  const compiled = jsonata(exprString);
  registerJsonataTextFunctions(compiled);
  while (jsonataCache.size >= MAX_JSONATA_CACHE) {
    const oldest = jsonataCache.keys().next().value;
    if (oldest === undefined) break;
    jsonataCache.delete(oldest);
  }
  jsonataCache.set(exprString, compiled);
  return compiled;
}

interface GlobalOAuthCacheEntry {
  header: string;
  token: string;
  response?: any;
  name?: string;
  expiresAt: number;
}
const MAX_OAUTH_TOKEN_CACHE = 128;
const globalOAuthTokenCache = new Map<string, GlobalOAuthCacheEntry>();

function computeOAuthTokenTtlMs(response: any): number {
  const rawExp = Number(response?.expires_in);
  if (Number.isFinite(rawExp) && rawExp > 60) {
    return (rawExp - 60) * 1000;
  }
  if (Number.isFinite(rawExp) && rawExp > 0) {
    return Math.max(5000, Math.floor(rawExp * 500));
  }
  return 5 * 60 * 1000; // 5-minute default when expires_in is absent
}

function getGlobalOAuthToken(connDbId: string, updatedAt?: string): GlobalOAuthCacheEntry | null {
  const key = `${connDbId}:${updatedAt || ""}`;
  const entry = globalOAuthTokenCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    globalOAuthTokenCache.delete(key);
    return null;
  }
  globalOAuthTokenCache.delete(key);
  globalOAuthTokenCache.set(key, entry);
  return entry;
}

function setGlobalOAuthToken(
  connDbId: string,
  updatedAt: string | undefined,
  entry: Omit<GlobalOAuthCacheEntry, "expiresAt">
): void {
  const key = `${connDbId}:${updatedAt || ""}`;
  const ttlMs = computeOAuthTokenTtlMs(entry.response);
  while (globalOAuthTokenCache.size >= MAX_OAUTH_TOKEN_CACHE) {
    const oldest = globalOAuthTokenCache.keys().next().value;
    if (oldest === undefined) break;
    globalOAuthTokenCache.delete(oldest);
  }
  globalOAuthTokenCache.set(key, { ...entry, expiresAt: Date.now() + ttlMs });
}

export function _clearWorkflowEngineCachesForTest(): void {
  jsonataCache.clear();
  globalOAuthTokenCache.clear();
}

const INTERMEDIATE_RESPONSE_LIMIT_BYTES = 4096;

function truncateIntermediateLogs(logs: WorkflowRunLog[]): WorkflowRunLog[] {
  return logs.map((log) => {
    if (log.response === undefined) return log;
    try {
      const serialized = JSON.stringify(log.response);
      if (serialized && serialized.length > INTERMEDIATE_RESPONSE_LIMIT_BYTES) {
        return {
          ...log,
          response: {
            __truncated: true,
            preview: serialized.slice(0, 512),
            byteLength: serialized.length,
          },
        };
      }
    } catch {}
    return log;
  });
}

export function normalizeWorkflowChannelId(workflowId: string): string {
  return String(workflowId || "").replace(/^workflow:/, "").replace(/[⟨⟩]/g, "").trim();
}

export function emitWorkflowEvent(runId: string, workflowId: string, type: string, data: any) {
  const rawRunDbId = extractRunDbId(runId);
  const canonicalRunId = rawRunDbId ? `workflow_run:${rawRunDbId}` : runId;
  const payload = {
    runId: canonicalRunId,
    workflowId,
    type,
    data,
    timestamp: new Date().toISOString(),
  };
  const serialized = JSON.stringify(payload);
  workflowStreamManager.emit(`run:${canonicalRunId}`, payload);
  publishEvent(`run:${canonicalRunId}`, serialized).catch(() => {});
  const cleanChannelId = normalizeWorkflowChannelId(workflowId);
  if (cleanChannelId) {
    workflowStreamManager.emit(`wf:${cleanChannelId}`, payload);
    publishEvent(`wf:${cleanChannelId}`, serialized).catch(() => {});
  }
}

function normalizeStepHttpUrl(url: string): string {
  const trimmed = (url || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  const firstSegment = trimmed.split("/")[0];
  if (
    !trimmed.startsWith("/") &&
    firstSegment.toLowerCase() !== "api" &&
    /^[a-zA-Z0-9._-]+(:\d+)?$/.test(firstSegment)
  ) {
    return `http://${trimmed}`;
  }
  const separator = trimmed.startsWith("/") ? "" : "/";
  const port = process.env.PORT || 3000;
  return `http://127.0.0.1:${port}${separator}${trimmed}`;
}

async function getStepAuthHeader(
  rawStep: any,
  db: any,
  context?: any,
  tokenCache?: Map<string, { header?: string; token?: string; response?: any; name?: string }>,
  connResolver?: (connId: string) => Promise<any | null>
): Promise<string | undefined> {
  if (rawStep?.type === "database" || rawStep?.type === "surreal_live" || rawStep?.type === "s3") {
    return undefined;
  }
  const step = await resolveObjectSecrets(rawStep, STEP_SECRET_FIELDS);
  const authType = step.authType || "none";

  // Reuse an extracted token from an upstream Authentication (oauth_token) step
  if (authType === "auth_step") {
    const refStepId = typeof step.authStepId === "string" ? step.authStepId.trim() : "";
    const refVar = typeof step.authTokenVar === "string"
      ? step.authTokenVar.trim().replace(/^\{\{\s*|\s*\}\}$/g, "").replace(/^(vars|auth)\./, "")
      : "";
    let resolvedToken: string | undefined;
    let resolvedPrefix: string | undefined = step.tokenHeaderPrefix;

    if (refStepId && context?.authSteps?.[refStepId]) {
      resolvedToken = context.authSteps[refStepId].token;
      if (resolvedPrefix === undefined) {
        resolvedPrefix = context.authSteps[refStepId].prefix;
      }
    }
    if (!resolvedToken && refStepId && context?.steps?.[refStepId]?.response) {
      const resp = context.steps[refStepId].response;
      resolvedToken = resp.access_token || resp.token;
    }
    if (!resolvedToken && refVar) {
      const fromVar = context?.vars?.[refVar] ?? context?.auth?.[refVar] ?? context?.[refVar];
      if (typeof fromVar === "string" && fromVar.trim()) {
        resolvedToken = fromVar.trim();
      }
    }
    if (!resolvedToken) {
      const label = refStepId || refVar || "(unset)";
      throw new Error(
        `Authentication step '${label}' did not produce an access token before step '${step.id || "unknown"}' executed.`
      );
    }
    const prefix = resolvedPrefix !== undefined ? resolvedPrefix : "Bearer ";
    return `${prefix}${resolvedToken}`;
  }

  if (authType === "basic" && (step.authUsername || step.authPassword || step.username || step.password)) {
    const rawUser = String(step.authUsername || step.username || "");
    const rawPass = String(step.authPassword || step.password || "");
    const resolvedUser = context && rawUser.includes("{{") ? interpolateTemplate(rawUser, context) : rawUser;
    const resolvedPass = context && rawPass.includes("{{") ? interpolateTemplate(rawPass, context) : rawPass;
    const rawToken = Buffer.from(`${resolvedUser}:${resolvedPass}`).toString("base64");
    if (context) {
      context.auth = { ...(context.auth || {}), token: rawToken, access_token: rawToken };
      if (!context.access_token) context.access_token = rawToken;
      if (!context.token) context.token = rawToken;
    }
    return `Basic ${rawToken}`;
  }
  if (authType === "bearer" && step.bearerToken) {
    const rawBearer = String(step.bearerToken);
    const resolvedBearer = (
      context && rawBearer.includes("{{")
        ? interpolateTemplate(rawBearer, context)
        : rawBearer
    ).trim();
    if (!resolvedBearer) {
      return undefined;
    }
    if (context) {
      context.auth = { ...(context.auth || {}), token: resolvedBearer, access_token: resolvedBearer };
      if (!context.access_token) context.access_token = resolvedBearer;
      if (!context.token) context.token = resolvedBearer;
    }
    const prefix = step.tokenHeaderPrefix !== undefined ? step.tokenHeaderPrefix : "Bearer ";
    return `${prefix}${resolvedBearer}`;
  }
  
  const authConnId = step.authConnectionId || (authType === "oauth" ? step.connectionId : step.connectionId);
  if (authConnId) {
    const connDbId = (authConnId || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
    if (tokenCache?.has(connDbId)) {
      const cached = tokenCache.get(connDbId)!;
      if (cached.token && context) {
        context.auth = { ...(context.auth || {}), token: cached.token, access_token: cached.token, response: cached.response };
        context.access_token = cached.token;
        context.token = cached.token;
        context.connections = context.connections || {};
        context.connections[connDbId] = { token: cached.token, access_token: cached.token, response: cached.response };
        context.connections[`connection:${connDbId}`] = { token: cached.token, access_token: cached.token, response: cached.response };
        if (cached.name) {
          const nameSlug = cached.name.toLowerCase().replace(/[^a-z0-9_]/g, "_");
          context.oauth = context.oauth || {};
          context.oauth[nameSlug] = { token: cached.token, access_token: cached.token, response: cached.response };
        }
      }
      return cached.header;
    }

    try {
      let connection: any = null;
      if (connResolver) {
        connection = await connResolver(connDbId);
      } else {
        console.log(`[STEP AUTH] Fetching connection details for ID: ${authConnId}`);
        const connRecord = await db.select(new RecordId("connection", connDbId));
        const rawConnection = Array.isArray(connRecord) ? connRecord[0] : connRecord;
        if (rawConnection) {
          connection = await resolveObjectSecrets(normalizeConnection(rawConnection));
        }
      }
      
      if (connection) {
        const conn = connection as any;
        console.log(`[STEP AUTH] Resolving auth for connection: ${connection.name} (type: ${connection.type})`);

        if (conn.authType === "basic" && (conn.username || conn.password)) {
          const auth = Buffer.from(`${conn.username || ""}:${conn.password || ""}`).toString("base64");
          const header = `Basic ${auth}`;
          tokenCache?.set(connDbId, { header, token: auth, name: connection.name });
          if (context) {
            context.auth = { ...(context.auth || {}), token: auth, access_token: auth };
            if (!context.access_token) context.access_token = auth;
            if (!context.token) context.token = auth;
          }
          return header;
        }

        if (conn.authType === "bearer" && conn.bearerToken) {
          const header = `Bearer ${conn.bearerToken}`;
          tokenCache?.set(connDbId, { header, token: conn.bearerToken, name: connection.name });
          if (context) {
            context.auth = { ...(context.auth || {}), token: conn.bearerToken, access_token: conn.bearerToken };
            context.access_token = conn.bearerToken;
            context.token = conn.bearerToken;
            context.connections = context.connections || {};
            context.connections[connDbId] = { token: conn.bearerToken, access_token: conn.bearerToken };
            context.connections[`connection:${connDbId}`] = { token: conn.bearerToken, access_token: conn.bearerToken };
          }
          return header;
        }

        if (conn.authType === "oauth" || conn.tokenUrl || conn.oauthProvider) {
          const cachedGlobal = getGlobalOAuthToken(connDbId, conn.updated_at);
          if (cachedGlobal) {
            tokenCache?.set(connDbId, {
              header: cachedGlobal.header,
              token: cachedGlobal.token,
              response: cachedGlobal.response,
              name: cachedGlobal.name || connection.name,
            });
            if (context && cachedGlobal.token) {
              context.auth = {
                ...(context.auth || {}),
                token: cachedGlobal.token,
                access_token: cachedGlobal.token,
                response: cachedGlobal.response,
              };
              context.access_token = cachedGlobal.token;
              context.token = cachedGlobal.token;
              context.connections = context.connections || {};
              context.connections[connDbId] = {
                token: cachedGlobal.token,
                access_token: cachedGlobal.token,
                response: cachedGlobal.response,
              };
              context.connections[`connection:${connDbId}`] = {
                token: cachedGlobal.token,
                access_token: cachedGlobal.token,
                response: cachedGlobal.response,
              };
              const nameSlug = (connection.name || "").toLowerCase().replace(/[^a-z0-9_]/g, "_");
              if (nameSlug) {
                context.oauth = context.oauth || {};
                context.oauth[nameSlug] = {
                  token: cachedGlobal.token,
                  access_token: cachedGlobal.token,
                  response: cachedGlobal.response,
                };
              }
            }
            return cachedGlobal.header;
          }

          const tokenRes = await fetchPreRequestToken({
            tokenUrl: conn.tokenUrl,
            tokenMethod: conn.tokenMethod,
            tokenAuthScheme: conn.tokenAuthScheme,
            tokenUsername: conn.tokenUsername,
            tokenPassword: conn.tokenPassword,
            tokenBearerToken: conn.tokenBearerToken,
            tokenGrantType: conn.tokenGrantType,
            tokenClientId: conn.tokenClientId,
            tokenClientSecret: conn.tokenClientSecret,
            tokenScope: conn.tokenScope,
            tokenContentType: conn.tokenContentType,
            tokenBody: conn.tokenBody,
            tokenHeaders: conn.tokenHeaders,
            tokenPath: conn.tokenPath,
            caId: conn.caId,
            acceptInvalidCert: conn.acceptInvalidCert,
          });

          if (!tokenRes.success) {
            throw new Error(tokenRes.error);
          }

          const prefix = conn.tokenHeaderPrefix !== undefined ? conn.tokenHeaderPrefix : "Bearer ";
          const header = `${prefix}${tokenRes.token}`;
          tokenCache?.set(connDbId, { header, token: tokenRes.token, response: tokenRes.response, name: connection.name });
          if (tokenRes.token) {
            setGlobalOAuthToken(connDbId, conn.updated_at, {
              header,
              token: tokenRes.token,
              response: tokenRes.response,
              name: connection.name,
            });
          }
          if (context && tokenRes.token) {
            context.auth = {
              ...(context.auth || {}),
              token: tokenRes.token,
              access_token: tokenRes.token,
              response: tokenRes.response,
            };
            context.access_token = tokenRes.token;
            context.token = tokenRes.token;
            context.connections = context.connections || {};
            context.connections[connDbId] = {
              token: tokenRes.token,
              access_token: tokenRes.token,
              response: tokenRes.response,
            };
            context.connections[`connection:${connDbId}`] = {
              token: tokenRes.token,
              access_token: tokenRes.token,
              response: tokenRes.response,
            };
            const nameSlug = (connection.name || "").toLowerCase().replace(/[^a-z0-9_]/g, "_");
            if (nameSlug) {
              context.oauth = context.oauth || {};
              context.oauth[nameSlug] = {
                token: tokenRes.token,
                access_token: tokenRes.token,
                response: tokenRes.response,
              };
            }
          }
          return header;
        }
      } else {
        throw new Error(`Connection ${authConnId} not found in database`);
      }
    } catch (err: any) {
      throw new Error(`Step Connection Setup Error: ${err.message}`);
    }
  }
  
  return undefined;
}


export interface AuthConfig {
  type: "grpc" | "rest" | "static";
  // gRPC specific
  serviceName?: string;
  methodName?: string;
  requestTemplate?: string;
  // REST specific
  url?: string;
  method?: string;
  body?: string;
  
  authScheme?: "basic" | "bearer" | "none";
  username?: string;
  password?: string;
  bearerToken?: string;
  
  tokenPath: string;
}

export interface WorkflowDefinition {
  id?: string;
  name: string;
  /** Overall workflow direction hint: "read" = fetch/display data, "write" = submit/mutate data. */
  direction?: "read" | "write";
  protoContent: string;
  protoId?: string;
  /** ID of a saved ca_cert record to use for TLS (overrides system root CAs). */
  caId?: string;
  serverAddress: string;
  useTls: boolean;
  steps: WorkflowStep[];
  /** Exported upstream/downstream variables across workflow steps. */
  variables?: StepVariable[];

  schedule?: string; // cron expression
  webhook?: WorkflowWebhookConfig;
  authConfig?: AuthConfig;
  connectionId?: string;
  graph?: { nodes: any[]; connections: any[]; position?: [number, number]; zoom?: number };
}


export interface WorkflowRunLog {
  stepId: string;
  stepType?: "grpc" | "table" | "chart" | "database" | "rest" | "grpc_stream" | "rest_stream" | "surreal_live" | "transform" | "text_transform" | "loop" | "join" | "timer" | "infographic" | "s3" | "authz" | "oauth_token" | "approval";
  status: "success" | "error" | "waiting_approval";
  dryRun?: boolean;
  request: any;
  response?: any;
  error?: string;
  latencyMs?: number;
  timestamp?: string;

  meta?: any;
}

const SENSITIVE_HEADER_KEY_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-vault-token)$/i;

export function maskSensitiveHeaders(headers?: Record<string, string>): Record<string, string> {
  if (!headers || typeof headers !== "object") return {};
  const masked: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    masked[k] = SENSITIVE_HEADER_KEY_RE.test(k.trim()) ? "[redacted]" : String(v ?? "");
  }
  return masked;
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  workflowName?: string;
  status: "running" | "waiting_approval" | "completed" | "failed";
  startTime: string;
  endTime?: string;
  triggerOrigin?: RunTriggerOrigin;
  pendingApproval?: PendingApprovalInfo | null;
  approvalHistory?: ApprovalRecord[];
  completedStepIds?: string[];
  context: Record<string, any>;
  logs: WorkflowRunLog[];
}

export function repairJsonTemplate(raw: string): string {
  let text = (raw || "{}").replace(/(^|[^\\])\\\{\{/g, "$1\\\\{{");
  // 1. Quote unquoted {{ ... }} placeholders used as JSON values or array elements
  text = text.replace(
    /(:\s*|^\s*\[\s*|,\s*)(\{\{\s*[^{}]+?\s*\}\})(?=\s*[,\]}])/gm,
    '$1"$2"'
  );
  // 2. Auto-close a missing trailing quote at end-of-line inside an array/object before ] or } or next key
  text = text.replace(
    /^(\s*"[^"\r\n\\]*(?:\\.[^"\r\n\\]*)*)(?=\r?\n\s*(?:[\]}]|"[^"]*"\s*:))/gm,
    '$1"'
  );
  // 3. Remove trailing commas before ] or }
  text = text.replace(/,(\s*[\]}])/g, "$1");
  // 4. Escape raw unescaped newlines/tabs inside JSON string literals
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
      } else if (ch === "\\") {
        escaped = true;
        out += ch;
      } else if (ch === '"') {
        inString = false;
        out += ch;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        // skip raw CR inside string literal
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
}

export function safeJsonParseWithEscapes(raw: string): any {
  // If the raw text contains unescaped \{{ inside JSON (which is an invalid JSON escape sequence),
  // fix it to \\{{ so JSON.parse succeeds without error.
  const normalized = (raw || "{}").replace(/(^|[^\\])\\\{\{/g, "$1\\\\{{");
  try {
    return JSON.parse(normalized);
  } catch {
    return JSON.parse(repairJsonTemplate(raw));
  }
}

function isDefinedNonEmptyFormValue(val: unknown): boolean {
  return val !== undefined && val !== "";
}

function stripFormPrefixPath(path: string): string | null {
  if (path.startsWith("form.")) return path.slice(5);
  if (path.startsWith("dashboard_form.")) return path.slice(15);
  return null;
}

function resolveAliasPath(path: string, aliasMap?: Record<string, string>): string | null {
  if (!aliasMap) return null;
  if (path in aliasMap) return aliasMap[path];
  const dotIdx = path.indexOf(".");
  if (dotIdx > 0) {
    const head = path.slice(0, dotIdx);
    if (head in aliasMap) {
      return `${aliasMap[head]}${path.slice(dotIdx)}`;
    }
  }
  return null;
}

function lookupFormContainer(
  container: Record<string, any> | undefined,
  path: string,
  aliasMap?: Record<string, string>
): unknown {
  if (!container || typeof container !== "object") return undefined;
  const direct = get(container, path);
  if (isDefinedNonEmptyFormValue(direct)) return direct;
  const aliased = resolveAliasPath(path, aliasMap);
  if (aliased) {
    const viaAlias = get(container, aliased);
    if (isDefinedNonEmptyFormValue(viaAlias)) return viaAlias;
  }
  return undefined;
}

/**
 * Resolves a template variable path against the workflow execution context with strict precedence:
 * 1. Direct non-form context paths (steps.*, auth.*, oauth.*, connections.*, $user.*, item.*, loop.*, variables.*)
 * 2. Dashboard / trigger form inputs (context.form, context.dashboard_form) — ALWAYS override workflow/step defaults
 * 3. Per-step downstream default overrides (context.__stepDefaultVars)
 * 4. Workflow-level defaults & runtime upstream variables (context.variables)
 * 5. Explicit empty form values (preserved when no default exists)
 * 6. OpenBao / Vault secret refs (context.__vaultRefs)
 */
export function resolveTemplateVariable(path: string, context: Record<string, any>): unknown {
  const aliasMap = context.__varAliasMap as Record<string, string> | undefined;
  const strippedFormPath = stripFormPrefixPath(path);

  // 1. Direct non-form context paths
  if (strippedFormPath === null) {
    const directVal = get(context, path);
    if (directVal !== undefined) return directVal;
  }

  // 2. Dashboard / trigger form inputs (non-empty values ALWAYS overwrite workflow/step defaults)
  const formLookupKey = strippedFormPath ?? path;
  const fromForm = lookupFormContainer(context.form, formLookupKey, aliasMap);
  if (fromForm !== undefined) return fromForm;

  const fromDashForm = lookupFormContainer(context.dashboard_form, formLookupKey, aliasMap);
  if (fromDashForm !== undefined) return fromDashForm;

  // 3. Per-step explicit downstream override (overridden by Dashboard, overrides workflow default)
  const stepDefaults = context.__stepDefaultVars as Record<string, unknown> | undefined;
  if (stepDefaults) {
    const fromStep = get(stepDefaults, formLookupKey);
    if (fromStep !== undefined) return fromStep;
    const aliased = resolveAliasPath(formLookupKey, aliasMap);
    if (aliased) {
      const fromStepAlias = get(stepDefaults, aliased);
      if (fromStepAlias !== undefined) return fromStepAlias;
    }
  }

  // 4. Workflow-level defaults & upstream runtime variables
  if (context.variables) {
    const fromVars = get(context.variables, formLookupKey);
    if (fromVars !== undefined) return fromVars;
    if (strippedFormPath !== null) {
      const fromExactVars = get(context.variables, path);
      if (fromExactVars !== undefined) return fromExactVars;
    }
    const aliased = resolveAliasPath(formLookupKey, aliasMap);
    if (aliased) {
      const fromVarsAlias = get(context.variables, aliased);
      if (fromVarsAlias !== undefined) return fromVarsAlias;
    }
  }

  // 5. Preserve explicit empty form string if no workflow/step default existed
  if (strippedFormPath !== null) {
    const rawDirect = get(context, path);
    if (rawDirect !== undefined) return rawDirect;
  }
  const rawFormFallback = context.form ? get(context.form, formLookupKey) : undefined;
  if (rawFormFallback !== undefined) return rawFormFallback;
  const rawDashFormFallback = context.dashboard_form
    ? get(context.dashboard_form, formLookupKey)
    : undefined;
  if (rawDashFormFallback !== undefined) return rawDashFormFallback;

  // 6. Vault secret references
  if (context.__vaultRefs && path in context.__vaultRefs) {
    return context.__vaultRefs[path];
  }

  return undefined;
}

/**
 * Replace {{ path.to.variable }} in a string using the context object.
 * Supports direct paths (e.g. steps.step_1.response, auth.token) and falls back
 * to bare downstream form variables (e.g. {{ DB_Table }} -> context.form.DB_Table)
 * and workflow/step default values (context.variables).
 * Preserves escaped tokens \{{ ... }} literally as {{ ... }}.
 * Preserves step-level literal variables and unconfigured variables literally.
 */
export function interpolateTemplate(template: string, context: Record<string, any>): string {
  if (!template || typeof template !== "string") return template;
  return template.replace(/(\\+)?\{\{\s*([^{}]+?)\s*\}\}/g, (fullMatch, slashes, rawPath) => {
    // 1. Escaped syntax: \{{ ... }} -> {{ ... }}
    if (slashes && slashes.length % 2 === 1) {
      const remainingSlashes = slashes.slice(1);
      return `${remainingSlashes}{{ ${rawPath.trim()} }}`;
    }

    const path = String(rawPath).trim();

    // 2. Step-level literal variable exclusion
    const literalVars = context.__stepLiteralVars;
    if (literalVars && (literalVars.has(path) || literalVars.has(rawPath))) {
      return `{{ ${rawPath} }}`;
    }

    const val = resolveTemplateVariable(path, context);
    if (val === undefined) {
      // If the token is an upstream query/calculation expression (not a variable lookup),
      // unwrap it instead of wiping to empty string so queries can execute
      const isCalculation = /\b(SELECT|FROM|WHERE|count\(|LET|RETURN|IF)\b/i.test(path) || /[><=]/.test(path);
      if (isCalculation) {
        return path;
      }
      // Unresolved non-configured variable: send literally instead of blanked!
      return `{{ ${rawPath} }}`;
    }
    if (typeof val === "object") {
      return JSON.stringify(val);
    }
    return String(val);
  });
}

const REPEATED_LIST_KEYS = new Set([
  "fallback_models",
  "backup_models",
  "omit_fields",
  "file_names",
  "record_ids",
]);

/**
 * Recursively evaluate templates in an object or string.
 * Resolves exact-match placeholders to raw data structures and mixed strings via interpolateTemplate.
 */
export function evaluatePayload(
  templateObj: any,
  context: Record<string, any>,
  parentKey?: string
): any {
  if (typeof templateObj === "string") {
    // Check if the entire string is an escaped template e.g. "\{{ steps.foo.response }}"
    const escapedMatch = templateObj.match(/^\\\{\{\s*([^{}]+?)\s*\}\}$/);
    if (escapedMatch) {
      return `{{ ${escapedMatch[1].trim()} }}`;
    }

    // Check if the entire string is exactly a template e.g. "{{ steps.foo.response }}"
    const exactMatch = templateObj.match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
    if (exactMatch) {
      const path = exactMatch[1].trim();

      const literalVars = context.__stepLiteralVars;
      if (literalVars && (literalVars.has(path) || literalVars.has(exactMatch[1]))) {
        return templateObj;
      }

      const val = resolveTemplateVariable(path, context);
      if (val !== undefined) return val;
      const isCalculation = /\b(SELECT|FROM|WHERE|count\(|LET|RETURN|IF)\b/i.test(path) || /[><=]/.test(path);
      if (isCalculation) return path;

      // Unresolved non-configured variable: return templateObj literally
      return templateObj;
    }
    // Otherwise it's a mixed string "bearer {{ token }}"
    return interpolateTemplate(templateObj, context);
  }

  if (Array.isArray(templateObj)) {
    const result: any[] = [];
    for (const item of templateObj) {
      const evaluatedItem = evaluatePayload(item, context);
      const exactPlaceholder =
        typeof item === "string" ? item.trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/) : null;
      if (exactPlaceholder) {
        if (Array.isArray(evaluatedItem)) {
          result.push(...evaluatedItem);
          continue;
        }
        if (typeof evaluatedItem === "string" && evaluatedItem !== item) {
          const trimmed = evaluatedItem.trim();
          if (/^\[.*\]$/s.test(trimmed)) {
            try {
              const parsedArr = JSON.parse(trimmed);
              if (Array.isArray(parsedArr)) {
                result.push(...parsedArr);
                continue;
              }
            } catch {}
          }
          const rawVarPath = exactPlaceholder[1].trim();
          const bareVarName = rawVarPath.replace(/^(?:form|dashboard_form|vars)\./, "");
          const listVarNames: Set<string> | undefined = context?.__listVarNames;
          const isExplicitList =
            Boolean(parentKey && REPEATED_LIST_KEYS.has(parentKey)) ||
            Boolean(listVarNames && (listVarNames.has(rawVarPath) || listVarNames.has(bareVarName)));
          if (isExplicitList && /[\r\n,]/.test(evaluatedItem)) {
            result.push(...parseListFieldValue(evaluatedItem));
            continue;
          }
        }
      }
      result.push(evaluatedItem);
    }
    return result;
  }

  if (templateObj !== null && typeof templateObj === "object") {
    const result: any = {};
    for (const key of Object.keys(templateObj)) {
      const evaluated = evaluatePayload(templateObj[key], context, key);
      if (
        REPEATED_LIST_KEYS.has(key) &&
        typeof evaluated === "string" &&
        typeof templateObj[key] === "string" &&
        templateObj[key].includes("{{") &&
        !/^\s*\{\{[^{}]+\}\}\s*$/.test(evaluated)
      ) {
        result[key] = parseListFieldValue(evaluated);
      } else {
        result[key] = evaluated;
      }
    }
    return result;
  }

  return templateObj;
}

function parseJsonString(value: any): any {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || !/^[\[{]/.test(trimmed)) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function evaluateJsonOrTemplateObject(
  rawTemplate: string | undefined,
  context: Record<string, any>
): Record<string, any> {
  const trimmed = (rawTemplate || "").trim();
  if (!trimmed || trimmed === "{}") return {};

  const exactMatch = trimmed.match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
  if (exactMatch) {
    const evaluated = evaluatePayload(trimmed, context);
    if (evaluated && typeof evaluated === "object" && !Array.isArray(evaluated)) {
      return evaluated;
    }
    if (typeof evaluated === "string") {
      try {
        const parsed = JSON.parse(evaluated);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch {}
    }
    return { value: evaluated };
  }

  try {
    const parsed = safeJsonParseWithEscapes(trimmed);
    const evaluated = evaluatePayload(parsed, context);
    if (evaluated && typeof evaluated === "object" && !Array.isArray(evaluated)) {
      return evaluated;
    }
    return { value: evaluated };
  } catch {
    try {
      const interpolated = interpolateTemplate(trimmed, context);
      const parsed = JSON.parse(interpolated);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {}
  }

  return {};
}


function sanitizeAuthVarName(raw?: string): string {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^\{\{\s*|\s*\}\}$/g, "")
    .replace(/^(vars|auth)\./, "")
    .replace(/[^a-zA-Z0-9_]/g, "");
}

function buildAuthVarProducerMap(steps: WorkflowStep[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of steps) {
    if (s.type === "oauth_token") {
      const outVar = sanitizeAuthVarName(s.tokenOutputVar);
      if (outVar) {
        map.set(outVar, s.id);
      }
    }
  }
  return map;
}

function collectImplicitAuthStepDeps(
  step: WorkflowStep,
  stepIdSet: Set<string>,
  authVarMap: Map<string, string>
): string[] {
  const deps: string[] = [];
  if (step.authType === "auth_step") {
    if (step.authStepId && stepIdSet.has(step.authStepId) && step.authStepId !== step.id) {
      deps.push(step.authStepId);
    }
    const cleanVar = sanitizeAuthVarName(step.authTokenVar);
    const prod = cleanVar ? authVarMap.get(cleanVar) : undefined;
    if (prod && prod !== step.id) deps.push(prod);
  }
  if (authVarMap.size > 0 && step.type !== "oauth_token") {
    const authBlob = [
      step.bearerToken,
      step.headersTemplate,
      step.requestBodyTemplate,
      step.restUrl,
      step.authUsername,
      step.authPassword,
      (step as any).surrealQuery,
    ]
      .filter((x): x is string => typeof x === "string" && x.includes("{{"))
      .join("\n");
    for (const m of authBlob.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
      const token = (m[1] || "").trim();
      const parts = token.split(".");
      const candidate =
        parts[0] === "vars" || parts[0] === "auth" ? parts[1] : parts[0];
      const prod = candidate ? authVarMap.get(candidate) : undefined;
      if (prod && prod !== step.id) deps.push(prod);
    }
  }
  return deps;
}

/**
 * Topologically sort workflow steps so that all upstream dependencies (sourceStepIds
 * and implicit Authentication step token consumers) execute before the steps that consume them.
 * Cycles gracefully fall back to linear order.
 */
export function sortStepsTopologically(steps: WorkflowStep[]): WorkflowStep[] {
  if (!steps || steps.length <= 1) return steps || [];

  const stepMap = new Map<string, WorkflowStep>();
  steps.forEach((s) => stepMap.set(s.id, s));
  const stepIdSet = new Set(stepMap.keys());
  const authVarMap = buildAuthVarProducerMap(steps);

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: WorkflowStep[] = [];

  function visit(stepId: string) {
    if (visited.has(stepId)) return;
    if (visiting.has(stepId)) {
      return; // Cycle detected: avoid infinite recursion
    }
    visiting.add(stepId);
    const step = stepMap.get(stepId);
    if (step) {
      const upstreamIds = new Set<string>();
      if (Array.isArray(step.sourceStepIds)) {
        for (const srcId of step.sourceStepIds) {
          if (stepMap.has(srcId) && srcId !== step.id) upstreamIds.add(srcId);
        }
      }
      for (const authDepId of collectImplicitAuthStepDeps(step, stepIdSet, authVarMap)) {
        if (stepMap.has(authDepId) && authDepId !== step.id) upstreamIds.add(authDepId);
      }
      for (const srcId of upstreamIds) {
        visit(srcId);
      }
    }
    visiting.delete(stepId);
    visited.add(stepId);
    if (step) sorted.push(step);
  }

  for (const step of steps) {
    visit(step.id);
  }

  return sorted.length === steps.length ? sorted : steps;
}

/**
 * Control-flow and security gate steps that act as sequential barriers in wave scheduling.
 * Regular data/service steps (gRPC, REST, DB, S3, Transform, Join, Timer, etc.) schedule
 * purely by explicit graph/template dependencies so unconnected steps run concurrently.
 */
export function isBarrierStep(step: WorkflowStep, _workflowDirection?: "read" | "write"): boolean {
  return (
    step.type === "approval" ||
    step.type === "loop" ||
    step.type === "oauth_token" ||
    step.type === "authz"
  );
}

/**
 * Partition topologically ordered steps into parallel execution waves.
 * Unconnected steps without dependencies between them execute concurrently in the same wave;
 * steps connected via `sourceStepIds`, `{{ steps.<id>.* }}`, or upstream variable references
 * execute sequentially in topological order.
 */
export function buildExecutionWaves(
  orderedSteps: WorkflowStep[],
  workflowDirection?: "read" | "write"
): WorkflowStep[][] {
  if (!orderedSteps || orderedSteps.length === 0) return [];
  if (orderedSteps.length === 1) return [[orderedSteps[0]]];

  const stepIdSet = new Set(orderedSteps.map((s) => s.id));
  const authVarMap = buildAuthVarProducerMap(orderedSteps);
  const varProducers = new Map<string, Array<{ stepId: string; idx: number }>>();

  orderedSteps.forEach((s, idx) => {
    if (s.type === "oauth_token") {
      const outVar = sanitizeAuthVarName(s.tokenOutputVar);
      if (outVar) {
        const list = varProducers.get(outVar) || [];
        list.push({ stepId: s.id, idx });
        varProducers.set(outVar, list);
      }
    }
    if (!Array.isArray(s.variables)) return;
    for (const v of s.variables) {
      if (v && v.direction === "up") {
        const cleanAlias = (v.alias || "").trim().replace(/^\{\{\s*|\s*\}\}$/g, "");
        const cleanName = (v.name || "").trim().replace(/^\{\{\s*|\s*\}\}$/g, "");
        for (const key of [cleanAlias, cleanName]) {
          if (!key) continue;
          let list = varProducers.get(key);
          if (!list) {
            list = [];
            varProducers.set(key, list);
          }
          list.push({ stepId: s.id, idx });
        }
      }
    }
  });

  const depsMap = new Map<string, Set<string>>();
  orderedSteps.forEach((s, idx) => {
    const deps = new Set<string>();
    if (Array.isArray(s.sourceStepIds)) {
      for (const srcId of s.sourceStepIds) {
        if (stepIdSet.has(srcId) && srcId !== s.id) deps.add(srcId);
      }
    }
    for (const authDepId of collectImplicitAuthStepDeps(s, stepIdSet, authVarMap)) {
      if (stepIdSet.has(authDepId) && authDepId !== s.id) deps.add(authDepId);
    }

    const blob = JSON.stringify(s);
    for (const m of blob.matchAll(/\bsteps\.([a-zA-Z0-9_-]+)/g)) {
      const refId = m[1];
      if (stepIdSet.has(refId) && refId !== s.id) deps.add(refId);
    }

    for (const m of blob.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
      const parts = (m[1] || "").split(".");
      const root = parts[0] === "vars" || parts[0] === "auth" ? (parts[1] || parts[0]) : parts[0];
      const producers = varProducers.get(root);
      if (producers) {
        for (let i = producers.length - 1; i >= 0; i--) {
          if (producers[i].idx < idx && producers[i].stepId !== s.id) {
            deps.add(producers[i].stepId);
            break;
          }
        }
      }
    }

    for (const m of blob.matchAll(/\bvariables\.([a-zA-Z0-9_-]+)/g)) {
      const varName = m[1];
      const producers = varProducers.get(varName);
      if (producers) {
        for (let i = producers.length - 1; i >= 0; i--) {
          if (producers[i].idx < idx && producers[i].stepId !== s.id) {
            deps.add(producers[i].stepId);
            break;
          }
        }
      }
    }

    depsMap.set(s.id, deps);
  });

  const waves: WorkflowStep[][] = [];
  const completed = new Set<string>();
  let segment: WorkflowStep[] = [];

  const flushSegment = () => {
    if (segment.length === 0) return;
    let pending = segment;
    segment = [];
    while (pending.length > 0) {
      const ready: WorkflowStep[] = [];
      const nextPending: WorkflowStep[] = [];
      for (const s of pending) {
        const deps = depsMap.get(s.id);
        let allMet = true;
        if (deps) {
          for (const d of deps) {
            if (!completed.has(d)) {
              allMet = false;
              break;
            }
          }
        }
        if (allMet) {
          ready.push(s);
        } else {
          nextPending.push(s);
        }
      }
      if (ready.length === 0) {
        // Cycle fallback: advance one step to guarantee forward progress
        const forced = nextPending.shift()!;
        waves.push([forced]);
        completed.add(forced.id);
        pending = nextPending;
      } else {
        waves.push(ready);
        for (const r of ready) completed.add(r.id);
        pending = nextPending;
      }
    }
  };

  for (const s of orderedSteps) {
    if (isBarrierStep(s, workflowDirection)) {
      flushSegment();
      waves.push([s]);
      completed.add(s.id);
    } else {
      segment.push(s);
    }
  }
  flushSegment();

  return waves;
}

function normalizeVisualData(value: any): any[] {
  let data = parseJsonString(value);

  if (data && typeof data === "object" && !Array.isArray(data)) {
    const arrayKey = Object.keys(data).find((key) => Array.isArray(data[key]));
    if (arrayKey) data = data[arrayKey];
  }

  if (!Array.isArray(data)) {
    data = data !== undefined && data !== null ? [data] : [];
  }

  while (Array.isArray(data) && data.length === 1) {
    const first = parseJsonString(data[0]);
    if (!Array.isArray(first)) break;
    data = first;
  }

  return data.map(parseJsonString);
}

interface WorkflowResumeState {
  existingRunRecord: WorkflowRun;
  completedStepIds: Set<string>;
}

function extractRunDbId(rawId: unknown): string {
  const str = typeof rawId === "object" && rawId !== null ? String(rawId) : String(rawId || "");
  const stripped = str.includes(":") ? str.split(":").slice(1).join(":") : str;
  return stripped.replace(/[⟨⟩]/g, "").trim();
}

function applyUpstreamStepVariables(
  step: WorkflowStep,
  context: Record<string, any>,
  stepLogs?: WorkflowRunLog[]
): void {
  const stepResponse = context.steps?.[step.id]?.response;
  if (stepResponse === undefined || !Array.isArray(step.variables)) return;
  if (!context.variables) context.variables = {};
  for (const v of step.variables) {
    if (v.direction === "up") {
      const rawName = (v.name || "").trim().replace(/^\{\{\s*|\s*\}\}$/g, "");
      const val =
        rawName && rawName !== "response" && rawName !== "data"
          ? resolveSubPath(stepResponse, rawName) ?? stepResponse
          : stepResponse;

      if (v.alias && v.alias.trim()) {
        const cleanAlias = v.alias.trim().replace(/^\{\{\s*|\s*\}\}$/g, "");
        context.variables[cleanAlias] = val;
      }
      if (v.name && v.name.trim()) {
        const cleanName = v.name.trim().replace(/^\{\{\s*|\s*\}\}$/g, "");
        context.variables[cleanName] = val;
      }
    }
  }
  if (stepLogs && stepLogs.length > 0) {
    const lastStepLog = stepLogs[stepLogs.length - 1];
    if (lastStepLog) {
      (lastStepLog as any).variables = { ...(context.variables || {}) };
    }
  }
}

export async function runWorkflowBackground(workflow: WorkflowDefinition, runId: string, customContext: Record<string, any> = {}, dbOverride?: any) {
  return Sentry.startSpan(
    {
      name: `workflow.run: ${workflow.name}`,
      op: "workflow.run",
      attributes: {
        "workflow.id": workflow.id || "",
        "workflow.name": workflow.name,
        "workflow.run_id": runId,
        "workflow.step_count": workflow.steps.length,
      },
    },
    async () => _runWorkflowBackground(workflow, runId, customContext, dbOverride),
  );
}

async function _runWorkflowBackground(
  workflow: WorkflowDefinition,
  runId: string,
  customContext: Record<string, any> = {},
  dbOverride?: any,
  resumeState?: WorkflowResumeState
) {
  const db = dbOverride || (await getDb());
  
  const rawWfId = workflow.id ? (typeof workflow.id === "object" ? (workflow.id as any).toString() : String(workflow.id)) : "";
  const cleanWfId = rawWfId.replace(/[⟨⟩]/g, "");

  const baseCtx = resumeState ? (resumeState.existingRunRecord.context || {}) : customContext;
  const triggerOrigin = (resumeState
    ? resumeState.existingRunRecord.triggerOrigin
    : customContext?.__triggerOrigin) as RunTriggerOrigin | undefined;

  const formPayload = baseCtx.form || {};
  const userContext = baseCtx.$user || customContext?.$user || createDefaultWorkflowUserContext();
  let context: {
    steps: any;
    auth: any;
    form: any;
    dashboard_form: any;
    $user: any;
    variables?: Record<string, any>;
    [key: string]: any;
  } = {
    steps: {} as any,
    auth: {} as any,
    form: formPayload,
    dashboard_form: formPayload,
    $user: userContext,
    variables: {},
    ...baseCtx,
  };
  if (!context.$user) {
    context.$user = userContext;
  }
  if (!context.steps || typeof context.steps !== "object") context.steps = {};
  if (!context.auth || typeof context.auth !== "object") context.auth = {};
  if (!context.variables || typeof context.variables !== "object") context.variables = {};
  if (!context.vars || typeof context.vars !== "object") context.vars = {};
  if (!context.authSteps || typeof context.authSteps !== "object") context.authSteps = {};

  // Collect secret/password input variable names and auth-step output token variable names
  // so persisted workflow_run records never store cleartext end-user passwords or raw JWTs.
  const secretInputVarNames = new Set<string>();
  const listVarNames = new Set<string>();
  const authOutputVarNames = new Set<string>();
  const oauthStepIds = new Set<string>();
  const collectSecretTokensFromTemplate = (tpl?: unknown) => {
    if (typeof tpl !== "string" || !tpl.includes("{{")) return;
    for (const m of tpl.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
      const raw = (m[1] || "").trim();
      const clean = raw.replace(/^(form|dashboard_form)\./, "");
      if (clean && !clean.includes(".")) secretInputVarNames.add(clean);
    }
  };
  for (const wv of Array.isArray(workflow.variables) ? workflow.variables : []) {
    if (wv?.type === "password" && wv.name) {
      secretInputVarNames.add(wv.name.trim().replace(/^(form|dashboard_form)\./, ""));
    }
    if (wv?.type === "list") {
      if (wv.name) listVarNames.add(wv.name.trim().replace(/^(form|dashboard_form)\./, ""));
      if (wv.alias) listVarNames.add(wv.alias.trim());
    }
  }
  for (const st of Array.isArray(workflow.steps) ? workflow.steps : []) {
    if (st?.type === "oauth_token") {
      oauthStepIds.add(st.id);
      const outVar = sanitizeAuthVarName(st.tokenOutputVar);
      if (outVar) authOutputVarNames.add(outVar);
    }
    collectSecretTokensFromTemplate(st?.tokenPassword);
    collectSecretTokensFromTemplate(st?.tokenClientSecret);
    collectSecretTokensFromTemplate(st?.authPassword);
    for (const sv of Array.isArray(st?.variables) ? st.variables : []) {
      if (sv?.type === "password" && sv.name) {
        secretInputVarNames.add(sv.name.trim().replace(/^(form|dashboard_form)\./, ""));
      }
      if (sv?.type === "list") {
        if (sv.name) listVarNames.add(sv.name.trim().replace(/^(form|dashboard_form)\./, ""));
        if (sv.alias) listVarNames.add(sv.alias.trim());
      }
    }
  }
  if (listVarNames.size > 0) {
    context.__listVarNames = listVarNames;
  }

  const maskTokenForStorage = (val: unknown): unknown => {
    if (typeof val !== "string" || !val) return val;
    return val.length > 20 ? `${val.slice(0, 10)}...${val.slice(-6)}` : "***";
  };

  const redactRecordSecrets = (obj: Record<string, any> | undefined): Record<string, any> | undefined => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
    if (secretInputVarNames.size === 0) return obj;
    let copied: Record<string, any> | null = null;
    for (const key of Object.keys(obj)) {
      if (secretInputVarNames.has(key) && obj[key] !== undefined && obj[key] !== "") {
        if (!copied) copied = { ...obj };
        copied[key] = "[redacted]";
      }
    }
    return copied || obj;
  };

  const sanitizeContextForStorage = (ctx: Record<string, any>) => {
    const { __vaultRefs, __stepLiteralVars, __triggerOrigin, __listVarNames, ...rest } = ctx || {};
    const out: Record<string, any> = { ...rest };

    if (secretInputVarNames.size > 0) {
      if (out.form) out.form = redactRecordSecrets(out.form);
      if (out.dashboard_form) out.dashboard_form = redactRecordSecrets(out.dashboard_form);
      if (out.variables) out.variables = redactRecordSecrets(out.variables);
      for (const secretName of secretInputVarNames) {
        if (secretName in out && out[secretName] !== undefined && out[secretName] !== "") {
          out[secretName] = "[redacted]";
        }
      }
    }

    if (oauthStepIds.size > 0 || authOutputVarNames.size > 0) {
      if (out.access_token) out.access_token = maskTokenForStorage(out.access_token);
      if (out.token) out.token = maskTokenForStorage(out.token);
      if (out.auth && typeof out.auth === "object") {
        const safeAuth: Record<string, any> = { ...out.auth };
        if (safeAuth.token) safeAuth.token = maskTokenForStorage(safeAuth.token);
        if (safeAuth.access_token) safeAuth.access_token = maskTokenForStorage(safeAuth.access_token);
        for (const outVar of authOutputVarNames) {
          if (safeAuth[outVar]) safeAuth[outVar] = maskTokenForStorage(safeAuth[outVar]);
        }
        delete safeAuth.response;
        out.auth = safeAuth;
      }
      if (out.vars && typeof out.vars === "object") {
        const safeVars: Record<string, any> = { ...out.vars };
        for (const outVar of authOutputVarNames) {
          if (safeVars[outVar]) safeVars[outVar] = maskTokenForStorage(safeVars[outVar]);
        }
        out.vars = safeVars;
      }
      for (const outVar of authOutputVarNames) {
        if (out[outVar]) out[outVar] = maskTokenForStorage(out[outVar]);
      }
      if (out.authSteps && typeof out.authSteps === "object") {
        const safeAuthSteps: Record<string, any> = {};
        for (const [k, v] of Object.entries(out.authSteps as Record<string, any>)) {
          safeAuthSteps[k] = v && typeof v === "object"
            ? { ...v, token: maskTokenForStorage(v.token), header: v.header ? `${v.prefix || "Bearer "}${maskTokenForStorage(v.token)}` : undefined }
            : v;
        }
        out.authSteps = safeAuthSteps;
      }
      if (out.oauth && typeof out.oauth === "object") {
        const safeOauth: Record<string, any> = {};
        for (const [k, v] of Object.entries(out.oauth as Record<string, any>)) {
          safeOauth[k] = v && typeof v === "object"
            ? {
                ...(v.token ? { token: maskTokenForStorage(v.token) } : {}),
                ...(v.access_token ? { access_token: maskTokenForStorage(v.access_token) } : {}),
              }
            : v;
        }
        out.oauth = safeOauth;
      }
      if (out.connections && typeof out.connections === "object") {
        const safeConns: Record<string, any> = {};
        for (const [k, v] of Object.entries(out.connections as Record<string, any>)) {
          safeConns[k] = v && typeof v === "object"
            ? {
                ...(v.token ? { token: maskTokenForStorage(v.token) } : {}),
                ...(v.access_token ? { access_token: maskTokenForStorage(v.access_token) } : {}),
              }
            : v;
        }
        out.connections = safeConns;
      }
      if (out.steps && typeof out.steps === "object") {
        const safeSteps: Record<string, any> = { ...out.steps };
        for (const sId of oauthStepIds) {
          if (safeSteps[sId]?.response) {
            const resp = safeSteps[sId].response;
            safeSteps[sId] = {
              ...safeSteps[sId],
              response: {
                ...resp,
                ...(resp.access_token ? { access_token: maskTokenForStorage(resp.access_token) } : {}),
                ...(resp.token ? { token: maskTokenForStorage(resp.token) } : {}),
                raw: undefined,
              },
            };
          }
        }
        out.steps = safeSteps;
      }
    }

    return out;
  };

  const completedStepIdSet = new Set<string>(
    resumeState
      ? Array.from(resumeState.completedStepIds)
      : []
  );

  const runRecord: WorkflowRun = resumeState
    ? {
        ...resumeState.existingRunRecord,
        id: runId,
        workflowId: resumeState.existingRunRecord.workflowId || cleanWfId,
        workflowName: resumeState.existingRunRecord.workflowName || workflow.name,
        status: "running",
        pendingApproval: null,
        completedStepIds: Array.from(completedStepIdSet),
        logs: Array.isArray(resumeState.existingRunRecord.logs) ? [...resumeState.existingRunRecord.logs] : [],
        approvalHistory: Array.isArray(resumeState.existingRunRecord.approvalHistory)
          ? [...resumeState.existingRunRecord.approvalHistory]
          : [],
      }
    : {
        id: runId,
        workflowId: cleanWfId,
        workflowName: workflow.name,
        status: "running",
        startTime: new Date().toISOString(),
        ...(triggerOrigin ? { triggerOrigin } : {}),
        pendingApproval: null,
        approvalHistory: [],
        completedStepIds: [],
        context: sanitizeContextForStorage(context),
        logs: [],
      };
  const pushStepLog = (entry: WorkflowRunLog) => {
    Array.prototype.push.call(runRecord.logs, { timestamp: new Date().toISOString(), ...entry });
  };

  const dbId = extractRunDbId(runId);
  const runRecordId = new RecordId("workflow_run", dbId);

  if (!resumeState) {
    // Create initial run record in DB
    const { id: _runId, ...dataWithoutId } = runRecord;
    await db.query("CREATE $id CONTENT $data", { id: runRecordId, data: dataWithoutId });
  }

  let intermediateDirty = false;
  let isTerminalRunState = false;
  let intermediateTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightIntermediate: Promise<void> | null = null;

  const flushIntermediateState = () => {
    if (intermediateTimer) {
      clearTimeout(intermediateTimer);
      intermediateTimer = undefined;
    }
    if (!intermediateDirty || isTerminalRunState) return;
    intermediateDirty = false;
    const snapshot = {
      status: runRecord.status,
      logs: truncateIntermediateLogs(runRecord.logs),
    };
    inFlightIntermediate = db
      .query("UPDATE $id MERGE $data", {
        id: runRecordId,
        data: snapshot,
      })
      .catch((e: any) => {
        console.warn(`[ENGINE] Intermediate run update failed: ${e.message}`);
      })
      .finally(() => {
        inFlightIntermediate = null;
        if (intermediateDirty && !isTerminalRunState && !intermediateTimer) {
          intermediateTimer = setTimeout(flushIntermediateState, 250);
        }
      });
  };

  const saveRunState = async (terminal = false) => {
    if (terminal) {
      isTerminalRunState = true;
      intermediateDirty = false;
      if (intermediateTimer) {
        clearTimeout(intermediateTimer);
        intermediateTimer = undefined;
      }
      if (inFlightIntermediate) {
        await inFlightIntermediate;
      }
      runRecord.context = sanitizeContextForStorage(context);
      const { id: _ignore, ...data } = runRecord;
      try {
        await db.query("UPDATE $id CONTENT $data", { id: runRecordId, data });
      } catch (e: any) {
        console.error(`[ENGINE] Failed to save terminal run record: ${e.message}`);
      }
    } else {
      if (isTerminalRunState) return;
      intermediateDirty = true;
      if (!intermediateTimer && !inFlightIntermediate) {
        intermediateTimer = setTimeout(flushIntermediateState, 250);
      }
    }
  };

  if (!resumeState) {
    emitWorkflowEvent(runId, cleanWfId || "", "workflow_start", {
      runId,
      workflowId: cleanWfId,
      startTime: runRecord.startTime,
    });
  }

  // Check read-workflow response cache (bypass whenever an approval gate or dry-run step is present or resuming)
  const hasApprovalStep = (workflow.steps || []).some((s) => s.type === "approval");
  const hasDryRunStep = (workflow.steps || []).some((s) => Boolean(s.dryRun && isExternalStepType(s.type)));
  const cacheTtl = Number((workflow as any).cacheTtlSeconds || 0);
  const isReadWorkflow = workflow.direction === "read" || (workflow.steps && workflow.steps.every(s => (s as any).direction !== "write"));
  let cacheKey: string | null = null;
  if (!resumeState && !hasApprovalStep && !hasDryRunStep && cacheTtl > 0 && isReadWorkflow && cleanWfId) {
    const usesUserInSteps = /\$user\b/.test(JSON.stringify(workflow.steps || []));
    const { $user: _dropUser, form: ctxForm, dashboard_form: ctxDashForm, ...otherCtxKeys } = customContext || {};
    const keyPayload: Record<string, any> = {
      form: ctxForm || {},
      dashboard_form: ctxDashForm || {},
      ...otherCtxKeys,
    };
    if (usesUserInSteps) {
      keyPayload.user = {
        sub: userContext?.sub || "anonymous",
        roles: userContext?.roles || [],
        groups: userContext?.groups || [],
      };
    }
    const digest = createHash("sha1").update(JSON.stringify(keyPayload)).digest("hex");
    cacheKey = `wf_cache:${cleanWfId}:${digest}`;
    const cachedResponse = await getCache(cacheKey);
    if (cachedResponse) {
      try {
        const cachedData = JSON.parse(cachedResponse);
        runRecord.status = "completed";
        runRecord.endTime = new Date().toISOString();
        if (cachedData.context) {
          context = { ...context, ...cachedData.context };
        }
        runRecord.logs = cachedData.logs || [];
        await saveRunState(true);
        emitWorkflowEvent(runId, workflow.id || "", "workflow_complete", {
          runId,
          workflowId: workflow.id,
          status: "completed",
          fromCache: true,
          endTime: runRecord.endTime,
        });
        return;
      } catch {}
    }
  }

  console.log("runWorkflowBackground called. Workflow object keys:", Object.keys(workflow));

  console.log("Proto content exists?", !!workflow.protoContent, "Length:", workflow.protoContent?.length);
  
  try {
    const { protoContent: storedProtoContent, protoId, caId, serverAddress, useTls: legacyUseTls, steps, authConfig, connectionId } = workflow;
    const ACCEPT_ALL_CA = "__accept_all__";
    const defaultCaId = caId || (legacyUseTls ? ACCEPT_ALL_CA : "");
    const useTls = defaultCaId !== "";

    // Per-run caches for connections, proto files, and CA certs (Promise-based so parallel steps dedupe lookups)
    const runConnCache = new Map<string, Promise<any | null>>();
    const resolveRunConnection = (rawId: string): Promise<any | null> => {
      const connDbId = String(rawId || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
      if (!connDbId) return Promise.resolve(null);
      const existing = runConnCache.get(connDbId);
      if (existing) return existing;
      const p = (async () => {
        const connRecord = await db.select(new RecordId("connection", connDbId));
        const rawConn = Array.isArray(connRecord) ? connRecord[0] : connRecord;
        if (!rawConn) return null;
        return await resolveObjectSecrets(normalizeConnection(rawConn));
      })().catch((err) => {
        runConnCache.delete(connDbId);
        throw err;
      });
      runConnCache.set(connDbId, p);
      return p;
    };

    const runProtoCache = new Map<string, Promise<any | null>>();
    const resolveRunProto = (rawId: string): Promise<any | null> => {
      const protoDbId = String(rawId || "").replace(/^proto_file:/, "").replace(/[⟨⟩]/g, "").trim();
      if (!protoDbId) return Promise.resolve(null);
      const existing = runProtoCache.get(protoDbId);
      if (existing) return existing;
      const p = (async () => {
        const protoRecord = await db.select(new RecordId("proto_file", protoDbId));
        const protoFile = Array.isArray(protoRecord) ? protoRecord[0] : protoRecord;
        return protoFile || null;
      })().catch((err) => {
        runProtoCache.delete(protoDbId);
        throw err;
      });
      runProtoCache.set(protoDbId, p);
      return p;
    };

    const runReflectionCache = new Map<string, Promise<{ descriptorSet?: string; error?: string }>>();
    const resolveRunGrpcReflection = (opts: {
      serverAddress: string;
      useTls: boolean;
      caId: string;
      caCert?: string;
      acceptInvalidCert?: boolean;
      metadata?: Record<string, string>;
      timeoutMs?: number;
    }): Promise<{ descriptorSet?: string; error?: string }> => {
      const addr = (opts.serverAddress || "").trim();
      if (!addr) {
        return Promise.resolve({ error: "gRPC server address is empty" });
      }
      const effectiveReflTimeoutMs =
        Number(opts.timeoutMs) > 0 ? Math.min(8000, Math.max(50, Number(opts.timeoutMs))) : 8000;
      const cacheKey = `${addr}|${opts.useTls ? "1" : "0"}|${opts.caId || ""}|${opts.acceptInvalidCert ? "1" : "0"}`;
      const existing = runReflectionCache.get(cacheKey);
      if (existing) {
        if (effectiveReflTimeoutMs >= 8000) return existing;
        return new Promise((resolve) => {
          let done = false;
          const timer = setTimeout(() => {
            if (!done) {
              done = true;
              resolve({ error: `gRPC reflection timed out after ${effectiveReflTimeoutMs}ms` });
            }
          }, effectiveReflTimeoutMs);
          existing.then((res) => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              resolve(res);
            }
          });
        });
      }
      const p = reflectGrpcServices({
        serverAddress: addr,
        useTls: opts.useTls,
        caCert: opts.caCert,
        acceptInvalidCert: opts.acceptInvalidCert,
        metadata: opts.metadata,
        timeoutMs: effectiveReflTimeoutMs,
      })
        .then((schema) => ({ descriptorSet: schema.descriptorSet }))
        .catch((err: any) => ({ error: err?.message || String(err) }));
      runReflectionCache.set(cacheKey, p);
      return p;
    };

    let protoContent = storedProtoContent || "";
    if (protoId) {
      console.log(`[ENGINE] Fetching workflow proto by ID: ${protoId}`);
      try {
        const protoFile = await resolveRunProto(protoId);
        if (protoFile && protoFile.content) {
          protoContent = protoFile.content;
        }
      } catch (err: any) {
        console.error(`[ENGINE] Failed to resolve proto file by ID ${protoId}:`, err);
      }
    }

    // Fetch CA cert PEM if a CA is configured
    const caCertCache = new Map<string, Promise<string | undefined>>();
    const resolveCaCert = (selectedCaId: string): Promise<string | undefined> => {
      if (!selectedCaId || selectedCaId === ACCEPT_ALL_CA) return Promise.resolve(undefined);
      const existing = caCertCache.get(selectedCaId);
      if (existing) return existing;
      const p = (async () => {
        console.log(`[ENGINE] Fetching CA cert by ID: ${selectedCaId}`);
        try {
          const caDbId = selectedCaId.includes(":") ? selectedCaId.split(":")[1] : selectedCaId;
          const caRecord = await db.select(new RecordId("ca_cert", caDbId));
          const caFile = Array.isArray(caRecord) ? caRecord[0] : caRecord;
          if (caFile && caFile.content) {
            console.log(`[ENGINE] CA cert loaded: ${caFile.name || caDbId}`);
            return caFile.content as string;
          }
        } catch (err: any) {
          console.error(`[ENGINE] Failed to resolve CA cert by ID ${selectedCaId}:`, err);
        }
        return undefined;
      })();
      caCertCache.set(selectedCaId, p);
      return p;
    };
    const caCert = await resolveCaCert(defaultCaId);

    const parsedProto = parseProtoContent(protoContent);

    // 1. Perform Authentication if configured
    const tokenCache = new Map<string, { header?: string; token?: string; response?: any; name?: string }>();
    let authToken: string | undefined;
    if (connectionId) {
      console.log(`[AUTH] Fetching connection details for ID: ${connectionId}`);
      try {
        const connDbId = (connectionId.includes(":") ? connectionId.split(":")[1] : connectionId).replace(/[⟨⟩]/g, "").trim();
        const connection = await resolveRunConnection(connDbId);
        
        if (connection) {
          const conn = connection as any;
          console.log(`[AUTH] Resolving workflow connection auth: ${connection.name}`);

          if (conn.authType === "bearer" && conn.bearerToken) {
            authToken = conn.bearerToken;
            context.auth = { token: authToken, access_token: authToken };
            context.access_token = authToken;
            context.token = authToken;
            tokenCache.set(connDbId, { header: `Bearer ${authToken}`, token: authToken, name: connection.name });
          } else if (conn.authType === "basic" && (conn.username || conn.password)) {
            authToken = Buffer.from(`${conn.username || ""}:${conn.password || ""}`).toString("base64");
            context.auth = { token: authToken, access_token: authToken };
            context.access_token = authToken;
            context.token = authToken;
            tokenCache.set(connDbId, { header: `Basic ${authToken}`, token: authToken, name: connection.name });
          } else if (conn.authType === "oauth" || conn.tokenUrl) {
            const cachedGlobal = getGlobalOAuthToken(connDbId, conn.updated_at);
            if (cachedGlobal) {
              authToken = cachedGlobal.token;
              context.auth = { token: authToken, access_token: authToken, response: cachedGlobal.response };
              context.access_token = authToken;
              context.token = authToken;
              context.connections = context.connections || {};
              context.connections[connDbId] = { token: authToken, access_token: authToken, response: cachedGlobal.response };
              context.connections[`connection:${connDbId}`] = { token: authToken, access_token: authToken, response: cachedGlobal.response };
              tokenCache.set(connDbId, { header: cachedGlobal.header, token: authToken, response: cachedGlobal.response, name: cachedGlobal.name || connection.name });
            } else {
              const tokenRes = await fetchPreRequestToken({
                tokenUrl: conn.tokenUrl,
                tokenMethod: conn.tokenMethod,
                tokenAuthScheme: conn.tokenAuthScheme,
                tokenUsername: conn.tokenUsername,
                tokenPassword: conn.tokenPassword,
                tokenBearerToken: conn.tokenBearerToken,
                tokenGrantType: conn.tokenGrantType,
                tokenClientId: conn.tokenClientId,
                tokenClientSecret: conn.tokenClientSecret,
                tokenScope: conn.tokenScope,
                tokenContentType: conn.tokenContentType,
                tokenBody: conn.tokenBody,
                tokenHeaders: conn.tokenHeaders,
                tokenPath: conn.tokenPath,
                caId: conn.caId,
                acceptInvalidCert: conn.acceptInvalidCert,
              });

              if (!tokenRes.success) {
                throw new Error(tokenRes.error);
              }

              authToken = tokenRes.token;
              const prefix = conn.tokenHeaderPrefix !== undefined ? conn.tokenHeaderPrefix : "Bearer ";
              const header = `${prefix}${authToken}`;
              context.auth = { token: authToken, access_token: authToken, response: tokenRes.response };
              context.access_token = authToken;
              context.token = authToken;
              context.connections = context.connections || {};
              context.connections[connDbId] = { token: authToken, access_token: authToken, response: tokenRes.response };
              context.connections[`connection:${connDbId}`] = { token: authToken, access_token: authToken, response: tokenRes.response };
              tokenCache.set(connDbId, { header, token: authToken, response: tokenRes.response, name: connection.name });
              if (authToken) {
                setGlobalOAuthToken(connDbId, conn.updated_at, {
                  header,
                  token: authToken,
                  response: tokenRes.response,
                  name: connection.name,
                });
              }
              console.log(`[AUTH] Success. Connection token obtained.`);
            }
          }
        } else {
          throw new Error(`Connection ${connectionId} not found in database`);
        }
      } catch (err: any) {
        throw new Error(`Connection Setup Error: ${err.message}`);
      }
    } else if (authConfig) {
      if (authConfig.type === "static") {
        console.log(`[AUTH] Using static token`);
        authToken = authConfig.bearerToken;
        context.auth = { token: authToken, access_token: authToken };
        context.access_token = authToken;
        context.token = authToken;
      } else if (authConfig.type === "grpc") {
        console.log(`[AUTH] Executing gRPC auth call: ${authConfig.serviceName}.${authConfig.methodName}`);
        try {
          const authPayload = JSON.parse(authConfig.requestTemplate || "{}");
          const authResult = await executeGrpcCall({
            protoContent,
            serverAddress,
            useTls,
            caCert,
            acceptInvalidCert: defaultCaId === ACCEPT_ALL_CA,
            serviceName: authConfig.serviceName!,
            methodName: authConfig.methodName!,
            requestBody: authPayload,
          });

          if (authResult.success) {
            authToken = get(authResult.data, authConfig.tokenPath);
            context.auth = { token: authToken, access_token: authToken, response: authResult.data };
            context.access_token = authToken;
            context.token = authToken;
            console.log(`[AUTH] Success. Token obtained.`);
          } else {
            throw new Error(`Authentication failed: ${authResult.error}`);
          }
        } catch (err: any) {
          throw new Error(`Auth Setup Error: ${err.message}`);
        }
      } else if (authConfig.type === "rest") {
        console.log(`[AUTH] Executing REST auth call: ${authConfig.method} ${authConfig.url}`);
        try {
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
          };

          if (authConfig.authScheme === "basic" && (authConfig.username || authConfig.password)) {
            const auth = Buffer.from(`${authConfig.username || ""}:${authConfig.password || ""}`).toString("base64");
            headers["Authorization"] = `Basic ${auth}`;
          } else if (authConfig.authScheme === "bearer" && authConfig.bearerToken) {
            headers["Authorization"] = `Bearer ${authConfig.bearerToken}`;
          } else if (!authConfig.authScheme && (authConfig.username || authConfig.password)) {
            // Fallback for older configurations that didn't have authScheme
            const auth = Buffer.from(`${authConfig.username || ""}:${authConfig.password || ""}`).toString("base64");
            headers["Authorization"] = `Basic ${auth}`;
          }

          let authUrl = normalizeStepHttpUrl(authConfig.url || "");

          const res = await fetch(authUrl, {
            method: authConfig.method || "POST",
            headers,
            body: authConfig.method !== "GET" ? (authConfig.body || "{}") : undefined,
            signal: AbortSignal.timeout(15000),
          });

          if (!res.ok) {
            const errText = await res.text();
            throw new Error(`HTTP ${res.status}: ${errText}`);
          }

          const authData = await res.json();
          authToken = get(authData, authConfig.tokenPath);
          context.auth = { token: authToken, access_token: authToken, response: authData };
          context.access_token = authToken;
          context.token = authToken;
          console.log(`[AUTH] Success. REST token obtained.`);
        } catch (err: any) {
          throw new Error(`REST Auth Error: ${err.message}`);
        }
      }
    }

    // 1b. Reject circular sourceStepIds dependencies before execution so loop body steps
    // can never silently execute out of order before their parent loop.
    const stepCycles = detectStepCycles(steps || []);
    if (stepCycles.length > 0) {
      const cycleDesc = stepCycles.map((c) => c.join(" -> ")).join("; ");
      throw new Error(
        `Circular step dependency detected (${cycleDesc}). Remove the circular link in Connected Upstream Sources and try again.`
      );
    }

    // 1c. Prefetch tokens for static step connections (skip oauth_token steps since they run
    // inside the pipeline with dynamic {{ variable }} overrides, and skip auth_step consumers).
    const executionSteps = sortStepsTopologically(steps || []);
    const stepAuthConnIds = Array.from(
      new Set(
        executionSteps
          .filter(
            (s: any) =>
              !(s.dryRun && isExternalStepType(s.type)) &&
              s.type !== "oauth_token" &&
              s.authType !== "auth_step" &&
              !(s.authType === "bearer" && s.bearerToken) &&
              !(s.authType === "basic" && (s.authUsername || s.authPassword))
          )
          .flatMap((s: any) => [
            s.authConnectionId,
            s.authType === "oauth" ? s.connectionId : undefined,
          ])
          .filter((id: any): id is string => typeof id === "string" && id.trim().length > 0)
      )
    );
    await Promise.all(
      stepAuthConnIds.map(async (sConnId) => {
        try {
          await getStepAuthHeader({ authConnectionId: sConnId, authType: "oauth" }, db, context, tokenCache, resolveRunConnection);
        } catch (e: any) {
          console.warn(`[AUTH PREFETCH] Step auth connection ${sConnId} prefetch notice: ${e.message}`);
        }
      })
    );
    if (!context.access_token) {
      const usesTokenTemplate = executionSteps.some((s: any) => {
        const blob = `${s.restUrl || ""} ${s.headersTemplate || ""} ${s.requestBodyTemplate || ""} ${s.surrealQuery || ""}`;
        return /\{\{\s*(auth\.(access_token|token)|access_token|token|connections\.[^}]+\.(access_token|token))\s*\}\}/.test(blob);
      });
      if (usesTokenTemplate) {
        try {
          const oauthRes = await db.query(
            "SELECT * FROM connection WHERE authType = 'oauth' OR tokenUrl != NONE LIMIT 1"
          );
          const oauthRows = Array.isArray(oauthRes?.[0]) ? oauthRes[0] : [];
          const oauthConn = oauthRows[0] ? normalizeConnection(oauthRows[0]) : undefined;
          if (oauthConn?.id) {
            await getStepAuthHeader({ connectionId: oauthConn.id, authType: "oauth" }, db, context, tokenCache, resolveRunConnection);
          }
        } catch (e: any) {
          console.warn(`[AUTH PREFETCH] Fallback OAuth connection prefetch failed: ${e.message}`);
        }
      }
    }
    // Pre-resolve any {{ bao:... }} or {{ vaultSecret(...) }} template tokens across steps
    const vaultRefMap: Record<string, string> = {};
    const stepJsonText = JSON.stringify(executionSteps);
    const templateMatches = stepJsonText.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g);
    const uniqueVaultRefs = new Set<string>();
    for (const match of templateMatches) {
      const candidate = (match[1] || "").trim();
      if (isVaultSecretRef(candidate)) {
        uniqueVaultRefs.add(candidate);
      }
    }
    if (uniqueVaultRefs.size > 0) {
      await Promise.all(
        Array.from(uniqueVaultRefs).map(async (ref) => {
          try {
            vaultRefMap[ref] = await readVaultSecret(ref);
          } catch (e: any) {
            console.warn(`[OPENBAO] Failed to resolve template vault ref "${ref}": ${e.message}`);
          }
        })
      );
      context.__vaultRefs = vaultRefMap;
    }

    context.connections = context.connections || {};
    context.oauth = context.oauth || {};
    context.variables = context.variables || {};
    const { workflowDefaults, aliasToCanonical } = resolveWorkflowVariableDefaults(workflow);
    for (const [varKey, varDefaultVal] of Object.entries(workflowDefaults)) {
      if (!(varKey in context.variables) || context.variables[varKey] === undefined) {
        context.variables[varKey] = varDefaultVal;
      }
    }
    if (Object.keys(aliasToCanonical).length > 0) {
      context.__varAliasMap = { ...(context.__varAliasMap || {}), ...aliasToCanonical };
    }
    const runContext = context;
    const failedSkippedStepIds = new Set<string>();

    // Windmill-style skip_failure map:
    // A step absorbs failure (without failing the whole workflow) if:
    // 1. step.skipFailure === true, OR
    // 2. all of its downstream paths feed into a Join step with joinSkipFailure === true.
    const downstreamConsumersMap = new Map<string, WorkflowStep[]>();
    for (const s of executionSteps) downstreamConsumersMap.set(s.id, []);
    for (const s of executionSteps) {
      for (const srcId of s.sourceStepIds || []) {
        if (downstreamConsumersMap.has(srcId) && srcId !== s.id) {
          downstreamConsumersMap.get(srcId)!.push(s);
        }
      }
    }
    const feedsOnlySkipFailureJoin = (stepId: string, seen = new Set<string>()): boolean => {
      if (seen.has(stepId)) return false;
      seen.add(stepId);
      const consumers = downstreamConsumersMap.get(stepId) || [];
      if (consumers.length === 0) return false;
      return consumers.every((c) =>
        c.type === "join"
          ? Boolean(c.joinSkipFailure)
          : feedsOnlySkipFailureJoin(c.id, seen)
      );
    };
    const shouldSkipStepFailure = (step: WorkflowStep): boolean =>
      Boolean(step.skipFailure) || feedsOnlySkipFailureJoin(step.id);

    const executeSingleStep = async (
      rawStep: WorkflowStep,
      contextOverride?: typeof runContext
    ): Promise<{
      outcome: "continue" | "abort" | "pause";
      step: WorkflowStep;
      logs: WorkflowRunLog[];
      pendingApproval?: PendingApprovalInfo;
    }> => {
      const step = await resolveObjectSecrets({ ...rawStep }, STEP_SECRET_FIELDS);
      const stepLiteralVars = new Set<string>();
      if (Array.isArray(step.variables)) {
        for (const v of step.variables) {
          if (v && v.isLiteral && v.name) {
            stepLiteralVars.add(v.name.trim());
            if (v.name.startsWith("form.")) stepLiteralVars.add(v.name.slice(5).trim());
            if (v.name.startsWith("dashboard_form.")) stepLiteralVars.add(v.name.slice(15).trim());
          }
        }
      }
      const { stepOverrides } = resolveWorkflowVariableDefaults(workflow, step);
      // Shallow per-step view over base context so parallel steps / loop iterations stay isolated
      const baseStepCtx = contextOverride || runContext;
      const context: typeof runContext = {
        ...baseStepCtx,
        __stepLiteralVars: stepLiteralVars,
        ...(Object.keys(stepOverrides).length > 0 ? { __stepDefaultVars: stepOverrides } : {}),
      };
      const stepLogs: WorkflowRunLog[] = [];
      let pendingApproval: PendingApprovalInfo | undefined;
      const pushStepLog = (entry: WorkflowRunLog) => {
        Array.prototype.push.call(stepLogs, { timestamp: new Date().toISOString(), ...entry });
      };

      // Each step runs inside a Sentry span. The callback returns a signal
      // ("continue" | "abort" | "pause") so the wave runner can aggregate results cleanly.
      const stepResult: "continue" | "abort" | "pause" = await Sentry.startSpan(
        {
          name: `step: ${step.id} (${step.type || "grpc"})`,
          op: "workflow.step",
          attributes: {
            "workflow.step.id": step.id,
            "workflow.step.type": step.type || "grpc",
          },
        },
        async (): Promise<"continue" | "abort" | "pause"> => {
          const isStepDryRun = Boolean(step.dryRun && isExternalStepType(step.type));
          let stepAuthHeader: string | undefined;
          if (step.type === "oauth_token") {
            stepAuthHeader = undefined;
          } else if (!isStepDryRun) {
            stepAuthHeader = await getStepAuthHeader(step, db, context, tokenCache, resolveRunConnection);
            if (!stepAuthHeader && authToken) {
              stepAuthHeader = `Bearer ${authToken}`;
            }
            if (!stepAuthHeader && context.access_token && step.authType === "oauth") {
              stepAuthHeader = `Bearer ${context.access_token}`;
            }
          } else if (step.authConnectionId || (step.authType && step.authType !== "none") || authToken) {
            stepAuthHeader = "[redacted]";
          }

          const recordDryRunResult = (
            stepType: WorkflowRunLog["stepType"],
            requestPreview: any,
            targetMeta: Record<string, any>
          ): "continue" => {
            const dryRunResponse = {
              __dryRun: true,
              target: targetMeta,
              payload: requestPreview,
            };
            context.steps[step.id] = {
              request: requestPreview,
              response: dryRunResponse,
              dryRun: true,
            };
            pushStepLog({
              stepId: step.id,
              stepType,
              status: "success",
              dryRun: true,
              request: requestPreview,
              response: dryRunResponse,
              latencyMs: 0,
              meta: {
                dryRun: true,
                target: targetMeta,
              },
            });
            emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
              stepId: step.id,
              dryRun: true,
              request: requestPreview,
              response: dryRunResponse,
              latencyMs: 0,
              timestamp: new Date().toISOString(),
            });
            return "continue";
          };

          emitWorkflowEvent(runId, workflow.id || "", "step_start", {
            stepId: step.id,
            stepType: step.type || "grpc",
          });

      if (step.type === "approval") {
        const targetGroup = normalizeGroupName(step.approvalGroup || "");
        if (!targetGroup) {
          const errMsg = "Approval step requires a target group to be configured.";
          pushStepLog({
            stepId: step.id,
            stepType: "approval",
            status: "error",
            request: { group: step.approvalGroup || "" },
            error: errMsg,
            latencyMs: 0,
          });
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
            stepId: step.id,
            error: errMsg,
          });
          return "abort";
        }

        const title = step.approvalTitle
          ? interpolateTemplate(step.approvalTitle, context).trim()
          : undefined;
        const message = step.approvalMessage
          ? interpolateTemplate(step.approvalMessage, context).trim()
          : undefined;
        const requestedAt = new Date().toISOString();
        const expiresAt = computeApprovalExpiresAt(requestedAt, step.approvalTimeoutMinutes);

        pendingApproval = {
          stepId: step.id,
          group: targetGroup,
          title: title || undefined,
          message: message || undefined,
          disallowSelf: Boolean(step.approvalDisallowSelf),
          requestedAt,
          requestedBy: {
            sub: userContext?.sub || "anonymous",
            username: userContext?.username || userContext?.name || userContext?.sub || "anonymous",
            email: userContext?.email || undefined,
          },
          expiresAt,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "approval",
          status: "waiting_approval",
          request: {
            group: targetGroup,
            title: pendingApproval.title,
            message: pendingApproval.message,
            disallowSelf: pendingApproval.disallowSelf,
            expiresAt,
          },
          timestamp: requestedAt,
        });

        return "pause";
      }

      if (step.type === "grpc_stream") {
        const streamStepStart = Date.now();
        let requestPayload: any;
        const exactMatch = (step.requestBodyTemplate || "").trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
        if (exactMatch) {
          requestPayload = get(context, exactMatch[1].trim());
        } else {
          try {
            const parsedTemplate = safeJsonParseWithEscapes(step.requestBodyTemplate || "{}");
            requestPayload = evaluatePayload(parsedTemplate, context);
          } catch (e) {
            requestPayload = {};
          }
        }

        const chunks: any[] = [];
        let streamError: string | undefined = undefined;
        let stepProtoContent = step.protoContent || protoContent;
        let connTimeoutMs: number | undefined;
        const metadata: Record<string, string> = {};

        // Resolve gRPC connection details from saved connection
        if (step.connectionId) {
          try {
            const conn = (await resolveRunConnection(step.connectionId)) as any;
            if (conn) {
              if (conn.serverAddress && !step.serverAddress) step.serverAddress = conn.serverAddress;
              if (conn.caId && !step.caId) step.caId = conn.caId;
              if (!step.caId) step.useTls = step.useTls ?? conn.useTls;
              step.acceptInvalidCert = step.acceptInvalidCert ?? conn.acceptInvalidCert;
              if (conn.timeoutMs) connTimeoutMs = Number(conn.timeoutMs);
              if (!stepProtoContent && conn.protoId) {
                try {
                  const rawProto = await resolveRunProto(conn.protoId);
                  if (rawProto?.content) stepProtoContent = rawProto.content;
                } catch {}
              }
              if (conn.metadata) {
                try {
                  const connMeta = typeof conn.metadata === "string" ? JSON.parse(conn.metadata) : conn.metadata;
                  for (const [k, v] of Object.entries(connMeta || {})) {
                    metadata[k] = String(v);
                  }
                } catch {}
              }
            }
          } catch (e) {
            console.error("[WORKFLOW] Could not resolve gRPC connection for stream step:", e);
          }
        }

        if (stepAuthHeader) {
          metadata["Authorization"] = stepAuthHeader;
        }

        if (step.headersTemplate) {
          try {
            const parsedHeaders = JSON.parse(step.headersTemplate);
            const evaluatedHeaders = evaluatePayload(parsedHeaders, context);
            for (const [key, value] of Object.entries(evaluatedHeaders || {})) {
              const strVal = String(value ?? "").trim();
              if (
                key.toLowerCase() === "authorization" &&
                (!strVal || strVal === "Bearer" || strVal === "Basic") &&
                stepAuthHeader
              ) {
                continue;
              }
              metadata[key] = String(value);
            }
          } catch (e) {
            console.error(`Failed to parse/evaluate headers for stream step ${step.id}:`, e);
          }
        }

        const isCustomStreamStep = step.connectionMode === "custom" || (!step.connectionId && step.serverAddress);
        const cleanStreamStepConnId = (step.connectionId || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
        const cleanStreamSchemaConnId = (step.grpcSchemaConnectionId || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
        const streamDescriptorSet = (
          step.grpcDescriptorSet && (
            (isCustomStreamStep && (cleanStreamSchemaConnId === "custom" || !cleanStreamSchemaConnId)) ||
            (!isCustomStreamStep && cleanStreamSchemaConnId === cleanStreamStepConnId)
          )
        ) ? step.grpcDescriptorSet : undefined;

        const stepCaId = step.caId ?? defaultCaId;
        const resolvedStreamAddr = (step.serverAddress || serverAddress || "").trim();
        const streamUseTls = stepCaId !== "" || !!step.useTls;
        if (isStepDryRun) {
          return recordDryRunResult("grpc_stream", requestPayload, {
            protocol: "grpc_stream",
            serverAddress: resolvedStreamAddr,
            serviceName: step.serviceName || "",
            methodName: step.methodName || "",
            useTls: streamUseTls,
            headers: maskSensitiveHeaders(metadata),
          });
        }
        const grpcStreamTimeoutMs =
          Number((step as any).timeoutMs) > 0 ? Number((step as any).timeoutMs) : connTimeoutMs;
        const stepCaCert = await resolveCaCert(stepCaId);
        let effectiveStreamDescriptorSet = streamDescriptorSet;
        if (!stepProtoContent && resolvedStreamAddr) {
          const needsRefresh =
            !effectiveStreamDescriptorSet ||
            (() => {
              const compat = inspectDescriptorRequestCompatibility(
                effectiveStreamDescriptorSet,
                step.serviceName || "",
                step.methodName || "",
                requestPayload
              );
              return compat.methodMissing || compat.unknownKeys.length > 0;
            })();
          if (needsRefresh) {
            const remainingForReflection =
              grpcStreamTimeoutMs !== undefined
                ? grpcStreamTimeoutMs - (Date.now() - streamStepStart)
                : 8000;
            if (grpcStreamTimeoutMs !== undefined && remainingForReflection <= 0) {
              streamError = `gRPC stream step timed out after ${grpcStreamTimeoutMs}ms before reflection could start`;
            } else {
              const reflected = await resolveRunGrpcReflection({
                serverAddress: resolvedStreamAddr,
                useTls: streamUseTls,
                caId: stepCaId,
                caCert: stepCaCert,
                acceptInvalidCert: stepCaId === ACCEPT_ALL_CA || step.acceptInvalidCert,
                metadata,
                timeoutMs: Math.min(8000, Math.max(50, remainingForReflection)),
              });
              if (reflected.descriptorSet) {
                effectiveStreamDescriptorSet = reflected.descriptorSet;
              } else if (!effectiveStreamDescriptorSet && reflected.error) {
                streamError = `No .proto schema provided and live gRPC reflection on '${resolvedStreamAddr}' failed: ${reflected.error}`;
              }
            }
          }
        }
        const remainingStreamMs =
          grpcStreamTimeoutMs !== undefined
            ? grpcStreamTimeoutMs - (Date.now() - streamStepStart)
            : undefined;
        if (!streamError && grpcStreamTimeoutMs !== undefined && remainingStreamMs !== undefined && remainingStreamMs <= 0) {
          streamError = `gRPC stream step timed out after ${grpcStreamTimeoutMs}ms before stream could start`;
        }
        if (!streamError) {
          await new Promise<void>((resolve) => {
            let resolved = false;
            const finish = () => {
              if (!resolved) {
                resolved = true;
                resolve();
              }
            };
            executeGrpcStreamCall(
              {
                protoContent: stepProtoContent,
                descriptorSet: effectiveStreamDescriptorSet,
                serverAddress: resolvedStreamAddr,
                useTls: streamUseTls,
                caCert: stepCaCert,
                acceptInvalidCert: stepCaId === ACCEPT_ALL_CA || step.acceptInvalidCert,
                serviceName: step.serviceName || "",
                methodName: step.methodName || "",
                requestBody: requestPayload,
                metadata,
                timeoutMs: remainingStreamMs,
              },

              (chunk) => {
                chunks.push(chunk);
                emitWorkflowEvent(runId, workflow.id || "", "step_chunk", {
                  stepId: step.id,
                  chunk,
                });
              },
              (err) => {
                streamError = err.message || String(err);
                finish();
              },
              () => finish()
            ).catch((err) => {
              streamError = err?.message || String(err);
              finish();
            });
          });
        }

        const streamLatencyMs = Date.now() - streamStepStart;
        const success = !streamError;
        context.steps[step.id] = {
          request: requestPayload,
          response: chunks,
          error: streamError,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "grpc_stream",
          status: success ? "success" : "error",
          request: requestPayload,
          response: chunks,
          error: streamError,
          latencyMs: streamLatencyMs,
        });

        if (!success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", { stepId: step.id, error: streamError, latencyMs: streamLatencyMs });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", { stepId: step.id, response: chunks, latencyMs: streamLatencyMs });
        return "continue";
      }

      if (step.type === "rest_stream") {
        const rawRestUrl = step.restUrl || (step as any).url || "";
        let evaluatedUrl = rawRestUrl;
        try {
          evaluatedUrl = interpolateTemplate(rawRestUrl, context).trim();
        } catch {
          evaluatedUrl = rawRestUrl.trim();
        }

        const chunks: any[] = [];
        let streamError: string | undefined = undefined;
        let connTimeoutMs: number | undefined;

        // Resolve HTTP connection details from saved connection BEFORE applying local URL fallback
        if (step.connectionId) {
          try {
            const conn = (await resolveRunConnection(step.connectionId)) as any;
            if (conn) {
              if (conn.url && evaluatedUrl && !evaluatedUrl.startsWith("http://") && !evaluatedUrl.startsWith("https://")) {
                evaluatedUrl = conn.url.replace(/\/+$/, "") + "/" + evaluatedUrl.replace(/^\/+/, "");
              } else if (conn.url && !evaluatedUrl) {
                evaluatedUrl = conn.url;
              }
              if (conn.caId && !step.caId) step.caId = conn.caId;
              if (conn.timeoutMs) connTimeoutMs = Number(conn.timeoutMs);
            }
          } catch (e) {
            console.error("[WORKFLOW] Could not resolve HTTP connection for stream step:", e);
          }
        }

        evaluatedUrl = normalizeStepHttpUrl(evaluatedUrl);

        const stepCaId = step.caId ?? defaultCaId;
        const stepCaCert = await resolveCaCert(stepCaId);
        const restStreamTimeoutMs = Number((step as any).timeoutMs) > 0 ? Number((step as any).timeoutMs) : connTimeoutMs;
        const streamHeaders: Record<string, string> = {};
        if (stepAuthHeader) {
          streamHeaders["Authorization"] = stepAuthHeader;
        }
        if (step.headersTemplate) {
          try {
            const parsedH = JSON.parse(step.headersTemplate);
            const evalH = evaluatePayload(parsedH, context);
            for (const [k, v] of Object.entries(evalH)) {
              const strVal = String(v ?? "").trim();
              if (k.toLowerCase() === "authorization" && (!strVal || strVal === "Bearer" || strVal === "Basic") && stepAuthHeader) {
                continue;
              }
              streamHeaders[k] = String(v);
            }
          } catch {}
        }

        if (isStepDryRun) {
          const dryBody = step.requestBodyTemplate
            ? (() => {
                try {
                  return evaluatePayload(safeJsonParseWithEscapes(step.requestBodyTemplate), context);
                } catch {
                  return interpolateTemplate(step.requestBodyTemplate, context);
                }
              })()
            : undefined;
          const dryReq = {
            url: evaluatedUrl,
            method: step.restMethod || "GET",
            headers: maskSensitiveHeaders(streamHeaders),
            ...(dryBody !== undefined ? { body: dryBody } : {}),
          };
          return recordDryRunResult("rest_stream", dryReq, {
            protocol: "rest_stream",
            url: evaluatedUrl,
            method: step.restMethod || "GET",
          });
        }

        await new Promise<void>((resolve) => {
          executeHttpStreamCall(
            {
              url: evaluatedUrl,
              method: step.restMethod || "GET",
              headers: streamHeaders,
              body: step.requestBodyTemplate ? evaluatePayload(JSON.parse(step.requestBodyTemplate), context) : undefined,
              tls: stepCaId
                ? { ca: stepCaCert, rejectUnauthorized: stepCaId !== ACCEPT_ALL_CA }
                : undefined,
              timeoutMs: restStreamTimeoutMs,
            },
            (chunk) => {
              chunks.push(chunk);
              emitWorkflowEvent(runId, workflow.id || "", "step_chunk", {
                stepId: step.id,
                chunk,
              });
            },
            (err) => {
              streamError = err.message || String(err);
              resolve();
            },
            () => resolve()
          );
        });

        const success = !streamError;
        context.steps[step.id] = {
          request: evaluatedUrl,
          response: chunks,
          error: streamError,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "rest_stream",
          status: success ? "success" : "error",
          request: { url: evaluatedUrl, method: step.restMethod || "GET" },
          response: chunks,
          error: streamError,
        });

        if (!success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", { stepId: step.id, error: streamError });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", { stepId: step.id, response: chunks });
        return "continue";
      }

      if (step.type === "surreal_live") {
        const targetTable = step.requestBodyTemplate?.trim() || "workflow_run";
        let targetDbName = interpolateTemplate(step.databaseName || "", context) || undefined;
        let targetDbUrl = interpolateTemplate(step.databaseUrl || "", context) || undefined;
        let targetDbUser = interpolateTemplate(step.databaseUser || "", context) || undefined;
        let targetDbPass = interpolateTemplate(step.databasePass || "", context) || undefined;
        let targetDbNs = interpolateTemplate(step.databaseNs || "", context) || undefined;
        let targetDbAuthLevel = step.databaseAuthLevel || undefined;
        let targetDbTimeout: number | undefined =
          Number((step as any).timeoutMs) > 0 ? Number((step as any).timeoutMs) : undefined;

        let savedLiveConn: any = null;
        if (step.connectionId) {
          try {
            const conn = (await resolveRunConnection(step.connectionId)) as any;
            if (conn) {
              savedLiveConn = conn;
              const isLegacySeedUserOverride =
                targetDbUser === "ai" && conn.username && conn.username !== "ai";
              if (conn.url && !targetDbUrl) targetDbUrl = conn.url;
              if (conn.username && (!targetDbUser || isLegacySeedUserOverride)) targetDbUser = conn.username;
              if (conn.password && (!targetDbPass || isLegacySeedUserOverride)) targetDbPass = conn.password;
              if (conn.namespace && !targetDbNs) targetDbNs = conn.namespace;
              if (conn.database && !targetDbName) targetDbName = conn.database;
              if (conn.authLevel && !targetDbAuthLevel) targetDbAuthLevel = conn.authLevel;
              if (conn.timeoutMs && !targetDbTimeout) targetDbTimeout = Number(conn.timeoutMs);
            }
          } catch (e) {
            console.error("[WORKFLOW] Could not resolve SurrealDB connection for live step:", e);
          }
        }

        if (isStepDryRun) {
          return recordDryRunResult("surreal_live", `LIVE SELECT * FROM ${targetTable}`, {
            protocol: "surreal_live",
            url: targetDbUrl || "(default SurrealDB)",
            namespace: targetDbNs || "(default)",
            database: targetDbName || "(default)",
            table: targetTable,
          });
        }

        const chunks: any[] = [];
        let streamError: string | undefined = undefined;

        try {
          const { getCustomDb } = await import("~/lib/db");
          let ddb;
          try {
            ddb = await getCustomDb({
              url: targetDbUrl,
              user: targetDbUser,
              pass: targetDbPass,
              namespace: targetDbNs,
              database: targetDbName,
              authLevel: targetDbAuthLevel,
              timeoutMs: targetDbTimeout,
            });
          } catch (firstErr: any) {
            if (
              savedLiveConn &&
              (targetDbUser !== savedLiveConn.username ||
                targetDbPass !== savedLiveConn.password ||
                targetDbNs !== savedLiveConn.namespace ||
                targetDbName !== savedLiveConn.database)
            ) {
              console.warn(
                `[WORKFLOW] Step ${step.id} DB auth failed with step overrides; retrying with saved connection '${savedLiveConn.name}' credentials...`,
              );
              ddb = await getCustomDb({
                url: savedLiveConn.url || targetDbUrl,
                user: savedLiveConn.username,
                pass: savedLiveConn.password,
                namespace: savedLiveConn.namespace || targetDbNs,
                database: savedLiveConn.database || targetDbName,
                authLevel: savedLiveConn.authLevel || targetDbAuthLevel,
                timeoutMs: savedLiveConn.timeoutMs || targetDbTimeout,
              });
            } else {
              throw firstErr;
            }
          }

          const liveUuid = await ddb.live(targetTable, (action: string, result: any) => {
            const eventData = { action, result, timestamp: new Date().toISOString() };
            chunks.push(eventData);
            emitWorkflowEvent(runId, workflow.id || "", "step_chunk", {
              stepId: step.id,
              chunk: eventData,
            });
          });

          await new Promise((r) => setTimeout(r, 2000));
          await ddb.kill(liveUuid).catch(() => {});
        } catch (err: any) {
          streamError = err.message || String(err);
        }

        const success = !streamError;
        context.steps[step.id] = {
          request: `LIVE SELECT * FROM ${targetTable}`,
          response: chunks,
          error: streamError,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "surreal_live",
          status: success ? "success" : "error",
          request: targetTable,
          response: chunks,
          error: streamError,
        });

        if (!success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", { stepId: step.id, error: streamError });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", { stepId: step.id, response: chunks });
        return "continue";
      }


      if (step.type === "join") {
        const joinStart = Date.now();
        const sourceIds = Array.isArray(step.sourceStepIds) ? step.sourceStepIds : [];
        const strategy = step.mergeStrategy || "keyed";
        const aliases = step.joinBranchAliases || {};
        const sourceEntries: Array<{ stepId: string; data: any }> = [];
        const skippedErrors: Record<string, string> = {};

        for (const srcId of sourceIds) {
          const srcState = context.steps?.[srcId];
          if (failedSkippedStepIds.has(srcId) || srcState?.skippedFailure) {
            skippedErrors[srcId] = String(srcState?.error || "Branch failed (skipped)");
            continue;
          }
          if (srcState && srcState.response !== undefined) {
            sourceEntries.push({ stepId: srcId, data: srcState.response });
          }
        }

        const merged = mergeTransformSources(sourceEntries, strategy, {
          branchAliases: aliases,
          joinKeyField: step.joinKeyField,
          joinMode: step.joinMode || "left",
          preserveShapeForSingleSource: true,
        });

        const joinRequest = {
          mergeStrategy: strategy,
          sourceStepIds: sourceIds,
          ...(step.joinKeyField
            ? { joinKeyField: step.joinKeyField, joinMode: step.joinMode || "left" }
            : {}),
          ...(Object.keys(aliases).length > 0 ? { branchAliases: aliases } : {}),
          ...(step.joinSkipFailure ? { joinSkipFailure: true } : {}),
        };

        context.steps[step.id] = {
          request: joinRequest,
          response: merged,
        };

        const joinLatency = Date.now() - joinStart;
        pushStepLog({
          stepId: step.id,
          stepType: "join",
          status: "success",
          request: joinRequest,
          response: merged,
          latencyMs: joinLatency,
          meta: {
            mergeStrategy: strategy,
            sourceStepIds: sourceIds,
            branchCount: sourceEntries.length,
            totalConnectedBranches: sourceIds.length,
            ...(Object.keys(skippedErrors).length > 0 ? { skippedErrors } : {}),
          },
        });

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: merged,
          latencyMs: joinLatency,
          timestamp: new Date().toISOString(),
        });
        return "continue";
      }

      if (step.type === "timer") {
        const MAX_TIMER_DELAY_MS = 600_000; // 10-minute safety cap
        const timerStart = Date.now();
        const unit = step.timerUnit || "s";
        const rawInput =
          step.timerDuration !== undefined && step.timerDuration !== ""
            ? step.timerDuration
            : 5;
        const resolvedRaw =
          typeof rawInput === "string" ? interpolateTemplate(rawInput, context) : rawInput;
        const parsedAmount = Number(resolvedRaw);
        const multiplier = unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
        const requestedMs =
          Number.isFinite(parsedAmount) && parsedAmount > 0
            ? Math.round(parsedAmount * multiplier)
            : 0;
        const clampedMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, requestedMs));

        const startedAt = new Date().toISOString();
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: "timer",
          delayMs: clampedMs,
          timestamp: startedAt,
        });

        if (clampedMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, clampedMs));
        }

        const completedAt = new Date().toISOString();
        const actualLatencyMs = Date.now() - timerStart;
        const passThrough = step.timerPassThrough !== false;
        const sourceIds = Array.isArray(step.sourceStepIds) ? step.sourceStepIds : [];
        const sourceEntries = sourceIds
          .map((srcId: string) => ({ stepId: srcId, data: context.steps?.[srcId]?.response }))
          .filter((entry) => entry.data !== undefined);

        const timerInfo = {
          waitedMs: actualLatencyMs,
          requestedMs: clampedMs,
          duration: Number.isFinite(parsedAmount) ? parsedAmount : 0,
          unit,
          startedAt,
          completedAt,
        };

        let timerResponse: any = timerInfo;
        if (passThrough && sourceEntries.length > 0) {
          timerResponse =
            sourceEntries.length === 1
              ? sourceEntries[0].data
              : mergeTransformSources(sourceEntries, step.mergeStrategy || "keyed");
        }

        const timerRequest = {
          duration: Number.isFinite(parsedAmount) ? parsedAmount : 0,
          unit,
          delayMs: clampedMs,
          passThrough,
        };

        context.steps[step.id] = {
          request: timerRequest,
          response: timerResponse,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "timer",
          status: "success",
          request: timerRequest,
          response: timerResponse,
          latencyMs: actualLatencyMs,
          meta: {
            ...timerInfo,
            passThrough,
            clamped: requestedMs > MAX_TIMER_DELAY_MS,
            sourceStepIds: sourceIds,
          },
        });

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: timerResponse,
          latencyMs: actualLatencyMs,
          timestamp: completedAt,
        });
        return "continue";
      }

      if (step.type === "transform") {
        let transformedResult: any;
        let transformError: string | undefined;
        let transformMeta: Record<string, any> = {
          sourceStepIds: step.sourceStepIds,
        };
        let transformRequestLog: any = step.transformExpression;

        try {
          const sourceIds = (step.sourceStepIds && step.sourceStepIds.length > 0)
            ? step.sourceStepIds
            : [];

          const sourceEntries = sourceIds
            .map((srcId: string) => ({ stepId: srcId, data: context.steps[srcId]?.response }))
            .filter((entry) => entry.data !== undefined);

          const primaryInput =
            sourceEntries.length === 1
              ? sourceEntries[0].data
              : mergeTransformSources(sourceEntries, step.mergeStrategy || "concat");

          const hasVisualConfig = Boolean(
            step.transformInputPath ||
              (Array.isArray(step.transformFilters) && step.transformFilters.length > 0) ||
              (Array.isArray(step.transformFieldEdits) && step.transformFieldEdits.length > 0) ||
              (Array.isArray(step.transformMapFields) && step.transformMapFields.length > 0) ||
              step.transformPluckField ||
              step.transformSortBy ||
              step.transformDedupeBy ||
              step.transformLimit ||
              step.transformOutputMode
          );
          const effectiveMode = step.transformMode || (hasVisualConfig ? "visual" : "jsonata");

          if (effectiveMode === "visual") {
            const visualConfig = {
              inputPath: step.transformInputPath,
              filterLogic: step.transformFilterLogic,
              filters: step.transformFilters,
              fieldEdits: step.transformFieldEdits,
              mapFields: step.transformMapFields,
              pluckField: step.transformPluckField,
              sortBy: step.transformSortBy,
              sortDir: step.transformSortDir,
              dedupeBy: step.transformDedupeBy,
              limit: step.transformLimit,
              outputMode: step.transformOutputMode,
              wrapKey: step.transformWrapKey,
            };
            const visualRes = executeVisualTransform(primaryInput, visualConfig);
            transformedResult = visualRes.output;
            transformRequestLog = visualConfig;
            transformMeta = {
              sourceStepIds: step.sourceStepIds,
              mode: "visual",
              resolvedPath: visualRes.resolvedPath,
              totalInputItems: visualRes.totalInputItems,
              matchedCount: visualRes.matchedCount,
            };
          } else {
            const evaluationScope = {
              ...context,
              steps: context.steps,
              source: primaryInput,
              sources: sourceEntries.map((e) => e.data),
              data: primaryInput,
            };

            const exprString = (step.transformExpression || "").trim() || "$";
            const expression = getCompiledJsonata(exprString);
            transformedResult = await expression.evaluate(evaluationScope, {
              user: context.$user,
              item: context.item,
              loop: context.loop,
            });

            if (transformedResult === undefined) {
              transformedResult = null;
            }
            transformMeta = {
              sourceStepIds: step.sourceStepIds,
              mode: "jsonata",
              transformExpression: step.transformExpression,
            };
          }
        } catch (err: any) {
          transformError = err.message || String(err);
          transformedResult = { error: `Transform Error: ${transformError}` };
        }

        const success = !transformError;
        context.steps[step.id] = {
          request: transformRequestLog,
          response: transformedResult,
          error: transformError,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "transform",
          status: success ? "success" : "error",
          request: transformRequestLog,
          response: transformedResult,
          error: transformError,
          meta: transformMeta,
        });

        if (!success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", { stepId: step.id, error: transformError });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", { stepId: step.id, response: transformedResult });
        return "continue";
      }

      if (step.type === "text_transform") {
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: "text_transform",
          timestamp: new Date().toISOString(),
        });

        const startTimeMs = Date.now();
        let transformedResult: any;
        let transformError: string | undefined;
        let requestMeta: any;

        try {
          const sourceIds = (step.sourceStepIds && step.sourceStepIds.length > 0)
            ? step.sourceStepIds
            : [];

          const sourcesData = sourceIds
            .map((srcId: string) => context.steps[srcId]?.response)
            .filter((v: any) => v !== undefined);

          let rawInput: any;
          if (step.textTemplate && step.textTemplate.trim()) {
            const exactMatch = step.textTemplate.trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
            if (exactMatch) {
              rawInput = get(context, exactMatch[1].trim());
            } else {
              rawInput = interpolateTemplate(step.textTemplate, context);
            }
          } else {
            rawInput = sourcesData.length === 1 ? sourcesData[0] : (sourcesData.length > 1 ? sourcesData : "");
          }

          const inputPath = step.textInputPath
            ? interpolateTemplate(step.textInputPath, context).trim()
            : "";
          const pipelineCommand = step.textPipelineCommand
            ? interpolateTemplate(step.textPipelineCommand, context)
            : "";

          requestMeta = {
            sourceStepIds: sourceIds,
            inputPath: inputPath || undefined,
            mode: step.textPipelineMode || "pipeline",
            pipelineCommand: pipelineCommand || undefined,
            operations: step.textOperations,
            outputFormat: step.textOutputFormat || "string",
          };

          transformedResult = executeTextTransform(rawInput, {
            inputPath,
            mode: step.textPipelineMode || "pipeline",
            pipelineCommand,
            operations: step.textOperations,
            outputFormat: step.textOutputFormat || "string",
          });
        } catch (err: any) {
          transformError = err.message || String(err);
          transformedResult = { error: `Text Transform Error: ${transformError}` };
        }

        const latencyMs = Date.now() - startTimeMs;
        const success = !transformError;
        const textString = typeof transformedResult === "string"
          ? transformedResult
          : (transformedResult?.text ?? coerceToText(transformedResult));

        context.steps[step.id] = {
          request: requestMeta,
          response: transformedResult,
          text: textString,
          pem: textString,
          lines: textString ? textString.split(/\r?\n/) : [],
          error: transformError,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "text_transform",
          status: success ? "success" : "error",
          request: requestMeta,
          response: transformedResult,
          error: transformError,
          latencyMs,
          meta: requestMeta,
        });

        if (!success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", { stepId: step.id, error: transformError });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: transformedResult,
          latencyMs,
        });
        return "continue";
      }

      if (step.type === "table" || step.type === "chart" || step.type === "infographic") {
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: step.type,
          timestamp: new Date().toISOString(),
        });

        let payload;
        const sourceIds = (step.sourceStepIds && step.sourceStepIds.length > 0)
          ? step.sourceStepIds
          : [];

        if (sourceIds.length > 0) {
          const sourcesData = sourceIds
            .map((srcId: string) => context.steps[srcId]?.response)
            .filter((v: any) => v !== undefined);

          if (step.requestBodyTemplate?.trim()) {
            try {
              const exactMatch = step.requestBodyTemplate.trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
              if (exactMatch) {
                payload = get(context, exactMatch[1].trim());
              } else {
                payload = evaluatePayload(JSON.parse(step.requestBodyTemplate), context);
              }
            } catch {
              payload = interpolateTemplate(step.requestBodyTemplate, context);
            }
          } else if (sourcesData.length === 1) {
            payload = sourcesData[0];
          } else if (sourcesData.length > 1) {
            // Multi-source automatic aggregation (combine arrays or merge objects)
            const allArrays = sourcesData.every((d: any) => {
              const parsed = parseJsonString(d);
              return Array.isArray(parsed);
            });
            if (allArrays) {
              payload = sourcesData.flatMap((d: any) => {
                const parsed = parseJsonString(d);
                return Array.isArray(parsed) ? parsed : [parsed];
              });
            } else {
              payload = sourcesData.reduce((acc: any, curr: any, idx: number) => {
                const key = sourceIds[idx] || `source_${idx + 1}`;
                acc[key] = curr;
                return acc;
              }, {});
            }
          }
        } else {
          try {
            const exactMatch = (step.requestBodyTemplate || "").trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
            if (exactMatch) {
              payload = get(context, exactMatch[1].trim());
            } else {
              payload = evaluatePayload(JSON.parse(step.requestBodyTemplate || "{}"), context);
            }
          } catch (e: any) {
            payload = { error: `Failed to evaluate visual data source: ${e.message}` };
          }
        }

        // Apply dataPath to drill into nested JSON (e.g. "shares" inside the response)
        let visData = parseJsonString(payload);
        if (step.dataPath && visData && typeof visData === "object") {
          visData = get(visData, step.dataPath);
        }
        const isRawEChartsStep =
          step.type === "chart" &&
          (step as any).chartType === "echarts" &&
          visData &&
          typeof visData === "object" &&
          !Array.isArray(visData) &&
          ("series" in visData ||
            "dataset" in visData ||
            "matrix" in visData ||
            "graphic" in visData ||
            "baseOption" in visData);
        if (!isRawEChartsStep) {
          visData = normalizeVisualData(visData);
        }

        context.steps[step.id] = { request: step.requestBodyTemplate, response: visData };
        
        pushStepLog({
          stepId: step.id,
          stepType: step.type,
          status: "success",
          request: step.requestBodyTemplate,
          response: visData,
          meta: {
            sourceStepIds: step.sourceStepIds,
            dataPath: step.dataPath,
            xKey: step.xKey,
            yKey: step.yKey,
            chartType: (step as any).chartType || "bar",
            echartsOption: (step as any).echartsOption,
            columns: (step as any).columns || [],
            infographicSyntax: (step as any).infographicSyntax,
            infographicTemplate: (step as any).infographicTemplate,
          }
        });

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: visData,
          timestamp: new Date().toISOString(),
        });
        return "continue";
      }

      if (step.type === "database") {
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: "database",
          timestamp: new Date().toISOString(),
        });

        let queryPayload: any = "";
        try {
           const parsedTemplate = JSON.parse(step.requestBodyTemplate || "{}");
           if (typeof parsedTemplate === "string") {
             queryPayload = interpolateTemplate(parsedTemplate, context);
           } else if (parsedTemplate && typeof parsedTemplate === "object" && typeof parsedTemplate.query === "string") {
             queryPayload = interpolateTemplate(parsedTemplate.query, context);
           } else {
             queryPayload = evaluatePayload(parsedTemplate, context);
           }
        } catch (e) {
           // If it fails to parse as JSON, treat it as a raw string (which is standard for SurrealQL)
           queryPayload = interpolateTemplate(step.requestBodyTemplate || "", context);
        }

        // Auto-unwrap accidental wrapping braces around SurrealQL statements
        // e.g. "{{count(...) > 0;}}" or "{SELECT * FROM incident_source}" or "{\n  SELECT * FROM incident_source;\n}"
        if (typeof queryPayload === "string") {
          let trimmed = queryPayload.trim();
          if (trimmed.startsWith("{{") && trimmed.endsWith("}}")) {
            trimmed = trimmed.slice(2, -2).trim();
          } else if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            trimmed = trimmed.slice(1, -1).trim();
          }
          queryPayload = trimmed;
        }
        
        let execResult;
        let latencyMs = 0;
        try {
          const startTimeMs = Date.now();
          let targetDbName = interpolateTemplate(step.databaseName || "", context) || undefined;
          let targetDbUrl = interpolateTemplate(step.databaseUrl || "", context) || undefined;
          let targetDbUser = interpolateTemplate(step.databaseUser || "", context) || undefined;
          let targetDbPass = interpolateTemplate(step.databasePass || "", context) || undefined;
          let targetDbNs = interpolateTemplate(step.databaseNs || "", context) || undefined;
          let targetDbAuthLevel = step.databaseAuthLevel || undefined;
          let targetDbTimeout: number | undefined =
            Number((step as any).timeoutMs) > 0 ? Number((step as any).timeoutMs) : undefined;

          let savedDbConn: any = null;
          if (step.connectionId) {
            try {
              const conn = (await resolveRunConnection(step.connectionId)) as any;
              if (conn) {
                savedDbConn = conn;
                const isLegacySeedUserOverride =
                  targetDbUser === "ai" && conn.username && conn.username !== "ai";
                if (conn.url && !targetDbUrl) targetDbUrl = conn.url;
                if (conn.username && (!targetDbUser || isLegacySeedUserOverride)) targetDbUser = conn.username;
                if (conn.password && (!targetDbPass || isLegacySeedUserOverride)) targetDbPass = conn.password;
                if (conn.namespace && !targetDbNs) targetDbNs = conn.namespace;
                if (conn.database && !targetDbName) targetDbName = conn.database;
                if (conn.authLevel && !targetDbAuthLevel) targetDbAuthLevel = conn.authLevel;
                if (conn.timeoutMs && !targetDbTimeout) targetDbTimeout = Number(conn.timeoutMs);
              }
            } catch (e) {
              console.error("[WORKFLOW] Could not resolve SurrealDB connection for database step:", e);
            }
          }
          
          if (isStepDryRun) {
            return recordDryRunResult("database", queryPayload, {
              protocol: "surrealdb",
              url: targetDbUrl || "(default SurrealDB)",
              namespace: targetDbNs || "(default)",
              database: targetDbName || "(default)",
            });
          }

          // Import here to avoid circular dependency if one existed, but it's fine at top-level
          const { getCustomDb } = await import("~/lib/db");
          let ddb;
          try {
            ddb = await getCustomDb({
              url: targetDbUrl,
              user: targetDbUser,
              pass: targetDbPass,
              namespace: targetDbNs,
              database: targetDbName,
              authLevel: targetDbAuthLevel,
              timeoutMs: targetDbTimeout,
            });
          } catch (firstErr: any) {
            if (
              savedDbConn &&
              (targetDbUser !== savedDbConn.username ||
                targetDbPass !== savedDbConn.password ||
                targetDbNs !== savedDbConn.namespace ||
                targetDbName !== savedDbConn.database)
            ) {
              console.warn(
                `[WORKFLOW] Step ${step.id} DB auth failed with step overrides; retrying with saved connection '${savedDbConn.name}' credentials...`,
              );
              ddb = await getCustomDb({
                url: savedDbConn.url || targetDbUrl,
                user: savedDbConn.username,
                pass: savedDbConn.password,
                namespace: savedDbConn.namespace || targetDbNs,
                database: savedDbConn.database || targetDbName,
                authLevel: savedDbConn.authLevel || targetDbAuthLevel,
                timeoutMs: savedDbConn.timeoutMs || targetDbTimeout,
              });
            } else {
              throw firstErr;
            }
          }
          
          const surrealResult = await ddb.query(queryPayload);
          latencyMs = Date.now() - startTimeMs;
          
          execResult = { success: true, data: surrealResult };
        } catch (err: any) {
          execResult = { success: false, error: err.message };
        }

        let responseData = execResult.success ? execResult.data : undefined;
        if (Array.isArray(responseData) && responseData.length > 0 && Array.isArray(responseData[0])) {
          responseData = responseData[0];
        }

        context.steps[step.id] = {
          request: queryPayload,
          response: responseData,
          error: !execResult.success ? execResult.error : undefined,
        };

        const logRecord: WorkflowRunLog = {
          stepId: step.id,
          stepType: "database" as any, // casting to avoid strict type error if not updated in other places
          status: execResult.success ? "success" : "error",
          request: queryPayload,
          response: responseData,
          error: execResult.error,
          latencyMs,
        };
        pushStepLog(logRecord);

        if (!execResult.success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
            stepId: step.id,
            error: execResult.error,
            timestamp: new Date().toISOString(),
          });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: responseData,
          latencyMs,
          timestamp: new Date().toISOString(),
        });
        return "continue";
      }

      if (step.type === "s3") {
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: "s3",
          timestamp: new Date().toISOString(),
        });

        let s3Endpoint = interpolateTemplate(step.s3Endpoint || "", context).trim();
        let s3Region = interpolateTemplate(step.s3Region || "", context).trim();
        let s3Bucket = interpolateTemplate(step.s3Bucket || "", context).trim();
        let s3AccessKeyId = interpolateTemplate(step.s3AccessKeyId || "", context).trim();
        let s3SecretAccessKey = interpolateTemplate(step.s3SecretAccessKey || "", context).trim();
        let s3SessionToken = "";
        let s3Prefix = interpolateTemplate(step.s3Prefix || "", context).trim();
        let s3Pattern = interpolateTemplate(step.s3Pattern || "", context).trim();
        let s3ForcePathStyle = step.s3ForcePathStyle;
        let s3CaId = step.caId ?? defaultCaId;
        let s3AcceptInvalidCert = step.acceptInvalidCert;

        if (step.connectionId) {
          try {
            const conn = await resolveRunConnection(step.connectionId);
            if (conn) {
              if (conn.endpoint && !s3Endpoint) s3Endpoint = conn.endpoint;
              if (conn.region && !s3Region) s3Region = conn.region;
              if (conn.bucket && !s3Bucket) s3Bucket = conn.bucket;
              if (conn.accessKeyId && !s3AccessKeyId) s3AccessKeyId = conn.accessKeyId;
              if (conn.secretAccessKey && !s3SecretAccessKey) s3SecretAccessKey = conn.secretAccessKey;
              if (conn.sessionToken && !s3SessionToken) s3SessionToken = conn.sessionToken;
              if (conn.prefix && !s3Prefix) s3Prefix = conn.prefix;
              if (s3ForcePathStyle === undefined && conn.forcePathStyle !== undefined) {
                s3ForcePathStyle = conn.forcePathStyle;
              }
              if (conn.caId && !step.caId) s3CaId = conn.caId;
              if (s3AcceptInvalidCert === undefined && conn.acceptInvalidCert !== undefined) {
                s3AcceptInvalidCert = conn.acceptInvalidCert;
              }
            }
          } catch (e) {
            console.error("[WORKFLOW] Could not resolve S3 connection for step:", e);
          }
        }

        // Interpolate any selectedKeys
        const selectedKeys: string[] = Array.isArray(step.s3SelectedKeys)
          ? step.s3SelectedKeys
              .map((k) => interpolateTemplate(String(k || ""), context).trim())
              .filter(Boolean)
          : [];

        const rawFmt = step.s3OutputFormat || "uri";
        const outputFormat: "s3_uri" | "key" | "filename" =
          rawFmt === "key" ? "key" : rawFmt === "filename" ? "filename" : "s3_uri";

        if (isStepDryRun) {
          const s3Preview = {
            endpoint: s3Endpoint || "https://s3.amazonaws.com",
            region: s3Region || "us-east-1",
            bucket: s3Bucket,
            prefix: s3Prefix || "",
            pattern: s3Pattern || "",
            selectedKeys,
            outputFormat: rawFmt,
            maxKeys: step.s3MaxKeys || 200,
          };
          return recordDryRunResult("s3", s3Preview, {
            protocol: "s3",
            endpoint: s3Preview.endpoint,
            bucket: s3Bucket,
            prefix: s3Prefix || "",
          });
        }

        const caCert = await resolveCaCert(s3CaId);
        const acceptInvalidCert = s3CaId === ACCEPT_ALL_CA || Boolean(s3AcceptInvalidCert);

        const listResult = await listS3Objects({
          endpoint: s3Endpoint || "https://s3.amazonaws.com",
          region: s3Region || "us-east-1",
          bucket: s3Bucket,
          accessKeyId: s3AccessKeyId || undefined,
          secretAccessKey: s3SecretAccessKey || undefined,
          sessionToken: s3SessionToken || undefined,
          prefix: s3Prefix || undefined,
          pattern: s3Pattern || undefined,
          selectedKeys: selectedKeys.length > 0 ? selectedKeys : undefined,
          maxKeys: step.s3MaxKeys || 200,
          forcePathStyle: s3ForcePathStyle !== undefined ? s3ForcePathStyle : true,
          caCert,
          acceptInvalidCert,
          outputFormat,
        });

        let finalResult = listResult;
        // Fallback: if S3 endpoint is unreachable at runtime or only static selectedKeys were provided,
        // still allow static selectedKeys + bucket to resolve s3://bucket/key references cleanly.
        if (!listResult.success && selectedKeys.length > 0 && s3Bucket) {
          const fallbackObjects = selectedKeys.map((k) => toS3ObjectItem(s3Bucket, k));
          finalResult = buildS3ListResult(
            s3Bucket,
            s3Endpoint || "https://s3.amazonaws.com",
            s3Prefix || undefined,
            fallbackObjects,
            [],
            outputFormat,
            listResult.latencyMs,
          );
        }

        const responsePayload = finalResult.success
          ? {
              bucket: finalResult.bucket,
              endpoint: finalResult.endpoint,
              prefix: finalResult.prefix || "",
              uri: finalResult.uri,
              uris: finalResult.uris,
              file: finalResult.file,
              files: finalResult.files,
              key: finalResult.key,
              keys: finalResult.keys,
              filename: finalResult.filename,
              filenames: finalResult.filenames,
              count: finalResult.count,
              objects: finalResult.objects,
            }
          : undefined;

        const requestMeta = {
          endpoint: s3Endpoint || "https://s3.amazonaws.com",
          bucket: s3Bucket,
          prefix: s3Prefix || "",
          pattern: s3Pattern || "",
          selectedKeys,
          outputFormat: rawFmt,
        };

        context.steps[step.id] = {
          request: requestMeta,
          response: responsePayload,
          error: !finalResult.success ? finalResult.error : undefined,
        };

        const logRecord: WorkflowRunLog = {
          stepId: step.id,
          stepType: "s3",
          status: finalResult.success ? "success" : "error",
          request: requestMeta,
          response: responsePayload,
          error: finalResult.error,
          latencyMs: finalResult.latencyMs,
        };
        pushStepLog(logRecord);

        if (!finalResult.success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
            stepId: step.id,
            error: finalResult.error,
            timestamp: new Date().toISOString(),
          });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: responsePayload,
          latencyMs: finalResult.latencyMs,
          timestamp: new Date().toISOString(),
        });
        return "continue";
      }

      if (step.type === "oauth_token") {
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: "oauth_token",
          timestamp: new Date().toISOString(),
        });

        const startTimeMs = Date.now();
        let targetConn: any = null;
        const authConnId = step.authConnectionId || step.connectionId;
        if (authConnId) {
          try {
            targetConn = await resolveRunConnection(authConnId);
          } catch (e: any) {
            console.error("[OAUTH STEP] Failed to load connection:", e);
          }
        }

        const resolveAuthField = (stepVal: unknown, connVal: unknown): string => {
          if (typeof stepVal === "string" && stepVal.trim() !== "") {
            return interpolateTemplate(stepVal, context);
          }
          if (typeof connVal === "string") {
            return connVal.includes("{{") ? interpolateTemplate(connVal, context) : connVal;
          }
          return "";
        };

        const tokenUrl = resolveAuthField(step.tokenUrl, targetConn?.tokenUrl || targetConn?.url).trim();
        const tokenMethod = step.tokenMethod || targetConn?.tokenMethod || "POST";
        const tokenAuthScheme = step.tokenAuthScheme || targetConn?.tokenAuthScheme || "none";
        const tokenUsername = resolveAuthField(step.tokenUsername, targetConn?.tokenUsername);
        const tokenPassword = resolveAuthField(step.tokenPassword, targetConn?.tokenPassword);
        const tokenBearerToken = resolveAuthField(step.tokenBearerToken, targetConn?.tokenBearerToken);
        const tokenGrantType = step.tokenGrantType || targetConn?.tokenGrantType;
        const tokenClientId = resolveAuthField(step.tokenClientId, targetConn?.tokenClientId);
        const tokenClientSecret = resolveAuthField(step.tokenClientSecret, targetConn?.tokenClientSecret);
        const tokenScope = resolveAuthField(step.tokenScope, targetConn?.tokenScope);
        const tokenContentType = step.tokenContentType || targetConn?.tokenContentType;
        const tokenBody = step.tokenBody !== undefined && String(step.tokenBody).trim() !== ""
          ? (typeof step.tokenBody === "string" ? interpolateTemplate(step.tokenBody, context) : JSON.stringify(step.tokenBody))
          : targetConn?.tokenBody;
        const tokenHeaders = step.tokenHeaders !== undefined && String(step.tokenHeaders).trim() !== ""
          ? (typeof step.tokenHeaders === "string" ? interpolateTemplate(step.tokenHeaders, context) : JSON.stringify(step.tokenHeaders))
          : targetConn?.tokenHeaders;
        const tokenPath = (step.tokenPath && step.tokenPath.trim()) || targetConn?.tokenPath || "access_token";
        const tokenHeaderPrefix =
          step.tokenHeaderPrefix !== undefined
            ? step.tokenHeaderPrefix
            : targetConn?.tokenHeaderPrefix !== undefined
              ? targetConn.tokenHeaderPrefix
              : "Bearer ";
        const cleanOutputVar = sanitizeAuthVarName(step.tokenOutputVar);
        const caId = step.caId ?? targetConn?.caId ?? defaultCaId;
        const acceptInvalidCert = step.acceptInvalidCert ?? targetConn?.acceptInvalidCert ?? (caId === ACCEPT_ALL_CA);

        if (isStepDryRun) {
          const oauthPreview = {
            url: tokenUrl,
            method: tokenMethod,
            authScheme: tokenAuthScheme,
            grantType: tokenGrantType || "password",
            clientId: tokenClientId || "(empty)",
            clientSecretProvided: Boolean(tokenClientSecret),
            username: tokenUsername || "(empty)",
            passwordProvided: Boolean(tokenPassword),
            scope: tokenScope || "",
            tokenPath,
            outputVar: cleanOutputVar || "access_token",
          };
          return recordDryRunResult("oauth_token", oauthPreview, {
            protocol: "oauth_token",
            url: tokenUrl,
            method: tokenMethod,
          });
        }

        let finalResult: any;
        let latencyMs = 0;
        try {
          if (!tokenUrl) {
            throw new Error(`Token Endpoint URL is empty for authentication step ${step.id}`);
          }
          const res = await fetchPreRequestToken({
            tokenUrl,
            tokenMethod,
            tokenAuthScheme,
            tokenUsername,
            tokenPassword,
            tokenBearerToken,
            tokenGrantType,
            tokenClientId,
            tokenClientSecret,
            tokenScope,
            tokenContentType,
            tokenBody,
            tokenHeaders,
            tokenPath,
            caId,
            acceptInvalidCert,
          });
          latencyMs = Date.now() - startTimeMs;
          if (!res.success) {
            throw new Error(res.error || "Token fetch failed");
          }
          finalResult = { success: true, token: res.token, response: res.response, latencyMs };
        } catch (err: any) {
          latencyMs = Date.now() - startTimeMs;
          finalResult = { success: false, error: err.message || String(err), latencyMs };
        }

        const tokenVal = finalResult.token;
        const responsePayload = finalResult.success ? {
          access_token: tokenVal,
          token: tokenVal,
          token_type: (finalResult.response && typeof finalResult.response === "object" && finalResult.response.token_type) || "Bearer",
          ...(cleanOutputVar ? { output_var: cleanOutputVar } : {}),
          raw: finalResult.response,
        } : undefined;

        context.steps[step.id] = {
          request: { url: tokenUrl, method: tokenMethod, grantType: tokenGrantType, outputVar: cleanOutputVar || undefined },
          response: responsePayload,
          error: finalResult.error,
        };

        if (finalResult.success && tokenVal) {
          const authHeader = `${tokenHeaderPrefix}${tokenVal}`;
          context.access_token = tokenVal;
          context.token = tokenVal;
          context.auth = {
            ...(context.auth || {}),
            token: tokenVal,
            access_token: tokenVal,
            response: finalResult.response,
            ...(cleanOutputVar ? { [cleanOutputVar]: tokenVal } : {}),
          };
          context.authSteps = {
            ...(context.authSteps || {}),
            [step.id]: {
              token: tokenVal,
              prefix: tokenHeaderPrefix,
              header: authHeader,
              ...(cleanOutputVar ? { varName: cleanOutputVar } : {}),
            },
          };
          runContext.access_token = tokenVal;
          runContext.token = tokenVal;
          runContext.auth = context.auth;
          runContext.authSteps = context.authSteps;

          if (cleanOutputVar) {
            context.vars = { ...(context.vars || {}), [cleanOutputVar]: tokenVal };
            context[cleanOutputVar] = tokenVal;
            runContext.vars = context.vars;
            runContext[cleanOutputVar] = tokenVal;
          }

          if (targetConn?.name) {
            const nameSlug = targetConn.name.toLowerCase().replace(/[^a-z0-9_]/g, "_");
            context.oauth = context.oauth || {};
            context.oauth[nameSlug] = { token: tokenVal, access_token: tokenVal, response: finalResult.response };
            runContext.oauth = context.oauth;
          }
        }

        const maskedToken = tokenVal ? (tokenVal.length > 20 ? `${tokenVal.slice(0, 10)}...${tokenVal.slice(-6)}` : "***") : undefined;
        pushStepLog({
          stepId: step.id,
          stepType: "oauth_token" as any,
          status: finalResult.success ? "success" : "error",
          request: {
            url: tokenUrl,
            method: tokenMethod,
            grantType: tokenGrantType || undefined,
            username: tokenUsername || undefined,
            outputVar: cleanOutputVar || undefined,
          },
          response: finalResult.success
            ? {
                access_token: maskedToken,
                token_type: "Bearer",
                ...(cleanOutputVar ? { output_var: cleanOutputVar } : {}),
              }
            : undefined,
          error: finalResult.error,
          latencyMs: finalResult.latencyMs,
        });

        if (!finalResult.success) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
            stepId: step.id,
            error: finalResult.error,
            timestamp: new Date().toISOString(),
          });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: {
            access_token: maskedToken,
            token_type: responsePayload?.token_type || "Bearer",
            ...(cleanOutputVar ? { output_var: cleanOutputVar } : {}),
          },
          latencyMs: finalResult.latencyMs,
          timestamp: new Date().toISOString(),
        });
        return "continue";
      }

      if (step.type === "authz") {
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: "authz",
          timestamp: new Date().toISOString(),
        });

        const provider: AuthzProvider = step.authzProvider || (step as any).authzProtocol || "authzen_grpc";
        const onDeny: AuthzOnDeny = step.authzOnDeny || "enforce";
        const isGrpcProvider = provider === "authzen_grpc" || provider === "rrm_grpc";

        let targetServerAddress = step.serverAddress || serverAddress || "";
        let targetRestUrl = interpolateTemplate(step.restUrl || (step as any).url || "", context).trim();
        let stepCaId = step.caId ?? defaultCaId;
        let stepUseTls = step.useTls;
        let stepAcceptInvalidCert = step.acceptInvalidCert;
        let stepProtoContent = step.protoContent || "";
        let authHeaderName = "Authorization";
        let connTimeoutMs: number | undefined;
        const metadata: Record<string, string> = {};

        if (step.connectionId) {
          try {
            const conn = (await resolveRunConnection(step.connectionId)) as any;
            if (conn) {
              if (conn.serverAddress && !step.serverAddress) {
                targetServerAddress = conn.serverAddress;
              }
              if (conn.url) {
                if (targetRestUrl && !targetRestUrl.startsWith("http://") && !targetRestUrl.startsWith("https://")) {
                  targetRestUrl = conn.url.replace(/\/+$/, "") + "/" + targetRestUrl.replace(/^\/+/, "");
                } else if (!targetRestUrl) {
                  targetRestUrl = conn.url;
                }
                if (!targetServerAddress) {
                  targetServerAddress = String(conn.url).replace(/^https?:\/\//, "").split("/")[0] || "";
                }
              }
              if (conn.caId && !step.caId) stepCaId = conn.caId;
              if (stepUseTls === undefined && conn.useTls !== undefined) stepUseTls = conn.useTls;
              if (stepAcceptInvalidCert === undefined && conn.acceptInvalidCert !== undefined) {
                stepAcceptInvalidCert = conn.acceptInvalidCert;
              }
              if (conn.tokenHeaderName) authHeaderName = conn.tokenHeaderName;
              if (conn.timeoutMs) connTimeoutMs = Number(conn.timeoutMs);
              if (conn.metadata) {
                try {
                  const connMeta = typeof conn.metadata === "string" ? JSON.parse(conn.metadata) : conn.metadata;
                  for (const [k, v] of Object.entries(connMeta || {})) {
                    metadata[k] = String(v);
                  }
                } catch {}
              }
              if (conn.headers) {
                try {
                  const connHeaders = typeof conn.headers === "string" ? JSON.parse(conn.headers) : conn.headers;
                  for (const [k, v] of Object.entries(connHeaders || {})) {
                    metadata[k] = String(v);
                  }
                } catch {}
              }
              if (!stepProtoContent && conn.protoId) {
                try {
                  const rawProto = await resolveRunProto(conn.protoId);
                  if (rawProto?.content) stepProtoContent = rawProto.content;
                } catch {}
              }
            }
          } catch (e) {
            console.error("[WORKFLOW] Could not resolve connection for authz step:", e);
          }
        }

        if (stepAuthHeader) {
          metadata[authHeaderName] = stepAuthHeader;
        }

        if (step.headersTemplate) {
          try {
            const parsedHeaders = JSON.parse(step.headersTemplate);
            const evaluatedHeaders = evaluatePayload(parsedHeaders, context);
            for (const [key, value] of Object.entries(evaluatedHeaders || {})) {
              const strVal = String(value ?? "").trim();
              if (
                key.toLowerCase() === authHeaderName.toLowerCase() &&
                (!strVal || strVal === "Bearer" || strVal === "Basic") &&
                stepAuthHeader
              ) {
                continue;
              }
              metadata[key] = String(value);
            }
          } catch (e) {
            console.error(`Failed to parse/evaluate headers for authz step ${step.id}:`, e);
          }
        }

        const defaultSubjectPropsTemplate = JSON.stringify({
          oidc_claims: "{{ $user.oidc.claims }}",
          userdata: "{{ $user.userdata }}",
          roles: "{{ $user.userdata.groups }}",
          platform_role: "{{ $user.userdata.platformRole }}",
        });

        const sInput: NormalizedAuthzInput = {
          spaceId: interpolateTemplate(step.authzSpaceId || "default", context).trim() || "default",
          subjectType: interpolateTemplate(step.authzSubjectType || "user", context).trim() || "user",
          subjectId:
            interpolateTemplate(step.authzSubjectId || "{{ $user.username }}", context).trim() ||
            context.$user?.username ||
            context.$user?.sub ||
            "anonymous",
          subjectProperties: evaluateJsonOrTemplateObject(
            step.authzSubjectProperties !== undefined ? step.authzSubjectProperties : defaultSubjectPropsTemplate,
            context
          ),
          actionName: interpolateTemplate(step.authzActionName || "access", context).trim() || "access",
          actionProperties: evaluateJsonOrTemplateObject(step.authzActionProperties || "{}", context),
          resourceType: interpolateTemplate(step.authzResourceType || "resource", context).trim() || "resource",
          resourceId: interpolateTemplate(step.authzResourceId || "default", context).trim() || "default",
          resourceProperties: evaluateJsonOrTemplateObject(step.authzResourceProperties || "{}", context),
          context: evaluateJsonOrTemplateObject(step.authzContext || "{}", context),
        };

        let requestPayload: Record<string, any>;
        if (step.authzCustomPayload && step.requestBodyTemplate?.trim()) {
          requestPayload = evaluateJsonOrTemplateObject(step.requestBodyTemplate, context);
        } else if (provider === "authzen_grpc") {
          requestPayload = {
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
          };
        } else if (provider === "rrm_grpc") {
          requestPayload = {
            space_id: sInput.spaceId,
            principal: {
              entity_type: sInput.subjectType || "User",
              entity_id: sInput.subjectId,
            },
            action: {
              entity_type: "Action",
              entity_id: sInput.actionName,
            },
            resource: {
              entity_type: sInput.resourceType || "Resource",
              entity_id: sInput.resourceId,
            },
            context_json: JSON.stringify({
              ...sInput.context,
              subject_properties: sInput.subjectProperties,
              action_properties: sInput.actionProperties,
              resource_properties: sInput.resourceProperties,
            }),
            additional_entities: [],
          };
        } else if (provider === "cerbos_rest") {
          requestPayload = buildCerbosRestPayload(sInput, `${runId}_${step.id}`);
        } else {
          // authzen_rest
          requestPayload = {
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
        }

        if (isStepDryRun) {
          const effectiveTarget = isGrpcProvider
            ? {
                protocol: provider,
                serverAddress: targetServerAddress || "localhost:50051",
                serviceName:
                  step.serviceName ||
                  (provider === "rrm_grpc"
                    ? "rrm.v1.AuthorizationService"
                    : "authzen.authorization.v1.AuthorizationService"),
                methodName:
                  step.methodName || (provider === "rrm_grpc" ? "Authorize" : "AccessEvaluation"),
                headers: maskSensitiveHeaders(metadata),
              }
            : {
                protocol: provider,
                url: normalizeStepHttpUrl(targetRestUrl),
                method: "POST",
                headers: maskSensitiveHeaders(metadata),
              };
          return recordDryRunResult("authz", requestPayload, effectiveTarget);
        }

        let execSuccess = false;
        let rawResponse: any = undefined;
        let execError: string | undefined = undefined;
        let latencyMs = 0;
        let requestMeta: any = requestPayload;

        if (isGrpcProvider) {
          const effectiveProto =
            stepProtoContent || (provider === "rrm_grpc" ? RRM_AUTHZ_PROTO_CONTENT : AUTHZEN_PROTO_CONTENT);
          const effectiveService =
            step.serviceName ||
            (provider === "rrm_grpc"
              ? "rrm.v1.AuthorizationService"
              : "authzen.authorization.v1.AuthorizationService");
          const effectiveMethod =
            step.methodName || (provider === "rrm_grpc" ? "Authorize" : "AccessEvaluation");

          const grpcRes = await executeGrpcCall({
            protoContent: effectiveProto,
            serverAddress: targetServerAddress || "localhost:50051",
            useTls: stepCaId !== "" || Boolean(stepUseTls),
            caCert: await resolveCaCert(stepCaId),
            acceptInvalidCert: stepCaId === ACCEPT_ALL_CA || Boolean(stepAcceptInvalidCert),
            serviceName: effectiveService,
            methodName: effectiveMethod,
            requestBody: requestPayload,
            metadata,
            timeoutMs: Number((step as any).timeoutMs) > 0 ? Number((step as any).timeoutMs) : connTimeoutMs,
          });
          execSuccess = grpcRes.success;
          rawResponse = grpcRes.data;
          execError = grpcRes.error;
          latencyMs = grpcRes.latencyMs || 0;
          requestMeta = {
            provider,
            serverAddress: targetServerAddress || "localhost:50051",
            service: `${effectiveService}/${effectiveMethod}`,
            body: requestPayload,
          };
        } else {
          // REST PDP (authzen_rest or cerbos_rest)
          let finalUrl = normalizeStepHttpUrl(targetRestUrl);
          if (finalUrl) {
            try {
              const parsedUrl = new URL(finalUrl);
              if (!parsedUrl.pathname || parsedUrl.pathname === "/") {
                if (provider === "cerbos_rest") {
                  parsedUrl.pathname = "/api/check/resources";
                } else if (sInput.spaceId && sInput.spaceId !== "default") {
                  parsedUrl.pathname = `/spaces/${encodeURIComponent(sInput.spaceId)}/access/v1/evaluation`;
                } else {
                  parsedUrl.pathname = "/access/v1/evaluation";
                }
                finalUrl = parsedUrl.toString();
              }
            } catch {}
          }

          const startTimeMs = Date.now();
          try {
            if (!finalUrl) {
              throw new Error("Authorization REST URL is empty");
            }
            const timeoutMs = Number((step as any).timeoutMs || connTimeoutMs || 15000);
            const headersObj: Record<string, string> = {
              "Content-Type": "application/json",
              ...metadata,
            };
            const fetchOptions: RequestInit = {
              method: "POST",
              headers: headersObj,
              body: JSON.stringify(requestPayload),
              signal: AbortSignal.timeout(timeoutMs),
            };
            const stepCaCert = await resolveCaCert(stepCaId);
            if (stepCaId) {
              (fetchOptions as any).tls = {
                ca: stepCaCert,
                rejectUnauthorized: stepCaId !== ACCEPT_ALL_CA,
              };
            }

            const res = await fetch(finalUrl, fetchOptions);
            latencyMs = Date.now() - startTimeMs;
            const contentType = res.headers.get("content-type") || "";
            const data = contentType.includes("application/json")
              ? await res.json()
              : parseJsonString(await res.text());

            if (!res.ok) {
              throw new Error(`HTTP ${res.status}: ${typeof data === "object" ? JSON.stringify(data) : data}`);
            }
            execSuccess = true;
            rawResponse = data;
          } catch (err: any) {
            latencyMs = Date.now() - startTimeMs;
            const rawErr = err?.cause?.message
              ? `${err.message} (${err.cause.message})`
              : err?.message || String(err);
            execSuccess = false;
            execError = rawErr.startsWith("HTTP ")
              ? rawErr
              : `Authz REST POST ${finalUrl || "(empty URL)"} failed: ${rawErr}`;
          }
          requestMeta = {
            provider,
            url: finalUrl,
            method: "POST",
            body: requestPayload,
          };
        }

        if (!execSuccess) {
          context.steps[step.id] = {
            request: requestMeta,
            response: undefined,
            error: execError,
          };
          pushStepLog({
            stepId: step.id,
            stepType: "authz",
            status: "error",
            request: requestMeta,
            error: execError,
            latencyMs,
            meta: { provider, onDeny, spaceId: sInput.spaceId },
          });
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
            stepId: step.id,
            error: execError,
            timestamp: new Date().toISOString(),
          });
          return "abort";
        }

        const normalized = normalizeAuthzResponse(provider, rawResponse, sInput.actionName);
        const deniedAndEnforced = !normalized.decision && onDeny === "enforce";
        const denyErrorMsg = deniedAndEnforced
          ? `Authorization denied by PDP (${provider}): ${normalized.reason || "Access denied"}`
          : undefined;

        context.steps[step.id] = {
          request: requestMeta,
          response: normalized,
          decision: normalized.decision,
          allowed: normalized.allowed,
          error: denyErrorMsg,
        };

        pushStepLog({
          stepId: step.id,
          stepType: "authz",
          status: deniedAndEnforced ? "error" : "success",
          request: requestMeta,
          response: normalized,
          error: denyErrorMsg,
          latencyMs,
          meta: {
            provider,
            onDeny,
            decision: normalized.decision,
            spaceId: sInput.spaceId,
          },
        });

        if (deniedAndEnforced) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
            stepId: step.id,
            error: denyErrorMsg,
            response: normalized,
            timestamp: new Date().toISOString(),
          });
          return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: normalized,
          latencyMs,
          timestamp: new Date().toISOString(),
        });
        return "continue";
      }

      if (step.type === "rest") {
        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: step.id,
          stepType: "rest",
          timestamp: new Date().toISOString(),
        });

        let requestPayload;
        const rawRestUrl = step.restUrl || (step as any).url || "";
        let evaluatedUrl = rawRestUrl;
        
        try {
          evaluatedUrl = interpolateTemplate(rawRestUrl, context).trim();
        } catch(e) {
          evaluatedUrl = rawRestUrl.trim();
        }

        const method = String(step.restMethod || (step as any).method || (step.direction === "write" ? "POST" : "GET")).toUpperCase();
        const hasBody = method !== "GET" && method !== "DELETE";
        const rawBodyTemplate =
          step.requestBodyTemplate ??
          (typeof (step as any).body === "string"
            ? (step as any).body
            : (step as any).body
              ? JSON.stringify((step as any).body)
              : "");

        if (hasBody) {
          const exactMatch = (rawBodyTemplate || "").trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
          if (exactMatch) {
             requestPayload = get(context, exactMatch[1].trim());
          } else {
             try {
                const parsedTemplate = safeJsonParseWithEscapes(rawBodyTemplate || "{}");
                requestPayload = evaluatePayload(parsedTemplate, context);
             } catch(e) {
                requestPayload = interpolateTemplate(rawBodyTemplate || "", context);
             }
          }
        }

        let metadata: Record<string, string> = {};
        let authHeaderName = "Authorization";
        let connTimeoutMs: number | undefined;

        // Resolve HTTP connection details from saved connection BEFORE applying local URL fallback
        if (step.connectionId) {
          try {
            const conn = (await resolveRunConnection(step.connectionId)) as any;
            if (conn) {
              // Use connection URL as base if step URL is relative or empty
              if (conn.url && evaluatedUrl && !evaluatedUrl.startsWith("http://") && !evaluatedUrl.startsWith("https://")) {
                evaluatedUrl = conn.url.replace(/\/+$/, "") + "/" + evaluatedUrl.replace(/^\/+/, "");
              } else if (conn.url && !evaluatedUrl) {
                evaluatedUrl = conn.url;
              }
              if (conn.caId && !step.caId) step.caId = conn.caId;
              if (conn.tokenHeaderName) authHeaderName = conn.tokenHeaderName;
              if (conn.timeoutMs) connTimeoutMs = Number(conn.timeoutMs);
              if (conn.headers) {
                try {
                  const connHeaders = typeof conn.headers === "string" ? JSON.parse(conn.headers) : conn.headers;
                  for (const [k, v] of Object.entries(connHeaders || {})) {
                    metadata[k] = String(v);
                  }
                } catch {}
              }
            }
          } catch (e) {
            console.error("[WORKFLOW] Could not resolve HTTP connection:", e);
          }
        }

        evaluatedUrl = normalizeStepHttpUrl(evaluatedUrl);

        if (stepAuthHeader) {
          metadata[authHeaderName] = stepAuthHeader;
        }

        const rawHeadersTemplate =
          step.headersTemplate ??
          (typeof (step as any).headers === "string"
            ? (step as any).headers
            : (step as any).headers
              ? JSON.stringify((step as any).headers)
              : "");
        if (rawHeadersTemplate) {
          try {
            const parsedHeaders = JSON.parse(rawHeadersTemplate);
            const evaluatedHeaders = evaluatePayload(parsedHeaders, context);
            for (const [key, value] of Object.entries(evaluatedHeaders)) {
              const strVal = String(value ?? "").trim();
              if (
                key.toLowerCase() === authHeaderName.toLowerCase() &&
                (!strVal || strVal === "Bearer" || strVal === "Basic") &&
                stepAuthHeader
              ) {
                continue;
              }
              metadata[key] = String(value);
            }
          } catch (e) {
            console.error(`Failed to parse/evaluate headers for REST step ${step.id}:`, e);
          }
        }

        if (isStepDryRun) {
          const dryRestReq = {
            url: evaluatedUrl,
            method,
            headers: maskSensitiveHeaders(metadata),
            ...(hasBody && requestPayload !== undefined ? { body: requestPayload } : {}),
          };
          return recordDryRunResult("rest", dryRestReq, {
            protocol: "rest",
            url: evaluatedUrl,
            method,
          });
        }

        let execResult;
        let latencyMs = 0;
        const startTimeMs = Date.now();
        try {
          if (!evaluatedUrl) {
            throw new Error("REST URL is empty");
          }
          const timeoutMs = Number((step as any).timeoutMs || connTimeoutMs || 15000);
          const fetchOptions: RequestInit = {
            method,
            headers: metadata,
            signal: AbortSignal.timeout(timeoutMs),
          };
          const stepCaId = step.caId ?? defaultCaId;
          const stepCaCert = await resolveCaCert(stepCaId);
          if (stepCaId) {
            (fetchOptions as any).tls = {
              ca: stepCaCert,
              rejectUnauthorized: stepCaId !== ACCEPT_ALL_CA,
            };
          }

          if (hasBody && requestPayload !== undefined) {
             fetchOptions.body = typeof requestPayload === "object" ? JSON.stringify(requestPayload) : String(requestPayload);
             if (!fetchOptions.headers) fetchOptions.headers = {};
             if (!(fetchOptions.headers as any)["Content-Type"] && typeof requestPayload === "object") {
                (fetchOptions.headers as any)["Content-Type"] = "application/json";
             }
          }

          const res = await fetch(evaluatedUrl, fetchOptions);
          latencyMs = Date.now() - startTimeMs;
          
          let data;
          const contentType = res.headers.get("content-type");
          if (contentType && contentType.includes("application/json")) {
             data = await res.json();
          } else {
             data = parseJsonString(await res.text());
          }

          if (!res.ok) {
             throw new Error(`HTTP ${res.status}: ${typeof data === "object" ? JSON.stringify(data) : data}`);
          }
          execResult = { success: true, data, latencyMs };
        } catch(err: any) {
          latencyMs = Date.now() - startTimeMs;
          const rawErr = err?.cause?.message ? `${err.message} (${err.cause.message})` : (err?.message || String(err));
          execResult = {
            success: false,
            error: rawErr.startsWith("HTTP ") ? rawErr : `REST ${method} ${evaluatedUrl || "(empty URL)"} failed: ${rawErr}`,
            latencyMs,
          };
        }

        context.steps[step.id] = {
           request: requestPayload,
           url: evaluatedUrl,
           response: execResult.success ? execResult.data : undefined,
           error: !execResult.success ? execResult.error : undefined,
        };

        const logRecord: WorkflowRunLog = {
           stepId: step.id,
           stepType: "rest" as any,
           status: execResult.success ? "success" : "error",
           request: { url: evaluatedUrl, method, body: requestPayload },
           response: execResult.success ? execResult.data : undefined,
           error: execResult.error,
           latencyMs: execResult.latencyMs,
        };
        pushStepLog(logRecord);

        if (!execResult.success) {
           emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
             stepId: step.id,
             error: execResult.error,
             timestamp: new Date().toISOString(),
           });
           return "abort";
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: step.id,
          response: execResult.data,
          latencyMs: execResult.latencyMs,
          timestamp: new Date().toISOString(),
        });
        return "continue";
      }

      const grpcStepStart = Date.now();
      emitWorkflowEvent(runId, workflow.id || "", "step_start", {
        stepId: step.id,
        stepType: "grpc",
        timestamp: new Date().toISOString(),
      });

      let requestPayload;

      // Check if the entire template is a single variable reference e.g. "{{ steps.step_1.response }}"
      const exactMatch = (step.requestBodyTemplate || "").trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
      if (exactMatch) {
        requestPayload = get(context, exactMatch[1].trim());
      } else {
        let parsedTemplate;
        try {
          parsedTemplate = safeJsonParseWithEscapes(step.requestBodyTemplate || "{}");
        } catch (e: any) {
          throw new Error(`Invalid request payload in step ${step.id}: Must be a JSON object or a single exact template {{ variable }}. Error: ${e.message}`);
        }
        // Evaluate the dynamic placeholders
        requestPayload = evaluatePayload(parsedTemplate, context);
      }

      // Evaluate headers if present
      let metadata: Record<string, string> = {};
      let stepProtoContent = step.protoContent || protoContent;
      let connTimeoutMs: number | undefined;
      
      // Resolve gRPC connection details from saved connection
      if (step.connectionId) {
        try {
          const conn = (await resolveRunConnection(step.connectionId)) as any;
          if (conn) {
            if (conn.serverAddress && !step.serverAddress) step.serverAddress = conn.serverAddress;
            if (conn.caId && !step.caId) step.caId = conn.caId;
            if (!step.caId) step.useTls = step.useTls ?? conn.useTls;
            step.acceptInvalidCert = step.acceptInvalidCert ?? conn.acceptInvalidCert;
            if (conn.timeoutMs) connTimeoutMs = Number(conn.timeoutMs);
            if (!stepProtoContent && conn.protoId) {
              try {
                const rawProto = await resolveRunProto(conn.protoId);
                if (rawProto?.content) stepProtoContent = rawProto.content;
              } catch {}
            }
            if (conn.metadata) {
              try {
                const connMeta = JSON.parse(conn.metadata);
                for (const [k, v] of Object.entries(connMeta)) {
                  metadata[k] = String(v);
                }
              } catch {}
            }
          }
        } catch (e) {
          console.error("[WORKFLOW] Could not resolve gRPC connection:", e);
        }
      }

      if (stepAuthHeader) {
        metadata["Authorization"] = stepAuthHeader;
      }

      if (step.headersTemplate) {
        try {
          const parsedHeaders = JSON.parse(step.headersTemplate);
          const evaluatedHeaders = evaluatePayload(parsedHeaders, context);
          for (const [key, value] of Object.entries(evaluatedHeaders)) {
            const strVal = String(value ?? "").trim();
            if (
              key.toLowerCase() === "authorization" &&
              (!strVal || strVal === "Bearer" || strVal === "Basic") &&
              stepAuthHeader
            ) {
              continue;
            }
            metadata[key] = String(value);
          }
        } catch (e) {
          console.error(`Failed to parse/evaluate headers for step ${step.id}:`, e);
        }
      }

      const isCustomStep = step.connectionMode === "custom" || (!step.connectionId && step.serverAddress);
      const cleanStepConnId = (step.connectionId || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
      const cleanSchemaConnId = (step.grpcSchemaConnectionId || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
      const descriptorSet = (
        step.grpcDescriptorSet && (
          (isCustomStep && (cleanSchemaConnId === "custom" || !cleanSchemaConnId)) ||
          (!isCustomStep && cleanSchemaConnId === cleanStepConnId)
        )
      ) ? step.grpcDescriptorSet : undefined;

      // Execute gRPC call
      const stepCaId = step.caId ?? defaultCaId;
      const resolvedGrpcAddr = (step.serverAddress || serverAddress || "").trim();
      const grpcUseTls = stepCaId !== "" || !!step.useTls;
      if (isStepDryRun) {
        return recordDryRunResult("grpc", requestPayload, {
          protocol: "grpc",
          serverAddress: resolvedGrpcAddr,
          serviceName: step.serviceName || "",
          methodName: step.methodName || "",
          useTls: grpcUseTls,
          headers: maskSensitiveHeaders(metadata),
        });
      }
      const grpcStepTimeoutMs =
        Number((step as any).timeoutMs) > 0 ? Number((step as any).timeoutMs) : connTimeoutMs;
      const resolvedCaCert = await resolveCaCert(stepCaId);
      let effectiveDescriptorSet = descriptorSet;
      let reflectionFallbackError: string | undefined;
      if (!stepProtoContent && resolvedGrpcAddr) {
        const needsRefresh =
          !effectiveDescriptorSet ||
          (() => {
            const compat = inspectDescriptorRequestCompatibility(
              effectiveDescriptorSet,
              step.serviceName || "",
              step.methodName || "",
              requestPayload
            );
            return compat.methodMissing || compat.unknownKeys.length > 0;
          })();
        if (needsRefresh) {
          const remainingForReflection =
            grpcStepTimeoutMs !== undefined
              ? grpcStepTimeoutMs - (Date.now() - grpcStepStart)
              : 8000;
          if (grpcStepTimeoutMs !== undefined && remainingForReflection <= 0) {
            reflectionFallbackError = `gRPC step timed out after ${grpcStepTimeoutMs}ms before reflection could start`;
          } else {
            const reflected = await resolveRunGrpcReflection({
              serverAddress: resolvedGrpcAddr,
              useTls: grpcUseTls,
              caId: stepCaId,
              caCert: resolvedCaCert,
              acceptInvalidCert: stepCaId === ACCEPT_ALL_CA || step.acceptInvalidCert,
              metadata,
              timeoutMs: Math.min(8000, Math.max(50, remainingForReflection)),
            });
            if (reflected.descriptorSet) {
              effectiveDescriptorSet = reflected.descriptorSet;
            } else if (!effectiveDescriptorSet && reflected.error) {
              reflectionFallbackError = `No .proto schema provided and live gRPC reflection on '${resolvedGrpcAddr}' failed: ${reflected.error}`;
            }
          }
        }
      }
      const remainingGrpcMs =
        grpcStepTimeoutMs !== undefined
          ? grpcStepTimeoutMs - (Date.now() - grpcStepStart)
          : undefined;
      if (!reflectionFallbackError && grpcStepTimeoutMs !== undefined && remainingGrpcMs !== undefined && remainingGrpcMs <= 0) {
        reflectionFallbackError = `gRPC step timed out after ${grpcStepTimeoutMs}ms before call could start`;
      }
      const execResult = reflectionFallbackError
        ? { success: false, error: reflectionFallbackError, latencyMs: Date.now() - grpcStepStart }
        : await executeGrpcCall({
            protoContent: stepProtoContent,
            descriptorSet: effectiveDescriptorSet,
            serverAddress: resolvedGrpcAddr,
            useTls: grpcUseTls,
            caCert: resolvedCaCert,
            acceptInvalidCert: stepCaId === ACCEPT_ALL_CA || step.acceptInvalidCert,
            serviceName: step.serviceName || "",
            methodName: step.methodName || "",
            requestBody: requestPayload,
            metadata,
            timeoutMs: remainingGrpcMs,
          });


      // Save to context
      context.steps[step.id] = {
        request: requestPayload,
        response: execResult.success ? execResult.data : undefined,
        error: !execResult.success ? (execResult.error || "Unknown Error") : undefined,
      };

      // Add log
      const logRecord: WorkflowRunLog = {
        stepId: step.id,
        stepType: "grpc",
        status: execResult.success ? "success" : "error",
        request: requestPayload,
        response: execResult.data,
        error: execResult.error,
        latencyMs: execResult.latencyMs,
      };
      pushStepLog(logRecord);

      // Stop workflow on failure
      if (!execResult.success) {
        emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
          stepId: step.id,
          error: execResult.error,
          timestamp: new Date().toISOString(),
        });
        return "abort";
      }

      emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
        stepId: step.id,
        response: execResult.data,
        latencyMs: execResult.latencyMs,
        timestamp: new Date().toISOString(),
      });

      return "continue";

      }); // end Sentry.startSpan for step

      return { outcome: stepResult, step, logs: stepLogs, pendingApproval };
    };

    const waves = buildExecutionWaves(executionSteps, workflow.direction);
    for (const wave of waves) {
      const remainingWave = wave.filter((s) => !completedStepIdSet.has(s.id));
      if (remainingWave.length === 0) continue;

      if (remainingWave.length === 1 && remainingWave[0].type === "loop") {
        const rawLoopStep = remainingWave[0];
        const loopStep = await resolveObjectSecrets({ ...rawLoopStep }, STEP_SECRET_FIELDS);
        const loopStartMs = Date.now();
        const loopStartIso = new Date().toISOString();

        emitWorkflowEvent(runId, workflow.id || "", "step_start", {
          stepId: loopStep.id,
          stepType: "loop",
          timestamp: loopStartIso,
        });

        const bodyStepIds = collectLoopBodyStepIds(loopStep.id, executionSteps);
        const bodySteps = bodyStepIds
          .map((id) => executionSteps.find((s) => s.id === id))
          .filter((s): s is WorkflowStep => Boolean(s));

        const srcIds = Array.isArray(loopStep.sourceStepIds) ? loopStep.sourceStepIds : [];
        const srcEntries = srcIds
          .map((id) => ({ stepId: id, data: runContext.steps[id]?.response }))
          .filter((entry) => entry.data !== undefined);
        const rawLoopInput =
          srcEntries.length === 1
            ? srcEntries[0].data
            : srcEntries.length > 1
              ? mergeTransformSources(srcEntries, "concat")
              : null;

        const itemVar = (loopStep.loopItemVar || "item").trim() || "item";
        if (hasInvalidLoopItemsPath(loopStep.loopItemsPath, itemVar)) {
          const invalidPathErr = `Loop step "${loopStep.id}" has an iteration variable (${loopStep.loopItemsPath}) in Items Array Path. Leave Items Array Path blank when the upstream step already outputs a list, and place {{ ${itemVar}.id }} inside the downstream step's request body instead.`;
          runContext.steps[loopStep.id] = {
            request: { itemsPath: loopStep.loopItemsPath },
            response: null,
            error: invalidPathErr,
          };
          runRecord.logs.push({
            stepId: loopStep.id,
            stepType: "loop",
            status: "error",
            request: { itemsPath: loopStep.loopItemsPath },
            error: invalidPathErr,
            latencyMs: Date.now() - loopStartMs,
            timestamp: new Date().toISOString(),
          });
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", { stepId: loopStep.id, error: invalidPathErr });
          runRecord.status = "failed";
          runRecord.endTime = new Date().toISOString();
          runRecord.pendingApproval = null;
          runRecord.completedStepIds = Array.from(completedStepIdSet);
          await saveRunState(true);
          emitWorkflowEvent(runId, workflow.id || "", "workflow_failed", {
            runId,
            workflowId: workflow.id,
            status: "failed",
            error: invalidPathErr,
            endTime: runRecord.endTime,
          });
          return;
        }

        const explicitItemsPath = loopStep.loopItemsPath
          ? interpolateTemplate(loopStep.loopItemsPath, runContext).trim()
          : "";
        let { items, resolvedPath } = resolveInputArray(rawLoopInput, explicitItemsPath);

        const onError = loopStep.loopOnError === "continue" ? "continue" : "stop";
        const concurrency = Math.min(10, Math.max(1, Number(loopStep.loopConcurrency) || 1));
        const maxIterations = Math.min(1000, Math.max(1, Number(loopStep.loopMaxIterations) || 100));
        const onLimit = loopStep.loopOnLimit === "truncate" ? "truncate" : "error";
        const delayMs = Math.min(60000, Math.max(0, Number(loopStep.loopDelayMs) || 0));

        if (items.length > maxIterations && onLimit === "error") {
          const limitErr = `Loop step "${loopStep.id}" received ${items.length} items, exceeding maxIterations (${maxIterations}). Raise maxIterations or set onLimit to "truncate".`;
          runContext.steps[loopStep.id] = {
            request: { total: items.length, maxIterations, itemsPath: resolvedPath },
            response: null,
            error: limitErr,
          };
          runRecord.logs.push({
            stepId: loopStep.id,
            stepType: "loop",
            status: "error",
            request: { total: items.length, maxIterations, itemsPath: resolvedPath },
            error: limitErr,
            latencyMs: Date.now() - loopStartMs,
            timestamp: new Date().toISOString(),
          });
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", { stepId: loopStep.id, error: limitErr });
          runRecord.status = "failed";
          runRecord.endTime = new Date().toISOString();
          runRecord.pendingApproval = null;
          runRecord.completedStepIds = Array.from(completedStepIdSet);
          await saveRunState(true);
          emitWorkflowEvent(runId, workflow.id || "", "workflow_failed", {
            runId,
            workflowId: workflow.id,
            status: "failed",
            error: limitErr,
            endTime: runRecord.endTime,
          });
          return;
        }

        let truncated = false;
        if (items.length > maxIterations && onLimit === "truncate") {
          items = items.slice(0, maxIterations);
          truncated = true;
        }

        completedStepIdSet.add(loopStep.id);
        for (const bStep of bodySteps) {
          completedStepIdSet.add(bStep.id);
        }

        if (items.length === 0) {
          const emptySummary = {
            total: 0,
            executed: 0,
            succeeded: 0,
            failed: 0,
            truncated,
            results: [],
          };
          runContext.steps[loopStep.id] = {
            request: { total: 0, itemsPath: resolvedPath, concurrency, onError },
            response: emptySummary,
          };
          runRecord.logs.push({
            stepId: loopStep.id,
            stepType: "loop",
            status: "success",
            request: { total: 0, itemsPath: resolvedPath, concurrency, onError },
            response: emptySummary,
            latencyMs: Date.now() - loopStartMs,
            timestamp: new Date().toISOString(),
            meta: { bodyStepIds },
          });
          for (const bStep of bodySteps) {
            runContext.steps[bStep.id] = { request: { iterations: 0 }, response: [] };
            runRecord.logs.push({
              stepId: bStep.id,
              stepType: bStep.type as any,
              status: "success",
              request: { iterations: 0, skipped: true },
              response: [],
              latencyMs: 0,
              timestamp: new Date().toISOString(),
              meta: { loopStepId: loopStep.id, skipped: true, iterations: [] },
            });
            emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
              stepId: bStep.id,
              response: [],
              latencyMs: 0,
            });
          }
          emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
            stepId: loopStep.id,
            response: emptySummary,
            latencyMs: Date.now() - loopStartMs,
          });
          saveRunState(false);
          continue;
        }

        const iterationResults: Array<any> = new Array(items.length).fill(undefined);
        const perBodyOutputs = new Map<
          string,
          Array<{
            executed: boolean;
            response: any;
            request: any;
            error?: string;
            latencyMs: number;
            status: "success" | "error";
            dryRun?: boolean;
            target?: any;
          }>
        >();
        for (const bStep of bodySteps) {
          perBodyOutputs.set(
            bStep.id,
            new Array(items.length).fill(null).map(() => ({
              executed: false,
              response: undefined,
              request: undefined,
              latencyMs: 0,
              status: "success" as const,
              dryRun: false,
            }))
          );
        }

        let stopRequested = false;

        const runOneIteration = async (idx: number) => {
          if (stopRequested) return;
          const currentItem = items[idx];
          const loopMeta = {
            index: idx,
            number: idx + 1,
            count: items.length,
            isFirst: idx === 0,
            isLast: idx === items.length - 1,
            item: currentItem,
            stepId: loopStep.id,
          };
          const iterContext: typeof runContext = {
            ...runContext,
            item: currentItem,
            $item: currentItem,
            [itemVar]: currentItem,
            loop: loopMeta,
            $loop: loopMeta,
            steps: {
              ...runContext.steps,
              [loopStep.id]: { request: loopMeta, response: currentItem },
            },
          };

          let iterError: string | undefined;
          const iterStepResponses: Record<string, any> = {};

          for (const bStep of bodySteps) {
            const singleRes = await executeSingleStep(bStep, iterContext);
            const lastLog = singleRes.logs[singleRes.logs.length - 1];
            const bArr = perBodyOutputs.get(bStep.id)!;
            const stepErr =
              singleRes.outcome === "abort"
                ? lastLog?.error || "Loop body step failed"
                : singleRes.outcome === "pause"
                  ? "Approval gates are not supported inside a loop body"
                  : undefined;

            bArr[idx] = {
              executed: true,
              response: iterContext.steps[bStep.id]?.response ?? lastLog?.response,
              request: iterContext.steps[bStep.id]?.request ?? lastLog?.request,
              error: stepErr,
              latencyMs: lastLog?.latencyMs || 0,
              status: stepErr ? "error" : "success",
              dryRun: Boolean(lastLog?.dryRun || lastLog?.meta?.dryRun),
              target: lastLog?.meta?.target,
            };
            iterStepResponses[bStep.id] = bArr[idx].response;

            if (stepErr) {
              iterError = stepErr;
              if (onError === "stop") {
                stopRequested = true;
              }
              break;
            }
          }

          iterationResults[idx] = {
            index: idx,
            status: iterError ? "error" : "success",
            item: currentItem,
            outputs: iterStepResponses,
            ...(iterError ? { error: iterError } : {}),
          };

          emitWorkflowEvent(runId, workflow.id || "", "step_chunk", {
            stepId: loopStep.id,
            chunk: {
              iteration: idx + 1,
              total: items.length,
              status: iterError ? "error" : "success",
              item: currentItem,
              error: iterError,
            },
          });

          if (concurrency === 1 && delayMs > 0 && idx < items.length - 1 && !stopRequested) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        };

        if (concurrency <= 1) {
          for (let idx = 0; idx < items.length; idx++) {
            if (stopRequested) break;
            await runOneIteration(idx);
          }
        } else {
          let nextIdx = 0;
          const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
            while (!stopRequested) {
              const myIdx = nextIdx++;
              if (myIdx >= items.length) break;
              await runOneIteration(myIdx);
            }
          });
          await Promise.all(workers);
        }

        const executedResults = iterationResults.filter((r) => r !== undefined);
        const succeededCount = executedResults.filter((r) => r.status === "success").length;
        const failedCount = executedResults.filter((r) => r.status === "error").length;
        const firstFailure = executedResults.find((r) => r.status === "error");
        const loopSummary = {
          total: items.length,
          executed: executedResults.length,
          succeeded: succeededCount,
          failed: failedCount,
          truncated,
          results: executedResults,
        };

        for (const bStep of bodySteps) {
          const entries = (perBodyOutputs.get(bStep.id) || []).filter((e) => e.executed);
          const aggResponses = entries.map((e) => e.response);
          const aggRequests = entries.map((e) => e.request);
          const bFirstErr = entries.find((e) => e.status === "error")?.error;
          const bLatency = entries.reduce((sum, e) => sum + e.latencyMs, 0);
          const bIsDryRun = entries.length > 0 && entries.every((e) => Boolean(e.dryRun));
          const bTarget = entries.find((e) => e.target)?.target;

          runContext.steps[bStep.id] = {
            request: { iterations: entries.length, payloads: aggRequests },
            response: aggResponses,
            ...(bIsDryRun ? { dryRun: true } : {}),
            ...(bFirstErr ? { error: bFirstErr } : {}),
          };

          runRecord.logs.push({
            stepId: bStep.id,
            stepType: bStep.type as any,
            status: bFirstErr && (onError === "stop" || entries.every((e) => e.status === "error"))
              ? "error"
              : "success",
            ...(bIsDryRun ? { dryRun: true } : {}),
            request: { iterations: entries.length, payloads: aggRequests },
            response: aggResponses,
            ...(bFirstErr ? { error: bFirstErr } : {}),
            latencyMs: bLatency,
            timestamp: new Date().toISOString(),
            meta: {
              loopStepId: loopStep.id,
              iterationCount: entries.length,
              iterations: entries,
              ...(bIsDryRun ? { dryRun: true } : {}),
              ...(bTarget ? { target: bTarget } : {}),
            },
          });

          emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
            stepId: bStep.id,
            response: aggResponses,
            latencyMs: bLatency,
          });
        }

        const loopFailed = onError === "stop" && failedCount > 0;
        const loopErrorMsg = loopFailed
          ? `Loop stopped at iteration ${firstFailure.index + 1}/${items.length}: ${firstFailure.error}`
          : undefined;

        runContext.steps[loopStep.id] = {
          request: { total: items.length, itemsPath: resolvedPath, concurrency, onError },
          response: loopSummary,
          ...(loopErrorMsg ? { error: loopErrorMsg } : {}),
        };

        runRecord.logs.push({
          stepId: loopStep.id,
          stepType: "loop",
          status: loopFailed ? "error" : "success",
          request: { total: items.length, itemsPath: resolvedPath, concurrency, onError },
          response: loopSummary,
          ...(loopErrorMsg ? { error: loopErrorMsg } : {}),
          latencyMs: Date.now() - loopStartMs,
          timestamp: new Date().toISOString(),
          meta: { bodyStepIds },
        });

        applyUpstreamStepVariables(loopStep, runContext, runRecord.logs);

        if (loopFailed) {
          emitWorkflowEvent(runId, workflow.id || "", "step_failed", {
            stepId: loopStep.id,
            error: loopErrorMsg,
          });
          runRecord.status = "failed";
          runRecord.endTime = new Date().toISOString();
          runRecord.pendingApproval = null;
          runRecord.completedStepIds = Array.from(completedStepIdSet);
          await saveRunState(true);
          emitWorkflowEvent(runId, workflow.id || "", "workflow_failed", {
            runId,
            workflowId: workflow.id,
            status: "failed",
            error: loopErrorMsg,
            endTime: runRecord.endTime,
          });
          return;
        }

        emitWorkflowEvent(runId, workflow.id || "", "step_complete", {
          stepId: loopStep.id,
          response: loopSummary,
          latencyMs: Date.now() - loopStartMs,
        });
        saveRunState(false);
        continue;
      }

      const stepsToRun: WorkflowStep[] = [];
      for (const candidateStep of remainingWave) {
        // Windmill skip_failure branch propagation: if a non-Join step depends on a failed-skipped
        // upstream step in its branch, skip executing it so the rest of that branch stays clean
        // while sibling branches and any downstream Join continue normally.
        const failedParentId =
          candidateStep.type !== "join"
            ? (candidateStep.sourceStepIds || []).find((srcId) => failedSkippedStepIds.has(srcId))
            : undefined;
        if (failedParentId) {
          const skipMsg = `Skipped because upstream step "${failedParentId}" failed (skip_failure)`;
          failedSkippedStepIds.add(candidateStep.id);
          completedStepIdSet.add(candidateStep.id);
          runContext.steps[candidateStep.id] = {
            request: null,
            response: null,
            error: skipMsg,
            skippedFailure: true,
          };
          runRecord.logs.push({
            stepId: candidateStep.id,
            stepType: (candidateStep.type || "grpc") as any,
            status: "error",
            request: null,
            error: skipMsg,
            latencyMs: 0,
            timestamp: new Date().toISOString(),
            meta: { skippedFailure: true, skippedDueToUpstream: failedParentId },
          });
          continue;
        }
        stepsToRun.push(candidateStep);
      }

      if (stepsToRun.length === 0) continue;

      const waveResults = stepsToRun.length === 1
        ? [await executeSingleStep(stepsToRun[0])]
        : await Promise.all(stepsToRun.map((rawStep) => executeSingleStep(rawStep)));

      let aborted = false;
      let pausedPending: PendingApprovalInfo | undefined;
      for (const res of waveResults) {
        if (res.outcome === "abort" && shouldSkipStepFailure(res.step)) {
          // Windmill-style skip_failure: absorb error on this step/branch without crashing sibling branches
          for (const log of res.logs) {
            log.meta = { ...(log.meta || {}), skippedFailure: true };
            runRecord.logs.push(log);
          }
          const errMsg = res.logs.find((l) => l.error)?.error || "Step failed (skipped)";
          failedSkippedStepIds.add(res.step.id);
          completedStepIdSet.add(res.step.id);
          runContext.steps[res.step.id] = {
            ...(runContext.steps[res.step.id] || {}),
            error: errMsg,
            skippedFailure: true,
          };
          continue;
        }

        for (const log of res.logs) {
          runRecord.logs.push(log);
        }
        if (res.outcome === "abort") {
          aborted = true;
          continue;
        }
        if (res.outcome === "pause") {
          if (res.pendingApproval) {
            pausedPending = res.pendingApproval;
          }
          continue;
        }

        completedStepIdSet.add(res.step.id);

        // Map any upstream variables produced by this step in deterministic step order
        applyUpstreamStepVariables(res.step, context, res.logs);
      }

      if (aborted) {
        const failedLog = waveResults
          .flatMap((r) => r.logs)
          .find((l) => l.status === "error");
        runRecord.status = "failed";
        runRecord.endTime = new Date().toISOString();
        runRecord.pendingApproval = null;
        runRecord.completedStepIds = Array.from(completedStepIdSet);
        await saveRunState(true);
        emitWorkflowEvent(runId, workflow.id || "", "workflow_failed", {
          runId,
          workflowId: workflow.id,
          status: "failed",
          error: failedLog?.error || "Workflow step failed",
          endTime: runRecord.endTime,
        });
        return;
      }

      if (pausedPending) {
        runRecord.status = "waiting_approval";
        runRecord.pendingApproval = pausedPending;
        runRecord.completedStepIds = Array.from(completedStepIdSet);
        await saveRunState(true);
        emitWorkflowEvent(runId, workflow.id || "", "approval_required", {
          runId,
          workflowId: workflow.id,
          stepId: pausedPending.stepId,
          group: pausedPending.group,
          title: pausedPending.title,
          message: pausedPending.message,
          disallowSelf: pausedPending.disallowSelf,
          requestedAt: pausedPending.requestedAt,
          requestedBy: pausedPending.requestedBy,
          expiresAt: pausedPending.expiresAt,
        });
        return;
      }

      saveRunState(false);
    }

    // All steps successful
    runRecord.status = "completed";
    runRecord.endTime = new Date().toISOString();
    runRecord.pendingApproval = null;
    runRecord.completedStepIds = Array.from(completedStepIdSet);
    await saveRunState(true);

    if (cacheKey && cacheTtl > 0) {
      setCache(cacheKey, JSON.stringify({ context: sanitizeContextForStorage(context), logs: runRecord.logs }), cacheTtl).catch(() => {});
    }

    emitWorkflowEvent(runId, workflow.id || "", "workflow_complete", {
      runId,
      workflowId: workflow.id,
      status: "completed",
      endTime: runRecord.endTime,
    });
  } catch (error: any) {
    Sentry.captureException(error);
    runRecord.status = "failed";
    runRecord.endTime = new Date().toISOString();
    runRecord.pendingApproval = null;
    runRecord.completedStepIds = Array.from(completedStepIdSet);
    pushStepLog({
      stepId: "SYSTEM",
      status: "error",
      request: null,
      error: error.message,
    });
    await saveRunState(true);

    emitWorkflowEvent(runId, workflow.id || "", "workflow_failed", {
      runId,
      workflowId: workflow.id,
      status: "failed",
      error: error.message,
      endTime: runRecord.endTime,
    });
  }
}

function replaceApprovalStepLog(
  logs: WorkflowRunLog[],
  stepId: string,
  replacement: WorkflowRunLog
): WorkflowRunLog[] {
  const copy = Array.isArray(logs) ? [...logs] : [];
  for (let i = copy.length - 1; i >= 0; i--) {
    if (copy[i]?.stepId === stepId && copy[i]?.status === "waiting_approval") {
      copy[i] = replacement;
      return copy;
    }
  }
  copy.push(replacement);
  return copy;
}

/**
 * If `runRecord` is waiting for approval past its deadline, transition it to failed/expired
 * in SurrealDB and emit SSE failure events. Returns true if it expired.
 */
export async function expireWorkflowApprovalIfNeeded(
  db: any,
  runRecord: any,
  nowMs: number = Date.now()
): Promise<boolean> {
  if (!runRecord || runRecord.status !== "waiting_approval") return false;
  const pending = runRecord.pendingApproval as PendingApprovalInfo | undefined;
  if (!isApprovalExpired(pending, nowMs)) return false;

  const dbId = extractRunDbId(runRecord.id);
  if (!dbId || !pending) return false;
  const runRecordId = new RecordId("workflow_run", dbId);
  const decidedAt = new Date(nowMs).toISOString();
  const requestedAtMs = Date.parse(pending.requestedAt || decidedAt);
  const latencyMs = Number.isFinite(requestedAtMs) ? Math.max(0, nowMs - requestedAtMs) : 0;

  const expiredRecord: ApprovalRecord = {
    stepId: pending.stepId,
    group: pending.group,
    decision: "expired",
    decidedAt,
    comment: "Approval request expired",
    requestedAt: pending.requestedAt,
    requestedBy: pending.requestedBy,
    title: pending.title,
    message: pending.message,
  };

  const nextLogs = replaceApprovalStepLog(runRecord.logs || [], pending.stepId, {
    stepId: pending.stepId,
    stepType: "approval",
    status: "error",
    request: {
      group: pending.group,
      title: pending.title,
      message: pending.message,
      disallowSelf: pending.disallowSelf,
      expiresAt: pending.expiresAt,
    },
    response: expiredRecord,
    error: "Approval request expired",
    latencyMs,
    timestamp: decidedAt,
  });

  const nextHistory: ApprovalRecord[] = [
    ...(Array.isArray(runRecord.approvalHistory) ? runRecord.approvalHistory : []),
    expiredRecord,
  ];

  const { id: _ignoreId, ...rest } = runRecord;
  const updatedData = {
    ...rest,
    status: "failed",
    endTime: decidedAt,
    pendingApproval: null,
    approvalHistory: nextHistory,
    logs: nextLogs,
  };

  await db.query("UPDATE $id CONTENT $data", { id: runRecordId, data: updatedData });

  Object.assign(runRecord, updatedData, { id: `workflow_run:${dbId}` });

  const eventRunId = `workflow_run:${dbId}`;
  const wfId = String(runRecord.workflowId || "");
  emitWorkflowEvent(eventRunId, wfId, "step_failed", {
    stepId: pending.stepId,
    error: "Approval request expired",
    timestamp: decidedAt,
  });
  emitWorkflowEvent(eventRunId, wfId, "workflow_failed", {
    runId: eventRunId,
    workflowId: wfId,
    status: "failed",
    error: "Approval request expired",
    endTime: decidedAt,
  });

  return true;
}

/**
 * Scan waiting_approval runs and expire any whose deadline has passed.
 */
export async function sweepExpiredApprovals(
  db: any,
  nowMs: number = Date.now()
): Promise<number> {
  if (!db) return 0;
  let expiredCount = 0;
  try {
    const res: any = await db.query(
      "SELECT * FROM workflow_run WHERE status = 'waiting_approval' LIMIT 200;"
    );
    const rows = Array.isArray(res?.[0]) ? res[0] : Array.isArray(res) ? res : [];
    for (const row of rows) {
      if (row && (await expireWorkflowApprovalIfNeeded(db, row, nowMs))) {
        expiredCount++;
      }
    }
  } catch (err: any) {
    console.warn("[APPROVAL] sweepExpiredApprovals warning:", err?.message || err);
  }
  return expiredCount;
}

export interface DecideApprovalResult {
  ok: boolean;
  status: number;
  error?: string;
  decision?: ApprovalDecision;
  runStatus?: WorkflowRun["status"];
  run?: any;
}

/**
 * Record an approval or rejection for a paused workflow run, enforcing group membership
 * and optional self-approval guards, and resume downstream steps when approved.
 */
export async function decideWorkflowApproval(params: {
  db?: any;
  runId: string;
  decision: ApprovalDecision;
  comment?: string;
  ctx: EffectiveAccessContext;
  workflowOverride?: WorkflowDefinition;
  awaitResume?: boolean;
}): Promise<DecideApprovalResult> {
  const db = params.db || (await getDb());
  const dbId = extractRunDbId(params.runId);
  if (!dbId) {
    return { ok: false, status: 400, error: "Invalid workflow run ID." };
  }

  const lockKey = `lock:approval:${dbId}`;
  const locked = await acquireLock(lockKey, 15);
  if (!locked) {
    return {
      ok: false,
      status: 409,
      error: "Another approval action is already in progress for this run.",
    };
  }

  try {
    const runRecordId = new RecordId("workflow_run", dbId);
    const runRes = await db.select(runRecordId).catch(() => null);
    const run = Array.isArray(runRes) ? runRes[0] : runRes;
    if (!run) {
      return { ok: false, status: 404, error: "Workflow run not found." };
    }
    run.id = `workflow_run:${dbId}`;

    if (run.status !== "waiting_approval" || !run.pendingApproval) {
      return {
        ok: false,
        status: 409,
        error: `Run is not waiting for approval (current status: ${run.status || "unknown"}).`,
        run,
      };
    }

    if (await expireWorkflowApprovalIfNeeded(db, run)) {
      return {
        ok: false,
        status: 410,
        error: "This approval request has expired.",
        run,
      };
    }

    const pending = run.pendingApproval as PendingApprovalInfo;
    const perm = evaluateApprovalPermission(params.ctx, pending);
    if (!perm.allowed) {
      return {
        ok: false,
        status: 403,
        error: perm.reason || "You are not authorized to decide this approval.",
      };
    }

    const decidedAt = new Date().toISOString();
    const cleanComment = params.comment?.trim() ? params.comment.trim().slice(0, 2000) : undefined;
    const deciderLabel = params.ctx.username || params.ctx.email || params.ctx.sub;
    const approvalRecord: ApprovalRecord = {
      stepId: pending.stepId,
      group: pending.group,
      decision: params.decision,
      decidedBy: {
        sub: params.ctx.sub,
        username: params.ctx.username || params.ctx.sub,
        email: params.ctx.email,
      },
      decidedAt,
      ...(cleanComment ? { comment: cleanComment } : {}),
      requestedAt: pending.requestedAt,
      requestedBy: pending.requestedBy,
      title: pending.title,
      message: pending.message,
    };

    const reqMs = Date.parse(pending.requestedAt || decidedAt);
    const latencyMs = Number.isFinite(reqMs) ? Math.max(0, Date.parse(decidedAt) - reqMs) : 0;
    const eventRunId = `workflow_run:${dbId}`;
    const wfIdStr = String(run.workflowId || "");
    const cleanWfDbId = normalizeWorkflowChannelId(wfIdStr);
    const nextHistory: ApprovalRecord[] = [
      ...(Array.isArray(run.approvalHistory) ? run.approvalHistory : []),
      approvalRecord,
    ];

    if (params.decision === "rejected") {
      const errMsg = `Rejected by ${deciderLabel}${cleanComment ? `: ${cleanComment}` : ""}`;
      const nextLogs = replaceApprovalStepLog(run.logs || [], pending.stepId, {
        stepId: pending.stepId,
        stepType: "approval",
        status: "error",
        request: {
          group: pending.group,
          title: pending.title,
          message: pending.message,
          disallowSelf: pending.disallowSelf,
          expiresAt: pending.expiresAt,
        },
        response: approvalRecord,
        error: errMsg,
        latencyMs,
        timestamp: decidedAt,
      });

      const { id: _ignoreId, ...rest } = run;
      const updatedData = {
        ...rest,
        status: "failed" as const,
        endTime: decidedAt,
        pendingApproval: null,
        approvalHistory: nextHistory,
        logs: nextLogs,
      };
      await db.query("UPDATE $id CONTENT $data", { id: runRecordId, data: updatedData });

      emitWorkflowEvent(eventRunId, wfIdStr, "step_failed", {
        stepId: pending.stepId,
        error: errMsg,
        timestamp: decidedAt,
      });
      emitWorkflowEvent(eventRunId, wfIdStr, "approval_resolved", {
        runId: eventRunId,
        workflowId: wfIdStr,
        stepId: pending.stepId,
        decision: "rejected",
        decidedBy: approvalRecord.decidedBy,
        comment: cleanComment,
        timestamp: decidedAt,
      });
      emitWorkflowEvent(eventRunId, wfIdStr, "workflow_failed", {
        runId: eventRunId,
        workflowId: wfIdStr,
        status: "failed",
        error: errMsg,
        endTime: decidedAt,
      });

      return {
        ok: true,
        status: 200,
        decision: "rejected",
        runStatus: "failed",
        run: { id: eventRunId, ...updatedData },
      };
    }

    // Approved: load workflow definition, persist step completion, and resume remaining waves
    let workflow: WorkflowDefinition | undefined = params.workflowOverride;
    if (!workflow && cleanWfDbId) {
      const wfRes = await db.select(new RecordId("workflow", cleanWfDbId)).catch(() => null);
      const wfDoc = Array.isArray(wfRes) ? wfRes[0] : wfRes;
      if (wfDoc) {
        workflow = { ...wfDoc, id: `workflow:${cleanWfDbId}` };
      }
    }
    if (!workflow) {
      return { ok: false, status: 404, error: "Workflow definition not found." };
    }

    const nextContext: Record<string, any> = {
      ...(run.context || {}),
      steps: {
        ...((run.context || {}).steps || {}),
        [pending.stepId]: { response: approvalRecord },
      },
    };
    const approvalStepDef = (workflow.steps || []).find((s) => s.id === pending.stepId);
    const updatedLogs = replaceApprovalStepLog(run.logs || [], pending.stepId, {
      stepId: pending.stepId,
      stepType: "approval",
      status: "success",
      request: {
        group: pending.group,
        title: pending.title,
        message: pending.message,
        disallowSelf: pending.disallowSelf,
        expiresAt: pending.expiresAt,
      },
      response: approvalRecord,
      latencyMs,
      timestamp: decidedAt,
    });
    if (approvalStepDef) {
      applyUpstreamStepVariables(approvalStepDef, nextContext, updatedLogs);
    }

    const completedStepIds = Array.from(
      new Set([...(Array.isArray(run.completedStepIds) ? run.completedStepIds : []), pending.stepId])
    );

    const { id: _ignoreId, ...rest } = run;
    const updatedData = {
      ...rest,
      status: "running" as const,
      pendingApproval: null,
      approvalHistory: nextHistory,
      completedStepIds,
      context: nextContext,
      logs: updatedLogs,
    };

    await db.query("UPDATE $id CONTENT $data", { id: runRecordId, data: updatedData });

    emitWorkflowEvent(eventRunId, wfIdStr, "step_complete", {
      stepId: pending.stepId,
      response: approvalRecord,
      latencyMs,
      timestamp: decidedAt,
    });
    emitWorkflowEvent(eventRunId, wfIdStr, "approval_resolved", {
      runId: eventRunId,
      workflowId: wfIdStr,
      stepId: pending.stepId,
      decision: "approved",
      decidedBy: approvalRecord.decidedBy,
      comment: cleanComment,
      timestamp: decidedAt,
    });

    const resumedRunRecord: WorkflowRun = {
      id: eventRunId,
      ...updatedData,
    };

    const resumePromise = _runWorkflowBackground(workflow, eventRunId, nextContext, db, {
      existingRunRecord: resumedRunRecord,
      completedStepIds: new Set(completedStepIds),
    }).catch((err) => {
      console.error(`[APPROVAL] Failed to resume workflow run ${eventRunId}:`, err);
    });

    if (params.awaitResume) {
      await resumePromise;
    }

    return {
      ok: true,
      status: 200,
      decision: "approved",
      runStatus: "running",
      run: resumedRunRecord,
    };
  } finally {
    await releaseLock(lockKey).catch(() => {});
  }
}
