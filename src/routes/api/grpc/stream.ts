import { APIEvent } from "@solidjs/start/server";
import { executeGrpcStreamCall, type GrpcStreamCallParams } from "~/lib/grpcExecutor";
import { attachAbortListener, SSE_RESPONSE_HEADERS } from "~/lib/sseHelpers";

export async function POST(event: APIEvent) {
  try {
    const body: GrpcStreamCallParams = await new Response(event.request.body).json();

    if (!body.protoContent || !body.serverAddress || !body.serviceName || !body.methodName) {
      return new Response(
        JSON.stringify({ error: "Missing required fields: protoContent, serverAddress, serviceName, methodName" }),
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

        sendEvent("status", { message: "Connecting to gRPC stream...", type: "info" });

        call = await executeGrpcStreamCall(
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
            sendEvent("end", { message: "Stream finished" });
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
