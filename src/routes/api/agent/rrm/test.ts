import type { APIEvent } from "@solidjs/start/server";
import { buildWorkflowUserContext, getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import { getAiAgentConfig } from "~/lib/aiAgentConfig";
import { evaluateAiAgentAuthorization } from "~/lib/aiAgentAuthz";
import { MASKED_SECRET_PLACEHOLDER } from "~/lib/vaultRef";

export async function POST(event: APIEvent) {
  try {
    const db = await getDb();
    const ctx = await getEffectiveAccessContext(event.request, db);
    if (!ctx.isAdmin) {
      return Response.json(
        {
          success: false,
          error:
            ctx.sub === "anonymous"
              ? "Authentication with Admin role is required."
              : "Admin role is required.",
        },
        { status: ctx.sub === "anonymous" ? 401 : 403 }
      );
    }

    const body = (await readJsonBody(event).catch(() => ({}))) || {};
    const override: Record<string, any> = {
      rrmMode: body.rrmMode === "rrm_audit" ? "rrm_audit" : "rrm_enforce",
    };

    const strFields = [
      "rrmProvider",
      "rrmConnectionId",
      "rrmUrl",
      "rrmNamespace",
      "rrmActionName",
      "rrmResourceType",
      "rrmResourceId",
      "rrmAuthType",
      "rrmAuthUsername",
      "rrmCaId",
    ] as const;

    for (const f of strFields) {
      if (typeof body[f] === "string") {
        override[f] = body[f];
      }
    }
    if (typeof body.rrmAcceptInvalidCert === "boolean") {
      override.rrmAcceptInvalidCert = body.rrmAcceptInvalidCert;
    }
    if (
      typeof body.rrmAuthPassword === "string" &&
      body.rrmAuthPassword !== MASKED_SECRET_PLACEHOLDER
    ) {
      override.rrmAuthPassword = body.rrmAuthPassword;
    }
    if (
      typeof body.rrmBearerToken === "string" &&
      body.rrmBearerToken !== MASKED_SECRET_PLACEHOLDER
    ) {
      override.rrmBearerToken = body.rrmBearerToken;
    }

    const [testCfg, userContext] = await Promise.all([
      getAiAgentConfig(override),
      buildWorkflowUserContext(event.request, db),
    ]);

    const prompt = String(body.prompt || "List all dashboards").trim() || "List all dashboards";
    const decision = await evaluateAiAgentAuthorization(testCfg, {
      prompt,
      appIds: testCfg.defaultAppIds,
      currentPath: String(body.currentPath || "/ai-agent"),
      streaming: false,
      userContext,
    });

    return Response.json({
      success: true,
      data: decision,
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to evaluate RRM test check." },
      { status: 500 }
    );
  }
}
