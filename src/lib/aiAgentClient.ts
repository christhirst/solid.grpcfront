import { getCaCertContent } from "~/lib/connections";
import type { AiAgentConfig } from "~/lib/aiAgentConfig";
import type {
  ApiAgentDiscoveredTool,
  ApiAgentManagedApp,
  ApiAgentRun,
  ApiAgentSession,
} from "~/lib/aiAgentSse";

export interface ApiAgentHealthResult {
  ok: boolean;
  version?: string;
  latencyMs: number;
  appsCount: number;
  toolsCount: number;
  apps: ApiAgentManagedApp[];
  error?: string;
}

export interface RunAgentPayload {
  prompt: string;
  session_id?: string | null;
  app_ids?: string[];
  max_steps?: number | null;
  model?: string | null;
}

export interface SolidApiPresetInput {
  protocol: "grpc" | "mcp";
  slug?: string;
  name?: string;
  description?: string;
  endpoint: string;
  useTls?: boolean;
  authType?: "none" | "basic" | "bearer";
  username?: string;
  password?: string;
  bearerToken?: string;
  enabled?: boolean;
}

function buildAuthHeaders(cfg: AiAgentConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = (cfg.apiAgentAuthToken || "").trim();
  if (!token) return headers;

  if (cfg.apiAgentAuthType === "bearer") {
    headers["Authorization"] = `Bearer ${token}`;
  } else if (cfg.apiAgentAuthType === "api_key") {
    const headerName = (cfg.apiAgentAuthHeader || "X-API-Key").trim() || "X-API-Key";
    headers[headerName] = token;
  }
  return headers;
}

async function resolveTlsOptions(cfg: AiAgentConfig): Promise<Record<string, any> | undefined> {
  if (!cfg.caId && !cfg.acceptInvalidCert) return undefined;
  const isAcceptAll = Boolean(
    cfg.acceptInvalidCert || cfg.caId === "accept_all" || cfg.caId === "__accept_all__"
  );
  const caCert = await getCaCertContent(cfg.caId);
  if (!caCert && !isAcceptAll) return undefined;
  return {
    ...(caCert ? { ca: caCert } : {}),
    rejectUnauthorized: !isAcceptAll,
  };
}

function buildApiAgentUrl(baseUrl: string, path: string): string {
  const cleanBase = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!cleanBase) {
    throw new Error("api-agent base URL is not configured.");
  }
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

async function apiAgentFetch(
  cfg: AiAgentConfig,
  path: string,
  init: RequestInit = {},
  timeoutMs?: number
): Promise<Response> {
  const url = buildApiAgentUrl(cfg.url, path);
  const headers: Record<string, string> = {
    ...buildAuthHeaders(cfg),
    ...((init.headers as Record<string, string>) || {}),
  };

  const fetchOpts: any = {
    ...init,
    headers,
  };

  const tls = await resolveTlsOptions(cfg);
  if (tls) {
    fetchOpts.tls = tls;
  }

  if (!init.signal && (timeoutMs ?? cfg.timeoutMs)) {
    fetchOpts.signal = AbortSignal.timeout(timeoutMs ?? cfg.timeoutMs);
  }

  return fetch(url, fetchOpts);
}

async function parseJsonOrError<T>(res: Response, label: string): Promise<T> {
  const text = await res.text();
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const detail =
      parsed && typeof parsed === "object" && typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed === "string"
          ? parsed.slice(0, 400)
          : `HTTP ${res.status}`;
    const err = new Error(`${label} failed (${res.status}): ${detail}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return parsed as T;
}

export async function checkApiAgentHealth(cfg: AiAgentConfig): Promise<ApiAgentHealthResult> {
  const startedAt = Date.now();
  try {
    const healthRes = await apiAgentFetch(cfg, "/health", { method: "GET" }, 10_000);
    const healthData = await parseJsonOrError<{ status?: string; version?: string }>(
      healthRes,
      "api-agent /health"
    );
    const latencyMs = Date.now() - startedAt;

    let apps: ApiAgentManagedApp[] = [];
    let toolsCount = 0;
    try {
      const [appsData, toolsData] = await Promise.all([
        listManagedApps(cfg),
        listDiscoveredTools(cfg),
      ]);
      apps = appsData;
      toolsCount = toolsData.length;
    } catch {
      // Health succeeded even if secondary listing fails
    }

    return {
      ok: true,
      version: healthData?.version,
      latencyMs,
      appsCount: apps.length,
      toolsCount,
      apps,
    };
  } catch (err: any) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      appsCount: 0,
      toolsCount: 0,
      apps: [],
      error: err?.message || "Failed to reach api-agent",
    };
  }
}

export async function listManagedApps(cfg: AiAgentConfig): Promise<ApiAgentManagedApp[]> {
  const res = await apiAgentFetch(cfg, "/api/v1/apps", { method: "GET" }, 15_000);
  const data = await parseJsonOrError<ApiAgentManagedApp[]>(res, "List managed apps");
  return Array.isArray(data) ? data : [];
}

export async function registerManagedApp(
  cfg: AiAgentConfig,
  body: Record<string, any>
): Promise<ApiAgentManagedApp> {
  const res = await apiAgentFetch(
    cfg,
    "/api/v1/apps",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    20_000
  );
  return parseJsonOrError<ApiAgentManagedApp>(res, "Register app");
}

export async function updateManagedApp(
  cfg: AiAgentConfig,
  idOrSlug: string,
  body: Record<string, any>
): Promise<ApiAgentManagedApp> {
  const res = await apiAgentFetch(
    cfg,
    `/api/v1/apps/${encodeURIComponent(idOrSlug)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    20_000
  );
  return parseJsonOrError<ApiAgentManagedApp>(res, "Update app");
}

export async function deleteManagedApp(
  cfg: AiAgentConfig,
  idOrSlug: string
): Promise<{ deleted: boolean; id: string }> {
  const res = await apiAgentFetch(
    cfg,
    `/api/v1/apps/${encodeURIComponent(idOrSlug)}`,
    { method: "DELETE" },
    15_000
  );
  return parseJsonOrError<{ deleted: boolean; id: string }>(res, "Delete app");
}

export async function discoverManagedAppTools(
  cfg: AiAgentConfig,
  idOrSlug: string
): Promise<ApiAgentDiscoveredTool[]> {
  const res = await apiAgentFetch(
    cfg,
    `/api/v1/apps/${encodeURIComponent(idOrSlug)}/discover`,
    { method: "POST" },
    30_000
  );
  const data = await parseJsonOrError<{ app_id: string; tools: ApiAgentDiscoveredTool[] }>(
    res,
    "Discover app tools"
  );
  return Array.isArray(data?.tools) ? data.tools : [];
}

export async function listDiscoveredTools(
  cfg: AiAgentConfig,
  appId?: string
): Promise<ApiAgentDiscoveredTool[]> {
  const query = appId ? `?app_id=${encodeURIComponent(appId)}` : "";
  const res = await apiAgentFetch(cfg, `/api/v1/tools${query}`, { method: "GET" }, 15_000);
  const data = await parseJsonOrError<ApiAgentDiscoveredTool[]>(res, "List tools");
  return Array.isArray(data) ? data : [];
}

export async function runAgentSync(
  cfg: AiAgentConfig,
  input: RunAgentPayload,
  signal?: AbortSignal
): Promise<ApiAgentRun> {
  const payload = cleanRunPayload(cfg, input);
  const res = await apiAgentFetch(cfg, "/api/v1/agent/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  return parseJsonOrError<ApiAgentRun>(res, "Run agent");
}

export async function openAgentStream(
  cfg: AiAgentConfig,
  input: RunAgentPayload,
  signal?: AbortSignal
): Promise<Response> {
  const payload = cleanRunPayload(cfg, input);
  return apiAgentFetch(cfg, "/api/v1/agent/stream", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal,
  });
}

export async function getAgentSession(
  cfg: AiAgentConfig,
  sessionId: string
): Promise<ApiAgentSession> {
  const res = await apiAgentFetch(
    cfg,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    { method: "GET" },
    15_000
  );
  return parseJsonOrError<ApiAgentSession>(res, "Get agent session");
}

export async function deleteAgentSession(
  cfg: AiAgentConfig,
  sessionId: string
): Promise<{ deleted: boolean; id: string }> {
  const res = await apiAgentFetch(
    cfg,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
    15_000
  );
  return parseJsonOrError<{ deleted: boolean; id: string }>(res, "Delete agent session");
}

function cleanRunPayload(cfg: AiAgentConfig, input: RunAgentPayload): Record<string, any> {
  const appIds =
    Array.isArray(input.app_ids) && input.app_ids.length > 0
      ? input.app_ids
      : cfg.defaultAppIds;
  const payload: Record<string, any> = {
    prompt: input.prompt,
    app_ids: appIds,
  };
  if (input.session_id?.trim()) {
    payload.session_id = input.session_id.trim();
  }
  const model = (input.model || cfg.defaultModel || "").trim();
  if (model) {
    payload.model = model;
  }
  const maxSteps = input.max_steps ?? cfg.defaultMaxSteps;
  if (typeof maxSteps === "number" && Number.isFinite(maxSteps) && maxSteps > 0) {
    payload.max_steps = Math.floor(maxSteps);
  }
  return payload;
}

function buildConnectorAuth(input: SolidApiPresetInput): Record<string, any> | undefined {
  if (input.authType === "basic") {
    const username = (input.username || "").trim();
    const password = input.password || "";
    if (!username && !password) return undefined;
    return { type: "basic", username, password };
  }
  if (input.authType === "bearer") {
    const token = (input.bearerToken || "").trim();
    if (!token) return undefined;
    return { type: "bearer", token };
  }
  return undefined;
}

/**
 * Pure builder producing an api-agent `CreateAppBody` payload for connecting `solid-api`
 * via either gRPC Server Reflection or MCP Streamable HTTP.
 */
export function buildSolidApiAppPayload(input: SolidApiPresetInput): Record<string, any> {
  const slug =
    (input.slug || "solid-api")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "solid-api";
  const name = (input.name || "SolidFlow Management API (solid-api)").trim();
  const description = (
    input.description ||
    "Manages SolidFlow workflows, dashboards, connections, protos, CAs, users, groups, and SurrealDB databases."
  ).trim();
  const auth = buildConnectorAuth(input);
  const endpoint = (input.endpoint || "").trim();

  if (input.protocol === "mcp") {
    const transport: Record<string, any> = {
      type: "streamable_http",
      url: endpoint,
      headers: {},
    };
    if (auth) transport.auth = auth;

    return {
      slug,
      name,
      description,
      protocol: "mcp",
      enabled: input.enabled !== false,
      config: {
        transport,
      },
    };
  }

  const grpcConfig: Record<string, any> = {
    endpoint,
    use_tls: Boolean(input.useTls || endpoint.toLowerCase().startsWith("https://")),
    use_reflection: true,
    default_metadata: {},
  };
  if (auth) grpcConfig.auth = auth;

  return {
    slug,
    name,
    description,
    protocol: "grpc",
    enabled: input.enabled !== false,
    config: grpcConfig,
  };
}

/**
 * Registers (or updates on 409 Conflict) `solid-api` in `api-agent` and immediately
 * triggers tool discovery.
 */
export async function upsertSolidApiApp(
  cfg: AiAgentConfig,
  input: SolidApiPresetInput
): Promise<{ app: ApiAgentManagedApp; tools: ApiAgentDiscoveredTool[]; created: boolean }> {
  const payload = buildSolidApiAppPayload(input);
  let app: ApiAgentManagedApp;
  let created = false;

  try {
    app = await registerManagedApp(cfg, payload);
    created = true;
  } catch (err: any) {
    if (err?.status === 409) {
      app = await updateManagedApp(cfg, payload.slug, {
        name: payload.name,
        description: payload.description,
        protocol: payload.protocol,
        config: payload.config,
        enabled: payload.enabled,
      });
    } else {
      throw err;
    }
  }

  const tools = await discoverManagedAppTools(cfg, payload.slug);
  return { app, tools, created };
}
