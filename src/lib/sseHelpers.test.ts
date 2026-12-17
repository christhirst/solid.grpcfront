import { describe, expect, it } from "bun:test";
import { attachAbortListener, getRequestAbortSignal } from "./sseHelpers";
import { publishEvent } from "./cache/redis";

describe("sseHelpers", () => {
  it("handles missing request or undefined request.signal without throwing (Bun/Nitro compatibility)", () => {
    let called = 0;
    const onAbort = () => {
      called += 1;
    };

    expect(getRequestAbortSignal(undefined)).toBeNull();
    expect(getRequestAbortSignal(null)).toBeNull();
    expect(getRequestAbortSignal({ url: "http://localhost/test" } as any)).toBeNull();

    expect(attachAbortListener(undefined, onAbort)).toBe(false);
    expect(attachAbortListener({ url: "http://localhost/test", signal: undefined } as any, onAbort)).toBe(false);
    expect(called).toBe(0);
  });

  it("invokes onAbort immediately for pre-aborted signals and once on abort events", () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preCount = 0;
    expect(
      attachAbortListener({ signal: preAborted.signal } as any, () => {
        preCount += 1;
      })
    ).toBe(true);
    expect(preCount).toBe(1);

    const active = new AbortController();
    let activeCount = 0;
    expect(
      attachAbortListener({ signal: active.signal } as any, () => {
        activeCount += 1;
      })
    ).toBe(false);
    expect(activeCount).toBe(0);
    active.abort();
    expect(activeCount).toBe(1);
  });

  it("streams /api/workflows/runs/[id]/stream cleanly when event.request.signal is undefined", async () => {
    const { GET } = await import("../routes/api/workflows/runs/[id]/stream");
    const runId = "workflow_run:test-no-signal-123";
    const fakeEvent = {
      params: { id: runId },
      request: {
        url: `http://localhost/api/workflows/runs/${runId}/stream`,
        // Explicitly undefined to reproduce the Bun/Nitro runtime shape
        signal: undefined,
      },
    } as any;

    const response = await GET(fakeEvent);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(response.headers.get("X-Accel-Buffering")).toBe("no");

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk should be the subscription status event (no TypeError thrown!)
    const first = await reader.read();
    expect(first.done).toBe(false);
    const firstText = decoder.decode(first.value);
    expect(firstText).toContain("event: status");
    expect(firstText).toContain(`run:${runId}`);

    // Emit a step_complete and workflow_complete event through publishEvent
    await new Promise((r) => setTimeout(r, 20));
    await publishEvent(
      `run:${runId}`,
      JSON.stringify({
        runId,
        type: "step_complete",
        data: { stepId: "step_1", response: { ok: true } },
      })
    );
    await publishEvent(
      `run:${runId}`,
      JSON.stringify({
        runId,
        type: "workflow_complete",
        data: { status: "completed" },
      })
    );

    let collected = firstText;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      collected += decoder.decode(next.value);
    }

    expect(collected).toContain("event: step_complete");
    expect(collected).toContain("event: workflow_complete");
  });
});
