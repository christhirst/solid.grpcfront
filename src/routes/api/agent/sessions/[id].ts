import type { APIEvent } from "@solidjs/start/server";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { canUserAccessAiAgent, getAiAgentConfig } from "~/lib/aiAgentConfig";
import { deleteAgentSession, getAgentSession } from "~/lib/aiAgentClient";
import {
  canAccessAgentSession,
  deleteAgentSessionOwnership,
} from "~/lib/aiAgentSessions";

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

    const sessionId = (event.params.id || "").trim();
    if (!sessionId) {
      return Response.json({ success: false, error: "Session ID required." }, { status: 400 });
    }

    const allowed = await canAccessAgentSession(db, sessionId, ctx);
    if (!allowed) {
      return Response.json(
        { success: false, error: "Session not found or access denied." },
        { status: 403 }
      );
    }

    const session = await getAgentSession(cfg, sessionId);
    return Response.json({
      success: true,
      data: session,
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to load AI Helper session." },
      { status: err?.status === 404 ? 404 : 502 }
    );
  }
}

export async function DELETE(event: APIEvent) {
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

    const sessionId = (event.params.id || "").trim();
    if (!sessionId) {
      return Response.json({ success: false, error: "Session ID required." }, { status: 400 });
    }

    const allowed = await canAccessAgentSession(db, sessionId, ctx);
    if (!allowed) {
      return Response.json(
        { success: false, error: "Session not found or access denied." },
        { status: 403 }
      );
    }

    try {
      await deleteAgentSession(cfg, sessionId);
    } catch (err: any) {
      // Ignore 404 if api-agent already removed the session
      if (err?.status !== 404) {
        console.warn("[AI Agent Session] Remote delete warning:", err?.message || err);
      }
    }
    await deleteAgentSessionOwnership(db, sessionId);

    return Response.json({
      success: true,
      data: { deleted: true, id: sessionId },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to delete AI Helper session." },
      { status: 500 }
    );
  }
}
