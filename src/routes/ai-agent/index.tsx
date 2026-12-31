import { createSignal, onMount, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  Loader2,
  Plug,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
} from "lucide-solid";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { TabsList, TabsTrigger } from "~/components/ui/tabs";
import type {
  ApiAgentDiscoveredTool,
  ApiAgentManagedApp,
} from "~/lib/aiAgentSse";

type VisibilityMode = "authenticated" | "roles" | "all";
type AuthzMode = "allow_all" | "rrm_audit" | "rrm_enforce";
type InboundAuthType = "none" | "bearer" | "api_key";
type RrmProvider = "authzen_rest" | "authzen_grpc" | "rrm_grpc";
type RrmAuthType = "none" | "basic" | "bearer";

interface CaOption {
  id: string;
  name: string;
}

interface ConnectionOption {
  id: string;
  name: string;
  type: string;
  url?: string;
  serverAddress?: string;
}

interface HealthTestResult {
  ok: boolean;
  version?: string;
  latencyMs: number;
  appsCount: number;
  toolsCount: number;
  error?: string;
}

interface RrmTestResult {
  allowed: boolean;
  enforced: boolean;
  mode: string;
  provider?: string;
  namespace?: string;
  reason: string;
  determiningPolicies?: string[];
  errors?: string[];
  latencyMs?: number;
}

const ALL_ROLES = ["admin", "creator", "user", "viewer"] as const;

export default function AiAgentConfigPage() {
  const [loading, setLoading] = createSignal(true);
  const [authError, setAuthError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [resetting, setResetting] = createSignal(false);
  const [saveMessage, setSaveMessage] = createSignal<{ kind: "ok" | "err"; text: string } | null>(null);

  // Source / meta
  const [configSource, setConfigSource] = createSignal<"db" | "env" | "none">("none");
  const [envHasUrl, setEnvHasUrl] = createSignal(false);
  const [envUrlPreview, setEnvUrlPreview] = createSignal<string | undefined>(undefined);
  const [savedConfigSnapshot, setSavedConfigSnapshot] = createSignal<string | null>(null);

  // Section 1: api-agent container connection
  const [enabled, setEnabled] = createSignal(false);
  const [url, setUrl] = createSignal("");
  const [caId, setCaId] = createSignal("");
  const [acceptInvalidCert, setAcceptInvalidCert] = createSignal(false);
  const [apiAgentAuthType, setApiAgentAuthType] = createSignal<InboundAuthType>("none");
  const [apiAgentAuthHeader, setApiAgentAuthHeader] = createSignal("X-API-Key");
  const [apiAgentAuthToken, setApiAgentAuthToken] = createSignal("");
  const [hasApiAgentAuthToken, setHasApiAgentAuthToken] = createSignal(false);
  const [defaultAppIdsText, setDefaultAppIdsText] = createSignal("");
  const [defaultModel, setDefaultModel] = createSignal("");
  const [defaultMaxSteps, setDefaultMaxSteps] = createSignal("");
  const [timeoutMs, setTimeoutMs] = createSignal("600000");

  // Health test
  const [testingConn, setTestingConn] = createSignal(false);
  const [connResult, setConnResult] = createSignal<HealthTestResult | null>(null);

  // Section 2: solid-api & ai-agent presets & managed apps
  const [apps, setApps] = createSignal<ApiAgentManagedApp[]>([]);
  const [toolsByApp, setToolsByApp] = createSignal<Record<string, ApiAgentDiscoveredTool[]>>({});
  const [loadingApps, setLoadingApps] = createSignal(false);
  const [appsError, setAppsError] = createSignal<string | null>(null);
  const [expandedAppIds, setExpandedAppIds] = createSignal<Record<string, boolean>>({});
  const [appBusyId, setAppBusyId] = createSignal<string | null>(null);

  const [presetProtocol, setPresetProtocol] = createSignal<"grpc" | "mcp">("grpc");
  const [presetSlug, setPresetSlug] = createSignal("solid-api");
  const [presetEndpoint, setPresetEndpoint] = createSignal("http://solid-api:50051");
  const [presetTimeoutSecs, setPresetTimeoutSecs] = createSignal("60");
  const [presetUseTls, setPresetUseTls] = createSignal(false);
  const [presetAuthType, setPresetAuthType] = createSignal<"none" | "basic" | "bearer">("basic");
  const [presetUsername, setPresetUsername] = createSignal("admin");
  const [presetPassword, setPresetPassword] = createSignal("admin");
  const [presetBearerToken, setPresetBearerToken] = createSignal("");
  const [connectingPreset, setConnectingPreset] = createSignal(false);
  const [presetMessage, setPresetMessage] = createSignal<{
    kind: "ok" | "warn" | "err";
    text: string;
  } | null>(null);

  const [aiAgentSlug, setAiAgentSlug] = createSignal("ai-agent");
  const [aiAgentEndpoint, setAiAgentEndpoint] = createSignal("http://ai-agent:50051");
  const [aiAgentTimeoutSecs, setAiAgentTimeoutSecs] = createSignal("600");
  const [aiAgentUseTls, setAiAgentUseTls] = createSignal(false);
  const [aiAgentAuthType, setAiAgentAuthType] = createSignal<"none" | "basic" | "bearer">("basic");
  const [aiAgentUsername, setAiAgentUsername] = createSignal("admin");
  const [aiAgentPassword, setAiAgentPassword] = createSignal("");
  const [aiAgentBearerToken, setAiAgentBearerToken] = createSignal("");
  const [connectingAiAgent, setConnectingAiAgent] = createSignal(false);
  const [aiAgentMessage, setAiAgentMessage] = createSignal<{
    kind: "ok" | "warn" | "err";
    text: string;
  } | null>(null);

  // Section 3: Helper UI & visibility
  const [title, setTitle] = createSignal("SolidFlow AI Helper");
  const [placeholder, setPlaceholder] = createSignal(
    "Ask SolidFlow AI Helper to research a topic, build charts/dashboards, or manage workflows..."
  );
  const [suggestedPromptsText, setSuggestedPromptsText] = createSignal(
    [
      "Research a topic with ai-agent and build a dashboard chart",
      "Show a bar chart of workflows and dashboards",
      "List all workflows and dashboards",
      "Show all configured connections",
      "Inspect available databases and tables",
    ].join("\n")
  );
  const [visibility, setVisibility] = createSignal<VisibilityMode>("authenticated");
  const [allowedRoles, setAllowedRoles] = createSignal<string[]>([...ALL_ROLES]);
  const [showOnPublicDashboards, setShowOnPublicDashboards] = createSignal(false);

  // Section 4: RRM Policy Guard
  const [rrmMode, setRrmMode] = createSignal<AuthzMode>("allow_all");
  const [rrmProvider, setRrmProvider] = createSignal<RrmProvider>("authzen_rest");
  const [rrmConnectionId, setRrmConnectionId] = createSignal("");
  const [rrmUrl, setRrmUrl] = createSignal("");
  const [rrmNamespace, setRrmNamespace] = createSignal("");
  const [rrmActionName, setRrmActionName] = createSignal("agent_prompt");
  const [rrmResourceType, setRrmResourceType] = createSignal("AiAgent");
  const [rrmResourceId, setRrmResourceId] = createSignal("solidflow");
  const [rrmAuthType, setRrmAuthType] = createSignal<RrmAuthType>("none");
  const [rrmAuthUsername, setRrmAuthUsername] = createSignal("");
  const [rrmAuthPassword, setRrmAuthPassword] = createSignal("");
  const [hasRrmAuthPassword, setHasRrmAuthPassword] = createSignal(false);
  const [rrmBearerToken, setRrmBearerToken] = createSignal("");
  const [hasRrmBearerToken, setHasRrmBearerToken] = createSignal(false);
  const [rrmCaId, setRrmCaId] = createSignal("");
  const [rrmAcceptInvalidCert, setRrmAcceptInvalidCert] = createSignal(false);

  const [rrmTestPrompt, setRrmTestPrompt] = createSignal("List all dashboards");
  const [testingRrm, setTestingRrm] = createSignal(false);
  const [rrmResult, setRrmResult] = createSignal<RrmTestResult | null>(null);

  // Reference options
  const [caOptions, setCaOptions] = createSignal<CaOption[]>([]);
  const [connectionOptions, setConnectionOptions] = createSignal<ConnectionOption[]>([]);

  const applyConfigData = (data: any) => {
    if (!data) return;
    setConfigSource(data.source || "none");
    setEnvHasUrl(Boolean(data.envDefaults?.hasUrl));
    setEnvUrlPreview(data.envDefaults?.urlPreview);

    setEnabled(Boolean(data.enabled));
    setUrl(data.url || "");
    setCaId(data.caId || "");
    setAcceptInvalidCert(Boolean(data.acceptInvalidCert));
    setApiAgentAuthType(data.apiAgentAuthType || "none");
    setApiAgentAuthHeader(data.apiAgentAuthHeader || "X-API-Key");
    setApiAgentAuthToken(data.apiAgentAuthToken || "");
    setHasApiAgentAuthToken(Boolean(data.hasApiAgentAuthToken));
    setDefaultAppIdsText(Array.isArray(data.defaultAppIds) ? data.defaultAppIds.join(", ") : "");
    setDefaultModel(data.defaultModel || "");
    setDefaultMaxSteps(data.defaultMaxSteps ? String(data.defaultMaxSteps) : "");
    setTimeoutMs(String(data.timeoutMs || 600000));

    setTitle(data.title || "SolidFlow AI Helper");
    setPlaceholder(data.placeholder || "");
    setSuggestedPromptsText(
      Array.isArray(data.suggestedPrompts) ? data.suggestedPrompts.join("\n") : ""
    );
    setVisibility(data.visibility || "authenticated");
    setAllowedRoles(Array.isArray(data.allowedRoles) ? data.allowedRoles : [...ALL_ROLES]);
    setShowOnPublicDashboards(Boolean(data.showOnPublicDashboards));

    setRrmMode(data.rrmMode || "allow_all");
    setRrmProvider(data.rrmProvider || "authzen_rest");
    setRrmConnectionId(data.rrmConnectionId || "");
    setRrmUrl(data.rrmUrl || "");
    setRrmNamespace(data.rrmNamespace || "");
    setRrmActionName(data.rrmActionName || "agent_prompt");
    setRrmResourceType(data.rrmResourceType || "AiAgent");
    setRrmResourceId(data.rrmResourceId || "solidflow");
    setRrmAuthType(data.rrmAuthType || "none");
    setRrmAuthUsername(data.rrmAuthUsername || "");
    setRrmAuthPassword(data.rrmAuthPassword || "");
    setHasRrmAuthPassword(Boolean(data.hasRrmAuthPassword));
    setRrmBearerToken(data.rrmBearerToken || "");
    setHasRrmBearerToken(Boolean(data.hasRrmBearerToken));
    setRrmCaId(data.rrmCaId || "");
    setRrmAcceptInvalidCert(Boolean(data.rrmAcceptInvalidCert));
    setSavedConfigSnapshot(JSON.stringify(buildConfigPayload()));
  };

  const loadManagedApps = async () => {
    if (isServer || !url().trim()) return;
    setLoadingApps(true);
    setAppsError(null);
    try {
      const res = await fetch("/api/agent/apps");
      const json = await res.json();
      if (!res.ok || !json.success) {
        setAppsError(json.error || "Could not load apps from api-agent.");
        return;
      }
      setApps(Array.isArray(json.data?.apps) ? json.data.apps : []);
      setToolsByApp(json.data?.toolsByApp || {});
    } catch (err: any) {
      setAppsError(err?.message || "Failed to fetch api-agent apps.");
    } finally {
      setLoadingApps(false);
    }
  };

  const loadAll = async () => {
    if (isServer) return;
    setLoading(true);
    setAuthError(null);
    try {
      const [cfgRes, casRes, connsRes] = await Promise.all([
        fetch("/api/agent/config"),
        fetch("/api/cas").catch(() => null),
        fetch("/api/connections").catch(() => null),
      ]);

      const cfgJson = await cfgRes.json().catch(() => ({}));
      if (cfgRes.status === 401 || cfgRes.status === 403) {
        setAuthError(cfgJson.error || "Admin role is required to configure the AI Agent.");
        return;
      }
      if (!cfgRes.ok || !cfgJson.success) {
        setSaveMessage({ kind: "err", text: cfgJson.error || "Failed to load configuration." });
      } else {
        applyConfigData(cfgJson.data);
      }

      if (casRes?.ok) {
        const casJson = await casRes.json().catch(() => ({}));
        if (casJson.success && Array.isArray(casJson.data)) {
          setCaOptions(
            casJson.data.map((c: any) => ({
              id: String(c.id || ""),
              name: String(c.name || c.id || "CA"),
            }))
          );
        }
      }

      if (connsRes?.ok) {
        const connsJson = await connsRes.json().catch(() => ({}));
        if (connsJson.success && Array.isArray(connsJson.data)) {
          setConnectionOptions(
            connsJson.data
              .filter((c: any) => c.type === "http" || c.type === "grpc")
              .map((c: any) => ({
                id: String(c.id || ""),
                name: String(c.name || c.id || "Connection"),
                type: String(c.type || "http"),
                url: c.url,
                serverAddress: c.serverAddress,
              }))
          );
        }
      }

      if (url().trim()) {
        void loadManagedApps();
      }
    } catch (err: any) {
      setSaveMessage({ kind: "err", text: err?.message || "Failed to load settings." });
    } finally {
      setLoading(false);
    }
  };

  onMount(() => {
    void loadAll();
  });

  const switchPresetProtocol = (next: "grpc" | "mcp") => {
    setPresetProtocol(next);
    setPresetMessage(null);
    if (next === "grpc") {
      if (!presetEndpoint() || presetEndpoint().includes(":50052")) {
        setPresetEndpoint("http://solid-api:50051");
      }
    } else {
      if (!presetEndpoint() || presetEndpoint().includes(":50051")) {
        setPresetEndpoint("http://solid-api:50052/mcp");
      }
    }
  };

  const toggleRole = (role: string) => {
    setAllowedRoles((prev) => {
      if (prev.includes(role)) {
        return prev.length > 1 ? prev.filter((r) => r !== role) : prev;
      }
      return [...prev, role];
    });
  };

  const buildConfigPayload = () => ({
    enabled: enabled(),
    url: url().trim(),
    caId: caId(),
    acceptInvalidCert: acceptInvalidCert(),
    apiAgentAuthType: apiAgentAuthType(),
    apiAgentAuthHeader: apiAgentAuthHeader().trim() || "X-API-Key",
    apiAgentAuthToken: apiAgentAuthToken(),
    defaultAppIds: defaultAppIdsText()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    defaultModel: defaultModel().trim(),
    defaultMaxSteps: defaultMaxSteps().trim() ? Number(defaultMaxSteps().trim()) : undefined,
    timeoutMs: Number(timeoutMs().trim()) || 600000,
    title: title().trim(),
    placeholder: placeholder().trim(),
    suggestedPrompts: suggestedPromptsText()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
    visibility: visibility(),
    allowedRoles: allowedRoles(),
    showOnPublicDashboards: showOnPublicDashboards(),
    rrmMode: rrmMode(),
    rrmProvider: rrmProvider(),
    rrmConnectionId: rrmConnectionId(),
    rrmUrl: rrmUrl().trim(),
    rrmNamespace: rrmNamespace().trim(),
    rrmActionName: rrmActionName().trim() || "agent_prompt",
    rrmResourceType: rrmResourceType().trim() || "AiAgent",
    rrmResourceId: rrmResourceId().trim() || "solidflow",
    rrmAuthType: rrmAuthType(),
    rrmAuthUsername: rrmAuthUsername().trim(),
    rrmAuthPassword: rrmAuthPassword(),
    rrmBearerToken: rrmBearerToken(),
    rrmCaId: rrmCaId(),
    rrmAcceptInvalidCert: rrmAcceptInvalidCert(),
  });

  const handleSave = async () => {
    setSaving(true);
    setSaveMessage(null);
    try {
      const res = await fetch("/api/agent/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildConfigPayload()),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setSaveMessage({ kind: "err", text: json.error || "Failed to save configuration." });
        return;
      }
      applyConfigData(json.data);
      setSaveMessage({ kind: "ok", text: "AI Agent configuration saved." });
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
      if (url().trim()) {
        void loadManagedApps();
      }
    } catch (err: any) {
      setSaveMessage({ kind: "err", text: err?.message || "Failed to save configuration." });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!confirm("Reset saved AI Agent configuration in SurrealDB back to environment defaults?")) {
      return;
    }
    setResetting(true);
    setSaveMessage(null);
    try {
      const res = await fetch("/api/agent/config", { method: "DELETE" });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setSaveMessage({ kind: "err", text: json.error || "Failed to reset configuration." });
        return;
      }
      applyConfigData(json.data);
      setApps([]);
      setToolsByApp({});
      setSaveMessage({ kind: "ok", text: "Reset to environment defaults." });
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
    } catch (err: any) {
      setSaveMessage({ kind: "err", text: err?.message || "Failed to reset configuration." });
    } finally {
      setResetting(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setConnResult(null);
    try {
      const res = await fetch("/api/agent/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: url().trim(),
          caId: caId(),
          acceptInvalidCert: acceptInvalidCert(),
          apiAgentAuthType: apiAgentAuthType(),
          apiAgentAuthHeader: apiAgentAuthHeader().trim(),
          apiAgentAuthToken: apiAgentAuthToken(),
        }),
      });
      const json = await res.json();
      const result: HealthTestResult = json.data || {
        ok: false,
        latencyMs: 0,
        appsCount: 0,
        toolsCount: 0,
        error: json.error || "Connection test failed.",
      };
      setConnResult(result);
      if (result.ok && configSource() !== "none") {
        void loadManagedApps();
      }
    } catch (err: any) {
      setConnResult({
        ok: false,
        latencyMs: 0,
        appsCount: 0,
        toolsCount: 0,
        error: err?.message || "Connection test failed.",
      });
    } finally {
      setTestingConn(false);
    }
  };

  const ensureSection1Saved = async (): Promise<{ ok: boolean; error?: string }> => {
    if (!url().trim()) {
      return { ok: false, error: "Enter an api-agent HTTP Base URL in Section 1 first." };
    }
    const isDirty =
      configSource() === "none" ||
      savedConfigSnapshot() !== JSON.stringify(buildConfigPayload());
    if (!isDirty) {
      return { ok: true };
    }
    try {
      const res = await fetch("/api/agent/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildConfigPayload()),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        return {
          ok: false,
          error: json.error || "Failed to save api-agent connection settings first.",
        };
      }
      applyConfigData(json.data);
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
      return { ok: true };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || "Failed to save api-agent connection settings first.",
      };
    }
  };

  const handleConnectSolidApi = async () => {
    setConnectingPreset(true);
    setPresetMessage(null);
    let shouldRefresh = false;
    try {
      const saved = await ensureSection1Saved();
      if (!saved.ok) {
        setPresetMessage({
          kind: "err",
          text: saved.error || "Failed to save api-agent URL first.",
        });
        return;
      }
      shouldRefresh = true;
      const parsedTimeout = presetTimeoutSecs().trim()
        ? Number(presetTimeoutSecs().trim())
        : undefined;
      const res = await fetch("/api/agent/apps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "solid_api_preset",
          protocol: presetProtocol(),
          slug: presetSlug().trim() || "solid-api",
          endpoint: presetEndpoint().trim(),
          useTls: presetUseTls(),
          authType: presetAuthType(),
          username: presetUsername().trim(),
          password: presetPassword(),
          bearerToken: presetBearerToken(),
          timeoutSecs:
            parsedTimeout !== undefined && Number.isFinite(parsedTimeout)
              ? parsedTimeout
              : undefined,
          enabled: true,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setPresetMessage({
          kind: "err",
          text: json.error || "Failed to register solid-api in api-agent.",
        });
        return;
      }
      const actionVerb = json.data?.created ? "Registered" : "Updated";
      const appSlug = json.data?.app?.slug || presetSlug().trim() || "solid-api";
      if (json.data?.discoveryError) {
        setPresetMessage({
          kind: "warn",
          text: `${actionVerb} "${appSlug}", but tool discovery failed: ${json.data.discoveryError}`,
        });
      } else {
        const toolCount = Array.isArray(json.data?.tools) ? json.data.tools.length : 0;
        setPresetMessage({
          kind: "ok",
          text: `${actionVerb} "${appSlug}" and discovered ${toolCount} tool(s).`,
        });
      }
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
    } catch (err: any) {
      setPresetMessage({
        kind: "err",
        text: err?.message || "Failed to connect solid-api.",
      });
    } finally {
      try {
        if (shouldRefresh) {
          await loadManagedApps();
        }
      } finally {
        setConnectingPreset(false);
      }
    }
  };

  const handleConnectAiAgent = async () => {
    setConnectingAiAgent(true);
    setAiAgentMessage(null);
    let shouldRefresh = false;
    try {
      const saved = await ensureSection1Saved();
      if (!saved.ok) {
        setAiAgentMessage({
          kind: "err",
          text: saved.error || "Failed to save api-agent URL first.",
        });
        return;
      }
      shouldRefresh = true;
      const parsedTimeout = aiAgentTimeoutSecs().trim()
        ? Number(aiAgentTimeoutSecs().trim())
        : undefined;
      const res = await fetch("/api/agent/apps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "ai_agent_preset",
          slug: aiAgentSlug().trim() || "ai-agent",
          endpoint: aiAgentEndpoint().trim(),
          useTls: aiAgentUseTls(),
          authType: aiAgentAuthType(),
          username: aiAgentUsername().trim(),
          password: aiAgentPassword(),
          bearerToken: aiAgentBearerToken(),
          timeoutSecs:
            parsedTimeout !== undefined && Number.isFinite(parsedTimeout)
              ? parsedTimeout
              : undefined,
          enabled: true,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setAiAgentMessage({
          kind: "err",
          text: json.error || "Failed to register ai-agent in api-agent.",
        });
        return;
      }
      const actionVerb = json.data?.created ? "Registered" : "Updated";
      const appSlug = json.data?.app?.slug || aiAgentSlug().trim() || "ai-agent";
      if (json.data?.discoveryError) {
        setAiAgentMessage({
          kind: "warn",
          text: `${actionVerb} "${appSlug}", but tool discovery failed: ${json.data.discoveryError}`,
        });
      } else {
        const toolCount = Array.isArray(json.data?.tools) ? json.data.tools.length : 0;
        setAiAgentMessage({
          kind: "ok",
          text: `${actionVerb} "${appSlug}" and discovered ${toolCount} tool(s).`,
        });
      }
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
    } catch (err: any) {
      setAiAgentMessage({
        kind: "err",
        text: err?.message || "Failed to connect ai-agent.",
      });
    } finally {
      try {
        if (shouldRefresh) {
          await loadManagedApps();
        }
      } finally {
        setConnectingAiAgent(false);
      }
    }
  };

  const handleToggleApp = async (app: ApiAgentManagedApp) => {
    setAppBusyId(app.id);
    setAppsError(null);
    try {
      const res = await fetch(`/api/agent/apps/${encodeURIComponent(app.slug || app.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !app.enabled }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setAppsError(json.error || "Failed to update app.");
        return;
      }
      await loadManagedApps();
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
    } catch (err: any) {
      setAppsError(err?.message || "Failed to update app.");
    } finally {
      setAppBusyId(null);
    }
  };

  const handleRediscoverApp = async (app: ApiAgentManagedApp) => {
    setAppBusyId(app.id);
    setAppsError(null);
    try {
      const res = await fetch(`/api/agent/apps/${encodeURIComponent(app.slug || app.id)}`, {
        method: "POST",
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setAppsError(json.error || "Failed to discover tools.");
        return;
      }
      await loadManagedApps();
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
    } catch (err: any) {
      setAppsError(err?.message || "Failed to discover tools.");
    } finally {
      setAppBusyId(null);
    }
  };

  const handleDeleteApp = async (app: ApiAgentManagedApp) => {
    if (!confirm(`Remove "${app.slug}" from api-agent?`)) return;
    setAppBusyId(app.id);
    setAppsError(null);
    try {
      const res = await fetch(`/api/agent/apps/${encodeURIComponent(app.slug || app.id)}`, {
        method: "DELETE",
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setAppsError(json.error || "Failed to delete app.");
        return;
      }
      await loadManagedApps();
      window.dispatchEvent(new CustomEvent("ai-agent-config-changed"));
    } catch (err: any) {
      setAppsError(err?.message || "Failed to delete app.");
    } finally {
      setAppBusyId(null);
    }
  };

  const handleTestRrm = async () => {
    setTestingRrm(true);
    setRrmResult(null);
    try {
      const res = await fetch("/api/agent/rrm/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: rrmTestPrompt().trim() || "List all dashboards",
          rrmMode: rrmMode() === "rrm_audit" ? "rrm_audit" : "rrm_enforce",
          rrmProvider: rrmProvider(),
          rrmConnectionId: rrmConnectionId(),
          rrmUrl: rrmUrl().trim(),
          rrmNamespace: rrmNamespace().trim(),
          rrmActionName: rrmActionName().trim() || "agent_prompt",
          rrmResourceType: rrmResourceType().trim() || "AiAgent",
          rrmResourceId: rrmResourceId().trim() || "solidflow",
          rrmAuthType: rrmAuthType(),
          rrmAuthUsername: rrmAuthUsername().trim(),
          rrmAuthPassword: rrmAuthPassword(),
          rrmBearerToken: rrmBearerToken(),
          rrmCaId: rrmCaId(),
          rrmAcceptInvalidCert: rrmAcceptInvalidCert(),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setRrmResult({
          allowed: false,
          enforced: true,
          mode: rrmMode(),
          reason: json.error || "RRM test request failed.",
        });
        return;
      }
      setRrmResult(json.data);
    } catch (err: any) {
      setRrmResult({
        allowed: false,
        enforced: true,
        mode: rrmMode(),
        reason: err?.message || "RRM test failed.",
      });
    } finally {
      setTestingRrm(false);
    }
  };

  const getAppTools = (app: ApiAgentManagedApp): ApiAgentDiscoveredTool[] => {
    const map = toolsByApp();
    return map[app.id] || map[app.slug] || [];
  };

  return (
    <main class="relative min-h-screen px-4 sm:px-6 py-8 pb-28 sm:pb-12">
      <div class="mx-auto max-w-5xl 2xl:max-w-[90rem] space-y-6">
        {/* Page Header */}
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div class="flex items-start gap-3">
            <div class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-purple-500/20 to-indigo-600/30 border border-purple-500/30 text-purple-400">
              <Bot size={22} aria-hidden="true" />
            </div>
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h1 class="text-2xl font-bold tracking-tight text-white">AI Agent Helper</h1>
                <Show when={!loading() && !authError()}>
                  <Badge variant={enabled() && url().trim() ? "success" : "secondary"}>
                    {enabled() && url().trim() ? "Active" : "Disabled"}
                  </Badge>
                  <Badge variant="outline">
                    Source: {configSource().toUpperCase()}
                  </Badge>
                  <Show when={rrmMode() === "allow_all"}>
                    <Badge variant="amber">Allow All</Badge>
                  </Show>
                  <Show when={rrmMode() === "rrm_audit"}>
                    <Badge variant="sky">RRM Audit</Badge>
                  </Show>
                  <Show when={rrmMode() === "rrm_enforce"}>
                    <Badge variant="purple">RRM Enforced</Badge>
                  </Show>
                </Show>
              </div>
              <p class="mt-1 text-sm text-zinc-400">
                Configure an <code class="font-mono text-purple-300">api-agent</code> container backed by{" "}
                <code class="font-mono text-purple-300">solid-api</code> as an always-visible helper across SolidFlow.
              </p>
            </div>
          </div>

          <Show when={!loading() && !authError()}>
            <div class="flex flex-wrap items-center gap-2">
              <Show when={enabled() && url().trim()}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => window.dispatchEvent(new CustomEvent("open-ai-agent-helper"))}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>Open Helper</span>
                </Button>
              </Show>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleReset}
                disabled={resetting() || configSource() !== "db"}
                title="Remove saved DB overrides and revert to environment variables"
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>Reset</span>
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={handleSave}
                disabled={saving()}
              >
                <Show when={saving()} fallback={<Save size={14} aria-hidden="true" />}>
                  <Loader2 size={14} class="animate-spin" aria-hidden="true" />
                </Show>
                <span>{saving() ? "Saving..." : "Save Configuration"}</span>
              </Button>
            </div>
          </Show>
        </div>

        <Show when={saveMessage()}>
          {(msg) => (
            <div
              class={`flex items-center gap-2 rounded-xl border px-4 py-3 text-sm ${
                msg().kind === "ok"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-300"
              }`}
            >
              <Show
                when={msg().kind === "ok"}
                fallback={<AlertTriangle size={16} class="shrink-0" aria-hidden="true" />}
              >
                <CheckCircle2 size={16} class="shrink-0" aria-hidden="true" />
              </Show>
              <span>{msg().text}</span>
            </div>
          )}
        </Show>

        <Show when={loading()}>
          <div class="flex items-center justify-center py-20 text-zinc-400 gap-2">
            <Loader2 size={20} class="animate-spin" aria-hidden="true" />
            <span class="text-sm">Loading AI Agent settings...</span>
          </div>
        </Show>

        <Show when={!loading() && authError()}>
          <Card class="border-rose-500/30">
            <CardHeader>
              <CardTitle class="flex items-center gap-2 text-rose-400">
                <ShieldAlert size={20} aria-hidden="true" />
                <span>Admin Access Required</span>
              </CardTitle>
              <CardDescription>{authError()}</CardDescription>
            </CardHeader>
          </Card>
        </Show>

        <Show when={!loading() && !authError()}>
          {/* Section 1: api-agent Container Connection */}
          <Card>
            <CardHeader>
              <CardTitle class="flex items-center gap-2 text-lg">
                <Plug size={18} class="text-purple-400" aria-hidden="true" />
                <span>1. api-agent Container Connection</span>
              </CardTitle>
              <CardDescription>
                All browser prompts are proxied server-side through <code class="font-mono">/api/agent/*</code> so your{" "}
                <code class="font-mono">api-agent</code> container can remain on an internal network.
                <Show when={envHasUrl()}>
                  <span class="ml-1 text-zinc-300">
                    Env default detected: <code class="font-mono text-emerald-400">{envUrlPreview()}</code>
                  </span>
                </Show>
              </CardDescription>
            </CardHeader>
            <CardContent class="space-y-4">
              <label class="flex items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled()}
                  onChange={(e) => setEnabled(e.currentTarget.checked)}
                  class="h-4 w-4 accent-purple-500"
                />
                <div>
                  <div class="text-sm font-semibold text-white">Enable Always-Visible AI Helper</div>
                  <div class="text-xs text-zinc-400">
                    Displays the floating launcher and enables <code class="font-mono">Cmd/Ctrl+K</code> across SolidFlow when configured.
                  </div>
                </div>
              </label>

              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div class="md:col-span-2 space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    api-agent HTTP Base URL
                  </label>
                  <Input
                    value={url()}
                    onInput={(e) => setUrl(e.currentTarget.value)}
                    placeholder="http://api-agent:8080"
                  />
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Trusted CA Certificate
                  </label>
                  <select
                    value={caId()}
                    onChange={(e) => setCaId(e.currentTarget.value)}
                    class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                  >
                    <option value="">Default System Trust</option>
                    <option value="accept_all">Accept All (Self-Signed Dev)</option>
                    <For each={caOptions()}>
                      {(ca) => <option value={ca.id}>{ca.name}</option>}
                    </For>
                  </select>
                </div>

                <div class="flex items-end pb-2">
                  <label class="flex items-center gap-2 text-sm text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={acceptInvalidCert()}
                      onChange={(e) => setAcceptInvalidCert(e.currentTarget.checked)}
                      class="h-4 w-4 accent-purple-500"
                    />
                    <span>Accept invalid TLS certificates</span>
                  </label>
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Inbound Auth (Optional Reverse Proxy)
                  </label>
                  <select
                    value={apiAgentAuthType()}
                    onChange={(e) => setApiAgentAuthType(e.currentTarget.value as InboundAuthType)}
                    class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                  >
                    <option value="none">None (Internal Network)</option>
                    <option value="bearer">Bearer Token</option>
                    <option value="api_key">API Key Header</option>
                  </select>
                </div>

                <Show when={apiAgentAuthType() === "api_key"}>
                  <div class="space-y-1.5">
                    <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                      API Key Header Name
                    </label>
                    <Input
                      value={apiAgentAuthHeader()}
                      onInput={(e) => setApiAgentAuthHeader(e.currentTarget.value)}
                      placeholder="X-API-Key"
                    />
                  </div>
                </Show>

                <Show when={apiAgentAuthType() !== "none"}>
                  <div class="space-y-1.5">
                    <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                      Auth Token {hasApiAgentAuthToken() ? "(Saved — Encrypted)" : ""}
                    </label>
                    <Input
                      type="password"
                      value={apiAgentAuthToken()}
                      onInput={(e) => setApiAgentAuthToken(e.currentTarget.value)}
                      placeholder="Leave ******** to keep existing token"
                    />
                  </div>
                </Show>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Default App Slugs Filter (Optional)
                  </label>
                  <Input
                    value={defaultAppIdsText()}
                    onInput={(e) => setDefaultAppIdsText(e.currentTarget.value)}
                    placeholder="solid-api, ai-agent (empty = all enabled apps)"
                  />
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Model Override (Optional)
                  </label>
                  <Input
                    value={defaultModel()}
                    onInput={(e) => setDefaultModel(e.currentTarget.value)}
                    placeholder="Use api-agent default model"
                  />
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Max Tool Steps (Optional)
                  </label>
                  <Input
                    type="number"
                    min="1"
                    value={defaultMaxSteps()}
                    onInput={(e) => setDefaultMaxSteps(e.currentTarget.value)}
                    placeholder="20"
                  />
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Request Timeout (ms)
                  </label>
                  <Input
                    type="number"
                    min="5000"
                    value={timeoutMs()}
                    onInput={(e) => setTimeoutMs(e.currentTarget.value)}
                    placeholder="600000"
                  />
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-3 pt-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={handleTestConnection}
                  disabled={testingConn() || !url().trim()}
                >
                  <Show when={testingConn()} fallback={<RefreshCw size={14} aria-hidden="true" />}>
                    <Loader2 size={14} class="animate-spin" aria-hidden="true" />
                  </Show>
                  <span>{testingConn() ? "Testing..." : "Test Connection"}</span>
                </Button>

                <Show when={connResult()}>
                  {(res) => (
                    <div
                      class={`flex flex-wrap items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${
                        res().ok
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                          : "border-rose-500/30 bg-rose-500/10 text-rose-300"
                      }`}
                    >
                      <Show
                        when={res().ok}
                        fallback={<AlertTriangle size={14} aria-hidden="true" />}
                      >
                        <CheckCircle2 size={14} aria-hidden="true" />
                      </Show>
                      <Show when={res().ok} fallback={<span>{res().error}</span>}>
                        <span>
                          Healthy {res().version ? `v${res().version}` : ""} · {res().latencyMs}ms ·{" "}
                          {res().appsCount} app(s) · {res().toolsCount} tool(s)
                        </span>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </CardContent>
          </Card>

          {/* Section 2: Connect solid-api, ai-agent & Managed Apps */}
          <Card>
            <CardHeader>
              <CardTitle class="flex items-center gap-2 text-lg">
                <Wrench size={18} class="text-indigo-400" aria-hidden="true" />
                <span>2. Connect Apps (solid-api &amp; ai-agent)</span>
              </CardTitle>
              <CardDescription>
                Register <code class="font-mono">solid-api</code> and{" "}
                <code class="font-mono">ai-agent</code> inside{" "}
                <code class="font-mono">api-agent</code> and discover their tools automatically.
                Unsaved Section 1 connection settings above are saved automatically when registering.
              </CardDescription>
            </CardHeader>
            <CardContent class="space-y-6">
              <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* Quick Connect solid-api */}
                <div class="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 space-y-4 flex flex-col justify-between">
                  <div class="space-y-4">
                    <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                      <div>
                        <h4 class="text-sm font-semibold text-white">Quick Connect solid-api</h4>
                        <p class="text-xs text-zinc-400">
                          Creates or updates <code class="font-mono">solid-api</code> in{" "}
                          <code class="font-mono">api-agent</code> and discovers management &amp; chart tools.
                        </p>
                      </div>
                      <TabsList>
                        <TabsTrigger
                          active={presetProtocol() === "grpc"}
                          onClick={() => switchPresetProtocol("grpc")}
                        >
                          gRPC
                        </TabsTrigger>
                        <TabsTrigger
                          active={presetProtocol() === "mcp"}
                          onClick={() => switchPresetProtocol("mcp")}
                        >
                          MCP
                        </TabsTrigger>
                      </TabsList>
                    </div>

                    <Show when={presetProtocol() === "mcp"}>
                      <div class="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                        <AlertTriangle size={14} class="mt-0.5 shrink-0" aria-hidden="true" />
                        <span>
                          Note: <code class="font-mono">solid-api</code> defaults to{" "}
                          <code class="font-mono">mcp.profile = &quot;research&quot;</code> (10 DB tools).
                          Set <code class="font-mono">mcp.profile = &quot;full&quot;</code> or{" "}
                          <code class="font-mono">&quot;platform&quot;</code> to expose workflow and dashboard tools over MCP.
                        </span>
                      </div>
                    </Show>

                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div class="space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          App Slug
                        </label>
                        <Input
                          value={presetSlug()}
                          onInput={(e) => setPresetSlug(e.currentTarget.value)}
                          placeholder="solid-api"
                        />
                      </div>
                      <div class="space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          RPC Timeout (sec)
                        </label>
                        <Input
                          type="number"
                          min="1"
                          value={presetTimeoutSecs()}
                          onInput={(e) => setPresetTimeoutSecs(e.currentTarget.value)}
                          placeholder="60"
                        />
                      </div>
                      <div class="sm:col-span-2 space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          {presetProtocol() === "grpc" ? "gRPC Endpoint" : "MCP Streamable HTTP URL"}
                        </label>
                        <Input
                          value={presetEndpoint()}
                          onInput={(e) => setPresetEndpoint(e.currentTarget.value)}
                          placeholder={
                            presetProtocol() === "grpc"
                              ? "http://solid-api:50051"
                              : "http://solid-api:50052/mcp"
                          }
                        />
                      </div>
                      <div class="sm:col-span-2 space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          Auth Mode
                        </label>
                        <select
                          value={presetAuthType()}
                          onChange={(e) =>
                            setPresetAuthType(e.currentTarget.value as "none" | "basic" | "bearer")
                          }
                          class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                        >
                          <option value="basic">HTTP Basic (admin / admin_pw)</option>
                          <option value="bearer">Bearer JWT</option>
                          <option value="none">None (OAuth disabled)</option>
                        </select>
                      </div>

                      <Show when={presetAuthType() === "basic"}>
                        <div class="space-y-1.5">
                          <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                            Username
                          </label>
                          <Input
                            value={presetUsername()}
                            onInput={(e) => setPresetUsername(e.currentTarget.value)}
                            placeholder="admin"
                          />
                        </div>
                        <div class="space-y-1.5">
                          <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                            Password
                          </label>
                          <Input
                            type="password"
                            value={presetPassword()}
                            onInput={(e) => setPresetPassword(e.currentTarget.value)}
                            placeholder="admin"
                          />
                        </div>
                      </Show>

                      <Show when={presetAuthType() === "bearer"}>
                        <div class="sm:col-span-2 space-y-1.5">
                          <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                            Bearer Token
                          </label>
                          <Input
                            type="password"
                            value={presetBearerToken()}
                            onInput={(e) => setPresetBearerToken(e.currentTarget.value)}
                            placeholder="JWT access token"
                          />
                        </div>
                      </Show>
                    </div>
                  </div>

                  <div class="space-y-3 pt-2">
                    <div class="flex flex-wrap items-center justify-between gap-3">
                      <Show when={presetProtocol() === "grpc"} fallback={<div />}>
                        <label class="flex items-center gap-2 text-sm text-zinc-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={presetUseTls()}
                            onChange={(e) => setPresetUseTls(e.currentTarget.checked)}
                            class="h-4 w-4 accent-purple-500"
                          />
                          <span>Use TLS for gRPC channel</span>
                        </label>
                      </Show>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={handleConnectSolidApi}
                        disabled={connectingPreset() || !presetEndpoint().trim() || !url().trim()}
                      >
                        <Show
                          when={connectingPreset()}
                          fallback={<Plug size={14} aria-hidden="true" />}
                        >
                          <Loader2 size={14} class="animate-spin" aria-hidden="true" />
                        </Show>
                        <span>
                          {connectingPreset() ? "Connecting..." : "Register & Discover solid-api"}
                        </span>
                      </Button>
                    </div>

                    <Show when={presetMessage()}>
                      {(msg) => (
                        <div
                          class={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                            msg().kind === "ok"
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : msg().kind === "warn"
                                ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                                : "border-rose-500/30 bg-rose-500/10 text-rose-300"
                          }`}
                        >
                          <Show
                            when={msg().kind === "ok"}
                            fallback={<AlertTriangle size={14} class="shrink-0" aria-hidden="true" />}
                          >
                            <CheckCircle2 size={14} class="shrink-0" aria-hidden="true" />
                          </Show>
                          <span>{msg().text}</span>
                        </div>
                      )}
                    </Show>
                  </div>
                </div>

                {/* Quick Connect ai-agent (Deep Research) */}
                <div class="rounded-xl border border-purple-500/25 bg-zinc-900/40 p-4 space-y-4 flex flex-col justify-between">
                  <div class="space-y-4">
                    <div class="flex items-start justify-between gap-3">
                      <div>
                        <h4 class="text-sm font-semibold text-white flex items-center gap-1.5">
                          <Sparkles size={14} class="text-purple-400" aria-hidden="true" />
                          <span>Quick Connect ai-agent (Deep Research)</span>
                        </h4>
                        <p class="text-xs text-zinc-400">
                          Connects <code class="font-mono">ai-agent</code> via gRPC Reflection for{" "}
                          <code class="font-mono">ResearchDataset</code> &amp; autonomous research.
                        </p>
                      </div>
                      <Badge variant="purple" size="sm">
                        gRPC Reflection
                      </Badge>
                    </div>

                    <div class="flex items-start gap-2 rounded-lg border border-purple-500/25 bg-purple-500/10 px-3 py-2 text-xs text-purple-200">
                      <AlertTriangle size={14} class="mt-0.5 shrink-0 text-purple-300" aria-hidden="true" />
                      <span>
                        <code class="font-mono">ai-agent</code> allows unauthenticated gRPC reflection by default. When gRPC auth is enabled, RPC calls (and reflection if disabled) require{" "}
                        <strong>Basic</strong> (<code class="font-mono">admin</code> + password from OpenBao{" "}
                        <code class="font-mono">kv/ai/config</code> or <code class="font-mono">ADMIN_PASSWORD</code>) or a{" "}
                        <strong>Bearer</strong> token. Choose <strong>None</strong> if auth is disabled.
                      </span>
                    </div>

                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div class="space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          App Slug
                        </label>
                        <Input
                          value={aiAgentSlug()}
                          onInput={(e) => setAiAgentSlug(e.currentTarget.value)}
                          placeholder="ai-agent"
                        />
                      </div>
                      <div class="space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          RPC Timeout (sec)
                        </label>
                        <Input
                          type="number"
                          min="1"
                          value={aiAgentTimeoutSecs()}
                          onInput={(e) => setAiAgentTimeoutSecs(e.currentTarget.value)}
                          placeholder="600"
                        />
                      </div>
                      <div class="sm:col-span-2 space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          gRPC Endpoint
                        </label>
                        <Input
                          value={aiAgentEndpoint()}
                          onInput={(e) => setAiAgentEndpoint(e.currentTarget.value)}
                          placeholder="http://ai-agent:50051"
                        />
                      </div>
                      <div class="sm:col-span-2 space-y-1.5">
                        <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                          Auth Mode
                        </label>
                        <select
                          value={aiAgentAuthType()}
                          onChange={(e) =>
                            setAiAgentAuthType(e.currentTarget.value as "none" | "basic" | "bearer")
                          }
                          class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                        >
                          <option value="basic">HTTP Basic (admin / OpenBao password)</option>
                          <option value="bearer">Bearer Token</option>
                          <option value="none">None (gRPC auth disabled)</option>
                        </select>
                      </div>

                      <Show when={aiAgentAuthType() === "basic"}>
                        <div class="space-y-1.5">
                          <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                            Username
                          </label>
                          <Input
                            value={aiAgentUsername()}
                            onInput={(e) => setAiAgentUsername(e.currentTarget.value)}
                            placeholder="admin"
                          />
                        </div>
                        <div class="space-y-1.5">
                          <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                            Password
                          </label>
                          <Input
                            type="password"
                            value={aiAgentPassword()}
                            onInput={(e) => setAiAgentPassword(e.currentTarget.value)}
                            placeholder="OpenBao / ADMIN_PASSWORD"
                          />
                        </div>
                      </Show>

                      <Show when={aiAgentAuthType() === "bearer"}>
                        <div class="sm:col-span-2 space-y-1.5">
                          <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                            Bearer Token
                          </label>
                          <Input
                            type="password"
                            value={aiAgentBearerToken()}
                            onInput={(e) => setAiAgentBearerToken(e.currentTarget.value)}
                            placeholder="Static or JWT bearer token"
                          />
                        </div>
                      </Show>
                    </div>
                  </div>

                  <div class="space-y-3 pt-2">
                    <div class="flex flex-wrap items-center justify-between gap-3">
                      <label class="flex items-center gap-2 text-sm text-zinc-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={aiAgentUseTls()}
                          onChange={(e) => setAiAgentUseTls(e.currentTarget.checked)}
                          class="h-4 w-4 accent-purple-500"
                        />
                        <span>Use TLS for gRPC channel</span>
                      </label>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={handleConnectAiAgent}
                        disabled={connectingAiAgent() || !aiAgentEndpoint().trim() || !url().trim()}
                      >
                        <Show
                          when={connectingAiAgent()}
                          fallback={<Plug size={14} aria-hidden="true" />}
                        >
                          <Loader2 size={14} class="animate-spin" aria-hidden="true" />
                        </Show>
                        <span>
                          {connectingAiAgent() ? "Connecting..." : "Register & Discover ai-agent"}
                        </span>
                      </Button>
                    </div>

                    <Show when={aiAgentMessage()}>
                      {(msg) => (
                        <div
                          class={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                            msg().kind === "ok"
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : msg().kind === "warn"
                                ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                                : "border-rose-500/30 bg-rose-500/10 text-rose-300"
                          }`}
                        >
                          <Show
                            when={msg().kind === "ok"}
                            fallback={<AlertTriangle size={14} class="shrink-0" aria-hidden="true" />}
                          >
                            <CheckCircle2 size={14} class="shrink-0" aria-hidden="true" />
                          </Show>
                          <span>{msg().text}</span>
                        </div>
                      )}
                    </Show>
                  </div>
                </div>
              </div>

              {/* Managed Apps List */}
              <div class="space-y-3">
                <div class="flex items-center justify-between">
                  <h4 class="text-sm font-semibold text-white">
                    Registered Apps in api-agent ({apps().length})
                  </h4>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={loadManagedApps}
                    disabled={loadingApps() || !url().trim()}
                  >
                    <RefreshCw
                      size={13}
                      class={loadingApps() ? "animate-spin" : ""}
                      aria-hidden="true"
                    />
                    <span>Refresh</span>
                  </Button>
                </div>

                <Show when={appsError()}>
                  <div class="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {appsError()}
                  </div>
                </Show>

                <Show
                  when={apps().length > 0}
                  fallback={
                    <div class="rounded-xl border border-dashed border-zinc-800 px-4 py-8 text-center text-sm text-zinc-500">
                      No managed apps loaded yet. Connect <code class="font-mono">api-agent</code> and click{" "}
                      <span class="text-zinc-300">Register &amp; Discover solid-api</span> or{" "}
                      <span class="text-zinc-300">Register &amp; Discover ai-agent</span> above.
                    </div>
                  }
                >
                  <div class="space-y-2">
                    <For each={apps()}>
                      {(app) => {
                        const tools = () => getAppTools(app);
                        const isExpanded = () => Boolean(expandedAppIds()[app.id]);
                        return (
                          <div class="rounded-xl border border-zinc-800 bg-zinc-900/40 overflow-hidden">
                            <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                              <button
                                type="button"
                                class="flex items-center gap-2 text-left min-w-0 flex-1"
                                onClick={() =>
                                  setExpandedAppIds((prev) => ({
                                    ...prev,
                                    [app.id]: !prev[app.id],
                                  }))
                                }
                              >
                                <Show
                                  when={isExpanded()}
                                  fallback={<ChevronRight size={15} class="text-zinc-500 shrink-0" />}
                                >
                                  <ChevronDown size={15} class="text-zinc-400 shrink-0" />
                                </Show>
                                <span class="font-semibold text-sm text-white truncate">
                                  {app.name}
                                </span>
                                <code class="font-mono text-xs text-zinc-400">{app.slug}</code>
                                <Badge variant="blue" size="sm">
                                  {app.protocol.toUpperCase()}
                                </Badge>
                                <Badge variant={app.enabled ? "success" : "secondary"} size="sm">
                                  {app.enabled ? "Enabled" : "Disabled"}
                                </Badge>
                                <Badge variant="outline" size="sm">
                                  {tools().length} tools
                                </Badge>
                              </button>
                              <div class="flex items-center gap-1.5">
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  disabled={appBusyId() === app.id}
                                  onClick={() => handleToggleApp(app)}
                                >
                                  {app.enabled ? "Disable" : "Enable"}
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={appBusyId() === app.id}
                                  onClick={() => handleRediscoverApp(app)}
                                >
                                  <RefreshCw
                                    size={13}
                                    class={appBusyId() === app.id ? "animate-spin" : ""}
                                  />
                                  <span>Discover</span>
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  disabled={appBusyId() === app.id}
                                  onClick={() => handleDeleteApp(app)}
                                  title={`Delete ${app.slug}`}
                                  class="text-rose-400 hover:text-rose-300 hover:bg-rose-500/10"
                                >
                                  <Trash2 size={14} aria-hidden="true" />
                                </Button>
                              </div>
                            </div>
                            <Show when={isExpanded()}>
                              <div class="border-t border-zinc-800/80 bg-zinc-950/60 px-4 py-3 max-h-64 overflow-y-auto">
                                <Show
                                  when={tools().length > 0}
                                  fallback={
                                    <p class="text-xs text-zinc-500">
                                      No tools discovered yet. Click Discover to inspect this app.
                                    </p>
                                  }
                                >
                                  <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
                                    <For each={tools()}>
                                      {(tool) => (
                                        <div class="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2">
                                          <div class="font-mono text-xs text-purple-300 break-all">
                                            {tool.qualified_name}
                                          </div>
                                          <Show when={tool.description}>
                                            <div class="mt-0.5 text-[11px] text-zinc-400 line-clamp-2">
                                              {tool.description}
                                            </div>
                                          </Show>
                                        </div>
                                      )}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </div>
            </CardContent>
          </Card>

          {/* Section 3: Helper UI & Visibility */}
          <Card>
            <CardHeader>
              <CardTitle class="flex items-center gap-2 text-lg">
                <Eye size={18} class="text-emerald-400" aria-hidden="true" />
                <span>3. Helper UI &amp; Visibility</span>
              </CardTitle>
              <CardDescription>
                Customize the floating launcher appearance and control who can prompt the AI Helper.
              </CardDescription>
            </CardHeader>
            <CardContent class="space-y-4">
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Assistant Title
                  </label>
                  <Input
                    value={title()}
                    onInput={(e) => setTitle(e.currentTarget.value)}
                    placeholder="SolidFlow AI Helper"
                  />
                </div>
                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Who Can Use It
                  </label>
                  <select
                    value={visibility()}
                    onChange={(e) => setVisibility(e.currentTarget.value as VisibilityMode)}
                    class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                  >
                    <option value="authenticated">Authenticated users (Recommended)</option>
                    <option value="roles">Specific platform roles</option>
                    <option value="all">Everyone (including anonymous)</option>
                  </select>
                </div>
              </div>

              <Show when={visibility() === "roles"}>
                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Allowed Platform Roles
                  </label>
                  <div class="flex flex-wrap gap-2">
                    <For each={[...ALL_ROLES]}>
                      {(role) => (
                        <label class="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-1.5 text-sm text-zinc-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allowedRoles().includes(role)}
                            onChange={() => toggleRole(role)}
                            class="h-4 w-4 accent-purple-500"
                          />
                          <span class="capitalize">{role}</span>
                        </label>
                      )}
                    </For>
                  </div>
                </div>
              </Show>

              <label class="flex items-center gap-2.5 text-sm text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showOnPublicDashboards()}
                  onChange={(e) => setShowOnPublicDashboards(e.currentTarget.checked)}
                  class="h-4 w-4 accent-purple-500"
                />
                <span>Show on public dashboards (<code class="font-mono">/p/*</code>)</span>
              </label>

              <div class="space-y-1.5">
                <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                  Prompt Input Placeholder
                </label>
                <Input
                  value={placeholder()}
                  onInput={(e) => setPlaceholder(e.currentTarget.value)}
                  placeholder="Ask SolidFlow AI Helper..."
                />
              </div>

              <div class="space-y-1.5">
                <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                  Suggested Prompts (one per line)
                </label>
                <textarea
                  rows={4}
                  value={suggestedPromptsText()}
                  onInput={(e) => setSuggestedPromptsText(e.currentTarget.value)}
                  class="flex w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                />
              </div>
            </CardContent>
          </Card>

          {/* Section 4: RRM Policy Guard */}
          <Card>
            <CardHeader>
              <CardTitle class="flex items-center gap-2 text-lg">
                <Shield size={18} class="text-amber-400" aria-hidden="true" />
                <span>4. RRM Policy Guard (Future Authorization)</span>
              </CardTitle>
              <CardDescription>
                Defaults to <strong>Allow All</strong> so the agent can perform any action right now.
                Later, switch to <strong>RRM Audit</strong> or <strong>RRM Enforce</strong> to check every prompt against a namespace in{" "}
                <code class="font-mono">rrm</code> before forwarding it to <code class="font-mono">api-agent</code>.
              </CardDescription>
            </CardHeader>
            <CardContent class="space-y-4">
              <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                <button
                  type="button"
                  onClick={() => setRrmMode("allow_all")}
                  class={`rounded-xl border p-3.5 text-left transition-colors ${
                    rrmMode() === "allow_all"
                      ? "border-amber-500/60 bg-amber-500/10"
                      : "border-zinc-800 bg-zinc-900/40 hover:border-zinc-700"
                  }`}
                >
                  <div class="text-sm font-semibold text-white">Allow All (Default)</div>
                  <div class="mt-1 text-xs text-zinc-400">
                    Unrestricted access — skips RRM checks completely.
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setRrmMode("rrm_audit")}
                  class={`rounded-xl border p-3.5 text-left transition-colors ${
                    rrmMode() === "rrm_audit"
                      ? "border-sky-500/60 bg-sky-500/10"
                      : "border-zinc-800 bg-zinc-900/40 hover:border-zinc-700"
                  }`}
                >
                  <div class="text-sm font-semibold text-white">RRM Audit (Dry-Run)</div>
                  <div class="mt-1 text-xs text-zinc-400">
                    Evaluates RRM namespace &amp; logs decision without blocking.
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setRrmMode("rrm_enforce")}
                  class={`rounded-xl border p-3.5 text-left transition-colors ${
                    rrmMode() === "rrm_enforce"
                      ? "border-purple-500/60 bg-purple-500/10"
                      : "border-zinc-800 bg-zinc-900/40 hover:border-zinc-700"
                  }`}
                >
                  <div class="text-sm font-semibold text-white">RRM Enforce</div>
                  <div class="mt-1 text-xs text-zinc-400">
                    Fail-closed: denies prompts rejected by RRM (HTTP 403).
                  </div>
                </button>
              </div>

              <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Saved RRM Connection (Optional)
                  </label>
                  <select
                    value={rrmConnectionId()}
                    onChange={(e) => setRrmConnectionId(e.currentTarget.value)}
                    class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                  >
                    <option value="">None (use direct URL below)</option>
                    <For each={connectionOptions()}>
                      {(c) => (
                        <option value={c.id}>
                          {c.name} ({c.type.toUpperCase()})
                        </option>
                      )}
                    </For>
                  </select>
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    RRM Protocol
                  </label>
                  <select
                    value={rrmProvider()}
                    onChange={(e) => setRrmProvider(e.currentTarget.value as RrmProvider)}
                    class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                  >
                    <option value="authzen_rest">AuthZEN 1.0 REST (/spaces/:ns/access/v1/evaluation)</option>
                    <option value="authzen_grpc">AuthZEN 1.0 gRPC (AccessEvaluation)</option>
                    <option value="rrm_grpc">RRM Native gRPC (Authorize)</option>
                  </select>
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    RRM URL / Override
                  </label>
                  <Input
                    value={rrmUrl()}
                    onInput={(e) => setRrmUrl(e.currentTarget.value)}
                    placeholder="http://rrm:8080"
                  />
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    RRM Namespace (<code class="font-mono">space_id</code>)
                  </label>
                  <Input
                    value={rrmNamespace()}
                    onInput={(e) => setRrmNamespace(e.currentTarget.value)}
                    placeholder="solidflow-agent"
                  />
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Action Name
                  </label>
                  <Input
                    value={rrmActionName()}
                    onInput={(e) => setRrmActionName(e.currentTarget.value)}
                    placeholder="agent_prompt"
                  />
                </div>

                <div class="grid grid-cols-2 gap-3">
                  <div class="space-y-1.5">
                    <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                      Resource Type
                    </label>
                    <Input
                      value={rrmResourceType()}
                      onInput={(e) => setRrmResourceType(e.currentTarget.value)}
                      placeholder="AiAgent"
                    />
                  </div>
                  <div class="space-y-1.5">
                    <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                      Resource ID
                    </label>
                    <Input
                      value={rrmResourceId()}
                      onInput={(e) => setRrmResourceId(e.currentTarget.value)}
                      placeholder="solidflow"
                    />
                  </div>
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    Inline RRM Auth Override
                  </label>
                  <select
                    value={rrmAuthType()}
                    onChange={(e) => setRrmAuthType(e.currentTarget.value as RrmAuthType)}
                    class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                  >
                    <option value="none">None / Use Saved Connection</option>
                    <option value="basic">HTTP Basic</option>
                    <option value="bearer">Bearer JWT</option>
                  </select>
                </div>

                <div class="space-y-1.5">
                  <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                    RRM Trusted CA
                  </label>
                  <select
                    value={rrmCaId()}
                    onChange={(e) => setRrmCaId(e.currentTarget.value)}
                    class="flex h-10 w-full rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60"
                  >
                    <option value="">Default System Trust</option>
                    <option value="accept_all">Accept All (Self-Signed Dev)</option>
                    <For each={caOptions()}>
                      {(ca) => <option value={ca.id}>{ca.name}</option>}
                    </For>
                  </select>
                </div>

                <Show when={rrmAuthType() === "basic"}>
                  <div class="space-y-1.5">
                    <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                      RRM Username
                    </label>
                    <Input
                      value={rrmAuthUsername()}
                      onInput={(e) => setRrmAuthUsername(e.currentTarget.value)}
                      placeholder="admin"
                    />
                  </div>
                  <div class="space-y-1.5">
                    <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                      RRM Password {hasRrmAuthPassword() ? "(Saved — Encrypted)" : ""}
                    </label>
                    <Input
                      type="password"
                      value={rrmAuthPassword()}
                      onInput={(e) => setRrmAuthPassword(e.currentTarget.value)}
                      placeholder="Leave ******** to keep existing"
                    />
                  </div>
                </Show>

                <Show when={rrmAuthType() === "bearer"}>
                  <div class="md:col-span-2 space-y-1.5">
                    <label class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                      RRM Bearer Token {hasRrmBearerToken() ? "(Saved — Encrypted)" : ""}
                    </label>
                    <Input
                      type="password"
                      value={rrmBearerToken()}
                      onInput={(e) => setRrmBearerToken(e.currentTarget.value)}
                      placeholder="Leave ******** to keep existing"
                    />
                  </div>
                </Show>
              </div>

              <label class="flex items-center gap-2 text-sm text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={rrmAcceptInvalidCert()}
                  onChange={(e) => setRrmAcceptInvalidCert(e.currentTarget.checked)}
                  class="h-4 w-4 accent-purple-500"
                />
                <span>Accept invalid TLS certificates for RRM</span>
              </label>

              {/* Inline RRM Policy Check Tester */}
              <div class="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
                <div class="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                  Test RRM Policy Check
                </div>
                <div class="flex flex-col sm:flex-row gap-2">
                  <Input
                    value={rrmTestPrompt()}
                    onInput={(e) => setRrmTestPrompt(e.currentTarget.value)}
                    placeholder="Sample prompt to evaluate..."
                    class="flex-1"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    class="h-10 shrink-0"
                    onClick={handleTestRrm}
                    disabled={testingRrm() || !rrmNamespace().trim()}
                  >
                    <Show
                      when={testingRrm()}
                      fallback={<ShieldCheck size={14} aria-hidden="true" />}
                    >
                      <Loader2 size={14} class="animate-spin" aria-hidden="true" />
                    </Show>
                    <span>{testingRrm() ? "Evaluating..." : "Test RRM Policy Check"}</span>
                  </Button>
                </div>

                <Show when={rrmResult()}>
                  {(res) => (
                    <div
                      class={`rounded-lg border px-3 py-2.5 text-xs space-y-1 ${
                        res().allowed
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                          : "border-rose-500/30 bg-rose-500/10 text-rose-200"
                      }`}
                    >
                      <div class="flex items-center gap-2 font-semibold">
                        <Badge variant={res().allowed ? "success" : "destructive"} size="sm">
                          {res().allowed ? "ALLOW" : "DENY"}
                        </Badge>
                        <span>{res().reason}</span>
                        <Show when={res().latencyMs !== undefined}>
                          <span class="text-zinc-400 font-normal">({res().latencyMs}ms)</span>
                        </Show>
                      </div>
                      <Show when={(res().determiningPolicies?.length || 0) > 0}>
                        <div class="text-zinc-300">
                          Determining policies:{" "}
                          <code class="font-mono">{res().determiningPolicies!.join(", ")}</code>
                        </div>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </CardContent>
          </Card>
        </Show>
      </div>
    </main>
  );
}
