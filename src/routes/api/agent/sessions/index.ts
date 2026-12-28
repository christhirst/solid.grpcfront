import type { APIEvent } from "@solidjs/start/server";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { canUserAccessAiAgent, getAiAgentConfig } from "~/lib/aiAgentConfig";
import { listOwnedAgentSessions } from "~/lib/aiAgentSessions";

export async function GET(event: APIEvent) {
  try {
    const db = await getDb();
    const [cfg, ctx] = await Promise.all([
      getAiAgentConfig(),
      getEffectiveAccessContext(event.request, db),
    ]);

    const access = canUserAccessAiAgent(cfg, ctx);
    if (!access.allowed) {
      return Response.json(
        { success: false, error: access.reason || "AI Helper is not available." },
        { status: !cfg.configured || !cfg.enabled ? 503 : ctx.sub === "anonymous" ? 401 : 403 }
      );
    }

    const sessions = await listOwnedAgentSessions(db, ctx, 25);
    return Response.json({
      success: true,
      data: sessions,
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to list AI Helper sessions." },
      { status: 500 }
    );
  }
}
