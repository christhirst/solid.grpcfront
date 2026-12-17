import type { APIEvent } from "@solidjs/start/server";
import { RecordId } from "surrealdb";
import { getDb } from "~/lib/db";
import { getEffectiveAccessContext } from "~/lib/auth";
import { canAccessObject } from "~/lib/groupAuth";
import { readJsonBody } from "~/lib/requestUtils";
import {
  generateWebhookSecret,
  mergePreservedWebhookSecrets,
  sanitizeWebhookConfigForClient,
} from "~/lib/workflowWebhooks.server";
import {
  normalizeWebhookWorkflowId,
  type WorkflowWebhookConfig,
} from "~/lib/workflowWebhooks";

async function authorizeWorkflowWebhookMutation(event: APIEvent) {
  const db = await getDb();
  const ctx = await getEffectiveAccessContext(event.request, db);
  if (!ctx.capabilities.canManageWorkflows) {
    return {
      error: Response.json(
        { success: false, error: "Creator or Admin role is required to manage workflow webhooks." },
        { status: 403 }
      ),
    };
  }

  const dbId = normalizeWebhookWorkflowId(event.params.id);
  if (!dbId || dbId === "new") {
    return {
      error: Response.json(
        { success: false, error: "Save the workflow before generating a webhook token." },
        { status: 400 }
      ),
    };
  }

  const recordId = new RecordId("workflow", dbId);
  const existingRes = await db.select(recordId);
  const existing: any = Array.isArray(existingRes) ? existingRes[0] : existingRes;
  if (!existing) {
    return {
      error: Response.json({ success: false, error: "Workflow not found." }, { status: 404 }),
    };
  }

  if (!canAccessObject(ctx, existing, "workflow", "write")) {
    return {
      error: Response.json(
        { success: false, error: "You do not have write permission to modify this workflow's webhook." },
        { status: 403 }
      ),
    };
  }

  return { db, dbId, recordId, existing };
}

/**
 * POST /api/workflows/:id/webhook-token
 * Generates or rotates the workflow's webhook secret token and returns the plaintext token ONCE.
 */
export async function POST(event: APIEvent) {
  try {
    const auth = await authorizeWorkflowWebhookMutation(event);
    if ("error" in auth) return auth.error;

    let body: any = {};
    try {
      body = await readJsonBody(event);
    } catch {}

    const generated = generateWebhookSecret(auth.dbId);
    const mergedBase =
      mergePreservedWebhookSecrets(auth.existing.webhook, body?.webhook || {}) || {
        enabled: true,
        mode: "async" as const,
        authMode: "bearer_token" as const,
        allowedMethods: ["POST" as const],
      };

    const nextWebhook: WorkflowWebhookConfig = {
      ...mergedBase,
      enabled: body?.enable === false ? mergedBase.enabled : true,
      tokenHash: generated.tokenHash,
      hmacSecretEncrypted: generated.hmacSecretEncrypted,
      tokenPrefix: generated.tokenPrefix,
      tokenRotatedAt: generated.tokenRotatedAt,
    };

    const now = new Date().toISOString();
    await auth.db.query("UPDATE $id MERGE { webhook: $webhook, updated_at: $now };", {
      id: auth.recordId,
      webhook: nextWebhook,
      now,
    });

    return Response.json({
      success: true,
      data: {
        token: generated.plaintextToken,
        webhook: sanitizeWebhookConfigForClient(nextWebhook),
      },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to generate webhook token." },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/workflows/:id/webhook-token
 * Revokes the workflow's webhook token and disables webhook if token/HMAC auth is selected.
 */
export async function DELETE(event: APIEvent) {
  try {
    const auth = await authorizeWorkflowWebhookMutation(event);
    if ("error" in auth) return auth.error;

    const existingWebhook: WorkflowWebhookConfig = auth.existing.webhook || {
      enabled: false,
    };
    const {
      tokenHash: _th,
      hmacSecretEncrypted: _hs,
      tokenPrefix: _tp,
      tokenRotatedAt: _tr,
      ...rest
    } = existingWebhook;

    const requiresSecret = (rest.authMode || "bearer_token") !== "none";
    const nextWebhook: WorkflowWebhookConfig = {
      ...rest,
      enabled: requiresSecret ? false : Boolean(rest.enabled),
    };

    const now = new Date().toISOString();
    await auth.db.query("UPDATE $id MERGE { webhook: $webhook, updated_at: $now };", {
      id: auth.recordId,
      webhook: nextWebhook,
      now,
    });

    return Response.json({
      success: true,
      data: {
        webhook: sanitizeWebhookConfigForClient(nextWebhook),
      },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to revoke webhook token." },
      { status: 500 }
    );
  }
}
