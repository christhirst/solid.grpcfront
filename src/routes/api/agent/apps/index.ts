import type { APIEvent } from "@solidjs/start/server";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import { getAiAgentConfig } from "~/lib/aiAgentConfig";
import {
  discoverManagedAppTools,
  listDiscoveredTools,
  listManagedApps,
  registerManagedApp,
  upsertAiAgentApp,
  upsertSolidApiApp,
} from "~/lib/aiAgentClient";
import type { ApiAgentDiscoveredTool } from "~/lib/aiAgentSse";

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

export async function GET(event: APIEvent) {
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

    const [apps, tools] = await Promise.all([
      listManagedApps(cfg),
      listDiscoveredTools(cfg),
    ]);

    const toolsByApp: Record<string, ApiAgentDiscoveredTool[]> = {};
    for (const tool of tools) {
      const key = tool.app_id || tool.app_slug;
      if (!toolsByApp[key]) toolsByApp[key] = [];
      toolsByApp[key].push(tool);
    }

    return Response.json({
      success: true,
      data: { apps, tools, toolsByApp },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to fetch api-agent apps." },
      { status: 502 }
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
        { success: false, error: "Save or configure an api-agent URL first." },
        { status: 400 }
      );
    }

    const body = await readJsonBody(event);
    if (!body || typeof body !== "object") {
      return Response.json(
        { success: false, error: "Invalid JSON body." },
        { status: 400 }
      );
    }

    const parseOptionalTimeoutSecs = (raw: unknown): number | undefined => {
      if (raw === undefined || raw === null || raw === "") return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };

    if (body.mode === "solid_api_preset") {
      const endpoint = String(body.endpoint || "").trim();
      if (!endpoint) {
        return Response.json(
          { success: false, error: "solid-api endpoint URL is required." },
          { status: 400 }
        );
      }

      const result = await upsertSolidApiApp(cfg, {
        protocol: body.protocol === "mcp" ? "mcp" : "grpc",
        slug: body.slug,
        name: body.name,
        description: body.description,
        endpoint,
        useTls: Boolean(body.useTls),
        authType:
          body.authType === "basic" || body.authType === "bearer" ? body.authType : "none",
        username: body.username,
        password: body.password,
        bearerToken: body.bearerToken,
        timeoutSecs: parseOptionalTimeoutSecs(body.timeoutSecs),
        enabled: body.enabled !== false,
      });

      return Response.json({
        success: true,
        data: result,
      });
    }

    if (body.mode === "ai_agent_preset") {
      const endpoint = String(body.endpoint || "").trim();
      if (!endpoint) {
        return Response.json(
          { success: false, error: "ai-agent gRPC endpoint URL is required." },
          { status: 400 }
        );
      }

      const result = await upsertAiAgentApp(cfg, {
        slug: body.slug,
        name: body.name,
        description: body.description,
        endpoint,
        useTls: Boolean(body.useTls),
        authType:
          body.authType === "basic" || body.authType === "bearer" ? body.authType : "none",
        username: body.username,
        password: body.password,
        bearerToken: body.bearerToken,
        timeoutSecs: parseOptionalTimeoutSecs(body.timeoutSecs),
        enabled: body.enabled !== false,
      });

      return Response.json({
        success: true,
        data: result,
      });
    }

    const app = await registerManagedApp(cfg, body);
    let tools: ApiAgentDiscoveredTool[] = [];
    let discoveryError: string | undefined;
    try {
      tools = await discoverManagedAppTools(cfg, app.slug || app.id);
    } catch (err: any) {
      discoveryError = err?.message || "Tool discovery failed.";
    }

    return Response.json({
      success: true,
      data: { app, tools, created: true, ...(discoveryError ? { discoveryError } : {}) },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to register app in api-agent." },
      { status: err?.status === 409 ? 409 : err?.status === 400 ? 400 : 502 }
    );
  }
}
