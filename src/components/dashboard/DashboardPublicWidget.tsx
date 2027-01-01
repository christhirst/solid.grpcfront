import { createSignal, onCleanup, Show } from "solid-js";
import { DashboardButtonFormWidget, type WidgetResponseOutcome } from "./DashboardButtonFormWidget";
import { useWidgetOutcome } from "./useWidgetOutcome";
import { applyWidgetConditions, extractRunOutcome } from "~/lib/dashboard/widgetConditions";
import { watchRun } from "~/lib/dashboard/runPolling";
import type { WidgetConfig } from "~/lib/dashboard/widgetTypes";

export type WidgetExecutionState = "idle" | "running" | "success" | "error";

export interface DashboardPublicWidgetProps {
  btn: WidgetConfig;
  dashboardId: string;
  executing: Record<string, WidgetExecutionState>;
  formState: Record<string, Record<string, unknown>>;
  updateForm: (btnId: string, field: string, value: unknown) => void;
  triggerButton: (btn: WidgetConfig, effectiveWorkflowId?: string) => Promise<any>;
  /** Called after a successful submit (or local-only advance for sequential forms). */
  onSubmitSuccess?: (submittedForm: Record<string, unknown>, triggerResult: any) => void;
  /** Optional child component for table/chart/news/toggle/infographic. */
  children?: any;
}

/** Renders a button/form widget with conditional rules and live response polling applied from the workflow outcome. */
export function DashboardPublicButtonFormWidget(props: DashboardPublicWidgetProps) {
  const outcome = useWidgetOutcome(props.dashboardId, props.btn);
  const [runOutcome, setRunOutcome] = createSignal<WidgetResponseOutcome>({ status: "idle" });
  const [buttonRunState, setButtonRunState] = createSignal<WidgetExecutionState | null>(null);

  const effectiveData = () => runOutcome().data ?? outcome().data;
  const effective = () => applyWidgetConditions(props.btn, effectiveData());
  const hasOutput = () => !!(props.btn.showOutput || (props.btn.outputConfig && props.btn.outputConfig.length > 0));

  let disposed = false;
  let cancelTriggerPoll: (() => void) | undefined;
  let stateResetTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    disposed = true;
    cancelTriggerPoll?.();
    if (stateResetTimer !== undefined) clearTimeout(stateResetTimer);
  });

  const scheduleStateReset = (delayMs: number) => {
    if (stateResetTimer !== undefined) clearTimeout(stateResetTimer);
    stateResetTimer = setTimeout(() => {
      if (!disposed) setButtonRunState(null);
    }, delayMs);
  };

  const handleTrigger = async () => {
    // Sequential forms without a workflow advance locally (no server round trip needed).
    if (!effective().workflowId && props.btn.sequenceConfig?.hideOnSubmit) {
      props.onSubmitSuccess?.(props.formState[props.btn.id] || {}, { success: true, localOnly: true });
      return;
    }
    const res = (await props.triggerButton(props.btn, effective().workflowId)) as any;
    if (disposed) return;
    if (res?.success) {
      props.onSubmitSuccess?.(props.formState[props.btn.id] || {}, res);
      if (disposed) return;
    }
    const runId = res?.runId;

    if (runId) {
      cancelTriggerPoll?.();
      if (stateResetTimer !== undefined) clearTimeout(stateResetTimer);
      setButtonRunState("running");
      if (hasOutput()) {
        setRunOutcome({ status: "running" });
      } else {
        setRunOutcome({ status: "idle" });
      }
      cancelTriggerPoll = watchRun(
        runId,
        {
          onDone: (logs) => {
            if (disposed) return;
            setButtonRunState("success");
            scheduleStateReset(2500);
            if (hasOutput()) {
              const data = extractRunOutcome(logs);
              setRunOutcome({ status: "ready", data });
            }
          },
          onError: (errMsg) => {
            if (disposed) return;
            setButtonRunState("error");
            scheduleStateReset(3500);
            setRunOutcome({ status: "error", error: errMsg });
          },
        },
        { maxAttempts: 60, intervalMs: 500 }
      );
    }
  };

  const effectiveButtonState = (): WidgetExecutionState =>
    buttonRunState() ?? props.executing[props.btn.id] ?? "idle";

  const activeResponseOutcome = (): WidgetResponseOutcome => {
    if (runOutcome().status !== "idle") {
      return runOutcome();
    }
    if (outcome().status === "ready" && outcome().data !== undefined) {
      return { status: "ready", data: outcome().data };
    }
    if (outcome().status === "loading" && (props.btn.conditionRules?.length || 0) > 0) {
      return { status: "running" };
    }
    if (outcome().status === "error") {
      return { status: "error", error: outcome().error };
    }
    return { status: "idle" };
  };

  return (
    <>
      <DashboardButtonFormWidget
        btn={props.btn}
        effective={effective()}
        state={effectiveButtonState()}
        formState={props.formState}
        updateForm={props.updateForm}
        onTrigger={handleTrigger}
        responseOutcome={activeResponseOutcome()}
      />
      <Show when={!hasOutput() && runOutcome().status === "error" && runOutcome().error}>
        <div class="mt-2 rounded-lg border border-red-500/30 bg-red-950/40 px-2.5 py-1.5 text-xs text-red-300 break-words">
          {runOutcome().error}
        </div>
      </Show>
    </>
  );
}
