import { createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { isServer } from "solid-js/web";
import { signIn } from "@auth/solid-start/client";
import { Card } from "~/components/ui/card";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { TabsList, TabsTrigger } from "~/components/ui/tabs";
import { ActionMessageBanner, type ActionMessage } from "~/components/ui/ActionMessageBanner";
import {
  BarChart3,
  Check,
  CheckCircle2,
  Clock,
  Lock,
  RefreshCw,
  ScrollText,
  Users,
  X,
} from "lucide-solid";
import type { ApprovalDecision, PendingApprovalInfo } from "~/lib/workflowApproval";

interface PendingApprovalItem {
  runId: string;
  workflowId: string;
  workflowName: string;
  status: "waiting_approval";
  startTime: string;
  source: "dashboard" | "workflow" | "cron" | "api";
  dashboardId?: string;
  dashboardName?: string;
  dashboardDescription?: string;
  buttonLabel?: string;
  pendingApproval: PendingApprovalInfo;
  canAct: boolean;
  blockedBySelfApproval: boolean;
  blockedReason?: string;
}

interface ApprovalHistoryItem {
  runId: string;
  workflowId: string;
  workflowName: string;
  runStatus?: string;
  source?: string;
  dashboardId?: string;
  dashboardName?: string;
  dashboardDescription?: string;
  buttonLabel?: string;
  stepId: string;
  group: string;
  decision: "approved" | "rejected" | "expired";
  decidedBy?: { sub: string; username?: string; email?: string };
  decidedAt: string;
  comment?: string;
  requestedAt: string;
  requestedBy?: { sub: string; username?: string; email?: string };
  title?: string;
  message?: string;
}

function formatDateTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatTimeRemaining(expiresAt?: string, nowMs: number = Date.now()): string {
  if (!expiresAt) return "";
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return "";
  const diffSec = Math.floor((expMs - nowMs) / 1000);
  if (diffSec <= 0) return "Expired";
  if (diffSec < 60) return `${diffSec}s left`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m left`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m left` : `${hrs}h left`;
}

function getSourceBadge(source?: string): { label: string; variant: "purple" | "blue" | "secondary" } {
  switch (source) {
    case "dashboard":
      return { label: "Dashboard Trigger", variant: "purple" };
    case "cron":
      return { label: "Scheduled Run", variant: "blue" };
    default:
      return { label: "Workflow Run", variant: "secondary" };
  }
}

export default function ApprovalsPage() {
  const [activeTab, setActiveTab] = createSignal<"pending" | "history">("pending");
  const [pending, setPending] = createSignal<PendingApprovalItem[]>([]);
  const [history, setHistory] = createSignal<ApprovalHistoryItem[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [unauthorized, setUnauthorized] = createSignal(false);
  const [errorMsg, setErrorMsg] = createSignal("");
  const [actionMessage, setActionMessage] = createSignal<ActionMessage | null>(null);
  const [comments, setComments] = createSignal<Record<string, string>>({});
  const [submittingRunId, setSubmittingRunId] = createSignal<string | null>(null);
  const [nowMs, setNowMs] = createSignal(Date.now());

  let disposed = false;

  const loadApprovals = async (silent = false) => {
    if (isServer) return;
    if (!silent) setLoading(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/approvals?includeHistory=1", { credentials: "include" });
      if (disposed) return;
      if (res.status === 401) {
        setUnauthorized(true);
        setPending([]);
        setHistory([]);
        return;
      }
      setUnauthorized(false);
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Failed to load approvals (HTTP ${res.status})`);
      }
      setPending(Array.isArray(json.data?.pending) ? json.data.pending : []);
      setHistory(Array.isArray(json.data?.history) ? json.data.history : []);
    } catch (err: any) {
      if (!disposed) {
        setErrorMsg(err?.message || "Failed to load approvals.");
      }
    } finally {
      if (!disposed) {
        setLoading(false);
      }
    }
  };

  onMount(() => {
    if (isServer) return;
    document.title = "Approvals Inbox — SolidFlow";
    void loadApprovals();

    const tickTimer = setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    const pollTimer = setInterval(() => {
      if (!document.hidden) {
        void loadApprovals(true);
      }
    }, 30_000);
    const onRefreshEvent = () => {
      void loadApprovals(true);
    };

    window.addEventListener("user-groups-changed", onRefreshEvent);
    window.addEventListener("approvals-updated", onRefreshEvent);
    window.addEventListener("focus", onRefreshEvent);

    onCleanup(() => {
      disposed = true;
      clearInterval(tickTimer);
      clearInterval(pollTimer);
      window.removeEventListener("user-groups-changed", onRefreshEvent);
      window.removeEventListener("approvals-updated", onRefreshEvent);
      window.removeEventListener("focus", onRefreshEvent);
    });
  });

  const handleDecision = async (item: PendingApprovalItem, decision: ApprovalDecision) => {
    if (submittingRunId()) return;
    setSubmittingRunId(item.runId);
    setActionMessage(null);

    try {
      const commentText = (comments()[item.runId] || "").trim();
      const rawRunId = item.runId.includes(":") ? item.runId.split(":")[1] : item.runId;
      const res = await fetch(`/api/workflows/runs/${encodeURIComponent(rawRunId)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          decision,
          comment: commentText || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Request failed (HTTP ${res.status})`);
      }

      setComments((prev) => {
        const next = { ...prev };
        delete next[item.runId];
        return next;
      });

      setActionMessage({
        type: "success",
        text:
          decision === "approved"
            ? `Approved "${item.pendingApproval.stepId}" — workflow resumed.`
            : `Rejected "${item.pendingApproval.stepId}" — workflow marked failed.`,
      });

      window.dispatchEvent(new Event("approvals-updated"));
      await loadApprovals(true);
    } catch (err: any) {
      setActionMessage({
        type: "error",
        text: err?.message || "Failed to record decision.",
      });
    } finally {
      setSubmittingRunId(null);
    }
  };

  const actionableCount = createMemo(() => pending().filter((p) => p.canAct).length);

  return (
    <main class="min-h-screen bg-[#050508] text-zinc-100 px-4 sm:px-6 lg:px-10 py-8 pb-24 sm:pb-12">
      <div class="max-w-5xl 2xl:max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-zinc-800/80 pb-5">
          <div>
            <div class="flex flex-wrap items-center gap-2.5">
              <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
                Approvals Inbox
              </h1>
              <Badge variant={actionableCount() > 0 ? "amber" : "secondary"} class="text-xs px-2.5 py-0.5">
                {actionableCount()} pending
              </Badge>
            </div>
            <p class="mt-1.5 text-sm text-zinc-400">
              Review and approve or reject workflow gates assigned to your groups before downstream steps continue.
            </p>
          </div>

          <div class="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void loadApprovals()}
              disabled={loading()}
              class="min-h-[44px] sm:min-h-[36px]"
            >
              <RefreshCw size={14} class={loading() ? "animate-spin" : ""} aria-hidden="true" />
              <span>Refresh</span>
            </Button>
          </div>
        </div>

        <ActionMessageBanner
          message={actionMessage()}
          onClose={() => setActionMessage(null)}
        />

        <Show when={errorMsg()}>
          <div class="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-300">
            {errorMsg()}
          </div>
        </Show>

        <Show
          when={!unauthorized()}
          fallback={
            <Card class="p-8 text-center space-y-4 border-zinc-800 bg-zinc-950/80">
              <div class="flex justify-center text-zinc-400">
                <Lock size={30} aria-hidden="true" />
              </div>
              <h2 class="text-lg font-bold text-white">Sign in to view approvals</h2>
              <p class="text-sm text-zinc-400 max-w-md mx-auto">
                Pending workflow approvals are scoped to your authenticated user and group memberships.
              </p>
              <div class="pt-1">
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => signIn("oidc", { callbackUrl: typeof window !== "undefined" ? window.location.href : "/approvals" })}
                  class="min-h-[44px]"
                >
                  Log In
                </Button>
              </div>
            </Card>
          }
        >
          {/* Tabs */}
          <TabsList>
            <TabsTrigger
              active={activeTab() === "pending"}
              onClick={() => setActiveTab("pending")}
              class="min-h-[44px] sm:min-h-[36px]"
            >
              <span>Pending</span>
              <Badge variant={pending().length > 0 ? "amber" : "secondary"} class="text-[10px] px-1.5 py-0">
                {pending().length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger
              active={activeTab() === "history"}
              onClick={() => setActiveTab("history")}
              class="min-h-[44px] sm:min-h-[36px]"
            >
              <span>History</span>
              <Badge variant="secondary" class="text-[10px] px-1.5 py-0">
                {history().length}
              </Badge>
            </TabsTrigger>
          </TabsList>

          {/* Loading Skeleton */}
          <Show when={loading() && pending().length === 0 && history().length === 0}>
            <div class="space-y-4">
              <div class="h-36 rounded-2xl bg-zinc-900/60 border border-zinc-800 animate-pulse" />
              <div class="h-36 rounded-2xl bg-zinc-900/60 border border-zinc-800 animate-pulse" />
            </div>
          </Show>

          {/* Pending Approvals Tab */}
          <Show when={activeTab() === "pending" && !loading()}>
            <Show
              when={pending().length > 0}
              fallback={
                <Card class="p-10 text-center border-dashed border-zinc-800 bg-zinc-950/60 space-y-2">
                  <div class="flex justify-center text-emerald-400">
                    <CheckCircle2 size={30} aria-hidden="true" />
                  </div>
                  <h2 class="text-base font-bold text-white">No pending approvals</h2>
                  <p class="text-sm text-zinc-400">
                    There are currently no workflows waiting for approval from your active groups.
                  </p>
                </Card>
              }
            >
              <div class="space-y-4">
                <For each={pending()}>
                  {(item) => {
                    const srcBadge = () => getSourceBadge(item.source);
                    const remaining = () => formatTimeRemaining(item.pendingApproval?.expiresAt, nowMs());
                    const isBusy = () => submittingRunId() === item.runId;

                    return (
                      <Card class="p-5 border-amber-500/30 bg-[#101018] space-y-4 shadow-xl">
                        {/* Dashboard / Origin Header */}
                        <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-zinc-800/80 pb-4">
                          <div class="space-y-1.5 min-w-0">
                            <div class="flex flex-wrap items-center gap-2">
                              <Badge variant="amber" class="text-[11px]">
                                <Clock size={11} aria-hidden="true" /> Waiting Approval
                              </Badge>
                              <Badge variant="purple" class="text-[11px] font-mono">
                                <Users size={11} aria-hidden="true" /> {item.pendingApproval.group}
                              </Badge>
                              <Badge variant={srcBadge().variant} class="text-[11px]">
                                {srcBadge().label}
                              </Badge>
                              <Show when={remaining()}>
                                <Badge variant="outline" class="text-[11px] text-amber-300 border-amber-500/30">
                                  <Clock size={11} aria-hidden="true" /> {remaining()}
                                </Badge>
                              </Show>
                            </div>

                            {/* Dashboard Name & Description (Primary Context) */}
                            <Show
                              when={item.dashboardName || item.dashboardId}
                              fallback={
                                <h2 class="text-lg font-bold text-white pt-1">
                                  {item.workflowName}
                                </h2>
                              }
                            >
                              <div class="pt-1 space-y-1">
                                <h2 class="text-lg sm:text-xl font-bold text-white flex items-center gap-2">
                                  <BarChart3 size={18} class="text-blue-400 shrink-0" aria-hidden="true" />
                                  <span>{item.dashboardName || "Dashboard"}</span>
                                </h2>
                                <Show
                                  when={item.dashboardDescription}
                                  fallback={
                                    <p class="text-xs text-zinc-500 italic">
                                      No dashboard description provided.
                                    </p>
                                  }
                                >
                                  <p class="text-sm text-zinc-300 leading-relaxed">
                                    {item.dashboardDescription}
                                  </p>
                                </Show>
                              </div>
                            </Show>
                          </div>

                          <div class="text-xs text-zinc-400 font-mono shrink-0 sm:text-right space-y-0.5">
                            <div>Requested {formatDateTime(item.pendingApproval.requestedAt || item.startTime)}</div>
                            <Show when={item.pendingApproval.requestedBy?.username}>
                              <div>
                                By <span class="text-zinc-200">{item.pendingApproval.requestedBy?.username}</span>
                              </div>
                            </Show>
                          </div>
                        </div>

                        {/* Workflow & Step Details */}
                        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400">
                          <span>
                            Workflow: <strong class="text-zinc-200">{item.workflowName}</strong>
                          </span>
                          <span>
                            Step: <code class="font-mono text-amber-300">{item.pendingApproval.stepId}</code>
                          </span>
                          <Show when={item.buttonLabel}>
                            <span>
                              Action: <strong class="text-zinc-200">{item.buttonLabel}</strong>
                            </span>
                          </Show>
                        </div>

                        {/* Optional Title / Message Prompt */}
                        <Show when={item.pendingApproval.title || item.pendingApproval.message}>
                          <div class="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3.5 space-y-1">
                            <Show when={item.pendingApproval.title}>
                              <div class="text-sm font-semibold text-amber-200">
                                {item.pendingApproval.title}
                              </div>
                            </Show>
                            <Show when={item.pendingApproval.message}>
                              <p class="text-xs sm:text-sm text-zinc-200 whitespace-pre-wrap break-words">
                                {item.pendingApproval.message}
                              </p>
                            </Show>
                          </div>
                        </Show>

                        {/* Approve / Reject Controls */}
                        <Show
                          when={item.canAct}
                          fallback={
                            <div class="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
                              <Lock size={13} class="shrink-0" aria-hidden="true" />
                              <span>{item.blockedReason || "You cannot approve this step."}</span>
                            </div>
                          }
                        >
                          <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 pt-1">
                            <input
                              type="text"
                              value={comments()[item.runId] || ""}
                              onInput={(e) => {
                                const val = e.currentTarget.value;
                                setComments((prev) => ({ ...prev, [item.runId]: val }));
                              }}
                              placeholder="Optional decision comment..."
                              disabled={isBusy()}
                              class="flex-1 min-h-[44px] sm:min-h-[38px] rounded-xl border border-zinc-700/80 bg-[#0a0a0f] px-3.5 py-2 text-sm text-white placeholder:text-zinc-500 focus:border-amber-500 focus:outline-none"
                            />
                            <div class="flex items-center gap-2 shrink-0">
                              <Button
                                type="button"
                                variant="secondary"
                                onClick={() => void handleDecision(item, "approved")}
                                disabled={isBusy()}
                                class="flex-1 sm:flex-none min-h-[44px] sm:min-h-[38px] bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border-emerald-500/40 px-4"
                              >
                                <Show when={isBusy()} fallback={<span class="inline-flex items-center gap-1.5"><Check size={14} aria-hidden="true" /> Approve &amp; Continue</span>}>
                                  <span>Processing...</span>
                                </Show>
                              </Button>
                              <Button
                                type="button"
                                variant="destructive"
                                onClick={() => void handleDecision(item, "rejected")}
                                disabled={isBusy()}
                                class="flex-1 sm:flex-none min-h-[44px] sm:min-h-[38px] px-4"
                              >
                                <X size={14} aria-hidden="true" /> Reject
                              </Button>
                            </div>
                          </div>
                        </Show>
                      </Card>
                    );
                  }}
                </For>
              </div>
            </Show>
          </Show>

          {/* Decision History Tab */}
          <Show when={activeTab() === "history" && !loading()}>
            <Show
              when={history().length > 0}
              fallback={
                <Card class="p-10 text-center border-dashed border-zinc-800 bg-zinc-950/60 space-y-2">
                  <div class="flex justify-center text-zinc-500">
                    <ScrollText size={30} aria-hidden="true" />
                  </div>
                  <h2 class="text-base font-bold text-white">No approval history yet</h2>
                  <p class="text-sm text-zinc-400">
                    Approved, rejected, and expired workflow gates for your groups will appear here.
                  </p>
                </Card>
              }
            >
              <div class="space-y-3">
                <For each={history()}>
                  {(entry) => (
                    <Card class="p-4 border-zinc-800/80 bg-[#0d0d14] space-y-2">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex flex-wrap items-center gap-2">
                          <Switch>
                            <Match when={entry.decision === "approved"}>
                              <Badge variant="success"><Check size={11} aria-hidden="true" /> Approved</Badge>
                            </Match>
                            <Match when={entry.decision === "rejected"}>
                              <Badge variant="destructive"><X size={11} aria-hidden="true" /> Rejected</Badge>
                            </Match>
                            <Match when={entry.decision === "expired"}>
                              <Badge variant="amber"><Clock size={11} aria-hidden="true" /> Expired</Badge>
                            </Match>
                          </Switch>
                          <Badge variant="purple" class="text-[11px] font-mono">
                            <Users size={11} aria-hidden="true" /> {entry.group}
                          </Badge>
                          <Show when={entry.dashboardName}>
                            <span class="inline-flex items-center gap-1.5 text-sm font-bold text-white">
                              <BarChart3 size={14} class="text-blue-400 shrink-0" aria-hidden="true" /> {entry.dashboardName}
                            </span>
                          </Show>
                        </div>
                        <span class="text-xs font-mono text-zinc-400">
                          {formatDateTime(entry.decidedAt)}
                        </span>
                      </div>

                      <Show when={entry.dashboardDescription}>
                        <p class="text-xs text-zinc-400">{entry.dashboardDescription}</p>
                      </Show>

                      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400">
                        <span>
                          Workflow: <strong class="text-zinc-200">{entry.workflowName}</strong>
                        </span>
                        <span>
                          Step: <code class="font-mono text-zinc-300">{entry.stepId}</code>
                        </span>
                        <Show when={entry.decidedBy?.username}>
                          <span>
                            Decided by: <strong class="text-zinc-200">{entry.decidedBy?.username}</strong>
                          </span>
                        </Show>
                      </div>

                      <Show when={entry.comment}>
                        <div class="rounded-lg border border-zinc-800 bg-[#0a0a0f] px-3 py-2 text-xs text-zinc-300">
                          “{entry.comment}”
                        </div>
                      </Show>
                    </Card>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </Show>
      </div>
    </main>
  );
}
