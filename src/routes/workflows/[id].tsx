import { getStepCategory, isDualRoleStepType, isExternalStepType, type StepCategory, type StepVariable, isOAuthProvider } from "~/lib/stepCategories";
import { collectLoopBodyStepIds, extractItemFields, getDownstreamStepIds, resolveInputArray } from "~/lib/dataTransformer";
import { setWorkflowNavActions } from "~/lib/workflowHeaderActions";
import { notifyListChanged } from "~/lib/useAutoRefresh";
import { clientOnly } from "@solidjs/start";
import GrpcMethodPicker, { type ReflectionResult } from "~/components/workflow/GrpcMethodPicker";
import S3FilePicker from "~/components/workflow/S3FilePicker";
import TransformStepEditor from "~/components/workflow/TransformStepEditor";
import LoopStepEditor from "~/components/workflow/LoopStepEditor";
import JoinStepEditor from "~/components/workflow/JoinStepEditor";
import TimerStepEditor from "~/components/workflow/TimerStepEditor";
import AuthStepEditor from "~/components/workflow/AuthStepEditor";
import WebhookConfigPanel from "~/components/workflow/WebhookConfigPanel";
import { analyzeWorkflowGraphTopology, getStepVisualTheme, summarizeStepForNode } from "~/lib/workflowGraphVisuals";
import { type GraphOrientation } from "~/lib/workflowGraphLayout";
import { createDefaultWebhookConfig, type WorkflowWebhookConfig } from "~/lib/workflowWebhooks";
import { TabsList, TabsTrigger } from "~/components/ui/tabs";

const ReteWorkflowEditor = clientOnly(() => import("~/components/workflow/ReteWorkflowEditor"));
import { batch, createSignal, createEffect, on, untrack, onMount, onCleanup, For, Show, createMemo, Index, useTransition, lazy, Suspense } from "solid-js";
import { createClientResource } from "~/lib/clientResource";
import {
  extractFormVariables,
  checkWorkflowConfiguredInDashboards,
  collectWorkflowDownstreamVariables,
  detectStepVariables,
  getWorkflowDashboardUsage,
  hasNonEmptyDefault,
  type VariableConfigStatus,
} from "~/lib/workflowVariableChecker";
import { FORM_VALIDATOR_OPTIONS, formatValidatorBadge, type FormValidatorType } from "~/lib/formValidator";
import { collectFieldNames, type FieldInfo } from "~/lib/dashboard/chartSeries";
import { executeTextTransform, type TextTransformOperation, type TextTransformOpType } from "~/lib/textProcessor";
import { isVaultSecretRef } from "~/lib/vaultRef";


import { createStore, reconcile, produce } from "solid-js/store";
import { isServer } from "solid-js/web";
import { useParams, useNavigate } from "@solidjs/router";
import { parseProtoContent, generateSkeleton, ParsedProto } from "~/lib/protoParser";
import { ResourceTagEditor } from "~/components/ResourceTagEditor";
import { ActionMessageBanner, type ActionMessage } from "~/components/ui/ActionMessageBanner";
import { DashTable } from "~/components/dashboard/widgets/DashTable";

const DashChart = lazy(() => import("~/components/dashboard/widgets/DashChart"));
const DashTimeline = lazy(() => import("~/components/dashboard/widgets/DashTimeline"));
const InfographicWidget = lazy(() => import("~/components/dashboard/InfographicWidget"));

// Safe dot-path getter to avoid CJS interop issues in Vite prod builds
function get(obj: any, path: string | string[], defValue?: any) {
  if (!path) return obj;
  const pathArray = Array.isArray(path) ? path : path.match(/([^[.\]])+/g);
  const result = pathArray?.reduce((prevObj, key) => prevObj && prevObj[key], obj);
  return result === undefined ? defValue : result;
}

const DATA_SOURCE_STEP_TYPES = new Set(["grpc", "rest", "database", "s3", "oauth_token", "authz", "approval", "transform", "text_transform", "loop", "join", "timer"]);

function isDataSourceStep(step: any) {
  return !!step && (!step.type || DATA_SOURCE_STEP_TYPES.has(step.type));
}

function stepResponseTemplate(step: any) {
  return `{{ steps.${step.id}.response }}`;
}

function SourceStepSelect(props: { steps: any[]; currentIndex: number; value: string; onChange: (val: string) => void }) {
  const sourceSteps = createMemo(() => {
    return props.steps.slice(0, props.currentIndex).filter(isDataSourceStep);
  });

  return (
    <select
      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-orange-300 font-mono focus:border-orange-500 focus:outline-none mb-3"
      value={props.value}
      onChange={(e) => props.onChange(e.currentTarget.value)}
    >
      <option value="">Select a source step…</option>
      <For each={sourceSteps()}>
        {(s) => (
          <option value={stepResponseTemplate(s)}>
            {s.type === "rest" ? "🌐" : s.type === "database" ? "🛢️" : s.type === "s3" ? "🪣" : "⚡"} {s.id}{s.type === "rest" ? ` (${s.restUrl || "REST"})` : s.type === "s3" ? ` (s3://${s.s3Bucket || "bucket"})` : (s.methodName ? ` (${s.methodName})` : "")}
          </option>
        )}
      </For>
    </select>
  );
}

export default function WorkflowBuilder() {
  const params = useParams();
  const navigate = useNavigate();
  const isNew = () => params.id === "new";

  // Form state
  const [name, setName] = createSignal("New Workflow");
  const [tags, setTags] = createSignal<string[]>([]);
  const [direction, setDirection] = createSignal<"read" | "write">("read");
  const [graphData, setGraphData] = createSignal<any>(null);
  const [selectedStepId, setSelectedStepId] = createSignal<string | null>(null);
  const [inspectorMode, setInspectorMode] = createSignal<"step" | "inputs">("step");
  const [activeStepTab, setActiveStepTab] = createSignal<"config" | "variables" | "output">("config");
  const [activeInputsTab, setActiveInputsTab] = createSignal<"variables" | "webhook" | "stream">("variables");
  const [splitPercent, setSplitPercent] = createSignal<number>(44);
  const [isDraggingSplit, setIsDraggingSplit] = createSignal(false);
  const [graphOrientation, setGraphOrientation] = createSignal<GraphOrientation>("vertical");
  const [mobilePane, setMobilePane] = createSignal<"graph" | "inspector">("graph");
  const [isDesktopViewport, setIsDesktopViewport] = createSignal(true);
  const [protoContent, setProtoContent] = createSignal("");
  let splitContainerRef!: HTMLDivElement;

  const handleOrientationChange = (next: GraphOrientation) => {
    setGraphOrientation(next);
    if (!isServer) {
      try {
        localStorage.setItem("solidflow.workflow.graphOrientation", next);
      } catch {}
    }
  };

  const selectStep = (stepId: string, tab?: "config" | "variables" | "output", openMobileInspector = false) => {
    batch(() => {
      setSelectedStepId(stepId);
      setInspectorMode("step");
      if (tab) setActiveStepTab(tab);
      if (openMobileInspector) setMobilePane("inspector");
    });
  };

  const selectFlowInputs = (tab: "variables" | "webhook" | "stream" = "variables") => {
    batch(() => {
      setInspectorMode("inputs");
      setActiveInputsTab(tab);
      setMobilePane("inspector");
    });
  };

  const startSplitResize = (e: PointerEvent) => {
    if (isServer || !splitContainerRef) return;
    e.preventDefault();
    setIsDraggingSplit(true);
    document.body.style.userSelect = "none";

    const onMove = (moveEvt: PointerEvent) => {
      const rect = splitContainerRef.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.min(68, Math.max(28, ((moveEvt.clientX - rect.left) / rect.width) * 100));
      setSplitPercent(Math.round(pct * 10) / 10);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.userSelect = "";
      setIsDraggingSplit(false);
      try {
        localStorage.setItem("solidflow.workflow.splitRatio", String(splitPercent()));
      } catch {}
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const resetSplitRatio = () => {
    setSplitPercent(44);
    if (!isServer) {
      try {
        localStorage.setItem("solidflow.workflow.splitRatio", "44");
      } catch {}
    }
  };
  
  // Track active input for inserting variables
  const [hasActiveInput, setHasActiveInput] = createSignal(false);
  const [activeInput, setActiveInput] = createSignal<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const [, startTransition] = useTransition();

  onMount(() => {
    if (isServer) return;

    // Hydrate split-pane preferences client-side to avoid SSR mismatch
    try {
      const savedRatio = parseFloat(localStorage.getItem("solidflow.workflow.splitRatio") || "");
      if (Number.isFinite(savedRatio) && savedRatio >= 28 && savedRatio <= 68) {
        setSplitPercent(savedRatio);
      }
      const savedOrient = localStorage.getItem("solidflow.workflow.graphOrientation");
      if (savedOrient === "vertical" || savedOrient === "horizontal") {
        setGraphOrientation(savedOrient);
      }
    } catch {}

    const mq = window.matchMedia("(min-width: 1024px)");
    setIsDesktopViewport(mq.matches);
    const onMqChange = (ev: MediaQueryListEvent) => setIsDesktopViewport(ev.matches);
    mq.addEventListener?.("change", onMqChange);
    onCleanup(() => mq.removeEventListener?.("change", onMqChange));
    
    // Fallback: If createResource didn't load during SSR properly, fetch only if missing
    if (!savedProtos() || savedProtos()?.length === 0) refetchProtos();
    if (!isNew() && !workflow()) refetchWorkflow();
    if (!connections() || connections()?.length === 0) refetchConnections();
    if (!dashboards() || dashboards()?.length === 0) refetchDashboards();
    if (!savedCas() || savedCas()?.length === 0) refetchCas();

    const handleConnectionsRefresh = (e?: Event) => {
      // Ignore save events originating from this workflow editor
      if ((e as CustomEvent)?.detail?.source === "workflow-save") return;
      startTransition(() => {
        refetchConnections();
        refetchDashboards();
        refetchCas();
        refetchProtos();
      });
    };
    window.addEventListener("user-groups-changed", handleConnectionsRefresh);
    window.addEventListener("focus", handleConnectionsRefresh);
    setWorkflowNavActions({
      workflowName: name,
      isRunning,
      isSaving,
      onRun: runWorkflowWithoutSaving,
    });
    onCleanup(() => {
      window.removeEventListener("user-groups-changed", handleConnectionsRefresh);
      window.removeEventListener("focus", handleConnectionsRefresh);
      setWorkflowNavActions(null);
    });

    document.addEventListener('focusin', (e) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) {
        setHasActiveInput(true);
        setActiveInput(t as any);
      }
    });
    document.addEventListener('focusout', () => {
      // Small timeout to allow mousedown to preventDefault before clearing
      setTimeout(() => {
        if (document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
          setHasActiveInput(false);
          setActiveInput(null);
        }
      }, 50);
    });
  });

  const insertVariable = () => {
    const input = activeInput();
    if (!input) return;
    const varName = prompt("Enter variable name (e.g. sales or dashboard_form.sales):");
    if (!varName) return;

    const start = input.selectionStart || 0;
    const end = input.selectionEnd || 0;
    const val = input.value;
    
    let injection = `{{ dashboard_form.${varName} }}`;
    if (varName.startsWith("form.") || varName.startsWith("dashboard_form.")) {
      injection = `{{ ${varName} }}`;
    }
    
    const newVal = val.substring(0, start) + injection + val.substring(end);
    
    input.value = newVal;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    
    const cursor = start + injection.length;
    input.setSelectionRange(cursor, cursor);
    input.focus();
  };

  const insertTextAtCursor = (injection: string) => {
    const input = activeInput();
    if (!input) return false;
    const start = input.selectionStart || 0;
    const end = input.selectionEnd || 0;
    const val = input.value;
    const newVal = val.substring(0, start) + injection + val.substring(end);
    input.value = newVal;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const cursor = start + injection.length;
    input.setSelectionRange(cursor, cursor);
    input.focus();
    return true;
  };
  
  // Fetch dashboards for checking variable configuration status
  const [dashboards, { refetch: refetchDashboards }] = createClientResource(
    () => (isServer ? false : true),
    async (shouldFetch) => {
      if (!shouldFetch) return [];
      try {
        const res = await fetch("/api/dashboards", { credentials: "include" });
        const json = await res.json();
        return json.success ? json.data : [];
      } catch {
        return [];
      }
    },
    { initialValue: [] }
  );

  // Fetch saved CAs from Registry
  const [savedCas, { refetch: refetchCas }] = createClientResource(
    () => (isServer ? false : true),
    async (shouldFetch) => {
      if (!shouldFetch) return [];
      try {
        const res = await fetch("/api/cas", { credentials: "include" });
        const json = await res.json();
        return json.success ? json.data : [];
      } catch {
        return [];
      }
    },
    { initialValue: [] }
  );

  // Fetch saved protos from Registry
  const [savedProtos, { refetch: refetchProtos }] = createClientResource(
    () => (isServer ? false : true),
    async (shouldFetch) => {
      if (!shouldFetch) return [];
      try {
        const res = await fetch("/api/protos", { credentials: "include" });
        const json = await res.json();
        return json.success ? json.data : [];
      } catch {
        return [];
      }
    },
    { initialValue: [] }
  );

  const ACCEPT_ALL_CA = "__accept_all__";
  const [serverAddress, setServerAddress] = createSignal("localhost:50051");
  const [schedule, setSchedule] = createSignal("");
  const [protoId, setProtoId] = createSignal("");
  const [caId, setCaId] = createSignal("");
  const useTls = () => caId() !== "";
  const [authType, setAuthType] = createSignal<"grpc" | "rest" | "static">("grpc");
  const [authService, setAuthService] = createSignal("");
  const [authMethod, setAuthMethod] = createSignal("");
  const [authRequestTemplate, setAuthRequestTemplate] = createSignal("{}");
  
  const [authUrl, setAuthUrl] = createSignal("");
  const [authRestMethod, setAuthRestMethod] = createSignal("POST");
  const [authScheme, setAuthScheme] = createSignal<"basic" | "bearer" | "none">("basic");
  const [authUsername, setAuthUsername] = createSignal("");
  const [authPassword, setAuthPassword] = createSignal("");
  const [bearerToken, setBearerToken] = createSignal("");
  const [authRestBody, setAuthRestBody] = createSignal("{}");

  const [authTokenPath, setAuthTokenPath] = createSignal("accessToken");
  const [authTestResult, setAuthTestResult] = createSignal<{ success: boolean; token?: string; error?: string } | null>(null);
  const [isTestingAuth, setIsTestingAuth] = createSignal(false);
  const [steps, setSteps] = createStore<any[]>([]);
  const [workflowVariables, setWorkflowVariables] = createStore<StepVariable[]>([]);
  const [showAddWorkflowVar, setShowAddWorkflowVar] = createSignal(false);
  const [newWorkflowVarName, setNewWorkflowVarName] = createSignal("");
  const [newWorkflowVarDefault, setNewWorkflowVarDefault] = createSignal("");
  const [draggedStepIndex, setDraggedStepIndex] = createSignal<number | null>(null);
  const [dragOverStepIndex, setDragOverStepIndex] = createSignal<number | null>(null);
  const [showAddStepMenu, setShowAddStepMenu] = createSignal(false);
  const [showUserVarMenu, setShowUserVarMenu] = createSignal(false);
  
  const [connectionId, setConnectionId] = createSignal<string>("");
  const [showSettings, setShowSettings] = createSignal(false);
  const [showWebhookPanel, setShowWebhookPanel] = createSignal(false);
  const [webhookConfig, setWebhookConfig] = createSignal<WorkflowWebhookConfig>(createDefaultWebhookConfig());
  const [connections, { refetch: refetchConnections }] = createClientResource(
    () => (isServer ? false : true),
    async (shouldFetch) => {
      if (!shouldFetch) return [];
      try {
        const res = await fetch("/api/connections", { credentials: "include" });
        const json = await res.json();
        return json.success ? json.data : [];
      } catch (e) {
        console.error("fetchConnections error:", e);
        return [];
      }
    },
    { initialValue: [] }
  );

  // Prefetched IDP / OAuth tokens keyed by connection ID
  const [prefetchedTokens, setPrefetchedTokens] = createSignal<
    Record<string, { loading: boolean; token?: string; error?: string; latencyMs?: number }>
  >({});

  const prefetchConnectionToken = async (connId: string, force = false) => {
    if (isServer || !connId) return;
    const cleanId = connId.replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
    if (!cleanId) return;
    const current = prefetchedTokens()[cleanId];
    if (!force && current && (current.loading || current.token)) return;

    setPrefetchedTokens((prev) => ({
      ...prev,
      [cleanId]: { loading: true },
      [connId]: { loading: true },
    }));

    try {
      const res = await fetch("/api/connections/test-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ connectionId: cleanId }),
      });
      const json = await res.json();
      const entry = json.success
        ? { loading: false, token: json.token, latencyMs: json.latencyMs }
        : { loading: false, error: json.error || "Failed to prefetch token" };
      setPrefetchedTokens((prev) => ({
        ...prev,
        [cleanId]: entry,
        [connId]: entry,
      }));
    } catch (e: any) {
      const entry = { loading: false, error: e.message || "Network error prefetching token" };
      setPrefetchedTokens((prev) => ({
        ...prev,
        [cleanId]: entry,
        [connId]: entry,
      }));
    }
  };

  const oauthConnIdsKey = createMemo(() => {
    const allConns = connections() || [];
    if (allConns.length === 0) return "";

    const usedConnIds = new Set<string>();
    const wfConn = connectionId();
    if (wfConn) {
      usedConnIds.add(wfConn);
      usedConnIds.add(wfConn.replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim());
    }
    for (const s of steps) {
      if (s?.connectionId) {
        usedConnIds.add(s.connectionId);
        usedConnIds.add(String(s.connectionId).replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim());
      }
      if (s?.authConnectionId) {
        usedConnIds.add(s.authConnectionId);
        usedConnIds.add(String(s.authConnectionId).replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim());
      }
    }

    const oauthIds: string[] = [];
    for (const c of allConns) {
      if (c && (c.authType === "oauth" || c.tokenUrl)) {
        const cleanId = String(c.id || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
        if (usedConnIds.has(c.id) || (cleanId && usedConnIds.has(cleanId))) {
          oauthIds.push(c.id);
        }
      }
    }
    return oauthIds.sort().join(",");
  });

  createEffect(
    on(oauthConnIdsKey, (key) => {
      if (isServer || !key) return;
      for (const id of key.split(",")) {
        prefetchConnectionToken(id);
      }
    })
  );

  const [availableGroups] = createClientResource(
    () => (isServer ? false : true),
    async (shouldFetch) => {
      if (!shouldFetch) return [] as string[];
      try {
        const res = await fetch("/api/user/groups", { credentials: "include" });
        const json = await res.json();
        if (!json?.success || !json?.data) return [] as string[];
        const names = new Set<string>();
        for (const name of json.data.existingGroupNames || []) {
          if (typeof name === "string" && name.trim()) names.add(name.trim());
        }
        for (const grp of json.data.groups || []) {
          if (typeof grp?.name === "string" && grp.name.trim()) names.add(grp.name.trim());
        }
        return Array.from(names).sort((a, b) => a.localeCompare(b));
      } catch {
        return [] as string[];
      }
    },
    { initialValue: [] as string[] }
  );

  // Parsed state
  // Share in-flight discovery across steps using the same connection and configuration.
  const reflectionRequests = new Map<string, Promise<ReflectionResult>>();
  const reflectedSchemas = new Map<string, ReflectionResult["data"]>();
  const discoverConnection = (id: string, refresh = false, payload?: any): Promise<ReflectionResult> => {
    const cleanId = (id || "adhoc").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim() || "adhoc";
    const cacheKey = `${cleanId}:${JSON.stringify(payload || {})}`;
    if (refresh) reflectionRequests.delete(cacheKey);
    let request = reflectionRequests.get(cacheKey);
    if (!request) {
      request = fetch(`/api/connections/${encodeURIComponent(cleanId)}/reflection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload ? JSON.stringify(payload) : undefined,
      })
        .then(res => res.json())
        .catch(error => ({ success: false, error: error.message }))
        .then((result: ReflectionResult) => {
          if (result.success && result.data) reflectedSchemas.set(cacheKey, result.data);
          return result.success ? result : { ...result, data: reflectedSchemas.get(cacheKey) };
        });
      reflectionRequests.set(cacheKey, request!);
    }
    return request!;
  };

  const [debouncedProtoContent, setDebouncedProtoContent] = createSignal("");
  createEffect(() => {
    const _currentParam = params.id; // track route switches
    const content = protoContent();
    if (isServer || !content.trim() || !untrack(debouncedProtoContent)) {
      setDebouncedProtoContent(content);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedProtoContent(content);
    }, 300);
    onCleanup(() => clearTimeout(timer));
  });

  const protoParseResult = createMemo(() => {
    const content = debouncedProtoContent();
    if (!content.trim()) {
      return { parsed: null as ParsedProto | null, error: null as string | null };
    }
    try {
      return { parsed: parseProtoContent(content), error: null as string | null };
    } catch (err: any) {
      return { parsed: null as ParsedProto | null, error: err.message || "Failed to parse .proto file" };
    }
  });
  const parsedProto = () => protoParseResult().parsed;
  const compileError = () => protoParseResult().error;

  // Execution state
  const [runId, setRunId] = createSignal<string | null>(null);
  const [runData, setRunData] = createSignal<any>(null);
  const [isRunning, setIsRunning] = createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  const [actionMessage, setActionMessage] = createSignal<{ type: "success" | "error"; text: string } | null>(null);
  const [liveStreamEvents, setLiveStreamEvents] = createStore<any[]>([]);

  let activeEventSource: EventSource | null = null;
  let activePollTimer: ReturnType<typeof setTimeout> | undefined;
  let activePollToken = 0;

  onCleanup(() => {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    activePollToken++;
    if (activePollTimer) {
      clearTimeout(activePollTimer);
      activePollTimer = undefined;
    }
  });

  const runWorkflowStreaming = async () => {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    setIsRunning(true);
    setRunData(null);
    setLiveStreamEvents(reconcile([]));
    setActionMessage(null);

    try {
      const savedId = await saveWorkflow();
      const targetId = savedId || (!isNew() ? params.id : null);
      if (!targetId || targetId === "new") {
        setIsRunning(false);
        return;
      }

      const res = await fetch(`/api/workflows/${targetId}/run`, { method: "POST" });
      const json = await res.json();

      if (json.success) {
        setRunId(json.runId);
        const es = new EventSource(`/api/workflows/runs/${json.runId}/stream`);
        activeEventSource = es;

        const appendEvent = (e: MessageEvent) => {
          try {
            const payload = JSON.parse(e.data);
            setLiveStreamEvents(
              produce((draft) => {
                draft.push(payload);
                if (draft.length > 500) {
                  draft.splice(0, draft.length - 500);
                }
              })
            );
          } catch {}
        };

        // Server emits every workflow event on "message" as well as its named type
        es.onmessage = appendEvent;

        const handleEnd = () => {
          es.close();
          if (activeEventSource === es) activeEventSource = null;
          pollRunData(json.runId);
        };

        es.addEventListener("workflow_complete", handleEnd);
        es.addEventListener("workflow_failed", handleEnd);
        es.addEventListener("approval_required", handleEnd);

        es.onerror = () => {
          es.close();
          if (activeEventSource === es) activeEventSource = null;
          // Fallback to polling so logs/status still render if the SSE proxy drops mid-run
          pollRunData(json.runId);
        };
      } else {
        setActionMessage({ type: "error", text: "Failed to start stream run: " + (json.error || `HTTP ${res.status}`) });
        setIsRunning(false);
      }
    } catch (e: any) {
      setActionMessage({ type: "error", text: "Failed to start stream run: " + (e.message || String(e)) });
      setIsRunning(false);
    }
  };


  const fetchWorkflow = async (idParam?: string | false) => {
    if (!idParam || idParam === "new") return null;
    const targetId = idParam;
    try {
      const res = await fetch(`/api/workflows/${targetId}`, { credentials: "include" });
      const json = await res.json();
      if (json.success && json.data) {
        return json.data;
      }
    } catch (e) {
      console.error("fetchWorkflow error:", e);
    }
    return null;
  };

  const [workflow, { refetch: refetchWorkflow, mutate: mutateWorkflow }] = createClientResource(
    () => (isServer ? false : params.id),
    fetchWorkflow
  );

  const cleanVarName = (raw: string) => {
    let clean = raw.trim().replace(/^\{\{\s*|\s*\}\}$/g, "").trim();
    if (clean.startsWith("form.")) clean = clean.slice(5);
    if (clean.startsWith("dashboard_form.")) clean = clean.slice(15);
    return clean.trim();
  };

  const liveWorkflowDownstreamVars = createMemo(() =>
    collectWorkflowDownstreamVariables({
      variables: workflowVariables,
      steps,
      authConfig: {
        requestTemplate: authRequestTemplate(),
        body: authRestBody(),
        url: authUrl(),
      },
    })
  );

  const graphTopology = createMemo(() => analyzeWorkflowGraphTopology(steps as any));

  const unconnectedRootCount = createMemo(() =>
    steps.filter(
      (s) =>
        (!Array.isArray(s.sourceStepIds) || s.sourceStepIds.length === 0) &&
        getStepCategory(s.type, s.category, s.sourceStepIds) !== "target"
    ).length
  );

  const workflowDashboardUsage = createMemo(() => {
    const data = workflow();
    if (!data) return { count: 0, dashboardNames: [] as string[], dashboardIds: [] as string[] };
    return getWorkflowDashboardUsage(data, dashboards() || []);
  });

  const varConfigStatus = createMemo(() => {
    const data = workflow();
    if (!data) {
      return {
        hasVariables: false,
        hasLinkedDashboard: false,
        allConfigured: true,
        reqVars: [] as string[],
        missingVars: [] as string[],
        configuredVars: [] as string[],
        varsWithStatus: [] as VariableConfigStatus[],
      };
    }
    return checkWorkflowConfiguredInDashboards(
      { ...data, steps, variables: workflowVariables },
      dashboards() || []
    );
  });

  const upsertWorkflowVariable = (rawName: string, patch: Partial<StepVariable>) => {
    const clean = cleanVarName(rawName);
    if (!clean) return;
    const idx = workflowVariables.findIndex((v) => cleanVarName(v.name) === clean);
    if (idx >= 0) {
      setWorkflowVariables(idx, (prev) => ({
        ...prev,
        ...patch,
        name: clean,
        direction: "down",
      }));
    } else {
      const detected = liveWorkflowDownstreamVars().find((v) => v.name === clean);
      const nextVar: StepVariable = {
        id: detected?.id || `wfvar_${Date.now()}_${clean.replace(/[^a-zA-Z0-9_]/g, "_")}`,
        name: clean,
        direction: "down",
        alias: detected?.alias,
        type: detected?.type || "string",
        options: detected?.options,
        required: detected?.required,
        defaultValue: detected?.defaultValue,
        optionalOnDashboard: detected?.optionalOnDashboard,
        validator: detected?.validator,
        validatorPattern: detected?.validatorPattern,
        validatorMin: detected?.validatorMin,
        validatorMax: detected?.validatorMax,
        validatorMessage: detected?.validatorMessage,
        ...patch,
      };
      setWorkflowVariables(produce((list) => list.push(nextVar)));
    }
  };

  const removeWorkflowVariable = (rawName: string) => {
    const clean = cleanVarName(rawName);
    setWorkflowVariables(
      reconcile(workflowVariables.filter((v) => cleanVarName(v.name) !== clean))
    );
  };

  const addWorkflowVariableFromForm = () => {
    const clean = cleanVarName(newWorkflowVarName());
    if (!clean) return;
    const rawDefault = newWorkflowVarDefault();
    upsertWorkflowVariable(clean, {
      ...(rawDefault !== "" ? { defaultValue: rawDefault } : {}),
    });
    setNewWorkflowVarName("");
    setNewWorkflowVarDefault("");
    setShowAddWorkflowVar(false);
  };

  // Sync resource data to local mutable state safely on the client
  createEffect(on(() => workflow(), (data) => {
    if (!data) return;
    if ((data as any).__fromSave) return;
      setName(data.name || "Untitled");
      setTags(Array.isArray(data.tags) ? data.tags : []);
      setDirection((data.direction as "read" | "write") || "read");
      setProtoId(data.protoId || "");
      setCaId(data.caId || (data.useTls ? ACCEPT_ALL_CA : ""));
      if (data.protoContent) {
        setProtoContent(data.protoContent);
      }
      setServerAddress(data.serverAddress || "localhost:50051");
      setSchedule(data.schedule || "");
      setConnectionId(data.connectionId || "");
      setWebhookConfig(
        data.webhook
          ? { ...createDefaultWebhookConfig(), ...data.webhook }
          : createDefaultWebhookConfig()
      );
      if (data.graph) {
        setGraphData(data.graph);
      }
        
      const ac = data.authConfig;
      if (ac) {
        setAuthType(ac.type || "grpc");
        if (ac.type === "static") {
          setBearerToken(ac.bearerToken || "");
        } else if (ac.type === "grpc") {
          setAuthService(ac.serviceName || "");
          setAuthMethod(ac.methodName || "");
          setAuthRequestTemplate(ac.requestTemplate || "{}");
        } else {
          setAuthUrl(ac.url || "");
          setAuthRestMethod(ac.method || "POST");
          setAuthScheme(ac.authScheme || "basic");
          setAuthUsername(ac.username || "");
          setAuthPassword(ac.password || "");
          setBearerToken(ac.bearerToken || "");
          setAuthRestBody(ac.body || "{}");
        }
        setAuthTokenPath(ac.tokenPath || "accessToken");
      }
      
      // Normalize loaded steps: Ensure every step has consistent category and legacy sequential steps have sourceStepIds
      const rawSteps = data.steps || [];
      const normalizedSteps = rawSteps.map((s: any, idx: number) => {
        let sources: string[];
        if (Array.isArray(s.sourceStepIds)) {
          sources = s.sourceStepIds;
        } else if (idx > 0 && rawSteps[idx - 1]?.id) {
          // Only auto-chain legacy workflows that predate sourceStepIds entirely
          sources = [rawSteps[idx - 1].id];
        } else {
          sources = [];
        }
        const cat = getStepCategory(s.type, s.category, sources);
        const isRestStep = s.type === "rest" || s.type === "rest_stream";
        return {
          ...s,
          dryRun: false,
          category: cat,
          sourceStepIds: sources,
          ...(isRestStep ? {
            restUrl: s.restUrl || s.url || "",
            restMethod: s.restMethod || s.method || (s.direction === "write" ? "POST" : "GET"),
            headersTemplate: s.headersTemplate || (typeof s.headers === "string" ? s.headers : s.headers ? JSON.stringify(s.headers, null, 2) : "{}"),
            requestBodyTemplate: s.requestBodyTemplate || (typeof s.body === "string" ? s.body : s.body ? JSON.stringify(s.body, null, 2) : "{}"),
          } : {}),
          columns: Array.isArray(s.columns) ? s.columns.filter((c: string) => typeof c === "string" && c.trim().length > 0) : s.columns,
        };
      });
      
      setSteps(reconcile(normalizedSteps));
      setWorkflowVariables(reconcile(Array.isArray(data.variables) ? data.variables : []));

      if (normalizedSteps.length > 0) {
        const curSel = untrack(() => selectedStepId());
        if (!curSel || !normalizedSteps.some((s: any) => s.id === curSel)) {
          setSelectedStepId(normalizedSteps[0].id);
        }
        setInspectorMode("step");
      } else {
        setSelectedStepId(null);
        setInspectorMode("inputs");
      }

      if (!isServer && !isNew() && !untrack(() => runData())) {
        const cleanId = String(data.id || params.id).replace(/[⟨⟩]/g, "").replace(/^workflow:/, "");
        fetch(`/api/workflows/${cleanId}/run?limit=1`)
          .then((res) => res.json())
          .then((json) => {
            if (json.success && Array.isArray(json.data) && json.data.length > 0 && !untrack(() => runData())) {
              setRunData(json.data[0]);
            }
          })
          .catch((err) => console.error("Error hydrating last workflow run:", err));
      }
  }));

  createEffect(() => {
    const id = protoId();
    const protos = savedProtos();
    if (id && protos) {
      const p = protos.find((x: any) => x.id === id);
      if (p) {
        setProtoContent(p.content || "");
      }
    }
  });

  const buildWorkflowPayload = (includeId = true, preserveDryRun = false) => {
    const currentIsNew = isNew();
    return {
      id: includeId && !currentIsNew ? `workflow:${params.id}` : undefined,
      name: name(),
      direction: direction(),
      protoId: protoId() || undefined,
      caId: caId() || undefined,
      serverAddress: serverAddress(),
      useTls: useTls(), // retained for backward compatibility; caId is the source of truth
      schedule: schedule(),
      connectionId: connectionId() || undefined,
      webhook: webhookConfig(),
      graph: graphData() || workflow()?.graph || undefined,
      variables: workflowVariables.map((v) => ({ ...v })),
      steps: steps.map(s => {
        const { dryRun: rawDryRun, ...restStep } = s;
        return {
          ...restStep,
          ...(preserveDryRun && rawDryRun && isExternalStepType(s.type) ? { dryRun: true } : {}),
          type: s.type || "grpc",
          columns: Array.isArray(s.columns) ? s.columns.filter((c: string) => typeof c === "string" && c.trim().length > 0) : s.columns,
        };
      }),
    };
  };

  const saveWorkflow = async (): Promise<string | null> => {
    setIsSaving(true);
    setActionMessage(null);
    try {
      const currentIsNew = isNew();
      const payload = buildWorkflowPayload(true);

      const endpoint = currentIsNew ? "/api/workflows" : `/api/workflows/${params.id}`;
      const method = currentIsNew ? "POST" : "PUT";

      const res = await fetch(endpoint, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      
      const json = await res.json();
      if (json.success) {
        mutateWorkflow((prev: any) => ({
          ...(prev || {}),
          ...payload,
          ...(json.data || {}),
          steps: payload.steps,
          graph: payload.graph,
          __fromSave: true,
        }));
        if (json.data?.webhook) {
          setWebhookConfig({ ...createDefaultWebhookConfig(), ...json.data.webhook });
        }
        window.dispatchEvent(new CustomEvent("user-groups-changed", { detail: { source: "workflow-save" } }));
        notifyListChanged("workflows");
        const rawSavedId = String(json.data?.id || params.id || "");
        const cleanId = rawSavedId.includes(":")
          ? rawSavedId.split(":").slice(1).join(":").replace(/[⟨⟩]/g, "")
          : rawSavedId.replace(/[⟨⟩]/g, "");
        if (currentIsNew && cleanId && cleanId !== "new") {
          navigate(`/workflows/${cleanId}`);
        }
        setActionMessage({ type: "success", text: "Workflow saved." });
        setTimeout(() => {
          setActionMessage((prev) => (prev?.type === "success" ? null : prev));
        }, 3000);
        return cleanId && cleanId !== "new" ? cleanId : null;
      } else {
        const errMsg = json.error || `HTTP ${res.status}`;
        setActionMessage({ type: "error", text: `Failed to save workflow: ${errMsg}` });
        return null;
      }
    } catch (e: any) {
      setActionMessage({ type: "error", text: `Failed to save workflow: ${e.message || String(e)}` });
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  const [isCloning, setIsCloning] = createSignal(false);

  const cloneCurrentWorkflow = async () => {
    if (isCloning() || isSaving() || isRunning()) return;
    setIsCloning(true);
    setActionMessage(null);
    try {
      const defaultCloneName = `${name()} (Copy)`;
      const cloneName = prompt("Enter a name for the cloned workflow:", defaultCloneName);
      if (!cloneName || !cloneName.trim()) {
        setIsCloning(false);
        return;
      }

      const payload = {
        name: cloneName.trim(),
        tags: tags(),
        direction: direction(),
        protoId: protoId() || undefined,
        caId: caId() || undefined,
        serverAddress: serverAddress(),
        useTls: useTls(),
        schedule: schedule(),
        connectionId: connectionId() || undefined,
        graph: graphData() || workflow()?.graph || undefined,
        steps: steps.map(s => ({
          ...s,
          type: s.type || "grpc",
          columns: Array.isArray(s.columns) ? s.columns.filter((c: string) => typeof c === "string" && c.trim().length > 0) : s.columns,
        })),
      };

      const res = await fetch("/api/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const json = await res.json();
      if (json.success && json.data) {
        window.dispatchEvent(new CustomEvent("user-groups-changed", { detail: { source: "workflow-save" } }));
        notifyListChanged("workflows");
        const rawSavedId = String(json.data?.id || "");
        const cleanId = rawSavedId.includes(":")
          ? rawSavedId.split(":").slice(1).join(":").replace(/[⟨⟩]/g, "")
          : rawSavedId.replace(/[⟨⟩]/g, "");
        if (cleanId) {
          navigate(`/workflows/${cleanId}`);
        }
      } else {
        const errMsg = json.error || `HTTP ${res.status}`;
        setActionMessage({ type: "error", text: `Failed to clone workflow: ${errMsg}` });
      }
    } catch (e: any) {
      setActionMessage({ type: "error", text: `Failed to clone workflow: ${e.message || String(e)}` });
    } finally {
      setIsCloning(false);
    }
  };

  const selectedStepIndex = createMemo(() => {
    const sel = selectedStepId();
    if (!sel) return -1;
    return steps.findIndex((s: any) => s.id === sel);
  });

  const selectedStepList = createMemo(() => {
    const idx = selectedStepIndex();
    return idx >= 0 && steps[idx] ? [steps[idx]] : [];
  });

  const addStep = (type: string = "grpc", explicitCategory?: StepCategory, connectFromStepId?: string): string => {
    const cat =
      connectFromStepId && isDualRoleStepType(type)
        ? "transform"
        : explicitCategory || getStepCategory(type, undefined, connectFromStepId ? [connectFromStepId] : undefined);
    const previousSource = steps.filter(s => getStepCategory(s.type, s.category, s.sourceStepIds) !== "target").slice(-1)[0];
    const sourceIds = connectFromStepId
      ? [connectFromStepId]
      : cat !== "source" && previousSource
        ? [previousSource.id]
        : [];
    const newStep: any = {
      id: `step_${Math.random().toString(36).substr(2, 9)}`,
      type: type,
      category: cat,
      serviceName: parsedProto()?.services[0]?.fullName || "",
      methodName: parsedProto()?.services[0]?.methods[0]?.name || "",
      requestBodyTemplate: type === "database" ? "" : "{}",
      headersTemplate: "{}",
      serverAddress: "",
      caId: caId(),
      dataPath: "", xKey: "", yKey: "",
      transformExpression: "$",
      transformType: "jsonata",
      ...(type === "transform"
        ? {
            transformMode: "visual" as const,
            transformFilterLogic: "all" as const,
            transformFilters: [],
            transformFieldEdits: [],
            transformOutputMode: "array" as const,
          }
        : {}),
      ...(type === "loop"
        ? {
            loopItemsPath: "",
            loopItemVar: "item",
            loopOnError: "stop" as const,
            loopConcurrency: 1,
            loopMaxIterations: 100,
            loopOnLimit: "error" as const,
            loopDelayMs: 0,
          }
        : {}),
      ...(type === "join"
        ? {
            mergeStrategy: "keyed" as const,
            joinMode: "left" as const,
            joinBranchAliases: {},
            joinSkipFailure: false,
          }
        : {}),
      ...(type === "timer"
        ? {
            timerDuration: 5,
            timerUnit: "s" as const,
            timerPassThrough: true,
          }
        : {}),
      textInputPath: "",
      textPipelineMode: "pipeline",
      textPipelineCommand: `sed 's/\\\\n/\\n/g; s/["[],]//g' | grep -v '^[[:space:]]*$'`,
      textOperations: [],
      textOutputFormat: "string",
      sourceStepIds: sourceIds,
    };

    // Defaults for visualization steps
    if (type === "table" || type === "chart") {
       newStep.requestBodyTemplate = previousSource ? stepResponseTemplate(previousSource) : "";
    }
    if (type === "chart") {
       newStep.chartType = "bar";
    }
    if (type === "infographic") {
       newStep.infographicTemplate = "list-row-simple-horizontal-arrow";
       newStep.infographicSyntax = `infographic list-row-simple-horizontal-arrow\ndata\n  title Workflow Diagram\n  lists\n    - label Step 1\n      desc Start\n    - label Step 2\n      desc Process\n    - label Step 3\n      desc Result`;
    }

    if (type === "database") {
       newStep.requestBodyTemplate = "";
       const conn = (connections() || []).find((c: any) => c.type === "surrealdb");
       newStep.connectionMode = conn ? "saved" : "custom";
       if (conn) newStep.connectionId = conn.id;
    } else if (type === "grpc") {
       const conn = (connections() || []).find((c: any) => c.type === "grpc");
       newStep.connectionMode = conn ? "saved" : "custom";
       if (conn) {
         newStep.connectionId = conn.id;
         newStep.serviceName = "";
         newStep.methodName = "";
       }
    } else if (type === "rest") {
       const conn = (connections() || []).find((c: any) => c.type === "http");
       newStep.connectionMode = conn ? "saved" : "custom";
       if (conn) newStep.connectionId = conn.id;
    } else if (type === "s3") {
       const conn = (connections() || []).find((c: any) => c.type === "s3");
       newStep.connectionMode = conn ? "saved" : "custom";
       if (conn) newStep.connectionId = conn.id;
       newStep.s3OutputFormat = "uri";
       newStep.s3SelectedKeys = [];
    } else if (type === "oauth_token") {
       const allConns = connections() || [];
       const conn =
         allConns.find((c: any) => c.type === "oauth") ||
         allConns.find((c: any) => isOAuthProvider(c));
       newStep.connectionMode = conn ? "saved" : "custom";
       if (conn) {
         newStep.authConnectionId = conn.id;
         newStep.connectionId = conn.id;
       }
       const existingAuthCount = steps.filter((s: any) => s.type === "oauth_token").length;
       newStep.tokenOutputVar = existingAuthCount === 0 ? "auth_token" : `auth_token_${existingAuthCount + 1}`;
    } else if (type === "authz") {
       const conn = (connections() || []).find((c: any) => c.type === "grpc" || c.type === "http");
       newStep.connectionMode = conn ? "saved" : "custom";
       if (conn) newStep.connectionId = conn.id;
       newStep.authzProvider = conn?.type === "http" ? "authzen_rest" : "authzen_grpc";
       newStep.authzOnDeny = "enforce";
       newStep.authzSpaceId = "default";
       newStep.authzSubjectType = "user";
       newStep.authzSubjectId = "{{ $user.username }}";
       newStep.authzSubjectProperties = JSON.stringify(
         {
           oidc_claims: "{{ $user.oidc.claims }}",
           userdata: "{{ $user.userdata }}",
           roles: "{{ $user.userdata.groups }}",
           platform_role: "{{ $user.userdata.platformRole }}",
         },
         null,
         2
       );
       newStep.authzActionName = "access";
       newStep.authzActionProperties = "{}";
       newStep.authzResourceType = "workflow";
       newStep.authzResourceId = "default";
       newStep.authzResourceProperties = "{}";
       newStep.authzContext = "{}";
    } else if (type === "approval") {
       newStep.approvalGroup = availableGroups()?.[0] || "";
       newStep.approvalTitle = "";
       newStep.approvalMessage = "";
       newStep.approvalDisallowSelf = false;
       newStep.approvalTimeoutMinutes = undefined;
    }

    setSteps(produce((s: any[]) => s.push(newStep)));
    setShowAddStepMenu(false);
    selectStep(newStep.id, "config", true);
    return newStep.id;
  };

  const updateStep = (index: number, key: string, value: any) => {
    if (index < 0 || !steps[index]) return;
    if (key === "id") {
      const oldId = steps[index].id;
      batch(() => {
        setSteps(index, "id", value);
        if (oldId && selectedStepId() === oldId) {
          setSelectedStepId(value);
        }
        if (oldId && value && oldId !== value) {
          setSteps(
            produce((draft: any[]) => {
              for (const s of draft) {
                if (Array.isArray(s.sourceStepIds) && s.sourceStepIds.includes(oldId)) {
                  s.sourceStepIds = s.sourceStepIds.map((id: string) => (id === oldId ? value : id));
                }
              }
            })
          );
        }
      });
      return;
    }
    if (
      key === "connectionId" &&
      value &&
      steps[index].connectionId &&
      value !== steps[index].connectionId &&
      (!steps[index].type || steps[index].type === "grpc" || steps[index].type === "grpc_stream")
    ) {
      setSteps(index, { serviceName: "", methodName: "", grpcDescriptorSet: undefined, grpcSchemaConnectionId: undefined, grpcParsedProto: undefined, grpcProtoId: undefined, protoContent: undefined });
    }
    setSteps(index, key, value);
    
    // Auto skeleton generation if method changes
    if (key === "methodName" && parsedProto()) {
      const step = steps[index];
      const service = parsedProto()?.services.find((s) => s.fullName === step.serviceName);
      const method = service?.methods.find((m) => m.name === value);
      if (method) {
        const skeleton = generateSkeleton(parsedProto()!.messageTypes, method.requestType);
        setSteps(index, "requestBodyTemplate", JSON.stringify(skeleton, null, 2));
      }
    }
  };

  const moveStep = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= steps.length ||
      toIndex >= steps.length
    ) {
      return;
    }
    setSteps(
      produce((draft: any[]) => {
        const [moved] = draft.splice(fromIndex, 1);
        draft.splice(toIndex, 0, moved);
      })
    );
  };

  const removeStep = (index: number) => {
    const target = steps[index];
    if (!target) return;
    const targetId = target.id;
    const fallbackId = steps[index + 1]?.id || steps[index - 1]?.id || null;
    batch(() => {
      setSteps(
        produce((draft: any[]) => {
          draft.splice(index, 1);
          for (const s of draft) {
            if (Array.isArray(s.sourceStepIds) && s.sourceStepIds.includes(targetId)) {
              s.sourceStepIds = s.sourceStepIds.filter((id: string) => id !== targetId);
            }
          }
        })
      );
      if (selectedStepId() === targetId) {
        setSelectedStepId(fallbackId);
        if (!fallbackId) {
          setInspectorMode("inputs");
        }
      }
    });
  };

  const syncStepsFromGraph = (newSteps: any[]) => {
    setSteps(
      produce((draft: any[]) => {
        const incomingById = new Map<string, any>();
        for (const ns of newSteps) {
          if (ns?.id) incomingById.set(ns.id, ns);
        }

        // 1. Remove deleted steps in reverse order to preserve proxy identity of remaining steps
        for (let i = draft.length - 1; i >= 0; i--) {
          if (!incomingById.has(draft[i].id)) {
            draft.splice(i, 1);
          }
        }

        const existingIds = new Set(draft.map((s) => s.id));

        // 2. Update only changed topology properties on existing steps
        for (const s of draft) {
          const incoming = incomingById.get(s.id);
          if (!incoming) continue;
          if (s.category !== incoming.category) {
            s.category = incoming.category;
          }
          const prevSources = s.sourceStepIds || [];
          const nextSources = incoming.sourceStepIds || [];
          if (
            prevSources.length !== nextSources.length ||
            prevSources.some((id: string, idx: number) => id !== nextSources[idx])
          ) {
            s.sourceStepIds = [...nextSources];
          }
        }

        // 3. Append any newly added steps from the graph canvas
        for (const ns of newSteps) {
          if (ns?.id && !existingIds.has(ns.id)) {
            draft.push(ns);
          }
        }
      })
    );
    const curSel = selectedStepId();
    if (curSel && !steps.some((s: any) => s.id === curSel)) {
      const nextSel = steps[0]?.id || null;
      setSelectedStepId(nextSel);
      if (!nextSel) setInspectorMode("inputs");
    }
  };

  const runWorkflow = async () => {
    setIsRunning(true);
    setRunData(null);
    setActionMessage(null);

    try {
      // 1. Save it first and obtain the target workflow ID
      const savedId = await saveWorkflow();
      const targetId = savedId || (!isNew() ? params.id : null);
      if (!targetId || targetId === "new") {
        setIsRunning(false);
        return;
      }

      // 2. Trigger run (honor any active session Dry Run toggles via workflowDraft without persisting dryRun)
      const hasActiveDryRun = steps.some((s) => Boolean(s.dryRun && isExternalStepType(s.type)));
      const res = hasActiveDryRun
        ? await fetch(`/api/workflows/${targetId}/run`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workflowDraft: buildWorkflowPayload(false, true) }),
          })
        : await fetch(`/api/workflows/${targetId}/run`, { method: "POST" });
      const json = await res.json();

      if (json.success) {
        setRunId(json.runId);
        pollRunData(json.runId);
      } else {
        setActionMessage({ type: "error", text: "Failed to start run: " + (json.error || `HTTP ${res.status}`) });
        setIsRunning(false);
      }
    } catch (e: any) {
      setActionMessage({ type: "error", text: "Failed to start run: " + (e.message || String(e)) });
      setIsRunning(false);
    }
  };

  const runWorkflowWithoutSaving = async () => {
    if (isRunning() || isSaving()) return;
    setIsRunning(true);
    setRunData(null);
    setActionMessage(null);

    try {
      const targetId = isNew() ? "new" : params.id;
      const res = await fetch(`/api/workflows/${targetId}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflowDraft: buildWorkflowPayload(false, true) }),
      });
      const json = await res.json();

      if (json.success) {
        setRunId(json.runId);
        pollRunData(json.runId);
      } else {
        setActionMessage({ type: "error", text: "Failed to start run: " + (json.error || `HTTP ${res.status}`) });
        setIsRunning(false);
      }
    } catch (e: any) {
      setActionMessage({ type: "error", text: "Failed to start run: " + (e.message || String(e)) });
      setIsRunning(false);
    }
  };

  const testAuth = async () => {
    setIsTestingAuth(true);
    setAuthTestResult(null);
    try {
      if (authType() === "grpc") {
        const res = await fetch("/api/grpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            protoContent: protoContent(),
            serverAddress: serverAddress(),
            useTls: useTls(),
            caCert: savedCas()?.find((ca: any) => ca.id === caId())?.content,
            acceptInvalidCert: caId() === ACCEPT_ALL_CA,
            serviceName: authService(),
            methodName: authMethod(),
            requestBody: JSON.parse(authRequestTemplate()),
          }),
        });
        const json = await res.json();
        if (json.success) {
          const token = json.data ? (get(json.data, authTokenPath()) || "Not found at path") : "No data";
          setAuthTestResult({ success: true, token: String(token) });
        } else {
          setAuthTestResult({ success: false, error: json.error });
        }
      } else if (authType() === "rest") {
        // REST Auth Test
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (authScheme() === "basic" && (authUsername() || authPassword())) {
          const b64 = btoa(`${authUsername()}:${authPassword()}`);
          headers["Authorization"] = `Basic ${b64}`;
        } else if (authScheme() === "bearer" && bearerToken()) {
          headers["Authorization"] = `Bearer ${bearerToken()}`;
        } else if (!authScheme() && (authUsername() || authPassword())) {
          const b64 = btoa(`${authUsername()}:${authPassword()}`);
          headers["Authorization"] = `Basic ${b64}`;
        }
        
        const res = await fetch(authUrl(), {
          method: authRestMethod(),
          headers,
          body: authRestMethod() !== "GET" ? authRestBody() : undefined
        });
        
        if (!res.ok) {
          const text = await res.text();
          setAuthTestResult({ success: false, error: `HTTP ${res.status}: ${text}` });
          return;
        }
        
        const json = await res.json();
        const token = get(json, authTokenPath()) || "Not found at path";
        setAuthTestResult({ success: true, token: String(token) });
      }
    } catch (e: any) {
      setAuthTestResult({ success: false, error: e.message });
    } finally {
      setIsTestingAuth(false);
    }
  };

  const pollRunData = async (id: string) => {
    const rawId = id.includes(":") ? id.split(":")[1].replace(/[⟨⟩]/g, "") : id.replace(/[⟨⟩]/g, "");
    const token = ++activePollToken;
    if (activePollTimer) {
      clearTimeout(activePollTimer);
      activePollTimer = undefined;
    }

    const maxAttempts = 120;
    let attempts = 0;

    const fetchRun = async (): Promise<boolean> => {
      if (token !== activePollToken) return true;
      try {
        const res = await fetch(`/api/workflows/runs/${rawId}`);
        if (token !== activePollToken) return true;
        const json = await res.json();
        if (token !== activePollToken) return true;
        if (json.success && json.data) {
          setRunData(json.data);
          if (
            json.data.status === "completed" ||
            json.data.status === "failed" ||
            json.data.status === "waiting_approval"
          ) {
            setIsRunning(false);
            return true;
          }
        }
      } catch (e) {
        console.error("pollRunData error:", e);
      }
      return false;
    };

    const step = async () => {
      if (token !== activePollToken) return;
      attempts++;
      const isDone = await fetchRun();
      if (isDone || token !== activePollToken) return;
      if (attempts >= maxAttempts) {
        setIsRunning(false);
        return;
      }
      activePollTimer = setTimeout(step, 1000);
    };

    await step();
  };

  return (
    <main class="w-full min-h-[calc(100dvh-4.375rem)] lg:h-[calc(100dvh-4.375rem)] flex flex-col lg:overflow-hidden bg-[#0a0a0f]">
      {/* Compact Studio Top Bar */}
      <header class="shrink-0 border-b border-[#2a2a3a] bg-[#0e0e16]/95 backdrop-blur-md px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2 z-30">
        <div class="flex flex-wrap items-center gap-2.5 min-w-0">
          <a
            href="/workflows"
            rel="external"
            class="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#2a2a3a] bg-[#141420] text-[#9ca3af] hover:text-white hover:border-[#4a4a62] transition-colors shrink-0"
            title="Back to Workflows"
            aria-label="Back to Workflows"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </a>
          <input
            class="bg-transparent text-lg font-bold tracking-tight text-white border border-transparent hover:border-[#2a2a3a] focus:border-blue-500 rounded-lg px-2 py-0.5 outline-none min-w-[140px] max-w-[260px] sm:max-w-[340px] transition-all"
            value={name()}
            onInput={(e) => setName(e.currentTarget.value)}
            placeholder="Workflow Name"
          />
          {/* Direction Toggle */}
          <div class="flex rounded-lg border border-[#2a2a3a] bg-[#0a0a10] overflow-hidden shrink-0">
            <button
              type="button"
              class={`px-2.5 py-1 text-[10.5px] font-bold transition-all ${
                direction() === "read"
                  ? "bg-blue-600 text-white shadow"
                  : "text-[#8b8b9e] hover:text-white"
              }`}
              onClick={() => setDirection("read")}
            >
              📥 Read
            </button>
            <button
              type="button"
              class={`px-2.5 py-1 text-[10.5px] font-bold transition-all ${
                direction() === "write"
                  ? "bg-amber-600 text-white shadow"
                  : "text-[#8b8b9e] hover:text-white"
              }`}
              onClick={() => setDirection("write")}
            >
              📤 Write
            </button>
          </div>
          <Show when={unconnectedRootCount() >= 2}>
            <span
              class="hidden xl:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-500/10 border border-amber-500/30 text-amber-200 shrink-0"
              title="Steps with no incoming connections run concurrently. Connect steps in the graph to run sequentially."
            >
              <span>⚡</span>
              <span>{unconnectedRootCount()} parallel roots</span>
            </span>
          </Show>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              if (hasActiveInput()) insertVariable();
            }}
            class={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition-all ${
              hasActiveInput() ? "bg-purple-600 hover:bg-purple-500 text-white shadow-md ring-1 ring-purple-400/60" : "bg-[#1a1a26] border border-[#2a2a3a] text-[#6b6b80] cursor-not-allowed"
            }`}
            title={hasActiveInput() ? "Insert {{ form.variable }} at cursor" : "Focus an input field first"}
          >
            + Form
          </button>

          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              if (hasActiveInput()) {
                insertTextAtCursor("{{ auth.access_token }}");
              }
            }}
            class={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition-all ${
              hasActiveInput()
                ? "bg-amber-600 hover:bg-amber-500 text-white shadow-md ring-1 ring-amber-400/60"
                : "bg-[#1a1a26] border border-[#2a2a3a] text-[#6b6b80] cursor-not-allowed"
            }`}
            title={hasActiveInput() ? "Insert {{ auth.access_token }} at cursor" : "Focus an input field first"}
          >
            🔑 Token
          </button>

          <div class="relative">
            <button
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                setShowUserVarMenu(!showUserVarMenu());
              }}
              class={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition-all flex items-center gap-1 ${
                hasActiveInput()
                  ? "bg-emerald-600 hover:bg-emerald-500 text-white shadow-md ring-1 ring-emerald-400/60"
                  : "bg-[#1a2420] hover:bg-[#21302a] text-emerald-300 border border-emerald-500/30"
              }`}
              title="Insert or copy current user ({{ $user.* }}) runtime variable"
            >
              <span>👤 $user</span>
              <span class="text-[9px] opacity-80">▾</span>
            </button>

            <Show when={showUserVarMenu()}>
              <div class="absolute right-0 mt-2 w-80 rounded-2xl bg-[#181824] border border-[#2a2a3a] shadow-2xl z-50 overflow-hidden py-1.5 divide-y divide-[#2a2a3a]/60">
                <div class="px-3 py-1.5">
                  <div class="text-[10px] font-bold text-emerald-400 uppercase tracking-wider">
                    👤 Current User Runtime Context ($user)
                  </div>
                  <div class="text-[10px] text-[#8b8b9e] mt-0.5">
                    {hasActiveInput() ? "Click to insert at cursor" : "Click to copy variable to clipboard"}
                  </div>
                </div>
                <div class="p-1 space-y-0.5 max-h-72 overflow-y-auto custom-scrollbar">
                  <For
                    each={[
                      { token: "{{ $user.username }}", desc: "Current username / display login" },
                      { token: "{{ $user.sub }}", desc: "OIDC Subject ID (sub)" },
                      { token: "{{ $user.email }}", desc: "User email address" },
                      { token: "{{ $user.oidc.claims }}", desc: "Full OIDC JWT claims object" },
                      { token: "{{ $user.oidc.claims.groups }}", desc: "OIDC IdP groups claim array" },
                      { token: "{{ $user.userdata }}", desc: "Full SolidFlow userdata object" },
                      { token: "{{ $user.userdata.platformRole }}", desc: "Effective role (admin/creator/user/viewer)" },
                      { token: "{{ $user.userdata.idpRole }}", desc: "Authoritative IdP role" },
                      { token: "{{ $user.userdata.groups }}", desc: "Active SolidFlow space groups array" },
                      { token: "{{ $user.userdata.activeGrants }}", desc: "Active group grants (e.g. group:write)" },
                      { token: "{{ $user.userdata.namespace }}", desc: "User personal namespace" },
                      { token: "{{ $user.userdata.capabilities }}", desc: "Platform capability booleans" },
                      { token: "{{ $user }}", desc: "Complete $user context object" },
                    ]}
                  >
                    {(item) => (
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          const inserted = insertTextAtCursor(item.token);
                          if (!inserted && !isServer && navigator?.clipboard?.writeText) {
                            navigator.clipboard.writeText(item.token);
                            setActionMessage({ type: "success", text: `Copied ${item.token} to clipboard` });
                          }
                          setShowUserVarMenu(false);
                        }}
                        class="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-[#222234] transition-colors flex flex-col gap-0.5"
                      >
                        <span class="text-xs font-mono font-bold text-emerald-300">{item.token}</span>
                        <span class="text-[10px] text-[#8b8b9e]">{item.desc}</span>
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>
          </div>

          <div class="hidden sm:block w-px h-5 bg-[#2a2a3a] mx-0.5" />

          <button
            type="button"
            onClick={() => selectFlowInputs("webhook")}
            class={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-all ${
              webhookConfig().enabled
                ? inspectorMode() === "inputs" && activeInputsTab() === "webhook"
                  ? "bg-emerald-500/25 border-emerald-400/70 text-emerald-100"
                  : "bg-emerald-500/15 border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/25"
                : inspectorMode() === "inputs" && activeInputsTab() === "webhook"
                  ? "bg-[#222234] border-indigo-400/60 text-white"
                  : "bg-[#1a1a26] border-[#2a2a3a] text-[#cbd5e1] hover:text-white hover:bg-[#222234]"
            }`}
            title={
              webhookConfig().enabled
                ? `Webhook trigger active (${(webhookConfig().mode || "async").toUpperCase()} · ${webhookConfig().authMode || "bearer_token"})`
                : "Configure HTTP Webhook trigger"
            }
          >
            <Show when={webhookConfig().enabled} fallback={<span>🔗</span>}>
              <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            </Show>
            <span>Webhook</span>
          </button>

          <button
            type="button"
            onClick={() => setShowSettings(true)}
            class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#1a1a26] border border-[#2a2a3a] text-[#cbd5e1] hover:text-white hover:bg-[#222234] transition-all flex items-center gap-1"
            title="Workflow Settings"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
            <span class="hidden md:inline">Settings</span>
          </button>

          <Show when={!isNew()}>
            <button
              type="button"
              onClick={cloneCurrentWorkflow}
              class="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#1a1a26] border border-[#2a2a3a] text-[#cbd5e1] hover:text-white hover:bg-[#222234] transition-all flex items-center gap-1 disabled:opacity-50"
              disabled={isCloning() || isSaving() || isRunning()}
              title="Clone this workflow as a new flow"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
              </svg>
              <span class="hidden md:inline">{isCloning() ? "Cloning..." : "Clone"}</span>
            </button>
          </Show>

          <button
            type="button"
            onClick={() => saveWorkflow()}
            class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#1e1e2e] border border-[#343447] text-white hover:bg-[#28283a] transition-all disabled:opacity-50"
            disabled={isSaving() || isRunning()}
          >
            {isSaving() ? "Saving..." : "Save"}
          </button>

          <button
            type="button"
            onClick={runWorkflow}
            class="px-3 py-1.5 rounded-lg text-xs font-bold bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white shadow-md shadow-blue-500/20 flex items-center gap-1.5 transition-all disabled:opacity-50"
            disabled={isRunning() || isSaving()}
          >
            <Show
              when={isRunning()}
              fallback={
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
              }
            >
              <svg class="animate-spin h-3.5 w-3.5 text-white" viewBox="0 0 24 24" fill="none">
                <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
              </svg>
            </Show>
            <span>Run</span>
          </button>

          <button
            type="button"
            onClick={runWorkflowStreaming}
            class="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-purple-600 hover:bg-purple-500 text-white shadow-md shadow-purple-500/20 flex items-center gap-1 transition-all disabled:opacity-50"
            disabled={isRunning() || isSaving()}
            title="Execute with live SSE streaming"
          >
            <span>📡</span>
            <span class="hidden sm:inline">Stream</span>
          </button>
        </div>
      </header>

      {/* Slim Conditional Status Strip */}
      <Show when={actionMessage() || runData() || liveStreamEvents.length > 0}>
        <div class="shrink-0 border-b border-[#1e1e2e] bg-[#0b0b12] px-3 sm:px-4 py-1.5 space-y-1.5 max-h-[140px] overflow-y-auto custom-scrollbar z-20">
          <ActionMessageBanner message={actionMessage()} onClose={() => setActionMessage(null)} />

          <Show when={runData()}>
            {(() => {
              const authError = (runData()?.logs || []).find((l: any) => l.stepId === "auth" && l.status === "error");
              const stepErrors = (runData()?.logs || []).filter((l: any) => l.stepId !== "auth" && l.status === "error" && l.error);
              const dryRunSteps = (runData()?.logs || []).filter((l: any) => Boolean(l.dryRun || l.meta?.dryRun));
              return (
                <div class={`rounded-lg px-3 py-1.5 border flex flex-col gap-1.5 ${
                  runData().status === "completed"
                    ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300"
                    : runData().status === "waiting_approval"
                      ? "border-amber-500/35 bg-amber-500/10 text-amber-300"
                      : runData().status === "failed"
                        ? "border-red-500/30 bg-red-500/10 text-red-300"
                        : "border-blue-500/30 bg-blue-500/10 text-blue-300"
                }`}>
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-2 text-[11px]">
                      <span class="flex h-2 w-2 relative shrink-0">
                        <span class={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
                          runData().status === "completed"
                            ? "bg-emerald-400"
                            : runData().status === "waiting_approval"
                              ? "bg-amber-400"
                              : runData().status === "failed"
                                ? "bg-red-400"
                                : "bg-blue-400"
                        }`} />
                        <span class={`relative inline-flex rounded-full h-2 w-2 ${
                          runData().status === "completed"
                            ? "bg-emerald-500"
                            : runData().status === "waiting_approval"
                              ? "bg-amber-500"
                              : runData().status === "failed"
                                ? "bg-red-500"
                                : "bg-blue-500"
                        }`} />
                      </span>
                      <span class="font-bold uppercase tracking-wider">
                        <Show
                          when={runData().status === "waiting_approval"}
                          fallback={<>Run: {runData().status}</>}
                        >
                          Waiting for Approval
                          <Show when={runData().pendingApproval?.group}>
                            {" "}({runData().pendingApproval.group})
                          </Show>
                        </Show>
                      </span>
                      <Show when={runData().status === "waiting_approval"}>
                        <a href="/approvals" rel="external" class="underline font-semibold text-amber-200 hover:text-white">
                          Approvals Inbox →
                        </a>
                      </Show>
                      <Show when={runData().endTime}>
                        <span class="text-[10px] opacity-80 font-mono">
                          {Math.max(0, new Date(runData().endTime!).getTime() - new Date(runData().startTime).getTime())}ms
                        </span>
                      </Show>
                      <Show when={dryRunSteps.length > 0}>
                        <span class="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40">
                          🧪 {dryRunSteps.length} Dry Run
                        </span>
                      </Show>
                      <Show when={authError}>
                        <span class="px-2 py-0.5 rounded bg-red-500/20 border border-red-500/35 text-red-200 font-semibold">
                          ⚠ Auth: {authError.error}
                        </span>
                      </Show>
                    </div>
                    <div class="flex items-center gap-2">
                      <Show when={liveStreamEvents.length > 0}>
                        <button
                          type="button"
                          onClick={() => selectFlowInputs("stream")}
                          class="px-2 py-0.5 rounded bg-purple-500/20 border border-purple-400/40 text-purple-200 hover:bg-purple-500/30 text-[10px] font-bold"
                        >
                          📡 Stream ({liveStreamEvents.length})
                        </button>
                      </Show>
                      <button
                        type="button"
                        onClick={() => setRunData(null)}
                        class="text-[10px] font-semibold text-[#8b8b9e] hover:text-white transition-colors"
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  <Show when={stepErrors.length > 0}>
                    <div class="flex flex-wrap gap-1.5 pt-1 border-t border-red-500/20">
                      <For each={stepErrors}>
                        {(errLog) => {
                          const stepIdx = () => steps.findIndex((s: any) => s.id === errLog.stepId);
                          const label = () => {
                            const idx = stepIdx();
                            return idx >= 0 ? `Step ${idx + 1} · ${errLog.stepId}` : errLog.stepId;
                          };
                          return (
                            <button
                              type="button"
                              onClick={() => selectStep(errLog.stepId, "output", true)}
                              title={errLog.error}
                              class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-red-950/50 hover:bg-red-900/60 border border-red-500/35 text-[10.5px] font-mono text-red-200 transition-colors cursor-pointer max-w-full"
                            >
                              <span class="font-bold shrink-0">✗ {label()}:</span>
                              <span class="truncate max-w-[260px]">{errLog.error}</span>
                              <span class="text-[9.5px] font-sans opacity-80 shrink-0">↗ Output</span>
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </div>
              );
            })()}
          </Show>

          <Show when={!runData() && liveStreamEvents.length > 0}>
            <div class="flex items-center justify-between text-xs text-purple-300 bg-purple-950/25 border border-purple-500/30 rounded-lg px-3 py-1">
              <span class="flex items-center gap-1.5 font-semibold">
                <span class="inline-block w-2 h-2 rounded-full bg-purple-400 animate-ping" />
                Live Stream Events ({liveStreamEvents.length})
              </span>
              <button
                type="button"
                onClick={() => selectFlowInputs("stream")}
                class="text-[11px] font-bold underline hover:text-white"
              >
                Open Stream Log →
              </button>
            </div>
          </Show>
        </div>
      </Show>

      {/* Mobile / Tablet Pane Switcher (< 1024px) */}
      <div class="lg:hidden shrink-0 px-3 py-2 border-b border-[#2a2a3a] bg-[#0e0e16]">
        <TabsList class="w-full">
          <TabsTrigger
            active={mobilePane() === "graph"}
            onClick={() => setMobilePane("graph")}
            class="flex-1 text-xs py-1"
          >
            🕸️ Graph ({steps.length})
          </TabsTrigger>
          <TabsTrigger
            active={mobilePane() === "inspector"}
            onClick={() => setMobilePane("inspector")}
            class="flex-1 text-xs py-1 truncate"
          >
            🛠️ {inspectorMode() === "inputs" ? "Flow Inputs" : selectedStepId() || "Inspector"}
          </TabsTrigger>
        </TabsList>
      </div>

      {/* Main Windmill-Style Split Workspace */}
      <div
        ref={splitContainerRef}
        class="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden"
      >
        {/* Left Pane: Node Graph Canvas + Pinned Flow Inputs */}
        <section
          class={`relative min-h-[540px] lg:min-h-0 lg:h-full flex flex-col shrink-0 ${
            mobilePane() === "inspector" ? "hidden lg:flex" : "flex"
          }`}
          style={isDesktopViewport() ? { width: `${splitPercent()}%` } : undefined}
        >
          <ReteWorkflowEditor
            fillHeight={true}
            steps={steps}
            graph={graphData() || workflow()?.graph}
            connections={connections() || []}
            runLogs={runData()?.logs || []}
            orientation={graphOrientation()}
            onOrientationChange={handleOrientationChange}
            onStepsChange={syncStepsFromGraph}
            onGraphChange={(g) => setGraphData(g)}
            onSelectStep={(stepId) => selectStep(stepId, undefined, true)}
            onAddStep={(type, cat, fromId) => addStep(type, cat, fromId)}
            selectedStepId={inspectorMode() === "step" ? (selectedStepId() ?? undefined) : undefined}
            isFlowInputsSelected={inspectorMode() === "inputs"}
            onSelectFlowInputs={() => selectFlowInputs("variables")}
            flowInputsCount={liveWorkflowDownstreamVars().length}
            linkedDashboardsCount={workflowDashboardUsage().count}
            webhookEnabled={webhookConfig().enabled}
            isExecuting={isRunning()}
          />
        </section>

        {/* Draggable Vertical Splitter (Desktop) */}
        <div
          class="hidden lg:block wf-split-resizer"
          data-dragging={isDraggingSplit() ? "true" : "false"}
          title="Drag to resize panes · Double-click to reset (44%)"
          onPointerDown={startSplitResize}
          onDblClick={resetSplitRatio}
        />

        {/* Right Pane: Independently Scrollable Tabbed Inspector */}
        <section
          class={`flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-[#0c0c14] ${
            mobilePane() === "graph" ? "hidden lg:flex" : "flex"
          }`}
        >
          {/* ── MODE A: Flow Inputs / Webhook / Live Stream ── */}
          <Show when={inspectorMode() === "inputs"}>
            <div class="shrink-0 border-b border-[#2a2a3a] bg-[#11111a]/95 px-4 sm:px-5 py-3 flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <span class="text-base">📥</span>
                <h2 class="text-sm font-bold text-white truncate">Flow Inputs &amp; Triggers</h2>
              </div>
              <TabsList>
                <TabsTrigger
                  active={activeInputsTab() === "variables"}
                  onClick={() => setActiveInputsTab("variables")}
                  class="text-xs px-2.5 py-1"
                >
                  <span>📦 Variables</span>
                  <span class="px-1.5 py-0.2 rounded-full bg-indigo-500/20 text-indigo-200 text-[10px]">
                    {liveWorkflowDownstreamVars().length}
                  </span>
                </TabsTrigger>
                <TabsTrigger
                  active={activeInputsTab() === "webhook"}
                  onClick={() => setActiveInputsTab("webhook")}
                  class="text-xs px-2.5 py-1"
                >
                  <Show when={webhookConfig().enabled} fallback={<span>🔗</span>}>
                    <span class="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  </Show>
                  <span>Webhook</span>
                </TabsTrigger>
                <Show when={liveStreamEvents.length > 0}>
                  <TabsTrigger
                    active={activeInputsTab() === "stream"}
                    onClick={() => setActiveInputsTab("stream")}
                    class="text-xs px-2.5 py-1"
                  >
                    <span>📡 Stream ({liveStreamEvents.length})</span>
                  </TabsTrigger>
                </Show>
              </TabsList>
            </div>

            <div class="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-4 custom-scrollbar">
              {/* Tab 1: Workflow Variables */}
              <Show when={activeInputsTab() === "variables"}>
                <div class="p-4 rounded-xl border border-indigo-500/25 bg-[#12121d]/90 flex flex-col gap-3">
                  <div class="flex items-center justify-between flex-wrap gap-2">
                    <div class="flex items-center gap-3 min-w-0">
                      <span class="text-lg">📦</span>
                      <div>
                        <div class="flex flex-wrap items-center gap-2">
                          <span class="text-xs font-bold uppercase tracking-wider text-indigo-200">
                            Workflow Variables
                          </span>
                          <Show when={liveWorkflowDownstreamVars().length > 0}>
                            <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-200 border border-indigo-500/35">
                              {liveWorkflowDownstreamVars().length}{" "}
                              {liveWorkflowDownstreamVars().length === 1 ? "Input" : "Inputs"}
                            </span>
                          </Show>
                          <Show when={workflowDashboardUsage().count > 0}>
                            <span
                              class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-300 border border-blue-500/30"
                              title={`Used in: ${workflowDashboardUsage().dashboardNames.join(", ")}`}
                            >
                              Linked in {workflowDashboardUsage().count}{" "}
                              {workflowDashboardUsage().count === 1 ? "Dashboard" : "Dashboards"}
                            </span>
                          </Show>
                        </div>
                        <div class="text-[11px] text-[#8b8b9e] mt-0.5">
                          Set test or default values once for all steps (like a simulated dashboard form). Any value submitted by a Dashboard always overwrites these defaults.
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowAddWorkflowVar((prev) => !prev)}
                      class="text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 text-indigo-200 border border-indigo-500/40 transition-colors shrink-0"
                    >
                      {showAddWorkflowVar() ? "Cancel" : "+ Add Variable"}
                    </button>
                  </div>

                  {/* Inline Add Workflow Variable Form */}
                  <Show when={showAddWorkflowVar()}>
                    <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 p-2.5 rounded-lg border border-indigo-500/30 bg-[#0b0b12]">
                      <input
                        type="text"
                        class="flex-1 bg-[#141420] border border-[#2a2a3a] rounded-lg px-2.5 py-1.5 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-indigo-400 outline-none"
                        placeholder="Variable name (e.g. space)"
                        value={newWorkflowVarName()}
                        onInput={(e) => setNewWorkflowVarName(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addWorkflowVariableFromForm();
                          }
                        }}
                      />
                      <input
                        type="text"
                        class="flex-1 bg-[#141420] border border-[#2a2a3a] rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-[#5b5b6e] focus:border-indigo-400 outline-none"
                        placeholder="Default / test value (optional)"
                        value={newWorkflowVarDefault()}
                        onInput={(e) => setNewWorkflowVarDefault(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addWorkflowVariableFromForm();
                          }
                        }}
                      />
                      <button
                        type="button"
                        onClick={addWorkflowVariableFromForm}
                        class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors shrink-0"
                      >
                        Add
                      </button>
                    </div>
                  </Show>

                  {/* Deduplicated Workflow Downstream Variables Grid */}
                  <Show when={liveWorkflowDownstreamVars().length > 0}>
                    <div class="grid grid-cols-1 xl:grid-cols-2 gap-2.5 pt-1 border-t border-indigo-500/15">
                      <For each={liveWorkflowDownstreamVars()}>
                        {(wfVar) => {
                          const isSetInAnyDash = () => varConfigStatus().configuredVars.includes(wfVar.name);
                          const selectOpts = () =>
                            (wfVar.options || "")
                              .split(",")
                              .map((o) => o.trim())
                              .filter(Boolean);
                          const tokenText = () => `{{ ${wfVar.name} }}`;

                          return (
                            <div
                              class={`p-2.5 rounded-lg border space-y-2 transition-colors ${
                                wfVar.hasDefaultValue
                                  ? "border-emerald-500/35 bg-emerald-950/15"
                                  : "border-indigo-500/25 bg-[#0d0d16]"
                              }`}
                            >
                              <div class="flex items-center justify-between gap-2">
                                <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                                  <button
                                    type="button"
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      const inserted = insertTextAtCursor(tokenText());
                                      if (!inserted && !isServer && navigator?.clipboard?.writeText) {
                                        navigator.clipboard.writeText(tokenText());
                                        setActionMessage({ type: "success", text: `Copied ${tokenText()} to clipboard` });
                                      }
                                    }}
                                    class="font-mono text-xs font-bold text-indigo-200 hover:text-white bg-indigo-500/15 hover:bg-indigo-500/30 border border-indigo-500/30 px-1.5 py-0.5 rounded truncate"
                                    title={hasActiveInput() ? "Click to insert into active field" : "Click to copy variable token"}
                                  >
                                    {tokenText()}
                                  </button>
                                  <Show
                                    when={wfVar.usedInSteps.length > 0}
                                    fallback={
                                      <span class="text-[9px] font-medium px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 border border-zinc-700">
                                        Manual
                                      </span>
                                    }
                                  >
                                    <span
                                      class="text-[9px] font-medium px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30"
                                      title={`Used in: ${wfVar.usedInSteps.map((s) => s.stepName).join(", ")}`}
                                    >
                                      {wfVar.usedInSteps.length} {wfVar.usedInSteps.length === 1 ? "step" : "steps"}
                                    </span>
                                  </Show>
                                  <Show when={wfVar.hasDefaultValue}>
                                    <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
                                      ✓ Test Value Set
                                    </span>
                                  </Show>
                                  <Show when={isSetInAnyDash()}>
                                    <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-300 border border-blue-500/30">
                                      In Dashboard
                                    </span>
                                  </Show>
                                </div>
                                <Show when={wfVar.definedOnWorkflow}>
                                  <button
                                    type="button"
                                    onClick={() => removeWorkflowVariable(wfVar.name)}
                                    class="text-[#5b5b6e] hover:text-red-400 text-xs px-1 shrink-0"
                                    title={
                                      wfVar.usedInSteps.length > 0
                                        ? "Clear workflow-level default & settings"
                                        : "Remove manual workflow variable"
                                    }
                                  >
                                    ✕
                                  </button>
                                </Show>
                              </div>

                              {/* Default / Test Value Input */}
                              <div class="flex items-center gap-2">
                                <label class="text-[10px] font-semibold text-indigo-300 shrink-0 w-20">
                                  Test / Default:
                                </label>
                                <Show
                                  when={wfVar.type === "boolean"}
                                  fallback={
                                    <Show
                                      when={wfVar.type === "select" && selectOpts().length > 0}
                                      fallback={
                                        <input
                                          type={wfVar.type === "number" ? "number" : "text"}
                                          class="flex-1 bg-[#0a0a0f] border border-indigo-500/30 rounded px-2 py-1 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-indigo-400 outline-none"
                                          placeholder="Simulate dashboard value (overridden by Dashboard)"
                                          value={
                                            wfVar.defaultValue === undefined || wfVar.defaultValue === null
                                              ? ""
                                              : Array.isArray(wfVar.defaultValue)
                                                ? wfVar.defaultValue.join(", ")
                                                : String(wfVar.defaultValue)
                                          }
                                          onInput={(e) => {
                                            const raw = e.currentTarget.value;
                                            upsertWorkflowVariable(wfVar.name, {
                                              defaultValue: raw === "" ? undefined : raw,
                                            });
                                          }}
                                        />
                                      }
                                    >
                                      <select
                                        class="flex-1 bg-[#0a0a0f] border border-indigo-500/30 rounded px-2 py-1 text-xs text-white focus:border-indigo-400 outline-none"
                                        value={wfVar.defaultValue !== undefined ? String(wfVar.defaultValue) : ""}
                                        onChange={(e) =>
                                          upsertWorkflowVariable(wfVar.name, {
                                            defaultValue: e.currentTarget.value === "" ? undefined : e.currentTarget.value,
                                          })
                                        }
                                      >
                                        <option value="">(No default)</option>
                                        <For each={selectOpts()}>{(opt) => <option value={opt}>{opt}</option>}</For>
                                      </select>
                                    </Show>
                                  }
                                >
                                  <select
                                    class="flex-1 bg-[#0a0a0f] border border-indigo-500/30 rounded px-2 py-1 text-xs text-white focus:border-indigo-400 outline-none"
                                    value={
                                      wfVar.defaultValue === true || wfVar.defaultValue === "true"
                                        ? "true"
                                        : wfVar.defaultValue === false || wfVar.defaultValue === "false"
                                          ? "false"
                                          : ""
                                    }
                                    onChange={(e) => {
                                      const val = e.currentTarget.value;
                                      upsertWorkflowVariable(wfVar.name, {
                                        defaultValue: val === "" ? undefined : val === "true",
                                      });
                                    }}
                                  >
                                    <option value="">(No default)</option>
                                    <option value="true">true</option>
                                    <option value="false">false</option>
                                  </select>
                                </Show>
                              </div>

                              {/* Shared Alias, Type & Optional-on-Dashboard Controls */}
                              <div class="flex flex-wrap items-center gap-2 text-[10px]">
                                <div class="flex items-center gap-1 flex-1 min-w-[120px]">
                                  <span class="text-[#8b8b9e] font-semibold shrink-0">Alias:</span>
                                  <input
                                    type="text"
                                    class="w-full bg-[#0a0a0f] border border-[#2a2a3a] rounded px-1.5 py-0.5 text-[11px] text-white placeholder-[#5b5b6e] focus:border-indigo-400 outline-none"
                                    placeholder="e.g. Target Space"
                                    value={wfVar.alias || ""}
                                    onInput={(e) => upsertWorkflowVariable(wfVar.name, { alias: e.currentTarget.value })}
                                  />
                                </div>
                                <div class="flex items-center gap-1">
                                  <span class="text-[#8b8b9e] font-semibold shrink-0">Type:</span>
                                  <select
                                    class="bg-[#0a0a0f] border border-[#2a2a3a] rounded px-1.5 py-0.5 text-[11px] text-white focus:border-indigo-400 outline-none"
                                    value={wfVar.type || "string"}
                                    onChange={(e) => upsertWorkflowVariable(wfVar.name, { type: e.currentTarget.value as any })}
                                  >
                                    <option value="string">String</option>
                                    <option value="password">Password (Masked)</option>
                                    <option value="number">Number</option>
                                    <option value="boolean">Boolean</option>
                                    <option value="select">Select</option>
                                    <option value="list">List</option>
                                    <option value="textarea">Textarea</option>
                                  </select>
                                </div>
                                <label
                                  class="inline-flex items-center gap-1 text-[10px] text-[#a0a0b5] cursor-pointer select-none ml-auto"
                                  title="When unchecked (default), Dashboards still turn red until a form field or data input supplies this variable. Check to allow Dashboards to rely on the workflow default without warning."
                                >
                                  <input
                                    type="checkbox"
                                    checked={Boolean(wfVar.optionalOnDashboard)}
                                    onChange={(e) =>
                                      upsertWorkflowVariable(wfVar.name, {
                                        optionalOnDashboard: e.currentTarget.checked,
                                      })
                                    }
                                    class="rounded border-[#2a2a3a] bg-[#0a0a0f] text-indigo-500 focus:ring-indigo-500"
                                  />
                                  <span>Optional on Dashboard</span>
                                </label>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </div>
              </Show>

              {/* Tab 2: Webhook Configuration */}
              <Show when={activeInputsTab() === "webhook"}>
                <WebhookConfigPanel
                  workflowId={params.id || ""}
                  isNew={isNew()}
                  config={webhookConfig()}
                  downstreamVars={liveWorkflowDownstreamVars()}
                  onChange={setWebhookConfig}
                  onSaveWorkflow={saveWorkflow}
                  onClose={() => {
                    if (steps.length > 0) {
                      selectStep(selectedStepId() || steps[0].id);
                    } else {
                      setActiveInputsTab("variables");
                    }
                  }}
                />
              </Show>

              {/* Tab 3: Live Stream Events */}
              <Show when={activeInputsTab() === "stream"}>
                <div class="rounded-xl p-4 border border-purple-500/30 bg-purple-950/20">
                  <div class="flex items-center justify-between mb-2">
                    <span class="text-xs font-bold uppercase tracking-wider text-purple-300 flex items-center gap-2">
                      <span class="inline-block w-2 h-2 rounded-full bg-purple-400 animate-ping" />
                      Live Workflow Stream Events ({liveStreamEvents.length})
                    </span>
                  </div>
                  <div class="max-h-[60vh] overflow-y-auto font-mono text-xs space-y-1 custom-scrollbar bg-[#0a0a0f] p-3 rounded-lg border border-purple-900/50">
                    <For each={liveStreamEvents}>
                      {(evt) => (
                        <div class="flex items-start gap-2 border-b border-[#1e1e2e] pb-1 text-slate-300">
                          <span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-purple-900/60 text-purple-200 shrink-0">
                            {evt.type || "EVENT"}
                          </span>
                          <span class="text-slate-400 text-[10px] shrink-0">{evt.timestamp}</span>
                          <span class="break-all">{JSON.stringify(evt.data)}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            </div>
          </Show>

          {/* ── MODE B: Selected Step Tabbed Inspector ── */}
          <Show when={inspectorMode() === "step"}>
            <Show
              when={steps.length > 0 && selectedStepList().length > 0}
              fallback={
                <div class="flex-1 flex flex-col items-center justify-center p-8 text-center">
                  <div class="max-w-md space-y-4">
                    <div class="text-3xl">🕸️</div>
                    <h3 class="text-base font-bold text-white">
                      {steps.length === 0 ? "Start building your workflow" : "Select a step node"}
                    </h3>
                    <p class="text-xs text-[#8b8b9e]">
                      {steps.length === 0
                        ? "Add your first step source below (or click + Add Step in the graph toolbar). Every node you click opens its detailed configuration, variables, and output right here."
                        : "Click any node on the left graph canvas to inspect and edit its settings."}
                    </p>
                    <Show when={steps.length === 0}>
                      <div class="flex flex-wrap items-center justify-center gap-2 pt-2">
                        <button type="button" onClick={() => addStep("grpc", "source")} class="px-3 py-2 rounded-lg text-xs font-semibold bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/35 text-blue-200 transition-colors">
                          ⚡ gRPC Source
                        </button>
                        <button type="button" onClick={() => addStep("rest", "source")} class="px-3 py-2 rounded-lg text-xs font-semibold bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-cyan-200 transition-colors">
                          🌐 HTTP / REST
                        </button>
                        <button type="button" onClick={() => addStep("database", "source")} class="px-3 py-2 rounded-lg text-xs font-semibold bg-teal-500/15 hover:bg-teal-500/25 border border-teal-500/35 text-teal-200 transition-colors">
                          🗄️ SurrealDB
                        </button>
                        <button type="button" onClick={() => addStep("s3", "source")} class="px-3 py-2 rounded-lg text-xs font-semibold bg-orange-500/15 hover:bg-orange-500/25 border border-orange-500/35 text-orange-200 transition-colors">
                          🪣 S3 Files
                        </button>
                        <button type="button" onClick={() => addStep("oauth_token", "source")} class="px-3 py-2 rounded-lg text-xs font-semibold bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-200 transition-colors">
                          🔐 Auth
                        </button>
                      </div>
                    </Show>
                  </div>
                </div>
              }
            >
            <For each={selectedStepList()}>
              {(step) => {
                const index = () => selectedStepIndex();
                const [resultTab, setResultTab] = createSignal<"payload" | "response">("response");
                const log = createMemo(() => (runData()?.logs || []).find((l: any) => l.stepId === step.id));
                const stepData = createMemo(() => {
                  const currentLog = log();
                  if (!currentLog) return [];
                  const resp = currentLog.response;
                  return Array.isArray(resp) ? resp : (resp ? [resp] : []);
                });

                const responseFields = createMemo(() => {
                  const currentLog = log();
                  if (!currentLog || currentLog.status !== "success" || currentLog.error) return [];
                  return collectFieldNames(currentLog.response);
                });
                const [copiedField, setCopiedField] = createSignal<string | null>(null);
                const [copiedDryPayload, setCopiedDryPayload] = createSignal(false);
                const isDryRunStep = createMemo(() => Boolean(step.dryRun && isExternalStepType(step.type)));
                const isDryRunView = createMemo(
                  () => isDryRunStep() || Boolean(log()?.dryRun || log()?.meta?.dryRun)
                );
                const dryRunPayloadText = createMemo(() => {
                  const currentLog = log();
                  if (!currentLog) return "";
                  const req = currentLog.request;
                  if (req && typeof req === "object" && Array.isArray(req.payloads)) {
                    return JSON.stringify(req.payloads, null, 2);
                  }
                  return typeof req === "string" ? req : JSON.stringify(req, null, 2);
                });
                const dryRunTargetSummary = createMemo(() => {
                  const target = log()?.meta?.target;
                  if (!target || typeof target !== "object") return "";
                  if (target.serviceName || target.methodName) {
                    const svc = String(target.serviceName || "").split(".").pop();
                    const rpc = [svc, target.methodName].filter(Boolean).join(".");
                    return `⚡ ${rpc || "gRPC"}${target.serverAddress ? ` @ ${target.serverAddress}` : ""}`;
                  }
                  if (target.url && target.method) {
                    return `🌐 ${target.method} ${target.url}`;
                  }
                  if (target.protocol === "surrealdb" || target.protocol === "surreal_live") {
                    return `🗄️ ${target.namespace || "ns"}/${target.database || "db"}${target.url ? ` @ ${target.url}` : ""}`;
                  }
                  if (target.protocol === "s3") {
                    return `🪣 ${target.bucket || "(bucket)"}${target.prefix ? `/${target.prefix}` : ""}`;
                  }
                  return String(target.protocol || "");
                });
                const copyDryRunPayload = () => {
                  const text = dryRunPayloadText();
                  if (!text || isServer || !navigator?.clipboard?.writeText) return;
                  navigator.clipboard.writeText(text).catch(() => {});
                  setCopiedDryPayload(true);
                  setTimeout(() => setCopiedDryPayload(false), 1800);
                };
                const copyFieldVar = (fieldPath: string) => {
                  const text = `{{ steps.${step.id}.response.${fieldPath} }}`;
                  if (!isServer && navigator?.clipboard?.writeText) {
                    navigator.clipboard.writeText(text);
                  }
                  setCopiedField(fieldPath);
                  setTimeout(() => setCopiedField(null), 2000);
                };

                const stepVars = createMemo(() => detectStepVariables(step));
                const upVars = createMemo(() => stepVars().filter((v) => v.direction === "up" && !v.isLiteral));
                const downVars = createMemo(() => stepVars().filter((v) => v.direction === "down" && !v.isLiteral));
                const literalVars = createMemo(() => stepVars().filter((v) => !!v.isLiteral));

                const updateVar = (varName: string, patch: Partial<StepVariable>) => {
                  const current = stepVars();
                  const next = current.map((v) => {
                    if (v.name === varName) {
                      return { ...v, ...patch };
                    }
                    return v;
                  });
                  updateStep(index(), "variables", next);
                };

                const toggleVarDirection = (varName: string) => {
                  const v = stepVars().find((x) => x.name === varName);
                  if (!v) return;
                  const nextDir = v.direction === "up" ? "down" : "up";
                  updateVar(varName, { direction: nextDir, isLiteral: false });
                };

                const toggleVarLiteral = (varName: string) => {
                  const v = stepVars().find((x) => x.name === varName);
                  if (!v) return;
                  updateVar(varName, { isLiteral: !v.isLiteral });
                };

                const addManualVar = () => {
                  const name = prompt("Enter variable name or expression (e.g. DB_Table or count((SELECT ...)) > 0):");
                  if (!name || !name.trim()) return;
                  const trimmed = name.trim().replace(/^\{\{\s*|\s*\}\}$/g, "");
                  const current = step.variables || [];
                  if (current.some((v: any) => v.name === trimmed)) return;
                  const isUp = /\b(SELECT|FROM|count\(|WHERE)\b/i.test(trimmed) || /[><=]/.test(trimmed);
                  const newVar: StepVariable = {
                    id: `var_${Date.now()}`,
                    name: trimmed,
                    direction: isUp ? "up" : "down",
                    alias: "",
                  };
                  updateStep(index(), "variables", [...current, newVar]);
                };

                const removeVar = (varName: string) => {
                  const current = step.variables || [];
                  updateStep(index(), "variables", current.filter((v: any) => v.name !== varName));
                };

                return (
                  (() => {
                    const stepCat = () => getStepCategory(step.type, step.category, step.sourceStepIds);
                    const parentLoopStep = createMemo(() => {
                      for (const candidate of steps) {
                        if (candidate?.type !== "loop" || candidate.id === step.id) continue;
                        if (stepCat() === "target") continue;
                        const isDirectSource = (step.sourceStepIds || []).includes(candidate.id);
                        const inBody = collectLoopBodyStepIds(candidate.id, steps as any).includes(step.id);
                        if (inBody || (step.runAfterLoop && isDirectSource)) {
                          return candidate;
                        }
                      }
                      return null;
                    });
                    const loopSampleFields = createMemo(() => {
                      const lp = parentLoopStep();
                      if (!lp) return [] as string[];
                      const srcIds = Array.isArray(lp.sourceStepIds) ? lp.sourceStepIds : [];
                      const logs = runData()?.logs || [];
                      for (const sid of srcIds) {
                        const l = logs.find((x: any) => x?.stepId === sid);
                        if (l && l.response !== undefined) {
                          const { items } = resolveInputArray(l.response, lp.loopItemsPath);
                          return extractItemFields(items);
                        }
                      }
                      return [] as string[];
                    });
                    const borderCls = () =>
                      stepCat() === "target" ? "border-l-emerald-500" :
                      stepCat() === "transform" ? "border-l-purple-500" : "border-l-blue-500";
                    const badgeCls = () =>
                      stepCat() === "target" ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/30" :
                      stepCat() === "transform" ? "bg-purple-500/10 text-purple-300 border-purple-500/30" :
                      "bg-blue-500/10 text-blue-300 border-blue-500/30";
                    const badgeText = () =>
                      stepCat() === "target" ? "🎯 TARGET (Terminal Sink)" :
                      stepCat() === "transform" ? "🔀 TRANSFORM (Data Processing)" :
                      "📥 SOURCE (Data Producer)";

                    return (
                  <div
                    id={`step-card-${step.id}`}
                    class="flex-1 min-h-0 flex flex-col overflow-hidden"
                  >
                    {/* Sticky Selected Step Header + solid-ui Tabs */}
                    <div class="shrink-0 border-b border-[#2a2a3a] bg-[#11111a]/95 px-4 sm:px-5 py-3 space-y-2.5">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex flex-wrap items-center gap-2 min-w-0">
                          {/* Prev / Next Step Navigator */}
                          <Show when={steps.length > 1}>
                            <div class="inline-flex items-center rounded-lg border border-[#2a2a3a] bg-[#141420] overflow-hidden shrink-0">
                              <button
                                type="button"
                                disabled={index() <= 0}
                                onClick={() => {
                                  const prev = steps[index() - 1];
                                  if (prev) selectStep(prev.id);
                                }}
                                title="Previous step"
                                class="px-2 py-1 text-[11px] text-[#9ca3af] hover:text-white hover:bg-[#1f1f30] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                              >
                                ◀
                              </button>
                              <button
                                type="button"
                                disabled={index() >= steps.length - 1}
                                onClick={() => {
                                  const next = steps[index() + 1];
                                  if (next) selectStep(next.id);
                                }}
                                title="Next step"
                                class="px-2 py-1 text-[11px] text-[#9ca3af] hover:text-white hover:bg-[#1f1f30] disabled:opacity-30 disabled:cursor-not-allowed transition-colors border-l border-[#2a2a3a]"
                              >
                                ▶
                              </button>
                            </div>
                          </Show>

                          {/* Step Switcher Dropdown */}
                          <select
                            class="bg-[#161622] border border-[#2a2a3a] hover:border-purple-500/50 rounded-lg px-2.5 py-1 text-xs font-mono font-bold text-white outline-none focus:border-purple-500 max-w-[260px] truncate"
                            value={step.id}
                            onChange={(e) => selectStep(e.currentTarget.value)}
                            aria-label="Switch selected step"
                          >
                            <For each={steps}>
                              {(s, si) => {
                                const th = () => getStepVisualTheme(s.type, s.category);
                                const sum = () => summarizeStepForNode(s);
                                return (
                                  <option value={s.id}>
                                    #{si() + 1} {th().icon} {s.id}{sum().headline && sum().headline !== s.id ? ` — ${sum().headline}` : ""}
                                  </option>
                                );
                              }}
                            </For>
                          </select>

                          <span class={`text-[10px] font-bold px-2 py-0.5 rounded-full border shrink-0 ${badgeCls()}`}>
                            {stepCat().toUpperCase()}
                          </span>
                          <Show when={graphTopology().forkStepIds.has(step.id)}>
                            <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-emerald-500/15 text-emerald-200 border-emerald-400/40">
                              ⑂ FORK ×{graphTopology().outDegree[step.id] || 0}
                            </span>
                          </Show>
                          <Show when={graphTopology().joinStepIds.has(step.id) && (graphTopology().inDegree[step.id] || 0) >= 2}>
                            <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-teal-500/15 text-teal-200 border-teal-400/40">
                              ⑃ JOIN ×{graphTopology().inDegree[step.id] || 0}
                            </span>
                          </Show>
                          <Show when={parentLoopStep()}>
                            {(lp) => (
                              <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-500/15 text-amber-300 border-amber-500/30">
                                🔁 {step.runAfterLoop ? `After ${lp().id}` : `In ${lp().id}`}
                              </span>
                            )}
                          </Show>
                          <Show when={isDryRunStep()}>
                            <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-500/20 text-amber-200 border-amber-400/50">
                              🧪 DRY RUN
                            </span>
                          </Show>
                        </div>

                        <div class="flex flex-wrap items-center gap-1.5">
                          <Show when={steps.length > 1}>
                            <div class="inline-flex items-center rounded-lg border border-[#2a2a3a] bg-[#141420] overflow-hidden">
                              <button
                                type="button"
                                disabled={index() === 0}
                                onClick={() => moveStep(index(), index() - 1)}
                                title="Move step earlier"
                                class="px-1.5 py-1 text-[11px] text-[#8b8b9e] hover:text-white hover:bg-[#1f1f30] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                disabled={index() === steps.length - 1}
                                onClick={() => moveStep(index(), index() + 1)}
                                title="Move step later"
                                class="px-1.5 py-1 text-[11px] text-[#8b8b9e] hover:text-white hover:bg-[#1f1f30] disabled:opacity-30 disabled:cursor-not-allowed transition-colors border-l border-[#2a2a3a]"
                              >
                                ↓
                              </button>
                            </div>
                          </Show>
                          <Show when={stepCat() !== "target" && step.type !== "join" && step.type !== "timer"}>
                            <button
                              type="button"
                              onClick={() => updateStep(index(), "skipFailure", !Boolean(step.skipFailure))}
                              title="Windmill-style Skip Failure: log error and continue without crashing sibling branches"
                              class={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10.5px] font-semibold border transition-all cursor-pointer select-none ${
                                step.skipFailure
                                  ? "bg-amber-500/20 border-amber-400/70 text-amber-200"
                                  : "bg-[#141420] border-[#2a2a3a] text-[#8b8b9e] hover:text-white hover:border-amber-500/40"
                              }`}
                            >
                              <span>🛡️</span>
                              <span>Skip Err: {step.skipFailure ? "ON" : "OFF"}</span>
                            </button>
                          </Show>
                          <Show when={isExternalStepType(step.type)}>
                            <button
                              type="button"
                              onClick={() => updateStep(index(), "dryRun", !Boolean(step.dryRun))}
                              title="Dry Run (session-only): preview payload(s) without sending external calls"
                              class={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10.5px] font-semibold border transition-all cursor-pointer select-none ${
                                isDryRunStep()
                                  ? "bg-amber-500/20 border-amber-400/70 text-amber-200"
                                  : "bg-[#141420] border-[#2a2a3a] text-[#8b8b9e] hover:text-white hover:border-amber-500/40"
                              }`}
                            >
                              <span>🧪</span>
                              <span>Dry: {isDryRunStep() ? "ON" : "OFF"}</span>
                            </button>
                          </Show>
                          <Show when={parentLoopStep() && step.type !== "loop"}>
                            <label class="inline-flex items-center gap-1 text-[10.5px] text-[#a0a0b5] cursor-pointer select-none px-1">
                              <input
                                type="checkbox"
                                checked={Boolean(step.runAfterLoop)}
                                onChange={(e) => updateStep(index(), "runAfterLoop", e.currentTarget.checked)}
                                class="rounded border-[#2a2a3a] bg-[#0a0a0f] text-amber-500 focus:ring-amber-500"
                              />
                              <span>After loop</span>
                            </label>
                          </Show>
                          <button
                            type="button"
                            onClick={() => removeStep(index())}
                            title="Delete step"
                            class="px-2 py-1 rounded-lg bg-red-500/10 hover:bg-red-500/25 border border-red-500/30 text-red-300 text-[11px] font-semibold transition-colors"
                          >
                            🗑
                          </button>
                        </div>
                      </div>

                      {/* Inspector Tabs: Configuration | Variables | Output */}
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <TabsList>
                          <TabsTrigger
                            active={activeStepTab() === "config"}
                            onClick={() => setActiveStepTab("config")}
                            class="text-xs px-3 py-1"
                          >
                            <span>⚙️ Configuration</span>
                          </TabsTrigger>
                          <TabsTrigger
                            active={activeStepTab() === "variables"}
                            onClick={() => setActiveStepTab("variables")}
                            class="text-xs px-3 py-1"
                          >
                            <span>📦 Variables</span>
                            <span class="px-1.5 py-0.2 rounded-full bg-white/10 text-[10px] font-mono">
                              {stepVars().length}
                            </span>
                            <Show when={upVars().length > 0}>
                              <span class="text-[9.5px] text-emerald-300 font-bold">↑{upVars().length}</span>
                            </Show>
                            <Show when={downVars().length > 0}>
                              <span class="text-[9.5px] text-sky-300 font-bold">↓{downVars().length}</span>
                            </Show>
                          </TabsTrigger>
                          <TabsTrigger
                            active={activeStepTab() === "output"}
                            onClick={() => setActiveStepTab("output")}
                            class="text-xs px-3 py-1"
                          >
                            <span>📤 Output</span>
                            <Show when={log()}>
                              {(l) => (
                                <span
                                  class={`px-1.5 py-0.2 rounded-full text-[9.5px] font-bold ${
                                    l().dryRun || l().meta?.dryRun
                                      ? "bg-amber-500/25 text-amber-200"
                                      : l().status === "success"
                                        ? "bg-emerald-500/25 text-emerald-200"
                                        : l().status === "waiting_approval"
                                          ? "bg-amber-500/25 text-amber-200"
                                          : "bg-rose-500/25 text-rose-200"
                                  }`}
                                >
                                  {l().dryRun || l().meta?.dryRun
                                    ? "🧪 Dry"
                                    : l().status === "success"
                                      ? `✓${typeof l().latencyMs === "number" ? ` ${l().latencyMs}ms` : ""}`
                                      : l().status === "waiting_approval"
                                        ? "⏳"
                                        : "✗ Err"}
                                </span>
                              )}
                            </Show>
                          </TabsTrigger>
                        </TabsList>
                        <Show when={stepCat() === "target"}>
                          <span class="text-[10px] text-[#6b6b80] italic">Terminal sink — no outgoing flow</span>
                        </Show>
                      </div>
                    </div>

                    {/* Independently Scrollable Tab Body */}
                    <div class="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-4 custom-scrollbar">
                    <Show when={activeStepTab() === "config"}>
                    <Show when={parentLoopStep() && !step.runAfterLoop}>
                      {(lp) => {
                        const varName = () => (lp().loopItemVar || "item").trim() || "item";
                        return (
                          <div class="mb-4 px-3 py-2 rounded-lg bg-amber-950/20 border border-amber-500/20 flex flex-wrap items-center gap-1.5">
                            <span class="text-[10px] font-semibold text-amber-300 mr-1">
                              Loop Variables ({hasActiveInput() ? "click to insert" : "click to copy"}):
                            </span>
                            <For each={[`{{ ${varName()}.id }}`, `{{ ${varName()} }}`, "{{ loop.index }}", "{{ loop.count }}", ...loopSampleFields().filter((f) => f !== "id").map((f) => `{{ ${varName()}.${f} }}`)]}>
                              {(tok) => (
                                <button
                                  type="button"
                                  onMouseDown={(e) => {
                                    e.preventDefault();
                                    const inserted = insertTextAtCursor(tok);
                                    if (!inserted && !isServer && navigator?.clipboard?.writeText) {
                                      navigator.clipboard.writeText(tok);
                                      setActionMessage({ type: "success", text: `Copied ${tok} to clipboard` });
                                    }
                                  }}
                                  class="px-2 py-0.5 rounded bg-[#1d170d] hover:bg-amber-500/25 border border-amber-500/30 text-[10px] font-mono text-amber-200 transition-colors"
                                >
                                  {tok}
                                </button>
                              )}
                            </For>
                          </div>
                        );
                      }}
                    </Show>
                    <div class="space-y-4">
                  
                  {/* Interactive Connected Input Sources Widget */}
                  {(() => {
                    const candidateSteps = createMemo(() =>
                      steps.filter((s) => s.id !== step.id && getStepCategory(s.type, s.category, s.sourceStepIds) !== "target")
                    );
                    const downstreamIds = createMemo(() => getDownstreamStepIds(step.id, steps as any));
                    const isConnected = (sId: string) => (step.sourceStepIds || []).includes(sId);
                    const circularSources = createMemo(() =>
                      (step.sourceStepIds || []).filter((id: string) => id === step.id || downstreamIds().has(id))
                    );

                    const applySources = (next: string[]) => {
                      updateStep(index(), "sourceStepIds", next);
                      if (isDualRoleStepType(step.type)) {
                        updateStep(index(), "category", next.length > 0 ? "transform" : "source");
                      }
                    };

                    const toggleConnection = (sId: string) => {
                      const current = step.sourceStepIds || [];
                      if (current.includes(sId)) {
                        applySources(current.filter((id: string) => id !== sId));
                      } else {
                        if (sId === step.id || downstreamIds().has(sId)) return;
                        applySources([...current, sId]);
                      }
                    };

                    const removeCircularLinks = () => {
                      const bad = new Set(circularSources());
                      const next = (step.sourceStepIds || []).filter((id: string) => !bad.has(id));
                      applySources(next);
                    };

                    return (
                      <Show when={candidateSteps().length > 0 || (step.sourceStepIds || []).length > 0}>
                        <div class="mb-4 p-3 rounded-xl bg-[#141420] border border-[#2a2a3a] space-y-2">
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <span class="text-xs font-bold text-purple-300 flex items-center gap-1.5">
                              <span>🔗 Connected Upstream Sources</span>
                              <span class="text-[10px] text-purple-400 font-semibold bg-purple-500/20 px-1.5 py-0.5 rounded border border-purple-500/30">
                                {(step.sourceStepIds || []).length} connected
                              </span>
                            </span>
                            <span class="text-[10px] text-[#6b6b7e]">
                              {isDualRoleStepType(step.type) && (step.sourceStepIds || []).length === 0
                                ? "Optional — connect an upstream step (e.g. Loop / Transform) to run after it"
                                : "Toggle upstream steps to automatically connect in visual graph"}
                            </span>
                          </div>

                          <Show when={circularSources().length > 0}>
                            <div class="rounded-lg border border-rose-500/40 bg-rose-950/30 p-2.5 flex flex-wrap items-center justify-between gap-2">
                              <span class="text-[11px] text-rose-200">
                                <span class="font-bold">Circular dependency detected:</span>{" "}
                                <span class="font-mono">{circularSources().join(", ")}</span> already depends on{" "}
                                <span class="font-mono">{step.id}</span>.
                              </span>
                              <button
                                type="button"
                                onClick={removeCircularLinks}
                                class="px-2.5 py-1 rounded-md bg-rose-600/30 hover:bg-rose-600/50 border border-rose-500/50 text-[11px] font-semibold text-rose-100 transition-colors"
                              >
                                Remove Circular Link
                              </button>
                            </div>
                          </Show>

                          <div class="space-y-2">
                            <Show when={candidateSteps().length > 0} fallback={
                              <p class="text-[11px] text-[#5b5b6e] italic">No upstream source/transform steps available. Add a source step first.</p>
                            }>
                              <div class="flex flex-wrap gap-2">
                                <For each={candidateSteps()}>
                                  {(cStep) => {
                                    const cCat = () => getStepCategory(cStep.type, cStep.category, cStep.sourceStepIds);
                                    const connected = () => isConnected(cStep.id);
                                    const isDownstream = () => downstreamIds().has(cStep.id);
                                    const isCircular = () => connected() && isDownstream();
                                    const isBlocked = () => !connected() && isDownstream();
                                    const edgeColor = () =>
                                      connected() ? graphTopology().edges[`${cStep.id}->${step.id}`]?.color : undefined;
                                    return (
                                      <button
                                        type="button"
                                        disabled={isBlocked()}
                                        onClick={() => toggleConnection(cStep.id)}
                                        style={
                                          connected() && !isCircular() && edgeColor()
                                            ? {
                                                "border-color": `${edgeColor()}88`,
                                                background: `${edgeColor()}1c`,
                                              }
                                            : undefined
                                        }
                                        class={`px-2.5 py-1.5 rounded-lg text-xs font-medium border flex items-center gap-1.5 transition-all ${
                                          isCircular()
                                            ? "bg-rose-600/30 border-rose-500 text-rose-200 ring-1 ring-rose-500/50"
                                            : connected()
                                              ? "bg-purple-600/30 border-purple-500 text-white shadow-md"
                                              : isBlocked()
                                                ? "bg-[#14141e] border-[#222230] text-[#4c4c60] cursor-not-allowed opacity-60"
                                                : "bg-[#1e1e2e] border-[#2a2a3a] text-[#8b8b9e] hover:text-white hover:border-[#4a4a5e]"
                                        }`}
                                        title={
                                          isCircular()
                                            ? "Circular link! Click to disconnect"
                                            : isBlocked()
                                              ? "Already downstream of this step — connecting would create a cycle"
                                              : connected()
                                                ? "Click to disconnect"
                                                : "Click to connect as upstream source"
                                        }
                                      >
                                        <Show when={connected() && !isCircular() && edgeColor()}>
                                          <span
                                            class="inline-block w-2 h-2 rounded-full shrink-0"
                                            style={{ background: edgeColor() }}
                                          />
                                        </Show>
                                        <span class="font-bold">{isCircular() ? "⚠" : connected() ? "✓" : "+"}</span>
                                        <span>{cCat() === "source" ? "📥" : "🔀"}</span>
                                        <span class="font-mono">{cStep.id}</span>
                                        <span class="text-[10px] opacity-70">({cStep.methodName || cStep.type || "grpc"})</span>
                                      </button>
                                    );
                                  }}
                                </For>
                              </div>
                            </Show>

                            <Show when={step.type === "transform" && (step.sourceStepIds || []).length > 1}>
                              <div class="mt-2 pt-2 border-t border-[#2a2a3a] flex items-center justify-between">
                                <span class="text-[11px] text-purple-300 font-medium">Multi-Source Merge Strategy:</span>
                                <select
                                  class="bg-[#1e1e2e] border border-[#2a2a3a] rounded px-2 py-1 text-xs text-white focus:border-purple-500 outline-none"
                                  value={step.mergeStrategy || "concat"}
                                  onChange={(e) => updateStep(index(), "mergeStrategy", e.currentTarget.value as any)}
                                >
                                  <option value="concat">Array Concatenate (concat)</option>
                                  <option value="merge_object">Object Deep Merge (merge_object)</option>
                                  <option value="keyed">Keyed by Step ID (keyed)</option>
                                </select>
                              </div>
                            </Show>
                          </div>
                        </div>
                      </Show>
                    );
                  })()}

                  <div class="flex justify-between items-start mb-4">
                    <div class="flex items-center gap-4 flex-1">
                      <div class="w-1/3">
                        <label class="mb-1 block text-xs text-[#8b8b9e]">Step Type</label>
                        <select
                          class="w-full bg-[#1e1e2e] text-white font-medium text-sm border-b border-[#2a2a3a] focus:border-blue-500 outline-none pb-1"
                          value={step.type === "chart" ? (step.chartType || "bar") : (step.type || "grpc")}
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            if (["bar", "line", "doughnut", "pie", "scatter", "timeline", "choropleth-us", "choropleth-world"].includes(val)) {
                              updateStep(index(), "type", "chart");
                              updateStep(index(), "chartType", val);
                            } else {
                              updateStep(index(), "type", val);
                            }
                          }}
                        >
                          <optgroup label="📥 1. Sources (Start Flow)">
                            <option value="grpc">⚡ gRPC Request</option>
                            <option value="rest">🌐 HTTP / REST Request</option>
                            <option value="database">🛢️ Database Query</option>
                            <option value="s3">🪣 S3 Storage Files (Filenames / URIs)</option>
                            <option value="oauth_token">🔐 Authentication (Login / OAuth)</option>
                            <option value="authz">🛡️ Authorization (AuthZEN / Cerbos)</option>
                          </optgroup>
                          <optgroup label="🔀 2. Transforms (Processing)">
                            <option value="approval">✅ Approval Gate (Wait for Group)</option>
                            <option value="transform">🔀 Data Transformer (Filter / Map)</option>
                            <option value="loop">🔁 Loop (For Each Item)</option>
                            <option value="join">⑃ Join / Merge Parallel Branches</option>
                            <option value="timer">⏱️ Timer / Delay</option>
                            <option value="text_transform">🧪 Text / Regex Pipeline (sed / grep / PEM)</option>
                          </optgroup>
                          <optgroup label="🎯 3. Targets (Terminal Sinks)">
                            <option value="table">📊 View Data Table</option>
                            <option value="infographic">🦋 AntV Infographic Diagram</option>
                            <option value="bar">📊 Bar Chart</option>
                            <option value="line">📈 Line Chart</option>
                            <option value="doughnut">🍩 Doughnut Chart</option>
                            <option value="pie">🥧 Pie Chart</option>
                            <option value="scatter">📉 Scatter Chart</option>
                            <option value="timeline">⟳ Timeline</option>
                            <option value="choropleth-us">🗺️ US Choropleth Map</option>
                            <option value="choropleth-world">🗺️ World Choropleth Map</option>
                          </optgroup>
                          <option value="bar">📊 Bar Chart</option>
                          <option value="line">📈 Line Chart</option>
                          <option value="doughnut">🍩 Doughnut Chart</option>
                          <option value="pie">🥧 Pie Chart</option>
                          <option value="scatter">📉 Scatter Chart</option>
                          <option value="timeline">⟳ Timeline</option>
                          <option value="choropleth-us">🗺️ US Choropleth Map</option>
                          <option value="choropleth-world">🗺️ World Choropleth Map</option>
                        </select>
                      </div>
                      <div class="flex-1">
                        <label class="mb-1 block text-xs text-[#8b8b9e]">Step ID (for variables)</label>
                        <input
                          type="text"
                          class="w-full bg-transparent text-white font-mono text-sm border-b border-[#2a2a3a] focus:border-blue-500 outline-none pb-1"
                          value={step.id}
                          onInput={(e) => updateStep(index(), "id", e.currentTarget.value)}
                        />
                      </div>
                    </div>
                    <button type="button" onClick={() => removeStep(index())} title="Delete step" class="text-[#5b5b6e] hover:text-red-400 ml-4 transition-colors p-1 rounded hover:bg-red-500/10">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>
                    </button>
                  </div>

                  {/* Step Direction Override (for source/network steps) */}
                  <Show when={!step.type || step.type === "grpc" || step.type === "rest" || step.type === "database" || step.type === "s3" || step.type === "grpc_stream" || step.type === "rest_stream" || step.type === "surreal_live"}>
                    <div class="flex items-center gap-3 mt-2 mb-3">
                      <label class="text-[10px] font-bold text-[#8b8b9e] uppercase tracking-wider">Step Direction</label>
                      <div class="flex rounded-md border border-[#2a2a3a] bg-[#0e0e15] overflow-hidden">
                        <button
                          class={`px-2.5 py-1 text-[10px] font-bold transition-all ${
                            (step.direction || direction() || "read") === "read"
                              ? "bg-blue-600/80 text-white"
                              : "text-[#8b8b9e] hover:text-white"
                          }`}
                          onClick={() => updateStep(index(), "direction", "read")}
                        >
                          📥 Read
                        </button>
                        <button
                          class={`px-2.5 py-1 text-[10px] font-bold transition-all ${
                            (step.direction || direction()) === "write"
                              ? "bg-amber-600/80 text-white"
                              : "text-[#8b8b9e] hover:text-white"
                          }`}
                          onClick={() => updateStep(index(), "direction", "write")}
                        >
                          📤 Write
                        </button>
                      </div>
                      <Show when={step.direction}>
                        <button
                          onClick={() => updateStep(index(), "direction", undefined)}
                          class="text-[9px] text-[#5b5b6e] hover:text-white transition-colors"
                          title="Reset to workflow default"
                        >
                          ✕ Reset
                        </button>
                      </Show>
                    </div>
                  </Show>

                  <Show when={!step.type || step.type === "grpc" || step.type === "grpc_stream"}>
                    {(() => {
                      const isCustom = () => {
                        if (step.connectionMode === "custom") return true;
                        if (step.connectionMode === "saved") return false;
                        if (step.connectionId) return false;
                        if (step.serverAddress) return true;
                        return !(connections() || []).some((c: any) => c.type === "grpc");
                      };

                      return (
                        <div class="mb-4 space-y-4">
                          {/* Connection Mode Toggle */}
                          <div class="flex flex-wrap items-center justify-between gap-2 p-2 rounded-xl bg-[#141420] border border-[#2a2a3a]">
                            <div class="flex items-center gap-2">
                              <span class="text-xs font-semibold text-[#8b8b9e]">Connection Mode:</span>
                              <span class="text-[10px] text-[#5b5b6e]">
                                {isCustom() ? "Directly configuring host & credentials for this step" : "Using preconfigured profile from /connections"}
                              </span>
                            </div>
                            <div class="inline-flex rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  const patch: Record<string, any> = { connectionMode: "saved" };
                                  if (!step.connectionId) {
                                    const grpcConns = (connections() || []).filter((c: any) => c.type === "grpc");
                                    const matched =
                                      (step.serverAddress
                                        ? grpcConns.find((c: any) => String(c.serverAddress || "").trim() === String(step.serverAddress).trim())
                                        : undefined) || grpcConns[0];
                                    if (matched) {
                                      patch.connectionId = matched.id;
                                      if (step.grpcDescriptorSet) {
                                        patch.grpcSchemaConnectionId = String(matched.id)
                                          .replace(/^connection:/, "")
                                          .replace(/[⟨⟩]/g, "")
                                          .trim();
                                      }
                                    }
                                  }
                                  setSteps(index(), patch);
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${!isCustom() ? "bg-blue-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                📦 Saved Connection
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const prevConn = (connections() || []).find((c: any) => c.id === step.connectionId);
                                  const patch: Record<string, any> = {
                                    connectionMode: "custom",
                                    connectionId: undefined,
                                  };
                                  if (!step.serverAddress && prevConn?.serverAddress) {
                                    patch.serverAddress = prevConn.serverAddress;
                                  }
                                  if (!step.caId && prevConn?.caId) {
                                    patch.caId = prevConn.caId;
                                  }
                                  if (!step.grpcProtoId && !step.grpcDescriptorSet && prevConn?.protoId) {
                                    patch.grpcProtoId = prevConn.protoId;
                                  }
                                  if (step.grpcDescriptorSet) {
                                    patch.grpcSchemaConnectionId = "custom";
                                  }
                                  setSteps(index(), patch);
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${isCustom() ? "bg-blue-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                ⚙️ Custom Configuration
                              </button>
                            </div>
                          </div>

                          {/* Saved Connection View */}
                          <Show when={!isCustom()}>
                            <div class="space-y-3">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">Select Saved gRPC Connection</label>
                                <Show
                                  when={(connections() || []).filter((c: any) => c.type === "grpc").length > 0}
                                  fallback={
                                    <div class="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300 flex items-center justify-between">
                                      <span>No saved gRPC connections found in <code>/connections</code>.</span>
                                      <a href="/connections" target="_blank" class="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 rounded-lg font-medium transition-colors">
                                        + Create Connection ↗
                                      </a>
                                    </div>
                                  }
                                >
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                                    value={step.connectionId || ""}
                                    onChange={(e) => updateStep(index(), "connectionId", e.currentTarget.value)}
                                  >
                                    <option value="" disabled={Boolean(step.connectionId)}>Choose a saved connection...</option>
                                    <For each={(connections() || []).filter((c: any) => c.type === "grpc")}>
                                      {(conn: any) => (
                                        <option value={conn.id}>⚡ {conn.name}{conn.serverAddress ? ` (${conn.serverAddress})` : ""}</option>
                                      )}
                                    </For>
                                  </select>
                                </Show>
                              </div>

                              <Show when={step.connectionId}>
                                {(() => {
                                  const conn = () => (connections() || []).find((c: any) => c.id === step.connectionId);
                                  return (
                                    <Show when={conn()}>
                                      <div class="p-3 rounded-xl bg-gradient-to-r from-blue-500/10 to-indigo-500/5 border border-blue-500/30 text-xs flex items-center justify-between">
                                        <div class="flex items-center gap-3">
                                          <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-500/20 text-blue-400 text-sm">⚡</span>
                                          <div>
                                            <div class="font-semibold text-white">{(conn() as any).name}</div>
                                            <div class="text-[11px] font-mono text-[#8b8b9e]">
                                              {(conn() as any).serverAddress}
                                              <Show when={(conn() as any).caId}>
                                                <span class="ml-2 text-emerald-400 font-semibold bg-emerald-500/10 px-1.5 py-0.5 rounded border border-emerald-500/20">TLS</span>
                                              </Show>
                                            </div>
                                          </div>
                                        </div>
                                        <a href="/connections" target="_blank" class="text-[11px] text-blue-400 hover:text-blue-300 font-medium underline">
                                          Manage ↗
                                        </a>
                                      </div>
                                    </Show>
                                  );
                                })()}
                              </Show>

                              {/* Collapsible Overrides */}
                              <details
                                open={Boolean(step.serverAddress || step.caId || step.timeoutMs)}
                                class="group rounded-xl border border-[#2a2a3a]/60 bg-[#12121c] p-3 text-xs"
                              >
                                <summary class="cursor-pointer font-medium text-[#8b8b9e] hover:text-white flex items-center justify-between list-none select-none">
                                  <span class="flex items-center gap-1.5">
                                    <span class="text-[10px] group-open:rotate-90 transition-transform">▶</span>
                                    <span>Advanced Connection Overrides (Optional)</span>
                                    <Show when={Boolean(step.serverAddress || step.caId || step.timeoutMs)}>
                                      <span class="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/30 text-[10px] text-amber-300 font-semibold">
                                        ⚠️ Overrides Active
                                      </span>
                                    </Show>
                                  </span>
                                  <span class="text-[10px] text-[#5b5b6e]">Leave blank to use connection defaults</span>
                                </summary>
                                <div class="mt-3 pt-3 border-t border-[#2a2a3a] space-y-3">
                                  <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Server Address</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-blue-500 focus:outline-none"
                                        placeholder="Inherited from connection"
                                        value={step.serverAddress || ""}
                                        onInput={(e) => updateStep(index(), "serverAddress", e.currentTarget.value)}
                                      />
                                    </div>
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override TLS Trust</label>
                                      <select
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                                        value={step.caId ?? ""}
                                        onChange={(e) => updateStep(index(), "caId", e.currentTarget.value)}
                                      >
                                        <option value="">Inherit from Connection</option>
                                        <option value={ACCEPT_ALL_CA}>Accept All</option>
                                        <For each={savedCas()}>{(ca) => <option value={ca.id}>{ca.name}</option>}</For>
                                      </select>
                                    </div>
                                    <TimeoutOverrideField
                                      label="Override Timeout (ms)"
                                      placeholder="Default (15000ms)"
                                      value={step.timeoutMs}
                                      onChange={(ms) => updateStep(index(), "timeoutMs", ms)}
                                    />
                                  </div>
                                  <div>
                                    <label class="mb-1 block text-[11px] text-[#8b8b9e]">Headers (Metadata) Overrides Template</label>
                                    <textarea
                                      class="h-16 w-full resize-y font-mono text-xs rounded-lg border border-[#2a2a3a] bg-[#151520] p-2 text-emerald-300 focus:border-emerald-500 focus:outline-none"
                                      placeholder='{ "custom-header": "value" }'
                                      value={step.headersTemplate || "{}"}
                                      onInput={(e) => updateStep(index(), "headersTemplate", e.currentTarget.value)}
                                    />
                                  </div>
                                  <StepAuthSettings
                                    step={step}
                                    index={index()}
                                    updateStep={updateStep}
                                    connections={connections() || []}
                                    allSteps={steps}
                                    isSavedConnection={true}
                                    onPrefetch={(cId) => prefetchConnectionToken(cId, true)}
                                    onRefresh={() => refetchConnections()}
                                    isLoading={connections.loading}
                                  />
                                </div>
                              </details>
                              <Show when={steps.some((s: any) => s.type === "oauth_token") || step.authType === "auth_step"}>
                                <SavedStepAuthTokenBar
                                  step={step}
                                  index={index()}
                                  allSteps={steps}
                                  connections={connections() || []}
                                  updateStep={updateStep}
                                />
                              </Show>
                            </div>
                          </Show>

                          {/* Custom Manual Configuration View */}
                          <Show when={isCustom()}>
                            <div class="space-y-4">
                              <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div>
                                  <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">Server Address</label>
                                  <input
                                    type="text"
                                    class={`w-full rounded-lg border p-2.5 text-sm transition-all focus:outline-none placeholder:text-[#3a3a4e] ${step.serverAddress ? 'border-blue-500/40 bg-[#1e1e2e] text-blue-100' : 'border-[#2a2a3a] bg-[#1a1a26] text-[#8b8b9e] focus:border-blue-500/30'}`}
                                    placeholder={`Fallback: ${serverAddress() || "None"}`}
                                    value={step.serverAddress || ""}
                                    onInput={(e) => updateStep(index(), "serverAddress", e.currentTarget.value)}
                                  />
                                </div>
                                <div>
                                  <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">TLS Trust</label>
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                                    value={step.caId ?? caId()}
                                    onChange={(e) => updateStep(index(), "caId", e.currentTarget.value)}
                                  >
                                    <option value="">None</option>
                                    <option value={ACCEPT_ALL_CA}>Accept All</option>
                                    <For each={savedCas()}>{(ca) => <option value={ca.id}>{ca.name}</option>}</For>
                                  </select>
                                </div>
                                <TimeoutOverrideField
                                  label="Timeout (ms)"
                                  placeholder="Default (15000ms)"
                                  value={step.timeoutMs}
                                  onChange={(ms) => updateStep(index(), "timeoutMs", ms)}
                                />
                              </div>

                              <StepAuthSettings
                                step={step}
                                index={index()}
                                updateStep={updateStep}
                                connections={connections() || []}
                                allSteps={steps}
                                onPrefetch={(cId) => prefetchConnectionToken(cId, true)}
                                onRefresh={() => refetchConnections()}
                                isLoading={connections.loading}
                              />

                              <IdpTokenInsertBar
                                step={step}
                                index={index()}
                                updateStep={updateStep}
                                connections={connections() || []}
                                prefetchedTokens={prefetchedTokens()}
                                onPrefetch={(cId) => prefetchConnectionToken(cId, true)}
                                onInsertAtCursor={insertTextAtCursor}
                              />

                              <div>
                                <div class="flex items-center justify-between mb-1">
                                  <label class="text-xs text-[#8b8b9e]">Headers (Metadata) Template</label>
                                  <span class="text-[10px] text-blue-400 font-mono">{"{ \"key\": \"value\" }"}</span>
                                </div>
                                <textarea
                                  class="h-16 w-full resize-y font-mono text-sm rounded-lg border border-[#2a2a3a] bg-[#151520] p-2.5 text-emerald-300 focus:border-emerald-500 focus:outline-none"
                                  placeholder='{ "key": "value" }'
                                  value={step.headersTemplate || "{}"}
                                  onInput={(e) => updateStep(index(), "headersTemplate", e.currentTarget.value)}
                                />
                              </div>
                            </div>
                          </Show>

                          {/* Service & Method Pickers (Common) */}
                          <GrpcMethodPicker
                            step={step}
                            connections={connections() || []}
                            savedProtos={savedProtos() || []}
                            fallbackProto={parsedProto()}
                            update={(key, value) => setSteps(index(), key, value)}
                            discover={discoverConnection}
                          />

                          {/* Request Payload Template (Common) */}
                          <div>
                            <div class="flex items-center justify-between mb-1">
                              <label class="text-xs font-semibold text-[#8b8b9e]">Request Payload Template</label>
                              <span class="text-[10px] text-blue-400 font-mono">{"{{ steps.<id>.response }}"}</span>
                            </div>
                            <textarea
                              class="h-32 w-full resize-y font-mono text-sm rounded-lg border border-[#2a2a3a] bg-[#151520] p-3 text-emerald-300 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                              value={step.requestBodyTemplate}
                              onInput={(e) => updateStep(index(), "requestBodyTemplate", e.currentTarget.value)}
                            />
                            <S3FilePicker
                              mode="quick_insert"
                              connections={connections() || []}
                              onInsertReference={(ref) => {
                                const current = step.requestBodyTemplate || "{}";
                                try {
                                  const parsed = JSON.parse(current);
                                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                                    const fileField = Object.keys(parsed).find((k) => /file|uri|path|key|s3|url/i.test(k)) || "file";
                                    parsed[fileField] = ref;
                                    updateStep(index(), "requestBodyTemplate", JSON.stringify(parsed, null, 2));
                                    return;
                                  }
                                } catch {}
                                updateStep(index(), "requestBodyTemplate", `${current}\n"${ref}"`);
                              }}
                            />
                          </div>
                        </div>
                      );
                    })()}
                  </Show>

                  {/* REST Request Config */}
                  <Show when={step.type === "rest"}>
                    {(() => {
                      const isCustom = () => {
                        if (step.connectionMode === "custom") return true;
                        if (step.connectionMode === "saved") return false;
                        if (step.connectionId) return false;
                        if (step.restUrl && (step.restUrl.startsWith("http://") || step.restUrl.startsWith("https://"))) return true;
                        return !(connections() || []).some((c: any) => c.type === "http");
                      };

                      return (
                        <div class="mb-4 space-y-4">
                          {/* Connection Mode Toggle */}
                          <div class="flex flex-wrap items-center justify-between gap-2 p-2 rounded-xl bg-[#141420] border border-[#2a2a3a]">
                            <div class="flex items-center gap-2">
                              <span class="text-xs font-semibold text-[#8b8b9e]">Connection Mode:</span>
                              <span class="text-[10px] text-[#5b5b6e]">
                                {isCustom() ? "Directly configuring host & credentials for this step" : "Using preconfigured profile from /connections"}
                              </span>
                            </div>
                            <div class="inline-flex rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "saved");
                                  if (!step.connectionId) {
                                    const first = (connections() || []).find((c: any) => c.type === "http");
                                    if (first) updateStep(index(), "connectionId", first.id);
                                  }
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${!isCustom() ? "bg-blue-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                📦 Saved Connection
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "custom");
                                  updateStep(index(), "connectionId", undefined);
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${isCustom() ? "bg-blue-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                ⚙️ Custom Configuration
                              </button>
                            </div>
                          </div>

                          {/* Saved Connection View */}
                          <Show when={!isCustom()}>
                            <div class="space-y-3">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">Select Saved HTTP Connection</label>
                                <Show
                                  when={(connections() || []).filter((c: any) => c.type === "http").length > 0}
                                  fallback={
                                    <div class="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300 flex items-center justify-between">
                                      <span>No saved HTTP connections found in <code>/connections</code>.</span>
                                      <a href="/connections" target="_blank" class="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 rounded-lg font-medium transition-colors">
                                        + Create Connection ↗
                                      </a>
                                    </div>
                                  }
                                >
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                                    value={step.connectionId || ""}
                                    onChange={(e) => updateStep(index(), "connectionId", e.currentTarget.value)}
                                  >
                                    <option value="" disabled={Boolean(step.connectionId)}>Choose a saved connection...</option>
                                    <For each={(connections() || []).filter((c: any) => c.type === "http")}>
                                      {(conn: any) => (
                                        <option value={conn.id}>🌐 {conn.name}{conn.url ? ` (${conn.url})` : ""}</option>
                                      )}
                                    </For>
                                  </select>
                                </Show>
                              </div>

                                <Show when={step.connectionId}>
                                  {(() => {
                                    const conn = () => (connections() || []).find((c: any) => c.id === step.connectionId);
                                    return (
                                      <Show when={conn()}>
                                        <div class="p-3 rounded-xl bg-gradient-to-r from-blue-500/10 to-cyan-500/5 border border-blue-500/30 text-xs flex items-center justify-between">
                                          <div class="flex items-center gap-3">
                                            <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-500/20 text-blue-400 text-sm">🌐</span>
                                            <div>
                                              <div class="font-semibold text-white flex items-center gap-2">
                                                <span>{(conn() as any).name}</span>
                                                <Show when={(conn() as any).credentialSecurity === "openbao"}>
                                                  <span class="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                                                    🔒 OpenBao Safe
                                                  </span>
                                                </Show>
                                                <Show when={(conn() as any).credentialSecurity === "encrypted"}>
                                                  <span class="rounded border border-cyan-500/40 bg-cyan-500/15 px-1.5 py-0.5 text-[9px] font-bold text-cyan-300">
                                                    🔐 DB Encrypted ({(conn() as any).key_version || "v1"})
                                                  </span>
                                                </Show>
                                                <Show when={(conn() as any).credentialSecurity === "cleartext" || (conn() as any).credentialSecurity === "mixed"}>
                                                  <span class="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-bold text-amber-300">
                                                    ⚠️ DB Cleartext
                                                  </span>
                                                </Show>
                                              </div>
                                              <div class="text-[11px] font-mono text-[#8b8b9e]">
                                                {(conn() as any).url || (conn() as any).tokenUrl}
                                                <Show when={(conn() as any).authType && (conn() as any).authType !== "none"}>
                                                  <span class="ml-2 text-amber-400 font-semibold bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20">{(conn() as any).authType}</span>
                                                </Show>
                                              </div>
                                            </div>
                                          </div>
                                          <a href="/connections" target="_blank" class="text-[11px] text-blue-400 hover:text-blue-300 font-medium underline">
                                            Manage ↗
                                          </a>
                                        </div>
                                      </Show>
                                    );
                                  })()}
                                </Show>

                                <IdpTokenInsertBar
                                  step={step}
                                  index={index()}
                                  updateStep={updateStep}
                                  connections={connections() || []}
                                  prefetchedTokens={prefetchedTokens()}
                                  onPrefetch={(cId) => prefetchConnectionToken(cId, true)}
                                  onInsertAtCursor={insertTextAtCursor}
                                />

                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Endpoint Path / Relative URL <span class="text-[10px] text-[#5b5b6e]">(appended to base connection URL)</span>
                                </label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-blue-500 focus:outline-none"
                                  placeholder="e.g. /v1/users or /api/data/{{ form.id }}"
                                  value={step.restUrl || ""}
                                  onInput={(e) => updateStep(index(), "restUrl", e.currentTarget.value)}
                                />
                              </div>

                              <div class="grid grid-cols-2 gap-4">
                                <div>
                                  <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">HTTP Method</label>
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                                    value={step.restMethod || "GET"}
                                    onChange={(e) => updateStep(index(), "restMethod", e.currentTarget.value)}
                                  >
                                    <option value="GET">GET</option>
                                    <option value="POST">POST</option>
                                    <option value="PUT">PUT</option>
                                    <option value="DELETE">DELETE</option>
                                    <option value="PATCH">PATCH</option>
                                  </select>
                                </div>
                              </div>

                              {/* Collapsible Overrides */}
                              <details
                                open={Boolean(step.caId || step.timeoutMs)}
                                class="group rounded-xl border border-[#2a2a3a]/60 bg-[#12121c] p-3 text-xs"
                              >
                                <summary class="cursor-pointer font-medium text-[#8b8b9e] hover:text-white flex items-center justify-between list-none select-none">
                                  <span class="flex items-center gap-1.5">
                                    <span class="text-[10px] group-open:rotate-90 transition-transform">▶</span>
                                    <span>Advanced Connection Overrides (Optional)</span>
                                    <Show when={Boolean(step.caId || step.timeoutMs)}>
                                      <span class="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/30 text-[10px] text-amber-300 font-semibold">
                                        ⚠️ Overrides Active
                                      </span>
                                    </Show>
                                  </span>
                                  <span class="text-[10px] text-[#5b5b6e]">Headers, TLS, and timeout overrides</span>
                                </summary>
                                <div class="mt-3 pt-3 border-t border-[#2a2a3a] space-y-3">
                                  <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override TLS Trust</label>
                                      <select
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                                        value={step.caId ?? ""}
                                        onChange={(e) => updateStep(index(), "caId", e.currentTarget.value)}
                                      >
                                        <option value="">Inherit from Connection</option>
                                        <option value={ACCEPT_ALL_CA}>Accept All</option>
                                        <For each={savedCas()}>{(ca) => <option value={ca.id}>{ca.name}</option>}</For>
                                      </select>
                                    </div>
                                    <TimeoutOverrideField
                                      label="Override Timeout (ms)"
                                      placeholder="Inherited / 15000ms"
                                      value={step.timeoutMs}
                                      onChange={(ms) => updateStep(index(), "timeoutMs", ms)}
                                    />
                                  </div>
                                  <div>
                                    <label class="mb-1 block text-[11px] text-[#8b8b9e]">Additional Headers Template (JSON)</label>
                                    <textarea
                                      class="h-16 w-full resize-y font-mono text-xs rounded-lg border border-[#2a2a3a] bg-[#151520] p-2 text-emerald-300 focus:border-emerald-500 focus:outline-none"
                                      placeholder='{ "X-Custom-Header": "value" }'
                                      value={step.headersTemplate || "{}"}
                                      onInput={(e) => updateStep(index(), "headersTemplate", e.currentTarget.value)}
                                    />
                                  </div>
                                  <StepAuthSettings
                                    step={step}
                                    index={index()}
                                    updateStep={updateStep}
                                    connections={connections() || []}
                                    allSteps={steps}
                                    isSavedConnection={true}
                                    onPrefetch={(cId) => prefetchConnectionToken(cId, true)}
                                    onRefresh={() => refetchConnections()}
                                    isLoading={connections.loading}
                                  />
                                </div>
                              </details>
                              <Show when={steps.some((s: any) => s.type === "oauth_token") || step.authType === "auth_step"}>
                                <SavedStepAuthTokenBar
                                  step={step}
                                  index={index()}
                                  allSteps={steps}
                                  connections={connections() || []}
                                  updateStep={updateStep}
                                />
                              </Show>
                            </div>
                          </Show>

                          {/* Custom Manual Configuration View */}
                          <Show when={isCustom()}>
                            <div class="space-y-4">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">Full URL Template</label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-blue-500 focus:outline-none"
                                  placeholder="e.g. https://api.stripe.com/v1/customers/{{ form.customerId }}"
                                  value={step.restUrl || ""}
                                  onInput={(e) => updateStep(index(), "restUrl", e.currentTarget.value)}
                                />
                              </div>
                              <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div>
                                  <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">HTTP Method</label>
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                                    value={step.restMethod || "GET"}
                                    onChange={(e) => updateStep(index(), "restMethod", e.currentTarget.value)}
                                  >
                                    <option value="GET">GET</option>
                                    <option value="POST">POST</option>
                                    <option value="PUT">PUT</option>
                                    <option value="DELETE">DELETE</option>
                                    <option value="PATCH">PATCH</option>
                                  </select>
                                </div>
                                <div>
                                  <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">TLS Trust</label>
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
                                    value={step.caId ?? caId()}
                                    onChange={(e) => updateStep(index(), "caId", e.currentTarget.value)}
                                  >
                                    <option value="">None</option>
                                    <option value={ACCEPT_ALL_CA}>Accept All</option>
                                    <For each={savedCas()}>{(ca) => <option value={ca.id}>{ca.name}</option>}</For>
                                  </select>
                                </div>
                                <TimeoutOverrideField
                                  label="Timeout (ms)"
                                  placeholder="Default (15000ms)"
                                  value={step.timeoutMs}
                                  onChange={(ms) => updateStep(index(), "timeoutMs", ms)}
                                />
                              </div>

                              <StepAuthSettings
                                step={step}
                                index={index()}
                                updateStep={updateStep}
                                connections={connections() || []}
                                allSteps={steps}
                                onPrefetch={(cId) => prefetchConnectionToken(cId, true)}
                                onRefresh={() => refetchConnections()}
                                isLoading={connections.loading}
                              />

                              <IdpTokenInsertBar
                                step={step}
                                index={index()}
                                updateStep={updateStep}
                                connections={connections() || []}
                                prefetchedTokens={prefetchedTokens()}
                                onPrefetch={(cId) => prefetchConnectionToken(cId, true)}
                                onInsertAtCursor={insertTextAtCursor}
                              />

                              <div>
                                <div class="flex items-center justify-between mb-1">
                                  <label class="text-xs font-semibold text-[#8b8b9e]">Headers Template (JSON)</label>
                                  <span class="text-[10px] text-blue-400 font-mono">{"{ \"Authorization\": \"Bearer {{ token }}\" }"}</span>
                                </div>
                                <textarea
                                  class="h-20 w-full resize-y font-mono text-sm rounded-lg border border-[#2a2a3a] bg-[#151520] p-2.5 text-emerald-300 focus:border-emerald-500 focus:outline-none"
                                  placeholder='{ "Content-Type": "application/json" }'
                                  value={step.headersTemplate || "{}"}
                                  onInput={(e) => updateStep(index(), "headersTemplate", e.currentTarget.value)}
                                />
                              </div>
                            </div>
                          </Show>

                          {/* Request Body Template (Common to both if method has body) */}
                          <Show when={step.restMethod !== "GET" && step.restMethod !== "DELETE"}>
                            <div>
                              <div class="flex items-center justify-between mb-1">
                                <label class="text-xs font-semibold text-[#8b8b9e]">Request Body Template (JSON)</label>
                                <span class="text-[10px] text-blue-400 font-mono">Supports {"{{ variables }}"}</span>
                              </div>
                              <textarea
                                class="h-32 w-full resize-y font-mono text-sm rounded-lg border border-[#2a2a3a] bg-[#151520] p-3 text-emerald-300 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                                value={step.requestBodyTemplate || ""}
                                onInput={(e) => updateStep(index(), "requestBodyTemplate", e.currentTarget.value)}
                              />
                            </div>
                          </Show>

                          {/* Quick S3 File Reference Picker for HTTP / REST requests */}
                          <S3FilePicker
                            mode="quick_insert"
                            connections={connections() || []}
                            onInsertReference={(ref) => {
                              if (step.restMethod === "GET" || step.restMethod === "DELETE") {
                                const curUrl = step.restUrl || "";
                                const sep = curUrl.includes("?") ? "&" : "?";
                                updateStep(index(), "restUrl", `${curUrl}${sep}file=${encodeURIComponent(ref)}`);
                                return;
                              }
                              const current = step.requestBodyTemplate || "{}";
                              try {
                                const parsed = JSON.parse(current);
                                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                                  const fileField = Object.keys(parsed).find((k) => /file|uri|path|key|s3|url/i.test(k)) || "file";
                                  parsed[fileField] = ref;
                                  updateStep(index(), "requestBodyTemplate", JSON.stringify(parsed, null, 2));
                                  return;
                                }
                              } catch {}
                              updateStep(index(), "requestBodyTemplate", JSON.stringify({ file: ref }, null, 2));
                            }}
                          />
                        </div>
                      );
                    })()}
                  </Show>

                  {/* S3 Storage Files Step Configuration */}
                  <Show when={step.type === "s3"}>
                    {(() => {
                      const isCustom = () => {
                        if (step.connectionMode === "custom") return true;
                        if (step.connectionMode === "saved") return false;
                        if (step.connectionId) return false;
                        if (step.s3Endpoint || step.s3Bucket) return true;
                        return !(connections() || []).some((c: any) => c.type === "s3");
                      };

                      return (
                        <div class="mb-4 space-y-4">
                          {/* Zero-Copy Info Banner */}
                          <div class="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-200 flex items-start gap-2.5">
                            <span class="text-base leading-none mt-0.5">🪣</span>
                            <div class="space-y-1">
                              <div class="font-bold text-amber-300">Zero-Copy S3 File Reference Step</div>
                              <p class="text-[11px] text-amber-200/80">
                                Lists or selects filenames from S3 and outputs <code class="font-mono text-amber-300">s3://bucket/key</code> URIs and filenames so downstream HTTP/REST &amp; gRPC services can read directly from S3 without streaming binary files through the Node/Bun app.
                              </p>
                              <div class="flex flex-wrap gap-1.5 pt-1 font-mono text-[10px] text-amber-300">
                                <span class="px-1.5 py-0.5 rounded bg-black/40 border border-amber-500/30">{`{{ steps.${step.id}.response.uri }}`}</span>
                                <span class="px-1.5 py-0.5 rounded bg-black/40 border border-amber-500/30">{`{{ steps.${step.id}.response.uris }}`}</span>
                                <span class="px-1.5 py-0.5 rounded bg-black/40 border border-amber-500/30">{`{{ steps.${step.id}.response.filename }}`}</span>
                                <span class="px-1.5 py-0.5 rounded bg-black/40 border border-amber-500/30">{`{{ steps.${step.id}.response.files }}`}</span>
                              </div>
                            </div>
                          </div>

                          {/* Connection Mode Toggle */}
                          <div class="flex flex-wrap items-center justify-between gap-2 p-2 rounded-xl bg-[#141420] border border-[#2a2a3a]">
                            <div class="flex items-center gap-2">
                              <span class="text-xs font-semibold text-[#8b8b9e]">Connection Mode:</span>
                              <span class="text-[10px] text-[#5b5b6e]">
                                {isCustom() ? "Directly configuring S3 endpoint & credentials for this step" : "Using preconfigured S3 profile from /connections"}
                              </span>
                            </div>
                            <div class="inline-flex rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "saved");
                                  if (!step.connectionId) {
                                    const first = (connections() || []).find((c: any) => c.type === "s3");
                                    if (first) updateStep(index(), "connectionId", first.id);
                                  }
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${!isCustom() ? "bg-amber-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                📦 Saved Connection
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "custom");
                                  updateStep(index(), "connectionId", undefined);
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${isCustom() ? "bg-amber-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                ⚙️ Custom Configuration
                              </button>
                            </div>
                          </div>

                          {/* Saved Connection View */}
                          <Show when={!isCustom()}>
                            <div class="space-y-3">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">Select Saved S3 Connection</label>
                                <Show
                                  when={(connections() || []).filter((c: any) => c.type === "s3").length > 0}
                                  fallback={
                                    <div class="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300 flex items-center justify-between">
                                      <span>No saved S3 connections found in <code>/connections</code>.</span>
                                      <a href="/connections" target="_blank" class="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 rounded-lg font-medium transition-colors">
                                        + Create S3 Connection ↗
                                      </a>
                                    </div>
                                  }
                                >
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-amber-500 focus:outline-none"
                                    value={step.connectionId || ""}
                                    onChange={(e) => updateStep(index(), "connectionId", e.currentTarget.value)}
                                  >
                                    <option value="" disabled={Boolean(step.connectionId)}>Choose a saved S3 connection...</option>
                                    <For each={(connections() || []).filter((c: any) => c.type === "s3")}>
                                      {(conn: any) => (
                                        <option value={conn.id}>🪣 {conn.name} (s3://{conn.bucket || "bucket"})</option>
                                      )}
                                    </For>
                                  </select>
                                </Show>
                              </div>

                              <Show when={step.connectionId}>
                                {(() => {
                                  const conn = () => (connections() || []).find((c: any) => c.id === step.connectionId);
                                  return (
                                    <Show when={conn()}>
                                      <div class="p-3 rounded-xl bg-gradient-to-r from-amber-500/10 to-orange-500/5 border border-amber-500/30 text-xs flex items-center justify-between">
                                        <div class="flex items-center gap-3">
                                          <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500/20 text-amber-400 text-sm">🪣</span>
                                          <div>
                                            <div class="font-semibold text-white">{(conn() as any).name}</div>
                                            <div class="text-[11px] font-mono text-[#8b8b9e]">
                                              s3://{(conn() as any).bucket}{(conn() as any).prefix ? `/${(conn() as any).prefix}` : ""} • {(conn() as any).endpoint}
                                            </div>
                                          </div>
                                        </div>
                                        <a href="/connections" target="_blank" class="text-[11px] text-amber-400 hover:text-amber-300 font-medium underline">
                                          Manage ↗
                                        </a>
                                      </div>
                                    </Show>
                                  );
                                })()}
                              </Show>

                              {/* Collapsible Overrides */}
                              <details class="group rounded-xl border border-[#2a2a3a]/60 bg-[#12121c] p-3 text-xs">
                                <summary class="cursor-pointer font-medium text-[#8b8b9e] hover:text-white flex items-center justify-between list-none select-none">
                                  <span class="flex items-center gap-1.5">
                                    <span class="text-[10px] group-open:rotate-90 transition-transform">▶</span>
                                    <span>Advanced S3 Connection Overrides (Optional)</span>
                                  </span>
                                  <span class="text-[10px] text-[#5b5b6e]">Leave blank to use connection defaults</span>
                                </summary>
                                <div class="mt-3 pt-3 border-t border-[#2a2a3a] space-y-3">
                                  <div class="grid grid-cols-2 gap-3">
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Bucket Name</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                        placeholder="Inherited from connection (supports {{ variables }})"
                                        value={step.s3Bucket || ""}
                                        onInput={(e) => updateStep(index(), "s3Bucket", e.currentTarget.value)}
                                      />
                                    </div>
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override S3 Endpoint URL</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                        placeholder="Inherited from connection"
                                        value={step.s3Endpoint || ""}
                                        onInput={(e) => updateStep(index(), "s3Endpoint", e.currentTarget.value)}
                                      />
                                    </div>
                                  </div>
                                  <div class="grid grid-cols-2 gap-3">
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Access Key ID</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                        placeholder="Inherited"
                                        value={step.s3AccessKeyId || ""}
                                        onInput={(e) => updateStep(index(), "s3AccessKeyId", e.currentTarget.value)}
                                      />
                                    </div>
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Secret Access Key</label>
                                      <input
                                        type="password"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                        placeholder="Inherited"
                                        value={step.s3SecretAccessKey || ""}
                                        onInput={(e) => updateStep(index(), "s3SecretAccessKey", e.currentTarget.value)}
                                      />
                                    </div>
                                  </div>
                                </div>
                              </details>
                            </div>
                          </Show>

                          {/* Custom Manual Configuration View */}
                          <Show when={isCustom()}>
                            <div class="space-y-3">
                              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                <div class="sm:col-span-2">
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">S3 Endpoint URL</label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                                    placeholder="https://s3.amazonaws.com or http://localhost:9000"
                                    value={step.s3Endpoint || ""}
                                    onInput={(e) => updateStep(index(), "s3Endpoint", e.currentTarget.value)}
                                  />
                                </div>
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Region</label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                                    placeholder="us-east-1"
                                    value={step.s3Region || ""}
                                    onInput={(e) => updateStep(index(), "s3Region", e.currentTarget.value)}
                                  />
                                </div>
                              </div>
                              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Bucket Name <span class="text-[10px] text-[#5b5b6e]">(supports {'{{ vars }}'})</span></label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                                    placeholder="my-data-bucket"
                                    value={step.s3Bucket || ""}
                                    onInput={(e) => updateStep(index(), "s3Bucket", e.currentTarget.value)}
                                  />
                                </div>
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Access Key ID</label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                                    placeholder="AKIA..."
                                    value={step.s3AccessKeyId || ""}
                                    onInput={(e) => updateStep(index(), "s3AccessKeyId", e.currentTarget.value)}
                                  />
                                </div>
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Secret Access Key</label>
                                  <input
                                    type="password"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                                    placeholder="••••••••"
                                    value={step.s3SecretAccessKey || ""}
                                    onInput={(e) => updateStep(index(), "s3SecretAccessKey", e.currentTarget.value)}
                                  />
                                </div>
                              </div>
                            </div>
                          </Show>

                          {/* Common S3 Filter & Output Format Controls */}
                          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <div>
                              <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                Folder Prefix <span class="text-[10px] text-[#5b5b6e]">(supports {'{{ vars }}'})</span>
                              </label>
                              <input
                                type="text"
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                                placeholder="e.g. incoming/2026/"
                                value={step.s3Prefix || ""}
                                onInput={(e) => updateStep(index(), "s3Prefix", e.currentTarget.value)}
                              />
                            </div>
                            <div>
                              <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                Filename / Pattern Filter <span class="text-[10px] text-[#5b5b6e]">(glob or substring)</span>
                              </label>
                              <input
                                type="text"
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                                placeholder="e.g. *.csv or {{ form.filename }}"
                                value={step.s3Pattern || ""}
                                onInput={(e) => updateStep(index(), "s3Pattern", e.currentTarget.value)}
                              />
                            </div>
                            <div>
                              <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                Primary <code class="font-mono text-amber-300">.file / .files</code> Format
                              </label>
                              <select
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-amber-500 focus:outline-none"
                                value={step.s3OutputFormat || "uri"}
                                onChange={(e) => updateStep(index(), "s3OutputFormat", e.currentTarget.value)}
                              >
                                <option value="uri">S3 URI (s3://bucket/folder/file.ext)</option>
                                <option value="key">Object Key (folder/file.ext)</option>
                                <option value="filename">Basename Only (file.ext)</option>
                              </select>
                            </div>
                          </div>

                          {/* Interactive S3 Bucket Browser & File Selector */}
                          <S3FilePicker
                            mode="step"
                            connections={connections() || []}
                            connectionId={step.connectionId}
                            endpoint={step.s3Endpoint}
                            region={step.s3Region}
                            bucket={step.s3Bucket}
                            accessKeyId={step.s3AccessKeyId}
                            secretAccessKey={step.s3SecretAccessKey}
                            prefix={step.s3Prefix}
                            pattern={step.s3Pattern}
                            forcePathStyle={step.s3ForcePathStyle}
                            caId={step.caId}
                            acceptInvalidCert={step.acceptInvalidCert}
                            selectedKeys={step.s3SelectedKeys || []}
                            onChangeSelectedKeys={(keys) => updateStep(index(), "s3SelectedKeys", keys)}
                          />
                        </div>
                      );
                    })()}
                  </Show>

                  {/* Dedicated Authentication (Login / OAuth) Step Configuration */}
                  <Show when={step.type === "oauth_token"}>
                    <AuthStepEditor
                      step={step}
                      connections={connections() || []}
                      connectionsLoading={connections.loading}
                      prefetchedTokens={prefetchedTokens()}
                      onUpdate={(field, val) => updateStep(index(), field, val)}
                      onUpdateMany={(patch) => setSteps(index(), patch)}
                      onPrefetch={(cId, force) => prefetchConnectionToken(cId, force)}
                      onRefreshConnections={() => refetchConnections()}
                    />
                  </Show>

                  {/* Database Query Config */}
                  
                  {/* Visual Data Transformer + JSONata Editor */}
                  <Show when={step.type === "transform"}>
                    <TransformStepEditor
                      step={step}
                      runLogs={runData()?.logs || []}
                      onUpdate={(field, val) => updateStep(index(), field, val)}
                      onUpdateMany={(patch) => setSteps(index(), patch)}
                    />
                  </Show>

                  {/* Loop / For Each Item Editor */}
                  <Show when={step.type === "loop"}>
                    <LoopStepEditor
                      step={step}
                      allSteps={steps}
                      runLogs={runData()?.logs || []}
                      onUpdate={(field, val) => updateStep(index(), field, val)}
                    />
                  </Show>

                  {/* Join / Merge Parallel Branches Editor */}
                  <Show when={step.type === "join"}>
                    <JoinStepEditor
                      step={step}
                      allSteps={steps}
                      runLogs={runData()?.logs || []}
                      onUpdate={(field, val) => updateStep(index(), field, val)}
                    />
                  </Show>

                  {/* Timer / Delay Step Editor */}
                  <Show when={step.type === "timer"}>
                    <TimerStepEditor
                      step={step}
                      onUpdate={(field, val) => updateStep(index(), field, val)}
                    />
                  </Show>

                  {/* Text / Regex / PEM Pipeline Step Configuration */}
                  <Show when={step.type === "text_transform"}>
                    {(() => {
                      const SAMPLE_OPENBAO_JSON = {
                        data: {
                          ca_chain: [
                            "-----BEGIN CERTIFICATE-----\\nMIIBszCCAVmgAwIBAgIUOpenBaoRootCAExample111111111111\\n-----END CERTIFICATE-----",
                            "-----BEGIN CERTIFICATE-----\\nMIIBszCCAVmgAwIBAgIUOpenBaoIntermediateCA22222222222\\n-----END CERTIFICATE-----"
                          ],
                          certificate: "-----BEGIN CERTIFICATE-----\\nMIIBszCCAVmgAwIBAgIUOpenBaoLeafCert33333333333333333\\n-----END CERTIFICATE-----"
                        }
                      };

                      const upstreamStepId = () => (step.sourceStepIds || [])[0] || "";
                      const upstreamLog = createMemo(() => {
                        const sId = upstreamStepId();
                        if (!sId) return null;
                        return (runData()?.logs || []).find((l: any) => l.stepId === sId);
                      });
                      const upstreamFields = createMemo(() => {
                        const uLog = upstreamLog();
                        if (!uLog || uLog.status !== "success" || !uLog.response) return [];
                        return collectFieldNames(uLog.response);
                      });

                      const previewOutput = createMemo(() => {
                        try {
                          const uResp = upstreamLog()?.response ?? SAMPLE_OPENBAO_JSON;
                          const res = executeTextTransform(uResp, {
                            inputPath: step.textInputPath || "",
                            mode: step.textPipelineMode || "pipeline",
                            pipelineCommand: step.textPipelineCommand ?? `sed 's/\\\\n/\\n/g; s/["[],]//g' | grep -v '^[[:space:]]*$'`,
                            operations: step.textOperations || [],
                            outputFormat: step.textOutputFormat || "string",
                          });
                          return typeof res === "string" ? res : JSON.stringify(res, null, 2);
                        } catch (e: any) {
                          return `Preview Error: ${e.message || String(e)}`;
                        }
                      });

                      const addOperation = (opType: TextTransformOpType) => {
                        const current: TextTransformOperation[] = Array.isArray(step.textOperations) ? [...step.textOperations] : [];
                        const defaultOp: TextTransformOperation = {
                          id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                          type: opType,
                          ...(opType === "sed_replace" ? { pattern: `s/\\\\n/\\n/g; s/["[],]//g` } : {}),
                          ...(opType === "grep_filter" ? { pattern: "^[[:space:]]*$", invert: true } : {}),
                          ...(opType === "extract_path" ? { path: "data.ca_chain" } : {}),
                          ...(opType === "trim_lines" ? { removeEmptyLines: true } : {}),
                        };
                        updateStep(index(), "textOperations", [...current, defaultOp]);
                      };

                      const updateOperation = (opIdx: number, patch: Partial<TextTransformOperation>) => {
                        const current: TextTransformOperation[] = Array.isArray(step.textOperations) ? [...step.textOperations] : [];
                        if (!current[opIdx]) return;
                        current[opIdx] = { ...current[opIdx], ...patch };
                        updateStep(index(), "textOperations", current);
                      };

                      const removeOperation = (opIdx: number) => {
                        const current: TextTransformOperation[] = Array.isArray(step.textOperations) ? [...step.textOperations] : [];
                        updateStep(index(), "textOperations", current.filter((_, i) => i !== opIdx));
                      };

                      return (
                        <div class="rounded-xl border border-fuchsia-500/30 bg-[#140e1e] p-4 space-y-4">
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <p class="text-[11px] font-bold text-fuchsia-300 uppercase tracking-wider flex items-center gap-1.5">
                              <span>🧪</span> Text / Regex Pipeline Processor (sed / grep / PEM)
                            </p>
                            <div class="inline-flex rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-0.5">
                              <button
                                type="button"
                                onClick={() => updateStep(index(), "textPipelineMode", "pipeline")}
                                class={`px-2.5 py-1 rounded-md text-[10px] font-bold transition-all ${
                                  (step.textPipelineMode || "pipeline") === "pipeline"
                                    ? "bg-fuchsia-600 text-white shadow"
                                    : "text-[#8b8b9e] hover:text-white"
                                }`}
                              >
                                💻 Shell Pipeline (sed | grep)
                              </button>
                              <button
                                type="button"
                                onClick={() => updateStep(index(), "textPipelineMode", "operations")}
                                class={`px-2.5 py-1 rounded-md text-[10px] font-bold transition-all ${
                                  step.textPipelineMode === "operations"
                                    ? "bg-fuchsia-600 text-white shadow"
                                    : "text-[#8b8b9e] hover:text-white"
                                }`}
                              >
                                🧱 Visual Chained Rules
                              </button>
                            </div>
                          </div>

                          {/* Quick Presets */}
                          <div>
                            <label class="mb-1.5 block text-xs text-[#8b8b9e]">One-Click Presets</label>
                            <div class="flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "textPipelineMode", "pipeline");
                                  if (!step.textInputPath) updateStep(index(), "textInputPath", "data.ca_chain");
                                  updateStep(index(), "textPipelineCommand", `sed 's/\\\\n/\\n/g; s/["[],]//g' | grep -v '^[[:space:]]*$'`);
                                  updateStep(index(), "textOutputFormat", "string");
                                }}
                                class="px-2.5 py-1 rounded-lg bg-[#241634] hover:bg-[#321e48] border border-fuchsia-500/30 text-[10px] font-medium text-fuchsia-200"
                              >
                                🔐 OpenBao CA Chain ➔ PEM (sed + grep)
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "textPipelineMode", "operations");
                                  updateStep(index(), "textOperations", [
                                    { id: "op_pem", type: "pem_normalize" },
                                  ]);
                                  updateStep(index(), "textOutputFormat", "string");
                                }}
                                class="px-2.5 py-1 rounded-lg bg-[#241634] hover:bg-[#321e48] border border-fuchsia-500/30 text-[10px] font-medium text-fuchsia-200"
                              >
                                📜 Auto-Normalize PEM Certificate / Key
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "textPipelineMode", "pipeline");
                                  updateStep(index(), "textPipelineCommand", `sed 's/\\\\n/\\n/g' | grep -v '^[[:space:]]*$'`);
                                  updateStep(index(), "textOutputFormat", "string");
                                }}
                                class="px-2.5 py-1 rounded-lg bg-[#241634] hover:bg-[#321e48] border border-fuchsia-500/30 text-[10px] text-fuchsia-200"
                              >
                                🧹 Unescape \n &amp; Strip Empty Lines
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "textPipelineMode", "operations");
                                  updateStep(index(), "textOperations", [
                                    { id: "op_b64", type: "base64_decode" },
                                    { id: "op_trim", type: "trim_lines", removeEmptyLines: true },
                                  ]);
                                  updateStep(index(), "textOutputFormat", "string");
                                }}
                                class="px-2.5 py-1 rounded-lg bg-[#241634] hover:bg-[#321e48] border border-fuchsia-500/30 text-[10px] text-fuchsia-200"
                              >
                                🔓 Base64 Decode ➔ Clean Text
                              </button>
                            </div>
                          </div>

                          {/* Input JSON Path Extraction */}
                          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <div class="sm:col-span-2">
                              <label class="mb-1 flex items-center justify-between text-xs text-[#8b8b9e]">
                                <span>Extract JSON Field Path (optional)</span>
                                <span class="text-[9px] text-[#5b5b6e]">Leave empty to process entire upstream response</span>
                              </label>
                              <input
                                type="text"
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-3 py-2 text-xs text-fuchsia-200 font-mono focus:border-fuchsia-500 focus:outline-none"
                                placeholder="e.g. data.ca_chain or data.certificate"
                                value={step.textInputPath || ""}
                                onInput={(e) => updateStep(index(), "textInputPath", e.currentTarget.value)}
                              />
                              <Show when={upstreamFields().length > 0}>
                                <div class="mt-1.5 flex flex-wrap items-center gap-1">
                                  <span class="text-[9px] text-[#6b6b80]">Upstream fields:</span>
                                  <For each={upstreamFields().slice(0, 8)}>
                                    {(f) => (
                                      <button
                                        type="button"
                                        onClick={() => updateStep(index(), "textInputPath", f.path)}
                                        class="px-1.5 py-0.5 rounded bg-[#1c1628] hover:bg-fuchsia-500/20 border border-[#2a2a3a] text-[9px] font-mono text-fuchsia-300"
                                      >
                                        {f.path}
                                      </button>
                                    )}
                                  </For>
                                </div>
                              </Show>
                            </div>

                            <div>
                              <label class="mb-1 block text-xs text-[#8b8b9e]">Output Format</label>
                              <select
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-3 py-2 text-xs text-white focus:border-fuchsia-500 focus:outline-none"
                                value={step.textOutputFormat || "string"}
                                onChange={(e) => updateStep(index(), "textOutputFormat", e.currentTarget.value)}
                              >
                                <option value="string">Raw Text / PEM String</option>
                                <option value="object">Object (&#123; text, pem, lines, lineCount &#125;)</option>
                                <option value="lines">Array of Lines (string[])</option>
                                <option value="json">Parse as JSON</option>
                              </select>
                            </div>
                          </div>

                          {/* Mode 1: Shell Pipeline Command */}
                          <Show when={(step.textPipelineMode || "pipeline") === "pipeline"}>
                            <div>
                              <label class="mb-1 flex items-center justify-between text-xs text-[#8b8b9e]">
                                <span>Pipeline Expression (sed / grep / tr)</span>
                                <span class="text-[9px] text-[#5b5b6e]">Executed safely in-memory (no external shell needed)</span>
                              </label>
                              <textarea
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-3 text-xs text-fuchsia-200 font-mono focus:border-fuchsia-500 focus:outline-none resize-y"
                                rows="3"
                                placeholder={`sed 's/\\\\n/\\n/g; s/["[],]//g' | grep -v '^[[:space:]]*$'`}
                                value={step.textPipelineCommand ?? `sed 's/\\\\n/\\n/g; s/["[],]//g' | grep -v '^[[:space:]]*$'`}
                                onInput={(e) => updateStep(index(), "textPipelineCommand", e.currentTarget.value)}
                              />
                              <p class="mt-1 text-[10px] text-[#6b6b80]">
                                Supports <code class="text-fuchsia-300">sed 's/pattern/replacement/g; ...'</code>, <code class="text-fuchsia-300">grep</code> / <code class="text-fuchsia-300">grep -v</code>, POSIX classes like <code class="text-fuchsia-300">[[:space:]]</code>, and ignores filenames/redirections like <code class="text-fuchsia-300">&gt; fixed_ca.pem</code>.
                              </p>
                            </div>
                          </Show>

                          {/* Mode 2: Visual Chained Operations */}
                          <Show when={step.textPipelineMode === "operations"}>
                            <div class="space-y-2.5">
                              <div class="flex flex-wrap items-center justify-between gap-2">
                                <span class="text-xs text-[#8b8b9e]">Chained Transformation Rules ({(step.textOperations || []).length})</span>
                                <div class="flex flex-wrap gap-1">
                                  <button type="button" onClick={() => addOperation("pem_normalize")} class="px-2 py-1 rounded bg-fuchsia-600/20 hover:bg-fuchsia-600/30 border border-fuchsia-500/40 text-[10px] text-fuchsia-200">+ PEM Normalize</button>
                                  <button type="button" onClick={() => addOperation("sed_replace")} class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2a243a] border border-[#2a2a3a] text-[10px] text-purple-200">+ sed Replace</button>
                                  <button type="button" onClick={() => addOperation("grep_filter")} class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2a243a] border border-[#2a2a3a] text-[10px] text-purple-200">+ grep Filter</button>
                                  <button type="button" onClick={() => addOperation("unescape")} class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2a243a] border border-[#2a2a3a] text-[10px] text-purple-200">+ Unescape \n</button>
                                  <button type="button" onClick={() => addOperation("base64_decode")} class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2a243a] border border-[#2a2a3a] text-[10px] text-purple-200">+ Base64 Decode</button>
                                  <button type="button" onClick={() => addOperation("trim_lines")} class="px-2 py-1 rounded bg-[#1e1a2a] hover:bg-[#2a243a] border border-[#2a2a3a] text-[10px] text-purple-200">+ Trim Lines</button>
                                </div>
                              </div>

                              <Show when={(step.textOperations || []).length > 0} fallback={
                                <div class="p-3 rounded-lg border border-dashed border-[#2a2a3a] text-center text-[11px] text-[#6b6b80]">
                                  No operations added yet. Click a button above to chain rules.
                                </div>
                              }>
                                <div class="space-y-2">
                                  <Index each={step.textOperations || []}>
                                    {(op, opIdx) => (
                                      <div class="p-2.5 rounded-lg bg-[#0d0a14] border border-[#2a2a3a] flex flex-wrap items-center gap-2">
                                        <span class="text-[10px] font-bold text-fuchsia-400 font-mono w-5">#{opIdx + 1}</span>
                                        <select
                                          class="bg-[#181424] border border-[#2a2a3a] rounded px-2 py-1 text-xs text-white focus:border-fuchsia-500 outline-none"
                                          value={op().type}
                                          onChange={(e) => updateOperation(opIdx, { type: e.currentTarget.value as TextTransformOpType })}
                                        >
                                          <option value="pem_normalize">📜 PEM Certificate Normalizer</option>
                                          <option value="sed_replace">✂️ sed Replace (s/.../.../g or Regex)</option>
                                          <option value="grep_filter">🔍 grep Line Filter</option>
                                          <option value="unescape">🧹 Unescape (\n, \t, \")</option>
                                          <option value="extract_path">📂 Extract JSON Path</option>
                                          <option value="base64_decode">🔓 Base64 Decode</option>
                                          <option value="base64_encode">🔒 Base64 Encode</option>
                                          <option value="trim_lines">📐 Trim &amp; Remove Blank Lines</option>
                                        </select>

                                        <Show when={op().type === "sed_replace"}>
                                          <input
                                            type="text"
                                            class="flex-1 min-w-[180px] rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-fuchsia-200 font-mono"
                                            placeholder={`s/\\\\n/\\n/g; s/["[],]//g`}
                                            value={op().pattern || ""}
                                            onInput={(e) => updateOperation(opIdx, { pattern: e.currentTarget.value })}
                                          />
                                        </Show>

                                        <Show when={op().type === "grep_filter"}>
                                          <input
                                            type="text"
                                            class="flex-1 min-w-[150px] rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-fuchsia-200 font-mono"
                                            placeholder="^[[:space:]]*$"
                                            value={op().pattern || ""}
                                            onInput={(e) => updateOperation(opIdx, { pattern: e.currentTarget.value })}
                                          />
                                          <label class="inline-flex items-center gap-1 text-[10px] text-[#8b8b9e] cursor-pointer">
                                            <input
                                              type="checkbox"
                                              checked={Boolean(op().invert)}
                                              onChange={(e) => updateOperation(opIdx, { invert: e.currentTarget.checked })}
                                            />
                                            <span>Invert (-v)</span>
                                          </label>
                                        </Show>

                                        <Show when={op().type === "extract_path"}>
                                          <input
                                            type="text"
                                            class="flex-1 min-w-[150px] rounded border border-[#2a2a3a] bg-[#0a0a0f] px-2.5 py-1 text-xs text-fuchsia-200 font-mono"
                                            placeholder="data.ca_chain"
                                            value={op().path || ""}
                                            onInput={(e) => updateOperation(opIdx, { path: e.currentTarget.value })}
                                          />
                                        </Show>

                                        <button
                                          type="button"
                                          onClick={() => removeOperation(opIdx)}
                                          class="ml-auto px-2 py-0.5 rounded bg-red-500/10 hover:bg-red-500/20 text-red-300 text-[10px]"
                                          title="Remove operation"
                                        >
                                          ✕
                                        </button>
                                      </div>
                                    )}
                                  </Index>
                                </div>
                              </Show>
                            </div>
                          </Show>

                          {/* Live Output Preview */}
                          <div class="pt-2 border-t border-[#2a2a3a]/60">
                            <div class="flex items-center justify-between mb-1">
                              <span class="text-[10px] font-bold text-emerald-400 uppercase tracking-wider flex items-center gap-1.5">
                                <span>⚡ Live Transformation Preview</span>
                                <span class="text-[9px] text-[#6b6b80] font-normal">
                                  ({upstreamLog()?.response ? `using ${upstreamStepId()} output` : "using sample OpenBao ca_chain JSON"})
                                </span>
                              </span>
                              <span class="text-[9px] text-[#6b6b80] font-mono">
                                Downstream var: &#123;&#123; steps.{step.id}.response &#125;&#125;
                              </span>
                            </div>
                            <pre class="text-[11px] font-mono text-emerald-300 bg-[#08080c] p-2.5 rounded-lg border border-emerald-500/20 max-h-[140px] overflow-auto whitespace-pre-wrap break-all custom-scrollbar">
                              {previewOutput()}
                            </pre>
                          </div>
                        </div>
                      );
                    })()}
                  </Show>

                  <Show when={step.type === "database"}>
                    {(() => {
                      const isCustom = () => {
                        if (step.connectionMode === "custom") return true;
                        if (step.connectionMode === "saved") return false;
                        if (step.connectionId) return false;
                        if (step.databaseUrl || step.databaseName || step.databaseUser) return true;
                        return !(connections() || []).some((c: any) => c.type === "surrealdb");
                      };

                      return (
                        <div class="mb-4 space-y-4">
                          {/* Connection Mode Toggle */}
                          <div class="flex flex-wrap items-center justify-between gap-2 p-2 rounded-xl bg-[#141420] border border-[#2a2a3a]">
                            <div class="flex items-center gap-2">
                              <span class="text-xs font-semibold text-[#8b8b9e]">Connection Mode:</span>
                              <span class="text-[10px] text-[#5b5b6e]">
                                {isCustom() ? "Directly configuring host & credentials for this step" : "Using preconfigured profile from /connections"}
                              </span>
                            </div>
                            <div class="inline-flex rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "saved");
                                  updateStep(index(), "databaseUser", undefined);
                                  updateStep(index(), "databasePass", undefined);
                                  if (!step.connectionId) {
                                    const first = (connections() || []).find((c: any) => c.type === "surrealdb");
                                    if (first) updateStep(index(), "connectionId", first.id);
                                  }
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${!isCustom() ? "bg-red-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                📦 Saved Connection
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "custom");
                                  updateStep(index(), "connectionId", undefined);
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${isCustom() ? "bg-red-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                ⚙️ Custom Configuration
                              </button>
                            </div>
                          </div>

                          {/* Saved Connection View */}
                          <Show when={!isCustom()}>
                            <div class="space-y-3">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">Select Saved SurrealDB Connection</label>
                                <Show
                                  when={(connections() || []).filter((c: any) => c.type === "surrealdb").length > 0}
                                  fallback={
                                    <div class="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300 flex items-center justify-between">
                                      <span>No saved SurrealDB connections found in <code>/connections</code>.</span>
                                      <a href="/connections" target="_blank" class="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 rounded-lg font-medium transition-colors">
                                        + Create Connection ↗
                                      </a>
                                    </div>
                                  }
                                >
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-red-500 focus:outline-none"
                                    value={step.connectionId || ""}
                                    onChange={(e) => {
                                      updateStep(index(), "connectionId", e.currentTarget.value);
                                      updateStep(index(), "databaseUser", undefined);
                                      updateStep(index(), "databasePass", undefined);
                                    }}
                                  >
                                    <option value="" disabled={Boolean(step.connectionId)}>Choose a saved connection...</option>
                                    <For each={(connections() || []).filter((c: any) => c.type === "surrealdb")}>
                                      {(conn: any) => (
                                        <option value={conn.id}>🛢️ {conn.name}{conn.url ? ` (${conn.url})` : ""}</option>
                                      )}
                                    </For>
                                  </select>
                                </Show>
                              </div>

                              <Show when={step.connectionId}>
                                {(() => {
                                  const conn = () => (connections() || []).find((c: any) => c.id === step.connectionId);
                                  return (
                                    <Show when={conn()}>
                                      <div class="p-3 rounded-xl bg-gradient-to-r from-emerald-500/10 to-teal-500/5 border border-emerald-500/30 text-xs flex items-center justify-between">
                                        <div class="flex items-center gap-3">
                                          <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-400 text-sm">🛢️</span>
                                          <div>
                                            <div class="font-semibold text-white">{(conn() as any).name}</div>
                                            <div class="text-[11px] font-mono text-[#8b8b9e]">
                                              {(conn() as any).url}
                                              <Show when={(conn() as any).namespace || (conn() as any).database}>
                                                <span class="ml-2 text-emerald-400 font-semibold">ns: {(conn() as any).namespace} / db: {(conn() as any).database}</span>
                                              </Show>
                                              <span class="ml-2 text-cyan-300 font-semibold uppercase">
                                                user: {(conn() as any).authLevel || "auto"}
                                              </span>
                                            </div>
                                          </div>
                                        </div>
                                        <a href="/connections" target="_blank" class="text-[11px] text-emerald-400 hover:text-emerald-300 font-medium underline">
                                          Manage ↗
                                        </a>
                                      </div>
                                    </Show>
                                  );
                                })()}
                              </Show>

                              {/* Collapsible Advanced Overrides */}
                              <details
                                open={Boolean(
                                  step.databaseUrl ||
                                    step.databaseNs ||
                                    step.databaseName ||
                                    step.databaseAuthLevel ||
                                    step.databaseUser ||
                                    step.databasePass ||
                                    step.timeoutMs
                                )}
                                class="group rounded-xl border border-[#2a2a3a]/60 bg-[#12121c] p-3 text-xs"
                              >
                                <summary class="cursor-pointer font-medium text-[#8b8b9e] hover:text-white flex items-center justify-between list-none select-none">
                                  <span class="flex items-center gap-1.5">
                                    <span class="text-[10px] group-open:rotate-90 transition-transform">▶</span>
                                    <span>Advanced Connection Overrides (Optional)</span>
                                    <Show
                                      when={Boolean(
                                        step.databaseUrl ||
                                          step.databaseNs ||
                                          step.databaseName ||
                                          step.databaseAuthLevel ||
                                          step.databaseUser ||
                                          step.databasePass ||
                                          step.timeoutMs
                                      )}
                                    >
                                      <span class="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/30 text-[10px] text-amber-300 font-semibold">
                                        ⚠️ Overrides Active
                                      </span>
                                    </Show>
                                  </span>
                                  <span class="flex items-center gap-2">
                                    <Show
                                      when={Boolean(
                                        step.databaseUrl ||
                                          step.databaseNs ||
                                          step.databaseName ||
                                          step.databaseAuthLevel ||
                                          step.databaseUser ||
                                          step.databasePass ||
                                          step.timeoutMs
                                      )}
                                    >
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          updateStep(index(), "databaseUrl", undefined);
                                          updateStep(index(), "databaseNs", undefined);
                                          updateStep(index(), "databaseName", undefined);
                                          updateStep(index(), "databaseAuthLevel", undefined);
                                          updateStep(index(), "databaseUser", undefined);
                                          updateStep(index(), "databasePass", undefined);
                                          updateStep(index(), "timeoutMs", undefined);
                                        }}
                                        class="px-2 py-0.5 rounded bg-red-500/20 hover:bg-red-500/30 border border-red-500/30 text-[10px] text-red-300 font-semibold"
                                      >
                                        Clear Overrides
                                      </button>
                                    </Show>
                                    <span class="text-[10px] text-[#5b5b6e]">Leave blank to use connection defaults</span>
                                  </span>
                                </summary>
                                <div class="mt-3 pt-3 border-t border-[#2a2a3a] space-y-3">
                                  <div class="grid grid-cols-3 gap-3">
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override URL</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-red-500 focus:outline-none"
                                        placeholder="Inherited from connection"
                                        value={step.databaseUrl || ""}
                                        onInput={(e) => updateStep(index(), "databaseUrl", e.currentTarget.value)}
                                      />
                                    </div>
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Namespace</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-red-500 focus:outline-none"
                                        placeholder="Inherited from connection"
                                        value={step.databaseNs || ""}
                                        onInput={(e) => updateStep(index(), "databaseNs", e.currentTarget.value)}
                                      />
                                    </div>
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override User Scope</label>
                                      <select
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-red-500 focus:outline-none"
                                        value={step.databaseAuthLevel || ""}
                                        onChange={(e) =>
                                          updateStep(
                                            index(),
                                            "databaseAuthLevel",
                                            (e.currentTarget.value as any) || undefined
                                          )
                                        }
                                      >
                                        <option value="">Inherit from Connection</option>
                                        <option value="auto">🔄 Auto-Detect (DB → NS → Root)</option>
                                        <option value="namespace">🏢 Namespace User (ON NAMESPACE)</option>
                                        <option value="database">🗄️ Database User (ON DATABASE)</option>
                                        <option value="root">👑 Root User (ON ROOT)</option>
                                      </select>
                                    </div>
                                  </div>
                                  <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Database</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-red-500 focus:outline-none"
                                        placeholder="Inherited"
                                        value={step.databaseName || ""}
                                        onInput={(e) => updateStep(index(), "databaseName", e.currentTarget.value)}
                                      />
                                    </div>
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Username</label>
                                      <input
                                        type="text"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-red-500 focus:outline-none"
                                        placeholder="Inherited"
                                        value={step.databaseUser || ""}
                                        onInput={(e) => updateStep(index(), "databaseUser", e.currentTarget.value)}
                                      />
                                    </div>
                                    <div>
                                      <label class="mb-1 block text-[11px] text-[#8b8b9e]">Override Password</label>
                                      <input
                                        type="password"
                                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-red-500 focus:outline-none"
                                        placeholder="Inherited"
                                        value={step.databasePass || ""}
                                        onInput={(e) => updateStep(index(), "databasePass", e.currentTarget.value)}
                                      />
                                    </div>
                                    <TimeoutOverrideField
                                      label="Override Timeout (ms)"
                                      placeholder="Inherited / 8000ms"
                                      value={step.timeoutMs}
                                      onChange={(ms) => updateStep(index(), "timeoutMs", ms)}
                                    />
                                  </div>
                                </div>
                              </details>
                            </div>
                          </Show>

                          {/* Custom Manual Configuration View */}
                          <Show when={isCustom()}>
                            <div class="space-y-4">
                              <div class="grid grid-cols-3 gap-4">
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Connection URL <span class="text-[10px] text-[#5b5b6e]">(supports {'{{ variables }}'})</span></label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-red-500 focus:outline-none placeholder:text-[#5b5b6e]"
                                    placeholder="e.g. ws://127.0.0.1:8000/rpc"
                                    value={step.databaseUrl || ""}
                                    onInput={(e) => updateStep(index(), "databaseUrl", e.currentTarget.value)}
                                  />
                                </div>
                                
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Namespace <span class="text-[10px] text-[#5b5b6e]">(supports {'{{ variables }}'})</span></label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-red-500 focus:outline-none placeholder:text-[#5b5b6e]"
                                    placeholder="e.g. solidflow"
                                    value={step.databaseNs || ""}
                                    onInput={(e) => updateStep(index(), "databaseNs", e.currentTarget.value)}
                                  />
                                </div>

                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">User Scope / Auth Level</label>
                                  <select
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white focus:border-red-500 focus:outline-none"
                                    value={step.databaseAuthLevel || "auto"}
                                    onChange={(e) => updateStep(index(), "databaseAuthLevel", e.currentTarget.value as any)}
                                  >
                                    <option value="auto">🔄 Auto-Detect (DB → NS → Root)</option>
                                    <option value="namespace">🏢 Namespace User (ON NAMESPACE)</option>
                                    <option value="database">🗄️ Database User (ON DATABASE)</option>
                                    <option value="root">👑 Root User (ON ROOT)</option>
                                  </select>
                                </div>
                              </div>

                              <div class="grid grid-cols-1 md:grid-cols-4 gap-4">
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Database Name <span class="text-[10px] text-[#5b5b6e]">(supports {'{{ variables }}'})</span></label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-red-500 focus:outline-none placeholder:text-[#5b5b6e]"
                                    placeholder="e.g. main"
                                    value={step.databaseName || ""}
                                    onInput={(e) => updateStep(index(), "databaseName", e.currentTarget.value)}
                                  />
                                </div>

                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Username <span class="text-[10px] text-[#5b5b6e]">(supports {'{{ variables }}'})</span></label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-red-500 focus:outline-none placeholder:text-[#5b5b6e]"
                                    placeholder="e.g. admin"
                                    value={step.databaseUser || ""}
                                    onInput={(e) => updateStep(index(), "databaseUser", e.currentTarget.value)}
                                  />
                                </div>

                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">Password <span class="text-[10px] text-[#5b5b6e]">(supports {'{{ variables }}'})</span></label>
                                  <input
                                    type="password"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-red-500 focus:outline-none placeholder:text-[#5b5b6e]"
                                    placeholder="e.g. admin"
                                    value={step.databasePass || ""}
                                    onInput={(e) => updateStep(index(), "databasePass", e.currentTarget.value)}
                                  />
                                </div>
                                <TimeoutOverrideField
                                  label="Timeout (ms)"
                                  placeholder="Default (8000ms)"
                                  value={step.timeoutMs}
                                  onChange={(ms) => updateStep(index(), "timeoutMs", ms)}
                                />
                              </div>
                            </div>
                          </Show>
                          
                          {/* SurrealQL Query (Common to both modes) */}
                          <div>
                            <div class="flex items-center justify-between mb-1">
                              <label class="block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">SurrealQL Query</label>
                              <span class="text-[10px] text-blue-400 font-mono">Supports {"{{ variables }}"}</span>
                            </div>
                            <div class="relative group">
                              <div class="absolute -inset-0.5 rounded-lg bg-gradient-to-r from-red-600 to-orange-500 opacity-20 blur transition group-hover:opacity-40"></div>
                              <textarea
                                class="relative w-full h-32 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-3 text-sm font-mono text-red-300 focus:border-red-500 outline-none custom-scrollbar"
                                placeholder="SELECT * FROM users WHERE age > {{ steps.auth.response.min_age }};"
                                value={step.requestBodyTemplate || ""}
                                onInput={(e) => updateStep(index(), "requestBodyTemplate", e.currentTarget.value)}
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })()}
                  </Show>

                  {/* Authorization (AuthZEN / RRM / Cerbos) PDP Step Configuration */}
                  <Show when={step.type === "authz"}>
                    {(() => {
                      const provider = () => step.authzProvider || "authzen_grpc";
                      const isGrpcPdp = () => provider() === "authzen_grpc" || provider() === "rrm_grpc";
                      const onDeny = () => step.authzOnDeny || "enforce";
                      const isCustom = () => {
                        if (step.connectionMode === "custom") return true;
                        if (step.connectionMode === "saved") return false;
                        if (step.connectionId) return false;
                        return false;
                      };
                      const matchingConns = () =>
                        (connections() || []).filter((c: any) =>
                          isGrpcPdp() ? c.type === "grpc" : c.type === "http"
                        );

                      return (
                        <div class="mb-4 space-y-4">
                          {/* Provider & Enforcement Banner */}
                          <div class="p-3.5 rounded-xl bg-gradient-to-r from-emerald-500/10 via-teal-500/5 to-indigo-500/10 border border-emerald-500/30 space-y-3">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <div class="flex items-center gap-2">
                                <span class="text-base">🛡️</span>
                                <div>
                                  <div class="text-xs font-bold text-emerald-300 uppercase tracking-wider">
                                    Policy Decision Point (PDP) Authorization
                                  </div>
                                  <div class="text-[11px] text-[#8b8b9e]">
                                    Evaluates access for the triggering user (<code class="text-emerald-300 font-mono">{"{{ $user.* }}"}</code>) via OpenID AuthZEN 1.0, RRM, or Cerbos
                                  </div>
                                </div>
                              </div>
                            </div>

                            <div class="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                              <div>
                                <label class="mb-1 block text-[11px] font-semibold text-emerald-300 uppercase tracking-wider">
                                  PDP Protocol / Provider
                                </label>
                                <select
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#141420] p-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                                  value={provider()}
                                  onChange={(e) => updateStep(index(), "authzProvider", e.currentTarget.value)}
                                >
                                  <option value="authzen_grpc">⚡ AuthZEN 1.0 gRPC (authzen.proto • RRM / PDP)</option>
                                  <option value="authzen_rest">🌐 AuthZEN 1.0 REST (/access/v1/evaluation)</option>
                                  <option value="rrm_grpc">🦀 RRM Native gRPC (rrm.v1.AuthorizationService/Authorize)</option>
                                  <option value="cerbos_rest">🛡️ Cerbos REST (/api/check/resources)</option>
                                </select>
                              </div>

                              <div>
                                <label class="mb-1 block text-[11px] font-semibold text-emerald-300 uppercase tracking-wider">
                                  When Decision is Deny (false)
                                </label>
                                <div class="grid grid-cols-2 gap-1.5 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-1">
                                  <button
                                    type="button"
                                    onClick={() => updateStep(index(), "authzOnDeny", "enforce")}
                                    class={`px-2.5 py-1.5 rounded-md text-xs font-bold transition-all ${
                                      onDeny() === "enforce"
                                        ? "bg-red-600/90 text-white shadow-sm"
                                        : "text-[#8b8b9e] hover:text-white"
                                    }`}
                                    title="Abort workflow immediately and mark run as failed when decision is false"
                                  >
                                    🛑 Enforce (Abort)
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => updateStep(index(), "authzOnDeny", "continue")}
                                    class={`px-2.5 py-1.5 rounded-md text-xs font-bold transition-all ${
                                      onDeny() === "continue"
                                        ? "bg-amber-600/90 text-white shadow-sm"
                                        : "text-[#8b8b9e] hover:text-white"
                                    }`}
                                    title="Continue workflow and pass steps.<id>.response.decision = false downstream"
                                  >
                                    ➡️ Continue Flow
                                  </button>
                                </div>
                              </div>
                            </div>
                          </div>

                          {/* Connection Mode Toggle */}
                          <div class="flex flex-wrap items-center justify-between gap-2 p-2 rounded-xl bg-[#141420] border border-[#2a2a3a]">
                            <div class="flex items-center gap-2">
                              <span class="text-xs font-semibold text-[#8b8b9e]">PDP Endpoint Connection:</span>
                              <span class="text-[10px] text-[#5b5b6e]">
                                {isCustom() ? "Custom PDP endpoint & credentials" : "Saved connection profile from /connections"}
                              </span>
                            </div>
                            <div class="inline-flex rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "saved");
                                  if (!step.connectionId && matchingConns().length > 0) {
                                    updateStep(index(), "connectionId", matchingConns()[0].id);
                                  }
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${!isCustom() ? "bg-emerald-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                📦 Saved Connection
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  updateStep(index(), "connectionMode", "custom");
                                  updateStep(index(), "connectionId", undefined);
                                }}
                                class={`px-3 py-1 text-xs rounded-md font-medium transition-all ${isCustom() ? "bg-emerald-600 text-white shadow-sm" : "text-[#8b8b9e] hover:text-white"}`}
                              >
                                ⚙️ Custom Endpoint
                              </button>
                            </div>
                          </div>

                          <Show when={!isCustom()}>
                            <div class="space-y-2">
                              <label class="mb-1 block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">
                                Select Saved {isGrpcPdp() ? "gRPC" : "HTTP"} Connection
                              </label>
                              <Show
                                when={matchingConns().length > 0}
                                fallback={
                                  <div class="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300 flex items-center justify-between">
                                    <span>No saved {isGrpcPdp() ? "gRPC" : "HTTP"} connections found. Switch to Custom Endpoint or create one in <code>/connections</code>.</span>
                                    <a href="/connections" target="_blank" class="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 rounded-lg font-medium transition-colors">
                                      + Create Connection ↗
                                    </a>
                                  </div>
                                }
                              >
                                <select
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
                                  value={step.connectionId || ""}
                                  onChange={(e) => updateStep(index(), "connectionId", e.currentTarget.value)}
                                >
                                  <option value="">Choose a saved connection...</option>
                                  <For each={matchingConns()}>
                                    {(conn: any) => (
                                      <option value={conn.id}>
                                        {isGrpcPdp() ? "⚡" : "🌐"} {conn.name}{conn.serverAddress ? ` (${conn.serverAddress})` : conn.url ? ` (${conn.url})` : ""}
                                      </option>
                                    )}
                                  </For>
                                </select>
                              </Show>
                            </div>
                          </Show>

                          <Show when={isCustom()}>
                            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <Show
                                when={isGrpcPdp()}
                                fallback={
                                  <div>
                                    <label class="mb-1 block text-xs text-[#8b8b9e]">PDP REST Endpoint URL</label>
                                    <input
                                      type="text"
                                      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-xs text-white font-mono focus:border-emerald-500 focus:outline-none"
                                      placeholder={provider() === "cerbos_rest" ? "http://localhost:3592/api/check/resources" : "http://localhost:8080/access/v1/evaluation"}
                                      value={step.restUrl || ""}
                                      onInput={(e) => updateStep(index(), "restUrl", e.currentTarget.value)}
                                    />
                                  </div>
                                }
                              >
                                <div>
                                  <label class="mb-1 block text-xs text-[#8b8b9e]">PDP gRPC Server (host:port)</label>
                                  <input
                                    type="text"
                                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-xs text-white font-mono focus:border-emerald-500 focus:outline-none"
                                    placeholder="localhost:50051"
                                    value={step.serverAddress || ""}
                                    onInput={(e) => updateStep(index(), "serverAddress", e.currentTarget.value)}
                                  />
                                </div>
                              </Show>
                              <div>
                                <label class="mb-1 block text-xs text-[#8b8b9e]">Headers / Metadata JSON (e.g. x-space-token)</label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-xs text-emerald-300 font-mono focus:border-emerald-500 focus:outline-none"
                                  placeholder='{ "x-space-token": "my-secret-token" }'
                                  value={step.headersTemplate || "{}"}
                                  onInput={(e) => updateStep(index(), "headersTemplate", e.currentTarget.value)}
                                />
                              </div>
                            </div>
                          </Show>

                          {/* Quick-insert $user variable bar */}
                          <div class="p-2.5 rounded-xl bg-[#101518] border border-emerald-500/20 flex flex-wrap items-center gap-1.5">
                            <span class="text-[10px] font-bold text-emerald-400 uppercase tracking-wider mr-1">
                              👤 Quick Insert $user:
                            </span>
                            <For
                              each={[
                                "{{ $user.username }}",
                                "{{ $user.sub }}",
                                "{{ $user.email }}",
                                "{{ $user.oidc.claims }}",
                                "{{ $user.userdata }}",
                                "{{ $user.userdata.platformRole }}",
                                "{{ $user.userdata.groups }}",
                                "{{ $user.userdata.activeGrants }}",
                              ]}
                            >
                              {(token) => (
                                <button
                                  type="button"
                                  onMouseDown={(e) => {
                                    e.preventDefault();
                                    const ok = insertTextAtCursor(token);
                                    if (!ok && !isServer && navigator?.clipboard?.writeText) {
                                      navigator.clipboard.writeText(token);
                                    }
                                  }}
                                  class="px-2 py-0.5 rounded bg-emerald-500/10 hover:bg-emerald-500/25 border border-emerald-500/30 text-[10px] font-mono text-emerald-300 transition-colors"
                                  title="Click to insert into focused field (or copy)"
                                >
                                  {token}
                                </button>
                              )}
                            </For>
                          </div>

                          {/* SARC Fields: Space, Subject, Action, Resource, Context */}
                          <div class="rounded-xl border border-[#2a2a3a] bg-[#12121c] p-4 space-y-4">
                            <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Space / Tenant ID <span class="text-[10px] text-[#5b5b6e]">(RRM / AuthZEN)</span>
                                </label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-emerald-500 focus:outline-none"
                                  placeholder="default"
                                  value={step.authzSpaceId ?? "default"}
                                  onInput={(e) => updateStep(index(), "authzSpaceId", e.currentTarget.value)}
                                />
                              </div>
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Subject Type
                                </label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-emerald-500 focus:outline-none"
                                  placeholder="user"
                                  value={step.authzSubjectType ?? "user"}
                                  onInput={(e) => updateStep(index(), "authzSubjectType", e.currentTarget.value)}
                                />
                              </div>
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-emerald-300">
                                  Subject ID <span class="text-[10px] text-[#5b5b6e]">(Principal)</span>
                                </label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-emerald-500/30 bg-[#1a1a26] p-2 text-xs text-emerald-200 font-mono focus:border-emerald-500 focus:outline-none"
                                  placeholder="{{ $user.username }}"
                                  value={step.authzSubjectId ?? "{{ $user.username }}"}
                                  onInput={(e) => updateStep(index(), "authzSubjectId", e.currentTarget.value)}
                                />
                              </div>
                            </div>

                            <div>
                              <div class="flex items-center justify-between mb-1">
                                <label class="text-xs font-semibold text-emerald-300">
                                  Subject Properties JSON <span class="text-[10px] text-[#8b8b9e] font-normal">(OIDC claims &amp; SolidFlow userdata sent to PDP)</span>
                                </label>
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateStep(
                                      index(),
                                      "authzSubjectProperties",
                                      JSON.stringify(
                                        {
                                          oidc_claims: "{{ $user.oidc.claims }}",
                                          userdata: "{{ $user.userdata }}",
                                          roles: "{{ $user.userdata.groups }}",
                                          platform_role: "{{ $user.userdata.platformRole }}",
                                        },
                                        null,
                                        2
                                      )
                                    )
                                  }
                                  class="text-[10px] text-emerald-400 hover:text-emerald-300 underline"
                                >
                                  Reset to $user default
                                </button>
                              </div>
                              <textarea
                                class="w-full h-28 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2.5 text-xs font-mono text-emerald-300 focus:border-emerald-500 outline-none custom-scrollbar"
                                value={
                                  step.authzSubjectProperties ??
                                  JSON.stringify(
                                    {
                                      oidc_claims: "{{ $user.oidc.claims }}",
                                      userdata: "{{ $user.userdata }}",
                                      roles: "{{ $user.userdata.groups }}",
                                      platform_role: "{{ $user.userdata.platformRole }}",
                                    },
                                    null,
                                    2
                                  )
                                }
                                onInput={(e) => updateStep(index(), "authzSubjectProperties", e.currentTarget.value)}
                              />
                            </div>

                            <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Action Name
                                </label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-emerald-500 focus:outline-none"
                                  placeholder="e.g. execute, read, write, delete"
                                  value={step.authzActionName ?? "access"}
                                  onInput={(e) => updateStep(index(), "authzActionName", e.currentTarget.value)}
                                />
                              </div>
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Resource Type
                                </label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-emerald-500 focus:outline-none"
                                  placeholder="e.g. workflow, document, account"
                                  value={step.authzResourceType ?? "workflow"}
                                  onInput={(e) => updateStep(index(), "authzResourceType", e.currentTarget.value)}
                                />
                              </div>
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Resource ID
                                </label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-emerald-500 focus:outline-none"
                                  placeholder="e.g. default or {{ form.resource_id }}"
                                  value={step.authzResourceId ?? "default"}
                                  onInput={(e) => updateStep(index(), "authzResourceId", e.currentTarget.value)}
                                />
                              </div>
                            </div>

                            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Resource Properties JSON <span class="text-[10px] text-[#5b5b6e]">(optional)</span>
                                </label>
                                <textarea
                                  class="w-full h-20 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-xs font-mono text-cyan-300 focus:border-emerald-500 outline-none custom-scrollbar"
                                  placeholder='{ "owner": "{{ $user.sub }}" }'
                                  value={step.authzResourceProperties ?? "{}"}
                                  onInput={(e) => updateStep(index(), "authzResourceProperties", e.currentTarget.value)}
                                />
                              </div>
                              <div>
                                <label class="mb-1 block text-xs font-semibold text-[#8b8b9e]">
                                  Evaluation Context JSON <span class="text-[10px] text-[#5b5b6e]">(optional)</span>
                                </label>
                                <textarea
                                  class="w-full h-20 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-xs font-mono text-purple-300 focus:border-emerald-500 outline-none custom-scrollbar"
                                  placeholder='{ "department": "{{ $user.userdata.namespace }}" }'
                                  value={step.authzContext ?? "{}"}
                                  onInput={(e) => updateStep(index(), "authzContext", e.currentTarget.value)}
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })()}
                  </Show>

                  {/* Human Approval Gate Step */}
                  <Show when={step.type === "approval"}>
                    <div class="rounded-xl border border-amber-500/25 bg-[#120f08] p-4 space-y-4 mt-2">
                      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/15 pb-3">
                        <div class="flex items-center gap-2">
                          <span class="text-base">✅</span>
                          <div>
                            <h4 class="text-xs font-bold text-amber-300 uppercase tracking-wider">
                              Group Approval Gate
                            </h4>
                            <p class="text-[11px] text-[#8b8b9e]">
                              Pauses execution here until a member of the configured group approves in{" "}
                              <a href="/approvals" rel="external" class="text-amber-300 underline hover:text-white">/approvals</a>.
                              Downstream steps wait automatically.
                            </p>
                          </div>
                        </div>
                      </div>

                      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                          <label class="mb-1 block text-xs font-semibold text-[#c4c4d4]">
                            Approver Group <span class="text-rose-400">*</span>
                          </label>
                          <input
                            type="text"
                            list={`approval-groups-${step.id}`}
                            value={step.approvalGroup || ""}
                            onInput={(e) => updateStep(index(), "approvalGroup", e.currentTarget.value)}
                            placeholder="e.g. ops.approvers or managers"
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-3 py-2 text-xs font-mono text-amber-200 focus:border-amber-500 focus:outline-none"
                          />
                          <datalist id={`approval-groups-${step.id}`}>
                            <For each={availableGroups()}>
                              {(grp) => <option value={grp} />}
                            </For>
                          </datalist>
                          <p class="mt-1 text-[10px] text-[#5b5b6e]">
                            Supports parent-group hierarchy (e.g. <code class="font-mono">ops</code> covers <code class="font-mono">ops.approvers</code>). Admins can always approve.
                          </p>
                        </div>

                        <div>
                          <label class="mb-1 block text-xs font-semibold text-[#c4c4d4]">
                            Expiration Timeout (Minutes) <span class="text-[10px] text-[#5b5b6e]">(optional)</span>
                          </label>
                          <input
                            type="number"
                            min="1"
                            step="1"
                            value={step.approvalTimeoutMinutes ?? ""}
                            onInput={(e) => {
                              const raw = e.currentTarget.value.trim();
                              const num = raw === "" ? undefined : Number(raw);
                              updateStep(
                                index(),
                                "approvalTimeoutMinutes",
                                num !== undefined && Number.isFinite(num) && num > 0 ? num : undefined
                              );
                            }}
                            placeholder="Blank = wait indefinitely"
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-3 py-2 text-xs font-mono text-white focus:border-amber-500 focus:outline-none"
                          />
                          <p class="mt-1 text-[10px] text-[#5b5b6e]">
                            If unapproved before timeout, the run automatically fails as expired.
                          </p>
                        </div>

                        <div>
                          <label class="mb-1 block text-xs font-semibold text-[#c4c4d4]">
                            Prompt Title <span class="text-[10px] text-[#5b5b6e]">(optional, supports {"{{ ... }}"})</span>
                          </label>
                          <input
                            type="text"
                            value={step.approvalTitle || ""}
                            onInput={(e) => updateStep(index(), "approvalTitle", e.currentTarget.value)}
                            placeholder="e.g. Approve deployment for {{ form.service }}"
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] px-3 py-2 text-xs text-white focus:border-amber-500 focus:outline-none"
                          />
                        </div>

                        <div class="flex items-center pt-5">
                          <label class="flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={Boolean(step.approvalDisallowSelf)}
                              onChange={(e) => updateStep(index(), "approvalDisallowSelf", e.currentTarget.checked)}
                              class="rounded bg-[#0a0a0f] border-[#2a2a3a] text-amber-500"
                            />
                            <span>Disallow self-approval (requester cannot approve own run)</span>
                          </label>
                        </div>

                        <div class="md:col-span-2">
                          <label class="mb-1 block text-xs font-semibold text-[#c4c4d4]">
                            Message / Context for Approvers <span class="text-[10px] text-[#5b5b6e]">(optional, supports {"{{ ... }}"})</span>
                          </label>
                          <textarea
                            rows={3}
                            value={step.approvalMessage || ""}
                            onInput={(e) => updateStep(index(), "approvalMessage", e.currentTarget.value)}
                            placeholder="e.g. Requested by {{ $user.username }} — review target {{ steps.step_1.response.id }} before continuing."
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2.5 text-xs text-zinc-200 focus:border-amber-500 focus:outline-none"
                          />
                        </div>
                      </div>

                      <div class="rounded-lg border border-amber-500/15 bg-[#0a0a0f] px-3 py-2 text-[10px] text-[#8b8b9e] font-mono">
                        Downstream outputs: <span class="text-amber-300">{`{{ steps.${step.id}.response.decision }}`}</span>,{" "}
                        <span class="text-amber-300">{`{{ steps.${step.id}.response.decidedBy.username }}`}</span>,{" "}
                        <span class="text-amber-300">{`{{ steps.${step.id}.response.comment }}`}</span>
                      </div>
                    </div>
                  </Show>
                  
                  {/* Visualization Data Mapping */}
                  <Show when={step.type === "table" || step.type === "chart"}>
                    <div class="space-y-4 mt-2">

                      {/* Data Source */}
                      <div class="rounded-lg border border-orange-500/20 bg-[#0f0e08] p-4">
                        <p class="text-[10px] font-bold text-orange-400 uppercase tracking-wider mb-3 flex items-center gap-1.5">
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>
                          Data Source
                        </p>
                        <SourceStepSelect
                          steps={steps}
                          currentIndex={index()}
                          value={step.requestBodyTemplate || ""}
                          onChange={(val) => updateStep(index(), "requestBodyTemplate", val)}
                        />

                        <div class="grid grid-cols-2 gap-3">
                          <div>
                            <label class="mb-1 block text-xs text-[#8b8b9e]">Nested Array Path <span class="text-[10px] text-[#5b5b6e]">(lodash dot path)</span></label>
                            <input
                              type="text"
                              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-orange-500 focus:outline-none"
                              placeholder="e.g. shares"
                              value={step.dataPath || ""}
                              onInput={(e) => updateStep(index(), "dataPath", e.currentTarget.value)}
                            />
                            <p class="text-[10px] text-[#5b5b6e] mt-1">Leave empty if the response is already an array. Use dot notation for deeper nesting.</p>
                          </div>
                          <div class="bg-[#0d0d14] rounded-lg border border-[#2a2a3a] p-2.5">
                            <p class="text-[10px] text-[#5b5b6e] font-mono mb-1">Example response:</p>
                            <pre class="text-[10px] text-orange-300 font-mono overflow-x-auto">{`{ "cash": 98961,\n  "shares": [\n    { "symbol": "ORCL",\n      "count": 271 }\n  ]\n}`}</pre>
                            <p class="text-[10px] text-[#5b5b6e] mt-1">→ Path: <code class="text-orange-400 font-mono">shares</code></p>
                          </div>
                        </div>
                      </div>

                      {/* Chart Config */}
                      <Show when={step.type === "chart"}>
                        <div class="rounded-lg border border-purple-500/20 bg-[#0d0a10] p-4">
                          <p class="text-[10px] font-bold text-purple-400 uppercase tracking-wider mb-3 flex items-center gap-1.5">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline></svg>
                            Chart Overrides
                          </p>
                          <div class="grid grid-cols-2 gap-3">
                            <div>
                              <label class="mb-1 block text-xs text-[#8b8b9e]">
                                {step.chartType?.startsWith("choropleth") ? "Geographic Region Field" : "X-Axis Property"} <span class="text-[10px] text-[#5b5b6e]">(optional)</span>
                              </label>
                              <input
                                type="text"
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-purple-500 focus:outline-none"
                                placeholder={step.chartType?.startsWith("choropleth") ? "e.g. state" : "Auto-detect"}
                                value={step.xKey || ""}
                                onInput={(e) => updateStep(index(), "xKey", e.currentTarget.value)}
                              />
                            </div>
                            <div>
                              <label class="mb-1 block text-xs text-[#8b8b9e]">
                                {step.chartType?.startsWith("choropleth") ? "Value Field" : "Y-Axis Property"} <span class="text-[10px] text-[#5b5b6e]">(optional)</span>
                              </label>
                              <input
                                type="text"
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2.5 text-sm text-white font-mono focus:border-purple-500 focus:outline-none"
                                placeholder="Auto-detect"
                                value={step.yKey || ""}
                                onInput={(e) => updateStep(index(), "yKey", e.currentTarget.value)}
                              />
                            </div>
                          </div>
                          <Show when={step.xKey || step.yKey}>
                            <div class="mt-2 rounded-md bg-purple-500/10 border border-purple-500/20 px-3 py-1.5 text-[10px] text-purple-300">
                              {step.chartType?.startsWith("choropleth") ? (
                                <span>Will render: Region = <code class="font-mono">{step.xKey}</code> · Value = <code class="font-mono">{step.yKey}</code></span>
                              ) : (
                                <span>Will render: X = <code class="font-mono">{step.xKey || "index"}</code> · Y = <code class="font-mono">{step.yKey || "value"}</code></span>
                              )}
                            </div>
                          </Show>
                        </div>
                      </Show>

                      {/* Table Column Config */}
                      <Show when={step.type === "table"}>
                        <div class="rounded-lg border border-emerald-500/20 bg-[#080f0a] p-4">
                          <p class="text-[10px] font-bold text-emerald-400 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"></rect><path d="M3 9h18M3 15h18M9 3v18"></path></svg>
                            Table Column Overrides
                          </p>
                          <p class="text-[10px] text-[#5b5b6e] mb-3">Leave empty to show all keys found in the array. Add keys only when you want to limit or order columns.</p>
                          <div class="space-y-2">
                            <Index each={(step as any).columns || []}>
                              {(col, ci) => (
                                <div class="flex gap-2">
                                  <input
                                    type="text"
                                    class="flex-1 rounded-lg border border-[#2a2a3a] bg-[#1a1a26] px-3 py-1.5 text-sm text-white font-mono focus:border-emerald-500 focus:outline-none"
                                    placeholder="key name, e.g. symbol"
                                    value={col()}
                                    onInput={(e) => {
                                      const cols = [...((step as any).columns || [])];
                                      cols[ci] = e.currentTarget.value;
                                      updateStep(index(), "columns", cols);
                                    }}
                                  />
                                  <button
                                    type="button"
                                    class="text-[#5b5b6e] hover:text-red-400 px-2"
                                    onClick={() => {
                                      const cols = [...((step as any).columns || [])];
                                      cols.splice(ci, 1);
                                      updateStep(index(), "columns", cols);
                                    }}
                                  >
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>
                                  </button>
                                </div>
                              )}
                            </Index>
                            <button
                              type="button"
                              class="text-xs text-emerald-400 hover:text-emerald-300 flex items-center gap-1 mt-1"
                              onClick={() => updateStep(index(), "columns", [...((step as any).columns || []), ""])}
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                              Add column
                            </button>
                          </div>
                        </div>
                      </Show>

                    </div>
                  </Show>

                      </div> {/* Close Configuration Tab Body */}
                    </Show>

                    {/* ── TAB 2: Step Variables ── */}
                    <Show when={activeStepTab() === "variables"}>
                      <div class="space-y-4">
                        <div class="rounded-xl border border-[#2a2a3a] bg-[#101018] p-4 space-y-3 shadow-lg">
                          <div class="flex items-center justify-between">
                            <div class="flex items-center gap-2">
                              <span class="text-xs font-bold text-white flex items-center gap-1.5">
                                <span>📦</span>
                                <span>Step Variables</span>
                              </span>
                              <span class="text-[10px] font-mono text-[#8b8b9e] bg-[#1a1a26] px-1.5 py-0.5 rounded border border-[#2a2a3a]">
                                {stepVars().length}
                              </span>
                            </div>
                            <div class="flex items-center gap-1.5">
                              <Show when={upVars().length > 0}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                                  ↑ {upVars().length} Up
                                </span>
                              </Show>
                              <Show when={downVars().length > 0}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-red-500/10 text-red-400 border border-red-500/30">
                                  ↓ {downVars().length} Down
                                </span>
                              </Show>
                              <button
                                type="button"
                                onClick={addManualVar}
                                class="text-[10px] px-2 py-0.5 rounded bg-purple-600/20 text-purple-300 hover:bg-purple-600/40 border border-purple-500/30 transition-colors"
                                title="Add variable manually"
                              >
                                + Add
                              </button>
                            </div>
                          </div>

                          <Show when={stepVars().length === 0}>
                            <div class="rounded-lg border border-dashed border-[#2a2a3a] bg-[#0a0a0f]/60 p-3 text-center">
                              <p class="text-[11px] text-[#8b8b9e]">No variables in brackets <code class="text-purple-400">{"{{ ... }}"}</code> detected.</p>
                              <p class="text-[10px] text-[#5b5b6e] mt-1">
                                Type <span class="text-emerald-400 font-mono">{"{{ count(...) > 0 }}"}</span> for Upstream (Upload) or <span class="text-red-400 font-mono">{"{{ DB_Table }}"}</span> for Downstream (Download).
                              </p>
                            </div>
                          </Show>

                          <Show when={stepVars().length > 0}>
                            <div class="space-y-2.5 pr-1">
                              {/* 🟢 UPSTREAM (Upload / Outgoing to Dashboard) */}
                              <Show when={upVars().length > 0}>
                                <div class="space-y-1.5">
                                  <div class="flex items-center gap-1.5 text-[10px] font-bold text-emerald-400 uppercase tracking-wider">
                                    <span class="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
                                    <span>🟢 Upstream (Upload to Dashboard)</span>
                                  </div>
                                  <Index each={upVars()}>
                                    {(v) => (
                                      <div class="p-2 rounded-lg border border-emerald-500/30 bg-emerald-950/15 space-y-1.5">
                                        <div class="flex items-center justify-between gap-2">
                                          <div class="flex items-center gap-1.5 overflow-hidden flex-1">
                                            <button
                                              type="button"
                                              onClick={() => toggleVarDirection(v().name)}
                                              class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 hover:bg-red-500/20 hover:text-red-300 transition-colors shrink-0"
                                              title="Click to toggle to Downstream (Red)"
                                            >
                                              ↑ UP
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => toggleVarLiteral(v().name)}
                                              class="text-[9px] font-medium px-1.5 py-0.5 rounded border border-zinc-700 bg-zinc-800 text-zinc-300 hover:border-purple-500 hover:text-purple-300 transition-colors shrink-0"
                                              title="Exclude from dashboard and send literally as {{ variable }}"
                                            >
                                              🔤 Literal
                                            </button>
                                            <span class="text-[11px] font-mono text-emerald-200 truncate" title={v().name}>
                                              {`{{ ${v().name} }}`}
                                            </span>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => removeVar(v().name)}
                                            class="text-[#5b5b6e] hover:text-red-400 text-xs shrink-0 px-1"
                                            title="Remove"
                                          >
                                            ✕
                                          </button>
                                        </div>
                                        <div class="flex items-center gap-2">
                                          <label class="text-[10px] text-emerald-400/80 font-semibold shrink-0">Alias:</label>
                                          <input
                                            type="text"
                                            class="flex-1 bg-[#0a0a0f] border border-emerald-500/30 rounded px-2 py-0.5 text-xs text-white placeholder-[#5b5b6e] focus:border-emerald-400 outline-none"
                                            placeholder="e.g. has_incidents"
                                            value={v().alias || ""}
                                            onInput={(e) => updateVar(v().name, { alias: e.currentTarget.value })}
                                          />
                                        </div>
                                      </div>
                                    )}
                                  </Index>
                                </div>
                              </Show>

                              {/* 📥 DOWNSTREAM INPUTS (Workflow Default / Dashboard Input — Never Red) */}
                              <Show when={downVars().length > 0}>
                                <div class="space-y-1.5 pt-1">
                                  <div class="flex items-center gap-1.5 text-[10px] font-bold text-sky-300 uppercase tracking-wider">
                                    <span class="h-1.5 w-1.5 rounded-full bg-sky-400"></span>
                                    <span>📥 Input Variables (Workflow Default / Dashboard)</span>
                                  </div>
                                  <Index each={downVars()}>
                                    {(v) => {
                                      const canonicalName = () => cleanVarName(v().name);
                                      const sharedWfVar = () =>
                                        workflowVariables.find((wv) => cleanVarName(wv.name) === canonicalName());
                                      const hasStepOverride = () => hasNonEmptyDefault(v().defaultValue);
                                      const hasEffectiveDefault = () =>
                                        hasStepOverride() || hasNonEmptyDefault(sharedWfVar()?.defaultValue);
                                      const effectiveDefaultVal = () => {
                                        const raw = hasStepOverride()
                                          ? v().defaultValue
                                          : sharedWfVar()?.defaultValue;
                                        if (raw === undefined || raw === null) return "";
                                        return Array.isArray(raw) ? raw.join(", ") : String(raw);
                                      };
                                      const effectiveType = () =>
                                        (v().type && v().type !== "string" ? v().type : sharedWfVar()?.type) || "string";
                                      const effectiveAlias = () => v().alias || sharedWfVar()?.alias || "";
                                      const isSetInDash = () =>
                                        varConfigStatus().configuredVars.includes(canonicalName());
                                      const [overrideMode, setOverrideMode] = createSignal(hasStepOverride());

                                      const handleDefaultInput = (raw: string) => {
                                        const nextVal = raw === "" ? undefined : raw;
                                        if (overrideMode()) {
                                          updateVar(v().name, { defaultValue: nextVal });
                                        } else {
                                          upsertWorkflowVariable(canonicalName(), {
                                            defaultValue: nextVal,
                                            ...(v().alias ? { alias: v().alias } : {}),
                                            ...(v().type ? { type: v().type } : {}),
                                          });
                                          if (hasStepOverride()) {
                                            updateVar(v().name, { defaultValue: undefined });
                                          }
                                        }
                                      };

                                      return (
                                        <div
                                          class={`p-2 rounded-lg border space-y-1.5 transition-all ${
                                            hasEffectiveDefault()
                                              ? "border-emerald-500/35 bg-emerald-950/15"
                                              : "border-sky-500/30 bg-sky-950/15"
                                          }`}
                                        >
                                          <div class="flex items-center justify-between gap-2">
                                            <div class="flex items-center gap-1.5 overflow-hidden flex-1">
                                              <button
                                                type="button"
                                                onClick={() => toggleVarDirection(v().name)}
                                                class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 hover:bg-emerald-500/20 hover:text-emerald-300 transition-colors shrink-0"
                                                title="Click to toggle to Upstream (Output)"
                                              >
                                                ↓ IN
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => toggleVarLiteral(v().name)}
                                                class="text-[9px] font-medium px-1.5 py-0.5 rounded border border-zinc-700 bg-zinc-800 text-zinc-300 hover:border-purple-500 hover:text-purple-300 transition-colors shrink-0"
                                                title="Exclude from dashboard and send literally as {{ variable }}"
                                              >
                                                🔤 Literal
                                              </button>
                                              <span
                                                class={`text-[11px] font-mono truncate ${
                                                  hasEffectiveDefault() ? "text-emerald-200" : "text-sky-200"
                                                }`}
                                                title={v().name}
                                              >
                                                {`{{ ${v().name} }}`}
                                              </span>
                                            </div>
                                            <div class="flex items-center gap-1.5 shrink-0">
                                              <Show
                                                when={hasStepOverride()}
                                                fallback={
                                                  <Show
                                                    when={hasEffectiveDefault()}
                                                    fallback={
                                                      <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                                                        Runtime Input
                                                      </span>
                                                    }
                                                  >
                                                    <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                                                      ✓ Workflow Default
                                                    </span>
                                                  </Show>
                                                }
                                              >
                                                <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/35">
                                                  Step Override
                                                </span>
                                              </Show>
                                              <Show when={isSetInDash()}>
                                                <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-300 border border-blue-500/30">
                                                  In Dash
                                                </span>
                                              </Show>
                                              <button
                                                type="button"
                                                onClick={() => removeVar(v().name)}
                                                class="text-[#5b5b6e] hover:text-red-400 text-xs shrink-0 px-1"
                                                title="Remove"
                                              >
                                                ✕
                                              </button>
                                            </div>
                                          </div>

                                          {/* Default / Test Value Input (Simulated Form Input — Overridden by Dashboard) */}
                                          <div class="flex items-center gap-2">
                                            <label class="text-[10px] font-semibold text-indigo-300 shrink-0">
                                              Test / Default:
                                            </label>
                                            <input
                                              type={effectiveType() === "number" ? "number" : "text"}
                                              class="flex-1 bg-[#0a0a0f] border border-indigo-500/30 rounded px-2 py-0.5 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-indigo-400 outline-none"
                                              placeholder={
                                                overrideMode()
                                                  ? "Step-only value (Dashboard overwrites)"
                                                  : "Shared workflow value (Dashboard overwrites)"
                                              }
                                              value={effectiveDefaultVal()}
                                              onInput={(e) => handleDefaultInput(e.currentTarget.value)}
                                            />
                                            <button
                                              type="button"
                                              onClick={() => {
                                                if (overrideMode()) {
                                                  setOverrideMode(false);
                                                  if (hasStepOverride()) {
                                                    updateVar(v().name, { defaultValue: undefined });
                                                  }
                                                } else {
                                                  setOverrideMode(true);
                                                }
                                              }}
                                              title={
                                                overrideMode()
                                                  ? "Currently overriding only this step. Click to share across the whole workflow."
                                                  : "Shared across all steps using this variable. Click to set a step-only override."
                                              }
                                              class={`text-[9px] font-semibold px-1.5 py-0.5 rounded border shrink-0 transition-colors ${
                                                overrideMode()
                                                  ? "bg-amber-500/20 text-amber-200 border-amber-500/40 hover:bg-amber-500/30"
                                                  : "bg-indigo-500/15 text-indigo-300 border-indigo-500/30 hover:bg-indigo-500/30"
                                              }`}
                                            >
                                              {overrideMode() ? "Step only ✕" : "Shared"}
                                            </button>
                                          </div>

                                          <div class="flex items-center gap-2">
                                            <label class="text-[10px] font-semibold shrink-0 text-sky-300/80">Alias:</label>
                                            <input
                                              type="text"
                                              class="flex-1 bg-[#0a0a0f] border border-sky-500/30 focus:border-sky-400 rounded px-2 py-0.5 text-xs text-white placeholder-[#5b5b6e] outline-none"
                                              placeholder="e.g. Target Table"
                                              value={effectiveAlias()}
                                              onInput={(e) => {
                                                const nextAlias = e.currentTarget.value;
                                                updateVar(v().name, { alias: nextAlias });
                                                if (sharedWfVar()) {
                                                  upsertWorkflowVariable(canonicalName(), { alias: nextAlias });
                                                }
                                              }}
                                            />
                                          </div>
                                          <div class="grid grid-cols-2 gap-2 pt-0.5">
                                            <div class="flex items-center gap-1.5">
                                              <label class="text-[10px] text-[#8b8b9e] font-semibold shrink-0">Type:</label>
                                              <select
                                                class="flex-1 bg-[#0a0a0f] border border-[#2a2a3a] rounded px-1.5 py-0.5 text-[11px] text-white outline-none focus:border-purple-400"
                                                value={v().type || "string"}
                                                onChange={(e) => updateVar(v().name, { type: e.currentTarget.value as any })}
                                              >
                                                <option value="string">String</option>
                                                <option value="password">Password (Masked)</option>
                                                <option value="number">Number</option>
                                                <option value="boolean">Boolean</option>
                                                <option value="select">Select</option>
                                                <option value="list">List</option>
                                                <option value="textarea">Textarea</option>
                                              </select>
                                            </div>
                                            <div class="flex items-center gap-1.5">
                                              <label class="text-[10px] text-[#8b8b9e] font-semibold shrink-0">Validator:</label>
                                              <select
                                                class="flex-1 bg-[#0a0a0f] border border-[#2a2a3a] rounded px-1.5 py-0.5 text-[11px] text-amber-200 outline-none focus:border-amber-400"
                                                value={v().validator || "none"}
                                                onChange={(e) => {
                                                  const nextValidator = e.currentTarget.value as FormValidatorType;
                                                  updateVar(v().name, {
                                                    validator: nextValidator,
                                                    required: nextValidator === "required" ? true : v().required,
                                                  });
                                                }}
                                              >
                                                <For each={FORM_VALIDATOR_OPTIONS}>
                                                  {(opt) => <option value={opt.value}>{opt.label}</option>}
                                                </For>
                                              </select>
                                            </div>
                                          </div>
                                          <Show when={v().type === "select"}>
                                            <div class="flex items-center gap-2">
                                              <label class="text-[10px] text-[#8b8b9e] font-semibold shrink-0">Options:</label>
                                              <input
                                                type="text"
                                                class="flex-1 bg-[#0a0a0f] border border-[#2a2a3a] rounded px-2 py-0.5 text-[11px] text-white placeholder-[#5b5b6e] outline-none focus:border-purple-400"
                                                placeholder="comma-separated, e.g. US, UK, DE"
                                                value={v().options || ""}
                                                onInput={(e) => updateVar(v().name, { options: e.currentTarget.value })}
                                              />
                                            </div>
                                          </Show>
                                          <Show when={v().validator === "regex"}>
                                            <div class="flex items-center gap-2">
                                              <label class="text-[10px] text-amber-300 font-semibold shrink-0">Regex:</label>
                                              <input
                                                type="text"
                                                class="flex-1 bg-[#0a0a0f] border border-amber-500/30 rounded px-2 py-0.5 text-[11px] font-mono text-amber-200 placeholder-[#5b5b6e] outline-none focus:border-amber-400"
                                                placeholder="e.g. ^[a-z0-9_]+$"
                                                value={v().validatorPattern || ""}
                                                onInput={(e) => updateVar(v().name, { validatorPattern: e.currentTarget.value })}
                                              />
                                            </div>
                                          </Show>
                                          <Show when={(v().type || "string") !== "boolean" && (v().type || "string") !== "select"}>
                                            <div class="grid grid-cols-2 gap-2">
                                              <div class="flex items-center gap-1.5">
                                                <label class="text-[10px] text-[#8b8b9e] font-semibold shrink-0">Min:</label>
                                                <input
                                                  type="number"
                                                  class="w-full bg-[#0a0a0f] border border-[#2a2a3a] rounded px-2 py-0.5 text-[11px] font-mono text-white placeholder-[#5b5b6e] outline-none focus:border-purple-400"
                                                  placeholder={v().type === "number" ? "Min val" : v().type === "list" ? "Min items" : "Min len"}
                                                  value={v().validatorMin ?? ""}
                                                  onInput={(e) =>
                                                    updateVar(v().name, {
                                                      validatorMin: e.currentTarget.value === "" ? undefined : Number(e.currentTarget.value),
                                                    })
                                                  }
                                                />
                                              </div>
                                              <div class="flex items-center gap-1.5">
                                                <label class="text-[10px] text-[#8b8b9e] font-semibold shrink-0">Max:</label>
                                                <input
                                                  type="number"
                                                  class="w-full bg-[#0a0a0f] border border-[#2a2a3a] rounded px-2 py-0.5 text-[11px] font-mono text-white placeholder-[#5b5b6e] outline-none focus:border-purple-400"
                                                  placeholder={v().type === "number" ? "Max val" : v().type === "list" ? "Max items" : "Max len"}
                                                  value={v().validatorMax ?? ""}
                                                  onInput={(e) =>
                                                    updateVar(v().name, {
                                                      validatorMax: e.currentTarget.value === "" ? undefined : Number(e.currentTarget.value),
                                                    })
                                                  }
                                                />
                                              </div>
                                            </div>
                                          </Show>
                                          <Show when={(v().validator && v().validator !== "none") || v().validatorMin !== undefined || v().validatorMax !== undefined}>
                                            <div class="flex items-center gap-2">
                                              <label class="text-[10px] text-[#8b8b9e] font-semibold shrink-0">Error Msg:</label>
                                              <input
                                                type="text"
                                                class="flex-1 bg-[#0a0a0f] border border-[#2a2a3a] rounded px-2 py-0.5 text-[11px] text-white placeholder-[#5b5b6e] outline-none focus:border-amber-400"
                                                placeholder="Custom error message (optional)"
                                                value={v().validatorMessage || ""}
                                                onInput={(e) => updateVar(v().name, { validatorMessage: e.currentTarget.value })}
                                              />
                                            </div>
                                          </Show>
                                        </div>
                                      );
                                    }}
                                  </Index>
                                </div>
                              </Show>

                              {/* 🔤 LITERAL (Pass-Through / Excluded from Dashboard) */}
                              <Show when={literalVars().length > 0}>
                                <div class="space-y-1.5 pt-1">
                                  <div class="flex items-center gap-1.5 text-[10px] font-bold text-purple-400 uppercase tracking-wider">
                                    <span class="h-1.5 w-1.5 rounded-full bg-purple-400"></span>
                                    <span>🔤 Literal (Sent As-Is / Excluded from Dashboard)</span>
                                  </div>
                                  <Index each={literalVars()}>
                                    {(v) => (
                                      <div class="p-2 rounded-lg border border-purple-500/30 bg-purple-950/20 space-y-1.5">
                                        <div class="flex items-center justify-between gap-2">
                                          <div class="flex items-center gap-1.5 overflow-hidden flex-1">
                                            <button
                                              type="button"
                                              onClick={() => toggleVarLiteral(v().name)}
                                              class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 hover:bg-purple-500/40 transition-colors shrink-0 border border-purple-500/40"
                                              title="Click to restore to configurable variable"
                                            >
                                              🔤 Literal
                                            </button>
                                            <span class="text-[11px] font-mono text-purple-200 truncate" title={v().name}>
                                              {`{{ ${v().name} }}`}
                                            </span>
                                          </div>
                                          <div class="flex items-center gap-1.5 shrink-0">
                                            <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-purple-500/10 text-purple-300 border border-purple-500/30">
                                              Pass-through
                                            </span>
                                            <button
                                              type="button"
                                              onClick={() => removeVar(v().name)}
                                              class="text-[#5b5b6e] hover:text-red-400 text-xs shrink-0 px-1"
                                              title="Remove"
                                            >
                                              ✕
                                            </button>
                                          </div>
                                        </div>
                                        <div class="flex items-center gap-2">
                                          <label class="text-[10px] text-purple-400/80 font-semibold shrink-0">Alias:</label>
                                          <input
                                            type="text"
                                            class="flex-1 bg-[#0a0a0f] border border-purple-500/30 rounded px-2 py-0.5 text-xs text-white placeholder-[#5b5b6e] focus:border-purple-400 outline-none"
                                            placeholder="Optional alias"
                                            value={v().alias || ""}
                                            onInput={(e) => updateVar(v().name, { alias: e.currentTarget.value })}
                                          />
                                        </div>
                                      </div>
                                    )}
                                  </Index>
                                </div>
                              </Show>
                            </div>
                          </Show>
                        </div>
                      </div>
                    </Show>

                    {/* ── TAB 3: Output / Dry Run Payload Preview ── */}
                    <Show when={activeStepTab() === "output"}>
                        <div class={`rounded-xl border bg-[#101018] p-4 flex flex-col min-h-[260px] shadow-lg ${
                          isDryRunView() ? "border-amber-500/45 border-dashed" : "border-[#2a2a3a]"
                        }`}>
                          <Show when={runData()} fallback={
                            <div class="flex-1 flex flex-col items-center justify-center py-6 text-center text-[#5b5b6e]">
                              <Show when={isDryRunStep()} fallback={
                                <>
                                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" class="mb-1 text-[#3a3a4e]">
                                    <circle cx="12" cy="12" r="10"></circle>
                                    <line x1="12" y1="16" x2="12" y2="12"></line>
                                    <line x1="12" y1="8" x2="12.01" y2="8"></line>
                                  </svg>
                                  <span class="text-[11px] font-medium text-[#7a7a8e]">Response Window</span>
                                  <span class="text-[10px] text-[#4a4a5e] mt-0.5">Click "Run" or "Stream Run" above to execute</span>
                                </>
                              }>
                                <span class="text-lg mb-1">🧪</span>
                                <span class="text-[11px] font-bold text-amber-300">Dry Run — Outgoing Payload Preview</span>
                                <span class="text-[10px] text-amber-200/70 mt-0.5 max-w-[260px]">
                                  External call skipped. Click &quot;Run&quot; above to inspect the exact payload(s) that would be sent.
                                </span>
                              </Show>
                            </div>
                          }>
                            <Show when={log()} fallback={
                              <div class="flex flex-col items-center justify-center flex-1 py-4 text-center text-[#5b5b6e]">
                                <Show when={isRunning()} fallback={
                                  <span class="text-xs italic">Step not executed in this run</span>
                                }>
                                  <svg class="animate-spin h-5 w-5 text-blue-500 mb-1" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                                  <span class="text-xs text-blue-400 animate-pulse font-medium">Executing step...</span>
                                </Show>
                              </div>
                            }>
                              <div class="flex flex-wrap items-center justify-between gap-2 mb-2 border-b border-[#2a2a3a]/30 pb-1.5">
                                <div class="flex items-center gap-2">
                                  <Show
                                    when={log()!.dryRun || log()!.meta?.dryRun}
                                    fallback={
                                      <span class={`px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider ${
                                        log()!.status === "success"
                                          ? "bg-emerald-500/20 text-emerald-400"
                                          : log()!.status === "waiting_approval"
                                            ? "bg-amber-500/20 text-amber-300"
                                            : "bg-red-500/20 text-red-400"
                                      }`}>
                                        {log()!.status === "waiting_approval" ? "waiting approval" : log()!.status}
                                      </span>
                                    }
                                  >
                                    <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-amber-500/20 text-amber-200 border border-amber-500/40">
                                      🧪 DRY RUN · NOT SENT
                                    </span>
                                  </Show>
                                  <Show when={log()!.latencyMs && !(log()!.dryRun || log()!.meta?.dryRun)}>
                                    <span class="text-[10px] text-[#5b5b6e] font-mono">{log()!.latencyMs}ms</span>
                                  </Show>
                                  <Show when={log()!.timestamp || runData()?.endTime || runData()?.startTime}>
                                    <span class="text-[10px] text-[#7a7a8e] font-mono">
                                      {formatTraceTimestamp(log()!.timestamp || runData()?.endTime || runData()?.startTime)}
                                    </span>
                                  </Show>
                                </div>
                                
                                <Show
                                  when={isDryRunView()}
                                  fallback={
                                    <Show when={!step.type || step.type === "grpc" || step.type === "grpc_stream" || step.type === "rest" || step.type === "rest_stream" || step.type === "database" || step.type === "surreal_live" || step.type === "transform" || step.type === "text_transform" || step.type === "loop" || step.type === "join" || step.type === "timer" || step.type === "s3" || step.type === "authz" || step.type === "oauth_token" || step.type === "approval"}>
                                      <div class="flex p-0.5 bg-[#12121a] border border-[#2a2a3a] rounded-lg shadow-sm">
                                        <button
                                          type="button"
                                          onClick={() => setResultTab("response")}
                                          class={`px-2 py-0.5 text-[10px] font-bold rounded-md transition-all ${
                                            resultTab() === "response" ? "bg-emerald-500/10 text-emerald-400" : "text-[#5b5b6e] hover:text-[#8b8b9e]"
                                          }`}
                                        >
                                          Response
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setResultTab("payload")}
                                          class={`px-2 py-0.5 text-[10px] font-bold rounded-md transition-all ${
                                            resultTab() === "payload" ? "bg-blue-500/10 text-blue-400" : "text-[#5b5b6e] hover:text-[#8b8b9e]"
                                          }`}
                                        >
                                          Payload
                                        </button>
                                      </div>
                                    </Show>
                                  }
                                >
                                  <div class="flex items-center gap-1.5">
                                    <span class="px-2 py-0.5 text-[10px] font-bold rounded-md bg-blue-500/15 text-blue-300 border border-blue-500/30">
                                      Payload Only
                                    </span>
                                    <button
                                      type="button"
                                      onClick={copyDryRunPayload}
                                      class="px-2 py-0.5 text-[10px] font-semibold rounded-md bg-[#181826] hover:bg-blue-500/20 text-[#cbd5e1] border border-[#2a2a3a] transition-colors"
                                    >
                                      {copiedDryPayload() ? "✓ Copied" : "Copy"}
                                    </button>
                                  </div>
                                </Show>
                                
                                <Show when={step.type === "table" || step.type === "chart"}>
                                  <span class="text-[10px] text-[#5b5b6e] font-mono">
                                    {stepData().length} rows
                                  </span>
                                </Show>
                              </div>
                              
                              <div class="flex-1 flex flex-col justify-start overflow-hidden">
                                <Show when={isDryRunView()} fallback={
                                <Show when={!step.type || step.type === "grpc" || step.type === "grpc_stream" || step.type === "rest" || step.type === "rest_stream" || step.type === "database" || step.type === "surreal_live" || step.type === "transform" || step.type === "text_transform" || step.type === "loop" || step.type === "join" || step.type === "timer" || step.type === "s3" || step.type === "authz" || step.type === "oauth_token" || step.type === "approval"}>
                                  <Show when={resultTab() === "payload"}>
                                    <pre class="text-xs text-blue-300 font-mono overflow-auto max-h-[55vh] bg-[#0a0a0f] p-3 rounded-lg border border-[#2a2a3a]/40 custom-scrollbar whitespace-pre-wrap break-all flex-1">
                                      {typeof log()!.request === "string" ? log()!.request : JSON.stringify(log()!.request, null, 2)}
                                    </pre>
                                  </Show>
                                  <Show when={resultTab() === "response"}>
                                    <pre class={`text-xs font-mono overflow-auto max-h-[55vh] bg-[#0a0a0f] p-3 rounded-lg border border-[#2a2a3a]/40 custom-scrollbar whitespace-pre-wrap break-all flex-1 ${
                                      log()!.error ? "text-red-300 border-red-500/20 bg-red-950/5" : "text-emerald-300"
                                    }`}>
                                      {log()!.error || (typeof log()!.response === "string" ? log()!.response : JSON.stringify(log()!.response, null, 2))}
                                    </pre>
                                    <Show when={responseFields().length > 0}>
                                      <div class="mt-2 pt-2 border-t border-[#2a2a3a]/50">
                                        <div class="flex items-center justify-between mb-1.5">
                                          <span class="text-[10px] font-semibold text-[#8b8b9e] flex items-center gap-1.5">
                                            <span class="text-emerald-400">⚡</span>
                                            <span>Usable values ({responseFields().length}):</span>
                                          </span>
                                          <span class="text-[9px] text-[#5b5b6e]">Click to copy variable</span>
                                        </div>
                                        <div class="flex flex-wrap gap-1.5 max-h-[72px] overflow-y-auto custom-scrollbar">
                                          <For each={responseFields()}>
                                            {(f) => (
                                              <button
                                                type="button"
                                                onClick={() => copyFieldVar(f.path)}
                                                title={`Sample: ${f.sample !== undefined ? JSON.stringify(f.sample) : "n/a"}\nClick to copy: {{ steps.${step.id}.response.${f.path} }}`}
                                                class="group inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#161622] hover:bg-emerald-500/20 border border-[#2a2a3a] hover:border-emerald-500/40 text-[10px] font-mono text-emerald-300 transition-colors"
                                              >
                                                <span>{f.path}</span>
                                                <span class="text-[8px] text-[#6b6b80] group-hover:text-emerald-400">({f.type})</span>
                                                <Show when={copiedField() === f.path}>
                                                  <span class="text-[8px] font-bold text-cyan-300 animate-pulse ml-0.5">✓ Copied</span>
                                                </Show>
                                              </button>
                                            )}
                                          </For>
                                        </div>
                                      </div>
                                    </Show>
                                  </Show>
                                </Show>
                                }>
                                  <div class="flex flex-col gap-2 flex-1 overflow-hidden">
                                    <Show when={dryRunTargetSummary() || Array.isArray(log()!.request?.payloads)}>
                                      <div class="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-950/25 border border-amber-500/25 text-[10px]">
                                        <Show when={dryRunTargetSummary()}>
                                          <span class="font-mono text-amber-200 truncate">{dryRunTargetSummary()}</span>
                                        </Show>
                                        <Show when={Array.isArray(log()!.request?.payloads)}>
                                          <span class="px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-200 font-bold shrink-0">
                                            {log()!.request.payloads.length} payload{log()!.request.payloads.length === 1 ? "" : "s"} would be sent
                                          </span>
                                        </Show>
                                      </div>
                                    </Show>
                                    <pre class="text-xs text-blue-300 font-mono overflow-auto max-h-[55vh] bg-[#0a0a0f] p-3 rounded-lg border border-amber-500/25 custom-scrollbar whitespace-pre-wrap break-all flex-1">
                                      {dryRunPayloadText()}
                                    </pre>
                                  </div>
                                </Show>
                                
                                <Show when={step.type === "table"}>
                                  <div class="flex-1 overflow-auto flex flex-col max-h-[420px]">
                                    <Show when={stepData().length > 0} fallback={
                                      <div class="text-[11px] text-[#5b5b6e] italic py-4 text-center border border-dashed border-[#2a2a3a] rounded-lg flex-1 flex items-center justify-center">
                                        No table rows found
                                      </div>
                                    }>
                                      <DashTable compact={true} data={stepData()} columns={log()!.meta?.columns} />
                                    </Show>
                                  </div>
                                  <Show when={responseFields().length > 0}>
                                    <div class="mt-2 pt-2 border-t border-[#2a2a3a]/50">
                                      <div class="flex items-center justify-between mb-1.5">
                                        <span class="text-[10px] font-semibold text-[#8b8b9e] flex items-center gap-1.5">
                                          <span class="text-emerald-400">⚡</span>
                                          <span>Columns / values ({responseFields().length}):</span>
                                        </span>
                                        <span class="text-[9px] text-[#5b5b6e]">Click to copy variable</span>
                                      </div>
                                      <div class="flex flex-wrap gap-1.5 max-h-[72px] overflow-y-auto custom-scrollbar">
                                        <For each={responseFields()}>
                                          {(f) => (
                                            <button
                                              type="button"
                                              onClick={() => copyFieldVar(f.path)}
                                              title={`Sample: ${f.sample !== undefined ? JSON.stringify(f.sample) : "n/a"}\nClick to copy: {{ steps.${step.id}.response.${f.path} }}`}
                                              class="group inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#161622] hover:bg-emerald-500/20 border border-[#2a2a3a] hover:border-emerald-500/40 text-[10px] font-mono text-emerald-300 transition-colors"
                                            >
                                              <span>{f.path}</span>
                                              <span class="text-[8px] text-[#6b6b80] group-hover:text-emerald-400">({f.type})</span>
                                              <Show when={copiedField() === f.path}>
                                                <span class="text-[8px] font-bold text-cyan-300 animate-pulse ml-0.5">✓ Copied</span>
                                              </Show>
                                            </button>
                                          )}
                                        </For>
                                      </div>
                                    </div>
                                  </Show>
                                </Show>
                                
                                <Show when={step.type === "chart"}>
                                  <div class="flex-1 overflow-hidden flex flex-col justify-center min-h-[300px]">
                                    <Show when={stepData().length > 0} fallback={
                                      <div class="text-[11px] text-[#5b5b6e] italic py-4 text-center border border-dashed border-[#2a2a3a] rounded-lg flex-1 flex items-center justify-center">
                                        No chart points found
                                      </div>
                                    }>
                                      <Show when={step.chartType === "timeline"} fallback={
                                        <Suspense fallback={<div class="h-[250px] animate-pulse rounded bg-[#101015]" />}>
                                          <DashChart
                                            data={stepData()}
                                            xKey={log()!.meta?.xKey || step.xKey}
                                            yKey={log()!.meta?.yKey || step.yKey}
                                            chartType={log()!.meta?.chartType || step.chartType || "bar"}
                                            accentColor="blue"
                                            height="250px"
                                            title={step.name || step.id}
                                          />
                                        </Suspense>
                                      }>
                                        <Suspense fallback={<div class="h-[250px] animate-pulse rounded bg-[#101015]" />}>
                                          <DashTimeline
                                            data={stepData()}
                                            xKey={log()!.meta?.xKey || step.xKey}
                                            yKey={log()!.meta?.yKey || step.yKey}
                                            height="250px"
                                            title={step.name || step.id}
                                          />
                                        </Suspense>
                                      </Show>
                                    </Show>
                                  </div>
                                </Show>

                                <Show when={step.type === "infographic"}>
                                  <div class="flex-1 overflow-hidden flex flex-col">
                                    <Suspense fallback={<div class="h-[220px] animate-pulse rounded bg-[#101015]" />}>
                                      <InfographicWidget
                                        syntax={log()!.meta?.infographicSyntax || step.infographicSyntax}
                                        data={log()!.response}
                                        editable={false}
                                        title={step.name || step.id}
                                        height="220px"
                                      />
                                    </Suspense>
                                  </div>
                                </Show>
                              </div>
                            </Show>
                          </Show>
                        </div>
                    </Show>
                    </div>
                  </div>
                    );
                  })()
                );
              }}
            </For>
            </Show>
          </Show>
        </section>
      </div>
      {/* Settings Modal */}
      <Show when={showSettings()}>
        <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 text-left">
          <div class="card max-w-lg w-full p-6 space-y-6 shadow-2xl border border-[#2a2a3a] bg-[#0c0c12]">
            <div class="flex items-center justify-between border-b border-[#2a2a3a] pb-4">
              <h2 class="text-xl font-bold text-white flex items-center gap-2">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
                Workflow Settings
              </h2>
              <button 
                onClick={() => setShowSettings(false)}
                class="text-[#8b8b9e] hover:text-white transition-colors"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
              </button>
            </div>

            <div class="space-y-4">
              <div>
                <label class="mb-1 block text-sm font-medium text-[#8b8b9e]">Proto File</label>
                <select
                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-3 text-sm text-white focus:border-blue-500 focus:outline-none"
                  value={protoId()}
                  onChange={(e) => setProtoId(e.currentTarget.value)}
                >
                  <option value="">No Proto File (REST / Table Only)</option>
                  <Show when={!savedProtos.loading}>
                    <For each={savedProtos()}>
                      {(p) => (
                        <option value={p.id}>{p.name}</option>
                      )}
                    </For>
                  </Show>
                </select>
                <p class="mt-2 text-[10px] text-[#5b5b6e]">
                  Select a saved proto definition file from registry to enable autocomplete and service selectors in steps.
                </p>
              </div>

              <div>
                <label class="mb-1 block text-sm font-medium text-[#8b8b9e]">Server Address</label>
                <input
                  type="text"
                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-3 text-sm text-white focus:border-blue-500 focus:outline-none"
                  placeholder="e.g. localhost:50051"
                  value={serverAddress()}
                  onInput={(e) => setServerAddress(e.currentTarget.value)}
                />
              </div>

              <div class="rounded-lg bg-[#0a0a12] border border-emerald-500/15 p-3 space-y-2">
                  <label class="block text-xs font-medium text-emerald-400/80">
                    <span class="inline-flex items-center gap-1.5">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                      Trusted CA Certificate
                    </span>
                  </label>
                  <select
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
                    value={caId()}
                    onChange={(e) => setCaId(e.currentTarget.value)}
                  >
                    <option value="">None</option>
                    <option value={ACCEPT_ALL_CA}>Accept All</option>
                    <Show when={!savedCas.loading}>
                      <For each={savedCas()}>
                        {(ca) => (
                          <option value={ca.id}>{ca.name}</option>
                        )}
                      </For>
                    </Show>
                  </select>
                  <p class="text-[10px] text-[#5a5a6e]">
                    None uses plaintext. Accept All uses TLS without certificate validation. A selected CA uses TLS and validates the server certificate. <a href="/TrustedCA" class="text-emerald-400/70 hover:text-emerald-400 underline" target="_blank">Manage CAs →</a>
                  </p>
              </div>

              <div class="border-t border-[#2a2a3a]/60 pt-4">
                <label class="mb-1 block text-sm font-medium text-[#8b8b9e]">
                  Schedule (Cron)
                  <span class="ml-1 text-[10px] text-[#5b5b6e]">e.g. */5 * * * *</span>
                </label>
                <input
                  type="text"
                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-3 text-sm text-white focus:border-blue-500 focus:outline-none placeholder:text-[#5b5b6e]"
                  placeholder="Leave empty for manual only"
                  value={schedule()}
                  onInput={(e) => setSchedule(e.currentTarget.value)}
                />
                <p class="mt-2 text-[10px] text-[#5b5b6e]">
                  Uses standard cron syntax (min hour day month weekday).
                </p>
              </div>

              <div class="border-t border-[#2a2a3a]/60 pt-4">
                <label class="mb-1 block text-sm font-medium text-[#8b8b9e]">OAuth Connection</label>
                <select
                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-3 text-sm text-white focus:border-blue-500 focus:outline-none"
                  value={connectionId() || ""}
                  onChange={(e) => setConnectionId(e.currentTarget.value)}
                >
                  <option value="">No Connection (Public / Unauthenticated)</option>
                  <Show when={!connections.loading}>
                    <For each={connections()}>
                      {(conn) => (
                        <option value={conn.id}>{conn.name}</option>
                      )}
                    </For>
                  </Show>
                </select>
                <p class="mt-2 text-[10px] text-[#5b5b6e]">
                  Selected connection will retrieve an OAuth token and inject it as <code class="text-[#8b8b9e] font-mono">Authorization: Bearer &lt;token&gt;</code>.
                </p>
              </div>
            </div>

            <div class="pt-4 border-t border-[#2a2a3a] flex justify-end">
              <button 
                onClick={() => setShowSettings(false)}
                class="btn-primary px-6 py-2.5"
              >
                Close Settings
              </button>
            </div>
          </div>
        </div>
      </Show>
    </main>
  );
}

function IdpTokenInsertBar(props: {
  step: any;
  index: number;
  updateStep: (idx: number, key: string, val: any) => void;
  connections: any[];
  prefetchedTokens: Record<string, { loading: boolean; token?: string; error?: string; latencyMs?: number }>;
  onPrefetch: (connId: string) => void;
  onInsertAtCursor: (text: string) => boolean;
}) {
  const [showFullToken, setShowFullToken] = createSignal(false);
  const [copied, setCopied] = createSignal(false);

  const oauthConnections = () =>
    (props.connections || []).filter((c: any) => isOAuthProvider(c));

  const activeOauthConn = () => {
    const all = oauthConnections();
    if (props.step?.authConnectionId) {
      const match = all.find((c: any) => c.id === props.step.authConnectionId);
      if (match) return match;
    }
    if (props.step?.connectionId) {
      const match = all.find((c: any) => c.id === props.step.connectionId);
      if (match) return match;
    }
    return all[0];
  };

  const tokenState = () => {
    const conn = activeOauthConn();
    if (!conn) return undefined;
    const cleanId = String(conn.id).replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
    return props.prefetchedTokens[cleanId] || props.prefetchedTokens[conn.id];
  };

  const isAuthStepMode = () => props.step?.authType === "auth_step";
  const authTokenPlaceholder = () =>
    isAuthStepMode()
      ? `{{ ${props.step?.authTokenVar || "auth_token"} }}`
      : "{{ auth.access_token }}";

  const insertBearerHeader = (useLiteralToken: boolean) => {
    const conn = activeOauthConn();
    if (!isAuthStepMode() && conn) {
      props.updateStep(props.index, "authConnectionId", conn.id);
      props.updateStep(props.index, "authType", "oauth");
    }
    const literal = tokenState()?.token;
    const headerValue = useLiteralToken && literal ? `Bearer ${literal}` : `Bearer ${authTokenPlaceholder()}`;
    let headersObj: Record<string, any> = {};
    try {
      const raw = props.step?.headersTemplate || "{}";
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        headersObj = { ...parsed };
      }
    } catch {}
    headersObj["Authorization"] = headerValue;
    props.updateStep(props.index, "headersTemplate", JSON.stringify(headersObj, null, 2));
  };

  return (
    <Show when={oauthConnections().length > 0}>
      <div class="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2.5 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="text-sm">🔑</span>
            <span class="font-bold text-amber-300">IDP / OAuth Access Token (Prefetch &amp; Insert)</span>
            <Show when={oauthConnections().length > 1}>
              <select
                class="rounded border border-amber-500/30 bg-[#141420] px-2 py-0.5 text-[11px] text-amber-200 focus:outline-none"
                value={activeOauthConn()?.id || ""}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  props.updateStep(props.index, "authConnectionId", id);
                  props.onPrefetch(id);
                }}
              >
                <For each={oauthConnections()}>
                  {(c: any) => (
                    <option value={c.id}>
                      {c.name} {c.oauthVerifiedAt ? "(✓ Verified)" : "(⚠ Not tested)"}
                    </option>
                  )}
                </For>
              </select>
            </Show>
            <Show when={oauthConnections().length === 1 && activeOauthConn()}>
              <span class="text-[11px] font-mono text-amber-200/80 bg-black/30 px-2 py-0.5 rounded border border-amber-500/20">
                {activeOauthConn()?.name}
              </span>
            </Show>
          </div>

          <div class="flex items-center gap-2">
            <Show when={tokenState()?.loading}>
              <span class="text-[10px] font-mono text-amber-300 animate-pulse">Prefetching access_token...</span>
            </Show>
            <Show when={!tokenState()?.loading && tokenState()?.token}>
              <span class="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/30 text-emerald-300">
                ✓ Token Prefetched {tokenState()?.latencyMs !== undefined ? `(${tokenState()?.latencyMs}ms)` : ""}
              </span>
            </Show>
            <Show when={!tokenState()?.loading && tokenState()?.error}>
              <span class="text-[10px] font-mono px-2 py-0.5 rounded bg-red-500/20 border border-red-500/30 text-red-300" title={tokenState()?.error}>
                ⚠️ Prefetch failed
              </span>
            </Show>
            <button
              type="button"
              onClick={() => activeOauthConn() && props.onPrefetch(activeOauthConn().id)}
              disabled={tokenState()?.loading}
              class="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/30 text-amber-200 text-[10px] font-semibold transition-colors disabled:opacity-40"
            >
              ↻ Prefetch Token
            </button>
          </div>
        </div>

        <Show when={tokenState()?.error}>
          <div class="text-[11px] font-mono text-red-300 bg-red-950/40 border border-red-500/20 rounded px-2.5 py-1.5 break-all">
            {tokenState()?.error}
          </div>
        </Show>

        <Show when={tokenState()?.token}>
          <div class="flex items-center justify-between gap-2 bg-black/40 border border-emerald-500/20 rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-emerald-300">
            <div class="break-all">
              <span class="text-[#8b8b9e] mr-1.5">access_token:</span>
              {showFullToken()
                ? tokenState()!.token
                : `${tokenState()!.token!.slice(0, 36)}...${tokenState()!.token!.slice(-8)}`}
            </div>
            <div class="flex items-center gap-1.5 shrink-0 font-sans">
              <button
                type="button"
                onClick={() => setShowFullToken(!showFullToken())}
                class="px-1.5 py-0.5 rounded bg-[#1e1e2e] hover:bg-[#2a2a3e] text-[#c8c8d8] text-[10px]"
              >
                {showFullToken() ? "Hide" : "Show"}
              </button>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(tokenState()!.token!);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                }}
                class="px-1.5 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 text-[10px] font-semibold"
              >
                {copied() ? "✓ Copied" : "Copy"}
              </button>
            </div>
          </div>
        </Show>

        <div class="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => insertBearerHeader(false)}
            class="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-emerald-200 text-[11px] font-semibold transition-colors"
            title={`Sets "Authorization": "Bearer ${authTokenPlaceholder()}" in Step Headers`}
          >
            + Insert Bearer Header (<code class="font-mono text-[10px]">{authTokenPlaceholder()}</code>)
          </button>

          <Show when={tokenState()?.token}>
            <button
              type="button"
              onClick={() => insertBearerHeader(true)}
              class="px-2.5 py-1 rounded-lg bg-blue-500/20 hover:bg-blue-500/30 border border-blue-500/30 text-blue-200 text-[11px] font-semibold transition-colors"
              title="Inserts the prefetched Bearer access_token value directly into Step Headers"
            >
              + Insert Prefetched Bearer Token
            </button>
          </Show>

          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              if (!props.onInsertAtCursor(authTokenPlaceholder())) {
                insertBearerHeader(false);
              }
            }}
            class="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-200 text-[11px] font-mono transition-colors"
            title={`Inserts ${authTokenPlaceholder()} at the active input cursor (or into Headers if no input is focused)`}
          >
            + {authTokenPlaceholder()}
          </button>
        </div>
      </div>
    </Show>
  );
}

function SavedStepAuthTokenBar(props: {
  step: any;
  index: number;
  allSteps: any[];
  connections: any[];
  updateStep: (idx: number, key: string, val: any) => void;
}) {
  const authSteps = () =>
    (props.allSteps || []).filter((s: any) => s?.type === "oauth_token" && s.id !== props.step?.id);

  const selectedValue = () =>
    props.step?.authType === "auth_step" ? (props.step?.authStepId || "") : "";

  return (
    <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/25 bg-rose-500/5 px-3 py-2 text-xs">
      <div class="flex items-center gap-2 min-w-0">
        <span class="text-sm">🔐</span>
        <span class="font-semibold text-rose-200 shrink-0">Token Source:</span>
        <span class="text-[10px] text-[#8b8b9e] hidden sm:inline">
          Reuse a token from an Authentication step instead of the connection's default auth
        </span>
      </div>
      <select
        class="rounded-lg border border-rose-500/35 bg-[#12121d] px-2.5 py-1 text-xs text-white font-mono focus:border-rose-400 focus:outline-none"
        value={selectedValue()}
        onChange={(e) => {
          const val = e.currentTarget.value;
          if (!val) {
            props.updateStep(props.index, "authType", "none");
            props.updateStep(props.index, "authStepId", undefined);
            props.updateStep(props.index, "authTokenVar", undefined);
            props.updateStep(props.index, "authConnectionId", undefined);
          } else {
            const target = authSteps().find((s: any) => s.id === val);
            props.updateStep(props.index, "authType", "auth_step");
            props.updateStep(props.index, "authStepId", val);
            props.updateStep(props.index, "authTokenVar", target?.tokenOutputVar || "auth_token");
            props.updateStep(props.index, "authConnectionId", undefined);
          }
        }}
      >
        <option value="">Inherit from Saved Connection</option>
        <For each={authSteps()}>
          {(as: any) => {
            const connName = (props.connections || []).find(
              (c: any) => c.id === (as.authConnectionId || as.connectionId)
            )?.name;
            return (
              <option value={as.id}>
                🔐 {as.id} → {`{{ ${as.tokenOutputVar || "auth_token"} }}`}{connName ? ` (${connName})` : ""}
              </option>
            );
          }}
        </For>
      </select>
    </div>
  );
}

function StepAuthSettings(props: {
  step: any;
  index: number;
  updateStep: (idx: number, key: string, val: any) => void;
  connections: any[];
  allSteps?: any[];
  isSavedConnection?: boolean;
  onPrefetch?: (connId: string) => void;
  onRefresh?: () => void;
  isLoading?: boolean;
}) {
  const [offloadingField, setOffloadingField] = createSignal<string | null>(null);
  const currentAuthType = () => props.step?.authType || "none";
  const oauthConnections = () => (props.connections || []).filter((c: any) => isOAuthProvider(c));
  const authSteps = () =>
    (props.allSteps || []).filter((s: any) => s?.type === "oauth_token" && s.id !== props.step?.id);
  const currentAuthConnId = () =>
    props.step?.authConnectionId || (props.step?.authType === "oauth" ? props.step?.connectionId : "");
  const selectedConnection = () => {
    if (!props.connections) return undefined;
    const targetId = currentAuthConnId();
    return (props.connections || []).find((c: any) => c.id === targetId);
  };
  const isBearerTemplate = () =>
    typeof props.step?.bearerToken === "string" && props.step.bearerToken.includes("{{");

  const offloadStepSecret = async (field: string, currentValue: string) => {
    if (!currentValue || isVaultSecretRef(currentValue)) return;
    setOffloadingField(field);
    try {
      const res = await fetch("/api/vault", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "offload_step_secret",
          stepId: props.step?.id || `step_${props.index + 1}`,
          field,
          value: currentValue,
        }),
      });
      const json = await res.json();
      if (res.ok && json.ref) {
        props.updateStep(props.index, field, json.ref);
      } else {
        alert(json.error || "Could not store secret in OpenBao. Ensure OpenBao is configured in /connections.");
      }
    } catch (e: any) {
      alert(e.message || "Failed to store secret in OpenBao");
    } finally {
      setOffloadingField(null);
    }
  };

  return (
    <div class="mt-4 border-t border-[#2a2a3a]/60 pt-4 text-left">
      <label class="mb-2 block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">Authentication</label>
      
      <div class="flex flex-wrap p-1 bg-[#151520] rounded-lg max-w-md mb-3 gap-0.5">
        <button
          type="button"
          onClick={() => {
            props.updateStep(props.index, "authType", "none");
            props.updateStep(props.index, "authConnectionId", undefined);
          }}
          class={`flex-1 px-2 py-1 text-xs font-bold rounded transition-all ${currentAuthType() === "none" ? "bg-blue-600 text-white shadow" : "text-[#8b8b9e] hover:text-white"}`}
        >
          {props.isSavedConnection ? "Inherit" : "None"}
        </button>
        <button
          type="button"
          onClick={() => {
            props.updateStep(props.index, "authType", "auth_step");
            props.updateStep(props.index, "authConnectionId", undefined);
            if (!props.step?.authStepId && authSteps().length > 0) {
              const first = authSteps()[0];
              props.updateStep(props.index, "authStepId", first.id);
              props.updateStep(props.index, "authTokenVar", first.tokenOutputVar || "auth_token");
            }
          }}
          class={`flex-1 px-2 py-1 text-xs font-bold rounded transition-all whitespace-nowrap ${currentAuthType() === "auth_step" ? "bg-rose-600 text-white shadow" : "text-rose-300/80 hover:text-white"}`}
          title="Reuse the extracted token from an Authentication step in this workflow"
        >
          🔐 Auth Step
        </button>
        <button
          type="button"
          onClick={() => {
            props.updateStep(props.index, "authType", "basic");
            props.updateStep(props.index, "authConnectionId", undefined);
          }}
          class={`flex-1 px-2 py-1 text-xs font-bold rounded transition-all ${currentAuthType() === "basic" ? "bg-blue-600 text-white shadow" : "text-[#8b8b9e] hover:text-white"}`}
        >
          Basic
        </button>
        <button
          type="button"
          onClick={() => {
            props.updateStep(props.index, "authType", "bearer");
            props.updateStep(props.index, "authConnectionId", undefined);
          }}
          class={`flex-1 px-2 py-1 text-xs font-bold rounded transition-all ${currentAuthType() === "bearer" ? "bg-blue-600 text-white shadow" : "text-[#8b8b9e] hover:text-white"}`}
        >
          Bearer
        </button>
        <button
          type="button"
          onClick={() => props.updateStep(props.index, "authType", "oauth")}
          class={`flex-1 px-2 py-1 text-xs font-bold rounded transition-all ${currentAuthType() === "oauth" ? "bg-amber-600 text-white shadow" : "text-[#8b8b9e] hover:text-white"}`}
        >
          OAuth
        </button>
      </div>

      <Show when={currentAuthType() === "auth_step"}>
        <div class="max-w-md space-y-2 p-3 rounded-lg bg-rose-500/5 border border-rose-500/25">
          <label class="block text-[10px] font-semibold text-rose-200 uppercase tracking-wider">
            Select Workflow Authentication Step
          </label>
          <Show
            when={authSteps().length > 0}
            fallback={
              <div class="text-[11px] text-rose-200/80">
                No Authentication steps in this workflow yet. Click <strong>+ Add Step → 🔐 Authentication (Login / OAuth)</strong> to create a shared login step.
              </div>
            }
          >
            <select
              class="w-full rounded border border-rose-500/35 bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-rose-400 focus:outline-none"
              value={props.step?.authStepId || ""}
              onChange={(e) => {
                const val = e.currentTarget.value;
                const target = authSteps().find((s: any) => s.id === val);
                props.updateStep(props.index, "authStepId", val);
                props.updateStep(props.index, "authTokenVar", target?.tokenOutputVar || "auth_token");
                props.updateStep(props.index, "authConnectionId", undefined);
              }}
            >
              <option value="" disabled>Choose an Authentication step...</option>
              <For each={authSteps()}>
                {(as: any) => {
                  const connName = (props.connections || []).find(
                    (c: any) => c.id === (as.authConnectionId || as.connectionId)
                  )?.name;
                  return (
                    <option value={as.id}>
                      🔐 {as.id} → {`{{ ${as.tokenOutputVar || "auth_token"} }}`}{connName ? ` (${connName})` : ""}
                    </option>
                  );
                }}
              </For>
            </select>
            <p class="text-[10px] text-[#8b8b9e]">
              The Authentication step automatically runs first; its extracted token is sent as <code class="font-mono text-emerald-300">Authorization: Bearer &lt;token&gt;</code> on this step.
            </p>
          </Show>
        </div>
      </Show>

      <Show when={currentAuthType() === "bearer"}>
        <div class="max-w-md space-y-1.5">
          <div class="flex items-center justify-between">
            <label class="text-[10px] text-[#8b8b9e]">Bearer Token (Static, Vault Ref, or {`{{ variable }}`})</label>
            <Show when={(props.step?.bearerToken || "").trim() && !isBearerTemplate()}>
              <div class="flex items-center gap-1.5">
                <span class={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                  isVaultSecretRef(props.step?.bearerToken)
                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                    : "bg-amber-500/15 text-amber-300 border-amber-500/30"
                }`}>
                  {isVaultSecretRef(props.step?.bearerToken) ? "🔒 OpenBao Safe" : "⚠️ Cleartext in DB"}
                </span>
                <Show when={!isVaultSecretRef(props.step?.bearerToken)}>
                  <button
                    type="button"
                    onClick={() => offloadStepSecret("bearerToken", props.step?.bearerToken)}
                    disabled={offloadingField() === "bearerToken"}
                    class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30"
                  >
                    {offloadingField() === "bearerToken" ? "Saving..." : "🔒 Move to OpenBao"}
                  </button>
                </Show>
              </div>
            </Show>
            <Show when={isBearerTemplate()}>
              <span class="text-[9px] font-bold px-1.5 py-0.5 rounded border bg-emerald-500/15 text-emerald-300 border-emerald-500/30">
                ✓ Dynamic Variable
              </span>
            </Show>
          </div>
          <input
            type={isVaultSecretRef(props.step?.bearerToken) || isBearerTemplate() ? "text" : "password"}
            class="w-full rounded border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-blue-500 focus:outline-none font-mono"
            placeholder="eyJhbGciOi..., {{ auth_token }}, or bao:secret/path#token"
            value={props.step?.bearerToken || ""}
            onInput={(e) => props.updateStep(props.index, "bearerToken", e.currentTarget.value)}
          />
          <Show when={authSteps().length > 0}>
            <div class="flex flex-wrap items-center gap-1 pt-0.5">
              <span class="text-[9px] text-[#8b8b9e]">Quick insert:</span>
              <For each={authSteps()}>
                {(as: any) => {
                  const v = as.tokenOutputVar || "auth_token";
                  return (
                    <button
                      type="button"
                      onClick={() => props.updateStep(props.index, "bearerToken", `{{ ${v} }}`)}
                      class="px-1.5 py-0.5 rounded text-[9px] font-mono bg-emerald-500/10 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30"
                    >
                      {`{{ ${v} }}`}
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={currentAuthType() === "basic"}>
        <div class="grid grid-cols-2 gap-3 max-w-md">
          <div>
            <label class="mb-1 block text-[10px] text-[#8b8b9e]">Username</label>
            <input
              type="text"
              class="w-full rounded border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-blue-500 focus:outline-none"
              placeholder="Username"
              value={props.step?.authUsername || ""}
              onInput={(e) => props.updateStep(props.index, "authUsername", e.currentTarget.value)}
            />
          </div>
          <div>
            <div class="mb-1 flex items-center justify-between">
              <label class="text-[10px] text-[#8b8b9e]">Password</label>
              <Show when={(props.step?.authPassword || "").trim()}>
                <div class="flex items-center gap-1">
                  <span class={`text-[9px] font-bold px-1 py-0.5 rounded border ${
                    isVaultSecretRef(props.step?.authPassword)
                      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                      : "bg-amber-500/15 text-amber-300 border-amber-500/30"
                  }`}>
                    {isVaultSecretRef(props.step?.authPassword) ? "🔒 OpenBao" : "⚠️ Cleartext"}
                  </span>
                  <Show when={!isVaultSecretRef(props.step?.authPassword)}>
                    <button
                      type="button"
                      onClick={() => offloadStepSecret("authPassword", props.step?.authPassword)}
                      disabled={offloadingField() === "authPassword"}
                      class="text-[9px] font-bold px-1 py-0.5 rounded bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30"
                      title="Offload password to OpenBao KV v2"
                    >
                      {offloadingField() === "authPassword" ? "..." : "🔒"}
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
            <input
              type={isVaultSecretRef(props.step?.authPassword) ? "text" : "password"}
              class="w-full rounded border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-blue-500 focus:outline-none"
              placeholder="Password or bao:secret/..."
              value={props.step?.authPassword || ""}
              onInput={(e) => props.updateStep(props.index, "authPassword", e.currentTarget.value)}
            />
          </div>
        </div>
      </Show>

      <Show when={currentAuthType() === "oauth"}>
        <div class="max-w-md space-y-2">
          <div class="flex items-center justify-between mb-1">
            <label class="block text-[10px] text-[#8b8b9e]">Select OAuth Provider Connection</label>
            <Show when={props.onRefresh}>
              <button
                type="button"
                onClick={() => props.onRefresh?.()}
                class="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-[#1e1e2e] hover:bg-[#2a2a3e] text-[#8b8b9e] hover:text-white border border-[#2a2a3a] transition-colors flex items-center gap-1"
                title="Reload connections from server"
              >
                ↻ Refresh
              </button>
            </Show>
          </div>
          <Show
            when={oauthConnections().length > 0}
            fallback={
              <div class="p-2.5 rounded-lg border border-amber-500/20 bg-amber-500/5 text-amber-300 text-xs flex items-center justify-between gap-2">
                <span>
                  {props.isLoading ? "Loading connections..." : "No OAuth provider connections found in /connections."}
                </span>
                <div class="flex items-center gap-1.5 shrink-0">
                  <Show when={props.onRefresh}>
                    <button
                      type="button"
                      onClick={() => props.onRefresh?.()}
                      class="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 text-[10px] font-medium"
                    >
                      ↻ Refresh
                    </button>
                  </Show>
                  <a href="/connections" target="_blank" class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-200 text-[10px] underline">
                    + Create Connection ↗
                  </a>
                </div>
              </div>
            }
          >
            <select
              class="w-full rounded border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white focus:border-amber-500 focus:outline-none"
              value={currentAuthConnId() || ""}
              onChange={(e) => {
                const val = e.currentTarget.value;
                props.updateStep(props.index, "authConnectionId", val);
                if (props.onPrefetch) props.onPrefetch(val);
              }}
            >
              <option value="" disabled>Select OAuth Connection...</option>
              <For each={oauthConnections()}>
                {(conn) => (
                  <option value={conn.id}>
                    🔑 {conn.name} {conn.oauthVerifiedAt ? "(✓ Verified)" : "(⚠ Not tested)"}
                  </option>
                )}
              </For>
            </select>
          </Show>
          
          <Show when={selectedConnection()}>
            <div class="space-y-1 pt-1">
              <Show when={selectedConnection()?.oauthVerifiedAt}>
                <div class="text-[10px] text-emerald-400 font-mono flex items-center gap-1.5">
                  <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                  Verified IDP connection (Token path: <span class="font-bold text-white">{selectedConnection()?.tokenPath || "access_token"}</span>)
                </div>
              </Show>
              <Show when={!selectedConnection()?.oauthVerifiedAt}>
                <div class="text-[10px] text-amber-400 font-mono flex items-center gap-1.5 bg-amber-500/10 p-1.5 rounded border border-amber-500/20">
                  <span>⚠</span>
                  <span>Warning: This OAuth connection has not been tested in <code>/connections</code> yet.</span>
                </div>
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function formatTraceTimestamp(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? String(ts) : d.toISOString();
}

const TIMEOUT_PRESETS: Array<{ label: string; ms: number }> = [
  { label: "15s", ms: 15000 },
  { label: "60s", ms: 60000 },
  { label: "5m", ms: 300000 },
  { label: "15m", ms: 900000 },
];

function TimeoutOverrideField(props: {
  label?: string;
  placeholder?: string;
  value?: number;
  onChange: (ms: number | undefined) => void;
}) {
  return (
    <div>
      <div class="mb-1 flex items-center justify-between gap-1">
        <label class="block text-[11px] text-[#8b8b9e]">{props.label || "Override Timeout (ms)"}</label>
        <div class="flex items-center gap-1">
          <For each={TIMEOUT_PRESETS}>
            {(preset) => (
              <button
                type="button"
                onClick={() => props.onChange(preset.ms)}
                class={`px-1.5 py-0.2 rounded text-[9px] font-mono border transition-colors ${
                  Number(props.value) === preset.ms
                    ? "bg-blue-500/25 border-blue-400/50 text-blue-200"
                    : "bg-[#1a1a26] border-[#2a2a3a] text-[#8b8b9e] hover:text-white"
                }`}
              >
                {preset.label}
              </button>
            )}
          </For>
        </div>
      </div>
      <input
        type="number"
        min="100"
        step="1000"
        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1a1a26] p-2 text-xs text-white font-mono focus:border-blue-500 focus:outline-none"
        placeholder={props.placeholder || "Inherited / Default"}
        value={props.value ?? ""}
        onInput={(e) => {
          const raw = e.currentTarget.value.trim();
          const parsed = raw ? Number(raw) : NaN;
          props.onChange(Number.isFinite(parsed) && parsed > 0 ? parsed : undefined);
        }}
      />
    </div>
  );
}
