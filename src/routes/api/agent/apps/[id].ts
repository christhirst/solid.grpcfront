import type { APIEvent } from "@solidjs/start/server";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import { getAiAgentConfig } from "~/lib/aiAgentConfig";
import {
  deleteManagedApp,
  discoverManagedAppTools,
  updateManagedApp,
} from "~/lib/aiAgentClient";

async function requireAdmin(request: Request) {
  const db = await getDb();
  const ctx = await getEffectiveAccessContext(request, db);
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
  return null;
}

export async function PUT(event: APIEvent) {
  try {
    const denied = await requireAdmin(event.request);
    if (denied) return denied;
    const cfg = await getAiAgentConfig();
    if (!cfg.url) {
      return Response.json(
        { success: false, error: "api-agent URL is not configured." },
        { status: 400 }
      );
    }
    const id = event.params.id || "";
    const body = await readJsonBody(event);
    const updated = await updateManagedApp(cfg, id, body || {});
    return Response.json({ success: true, data: updated });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to update app." },
      { status: err?.status === 404 ? 404 : 502 }
    );
  }
}

export async function DELETE(event: APIEvent) {
  try {
    const denied = await requireAdmin(event.request);
    if (denied) return denied;
    const cfg = await getAiAgentConfig();
    if (!cfg.url) {
      return Response.json(
        { success: false, error: "api-agent URL is not configured." },
        { status: 400 }
      );
    }
    const id = event.params.id || "";
    const result = await deleteManagedApp(cfg, id);
    return Response.json({ success: true, data: result });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to delete app." },
      { status: err?.status === 404 ? 404 : 502 }
    );
  }
}

export async function POST(event: APIEvent) {
  try {
    const denied = await requireAdmin(event.request);
    if (denied) return denied;
    const cfg = await getAiAgentConfig();
    if (!cfg.url) {
      return Response.json(
        { success: false, error: "api-agent URL is not configured." },
        { status: 400 }
      );
    }
    const id = event.params.id || "";
    const tools = await discoverManagedAppTools(cfg, id);
    return Response.json({ success: true, data: { app_id: id, tools } });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to discover app tools." },
      { status: err?.status === 404 ? 404 : 502 }
    );
  }
}
