import type { APIEvent } from "@solidjs/start/server";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import { getAiAgentConfig } from "~/lib/aiAgentConfig";
import { checkApiAgentHealth } from "~/lib/aiAgentClient";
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
    const override: Record<string, any> = {};
    if (typeof body.url === "string") override.url = body.url;
    if (typeof body.caId === "string") override.caId = body.caId;
    if (typeof body.acceptInvalidCert === "boolean") {
      override.acceptInvalidCert = body.acceptInvalidCert;
    }
    if (typeof body.apiAgentAuthType === "string") {
      override.apiAgentAuthType = body.apiAgentAuthType;
    }
    if (typeof body.apiAgentAuthHeader === "string") {
      override.apiAgentAuthHeader = body.apiAgentAuthHeader;
    }
    if (
      typeof body.apiAgentAuthToken === "string" &&
      body.apiAgentAuthToken !== MASKED_SECRET_PLACEHOLDER
    ) {
      override.apiAgentAuthToken = body.apiAgentAuthToken;
    }

    const testCfg = await getAiAgentConfig(override);
    if (!testCfg.url) {
      return Response.json(
        {
          success: false,
          data: {
            ok: false,
            latencyMs: 0,
            appsCount: 0,
            toolsCount: 0,
            apps: [],
            error: "Enter an api-agent URL before testing.",
          },
        },
        { status: 400 }
      );
    }

    const result = await checkApiAgentHealth(testCfg);
    return Response.json({
      success: result.ok,
      data: result,
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to test api-agent connection." },
      { status: 500 }
    );
  }
}
