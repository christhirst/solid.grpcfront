import { APIEvent } from "@solidjs/start/server";
import { executeHttpStreamCall, type HttpStreamCallParams } from "~/lib/httpExecutor";
import { attachAbortListener, SSE_RESPONSE_HEADERS } from "~/lib/sseHelpers";

export async function POST(event: APIEvent) {
  try {
    const body: HttpStreamCallParams = await new Response(event.request.body).json();

    if (!body.url) {
      return new Response(
        JSON.stringify({ error: "Missing required parameter: url" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    let activeCleanup: (() => void) | null = null;
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        let call: { cancel: () => void } | null = null;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          try {
            call?.cancel();
          } catch {}
          call = null;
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

        sendEvent("status", { message: "Connecting to HTTP stream...", url: body.url });

        call = await executeHttpStreamCall(
          body,
          (chunk) => {
            sendEvent("data", { chunk, timestamp: new Date().toISOString() });
          },
          (error) => {
            sendEvent("error", { error: error.message || String(error) });
            try { controller.close(); } catch {}
            cleanup();
          },
          () => {
            sendEvent("end", { message: "Stream complete" });
            try { controller.close(); } catch {}
            cleanup();
          }
        );

        if (closed || attachAbortListener(event.request, cleanup)) {
          cleanup();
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
    return new Response(
      JSON.stringify({ success: false, error: err.message || "Unknown proxy error" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}
