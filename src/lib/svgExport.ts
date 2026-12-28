import { isServer } from "solid-js/web";

const XML_ENTITY_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

const XML_ESCAPE_RE = /[&<>"']/g;
const NON_FILENAME_RE = /[^a-z0-9._-]+/g;
const DASH_COLLAPSE_RE = /-+/g;

/** Escapes special XML characters for safe SVG attribute and text serialization. */
export function escapeXml(raw: unknown): string {
  return String(raw ?? "").replace(XML_ESCAPE_RE, (ch) => XML_ENTITY_MAP[ch] || ch);
}

/** Normalizes a widget/chart title into a clean `.svg` filename. */
export function sanitizeSvgFilename(name?: string, fallback = "solidflow-export"): string {
  const base = (name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(NON_FILENAME_RE, "-")
    .replace(DASH_COLLAPSE_RE, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  const clean = base || fallback;
  return clean.endsWith(".svg") ? clean : `${clean}.svg`;
}

/** Triggers a browser download for a serialized SVG string (SSR-safe). */
export function downloadSvgString(svgContent: string, filename?: string): void {
  if (isServer || typeof document === "undefined") return;
  const trimmed = (svgContent || "").trim();
  if (!trimmed) return;
  const fullContent = trimmed.startsWith("<?xml")
    ? trimmed
    : `<?xml version="1.0" encoding="UTF-8"?>\n${trimmed}`;
  const blob = new Blob([fullContent], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = sanitizeSvgFilename(filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function n(val: number): string {
  if (!Number.isFinite(val)) return "0";
  const rounded = Math.round(val * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

// ─── Timeline SVG Builder ─────────────────────────────────────────────────────

const TIMELINE_IMPORTANCE_COLORS: Record<number, string> = {
  1: "#4a5273",
  2: "#2dd4bf",
  3: "#6c63ff",
  4: "#f59e0b",
  5: "#f472b6",
};

export interface TimelineSvgEvent {
  year: number;
  header: string;
  text?: string;
  importance: number;
  date: string;
  link?: string;
}

/** Builds a self-contained vector SVG diagram for `DashTimeline` events. */
export function buildTimelineSvg(
  events: TimelineSvgEvent[],
  options?: {
    title?: string;
    backgroundColor?: string;
    panelColor?: string;
    borderColor?: string;
    textColor?: string;
    mutedColor?: string;
    tickColor?: string;
    hintColor?: string;
  }
): string {
  const bg = options?.backgroundColor || "#0d0f17";
  const panel = options?.panelColor || "#181824";
  const border = options?.borderColor || "#2a2a3a";
  const text = options?.textColor || "#f4f4f5";
  const muted = options?.mutedColor || "#9ca3af";
  const tick = options?.tickColor || "#4b5563";
  const hint = options?.hintColor || "#9ca3af";
  const height = 380;
  const axisY = 190;

  if (!Array.isArray(events) || events.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 ${height}" width="720" height="${height}"><rect width="720" height="${height}" rx="10" fill="${escapeXml(bg)}" /><text x="360" y="${axisY}" text-anchor="middle" fill="${escapeXml(muted)}" font-family="sans-serif" font-size="13">No timeline events</text></svg>`;
  }

  const sorted = [...events].sort((a, b) => a.year - b.year);
  const minY = sorted[0].year;
  const maxY = sorted[sorted.length - 1].year;
  const rawRange = Math.max(1, maxY - minY);
  const desiredSpan = Math.min(2000, Math.max(480, sorted.length * 140));
  const pxPerYear = desiredSpan / rawRange;
  const padX = 160;
  const width = Math.round(Math.min(2400, Math.max(760, desiredSpan + padX * 2)));
  const xForYear = (year: number) => padX + (year - minY) * pxPerYear;

  const interval = rawRange > 2000 ? 500 : rawRange > 500 ? 100 : rawRange > 100 ? 50 : rawRange > 25 ? 10 : Math.max(1, Math.round(rawRange / 6));
  const ticksXml: string[] = [];
  for (let y = Math.floor(minY / interval) * interval; y <= maxY + interval; y += interval) {
    const tx = xForYear(y);
    if (tx < 40 || tx > width - 40) continue;
    const lbl = y < 0 ? `${Math.abs(y)} BCE` : y === 0 ? "0" : `${y} CE`;
    ticksXml.push(
      `<line x1="${n(tx)}" y1="${axisY - 8}" x2="${n(tx)}" y2="${axisY + 2}" stroke="${escapeXml(tick)}" stroke-width="1" />` +
        `<text x="${n(tx)}" y="${axisY + 14}" text-anchor="middle" fill="${escapeXml(hint)}" font-family="sans-serif" font-size="9">${escapeXml(lbl)}</text>`
    );
  }

  const eventsXml = sorted
    .map((ev, i) => {
      const above = i % 2 === 0;
      const x = xForYear(ev.year);
      const color = TIMELINE_IMPORTANCE_COLORS[ev.importance] || "#6c63ff";
      const stemH = Math.min(72, Math.max(26, (ev.importance || 3) * 14 + 12));
      const stemY1 = axisY;
      const stemY2 = above ? axisY - stemH : axisY + stemH;

      const cardW = 148;
      const cardH = ev.text ? 58 : 42;
      const rawCardX = x - cardW / 2;
      const cardX = Math.max(12, Math.min(width - cardW - 12, rawCardX));
      const cardY = above ? stemY2 - cardH - 8 : stemY2 + 8;

      const headerTxt = ev.header.length > 22 ? `${ev.header.slice(0, 21)}…` : ev.header;
      const subTxt = ev.text ? (ev.text.length > 24 ? `${ev.text.slice(0, 23)}…` : ev.text) : "";

      return (
        `<line x1="${n(x)}" y1="${n(stemY1)}" x2="${n(x)}" y2="${n(stemY2)}" stroke="${color}" stroke-width="2" stroke-opacity="0.75" />` +
        `<circle cx="${n(x)}" cy="${n(axisY)}" r="5" fill="${color}" stroke="${escapeXml(bg)}" stroke-width="1.5" />` +
        `<rect x="${n(cardX)}" y="${n(cardY)}" width="${cardW}" height="${cardH}" rx="7" fill="${escapeXml(panel)}" stroke="${escapeXml(border)}" stroke-width="1" />` +
        `<text x="${n(cardX + 8)}" y="${n(cardY + 14)}" fill="${color}" font-family="sans-serif" font-size="9" font-weight="700">${escapeXml(ev.date)}</text>` +
        `<text x="${n(cardX + 8)}" y="${n(cardY + 28)}" fill="${escapeXml(text)}" font-family="sans-serif" font-size="10.5" font-weight="600">${escapeXml(headerTxt)}</text>` +
        (subTxt
          ? `<text x="${n(cardX + 8)}" y="${n(cardY + 44)}" fill="${escapeXml(muted)}" font-family="sans-serif" font-size="9">${escapeXml(subTxt)}</text>`
          : "")
      );
    })
    .join("");

  const titleXml = options?.title
    ? `<title>${escapeXml(options.title)}</title><text x="20" y="26" fill="${escapeXml(text)}" font-family="sans-serif" font-size="13" font-weight="700">${escapeXml(options.title)}</text>`
    : "";

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">` +
    `<defs><linearGradient id="tl_axis_grad" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#6c63ff" stop-opacity="0" /><stop offset="8%" stop-color="#6c63ff" /><stop offset="92%" stop-color="#6c63ff" /><stop offset="100%" stop-color="#6c63ff" stop-opacity="0" /></linearGradient></defs>` +
    `<rect width="${width}" height="${height}" rx="10" fill="${escapeXml(bg)}" stroke="${escapeXml(border)}" />` +
    titleXml +
    `<line x1="20" y1="${axisY}" x2="${width - 20}" y2="${axisY}" stroke="url(#tl_axis_grad)" stroke-width="2" />` +
    ticksXml.join("") +
    eventsXml +
    `</svg>`
  );
}

// ─── Workflow Graph Vector SVG Builder ─────────────────────────────────────────

export interface WorkflowSvgNode {
  id: string;
  stepId: string;
  type: string;
  category: "source" | "transform" | "target";
  direction?: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  subtitle?: string;
  accentHex?: string;
  protocolLabel?: string;
  dryRun?: boolean;
  insideLoop?: boolean;
  isFork?: boolean;
  isJoin?: boolean;
  forkCount?: number;
  joinCount?: number;
  pills?: string[];
}

export interface WorkflowSvgConnection {
  fromNodeId: string;
  toNodeId: string;
  color?: string;
  label?: string;
  dashed?: boolean;
}

const WF_CAT_COLORS: Record<"source" | "transform" | "target", { border: string; badge: string; label: string }> = {
  source: { border: "#3b82f6", badge: "#1e3a8a", label: "SOURCE" },
  transform: { border: "#a855f7", badge: "#581c87", label: "TRANSFORM" },
  target: { border: "#10b981", badge: "#064e3b", label: "TARGET" },
};

/** Builds a vector SVG representation of a Rete workflow node graph and its connections. */
export function buildWorkflowGraphSvg(
  nodes: WorkflowSvgNode[],
  connections: WorkflowSvgConnection[],
  options?: { title?: string; orientation?: "vertical" | "horizontal" }
): string {
  const defaultW = 290;
  const defaultH = 160;
  const pad = 60;
  const isVertical = options?.orientation === "vertical";

  if (!Array.isArray(nodes) || nodes.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450" width="800" height="450"><rect width="800" height="450" rx="12" fill="#09090f" /><text x="400" y="225" text-anchor="middle" fill="#8b8b9e" font-family="sans-serif" font-size="14">Empty Workflow Graph</text></svg>`;
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const nodeMap = new Map<string, WorkflowSvgNode & { w: number; h: number }>();
  for (const node of nodes) {
    const w = node.width ?? defaultW;
    const h = node.height ?? defaultH;
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + w);
    maxY = Math.max(maxY, node.y + h);
    const enriched = { ...node, w, h };
    nodeMap.set(node.id, enriched);
    nodeMap.set(node.stepId, enriched);
  }

  const width = Math.max(640, Math.round(maxX - minX + pad * 2));
  const height = Math.max(360, Math.round(maxY - minY + pad * 2 + (options?.title ? 32 : 0)));
  const offX = pad - minX;
  const offY = pad - minY + (options?.title ? 32 : 0);

  const edgesXml = (connections || [])
    .map((conn) => {
      const src = nodeMap.get(conn.fromNodeId);
      const dst = nodeMap.get(conn.toNodeId);
      if (!src || !dst) return "";
      const x1 = isVertical ? src.x + offX + src.w / 2 : src.x + offX + src.w;
      const y1 = isVertical ? src.y + offY + src.h : src.y + offY + src.h / 2;
      const x2 = isVertical ? dst.x + offX + dst.w / 2 : dst.x + offX;
      const y2 = isVertical ? dst.y + offY : dst.y + offY + dst.h / 2;
      const curveD = isVertical
        ? (() => {
            const dy = Math.max(48, Math.abs(y2 - y1) * 0.48);
            return `M ${n(x1)} ${n(y1)} C ${n(x1)} ${n(y1 + dy)}, ${n(x2)} ${n(y2 - dy)}, ${n(x2)} ${n(y2)}`;
          })()
        : (() => {
            const dx = Math.max(60, Math.abs(x2 - x1) * 0.5);
            return `M ${n(x1)} ${n(y1)} C ${n(x1 + dx)} ${n(y1)}, ${n(x2 - dx)} ${n(y2)}, ${n(x2)} ${n(y2)}`;
          })();
      const stroke = conn.color || "#8b5cf6";
      const dashAttr = conn.dashed ? ' stroke-dasharray="8 5"' : "";
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const labelTxt = conn.label ? (conn.label.length > 26 ? `${conn.label.slice(0, 25)}…` : conn.label) : "";
      const pillW = labelTxt ? Math.max(70, Math.min(185, labelTxt.length * 6.5 + 18)) : 0;
      const labelXml = labelTxt
        ? `<rect x="${n(mx - pillW / 2)}" y="${n(my - 10)}" width="${n(pillW)}" height="20" rx="10" fill="#0e0e18" stroke="${escapeXml(stroke)}" stroke-width="1.2" />` +
          `<text x="${n(mx)}" y="${n(my + 3.5)}" text-anchor="middle" fill="#f8fafc" font-family="sans-serif" font-size="9.5" font-weight="700">${escapeXml(labelTxt)}</text>`
        : "";
      return (
        `<path d="${curveD}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="2.5"${dashAttr} stroke-opacity="0.9" />` +
        `<circle cx="${n(x1)}" cy="${n(y1)}" r="4.5" fill="${escapeXml(stroke)}" stroke="#09090f" stroke-width="1.5" />` +
        `<circle cx="${n(x2)}" cy="${n(y2)}" r="4.5" fill="${escapeXml(stroke)}" stroke="#09090f" stroke-width="1.5" />` +
        labelXml
      );
    })
    .join("");

  const nodesXml = nodes
    .map((node) => {
      const w = node.width ?? defaultW;
      const h = node.height ?? defaultH;
      const x = node.x + offX;
      const y = node.y + offY;
      const palette = WF_CAT_COLORS[node.category] || WF_CAT_COLORS.transform;
      const stroke = node.dryRun ? "#f59e0b" : (node.accentHex || palette.border);
      const dashAttr = node.dryRun ? ' stroke-dasharray="6 4"' : "";
      const sub = node.subtitle ? (node.subtitle.length > 34 ? `${node.subtitle.slice(0, 33)}…` : node.subtitle) : "";
      const dir = node.direction ? ` · ${node.direction.toUpperCase()}` : "";
      const protoLine = node.protocolLabel || ((node.type || "step").toUpperCase() + dir);
      const loopRingXml = node.type === "loop"
        ? `<rect x="${n(x - 4)}" y="${n(y - 4)}" width="${n(w + 8)}" height="${n(h + 8)}" rx="15" fill="none" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="5 4" stroke-opacity="0.55" />`
        : node.type === "join" || node.isJoin
          ? `<rect x="${n(x - 4)}" y="${n(y - 4)}" width="${n(w + 8)}" height="${n(h + 8)}" rx="15" fill="none" stroke="#34d399" stroke-width="1.2" stroke-opacity="0.5" />`
          : "";
      const forkJoinBadgeXml = node.isFork
        ? `<rect x="${n(x + w - 84)}" y="${n(y + h - 26)}" width="72" height="16" rx="4" fill="#064e3b" stroke="#86efac" stroke-width="0.9" />` +
          `<text x="${n(x + w - 48)}" y="${n(y + h - 15)}" text-anchor="middle" fill="#bbf7d0" font-family="sans-serif" font-size="8.5" font-weight="700">FORK ×${node.forkCount || 2}</text>`
        : node.isJoin
          ? `<rect x="${n(x + w - 84)}" y="${n(y + h - 26)}" width="72" height="16" rx="4" fill="#064e3b" stroke="#34d399" stroke-width="0.9" />` +
            `<text x="${n(x + w - 48)}" y="${n(y + h - 15)}" text-anchor="middle" fill="#a7f3d0" font-family="sans-serif" font-size="8.5" font-weight="700">JOIN ×${node.joinCount || 2}</text>`
          : "";
      const dryBadgeXml = node.dryRun
        ? `<rect x="${n(x + w - 84)}" y="${n(y + 44)}" width="72" height="16" rx="4" fill="#78350f" stroke="#f59e0b" stroke-width="0.8" />` +
          `<text x="${n(x + w - 48)}" y="${n(y + 55)}" text-anchor="middle" fill="#fde68a" font-family="sans-serif" font-size="8.5" font-weight="700">DRY RUN</text>`
        : "";
      const insideLoopXml = node.insideLoop
        ? `<text x="${n(x + 14)}" y="${n(y + h - 16)}" fill="#fcd34d" font-family="sans-serif" font-size="9.5" font-weight="600">Inside Loop</text>`
        : "";
      return (
        `<g>` +
        loopRingXml +
        `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="12" fill="#12121a" stroke="${escapeXml(stroke)}" stroke-width="1.8"${dashAttr} />` +
        `<rect x="${n(x + 1)}" y="${n(y + 1)}" width="${n(w - 2)}" height="36" rx="11" fill="#181824" />` +
        `<text x="${n(x + 14)}" y="${n(y + 24)}" fill="#ffffff" font-family="sans-serif" font-size="13" font-weight="700">${escapeXml(node.stepId)}</text>` +
        `<rect x="${n(x + w - 90)}" y="${n(y + 10)}" width="78" height="18" rx="5" fill="${palette.badge}" />` +
        `<text x="${n(x + w - 51)}" y="${n(y + 22)}" text-anchor="middle" fill="#e5e7eb" font-family="sans-serif" font-size="9" font-weight="700">${palette.label}</text>` +
        `<text x="${n(x + 14)}" y="${n(y + 62)}" fill="${escapeXml(stroke)}" font-family="monospace" font-size="11.5" font-weight="700">${escapeXml(protoLine)}</text>` +
        dryBadgeXml +
        (sub ? `<text x="${n(x + 14)}" y="${n(y + 88)}" fill="#9ca3af" font-family="monospace" font-size="11">${escapeXml(sub)}</text>` : "") +
        insideLoopXml +
        forkJoinBadgeXml +
        `</g>`
      );
    })
    .join("");

  const titleXml = options?.title
    ? `<title>${escapeXml(options.title)}</title><text x="24" y="34" fill="#f4f4f5" font-family="sans-serif" font-size="16" font-weight="700">${escapeXml(options.title)}</text>`
    : "";

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">` +
    `<defs><pattern id="wf_grid" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#1f2030" /></pattern></defs>` +
    `<rect width="${width}" height="${height}" rx="12" fill="#09090f" />` +
    `<rect width="${width}" height="${height}" rx="12" fill="url(#wf_grid)" />` +
    titleXml +
    edgesXml +
    nodesXml +
    `</svg>`
  );
}

// ─── DOM <svg> Serializer ─────────────────────────────────────────────────────

/** Clones and serializes an existing browser SVGSVGElement (e.g. AntV Infographic) cleanly. */
export function serializeDomSvgElement(
  svgEl: SVGSVGElement,
  options?: { backgroundColor?: string }
): string {
  if (isServer || typeof document === "undefined" || !svgEl) return "";
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  if (!clone.getAttribute("xmlns")) clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  if (!clone.getAttribute("xmlns:xlink")) clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");

  const rect = typeof svgEl.getBoundingClientRect === "function" ? svgEl.getBoundingClientRect() : null;
  const vb = clone.getAttribute("viewBox");
  const wAttr = clone.getAttribute("width");
  const hAttr = clone.getAttribute("height");
  const w = (rect && rect.width > 0 ? Math.round(rect.width) : parseFloat(wAttr || "800")) || 800;
  const h = (rect && rect.height > 0 ? Math.round(rect.height) : parseFloat(hAttr || "400")) || 400;
  if (!vb) clone.setAttribute("viewBox", `0 0 ${w} ${h}`);
  if (!wAttr || wAttr.includes("%")) clone.setAttribute("width", String(w));
  if (!hAttr || hAttr.includes("%")) clone.setAttribute("height", String(h));

  if (options?.backgroundColor) {
    const bgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    bgRect.setAttribute("width", "100%");
    bgRect.setAttribute("height", "100%");
    bgRect.setAttribute("fill", options.backgroundColor);
    clone.insertBefore(bgRect, clone.firstChild);
  }

  return new XMLSerializer().serializeToString(clone);
}

// ─── ECharts SVG Export Post-Processor ────────────────────────────────────────

export interface FinalizeEChartsSvgOptions {
  /** Solid background color injected behind the chart (skipped when omitted, "transparent", or "none"). */
  backgroundColor?: string;
  /** Optional SVG <title> metadata text. */
  title?: string;
  /** Fallback width (px) when the source SVG lacks numeric width/viewBox attributes. */
  width?: number;
  /** Fallback height (px) when the source SVG lacks numeric height/viewBox attributes. */
  height?: number;
  /** Corner radius (px) for the injected background rect. Defaults to 8. */
  borderRadius?: number;
}

function parseNumericSvgDimension(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
  if (!match) return undefined;
  const val = Number(match[1]);
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

function parseViewBox(raw: string | undefined): [number, number, number, number] | undefined {
  if (!raw) return undefined;
  const parts = raw.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p))) return undefined;
  if (parts[2] <= 0 || parts[3] <= 0) return undefined;
  return [parts[0], parts[1], parts[2], parts[3]];
}

/**
 * Normalizes an SVG string returned by ECharts (`chart.renderToSVGString()`) into a
 * self-contained vector SVG with guaranteed `xmlns`, `viewBox`, optional `<title>`,
 * and optional background `<rect>`. Pure string-based and SSR-safe.
 */
export function finalizeEChartsSvg(
  svgString: string,
  opts?: FinalizeEChartsSvgOptions
): string {
  const trimmed = (svgString || "").trim().replace(/^<\?xml[^>]*\?>\s*/i, "");
  if (!trimmed) return "";

  const openTagMatch = trimmed.match(/<svg\b([^>]*)>/i);
  if (!openTagMatch || openTagMatch.index === undefined) return "";

  let rawAttrs = openTagMatch[1] || "";
  const isSelfClosing = /\/\s*$/.test(rawAttrs);
  if (isSelfClosing) {
    rawAttrs = rawAttrs.replace(/\/\s*$/, "");
  }

  const innerStart = openTagMatch.index + openTagMatch[0].length;
  const inner = isSelfClosing ? "</svg>" : trimmed.slice(innerStart);

  const widthAttrMatch = rawAttrs.match(/\bwidth\s*=\s*["']([^"']*)["']/i);
  const heightAttrMatch = rawAttrs.match(/\bheight\s*=\s*["']([^"']*)["']/i);
  const viewBoxAttrMatch = rawAttrs.match(/\bviewBox\s*=\s*["']([^"']*)["']/i);

  const vb = parseViewBox(viewBoxAttrMatch?.[1]);
  const attrW = parseNumericSvgDimension(widthAttrMatch?.[1]);
  const attrH = parseNumericSvgDimension(heightAttrMatch?.[1]);
  const optW = opts?.width && Number.isFinite(opts.width) && opts.width > 0 ? opts.width : undefined;
  const optH = opts?.height && Number.isFinite(opts.height) && opts.height > 0 ? opts.height : undefined;

  const width = attrW ?? vb?.[2] ?? optW;
  const height = attrH ?? vb?.[3] ?? optH;

  let attrs = rawAttrs.trimEnd();
  if (!/\bxmlns\s*=/i.test(attrs)) {
    attrs += ' xmlns="http://www.w3.org/2000/svg"';
  }
  if (!viewBoxAttrMatch && width && height) {
    attrs += ` viewBox="0 0 ${n(width)} ${n(height)}"`;
  }
  if (width) {
    if (!widthAttrMatch) {
      attrs += ` width="${n(width)}"`;
    } else if (widthAttrMatch[1].includes("%")) {
      attrs = attrs.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${n(width)}"`);
    }
  }
  if (height) {
    if (!heightAttrMatch) {
      attrs += ` height="${n(height)}"`;
    } else if (heightAttrMatch[1].includes("%")) {
      attrs = attrs.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${n(height)}"`);
    }
  }

  const injected: string[] = [];
  const cleanTitle = opts?.title?.trim();
  if (cleanTitle && !/<title\b/i.test(inner)) {
    injected.push(`<title>${escapeXml(cleanTitle)}</title>`);
  }

  const bg = opts?.backgroundColor?.trim();
  if (bg && bg.toLowerCase() !== "transparent" && bg.toLowerCase() !== "none") {
    const rx = opts?.borderRadius === undefined ? 8 : Math.max(0, Number(opts.borderRadius) || 0);
    const rxAttr = rx > 0 ? ` rx="${n(rx)}"` : "";
    if (vb) {
      const originAttr = vb[0] !== 0 || vb[1] !== 0 ? ` x="${n(vb[0])}" y="${n(vb[1])}"` : "";
      injected.push(
        `<rect${originAttr} width="${n(vb[2])}" height="${n(vb[3])}"${rxAttr} fill="${escapeXml(bg)}" />`
      );
    } else if (width && height) {
      injected.push(
        `<rect width="${n(width)}" height="${n(height)}"${rxAttr} fill="${escapeXml(bg)}" />`
      );
    } else {
      injected.push(`<rect width="100%" height="100%"${rxAttr} fill="${escapeXml(bg)}" />`);
    }
  }

  return `<svg${attrs}>${injected.join("")}${inner}`;
}
