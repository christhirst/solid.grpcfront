import type { APIEvent } from "@solidjs/start/server";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import {
  buildPublicAgentStatus,
  getAiAgentConfig,
  resolveAiAgentConfigFromSources,
} from "~/lib/aiAgentConfig";
import { buildAccessContext } from "~/lib/groupAuth";

export async function GET(event: APIEvent) {
  const url = new URL(event.request.url);
  const path = url.searchParams.get("path") || "/";

  try {
    const db = await getDb().catch(() => null);
    const [cfg, ctx] = await Promise.all([
      db
        ? getAiAgentConfig()
        : Promise.resolve(resolveAiAgentConfigFromSources(null, process.env)),
      getEffectiveAccessContext(event.request, db ?? undefined).catch(() =>
        buildAccessContext({ sub: "anonymous", idpRole: "viewer" })
      ),
    ]);
    return Response.json(buildPublicAgentStatus(cfg, ctx, path));
  } catch {
    return Response.json({
      available: false,
      configured: false,
      title: "SolidFlow AI Helper",
      placeholder: "",
      suggestedPrompts: [],
      authzMode: "allow_all",
      canConfigure: false,
    });
  }
}
