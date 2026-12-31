import type { APIEvent } from "@solidjs/start/server";
import { buildWorkflowUserContext, getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import { canUserAccessAiAgent, getAiAgentConfig } from "~/lib/aiAgentConfig";
import { evaluateAiAgentAuthorization } from "~/lib/aiAgentAuthz";
import { runAgentSync } from "~/lib/aiAgentClient";
import {
  canAccessAgentSession,
  recordAgentSessionOwnership,
} from "~/lib/aiAgentSessions";
import { buildAgentSystemPrompt } from "~/lib/aiAgentSse";

const MAX_PROMPT_CHARS = 32_768;

export async function POST(event: APIEvent) {
  try {
    const db = await getDb();
    const [cfg, ctx] = await Promise.all([
      getAiAgentConfig(),
      getEffectiveAccessContext(event.request, db),
    ]);

    const body = (await readJsonBody(event).catch(() => null)) || {};
    const currentPath = typeof body.currentPath === "string" ? body.currentPath : undefined;

    const access = canUserAccessAiAgent(cfg, ctx, currentPath);
    if (!access.allowed) {
      return Response.json(
        { success: false, error: access.reason || "AI Helper is not available." },
        { status: !cfg.configured || !cfg.enabled ? 503 : ctx.sub === "anonymous" ? 401 : 403 }
      );
    }

    const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!rawPrompt) {
      return Response.json(
        { success: false, error: "Prompt must not be empty." },
        { status: 400 }
      );
    }
    if (rawPrompt.length > MAX_PROMPT_CHARS) {
      return Response.json(
        { success: false, error: `Prompt exceeds maximum length (${MAX_PROMPT_CHARS} chars).` },
        { status: 400 }
      );
    }

    const sessionId =
      typeof body.session_id === "string" && body.session_id.trim()
        ? body.session_id.trim()
        : undefined;

    if (sessionId) {
      const canAccess = await canAccessAgentSession(db, sessionId, ctx);
      if (!canAccess) {
        return Response.json(
          { success: false, error: "You do not have access to this AI Helper session." },
          { status: 403 }
        );
      }
    }

    const explicitAppIds = Array.isArray(body.app_ids)
      ? body.app_ids.map((s: unknown) => String(s || "").trim()).filter(Boolean)
      : [];
    const appIds = explicitAppIds.length > 0 ? explicitAppIds : cfg.defaultAppIds;

    const userContext = await buildWorkflowUserContext(event.request, db);
    const authz = await evaluateAiAgentAuthorization(cfg, {
      prompt: rawPrompt,
      sessionId,
      appIds,
      currentPath,
      streaming: false,
      userContext,
    });

    if (!authz.allowed && authz.enforced) {
      return Response.json(
        {
          success: false,
          code: "policy_denied",
          error: authz.reason || "Request denied by RRM policy.",
          authz,
        },
        { status: 403 }
      );
    }

    const includePageContext = body.includePageContext === true;
    const systemPrompt = buildAgentSystemPrompt(
      includePageContext
        ? {
            path: currentPath,
            title: typeof body.pageTitle === "string" ? body.pageTitle : undefined,
            username: userContext.username || userContext.sub,
            role: userContext.platformRole,
          }
        : null
    );

    const run = await runAgentSync(cfg, {
      prompt: rawPrompt,
      system_prompt: systemPrompt,
      session_id: sessionId,
      app_ids: appIds,
      max_steps:
        typeof body.max_steps === "number" ? body.max_steps : cfg.defaultMaxSteps,
      model: typeof body.model === "string" ? body.model : cfg.defaultModel,
    });

    if (run?.session_id) {
      await recordAgentSessionOwnership(db, {
        sessionId: run.session_id,
        ownerSub: ctx.sub || "anonymous",
        title: rawPrompt.replace(/\s+/g, " ").slice(0, 64),
      });
    }

    return Response.json({
      success: true,
      data: run,
      authz,
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to execute AI Agent run." },
      { status: err?.status && err.status >= 400 && err.status < 600 ? err.status : 502 }
    );
  }
}
