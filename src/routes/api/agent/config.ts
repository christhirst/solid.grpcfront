import type { APIEvent } from "@solidjs/start/server";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import {
  deleteAiAgentConfig,
  getAiAgentConfig,
  sanitizeAiAgentConfigForAdmin,
  saveAiAgentConfig,
} from "~/lib/aiAgentConfig";

async function requireAdmin(request: Request) {
  const db = await getDb();
  const ctx = await getEffectiveAccessContext(request, db);
  if (!ctx.isAdmin) {
    return Response.json(
      {
        success: false,
        error:
          ctx.sub === "anonymous"
            ? "Authentication with Admin role is required to configure the AI Agent."
            : "Admin role is required to configure the AI Agent.",
      },
      { status: ctx.sub === "anonymous" ? 401 : 403 }
    );
  }
  return null;
}

export async function GET(event: APIEvent) {
  try {
    const denied = await requireAdmin(event.request);
    if (denied) return denied;
    const cfg = await getAiAgentConfig();
    return Response.json({
      success: true,
      data: sanitizeAiAgentConfigForAdmin(cfg),
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to load AI Agent config." },
      { status: 500 }
    );
  }
}

export async function PUT(event: APIEvent) {
  try {
    const denied = await requireAdmin(event.request);
    if (denied) return denied;
    const body = await readJsonBody(event);
    if (!body || typeof body !== "object") {
      return Response.json(
        { success: false, error: "Invalid JSON request body." },
        { status: 400 }
      );
    }

    const url = typeof body.url === "string" ? body.url.trim() : undefined;
    if (body.enabled && url !== undefined && !url) {
      return Response.json(
        { success: false, error: "api-agent URL is required when AI Helper is enabled." },
        { status: 400 }
      );
    }
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return Response.json(
            { success: false, error: "api-agent URL must start with http:// or https://." },
            { status: 400 }
          );
        }
      } catch {
        return Response.json(
          { success: false, error: "api-agent URL is not a valid URL." },
          { status: 400 }
        );
      }
    }

    const saved = await saveAiAgentConfig(body);
    return Response.json({
      success: true,
      data: sanitizeAiAgentConfigForAdmin(saved),
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to save AI Agent config." },
      { status: 500 }
    );
  }
}

export async function DELETE(event: APIEvent) {
  try {
    const denied = await requireAdmin(event.request);
    if (denied) return denied;
    await deleteAiAgentConfig();
    const cfg = await getAiAgentConfig();
    return Response.json({
      success: true,
      data: sanitizeAiAgentConfigForAdmin(cfg),
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to reset AI Agent config." },
      { status: 500 }
    );
  }
}
