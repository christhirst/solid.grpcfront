import { onCleanup, For, Show, JSX, createEffect, createMemo } from "solid-js";
import { isServer } from "solid-js/web";
import type { GridStack as GridStackType } from "gridstack";

export function getDefaultWidgetDimensions(widgetType?: string, hasExpandedContent?: boolean) {
  switch (widgetType) {
    case "table":
      return { w: 12, h: 5, minW: 4, minH: 3 };
    case "chart":
      return { w: 6, h: 4, minW: 3, minH: 3 };
    case "form":
      return { w: 6, h: 4, minW: 3, minH: 2 };
    case "survey":
      return { w: 6, h: 6, minW: 4, minH: 4 };
    case "news":
      return { w: 6, h: 3, minW: 3, minH: 2 };
    case "toggle":
      return { w: 3, h: 1, minW: 1, minH: 1 };
    case "infographic":
      return { w: 12, h: 5, minW: 4, minH: 3 };
    case "pipeline":
      return { w: 12, h: 4, minW: 4, minH: 3 };
    case "button":
    default:
      if (hasExpandedContent) {
        return { w: 4, h: 3, minW: 2, minH: 2 };
      }
      return { w: 3, h: 1, minW: 1, minH: 1 };
  }
}

export interface DashboardGridProps {
  buttons: any[];
  isStatic: boolean;
  dashboardId?: string;
  onLayoutChange?: (layout: Array<{ id: string; x: number; y: number; w: number; h: number }>) => void;
  renderWidget: (btn: any) => JSX.Element;
  class?: string;
  /** Static grids only: collapse gaps left by hidden widgets (sequential form flows). */
  compactOnHide?: boolean;
}

export default function DashboardGrid(props: DashboardGridProps) {
  let containerRef!: HTMLDivElement;
  let gridInstance: any = null;
  let initTimer: ReturnType<typeof setTimeout> | undefined;
  let initVersion = 0;

  const initGrid = async (version: number) => {
    if (isServer || !containerRef) return;
    const { GridStack } = await import("gridstack");
    // Props may change while GridStack is loading. Ignore stale initializations.
    if (!containerRef || version !== initVersion) return;
    if (gridInstance) {
      try {
        gridInstance.destroy(false);
      } catch {}
      gridInstance = null;
    }

    gridInstance = GridStack.init(
      {
        column: 12,
        cellHeight: 70,
        margin: 10,
        columnOpts: {
          breakpoints: [
            { w: 640, c: 1 },
            { w: 768, c: 4 },
            { w: 1024, c: 6 },
            { w: Infinity, c: 12 }
          ]
        },
        animate: true,
        float: !(props.isStatic && props.compactOnHide),
        staticGrid: props.isStatic,
        handle: props.isStatic ? undefined : ".grid-stack-drag-handle",
        resizable: {
          handles: props.isStatic ? "" : "all",
        },
      },
      containerRef
    );

    gridInstance.on("resizestop", () => {
      window.dispatchEvent(new Event("resize"));
    });

    if (!props.isStatic && props.onLayoutChange) {
      const handleLayoutChange = () => {
        if (!gridInstance || !props.onLayoutChange) return;
        const current = gridInstance.save(false);
        const mapped = (current || []).map((node: any) => ({
          id: node.id,
          x: node.x,
          y: node.y,
          w: node.w,
          h: node.h,
        }));
        props.onLayoutChange(mapped);
      };

      gridInstance.on("change", handleLayoutChange);
      gridInstance.on("dragstop", handleLayoutChange);
      gridInstance.on("resizestop", handleLayoutChange);
    }
  };

  const idsKey = createMemo(() => (props.buttons || []).map((b) => b.id).join("|"));
  // Static layouts re-init whenever a widget's slot changes (e.g. sequential forms swapping in place).
  // Editable layouts must NOT track positions or dragging would re-init GridStack mid-drag.
  const layoutKey = createMemo(() =>
    props.isStatic
      ? (props.buttons || []).map((b) => `${b.id}@${b.x ?? ""},${b.y ?? ""}`).join("|")
      : ""
  );

  // Initialize once per dashboard/layout mode, after Solid has updated the grid items.
  createEffect(() => {
    const _static = props.isStatic;
    const _dashId = props.dashboardId;
    const _ids = idsKey();
    const _layout = layoutKey();
    const _compact = props.compactOnHide;
    if (isServer || !containerRef) return;

    const version = ++initVersion;
    if (initTimer) clearTimeout(initTimer);
    // Small timeout to allow Solid's DOM reconciliation before GridStack indexes items.
    initTimer = setTimeout(() => {
      initTimer = undefined;
      void initGrid(version);
    }, 20);
  });

  onCleanup(() => {
    ++initVersion;
    if (initTimer) {
      clearTimeout(initTimer);
      initTimer = undefined;
    }
    if (gridInstance) {
      try {
        gridInstance.destroy(false);
      } catch {}
      gridInstance = null;
    }
  });

  return (
    <div class={`grid-stack w-full ${props.class || ""}`} ref={containerRef}>
      <For each={props.buttons || []}>
        {(btn) => {
          const hasExpanded = !!(btn.showOutput || (btn.outputConfig && btn.outputConfig.length > 0) || (btn.formConfig && btn.formConfig.length > 0));
          const dims = getDefaultWidgetDimensions(btn.widgetType, hasExpanded);
          const w = () => (typeof btn.w === "number" ? btn.w : dims.w);
          const h = () => (typeof btn.h === "number" ? btn.h : dims.h);
          const minW = () => {
            if ((btn.widgetType === "button" || !btn.widgetType) && hasExpanded) return 2;
            if (btn.widgetType === "button" || btn.widgetType === "toggle" || !btn.widgetType) return 1;
            return typeof btn.minW === "number" ? Math.min(btn.minW, dims.minW) : dims.minW;
          };
          const minH = () => {
            if ((btn.widgetType === "button" || !btn.widgetType) && hasExpanded) return 2;
            if (btn.widgetType === "button" || btn.widgetType === "toggle" || !btn.widgetType) return 1;
            return typeof btn.minH === "number" ? Math.min(btn.minH, dims.minH) : dims.minH;
          };

          return (
            <div
              class="grid-stack-item"
              gs-id={btn.id}
              gs-x={typeof btn.x === "number" ? btn.x : undefined}
              gs-y={typeof btn.y === "number" ? btn.y : undefined}
              gs-w={w()}
              gs-h={h()}
              gs-min-w={minW()}
              gs-min-h={minH()}
            >
              <div class="grid-stack-item-content">
                <Show when={!props.isStatic}>
                  <div class="grid-stack-drag-handle flex items-center justify-between px-3 py-1.5 bg-[#181824] border-b border-[#2a2a3a] text-xs text-[#8b8b9e] select-none shrink-0">
                    <div class="flex items-center gap-2 font-medium truncate">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-purple-400">
                        <circle cx="9" cy="12" r="1"></circle>
                        <circle cx="9" cy="5" r="1"></circle>
                        <circle cx="9" cy="19" r="1"></circle>
                        <circle cx="15" cy="12" r="1"></circle>
                        <circle cx="15" cy="5" r="1"></circle>
                        <circle cx="15" cy="19" r="1"></circle>
                      </svg>
                      <span class="text-white font-semibold truncate">{btn.label || "Widget"}</span>
                      <span class="text-[10px] text-[#5b5b6e] font-mono shrink-0">
                        ({w()}×{h()})
                      </span>
                    </div>
                    <span class="text-[10px] uppercase font-bold text-purple-400 bg-purple-500/10 border border-purple-500/20 px-2 py-0.5 rounded shrink-0">
                      {btn.widgetType || "button"}
                    </span>
                  </div>
                </Show>

                <div class="p-2 sm:p-2.5 flex-1 flex flex-col justify-center overflow-hidden">
                  {props.renderWidget(btn)}
                </div>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );
}
