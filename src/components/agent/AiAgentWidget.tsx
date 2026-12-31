import {
  createSignal,
  createMemo,
  createEffect,
  onMount,
  onCleanup,
  For,
  Show,
} from "solid-js";
import { isServer } from "solid-js/web";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  History,
  LayoutDashboard,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  Send,
  Settings,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
} from "lucide-solid";
import { Badge } from "~/components/ui/badge";
import { AiAgentChartCard } from "~/components/agent/AiAgentChartCard";
import { AiAgentMessageContent } from "~/components/agent/AiAgentMessageContent";
import {
  chartSpecKey,
  extractChartsFromToolOutput,
  type AiChartSpec,
  type DashboardLinkRef,
} from "~/lib/aiAgentChart";
import {
  SseFrameParser,
  parseAgentStreamFrame,
  stripPageContextPrefix,
  type ApiAgentProtocol,
} from "~/lib/aiAgentSse";

interface AgentStatus {
  available: boolean;
  configured: boolean;
  title: string;
  placeholder: string;
  suggestedPrompts: string[];
  authzMode: "allow_all" | "rrm_audit" | "rrm_enforce";
  rrmNamespace?: string;
  canConfigure: boolean;
}

interface ToolTraceItem {
  call_id: string;
  app_slug: string;
  tool_name: string;
  protocol: ApiAgentProtocol;
  arguments: any;
  output?: any;
  error?: string | null;
  status: "running" | "success" | "error";
  duration_ms?: number;
  startedAt?: number;
  progressMessage?: string;
}

function formatRunningElapsed(ms: number): string {
  const totalSecs = Math.max(0, Math.floor(ms / 1000));
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${secs}s`;
}

function formatCompletedDuration(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms));
  if (clamped < 1000) return `${clamped}ms`;
  return formatRunningElapsed(clamped);
}

interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: ToolTraceItem[];
  charts?: AiChartSpec[];
  dashboardLinks?: DashboardLinkRef[];
  thinkingStep?: number | null;
  error?: string | null;
  policyDenied?: boolean;
  authzNote?: string | null;
  streaming?: boolean;
}

function mergeCharts(existing: AiChartSpec[] | undefined, incoming: AiChartSpec[]): AiChartSpec[] {
  const list = [...(existing || [])];
  const seen = new Set(list.map(chartSpecKey));
  for (const c of incoming) {
    const key = chartSpecKey(c);
    if (!seen.has(key)) {
      seen.add(key);
      list.push(c);
    }
  }
  return list;
}

function mergeDashboardLinks(
  existing: DashboardLinkRef[] | undefined,
  incoming: DashboardLinkRef[]
): DashboardLinkRef[] {
  const list = [...(existing || [])];
  const byUrl = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    byUrl.set(list[i].url, i);
  }
  for (const link of incoming) {
    const existingIdx = byUrl.get(link.url);
    if (existingIdx === undefined) {
      byUrl.set(link.url, list.length);
      list.push(link);
    } else if (link.publicUrl && !list[existingIdx].publicUrl) {
      list[existingIdx] = { ...list[existingIdx], publicUrl: link.publicUrl };
    }
  }
  return list;
}

interface SessionSummary {
  session_id: string;
  title: string;
  updated_at: string;
}

function formatJsonPreview(value: any): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (target.closest(".monaco-editor")) return true;
  return false;
}

export default function AiAgentWidget() {
  const [status, setStatus] = createSignal<AgentStatus | null>(null);
  const [currentPath, setCurrentPath] = createSignal("/");
  const [open, setOpen] = createSignal(false);
  const [wide, setWide] = createSignal(false);
  const [showHistory, setShowHistory] = createSignal(false);

  const [sessionId, setSessionId] = createSignal<string | null>(null);
  const [sessions, setSessions] = createSignal<SessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = createSignal(false);

  const [messages, setMessages] = createSignal<ChatTurn[]>([]);
  const [promptInput, setPromptInput] = createSignal("");
  const [includePageContext, setIncludePageContext] = createSignal(true);
  const [isStreaming, setIsStreaming] = createSignal(false);
  const [expandedTools, setExpandedTools] = createSignal<Record<string, boolean>>({});
  const [nowTick, setNowTick] = createSignal(Date.now());

  const hasRunningToolCalls = createMemo(() =>
    messages().some((m) => (m.toolCalls || []).some((tc) => tc.status === "running"))
  );

  createEffect(() => {
    if (isServer || !hasRunningToolCalls()) return;
    setNowTick(Date.now());
    const intervalId = window.setInterval(() => setNowTick(Date.now()), 1000);
    onCleanup(() => window.clearInterval(intervalId));
  });

  let scrollContainerRef: HTMLDivElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;
  let activeAbort: AbortController | null = null;
  let disposed = false;

  const scrollToBottom = () => {
    if (isServer || !scrollContainerRef) return;
    requestAnimationFrame(() => {
      if (scrollContainerRef) {
        scrollContainerRef.scrollTop = scrollContainerRef.scrollHeight;
      }
    });
  };

  const fetchStatus = async (pathOverride?: string) => {
    if (isServer || disposed) return;
    const p = pathOverride ?? window.location.pathname;
    try {
      const res = await fetch(`/api/agent/status?path=${encodeURIComponent(p)}`, {
        credentials: "include",
      });
      if (!res.ok || disposed) return;
      const json = (await res.json()) as AgentStatus;
      if (!disposed) {
        setStatus(json);
        if (!json.available) {
          setOpen(false);
        }
      }
    } catch {
      if (!disposed) setStatus(null);
    }
  };

  const fetchSessions = async () => {
    if (isServer || disposed || !status()?.available) return;
    setLoadingSessions(true);
    try {
      const res = await fetch("/api/agent/sessions", { credentials: "include" });
      if (!res.ok) return;
      const json = await res.json();
      if (json.success && Array.isArray(json.data) && !disposed) {
        setSessions(json.data);
      }
    } catch {} finally {
      if (!disposed) setLoadingSessions(false);
    }
  };

  const loadSession = async (sid: string) => {
    if (isServer || isStreaming()) return;
    try {
      const res = await fetch(`/api/agent/sessions/${encodeURIComponent(sid)}`, {
        credentials: "include",
      });
      if (!res.ok) return;
      const json = await res.json();
      if (!json.success || !json.data) return;

      const rawMessages: any[] = Array.isArray(json.data.messages) ? json.data.messages : [];
      const rebuilt: ChatTurn[] = [];
      let pendingTools: ToolTraceItem[] = [];
      let pendingCharts: AiChartSpec[] = [];
      let pendingLinks: DashboardLinkRef[] = [];

      for (let i = 0; i < rawMessages.length; i++) {
        const msg = rawMessages[i];
        if (!msg || typeof msg !== "object") continue;

        if (msg.role === "user" && msg.content) {
          rebuilt.push({
            id: `u-${i}`,
            role: "user",
            content: stripPageContextPrefix(String(msg.content)),
          });
          pendingTools = [];
          pendingCharts = [];
          pendingLinks = [];
        } else if (msg.role === "assistant") {
          if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            for (const tc of msg.tool_calls) {
              let parsedArgs: any = tc.arguments;
              if (typeof tc.arguments === "string") {
                try {
                  parsedArgs = JSON.parse(tc.arguments);
                } catch {}
              }
              pendingTools.push({
                call_id: String(tc.id || `tc-${i}`),
                app_slug: String(tc.name || "").split("__")[0] || "app",
                tool_name: String(tc.name || "tool"),
                protocol: "grpc",
                arguments: parsedArgs,
                status: "success",
              });
            }
          }
          if (typeof msg.content === "string" && msg.content.trim()) {
            rebuilt.push({
              id: `a-${i}`,
              role: "assistant",
              content: msg.content,
              toolCalls: pendingTools.length > 0 ? [...pendingTools] : undefined,
              charts: pendingCharts.length > 0 ? [...pendingCharts] : undefined,
              dashboardLinks: pendingLinks.length > 0 ? [...pendingLinks] : undefined,
            });
            pendingTools = [];
            pendingCharts = [];
            pendingLinks = [];
          }
        } else if (msg.role === "tool" && msg.tool_call_id) {
          const found = pendingTools.find((t) => t.call_id === msg.tool_call_id);
          let parsedOut: any = msg.content;
          if (typeof msg.content === "string") {
            try {
              parsedOut = JSON.parse(msg.content);
            } catch {}
          }
          const extracted = extractChartsFromToolOutput(parsedOut);
          if (extracted.charts.length > 0) {
            pendingCharts = mergeCharts(pendingCharts, extracted.charts);
          }
          if (extracted.dashboardLinks.length > 0) {
            pendingLinks = mergeDashboardLinks(pendingLinks, extracted.dashboardLinks);
          }
          if (found) {
            found.output = parsedOut;
            if (parsedOut && typeof parsedOut === "object" && parsedOut.error) {
              found.status = "error";
              found.error = String(parsedOut.error);
            }
          }
        }
      }

      if (pendingTools.length > 0 || pendingCharts.length > 0 || pendingLinks.length > 0) {
        rebuilt.push({
          id: "a-tail",
          role: "assistant",
          content: "",
          toolCalls: pendingTools.length > 0 ? pendingTools : undefined,
          charts: pendingCharts.length > 0 ? pendingCharts : undefined,
          dashboardLinks: pendingLinks.length > 0 ? pendingLinks : undefined,
        });
      }

      setSessionId(sid);
      setMessages(rebuilt);
      setShowHistory(false);
      scrollToBottom();
    } catch {}
  };

  const deleteSession = async (sid: string, e: Event) => {
    e.stopPropagation();
    try {
      const res = await fetch(`/api/agent/sessions/${encodeURIComponent(sid)}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (res.ok) {
        setSessions((prev) => prev.filter((s) => s.session_id !== sid));
        if (sessionId() === sid) {
          startNewChat();
        }
      }
    } catch {}
  };

  const startNewChat = () => {
    if (isStreaming()) {
      stopStreaming();
    }
    setSessionId(null);
    setMessages([]);
    setExpandedTools({});
    setShowHistory(false);
    setTimeout(() => textareaRef?.focus(), 50);
  };

  const settleRunningTools = (
    tools: ToolTraceItem[] | undefined,
    fallbackError?: string
  ): ToolTraceItem[] | undefined => {
    if (!tools || tools.length === 0) return tools;
    return tools.map((tc) =>
      tc.status === "running"
        ? {
            ...tc,
            status: fallbackError ? "error" : "success",
            error: fallbackError || tc.error,
            duration_ms:
              tc.duration_ms ??
              (tc.startedAt !== undefined ? Math.max(0, Date.now() - tc.startedAt) : undefined),
            progressMessage: undefined,
          }
        : tc
    );
  };

  const stopStreaming = () => {
    try {
      activeAbort?.abort();
    } catch {}
    activeAbort = null;
    setIsStreaming(false);
    setMessages((prev) =>
      prev.map((m) =>
        m.streaming
          ? {
              ...m,
              streaming: false,
              thinkingStep: null,
              toolCalls: settleRunningTools(m.toolCalls, "Stopped by user"),
            }
          : m
      )
    );
  };

  const sendPrompt = async (explicitPrompt?: string) => {
    const text = (explicitPrompt ?? promptInput()).trim();
    if (!text || isStreaming() || !status()?.available) return;

    setPromptInput("");
    setShowHistory(false);
    if (textareaRef) {
      textareaRef.style.height = "auto";
    }

    const userTurnId = `user-${Date.now()}`;
    const assistantTurnId = `asst-${Date.now() + 1}`;
    const newUserTurn: ChatTurn = { id: userTurnId, role: "user", content: text };
    const newAssistantTurn: ChatTurn = {
      id: assistantTurnId,
      role: "assistant",
      content: "",
      toolCalls: [],
      thinkingStep: 1,
      streaming: true,
    };

    setMessages((prev) => [...prev, newUserTurn, newAssistantTurn]);
    scrollToBottom();

    const updateAssistant = (updater: (turn: ChatTurn) => ChatTurn) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantTurnId ? updater(m) : m))
      );
    };

    const controller = new AbortController();
    activeAbort = controller;
    setIsStreaming(true);

    try {
      const res = await fetch("/api/agent/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        signal: controller.signal,
        body: JSON.stringify({
          prompt: text,
          session_id: sessionId() || undefined,
          currentPath: currentPath(),
          pageTitle: !isServer ? document.title : undefined,
          includePageContext: includePageContext(),
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const isPolicyDenied = res.status === 403 && errJson?.code === "policy_denied";
        updateAssistant((turn) => ({
          ...turn,
          streaming: false,
          thinkingStep: null,
          policyDenied: isPolicyDenied,
          error: errJson?.error || `Request failed (HTTP ${res.status})`,
        }));
        scrollToBottom();
        return;
      }

      if (!res.body) {
        updateAssistant((turn) => ({
          ...turn,
          streaming: false,
          thinkingStep: null,
          error: "Streaming response body unavailable.",
        }));
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseFrameParser();

      const processFrames = (frames: Array<{ event: string; data: string }>) => {
        for (const frame of frames) {
          const evt = parseAgentStreamFrame(frame);
          if (!evt) continue;

          switch (evt.event) {
            case "authz":
              if (evt.mode !== "allow_all") {
                const note = evt.allowed
                  ? `RRM ${evt.namespace || ""}: Permitted`
                  : `RRM Audit (${evt.namespace || ""}): Would deny — ${evt.reason || "Policy denied"}`;
                updateAssistant((turn) => ({ ...turn, authzNote: note }));
              }
              break;
            case "run_started":
              if (evt.session_id) setSessionId(evt.session_id);
              break;
            case "thinking":
              updateAssistant((turn) => ({ ...turn, thinkingStep: evt.step }));
              break;
            case "tool_call_started":
              updateAssistant((turn) => ({
                ...turn,
                toolCalls: [
                  ...(turn.toolCalls || []),
                  {
                    call_id: evt.call_id,
                    app_slug: evt.app_slug,
                    tool_name: evt.tool_name,
                    protocol: evt.protocol,
                    arguments: evt.arguments,
                    status: "running",
                    startedAt: Date.now(),
                  },
                ],
              }));
              break;
            case "tool_call_progress":
              updateAssistant((turn) => ({
                ...turn,
                toolCalls: (turn.toolCalls || []).map((tc) =>
                  tc.call_id === evt.call_id
                    ? {
                        ...tc,
                        progressMessage:
                          typeof evt.message === "string" && evt.message.trim()
                            ? evt.message.trim()
                            : tc.progressMessage,
                        duration_ms:
                          typeof evt.elapsed_ms === "number" && Number.isFinite(evt.elapsed_ms)
                            ? evt.elapsed_ms
                            : tc.duration_ms,
                      }
                    : tc
                ),
              }));
              break;
            case "tool_call_completed": {
              const extracted = evt.success
                ? extractChartsFromToolOutput(evt.output)
                : { charts: [], dashboardLinks: [] };
              updateAssistant((turn) => ({
                ...turn,
                toolCalls: (turn.toolCalls || []).map((tc) =>
                  tc.call_id === evt.call_id
                    ? {
                        ...tc,
                        output: evt.output,
                        error: evt.error,
                        status: evt.success ? "success" : "error",
                        duration_ms: evt.duration_ms,
                        progressMessage: undefined,
                      }
                    : tc
                ),
                charts:
                  extracted.charts.length > 0
                    ? mergeCharts(turn.charts, extracted.charts)
                    : turn.charts,
                dashboardLinks:
                  extracted.dashboardLinks.length > 0
                    ? mergeDashboardLinks(turn.dashboardLinks, extracted.dashboardLinks)
                    : turn.dashboardLinks,
              }));
              break;
            }
            case "completed":
              if (evt.session_id) setSessionId(evt.session_id);
              updateAssistant((turn) => ({
                ...turn,
                content: evt.final_response || "",
                toolCalls: settleRunningTools(turn.toolCalls),
                thinkingStep: null,
                streaming: false,
              }));
              void fetchSessions();
              break;
            case "failed":
              updateAssistant((turn) => ({
                ...turn,
                error: evt.error || "Agent run failed.",
                toolCalls: settleRunningTools(turn.toolCalls, evt.error || "Agent run failed."),
                thinkingStep: null,
                streaming: false,
              }));
              break;
            case "error":
              updateAssistant((turn) => ({
                ...turn,
                error: evt.error || "Streaming error.",
                toolCalls: settleRunningTools(turn.toolCalls, evt.error || "Streaming error."),
                thinkingStep: null,
                streaming: false,
              }));
              break;
          }
          scrollToBottom();
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          processFrames(parser.push(decoder.decode(value, { stream: true })));
        }
      }
      const trailing = decoder.decode();
      if (trailing) processFrames(parser.push(trailing));
      processFrames(parser.flush());

      updateAssistant((turn) => ({
        ...turn,
        toolCalls: settleRunningTools(turn.toolCalls),
        streaming: false,
        thinkingStep: null,
      }));
    } catch (err: any) {
      if (err?.name === "AbortError") {
        updateAssistant((turn) => ({
          ...turn,
          toolCalls: settleRunningTools(turn.toolCalls, "Stopped by user"),
          streaming: false,
          thinkingStep: null,
          content: turn.content || "(Stopped)",
        }));
      } else {
        updateAssistant((turn) => ({
          ...turn,
          toolCalls: settleRunningTools(
            turn.toolCalls,
            err?.message || "Failed to communicate with AI Helper."
          ),
          streaming: false,
          thinkingStep: null,
          error: err?.message || "Failed to communicate with AI Helper.",
        }));
      }
    } finally {
      if (activeAbort === controller) activeAbort = null;
      setIsStreaming(false);
      scrollToBottom();
    }
  };

  const handleKeyDownInput = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendPrompt();
    }
  };

  createEffect(() => {
    if (open() && status()?.available) {
      void fetchSessions();
      setTimeout(() => textareaRef?.focus(), 60);
    }
  });

  onMount(() => {
    setCurrentPath(window.location.pathname);
    void fetchStatus(window.location.pathname);

    const onRouteChange = () => {
      const nextPath = window.location.pathname;
      if (nextPath !== currentPath()) {
        setCurrentPath(nextPath);
        void fetchStatus(nextPath);
      }
    };

    const origPush = window.history.pushState.bind(window.history);
    const origReplace = window.history.replaceState.bind(window.history);
    window.history.pushState = (...args: Parameters<History["pushState"]>) => {
      const res = origPush(...args);
      onRouteChange();
      return res;
    };
    window.history.replaceState = (...args: Parameters<History["replaceState"]>) => {
      const res = origReplace(...args);
      onRouteChange();
      return res;
    };

    const onConfigChanged = () => void fetchStatus(window.location.pathname);
    const onOpenHelper = () => {
      if (status()?.available) setOpen(true);
    };
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (!status()?.available) return;
        if (!open() && isEditableElement(e.target)) return;
        e.preventDefault();
        setOpen((prev) => !prev);
      } else if (e.key === "Escape" && open()) {
        setOpen(false);
      }
    };

    window.addEventListener("popstate", onRouteChange);
    window.addEventListener("ai-agent-config-changed", onConfigChanged);
    window.addEventListener("user-groups-changed", onConfigChanged);
    window.addEventListener("open-ai-agent-helper", onOpenHelper);
    document.addEventListener("keydown", onGlobalKeyDown);

    onCleanup(() => {
      disposed = true;
      activeAbort?.abort();
      window.history.pushState = origPush;
      window.history.replaceState = origReplace;
      window.removeEventListener("popstate", onRouteChange);
      window.removeEventListener("ai-agent-config-changed", onConfigChanged);
      window.removeEventListener("user-groups-changed", onConfigChanged);
      window.removeEventListener("open-ai-agent-helper", onOpenHelper);
      document.removeEventListener("keydown", onGlobalKeyDown);
    });
  });

  return (
    <Show when={status()?.available}>
      {/* Floating Launcher Button */}
      <Show when={!open()}>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`Open ${status()?.title || "AI Helper"} (Cmd/Ctrl+K)`}
          title={`Open ${status()?.title || "AI Helper"} (Cmd/Ctrl+K)`}
          class="fixed right-4 bottom-20 sm:right-6 sm:bottom-6 z-40 inline-flex min-h-[44px] items-center gap-2 rounded-full border border-purple-400/40 bg-gradient-to-r from-purple-600 to-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xl shadow-purple-900/40 transition-all duration-200 hover:scale-105 hover:from-purple-500 hover:to-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
        >
          <Show
            when={isStreaming()}
            fallback={<Sparkles size={17} aria-hidden="true" />}
          >
            <Loader2 size={17} class="animate-spin" aria-hidden="true" />
          </Show>
          <span class="hidden sm:inline">AI Helper</span>
        </button>
      </Show>

      {/* Expandable Chat / Prompt Drawer */}
      <Show when={open()}>
        <div
          role="dialog"
          aria-label={status()?.title || "SolidFlow AI Helper"}
          class={`fixed right-3 bottom-20 sm:right-6 sm:bottom-6 z-50 flex flex-col overflow-hidden rounded-2xl border border-zinc-800/90 bg-zinc-950/95 text-zinc-100 shadow-2xl backdrop-blur-xl transition-all duration-200 h-[min(680px,calc(100vh-7rem))] ${
            wide()
              ? "w-[calc(100vw-1.5rem)] sm:w-[680px]"
              : "w-[calc(100vw-1.5rem)] sm:w-[440px] lg:w-[480px]"
          }`}
        >
          {/* Header */}
          <div class="flex items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-900/70 px-4 py-3">
            <div class="flex items-center gap-2 min-w-0">
              <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-purple-600 to-indigo-600 text-white">
                <Sparkles size={15} aria-hidden="true" />
              </div>
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <span class="truncate text-sm font-semibold text-white">
                    {status()?.title || "SolidFlow AI Helper"}
                  </span>
                  <span class="h-2 w-2 shrink-0 rounded-full bg-emerald-400" title="Connected" />
                </div>
                <div class="flex items-center gap-1.5">
                  <Show when={status()?.authzMode === "allow_all"}>
                    <span class="text-[10px] font-medium text-amber-300/90">Full Access</span>
                  </Show>
                  <Show when={status()?.authzMode === "rrm_audit"}>
                    <span class="text-[10px] font-medium text-sky-300">
                      RRM Audit: {status()?.rrmNamespace || "unset"}
                    </span>
                  </Show>
                  <Show when={status()?.authzMode === "rrm_enforce"}>
                    <span class="text-[10px] font-medium text-purple-300">
                      RRM: {status()?.rrmNamespace || "enforced"}
                    </span>
                  </Show>
                </div>
              </div>
            </div>

            <div class="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  const next = !showHistory();
                  setShowHistory(next);
                  if (next) void fetchSessions();
                }}
                title="Conversation history"
                aria-label="Toggle history"
                class={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                  showHistory()
                    ? "bg-purple-600/30 text-purple-200"
                    : "text-zinc-400 hover:bg-zinc-800 hover:text-white"
                }`}
              >
                <History size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={startNewChat}
                title="New conversation"
                aria-label="New conversation"
                class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
              >
                <Plus size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setWide((prev) => !prev)}
                title={wide() ? "Compact width" : "Expand width"}
                aria-label={wide() ? "Compact width" : "Expand width"}
                class="hidden sm:inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
              >
                <Show when={wide()} fallback={<Maximize2 size={14} aria-hidden="true" />}>
                  <Minimize2 size={14} aria-hidden="true" />
                </Show>
              </button>
              <Show when={status()?.canConfigure}>
                <a
                  href="/ai-agent"
                  rel="external"
                  title="Configure AI Agent"
                  aria-label="Configure AI Agent"
                  class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
                >
                  <Settings size={15} aria-hidden="true" />
                </a>
              </Show>
              <button
                type="button"
                onClick={() => setOpen(false)}
                title="Close (Esc)"
                aria-label="Close AI Helper"
                class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Collapsible History Panel */}
          <Show when={showHistory()}>
            <div class="border-b border-zinc-800 bg-zinc-900/50 max-h-52 overflow-y-auto p-2 space-y-1">
              <div class="flex items-center justify-between px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
                <span>Recent Conversations</span>
                <Show when={loadingSessions()}>
                  <Loader2 size={12} class="animate-spin" aria-hidden="true" />
                </Show>
              </div>
              <Show
                when={sessions().length > 0}
                fallback={
                  <div class="px-2 py-3 text-center text-xs text-zinc-500">
                    No saved conversations yet.
                  </div>
                }
              >
                <For each={sessions()}>
                  {(s) => (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => void loadSession(s.session_id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void loadSession(s.session_id);
                      }}
                      class={`group flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs cursor-pointer transition-colors ${
                        sessionId() === s.session_id
                          ? "bg-purple-600/20 text-purple-200 border border-purple-500/30"
                          : "text-zinc-300 hover:bg-zinc-800/80"
                      }`}
                    >
                      <span class="truncate">{s.title}</span>
                      <button
                        type="button"
                        onClick={(e) => void deleteSession(s.session_id, e)}
                        title="Delete conversation"
                        aria-label="Delete conversation"
                        class="opacity-60 hover:opacity-100 text-rose-400 p-0.5 rounded hover:bg-rose-500/10"
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </Show>

          {/* Messages Viewport */}
          <div
            ref={scrollContainerRef}
            class="flex-1 overflow-y-auto px-4 py-4 space-y-4"
          >
            <Show when={messages().length === 0}>
              <div class="flex flex-col items-center justify-center py-6 text-center space-y-4">
                <div class="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-purple-500/20 to-indigo-500/20 border border-purple-500/30 text-purple-300">
                  <Sparkles size={22} aria-hidden="true" />
                </div>
                <div class="space-y-1 max-w-xs">
                  <div class="text-sm font-semibold text-white">
                    How can I help with SolidFlow?
                  </div>
                  <p class="text-xs text-zinc-400">
                    Ask me to research topics via <code class="font-mono">ai-agent</code> or build charts, dashboards, workflows, and queries via <code class="font-mono">solid-api</code>.
                  </p>
                </div>
                <div class="flex flex-wrap justify-center gap-2 pt-1">
                  <For each={status()?.suggestedPrompts || []}>
                    {(prompt) => (
                      <button
                        type="button"
                        onClick={() => void sendPrompt(prompt)}
                        class="rounded-full border border-zinc-700/80 bg-zinc-900/70 px-3 py-1.5 text-xs text-zinc-300 hover:border-purple-500/60 hover:bg-purple-500/10 hover:text-white transition-colors"
                      >
                        {prompt}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <For each={messages()}>
              {(turn) => (
                <Show
                  when={turn.role === "assistant"}
                  fallback={
                    <div class="flex justify-end">
                      <div class="max-w-[85%] rounded-2xl rounded-br-sm bg-gradient-to-r from-purple-600 to-indigo-600 px-3.5 py-2.5 text-sm text-white shadow-md whitespace-pre-wrap break-words">
                        {turn.content}
                      </div>
                    </div>
                  }
                >
                  <div class="space-y-2 max-w-[95%]">
                    <Show when={turn.authzNote}>
                      <div class="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-[11px] text-sky-200">
                        <ShieldAlert size={12} aria-hidden="true" />
                        <span>{turn.authzNote}</span>
                      </div>
                    </Show>

                    <Show when={(turn.toolCalls?.length || 0) > 0}>
                      <div class="space-y-1.5">
                        <For each={turn.toolCalls || []}>
                          {(tc) => {
                            const isOpenTool = () => Boolean(expandedTools()[tc.call_id]);
                            const runningElapsedText = () => {
                              const localMs =
                                tc.startedAt !== undefined
                                  ? Math.max(0, nowTick() - tc.startedAt)
                                  : 0;
                              const serverMs =
                                typeof tc.duration_ms === "number" ? tc.duration_ms : 0;
                              return formatRunningElapsed(Math.max(localMs, serverMs));
                            };
                            return (
                              <div class="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60 text-xs">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedTools((prev) => ({
                                      ...prev,
                                      [tc.call_id]: !prev[tc.call_id],
                                    }))
                                  }
                                  class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-zinc-800/50 transition-colors"
                                >
                                  <div class="flex items-center gap-1.5 min-w-0">
                                    <Show
                                      when={isOpenTool()}
                                      fallback={<ChevronRight size={13} class="text-zinc-500 shrink-0" />}
                                    >
                                      <ChevronDown size={13} class="text-zinc-400 shrink-0" />
                                    </Show>
                                    <Wrench size={12} class="text-purple-400 shrink-0" aria-hidden="true" />
                                    <span class="truncate font-mono text-[11px] text-zinc-200">
                                      {tc.app_slug}/{tc.tool_name}
                                    </span>
                                    <Badge variant="outline" size="sm" class="text-[9px] px-1 py-0">
                                      {tc.protocol}
                                    </Badge>
                                  </div>
                                  <div class="flex items-center gap-1.5 shrink-0">
                                    <Show
                                      when={tc.status === "running"}
                                      fallback={
                                        <Show when={tc.duration_ms !== undefined}>
                                          <span class="text-[10px] tabular-nums text-zinc-500">
                                            {formatCompletedDuration(tc.duration_ms!)}
                                          </span>
                                        </Show>
                                      }
                                    >
                                      <span class="text-[10px] tabular-nums text-purple-300">
                                        {runningElapsedText()}
                                      </span>
                                    </Show>
                                    <Show when={tc.status === "running"}>
                                      <Loader2 size={13} class="animate-spin text-purple-400" aria-hidden="true" />
                                    </Show>
                                    <Show when={tc.status === "success"}>
                                      <CheckCircle2 size={13} class="text-emerald-400" aria-hidden="true" />
                                    </Show>
                                    <Show when={tc.status === "error"}>
                                      <AlertCircle size={13} class="text-rose-400" aria-hidden="true" />
                                    </Show>
                                  </div>
                                </button>
                                <Show when={tc.status === "running" && tc.progressMessage}>
                                  <div class="border-t border-zinc-800/60 bg-purple-500/5 px-3 py-1.5 text-[11px] text-purple-200/90 truncate">
                                    {tc.progressMessage}
                                  </div>
                                </Show>
                                <Show when={isOpenTool()}>
                                  <div class="border-t border-zinc-800/80 bg-zinc-950/70 p-2.5 space-y-2 max-h-56 overflow-auto">
                                    <div>
                                      <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">
                                        Arguments
                                      </div>
                                      <pre class="font-mono text-[11px] text-zinc-300 whitespace-pre-wrap break-all">
                                        {formatJsonPreview(tc.arguments)}
                                      </pre>
                                    </div>
                                    <Show when={tc.output !== undefined || tc.error}>
                                      <div>
                                        <div class="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">
                                          {tc.error ? "Error" : "Output"}
                                        </div>
                                        <pre
                                          class={`font-mono text-[11px] whitespace-pre-wrap break-all ${
                                            tc.error ? "text-rose-300" : "text-emerald-200/90"
                                          }`}
                                        >
                                          {tc.error || formatJsonPreview(tc.output)}
                                        </pre>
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

                    <Show when={turn.streaming && turn.thinkingStep}>
                      <div class="inline-flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs text-zinc-300">
                        <Loader2 size={13} class="animate-spin text-purple-400" aria-hidden="true" />
                        <span>Thinking (step {turn.thinkingStep})...</span>
                      </div>
                    </Show>

                    <Show when={turn.policyDenied}>
                      <div class="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100">
                        <ShieldAlert size={16} class="mt-0.5 shrink-0 text-amber-400" aria-hidden="true" />
                        <div>
                          <div class="font-semibold">Blocked by RRM Policy</div>
                          <div class="mt-0.5 text-amber-200/90">{turn.error}</div>
                        </div>
                      </div>
                    </Show>

                    <Show when={turn.error && !turn.policyDenied}>
                      <div class="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                        <AlertCircle size={15} class="mt-0.5 shrink-0 text-rose-400" aria-hidden="true" />
                        <span class="break-words">{turn.error}</span>
                      </div>
                    </Show>

                    <Show when={(turn.charts?.length || 0) > 0}>
                      <div class="space-y-2">
                        <For each={turn.charts || []}>
                          {(spec) => <AiAgentChartCard spec={spec} />}
                        </For>
                      </div>
                    </Show>

                    <Show when={(turn.dashboardLinks?.length || 0) > 0}>
                      <div class="flex flex-wrap gap-1.5">
                        <For each={turn.dashboardLinks || []}>
                          {(link) => (
                            <>
                              <a
                                href={link.url}
                                rel="external"
                                class="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-200 hover:bg-emerald-500/25 transition-colors"
                              >
                                <LayoutDashboard size={12} aria-hidden="true" />
                                <span>{link.label}</span>
                                <ExternalLink size={11} aria-hidden="true" />
                              </a>
                              <Show when={link.publicUrl}>
                                {(pubUrl) => (
                                  <a
                                    href={pubUrl()}
                                    rel="external"
                                    class="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-500/25 transition-colors"
                                  >
                                    <span>Public View</span>
                                    <ExternalLink size={11} aria-hidden="true" />
                                  </a>
                                )}
                              </Show>
                            </>
                          )}
                        </For>
                      </div>
                    </Show>

                    <Show when={turn.content}>
                      <div class="rounded-2xl rounded-bl-sm border border-zinc-800/80 bg-zinc-900/70 px-3.5 py-2.5 text-zinc-100">
                        <AiAgentMessageContent content={turn.content} />
                      </div>
                    </Show>
                  </div>
                </Show>
              )}
            </For>
          </div>

          {/* Prompt Composer */}
          <form
            class="border-t border-zinc-800/80 bg-zinc-900/60 p-3 space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              void sendPrompt();
            }}
          >
            <div class="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setIncludePageContext((prev) => !prev)}
                class={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors max-w-[75%] truncate ${
                  includePageContext()
                    ? "border-purple-500/40 bg-purple-500/15 text-purple-200"
                    : "border-zinc-700 bg-zinc-900 text-zinc-400"
                }`}
                title="Toggle sending your current SolidFlow route path as context"
              >
                <span class="truncate">
                  {includePageContext() ? `Page: ${currentPath()}` : "Page context off"}
                </span>
              </button>
              <span class="text-[10px] text-zinc-500 shrink-0">Shift+Enter newline</span>
            </div>

            <div class="flex items-end gap-2">
              <textarea
                ref={textareaRef}
                rows={1}
                value={promptInput()}
                onInput={(e) => {
                  setPromptInput(e.currentTarget.value);
                  e.currentTarget.style.height = "auto";
                  e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 128)}px`;
                }}
                onKeyDown={handleKeyDownInput}
                placeholder={status()?.placeholder || "Ask SolidFlow AI Helper..."}
                disabled={isStreaming()}
                class="flex-1 resize-none rounded-xl border border-zinc-800 bg-zinc-950/80 px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60 min-h-[42px] max-h-32"
              />
              <Show
                when={isStreaming()}
                fallback={
                  <button
                    type="submit"
                    disabled={!promptInput().trim()}
                    aria-label="Send prompt"
                    class="inline-flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow-md transition-all hover:from-purple-500 hover:to-indigo-500 disabled:opacity-40 disabled:pointer-events-none"
                  >
                    <Send size={16} aria-hidden="true" />
                  </button>
                }
              >
                <button
                  type="button"
                  onClick={stopStreaming}
                  aria-label="Stop generating"
                  title="Stop generating"
                  class="inline-flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-xl bg-rose-600 text-white shadow-md transition-all hover:bg-rose-500"
                >
                  <Square size={15} class="fill-current" aria-hidden="true" />
                </button>
              </Show>
            </div>
          </form>
        </div>
      </Show>
    </Show>
  );
}
