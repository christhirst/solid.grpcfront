import { createSignal, createMemo, onMount, onCleanup, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { A } from "@solidjs/router";
import { Activity, AlertTriangle, ArrowRight, Check, Copy, Download, LayoutGrid, Link2, Loader2, Plus, RefreshCw, Search, Trash2, Workflow } from "lucide-solid";
import { createClientResource } from "~/lib/clientResource";

import { collectWorkflowDownstreamVariables, getWorkflowDashboardUsage } from "~/lib/workflowVariableChecker";
import { GroupTagPicker } from "~/components/GroupTagPicker";
import VoteControl from "~/components/VoteControl";
import { compareByVotes } from "~/lib/votes";
import {
  createConditionalJsonFetcher,
  notifyListChanged,
  useAutoRefresh,
} from "~/lib/useAutoRefresh";

export default function Workflows() {
  const [searchQuery, setSearchQuery] = createSignal("");
  const [isDeleting, setIsDeleting] = createSignal<string | null>(null);
  const [isCloning, setIsCloning] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [noAccess, setNoAccess] = createSignal<string | null>(null);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  const dashboardsCondFetcher = createConditionalJsonFetcher<any[]>((json) =>
    json?.success && Array.isArray(json.data) ? json.data : []
  );
  const workflowsCondFetcher = createConditionalJsonFetcher<any[]>((json) => {
    if (!json?.success) {
      throw new Error(json?.error || "Failed to load workflows");
    }
    return Array.isArray(json.data) ? json.data : [];
  });

  const [dashboards, { refetch: refetchDashboards, mutate: mutateDashboards }] = createClientResource(
    () => (isServer ? false : true),
    async (shouldFetch) => {
      if (!shouldFetch) return [];
      try {
        const res = await fetch("/api/dashboards", { cache: "no-cache" });
        dashboardsCondFetcher.seedEtag("/api/dashboards", res.headers.get("etag"));
        const json = await res.json();
        return json.success ? json.data : [];
      } catch {
        return [];
      }
    }
  );

  const fetchWorkflows = async (q: string | false) => {
    if (q === false) return [];
    setError(null);
    setNoAccess(null);
    try {
      const params = q ? `?q=${encodeURIComponent(q)}` : "";
      const url = `/api/workflows${params}`;
      const res = await fetch(url, { cache: "no-cache" });
      workflowsCondFetcher.seedEtag(url, res.headers.get("etag"));
      const json = await res.json().catch(() => ({}));
      if (res.status === 403) {
        if (!isServer) {
          setNoAccess(json.error || "Creator or Admin role is required to view workflows.");
        }
        return [];
      }
      if (!res.ok || !json.success) {
        throw new Error(json.error || `Failed to load workflows (${res.status})`);
      }
      return Array.isArray(json.data) ? json.data : [];
    } catch (e: any) {
      console.error("fetchWorkflows error:", e);
      if (!isServer) {
        setError(e?.message || "Failed to load workflows from SurrealDB");
      }
      return [];
    }
  };

  const [workflows, { refetch, mutate }] = createClientResource(
    () => (isServer ? false : searchQuery()),
    fetchWorkflows
  );

  const silentRefresh = async () => {
    const q = searchQuery();
    const wfUrl = q ? `/api/workflows?q=${encodeURIComponent(q)}` : "/api/workflows";
    const [wfRes, dashRes] = await Promise.allSettled([
      workflowsCondFetcher.fetchIfChanged(wfUrl),
      dashboardsCondFetcher.fetchIfChanged("/api/dashboards"),
    ]);
    if (wfRes.status === "fulfilled" && wfRes.value.changed) {
      mutate(wfRes.value.data);
    }
    if (dashRes.status === "fulfilled" && dashRes.value.changed) {
      mutateDashboards(dashRes.value.data);
    }
    if (wfRes.status === "rejected") {
      throw wfRes.reason;
    }
  };

  useAutoRefresh({
    onTick: silentRefresh,
    intervalMs: 30_000,
    paused: () => Boolean(isDeleting() || isCloning() || noAccess()),
    broadcastChannelKey: "workflows",
  });

  onMount(() => {
    // Only refetch if SSR did not already populate the resource
    if (!workflows.loading && (!workflows() || workflows()?.length === 0)) {
      refetch();
    }
    if (!dashboards.loading && (!dashboards() || dashboards()?.length === 0)) {
      refetchDashboards();
    }
    const onGroupsChanged = () => {
      refetch();
      refetchDashboards();
    };
    window.addEventListener("user-groups-changed", onGroupsChanged);
    onCleanup(() => {
      window.removeEventListener("user-groups-changed", onGroupsChanged);
    });
  });

  const [sortBy, setSortBy] = createSignal<"updated" | "top">("updated");

  const sortedWorkflows = createMemo(() => {
    const list = [...(workflows() || [])];
    if (sortBy() === "top") {
      return list.sort(compareByVotes);
    }
    return list.sort((a, b) => {
      const aTime = new Date(a.updated_at || a.created_at || 0).getTime();
      const bTime = new Date(b.updated_at || b.created_at || 0).getTime();
      return bTime - aTime;
    });
  });

  const handleSearch = (value: string) => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => setSearchQuery(value), 300);
  };

  const deleteWorkflow = async (workflow: any, e: Event) => {
    e.preventDefault();
    const id = typeof workflow?.id === "string" ? workflow.id : String(workflow?.id || "");
    const usage = getWorkflowDashboardUsage(workflow, dashboards() || []);
    let confirmMsg = `Are you sure you want to delete workflow "${workflow.name || "Untitled"}"?`;
    if (usage.count > 0) {
      confirmMsg = `WARNING: This workflow is actively configured in ${usage.count} dashboard(s):\n• ${usage.dashboardNames.join("\n• ")}\n\nDeleting it may break these dashboards. Are you sure you want to proceed?`;
    }
    if (!confirm(confirmMsg)) return;
    
    setIsDeleting(id);
    try {
      const res = await fetch(`/api/workflows/${id.split(":")[1] || id}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) {
        alert(json.error || "Failed to delete workflow");
      } else {
        workflowsCondFetcher.clearEtag();
        notifyListChanged("workflows");
        refetch();
      }
    } finally {
      setIsDeleting(null);
    }
  };

  const cloneWorkflow = async (workflowId: string, currentName: string, e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (isCloning()) return;

    const rawId = workflowId.includes(":") ? workflowId.split(":")[1] : workflowId;
    const cleanId = rawId.replace(/[⟨⟩]/g, "");

    const defaultCloneName = `${currentName || "Workflow"} (Copy)`;
    const cloneName = prompt("Enter a name for the cloned workflow:", defaultCloneName);
    if (!cloneName || !cloneName.trim()) return;

    setIsCloning(workflowId);
    try {
      const res = await fetch(`/api/workflows/${cleanId}/clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: cloneName.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success && json.data) {
        workflowsCondFetcher.clearEtag();
        notifyListChanged("workflows");
        const newRawId = String(json.data.id || "");
        const newCleanId = newRawId.includes(":")
          ? newRawId.split(":")[1].replace(/[⟨⟩]/g, "")
          : newRawId.replace(/[⟨⟩]/g, "");
        window.location.href = `/workflows/${newCleanId}`;
      } else {
        alert(`Failed to clone workflow: ${json.error || "Unknown error"}`);
      }
    } catch (err: any) {
      alert(`Failed to clone workflow: ${err.message || String(err)}`);
    } finally {
      setIsCloning(null);
    }
  };

  return (
    <main class="mx-auto max-w-7xl 2xl:max-w-[90rem] px-4 sm:px-6 py-12">
      <div class="mb-10 flex items-end justify-between">
        <div>
          <h1 class="text-5xl font-extrabold tracking-tight text-white mb-2">Workflows</h1>
          <p class="text-base text-[#8b8b9e]">Build, chain, and automate gRPC requests</p>
        </div>
        
        <div class="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              workflowsCondFetcher.clearEtag();
              dashboardsCondFetcher.clearEtag();
              refetch();
              refetchDashboards();
            }}
            disabled={workflows.loading}
            title="Refresh workflows list (auto-refreshes every 30s while visible)"
            class="btn-secondary flex items-center gap-2 text-xs"
          >
            <RefreshCw size={15} class="shrink-0" aria-hidden="true" />
            Refresh
          </button>
          <A href="/workflows/new" class="btn-primary hover-lift glow-effect group flex items-center gap-2">
            <Plus size={18} class="shrink-0 transition-transform group-hover:scale-110" aria-hidden="true" />
            New Workflow
          </A>
        </div>
      </div>

      {/* Search */}
      <div class="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="relative w-full sm:max-w-md">
          <Search size={18} class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#5a5a6e]" aria-hidden="true" />
          <input
            onInput={(e) => handleSearch(e.currentTarget.value)}
            class="w-full rounded-xl border border-[#1e1e2e] bg-[#12121a] py-3 pl-10 pr-4 text-base text-white outline-none transition-colors placeholder:text-[#5a5a6e] focus:border-blue-500"
            placeholder="Search workflows..."
          />
        </div>
        <div class="flex items-center gap-3">
          <label class="text-xs text-[#8b8b9e] shrink-0">Sort by:</label>
          <select
            value={sortBy()}
            onChange={(e) => setSortBy(e.currentTarget.value as any)}
            class="rounded-xl border border-[#1e1e2e] bg-[#12121a] px-3 py-2 text-xs text-white focus:border-blue-500 focus:outline-none transition-colors"
          >
            <option value="updated">Recently Updated</option>
            <option value="top">Top Voted</option>
          </select>
          <div class="text-base text-[#8b8b9e]">
            <Show when={!workflows.loading} fallback="Searching...">
              {workflows()?.length || 0} workflow{(workflows()?.length || 0) !== 1 ? "s" : ""}
            </Show>
          </div>
        </div>
      </div>

      {/* Restricted access notice for user / viewer roles */}
      <Show when={noAccess()}>
        <div class="mb-6 rounded-2xl border border-amber-500/30 bg-amber-950/20 p-8 text-center">
          <h3 class="text-lg font-bold text-amber-200 mb-1">Workflows Require Creator or Admin Role</h3>
          <p class="text-sm text-zinc-400">{noAccess()}</p>
        </div>
      </Show>

      {/* Error state with retry */}
      <Show when={error()}>
        <div class="mb-6 p-4 rounded-xl border border-rose-500/40 bg-rose-950/30 text-rose-200 flex items-center justify-between shadow-lg">
          <div class="flex items-center gap-3">
            <AlertTriangle size={22} class="shrink-0 text-rose-400" aria-hidden="true" />
            <div>
              <div class="font-bold text-sm text-white">Database Connection Error</div>
              <div class="text-xs text-rose-300/90 font-mono mt-0.5">{error()}</div>
              <div class="text-[11px] text-[#8b8b9e] mt-1">
                Please check your <code class="text-rose-300">SURREALDB_URL</code> in <code class="text-zinc-300">.env</code>.
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => refetch()}
            class="px-3.5 py-1.5 rounded-lg bg-rose-600/30 hover:bg-rose-600/50 text-rose-100 border border-rose-500/40 text-xs font-semibold transition-colors shrink-0"
          >
            Retry
          </button>
        </div>
      </Show>

      <Show
        when={workflows() && workflows().length > 0}
        fallback={
          <Show when={!error() && !noAccess()}>
            <div class="card flex flex-col items-center justify-center p-16 text-center border-dashed border-[#2a2a3a]">
              <div class="mb-6 rounded-full bg-[#1e1e2e] p-6 text-[#5b5b6e]">
                <Workflow size={48} class="shrink-0" stroke-width={1.5} aria-hidden="true" />
              </div>
              <h3 class="mb-2 text-xl font-bold text-white">
                {searchQuery() ? "No matching workflows" : "No workflows found"}
              </h3>
              <p class="mb-6 max-w-md text-[#8b8b9e]">
                {searchQuery()
                  ? "Try a different search term."
                  : "You haven't created any automated gRPC workflows yet. Start building your first flow!"}
              </p>
              <Show when={!searchQuery()}>
                <A href="/workflows/new" class="btn-primary">Create Your First Workflow</A>
              </Show>
            </div>
          </Show>
        }
      >
        <div class="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
          <For each={sortedWorkflows()}>
            {(workflow: any) => {
              const downstreamVars = createMemo(() => collectWorkflowDownstreamVariables(workflow));
              const defaultsSetCount = createMemo(
                () => downstreamVars().filter((v) => v.hasDefaultValue).length
              );
              const usage = createMemo(() => getWorkflowDashboardUsage(workflow, dashboards() || []));
              const rawWfId = () => {
                const idStr = typeof workflow?.id === "string" ? workflow.id : String(workflow?.id || "");
                return idStr.includes(":") ? idStr.split(":")[1] : idStr;
              };
              const varsTooltip = () =>
                downstreamVars()
                  .map((v) =>
                    v.hasDefaultValue
                      ? `{{ ${v.name} }} = ${Array.isArray(v.defaultValue) ? v.defaultValue.join(", ") : String(v.defaultValue)}`
                      : `{{ ${v.name} }}`
                  )
                  .join("\n");
              return (
                <A href={`/workflows/${rawWfId()}`} class="card group relative flex flex-col justify-between p-6 transition-all duration-300 hover:-translate-y-1 hover:border-blue-500/50 hover:shadow-lg hover:shadow-blue-500/10 overflow-hidden">
                  <div>
                    <div class="mb-4 flex items-center justify-between relative z-10">
                      <div class="flex h-10 w-10 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500/20 to-purple-500/20 text-indigo-400 ring-1 ring-indigo-500/30">
                        <Activity size={20} class="shrink-0" aria-hidden="true" />
                      </div>
                      
                      <div class="flex flex-wrap items-center justify-end gap-1.5">
                        <Show when={downstreamVars().length > 0}>
                          <span
                            class="inline-flex items-center gap-1 rounded-full border border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide text-indigo-200 backdrop-blur-sm"
                            title={varsTooltip()}
                          >
                            <Download size={10} class="shrink-0" aria-hidden="true" />
                            <span>
                              {downstreamVars().length} {downstreamVars().length === 1 ? "Var" : "Vars"}
                              <Show when={defaultsSetCount() > 0}>
                                {" "}· {defaultsSetCount()} Default{defaultsSetCount() === 1 ? "" : "s"}
                              </Show>
                            </span>
                          </span>
                        </Show>

                        <Show when={workflow.webhook?.enabled}>
                          <span
                            class="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 backdrop-blur-sm"
                            title={`Webhook trigger active · Default mode: ${(workflow.webhook?.mode || "async").toUpperCase()} · Auth: ${workflow.webhook?.authMode || "bearer_token"}${workflow.webhook?.triggerCount ? ` · Runs: ${workflow.webhook.triggerCount}` : ""}`}
                          >
                            <Link2 size={10} class="shrink-0" aria-hidden="true" />
                            <span>Webhook</span>
                          </span>
                        </Show>

                        {/* Dashboard configuration counter */}
                        <Show
                          when={usage().count > 0}
                          fallback={
                            <Show
                              when={!workflow.webhook?.enabled}
                              fallback={
                                <span
                                  class="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-950/30 px-2 py-0.5 text-[10px] font-medium text-emerald-200/90 backdrop-blur-sm"
                                  title="Not configured in a dashboard, but actively triggered via Webhook."
                                >
                                  <span>0 Dashboards • Webhook Trigger</span>
                                </span>
                              }
                            >
                              <span
                                class="inline-flex items-center gap-1 rounded-full border border-slate-700/60 bg-slate-800/60 px-2 py-0.5 text-[10px] font-medium text-slate-300 backdrop-blur-sm"
                                title="Not configured in any dashboard or webhook. Can be safely deleted."
                              >
                                <Check size={11} class="shrink-0 text-emerald-400" stroke-width={2.5} aria-hidden="true" />
                                <span>0 Dashboards • Safe to delete</span>
                              </span>
                            </Show>
                          }
                        >
                          <span
                            class="inline-flex items-center gap-1 rounded-full border border-blue-500/40 bg-blue-500/15 px-2 py-0.5 text-[10px] font-semibold text-blue-300 backdrop-blur-sm"
                            title={`Configured in ${usage().count} dashboard(s): ${usage().dashboardNames.join(", ")}`}
                          >
                            <LayoutGrid size={11} class="shrink-0 text-blue-400" aria-hidden="true" />
                            <span>{usage().count} {usage().count === 1 ? "Dashboard" : "Dashboards"}</span>
                          </span>
                        </Show>

                        <VoteControl
                          endpoint={`/api/workflows/${rawWfId()}/vote`}
                          votes={workflow.votes}
                          onChange={(newVotes) => {
                            mutate((prev: any[] | undefined) =>
                              (prev || []).map((w) =>
                                (w.id === workflow.id || rawWfId() === (w.id?.includes(":") ? w.id.split(":")[1] : w.id))
                                  ? { ...w, votes: newVotes }
                                  : w
                              )
                            );
                          }}
                        />

                        <GroupTagPicker
                          tags={workflow.tags || []}
                          endpoint={`/api/workflows/${rawWfId()}`}
                          canEdit={workflow.permissions?.canWrite !== false}
                          onUpdated={(nextTags, nextPerms) => {
                            mutate((prev: any[] | undefined) =>
                              (prev || []).map((w) =>
                                w.id === workflow.id
                                  ? {
                                      ...w,
                                      tags: nextTags,
                                      permissions: nextPerms || w.permissions,
                                    }
                                  : w
                              )
                            );
                          }}
                        />
                        <button
                          type="button"
                          class="text-[#5b5b6e] transition-colors hover:text-blue-400 p-1 rounded hover:bg-blue-500/10"
                          onClick={(e) => cloneWorkflow(workflow.id, workflow.name, e)}
                          disabled={isCloning() === workflow.id}
                          title="Clone Workflow"
                        >
                          <Show
                            when={isCloning() === workflow.id}
                            fallback={<Copy size={17} class="shrink-0" aria-hidden="true" />}
                          >
                            <Loader2 size={16} class="shrink-0 animate-spin text-blue-400" aria-hidden="true" />
                          </Show>
                        </button>
                        <Show when={workflow.permissions?.canDelete !== false}>
                          <button 
                            class="text-[#5b5b6e] transition-colors hover:text-red-400"
                            onClick={(e) => deleteWorkflow(workflow, e)}
                            disabled={isDeleting() === workflow.id}
                            title="Delete Workflow"
                          >
                            <Trash2 size={18} class="shrink-0" aria-hidden="true" />
                          </button>
                        </Show>
                      </div>
                    </div>

                  
                  <h3 class="text-lg font-semibold text-white group-hover:text-blue-400 transition-colors">{workflow.name || "Untitled Workflow"}</h3>
                  <p class="mt-2 text-sm text-[#8b8b9e] line-clamp-2">
                    {workflow.steps?.length || 0} steps connected to {workflow.serverAddress}
                  </p>
                </div>
                
                <div class="mt-6 flex items-center justify-between border-t border-[#1e1e2e] pt-4 text-xs text-[#5b5b6e]">
                  <span>Last updated: {new Date(workflow.updated_at || Date.now()).toISOString().split('T')[0]}</span>
                  <span class="flex items-center gap-1 group-hover:text-white transition-colors">
                    Edit Flow
                    <ArrowRight size={14} class="shrink-0" aria-hidden="true" />
                  </span>
                </div>
              </A>
            )}}
          </For>
        </div>
      </Show>
    </main>
  );
}
