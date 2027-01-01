import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { isServer, Portal } from "solid-js/web";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "lucide-solid";
import { Badge } from "~/components/ui/badge";
import { GroupTagPicker } from "~/components/GroupTagPicker";
import VoteControl from "~/components/VoteControl";
import { dashboardId, type DashboardSummary } from "~/lib/dashboard/boardTypes";
import { publicDashboardPath } from "~/lib/dashboard/publicUrl";
import {
  computeCardMenuPosition,
  type CardMenuPosition,
} from "~/lib/dashboard/cardMenuPosition";
import type { ResourcePermissions } from "~/lib/groupAuth";
import type { VoteSummary } from "~/lib/votes";

export interface DashboardCardMenuProps {
  dashboard: DashboardSummary;
  varStatus: {
    hasVariables: boolean;
    allConfigured: boolean;
    missingVars: string[];
  };
  missingTooltip: string;
  canEdit: boolean;
  canDelete: boolean;
  onOpenEditor: () => void;
  onDelete: (e: Event) => void;
  onVotesChange: (next: VoteSummary) => void;
  onTagsUpdated: (nextTags: string[], permissions?: ResourcePermissions) => void;
}

export function DashboardCardMenu(props: DashboardCardMenuProps) {
  const [open, setOpen] = createSignal(false);
  const [position, setPosition] = createSignal<CardMenuPosition>({
    left: 0,
    top: 0,
    openUp: false,
  });

  let triggerRef: HTMLButtonElement | undefined;
  let panelRef: HTMLDivElement | undefined;

  const isMissingVars = createMemo(
    () => props.varStatus.hasVariables && !props.varStatus.allConfigured
  );

  const updatePosition = () => {
    if (isServer || !triggerRef) return;
    const rect = triggerRef.getBoundingClientRect();
    setPosition(
      computeCardMenuPosition(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      })
    );
  };

  const toggleMenu = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (open()) {
      setOpen(false);
      return;
    }
    updatePosition();
    setOpen(true);
  };

  createEffect(() => {
    if (isServer || !open()) return;

    const handleOutside = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (triggerRef?.contains(target) || panelRef?.contains(target)) return;
      setOpen(false);
    };

    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setOpen(false);
      }
    };

    const handleScrollOrResize = () => updatePosition();

    window.addEventListener("mousedown", handleOutside, true);
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("resize", handleScrollOrResize);

    onCleanup(() => {
      window.removeEventListener("mousedown", handleOutside, true);
      window.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("resize", handleScrollOrResize);
    });
  });

  const panelStyle = () => {
    const pos = position();
    const style: Record<string, string> = {
      position: "fixed",
      left: `${pos.left}px`,
      "z-index": "9990",
    };
    if (pos.openUp && pos.bottom !== undefined) {
      style.bottom = `${pos.bottom}px`;
    } else if (pos.top !== undefined) {
      style.top = `${pos.top}px`;
    }
    return style;
  };

  return (
    <div
      class="inline-flex shrink-0"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        onClick={toggleMenu}
        aria-label="Dashboard options"
        aria-haspopup="menu"
        aria-expanded={open()}
        title={isMissingVars() ? "Dashboard options (Missing variables)" : "Dashboard options"}
        class={`relative inline-flex h-11 w-11 sm:h-8 sm:w-8 items-center justify-center rounded-lg border transition-colors ${
          open()
            ? "border-zinc-600 bg-zinc-800 text-white"
            : "border-zinc-800/80 bg-zinc-900/70 text-zinc-400 hover:border-zinc-700 hover:bg-zinc-800/90 hover:text-white"
        }`}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
        <Show when={isMissingVars()}>
          <span class="absolute top-1.5 right-1.5 flex h-2 w-2" aria-hidden="true">
            <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75" />
            <span class="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
          </span>
        </Show>
      </button>

      <Show when={!isServer && open()}>
        <Portal>
          <div
            ref={panelRef}
            role="menu"
            style={panelStyle()}
            onClick={(e) => e.stopPropagation()}
            class="w-72 max-h-[calc(100vh-16px)] overflow-y-auto rounded-xl border border-zinc-700/90 bg-zinc-950 p-1.5 text-white shadow-2xl ring-1 ring-black/60"
          >
            {/* Section 1: Status & Variables */}
            <div class="px-2 py-1.5 space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-zinc-400">Status</span>
                <Badge variant={props.dashboard.isPublic ? "success" : "secondary"} size="sm">
                  {props.dashboard.isPublic ? "Published" : "Draft"}
                </Badge>
              </div>

              <Show when={props.varStatus.hasVariables}>
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-medium text-zinc-400">Variables</span>
                  <span
                    class={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
                      props.varStatus.allConfigured
                        ? "border-emerald-500/40 bg-emerald-500/20 text-emerald-300"
                        : "border-red-500/50 bg-red-500/25 text-red-200"
                    }`}
                    title={
                      props.varStatus.allConfigured
                        ? "All required workflow input variables are configured on this dashboard"
                        : props.missingTooltip
                    }
                  >
                    <Show
                      when={props.varStatus.allConfigured}
                      fallback={
                        <>
                          <AlertTriangle size={10} class="shrink-0" aria-hidden="true" />
                          <span>
                            Missing {props.varStatus.missingVars.length}{" "}
                            {props.varStatus.missingVars.length === 1 ? "Var" : "Vars"}
                          </span>
                        </>
                      }
                    >
                      <Check size={10} class="shrink-0" aria-hidden="true" />
                      <span>Vars Ready</span>
                    </Show>
                  </span>
                </div>
              </Show>
            </div>

            <div class="my-1 h-px bg-zinc-800/90" role="separator" />

            {/* Section 2: Votes */}
            <div class="px-2 py-1.5 flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-zinc-400">Votes</span>
              <VoteControl
                endpoint={`/api/dashboards/${dashboardId(props.dashboard.id)}/vote`}
                votes={(props.dashboard as any).votes}
                onChange={props.onVotesChange}
              />
            </div>

            <div class="my-1 h-px bg-zinc-800/90" role="separator" />

            {/* Section 3: Visibility & Group Tags */}
            <div class="px-0.5 py-0.5">
              <GroupTagPicker
                inline
                tags={props.dashboard.tags || []}
                endpoint={`/api/dashboards/${dashboardId(props.dashboard.id)}`}
                canEdit={props.canEdit}
                onUpdated={props.onTagsUpdated}
              />
            </div>

            <div class="my-1 h-px bg-zinc-800/90" role="separator" />

            {/* Section 4: Actions */}
            <div class="py-0.5 space-y-0.5">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  props.onOpenEditor();
                }}
                class="flex w-full min-h-[44px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <Pencil size={13} class="shrink-0 text-zinc-400" aria-hidden="true" />
                <span>Open editor</span>
              </button>

              <Show when={props.dashboard.isPublic}>
                <a
                  role="menuitem"
                  href={publicDashboardPath(props.dashboard)}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setOpen(false)}
                  class="flex w-full min-h-[44px] sm:min-h-[34px] items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-blue-300 transition-colors hover:bg-blue-500/10 hover:text-blue-200"
                >
                  <span class="flex items-center gap-2">
                    <ExternalLink size={13} class="shrink-0" aria-hidden="true" />
                    <span>Public View</span>
                  </span>
                </a>
              </Show>

              <Show when={props.canDelete}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={(e) => {
                    setOpen(false);
                    props.onDelete(e);
                  }}
                  class="flex w-full min-h-[44px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-rose-400 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                >
                  <Trash2 size={13} class="shrink-0" aria-hidden="true" />
                  <span>Delete</span>
                </button>
              </Show>
            </div>
          </div>
        </Portal>
      </Show>
    </div>
  );
}

export default DashboardCardMenu;
