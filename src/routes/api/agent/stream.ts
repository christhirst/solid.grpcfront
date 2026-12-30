import type { APIEvent } from "@solidjs/start/server";
import { buildWorkflowUserContext, getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import { canUserAccessAiAgent, getAiAgentConfig } from "~/lib/aiAgentConfig";
import { evaluateAiAgentAuthorization } from "~/lib/aiAgentAuthz";
import { openAgentStream } from "~/lib/aiAgentClient";
import {
  canAccessAgentSession,
  recordAgentSessionOwnership,
} from "~/lib/aiAgentSessions";
import {
  SseFrameParser,
  attachPageContextToPrompt,
  parseAgentStreamFrame,
} from "~/lib/aiAgentSse";
import { attachAbortListener, SSE_RESPONSE_HEADERS } from "~/lib/sseHelpers";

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

    const appIds = Array.isArray(body.app_ids)
      ? body.app_ids.map((s: unknown) => String(s || "").trim()).filter(Boolean)
      : cfg.defaultAppIds;

    const userContext = await buildWorkflowUserContext(event.request, db);
    const authz = await evaluateAiAgentAuthorization(cfg, {
      prompt: rawPrompt,
      sessionId,
      appIds,
      currentPath,
      streaming: true,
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

    const includePageContext = body.includePageContext !== false;
    const forwardedPrompt = includePageContext
      ? attachPageContextToPrompt(rawPrompt, {
          path: currentPath,
          title: typeof body.pageTitle === "string" ? body.pageTitle : undefined,
          username: userContext.username || userContext.sub,
          role: userContext.platformRole,
          includeChartHint: true,
        })
      : attachPageContextToPrompt(rawPrompt, { includeChartHint: true });

    const upstreamController = new AbortController();
    const timeoutMs = cfg.timeoutMs || 180_000;
    const timeoutTimer = setTimeout(() => {
      try {
        upstreamController.abort(new Error("AI Agent request timed out"));
      } catch {}
    }, timeoutMs);

    let upstreamRes: Response;
    try {
      upstreamRes = await openAgentStream(
        cfg,
        {
          prompt: forwardedPrompt,
          session_id: sessionId,
          app_ids: appIds,
          max_steps:
            typeof body.max_steps === "number" ? body.max_steps : cfg.defaultMaxSteps,
          model: typeof body.model === "string" ? body.model : cfg.defaultModel,
        },
        upstreamController.signal
      );
    } catch (err: any) {
      clearTimeout(timeoutTimer);
      return Response.json(
        { success: false, error: err?.message || "Failed to connect to api-agent." },
        { status: 502 }
      );
    }

    if (!upstreamRes.ok || !upstreamRes.body) {
      clearTimeout(timeoutTimer);
      const errText = await upstreamRes.text().catch(() => "");
      let message = errText || `api-agent returned HTTP ${upstreamRes.status}`;
      try {
        const parsed = JSON.parse(errText);
        if (parsed?.error) message = parsed.error;
      } catch {}
      return Response.json(
        { success: false, error: message },
        { status: upstreamRes.status >= 400 && upstreamRes.status < 600 ? upstreamRes.status : 502 }
      );
    }

    const ownerSub = ctx.sub || "anonymous";
    const sessionTitle = rawPrompt.replace(/\s+/g, " ").slice(0, 64);
    let recordedSessionId: string | null = sessionId || null;

    if (sessionId) {
      recordAgentSessionOwnership(db, {
        sessionId,
        ownerSub,
        title: sessionTitle,
      }).catch(() => {});
    }

    let activeCleanup: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const parser = new SseFrameParser();
        let closed = false;
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearTimeout(timeoutTimer);
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          try {
            upstreamController.abort();
          } catch {}
          try {
            reader?.cancel().catch(() => {});
          } catch {}
          reader = null;
        };
        activeCleanup = cleanup;

        if (attachAbortListener(event.request, cleanup)) {
          return;
        }

        if (authz.mode !== "allow_all") {
          try {
            const payload = JSON.stringify({ event: "authz", ...authz });
            controller.enqueue(encoder.encode(`event: authz\ndata: ${payload}\n\n`));
          } catch {
            cleanup();
            return;
          }
        }

        heartbeatTimer = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": heartbeat\n\n"));
          } catch {
            cleanup();
          }
        }, 20_000);

        const handleParsedText = (textChunk: string) => {
          const frames = parser.push(textChunk);
          for (const frame of frames) {
            const evt = parseAgentStreamFrame(frame);
            if (
              evt &&
              (evt.event === "run_started" || evt.event === "completed") &&
              evt.session_id &&
              evt.session_id !== recordedSessionId
            ) {
              recordedSessionId = evt.session_id;
              recordAgentSessionOwnership(db, {
                sessionId: evt.session_id,
                ownerSub,
                title: sessionTitle,
              }).catch(() => {});
            }
          }
        };

        try {
          reader = upstreamRes.body!.getReader();
          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (!closed) {
                try {
                  controller.enqueue(value);
                } catch {
                  cleanup();
                  return;
                }
              }
              handleParsedText(decoder.decode(value, { stream: true }));
            }
          }
          const trailing = decoder.decode();
          if (trailing) handleParsedText(trailing);
          for (const frame of parser.flush()) {
            const evt = parseAgentStreamFrame(frame);
            if (evt && (evt.event === "run_started" || evt.event === "completed") && evt.session_id) {
              recordAgentSessionOwnership(db, {
                sessionId: evt.session_id,
                ownerSub,
                title: sessionTitle,
              }).catch(() => {});
            }
          }
        } catch (err: any) {
          if (!closed) {
            try {
              const errPayload = JSON.stringify({
                event: "error",
                error: err?.message || "Agent stream interrupted.",
              });
              controller.enqueue(encoder.encode(`event: error\ndata: ${errPayload}\n\n`));
            } catch {}
          }
        } finally {
          const wasClosed = closed;
          cleanup();
          if (!wasClosed) {
            try {
              controller.close();
            } catch {}
          }
        }
      },
      cancel() {
        activeCleanup?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: SSE_RESPONSE_HEADERS,
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Unexpected error streaming AI Agent response." },
      { status: 500 }
    );
  }
}
