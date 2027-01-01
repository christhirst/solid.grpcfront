/**
 * Pure helpers for polling a workflow run until it completes.
 */

export interface PollCallbacks {
  onDone: (logs: any[]) => void;
  onError: (message: string) => void;
  onWaitingApproval?: (run: any) => void;
}

export interface PollOptions {
  /** Maximum number of polling attempts. */
  maxAttempts?: number;
  /** Delay between attempts in milliseconds. */
  intervalMs?: number;
}

/** Extract the most specific error message from a failed workflow run document. */
export function extractRunErrorMessage(run: any): string {
  const logs: any[] = Array.isArray(run?.logs) ? run.logs : [];
  const failedLog = [...logs].reverse().find((l) => l?.status === "error" && l?.error);
  if (failedLog?.error) return String(failedLog.error);
  if (run?.error) return String(run.error);
  return "Workflow failed.";
}

/** Poll a run endpoint until the run reaches a terminal state. */
export function pollRun(runId: string, callbacks: PollCallbacks, options: PollOptions = {}): () => void {
  const rawId = (runId.includes(":") ? runId.split(":")[1] : runId).replace(/[⟨⟩]/g, "");
  const maxAttempts = options.maxAttempts ?? 60;
  const baseMs = options.intervalMs ?? 800;
  let attempts = 0;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async () => {
    if (cancelled) return;
    attempts++;
    if (attempts > maxAttempts) {
      callbacks.onError("Timed out waiting for workflow result.");
      return;
    }

    try {
      const res = await fetch(`/api/workflows/runs/${rawId}`);
      const json = await res.json();
      if (!json.success) { scheduleNext(); return; }

      const run = json.data;
      if (run.status === "waiting_approval") {
        if (callbacks.onWaitingApproval) {
          callbacks.onWaitingApproval(run);
        } else {
          callbacks.onDone(run.logs || []);
        }
        return; // paused at approval gate — stop polling
      }
      if (run.status === "completed" || run.status === "failed") {
        if (run.status === "failed") {
          callbacks.onError(extractRunErrorMessage(run));
        } else {
          callbacks.onDone(run.logs || []);
        }
        return; // terminal — stop polling
      }
    } catch {
      // keep polling on network errors
    }
    scheduleNext();
  };

  const scheduleNext = () => {
    if (cancelled) return;
    // Exponential backoff: baseMs, 1.2x, 1.44x … capped at 5s
    const delay = Math.min(baseMs * Math.pow(1.2, attempts - 1), 5000);
    timer = setTimeout(tick, delay);
  };

  // Start immediately
  tick();

  // Return a cancel function for cleanup
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/**
 * Watch a workflow run using SSE (`/api/workflows/runs/:id/stream`) for immediate
 * completion/timeout notifications, automatically falling back to `pollRun` if SSE
 * is unavailable or drops mid-run.
 */
export function watchRun(
  runId: string,
  callbacks: PollCallbacks,
  options: PollOptions = {}
): () => void {
  if (typeof EventSource === "undefined") {
    return pollRun(runId, callbacks, options);
  }

  const rawId = (runId.includes(":") ? runId.split(":")[1] : runId).replace(/[⟨⟩]/g, "");
  let cancelled = false;
  let settled = false;
  let fallbackCancel: (() => void) | null = null;
  let es: EventSource | null = null;

  const closeStream = () => {
    if (es) {
      try {
        es.close();
      } catch {}
      es = null;
    }
  };

  const startFallback = () => {
    if (cancelled || settled || fallbackCancel) return;
    closeStream();
    fallbackCancel = pollRun(runId, callbacks, {
      maxAttempts: options.maxAttempts ?? 60,
      intervalMs: Math.min(options.intervalMs ?? 500, 500),
    });
  };

  const finalizeFromFetch = async (fallbackEvent?: any) => {
    if (cancelled || settled) return;
    settled = true;
    closeStream();
    try {
      const res = await fetch(`/api/workflows/runs/${rawId}`);
      const json = await res.json();
      if (cancelled) return;
      if (json?.success && json.data) {
        const run = json.data;
        if (run.status === "waiting_approval") {
          if (callbacks.onWaitingApproval) {
            callbacks.onWaitingApproval(run);
          } else {
            callbacks.onDone(run.logs || []);
          }
          return;
        }
        if (run.status === "failed") {
          callbacks.onError(extractRunErrorMessage(run));
          return;
        }
        if (run.status === "completed") {
          callbacks.onDone(run.logs || []);
          return;
        }
      }
      // Run doc not yet terminal or unreadable: fall back to polling once
      settled = false;
      startFallback();
    } catch {
      if (cancelled) return;
      if (fallbackEvent?.type === "workflow_failed") {
        callbacks.onError(String(fallbackEvent?.data?.error || "Workflow failed."));
      } else {
        settled = false;
        startFallback();
      }
    }
  };

  try {
    es = new EventSource(`/api/workflows/runs/${rawId}/stream`);
    for (const evtName of ["workflow_complete", "workflow_failed", "approval_required"]) {
      es.addEventListener(evtName, (e: Event) => {
        let payload: any;
        try {
          payload = JSON.parse((e as MessageEvent).data);
        } catch {}
        void finalizeFromFetch(payload);
      });
    }
    es.onerror = () => {
      startFallback();
    };
  } catch {
    startFallback();
  }

  return () => {
    cancelled = true;
    closeStream();
    fallbackCancel?.();
    fallbackCancel = null;
  };
}

/** Extract the data payload, meta, and raw response from the last successful table/chart log. */
export function extractLastStep(logs: any[]): { data: any[]; meta: any; raw?: any } {
  if (!logs.length) return { data: [], meta: {} };
  const last = [...logs].reverse().find((l) => l.status === "success" && (l.stepType === "table" || l.stepType === "chart"));
  if (!last) {
    const fallback = [...logs].reverse().find((l) => l.status === "success");
    if (!fallback) return { data: [], meta: {} };
    const raw = fallback.response;
    return { data: Array.isArray(raw) ? raw : raw ? [raw] : [], meta: fallback.meta || {}, raw };
  }
  const raw = last.response;
  return { data: Array.isArray(raw) ? raw : raw ? [raw] : [], meta: last.meta || {}, raw };
}

/** Trigger a dashboard widget and return the runId. */
export async function triggerWidgetRun(
  dashboardId: string,
  buttonId: string,
  form: Record<string, unknown> = {},
  workflowId?: string
) {
  const payload: Record<string, unknown> = { form };
  if (workflowId) payload.workflowId = workflowId;

  const res = await fetch(`/api/dashboards/${dashboardId}/trigger/${buttonId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const json = await res.json();
  if (!json.success) throw new Error(json.error || "Trigger failed");
  return json.runId as string;
}
