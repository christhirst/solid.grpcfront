import { createSignal } from "solid-js";

export interface WorkflowNavActions {
  workflowName: () => string;
  isRunning: () => boolean;
  isSaving: () => boolean;
  onRun: () => void;
}

const [workflowNavActions, setWorkflowNavActions] =
  createSignal<WorkflowNavActions | null>(null);

export { workflowNavActions, setWorkflowNavActions };
