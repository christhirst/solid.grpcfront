import { APIEvent } from "@solidjs/start/server";
import { getDynamicDb } from "~/lib/db";
import { isValidDatabaseIdentifier, requireDatabaseAccess } from "~/lib/databaseAuth";
import { attachAbortListener, SSE_RESPONSE_HEADERS } from "~/lib/sseHelpers";

export async function GET(event: APIEvent) {
  try {
    const dbName = event.params.db;
    const access = await requireDatabaseAccess(event.request, dbName, "view");
    if (!access.ok) return access.response;

    const url = new URL(event.request.url);
    const table = url.searchParams.get("table") || url.searchParams.get("target") || "workflow_run";

    if (!isValidDatabaseIdentifier(table)) {
      return new Response(JSON.stringify({ success: false, error: "Invalid table name" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    let activeCleanup: (() => void) | null = null;
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        let queryUuid: string | null = null;
        let db: any = null;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          const qid = queryUuid;
          const conn = db;
          queryUuid = null;
          if (qid && conn) {
            conn.kill(qid).catch(() => {});
          }
        };
        activeCleanup = cleanup;

        const sendEvent = (evt: string, data: any) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            cleanup();
          }
        };

        sendEvent("status", { message: `Subscribing to live query on table '${table}' in db '${dbName}'` });

        try {
          db = await getDynamicDb(dbName!);
          if (closed) return;

          queryUuid = await db.live(table, (action: string, result: any) => {
            sendEvent("live", {
              action,
              table,
              result,
              timestamp: new Date().toISOString(),
            });
          });

          if (closed) {
            if (queryUuid && db) db.kill(queryUuid).catch(() => {});
            queryUuid = null;
            return;
          }

          sendEvent("status", { message: "Live query active", liveUuid: queryUuid });
        } catch (err: any) {
          sendEvent("error", { error: err.message || "Failed to start live query" });
          try { controller.close(); } catch {}
          cleanup();
          return;
        }

        attachAbortListener(event.request, cleanup);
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
