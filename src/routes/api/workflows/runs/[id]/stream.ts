import { APIEvent } from "@solidjs/start/server";
import { RecordId } from "surrealdb";
import { subscribeEvent } from "~/lib/cache/redis";
import { getDb } from "~/lib/db";
import { attachAbortListener, SSE_RESPONSE_HEADERS } from "~/lib/sseHelpers";

export async function GET(event: APIEvent) {
  try {
    const rawParam = String(event.params.id || "").replace(/[⟨⟩]/g, "").trim();
    const fullRunId = rawParam.startsWith("workflow_run:")
      ? rawParam
      : `workflow_run:${rawParam}`;
    const dbRunId = fullRunId.replace(/^workflow_run:/, "");
    const channel = `run:${fullRunId}`;

    let activeCleanup: (() => void) | null = null;
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        let unsubFn: (() => void) | null = null;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
        let closeTimer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          if (closeTimer) {
            clearTimeout(closeTimer);
            closeTimer = null;
          }
          try {
            unsubFn?.();
          } catch {}
          unsubFn = null;
        };
        activeCleanup = cleanup;

        const sendEvent = (evt: string, data: any) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`)
            );
          } catch {
            cleanup();
          }
        };

        const scheduleClose = () => {
          if (closeTimer || closed) return;
          closeTimer = setTimeout(() => {
            try {
              controller.close();
            } catch {}
            cleanup();
          }, 300);
        };

        const eventHandler = (payload: any) => {
          if (closed || !payload) return;
          sendEvent(payload.type || "message", payload);
          if (payload.type && payload.type !== "message") {
            sendEvent("message", payload);
          }
          if (
            payload.type === "workflow_complete" ||
            payload.type === "workflow_failed" ||
            payload.type === "approval_required"
          ) {
            scheduleClose();
          }
        };

        sendEvent("status", {
          message: `Subscribed to workflow run stream on channel '${channel}'`,
        });

        unsubFn = await subscribeEvent(channel, (raw) => {
          try {
            const payload = typeof raw === "string" ? JSON.parse(raw) : raw;
            eventHandler(payload);
          } catch (e) {
            console.warn("[Run Stream] Failed to parse event payload:", e);
          }
        });

        if (closed || attachAbortListener(event.request, cleanup)) {
          cleanup();
          return;
        }

        // If the run already reached a terminal state before EventSource connected,
        // replay the terminal event immediately so fast runs never hang open.
        if (dbRunId) {
          try {
            const db = await getDb();
            const res = await db.select(new RecordId("workflow_run", dbRunId));
            const runDoc: any = Array.isArray(res) ? res[0] : res;
            if (!closed && runDoc) {
              if (runDoc.status === "completed") {
                eventHandler({
                  runId: fullRunId,
                  workflowId: runDoc.workflowId,
                  type: "workflow_complete",
                  data: { status: "completed", endTime: runDoc.endTime },
                  timestamp: runDoc.endTime || new Date().toISOString(),
                });
                return;
              }
              if (runDoc.status === "failed") {
                eventHandler({
                  runId: fullRunId,
                  workflowId: runDoc.workflowId,
                  type: "workflow_failed",
                  data: { status: "failed", endTime: runDoc.endTime },
                  timestamp: runDoc.endTime || new Date().toISOString(),
                });
                return;
              }
              if (runDoc.status === "waiting_approval") {
                eventHandler({
                  runId: fullRunId,
                  workflowId: runDoc.workflowId,
                  type: "approval_required",
                  data: runDoc.pendingApproval || { status: "waiting_approval" },
                  timestamp: new Date().toISOString(),
                });
                return;
              }
            }
          } catch {
            // Proceed streaming live events if DB lookup is unavailable
          }
        }

        if (!closed) {
          heartbeatTimer = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(": heartbeat\n\n"));
            } catch {
              cleanup();
            }
          }, 25_000);
        }
      },
      cancel() {
        activeCleanup?.();
      },
    });

    return new Response(stream, {
      headers: SSE_RESPONSE_HEADERS,
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export async function POST(event: APIEvent) {
  return GET(event);
}
