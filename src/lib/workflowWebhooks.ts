/**
 * Client-safe Workflow Webhook types, payload input extraction, sanitization,
 * and curl snippet generators (zero Node built-ins so browser bundles stay clean).
 */

export type WebhookAuthMode = "bearer_token" | "hmac_sha256" | "none";
export type WebhookExecutionMode = "async" | "sync";
export type WebhookHttpMethod = "POST" | "PUT" | "GET";

export interface WorkflowWebhookConfig {
  enabled: boolean;
  /** Default execution mode on `/api/webhooks/:id` (explicit `/sync` and `/async` endpoints always work). */
  mode?: WebhookExecutionMode;
  /** Authentication method required for incoming webhook requests. */
  authMode?: WebhookAuthMode;
  /** Server-only: SHA-256 hex digest of the active webhook secret/token. Never sent to clients. */
  tokenHash?: string;
  /** Server-only: AES-256-GCM encrypted or server-managed HMAC secret. Never sent to clients. */
  hmacSecretEncrypted?: string;
  /** Non-sensitive masked prefix for UI display, e.g. "sf_wh_a9f3…". */
  tokenPrefix?: string;
  /** Client-facing indicator computed on sanitization when a secret token is configured. */
  hasToken?: boolean;
  /** Optional custom header name for token or HMAC signature. */
  secretHeader?: string;
  /** Allowed HTTP methods (defaults to ["POST"]). */
  allowedMethods?: WebhookHttpMethod[];
  /** Optional mapping from workflow variable name -> incoming dot-path (e.g. { space: "body.repository.name" }). */
  inputMapping?: Record<string, string>;
  /** Sync response timeout in milliseconds (default: 30_000, max: 120_000). */
  syncTimeoutMs?: number;
  /** ISO timestamp when secret token was last generated/rotated. */
  tokenRotatedAt?: string;
  /** ISO timestamp of the most recent webhook invocation. */
  lastTriggeredAt?: string;
  /** Total number of times this webhook has triggered the workflow. */
  triggerCount?: number;
}

export const DEFAULT_WEBHOOK_SYNC_TIMEOUT_MS = 30_000;
export const MAX_WEBHOOK_SYNC_TIMEOUT_MS = 120_000;

export function createDefaultWebhookConfig(): WorkflowWebhookConfig {
  return {
    enabled: false,
    mode: "async",
    authMode: "bearer_token",
    allowedMethods: ["POST"],
    inputMapping: {},
    syncTimeoutMs: DEFAULT_WEBHOOK_SYNC_TIMEOUT_MS,
  };
}

export function normalizeWebhookWorkflowId(rawId?: string): string {
  return String(rawId || "")
    .replace(/^workflow:/, "")
    .replace(/[⟨⟩`]/g, "")
    .trim();
}

/**
 * Strips server-only secret fields (`tokenHash`, `hmacSecretEncrypted`) before
 * returning a workflow's webhook configuration to the browser.
 */
export function sanitizeWebhookConfigForClient(
  webhook: WorkflowWebhookConfig | undefined | null
): WorkflowWebhookConfig | undefined {
  if (!webhook || typeof webhook !== "object") return undefined;
  const hasToken = Boolean(
    webhook.tokenHash || webhook.hmacSecretEncrypted || webhook.hasToken
  );
  const {
    tokenHash: _th,
    hmacSecretEncrypted: _hs,
    ...safe
  } = webhook;
  return {
    ...safe,
    enabled: Boolean(safe.enabled),
    mode: safe.mode === "sync" ? "sync" : "async",
    authMode:
      safe.authMode === "hmac_sha256" || safe.authMode === "none"
        ? safe.authMode
        : "bearer_token",
    allowedMethods:
      Array.isArray(safe.allowedMethods) && safe.allowedMethods.length > 0
        ? safe.allowedMethods
        : ["POST"],
    hasToken,
  };
}

function getByDotPath(obj: any, path: string): unknown {
  if (!obj || typeof obj !== "object" || !path) return undefined;
  const parts = path.split(".").filter(Boolean);
  let cur: any = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number.parseInt(part, 10);
      if (!Number.isFinite(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === "object") {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

const RESERVED_QUERY_KEYS = new Set(["token", "mode"]);

/**
 * Extracts workflow `form` inputs from an incoming webhook request's body, query params,
 * and headers, applying optional `inputMapping` dot-path rules.
 *
 * Precedence:
 * 1. Explicit `inputMapping` rules (e.g. `space -> body.repository.name` or `headers.x-space`)
 * 2. Top-level JSON/form body keys
 * 3. Query parameters (excluding reserved `token` and `mode` keys)
 */
export function extractWebhookInputs(
  body: unknown,
  query: Record<string, string>,
  headers: Record<string, string>,
  inputMapping?: Record<string, string>
): Record<string, any> {
  const inputs: Record<string, any> = {};

  // 1. Seed from query params (excluding auth/mode control params)
  for (const [k, v] of Object.entries(query || {})) {
    const cleanKey = k.trim();
    if (!cleanKey || RESERVED_QUERY_KEYS.has(cleanKey.toLowerCase())) continue;
    inputs[cleanKey] = v;
  }

  // 2. Overlay top-level body properties (body wins over query)
  if (body && typeof body === "object" && !Array.isArray(body)) {
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (v !== undefined) {
        inputs[k] = v;
      }
    }
  }

  // 3. Apply explicit dot-path inputMapping overrides
  if (inputMapping && typeof inputMapping === "object") {
    const lowerHeaders: Record<string, string> = {};
    for (const [hk, hv] of Object.entries(headers || {})) {
      lowerHeaders[hk.toLowerCase()] = hv;
    }
    const envelope = {
      body,
      query: query || {},
      headers: lowerHeaders,
    };

    for (const [varName, rawExpr] of Object.entries(inputMapping)) {
      const cleanVar = varName.trim();
      const expr = typeof rawExpr === "string" ? rawExpr.trim() : "";
      if (!cleanVar || !expr) continue;

      let resolved: unknown;
      if (expr.startsWith("body.")) {
        resolved = getByDotPath(body, expr.slice(5));
      } else if (expr === "body") {
        resolved = body;
      } else if (expr.startsWith("headers.")) {
        resolved = lowerHeaders[expr.slice(8).toLowerCase()];
      } else if (expr.startsWith("query.")) {
        resolved = query?.[expr.slice(6)];
      } else {
        resolved = getByDotPath(body, expr);
        if (resolved === undefined) {
          resolved = getByDotPath(envelope, expr);
        }
      }

      if (resolved !== undefined) {
        inputs[cleanVar] = resolved;
      }
    }
  }

  return inputs;
}

export function buildWebhookUrls(origin: string, workflowId: string) {
  const baseOrigin = (origin || "").replace(/\/+$/, "");
  const cleanId = normalizeWebhookWorkflowId(workflowId);
  const basePath = `/api/webhooks/${cleanId}`;
  return {
    defaultUrl: `${baseOrigin}${basePath}`,
    syncUrl: `${baseOrigin}${basePath}/sync`,
    asyncUrl: `${baseOrigin}${basePath}/async`,
  };
}

export function buildWebhookCurlExample(params: {
  origin: string;
  workflowId: string;
  config: WorkflowWebhookConfig;
  sampleInputs?: Record<string, unknown>;
  tokenPlaceholder?: string;
  modeOverride?: WebhookExecutionMode;
}): string {
  const urls = buildWebhookUrls(params.origin, params.workflowId);
  const mode = params.modeOverride || params.config.mode || "async";
  const targetUrl = mode === "sync" ? urls.syncUrl : urls.asyncUrl;
  const authMode = params.config.authMode || "bearer_token";
  const token = params.tokenPlaceholder || "<YOUR_WEBHOOK_TOKEN>";
  const samplePayload =
    params.sampleInputs && Object.keys(params.sampleInputs).length > 0
      ? params.sampleInputs
      : { example: "value" };
  const jsonBody = JSON.stringify(samplePayload);

  const lines: string[] = [`curl -X POST "${targetUrl}" \\`];
  lines.push(`  -H "Content-Type: application/json" \\`);
  if (authMode === "bearer_token") {
    if (params.config.secretHeader?.trim()) {
      lines.push(`  -H "${params.config.secretHeader.trim()}: ${token}" \\`);
    } else {
      lines.push(`  -H "Authorization: Bearer ${token}" \\`);
    }
  } else if (authMode === "hmac_sha256") {
    const hdr = params.config.secretHeader?.trim() || "X-Webhook-Signature-256";
    lines.push(`  -H "${hdr}: sha256=<HMAC_SHA256_HEX>" \\`);
  }
  lines.push(`  -d '${jsonBody.replace(/'/g, `'\\''`)}'`);
  return lines.join("\n");
}
