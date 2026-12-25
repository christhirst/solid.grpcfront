import { createSignal, Show, onMount, createEffect, onCleanup } from "solid-js";
import { AlertCircle, ChevronLeft, LayoutGrid, Loader2 } from "lucide-solid";
import PublicDashboardView, { loadWorkflowMap } from "~/components/dashboard/PublicDashboardView";
import { dashboardId } from "~/lib/dashboard/boardTypes";
import VoteControl from "~/components/VoteControl";

// ─── Main public dashboard page ───────────────────────────────────────────────

export default function PublicDashboardPage(props: { endpoint: string }) {
  const [dashboard, setDashboard] = createSignal<any>(undefined);
  // Map workflowId -> full workflow object (for last-step detection)
  const [workflowMap, setWorkflowMap] = createSignal<Record<string, any>>({});
  const [session, setSession] = createSignal<any | null>(null);

  onMount(() => {
    fetch("/api/auth/session")
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => setSession(s && Object.keys(s).length > 0 ? s : null))
      .catch(() => setSession(null));
  });

  createEffect(() => {
    const endpoint = props.endpoint;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    setDashboard(undefined);
    setWorkflowMap({});
    fetch(endpoint, { signal: controller.signal }).then(async (res) => {
      const json = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok || !json.success || json.data?.isPublic !== true) { setDashboard(null); return; }
      setDashboard(json.data);
      const workflows = await loadWorkflowMap(json.data.buttons || [], dashboardId(json.data.id || ""));
      if (!controller.signal.aborted) setWorkflowMap(workflows);
    }).catch(() => { if (!controller.signal.aborted) setDashboard(null); });
  });

  createEffect(() => {
    if (dashboard()) document.title = dashboard().name || "Dashboard";
  });

  return (
    <main class="min-h-screen bg-[#050508] p-3 sm:p-6 lg:p-16 pb-24 sm:pb-6 font-sans">
      <Show when={dashboard() === null}>
        <div class="text-center mt-32">
          <AlertCircle size={48} stroke-width={1.5} class="mx-auto mb-4 text-[#8b8b9e]" aria-hidden="true" />
          <h1 class="text-2xl font-bold text-white mb-2">Not Found</h1>
          <p class="text-[#8b8b9e]">This dashboard does not exist or is not public.</p>
        </div>
      </Show>

      <Show when={dashboard() === undefined}>
        <div class="flex items-center justify-center min-h-screen">
          <Loader2 size={32} class="animate-spin text-[#8b8b9e]" aria-hidden="true" />
        </div>
      </Show>

      <Show when={dashboard()}>
        <div class="max-w-7xl 2xl:max-w-[90rem] mx-auto px-4">
          {/* Header */}
          <div class="relative pt-12 pb-8 text-center mb-10">
            <div class="absolute top-0 left-0 w-full h-[2px] bg-gradient-to-r from-transparent via-purple-500 to-transparent opacity-50"></div>
            <div class="flex items-center justify-between mb-4">
              <a href="/library" class="text-sm text-[#8b8b9e] hover:text-white flex items-center gap-1.5 transition-colors">
                <ChevronLeft size={14} class="shrink-0" aria-hidden="true" />
                <span>Dashboard Library</span>
              </a>
              <Show when={session()}>
                <a href={`/dashboards/${dashboardId(dashboard()?.id || "")}`} class="text-sm text-purple-400 hover:text-purple-300 flex items-center gap-1.5 transition-colors">
                  <LayoutGrid size={14} class="shrink-0" aria-hidden="true" />
                  <span>Edit & Arrange</span>
                </a>
              </Show>
            </div>
            <h1 class="text-5xl font-extrabold tracking-tight text-white mb-2">{dashboard().name}</h1>
            <p class="text-sm font-bold tracking-widest text-[#5b5b6e] uppercase mb-4">Public View • Fixed Layout</p>
            <div class="flex items-center justify-center">
              <VoteControl
                size="md"
                endpoint={`/api/dashboards/${dashboardId(dashboard()?.id || "")}/vote`}
                votes={dashboard()?.votes}
                onChange={(newVotes) => {
                  setDashboard((prev: any) => (prev ? { ...prev, votes: newVotes } : prev));
                }}
              />
            </div>
          </div>

          {/* Widgets grid (GridStack fixed layout) */}
          <Show when={(dashboard().buttons || []).length === 0}>
            <div class="text-center py-16 text-[#5b5b6e] text-sm italic">No actions available right now.</div>
          </Show>

          <Show when={(dashboard().buttons || []).length > 0}>
            <PublicDashboardView
              dashboardId={dashboardId(dashboard().id)}
              buttons={dashboard().buttons || []}
              workflowMap={workflowMap()}
            />
          </Show>

          <div class="mt-12 text-center text-[10px] text-[#5b5b6e]">
            Powered by <span class="font-bold font-mono text-purple-400/80">solid.grpcfront</span>
          </div>
        </div>
      </Show>



    </main>
  );
}
