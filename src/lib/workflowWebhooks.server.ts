/**
 * Server-only Workflow Webhook secret generation, constant-time auth verification,
 * secret preservation, and HTTP trigger execution (sync & async).
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { APIEvent } from "@solidjs/start/server";
import { RecordId } from "surrealdb";
import { v4 as uuidv4 } from "uuid";
import { getDb } from "~/lib/db";
import {
  decryptAes256Gcm,
  encryptAes256Gcm,
  loadMasterKeyring,
} from "~/lib/crypto/envelope";
import { validateWorkflowFormPayload } from "~/lib/formValidator";
import { maskSensitiveHeaders, runWorkflowBackground } from "~/lib/workflowEngine";
import {
  DEFAULT_WEBHOOK_SYNC_TIMEOUT_MS,
  MAX_WEBHOOK_SYNC_TIMEOUT_MS,
  extractWebhookInputs,
  normalizeWebhookWorkflowId,
  sanitizeWebhookConfigForClient,
  type WebhookExecutionMode,
  type WebhookHttpMethod,
  type WorkflowWebhookConfig,
} from "~/lib/workflowWebhooks";

const WEBHOOK_TOKEN_PREFIX = "sf_wh_";

export function hashWebhookToken(plaintextToken: string): string {
  return createHash("sha256").update(plaintextToken, "utf8").digest("hex");
}

function constantTimeEqualHex(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex.trim().toLowerCase(), "utf8");
  const b = Buffer.from(bHex.trim().toLowerCase(), "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function getLocalFallbackKey(): Buffer {
  const seed =
    process.env.AUTH_SECRET ||
    process.env.SURREALDB_PASS ||
    "solidflow-local-webhook-hmac-key";
  return createHash("sha256").update(`solidflow:wh:local:${seed}`, "utf8").digest();
}

function buildWebhookAad(workflowId: string): Buffer {
  return Buffer.from(`solidflow:webhook:${normalizeWebhookWorkflowId(workflowId)}`, "utf8");
}

function sealHmacSecret(plaintextToken: string, workflowId: string): string {
  const aad = buildWebhookAad(workflowId);
  const keyring = loadMasterKeyring();
  if (keyring) {
    const ver = keyring.activeVersion;
    const key = keyring.keys.get(ver)!;
    const { iv, tag, ciphertext } = encryptAes256Gcm(plaintextToken, key, aad);
    return `enc:v1:${ver}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
  }
  const key = getLocalFallbackKey();
  const { iv, tag, ciphertext } = encryptAes256Gcm(plaintextToken, key, aad);
  return `enc:local:v0:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

function unsealHmacSecret(sealed: string | undefined, workflowId: string): string | null {
  if (!sealed || typeof sealed !== "string") return null;
  const parts = sealed.split(":");
  if (parts.length !== 6 || parts[0] !== "enc") return null;
  const [, mode, ver, ivB64, tagB64, ctB64] = parts;
  const aad = buildWebhookAad(workflowId);
  try {
    const iv = Buffer.from(ivB64, "base64");
    const tag = Buffer.from(tagB64, "base64");
    const ct = Buffer.from(ctB64, "base64");
    if (mode === "v1") {
      const keyring = loadMasterKeyring();
      const key = keyring?.keys.get(ver);
      if (!key) return null;
      return decryptAes256Gcm(iv, tag, ct, key, aad).toString("utf8");
    }
    if (mode === "local") {
      const key = getLocalFallbackKey();
      return decryptAes256Gcm(iv, tag, ct, key, aad).toString("utf8");
    }
  } catch {
    return null;
  }
  return null;
}

export interface GeneratedWebhookSecret {
  plaintextToken: string;
  tokenHash: string;
  hmacSecretEncrypted: string;
  tokenPrefix: string;
  tokenRotatedAt: string;
}

/** Generates a cryptographically strong webhook token along with its stored hash & sealed HMAC secret. */
export function generateWebhookSecret(workflowId: string): GeneratedWebhookSecret {
  const raw = randomBytes(32).toString("base64url");
  const plaintextToken = `${WEBHOOK_TOKEN_PREFIX}${raw}`;
  const tokenHash = hashWebhookToken(plaintextToken);
  const hmacSecretEncrypted = sealHmacSecret(plaintextToken, workflowId);
  const tokenPrefix = `${plaintextToken.slice(0, 12)}…`;
  const tokenRotatedAt = new Date().toISOString();
  return {
    plaintextToken,
    tokenHash,
    hmacSecretEncrypted,
    tokenPrefix,
    tokenRotatedAt,
  };
}

/**
 * Merges incoming client webhook settings with existing persisted webhook secrets so
 * saving a workflow via PUT never wipes `tokenHash`, `hmacSecretEncrypted`, or stats.
 */
export function mergePreservedWebhookSecrets(
  existingWebhook: WorkflowWebhookConfig | undefined | null,
  incomingWebhook: WorkflowWebhookConfig | undefined | null
): WorkflowWebhookConfig | undefined {
  if (!incomingWebhook && !existingWebhook) return undefined;
  const incoming: Partial<WorkflowWebhookConfig> =
    incomingWebhook && typeof incomingWebhook === "object" ? incomingWebhook : {};
  const existing: Partial<WorkflowWebhookConfig> =
    existingWebhook && typeof existingWebhook === "object" ? existingWebhook : {};

  // Strip client-supplied secret fields so secrets can only be mutated via /webhook-token
  const {
    tokenHash: _inHash,
    hmacSecretEncrypted: _inHmac,
    hasToken: _inHas,
    tokenPrefix: _inPrefix,
    tokenRotatedAt: _inRot,
    lastTriggeredAt: _inLast,
    triggerCount: _inCount,
    ...safeIncoming
  } = incoming as WorkflowWebhookConfig;

  const allowedMethods: WebhookHttpMethod[] =
    Array.isArray(safeIncoming.allowedMethods) && safeIncoming.allowedMethods.length > 0
      ? (safeIncoming.allowedMethods.filter((m) =>
          m === "POST" || m === "PUT" || m === "GET"
        ) as WebhookHttpMethod[])
      : Array.isArray(existing.allowedMethods) && existing.allowedMethods.length > 0
        ? existing.allowedMethods
        : ["POST"];

  const rawTimeout =
    safeIncoming.syncTimeoutMs !== undefined
      ? Number(safeIncoming.syncTimeoutMs)
      : existing.syncTimeoutMs;
  const syncTimeoutMs =
    Number.isFinite(rawTimeout) && (rawTimeout as number) > 0
      ? Math.min(MAX_WEBHOOK_SYNC_TIMEOUT_MS, Math.max(1000, Math.round(rawTimeout as number)))
      : DEFAULT_WEBHOOK_SYNC_TIMEOUT_MS;

  return {
    enabled: Boolean(
      safeIncoming.enabled !== undefined ? safeIncoming.enabled : existing.enabled
    ),
    mode:
      safeIncoming.mode === "sync" || safeIncoming.mode === "async"
        ? safeIncoming.mode
        : existing.mode === "sync"
          ? "sync"
          : "async",
    authMode:
      safeIncoming.authMode === "bearer_token" ||
      safeIncoming.authMode === "hmac_sha256" ||
      safeIncoming.authMode === "none"
        ? safeIncoming.authMode
        : existing.authMode || "bearer_token",
    secretHeader:
      safeIncoming.secretHeader !== undefined
        ? String(safeIncoming.secretHeader || "").trim() || undefined
        : existing.secretHeader,
    allowedMethods: allowedMethods.length > 0 ? allowedMethods : ["POST"],
    inputMapping:
      safeIncoming.inputMapping !== undefined
        ? safeIncoming.inputMapping
        : existing.inputMapping || {},
    syncTimeoutMs,
    ...(existing.tokenHash ? { tokenHash: existing.tokenHash } : {}),
    ...(existing.hmacSecretEncrypted
      ? { hmacSecretEncrypted: existing.hmacSecretEncrypted }
      : {}),
    ...(existing.tokenPrefix ? { tokenPrefix: existing.tokenPrefix } : {}),
    ...(existing.tokenRotatedAt ? { tokenRotatedAt: existing.tokenRotatedAt } : {}),
    ...(existing.lastTriggeredAt ? { lastTriggeredAt: existing.lastTriggeredAt } : {}),
    ...(existing.triggerCount !== undefined ? { triggerCount: existing.triggerCount } : {}),
  };
}

export function computeWebhookHmacSignature(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

function getHeaderCaseInsensitive(
  headers: Headers | Record<string, string>,
  name: string
): string | null {
  if (!name) return null;
  if (typeof (headers as Headers)?.get === "function") {
    return (headers as Headers).get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

export interface WebhookAuthVerificationResult {
  valid: boolean;
  error?: string;
}

/**
 * Verifies an incoming webhook HTTP request against the workflow's configured authMode.
 * Uses constant-time comparisons (`timingSafeEqual`) for both Bearer tokens and HMAC signatures.
 */
export function verifyWebhookAuth(params: {
  workflowId: string;
  config: WorkflowWebhookConfig;
  headers: Headers | Record<string, string>;
  query: Record<string, string>;
  rawBody: string;
}): WebhookAuthVerificationResult {
  const authMode = params.config.authMode || "bearer_token";
  if (authMode === "none") {
    return { valid: true };
  }

  if (authMode === "bearer_token") {
    if (!params.config.tokenHash) {
      return {
        valid: false,
        error: "Webhook token is not configured. Generate a token in the workflow Webhook panel.",
      };
    }

    let providedToken = "";
    const customHdr = params.config.secretHeader?.trim();
    if (customHdr) {
      const val = getHeaderCaseInsensitive(params.headers, customHdr);
      if (val) providedToken = val.trim();
    }
    if (!providedToken) {
      const authHeader = getHeaderCaseInsensitive(params.headers, "authorization") || "";
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      if (bearerMatch) {
        providedToken = bearerMatch[1].trim();
      }
    }
    if (!providedToken) {
      const xTok = getHeaderCaseInsensitive(params.headers, "x-webhook-token");
      if (xTok) providedToken = xTok.trim();
    }
    if (!providedToken && params.query?.token) {
      providedToken = String(params.query.token).trim();
    }

    if (!providedToken) {
      return {
        valid: false,
        error: "Missing webhook authentication token (use Authorization: Bearer <token>, X-Webhook-Token, or ?token=).",
      };
    }

    const candidateHash = hashWebhookToken(providedToken);
    if (!constantTimeEqualHex(candidateHash, params.config.tokenHash)) {
      return { valid: false, error: "Invalid webhook token." };
    }
    return { valid: true };
  }

  if (authMode === "hmac_sha256") {
    const secret = unsealHmacSecret(params.config.hmacSecretEncrypted, params.workflowId);
    if (!secret) {
      return {
        valid: false,
        error: "Webhook HMAC secret is not configured. Rotate the secret in the workflow Webhook panel.",
      };
    }

    const headerCandidates = [
      params.config.secretHeader?.trim(),
      "x-webhook-signature-256",
      "x-hub-signature-256",
    ].filter(Boolean) as string[];

    let providedSig = "";
    for (const hdr of headerCandidates) {
      const val = getHeaderCaseInsensitive(params.headers, hdr);
      if (val && val.trim()) {
        providedSig = val.trim();
        break;
      }
    }

    if (!providedSig) {
      return {
        valid: false,
        error: `Missing HMAC-SHA256 signature header (${headerCandidates[0]}).`,
      };
    }

    const normalizedProvided = providedSig.toLowerCase().startsWith("sha256=")
      ? providedSig.slice(7).trim()
      : providedSig.trim();
    const expectedHex = createHmac("sha256", secret)
      .update(params.rawBody, "utf8")
      .digest("hex");

    if (!constantTimeEqualHex(normalizedProvided, expectedHex)) {
      return { valid: false, error: "Invalid HMAC-SHA256 webhook signature." };
    }
    return { valid: true };
  }

  return { valid: false, error: "Unsupported webhook authentication mode." };
}

function collectHeadersRecord(headers: Headers | Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof (headers as Headers).forEach === "function") {
    (headers as Headers).forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    out[k] = String(v ?? "");
  }
  return out;
}

async function readWebhookRawAndParsedBody(
  event: APIEvent
): Promise<{ rawBody: string; parsedBody: unknown }> {
  const method = (event.request.method || "POST").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return { rawBody: "", parsedBody: {} };
  }

  let rawBody = "";
  try {
    if (typeof event.request.text === "function") {
      rawBody = await event.request.text();
    } else if (typeof (event.request as any).body === "string") {
      rawBody = (event.request as any).body;
    } else if ((event.request as any).body) {
      rawBody = await new Response((event.request as any).body).text();
    }
  } catch {
    rawBody = "";
  }

  const trimmed = rawBody.trim();
  if (!trimmed) {
    return { rawBody, parsedBody: {} };
  }

  const contentType = (getHeaderCaseInsensitive(event.request.headers, "content-type") || "").toLowerCase();
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(trimmed);
    const obj: Record<string, string> = {};
    params.forEach((v, k) => {
      obj[k] = v;
    });
    return { rawBody, parsedBody: obj };
  }

  try {
    return { rawBody, parsedBody: JSON.parse(trimmed) };
  } catch {
    return { rawBody, parsedBody: { raw: rawBody } };
  }
}

function extractFinalOutputFromRun(runDoc: any): {
  output: unknown;
  steps: Record<string, unknown>;
} {
  const stepOutputs: Record<string, unknown> = {};
  const logs: any[] = Array.isArray(runDoc?.logs) ? runDoc.logs : [];
  let lastOutput: unknown = null;

  for (const log of logs) {
    if (!log?.stepId || log.stepId === "auth" || log.stepId === "SYSTEM") continue;
    if (log.response !== undefined) {
      stepOutputs[log.stepId] = log.response;
      lastOutput = log.response;
    }
  }
  return { output: lastOutput, steps: stepOutputs };
}

/**
 * Shared server handler for `/api/webhooks/[id]`, `/api/webhooks/[id]/sync`, and `/api/webhooks/[id]/async`.
 */
export async function executeWebhookRequest(
  event: APIEvent,
  workflowIdParam: string,
  forcedMode?: WebhookExecutionMode
): Promise<Response> {
  const jsonResponse = (body: Record<string, unknown>, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  try {
    const dbId = normalizeWebhookWorkflowId(workflowIdParam);
    if (!dbId) {
      return jsonResponse({ success: false, error: "Invalid workflow ID." }, 400);
    }

    const db = await getDb();
    let records: any = [];
    try {
      const result = await db.select(new RecordId("workflow", dbId));
      records = Array.isArray(result) ? result : result ? [result] : [];
    } catch {
      records = [];
    }

    const savedWorkflow: any = Array.isArray(records) ? records[0] : records;
    if (!savedWorkflow) {
      return jsonResponse({ success: false, error: "Workflow not found." }, 404);
    }

    const webhookCfg: WorkflowWebhookConfig | undefined = savedWorkflow.webhook;
    if (!webhookCfg || !webhookCfg.enabled) {
      return jsonResponse(
        { success: false, error: "Webhook trigger is not enabled for this workflow." },
        403
      );
    }

    const method = (event.request.method || "POST").toUpperCase() as WebhookHttpMethod;
    const allowedMethods: WebhookHttpMethod[] =
      Array.isArray(webhookCfg.allowedMethods) && webhookCfg.allowedMethods.length > 0
        ? webhookCfg.allowedMethods
        : ["POST"];
    if (!allowedMethods.includes(method)) {
      return new Response(
        JSON.stringify({
          success: false,
          error: `HTTP ${method} is not allowed for this webhook (allowed: ${allowedMethods.join(", ")}).`,
        }),
        {
          status: 405,
          headers: {
            "Content-Type": "application/json",
            Allow: allowedMethods.join(", "),
          },
        }
      );
    }

    const url = new URL(event.request.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const headersObj = collectHeadersRecord(event.request.headers);
    const { rawBody, parsedBody } = await readWebhookRawAndParsedBody(event);

    const authResult = verifyWebhookAuth({
      workflowId: dbId,
      config: webhookCfg,
      headers: event.request.headers,
      query,
      rawBody,
    });
    if (!authResult.valid) {
      return jsonResponse({ success: false, error: authResult.error || "Unauthorized" }, 401);
    }

    const workflow = {
      ...savedWorkflow,
      id: `workflow:${dbId}`,
    };

    const mappedInputs = extractWebhookInputs(
      parsedBody,
      query,
      headersObj,
      webhookCfg.inputMapping
    );

    const validation = validateWorkflowFormPayload(workflow, undefined, mappedInputs);
    if (!validation.valid) {
      return jsonResponse(
        {
          success: false,
          error: validation.firstError || "Webhook input validation failed.",
          errors: validation.errors,
        },
        400
      );
    }

    const queryMode = url.searchParams.get("mode")?.toLowerCase();
    const effectiveMode: WebhookExecutionMode =
      forcedMode ||
      (queryMode === "sync" || queryMode === "async"
        ? queryMode
        : webhookCfg.mode === "sync"
          ? "sync"
          : "async");

    const runId = `workflow_run:${uuidv4()}`;
    const rawRunId = runId.replace(/^workflow_run:/, "");
    const statusUrl = `/api/workflows/runs/${rawRunId}`;
    const streamUrl = `/api/workflows/runs/${runId}/stream`;

    // Mask sensitive webhook auth headers before recording into execution context
    const safeHeaders = maskSensitiveHeaders(headersObj);
    if (webhookCfg.secretHeader) {
      const targetKey = Object.keys(safeHeaders).find(
        (k) => k.toLowerCase() === webhookCfg.secretHeader!.toLowerCase()
      );
      if (targetKey) safeHeaders[targetKey] = "[redacted]";
    }
    const tokenKey = Object.keys(safeHeaders).find(
      (k) => k.toLowerCase() === "x-webhook-token"
    );
    if (tokenKey) safeHeaders[tokenKey] = "[redacted]";

    const safeQuery = { ...query };
    if ("token" in safeQuery) safeQuery.token = "[redacted]";

    const webhookContext = {
      method,
      body: parsedBody,
      query: safeQuery,
      headers: safeHeaders,
      receivedAt: new Date().toISOString(),
    };

    const webhookUser = {
      sub: `webhook:${dbId}`,
      username: "webhook",
      email: "",
      oidc: { claims: {} },
      userdata: {
        platformRole: "webhook",
        idpRole: "webhook",
        groups: [],
        activeGrants: [],
        namespace: "",
        capabilities: {
          canManageWorkflows: false,
          canEditDashboards: false,
          canUseLibrary: false,
        },
      },
    };

    // Update lightweight trigger audit metadata asynchronously
    const nowIso = new Date().toISOString();
    const nextWebhookDoc: WorkflowWebhookConfig = {
      ...webhookCfg,
      lastTriggeredAt: nowIso,
      triggerCount: (Number(webhookCfg.triggerCount) || 0) + 1,
    };
    db.query("UPDATE $id MERGE { webhook: $webhook };", {
      id: new RecordId("workflow", dbId),
      webhook: nextWebhookDoc,
    }).catch(() => {});

    const startedMs = Date.now();
    const runPromise = runWorkflowBackground(workflow, runId, {
      form: mappedInputs,
      webhook: webhookContext,
      $user: webhookUser,
      __triggerOrigin: {
        source: "webhook",
        webhookMethod: method,
      },
    });

    if (effectiveMode === "async") {
      runPromise.catch((err) => {
        console.error(`[Webhook Async] Workflow ${dbId} run ${runId} error:`, err);
      });
      return jsonResponse(
        {
          success: true,
          mode: "async",
          runId,
          workflowId: workflow.id,
          status: "running",
          statusUrl,
          streamUrl,
        },
        202
      );
    }

    // Sync mode: await completion up to configured timeout
    const timeoutMs = Math.min(
      MAX_WEBHOOK_SYNC_TIMEOUT_MS,
      Math.max(1000, Number(webhookCfg.syncTimeoutMs) || DEFAULT_WEBHOOK_SYNC_TIMEOUT_MS)
    );
    let timedOut = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        runPromise,
        new Promise<void>((resolve) => {
          timerId = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }

    if (timedOut) {
      runPromise.catch(() => {});
      return jsonResponse(
        {
          success: false,
          mode: "sync",
          runId,
          workflowId: workflow.id,
          status: "running",
          error: `Webhook sync execution timed out after ${timeoutMs}ms. Workflow continues running in background.`,
          statusUrl,
          streamUrl,
        },
        504
      );
    }

    // Fetch persisted terminal run record to return final outputs
    let runDoc: any = null;
    try {
      const runRes = await db.select(new RecordId("workflow_run", rawRunId));
      runDoc = Array.isArray(runRes) ? runRes[0] : runRes;
    } catch {}

    const latencyMs = Date.now() - startedMs;
    const status = runDoc?.status || "completed";
    const { output, steps } = extractFinalOutputFromRun(runDoc);

    if (status === "waiting_approval") {
      return jsonResponse(
        {
          success: true,
          mode: "sync",
          runId,
          workflowId: workflow.id,
          status: "waiting_approval",
          pendingApproval: runDoc?.pendingApproval || null,
          latencyMs,
          statusUrl,
        },
        202
      );
    }

    if (status === "failed") {
      const firstErr =
        (Array.isArray(runDoc?.logs)
          ? runDoc.logs.find((l: any) => l?.status === "error" && l?.error)?.error
          : undefined) || "Workflow execution failed.";
      return jsonResponse(
        {
          success: false,
          mode: "sync",
          runId,
          workflowId: workflow.id,
          status: "failed",
          error: firstErr,
          output,
          steps,
          latencyMs,
          statusUrl,
        },
        500
      );
    }

    return jsonResponse(
      {
        success: true,
        mode: "sync",
        runId,
        workflowId: workflow.id,
        status: "completed",
        output,
        steps,
        latencyMs,
        statusUrl,
      },
      200
    );
  } catch (err: any) {
    return jsonResponse(
      { success: false, error: err?.message || "Webhook execution failed." },
      500
    );
  }
}

export { sanitizeWebhookConfigForClient };
