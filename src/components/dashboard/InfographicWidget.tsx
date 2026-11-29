import { createEffect, createSignal, onMount, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { downloadSvgString, sanitizeSvgFilename, serializeDomSvgElement } from "~/lib/svgExport";

export interface InfographicWidgetProps {
  syntax?: string;
  data?: any;
  editable?: boolean;
  height?: string;
  title?: string;
}

export default function InfographicWidget(props: InfographicWidgetProps) {
  let containerRef!: HTMLDivElement;
  let instance: any = null;
  let infographicMod: any = null;
  const [hasSvg, setHasSvg] = createSignal(false);

  const getSyntax = () => {
    // Prefer explicit syntax prop; if data is a string, treat it as syntax
    if (props.syntax) return props.syntax;
    if (typeof props.data === "string") return props.data;
    return "";
  };

  onMount(async () => {
    if (isServer) return;
    try {
      const mod = await import("@antv/infographic");
      infographicMod = mod;
      const Infographic = mod.Infographic || (mod as any).default;
      instance = new Infographic({
        container: containerRef,
        width: "100%",
        height: props.height || "400px",
        editable: props.editable || false,
      });
      const syntax = getSyntax();
      if (syntax) {
        instance.render(syntax);
        setHasSvg(Boolean(containerRef?.querySelector("svg")));
      }
    } catch (e) {
      console.error("[InfographicWidget] Failed to load @antv/infographic:", e);
      if (containerRef) {
        containerRef.innerHTML = `<div style="padding:16px;color:#f87171;font-size:12px;border:1px solid rgba(248,113,113,0.2);border-radius:8px;background:rgba(248,113,113,0.05)">Failed to load infographic engine: ${String(e)}</div>`;
      }
    }
  });

  createEffect(() => {
    const syntax = getSyntax();
    if (instance && syntax) {
      try {
        instance.render(syntax);
        setHasSvg(Boolean(containerRef?.querySelector("svg")));
      } catch (e) {
        console.error("[InfographicWidget] Render error:", e);
      }
    }
  });

  const handleExportSvg = async () => {
    if (isServer || !containerRef) return;
    const svgEl = containerRef.querySelector("svg") as SVGSVGElement | null;
    if (!svgEl) return;
    let svgString = "";
    try {
      const mod = infographicMod || (await import("@antv/infographic"));
      if (typeof mod?.exportToSVGString === "function") {
        svgString = await mod.exportToSVGString(svgEl, { removeBackground: false });
      } else if (typeof mod?.exportToSVG === "function") {
        const exportedSvg = await mod.exportToSVG(svgEl, { removeBackground: false });
        if (exportedSvg) {
          svgString = serializeDomSvgElement(exportedSvg);
        }
      }
    } catch (e) {
      console.warn("[InfographicWidget] AntV SVG exporter fallback:", e);
    }
    if (!svgString) {
      svgString = serializeDomSvgElement(svgEl, { backgroundColor: "#0d0f17" });
    }
    if (svgString) {
      downloadSvgString(svgString, sanitizeSvgFilename(props.title || "infographic"));
    }
  };

  return (
    <div
      class="relative w-full rounded-xl border border-[#2a2a3a] bg-[#0d0f17] overflow-hidden"
      style={`min-height:${props.height || "300px"}`}
    >
      <Show when={hasSvg()}>
        <button
          type="button"
          onClick={handleExportSvg}
          class="absolute top-2.5 right-2.5 z-10 px-2 py-1 rounded-lg bg-[#181824]/90 hover:bg-[#252538] text-[#c8c8d8] hover:text-white border border-[#2a2a3a] text-[10px] font-semibold flex items-center gap-1 shadow-md transition-colors"
          title="Export infographic as vector SVG"
          aria-label="Export SVG"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
          <span>SVG</span>
        </button>
      </Show>
      <div ref={containerRef} style="width:100%;min-height:inherit" />
    </div>
  );
}
