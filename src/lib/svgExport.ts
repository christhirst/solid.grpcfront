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
const FULL_CIRCLE_EPS = Math.PI * 2 - 1e-4;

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

type AffineMatrix = [number, number, number, number, number, number];

class SvgCanvasGradient {
  readonly id: string;
  readonly kind: "linear" | "radial";
  readonly coords: number[];
  readonly stops: Array<{ offset: number; color: string }> = [];

  constructor(id: string, kind: "linear" | "radial", coords: number[]) {
    this.id = id;
    this.kind = kind;
    this.coords = coords;
  }

  addColorStop(offset: number, color: string): void {
    const clamped = Math.min(1, Math.max(0, Number(offset) || 0));
    this.stops.push({ offset: clamped, color: String(color) });
  }

  toSvgDef(): string {
    const stopsXml = [...this.stops]
      .sort((a, b) => a.offset - b.offset)
      .map((s) => `<stop offset="${n(s.offset * 100)}%" stop-color="${escapeXml(s.color)}" />`)
      .join("");
    if (this.kind === "linear") {
      const [x0, y0, x1, y1] = this.coords;
      return `<linearGradient id="${this.id}" gradientUnits="userSpaceOnUse" x1="${n(x0)}" y1="${n(y0)}" x2="${n(x1)}" y2="${n(y1)}">${stopsXml}</linearGradient>`;
    }
    const [x0, y0, r0, x1, y1, r1] = this.coords;
    return `<radialGradient id="${this.id}" gradientUnits="userSpaceOnUse" cx="${n(x1)}" cy="${n(y1)}" r="${n(r1)}" fx="${n(x0)}" fy="${n(y0)}" fr="${n(r0)}">${stopsXml}</radialGradient>`;
  }
}

interface DrawState {
  fillStyle: string | SvgCanvasGradient | any;
  strokeStyle: string | SvgCanvasGradient | any;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  miterLimit: number;
  lineDash: number[];
  lineDashOffset: number;
  globalAlpha: number;
  globalCompositeOperation: GlobalCompositeOperation;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  direction: CanvasDirection;
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  matrix: AffineMatrix;
  clipPathId: string | null;
}

function n(val: number): string {
  if (!Number.isFinite(val)) return "0";
  const rounded = Math.round(val * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function multiplyMatrices(m1: AffineMatrix, m2: AffineMatrix): AffineMatrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function formatMatrixAttr(m: AffineMatrix): string {
  if (
    Math.abs(m[0] - 1) < 1e-6 &&
    Math.abs(m[1]) < 1e-6 &&
    Math.abs(m[2]) < 1e-6 &&
    Math.abs(m[3] - 1) < 1e-6 &&
    Math.abs(m[4]) < 1e-6 &&
    Math.abs(m[5]) < 1e-6
  ) {
    return "";
  }
  return ` transform="matrix(${n(m[0])} ${n(m[1])} ${n(m[2])} ${n(m[3])} ${n(m[4])} ${n(m[5])})"`;
}

function mapTextAnchor(align: CanvasTextAlign): string {
  switch (align) {
    case "center":
      return "middle";
    case "right":
    case "end":
      return "end";
    default:
      return "start";
  }
}

function mapDominantBaseline(baseline: CanvasTextBaseline): string {
  switch (baseline) {
    case "top":
    case "hanging":
      return "hanging";
    case "middle":
      return "central";
    case "bottom":
    case "ideographic":
      return "text-after-edge";
    default:
      return "alphabetic";
  }
}

function parseCssFontAttrs(fontStr: string): string {
  const attrs: string[] = [];
  const raw = (fontStr || "12px sans-serif").trim();
  const sizeMatch = raw.match(/(\d+(?:\.\d+)?)(px|pt|em|rem|%)(?:\s*\/\s*[\d.]+(?:px|pt|em|rem|%)?)?\s+(.+)$/i);
  if (sizeMatch) {
    const weightMatch = raw.slice(0, sizeMatch.index).match(/\b(bold|bolder|lighter|[1-9]00)\b/i);
    const styleMatch = raw.slice(0, sizeMatch.index).match(/\b(italic|oblique)\b/i);
    if (styleMatch) attrs.push(`font-style="${escapeXml(styleMatch[1].toLowerCase())}"`);
    if (weightMatch) attrs.push(`font-weight="${escapeXml(weightMatch[1].toLowerCase())}"`);
    attrs.push(`font-size="${escapeXml(sizeMatch[1] + sizeMatch[2])}"`);
    const cleanedFamily = sizeMatch[3].trim().replace(/"/g, "'");
    if (cleanedFamily) attrs.push(`font-family="${escapeXml(cleanedFamily)}"`);
  } else {
    attrs.push(`font-family="${escapeXml(raw.replace(/"/g, "'"))}"`);
  }
  return attrs.join(" ");
}

/**
 * Lightweight CanvasRenderingContext2D recorder that captures Chart.js / geo draw calls
 * as standalone vector SVG primitives (`<path>`, `<rect>`, `<text>`, `<clipPath>`, `<linearGradient>`).
 */
export class SvgCanvas2DContext {
  readonly width: number;
  readonly height: number;
  readonly canvas: any;
  private readonly realCtx: CanvasRenderingContext2D | null;
  private readonly dprNormalization: number;

  private _state: DrawState;
  private _stack: DrawState[] = [];
  private _pathParts: string[] = [];
  private _curX = 0;
  private _curY = 0;
  private _subX = 0;
  private _subY = 0;
  private _hasCur = false;
  private _elements: string[] = [];
  private _defs: string[] = [];
  private _registeredGradIds = new Set<string>();
  private _idCounter = 0;

  constructor(
    width: number,
    height: number,
    options?: {
      realCtx?: CanvasRenderingContext2D | null;
      canvas?: any;
      devicePixelRatio?: number;
    }
  ) {
    this.width = Math.max(1, width || 600);
    this.height = Math.max(1, height || 300);
    this.realCtx = options?.realCtx ?? null;
    this.canvas = options?.canvas ?? {
      width: this.width,
      height: this.height,
      style: { width: `${this.width}px`, height: `${this.height}px` },
      getContext: () => this,
    };
    this.dprNormalization =
      options?.devicePixelRatio && options.devicePixelRatio > 0 ? options.devicePixelRatio : 1;

    this._state = {
      fillStyle: "#000000",
      strokeStyle: "#000000",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      miterLimit: 10,
      lineDash: [],
      lineDashOffset: 0,
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      font: "12px sans-serif",
      textAlign: "start",
      textBaseline: "alphabetic",
      direction: "ltr",
      shadowColor: "rgba(0, 0, 0, 0)",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      matrix: [1, 0, 0, 1, 0, 0],
      clipPathId: null,
    };
  }

  get elementCount(): number {
    return this._elements.length;
  }

  get fillStyle() { return this._state.fillStyle; }
  set fillStyle(v: any) { this._state.fillStyle = v; }

  get strokeStyle() { return this._state.strokeStyle; }
  set strokeStyle(v: any) { this._state.strokeStyle = v; }

  get lineWidth() { return this._state.lineWidth; }
  set lineWidth(v: number) { if (Number.isFinite(v)) this._state.lineWidth = v; }

  get lineCap() { return this._state.lineCap; }
  set lineCap(v: CanvasLineCap) { this._state.lineCap = v; }

  get lineJoin() { return this._state.lineJoin; }
  set lineJoin(v: CanvasLineJoin) { this._state.lineJoin = v; }

  get miterLimit() { return this._state.miterLimit; }
  set miterLimit(v: number) { if (Number.isFinite(v)) this._state.miterLimit = v; }

  get lineDashOffset() { return this._state.lineDashOffset; }
  set lineDashOffset(v: number) { if (Number.isFinite(v)) this._state.lineDashOffset = v; }

  get globalAlpha() { return this._state.globalAlpha; }
  set globalAlpha(v: number) { if (Number.isFinite(v)) this._state.globalAlpha = v; }

  get globalCompositeOperation() { return this._state.globalCompositeOperation; }
  set globalCompositeOperation(v: GlobalCompositeOperation) { this._state.globalCompositeOperation = v; }

  get font() { return this._state.font; }
  set font(v: string) { if (v) this._state.font = v; }

  get textAlign() { return this._state.textAlign; }
  set textAlign(v: CanvasTextAlign) { this._state.textAlign = v; }

  get textBaseline() { return this._state.textBaseline; }
  set textBaseline(v: CanvasTextBaseline) { this._state.textBaseline = v; }

  get direction() { return this._state.direction; }
  set direction(v: CanvasDirection) { this._state.direction = v; }

  get shadowColor() { return this._state.shadowColor; }
  set shadowColor(v: string) { this._state.shadowColor = v; }

  get shadowBlur() { return this._state.shadowBlur; }
  set shadowBlur(v: number) { this._state.shadowBlur = v; }

  get shadowOffsetX() { return this._state.shadowOffsetX; }
  set shadowOffsetX(v: number) { this._state.shadowOffsetX = v; }

  get shadowOffsetY() { return this._state.shadowOffsetY; }
  set shadowOffsetY(v: number) { this._state.shadowOffsetY = v; }

  save(): void {
    this._stack.push({
      ...this._state,
      lineDash: [...this._state.lineDash],
      matrix: [...this._state.matrix] as AffineMatrix,
    });
  }

  restore(): void {
    const popped = this._stack.pop();
    if (popped) this._state = popped;
  }

  getLineDash(): number[] {
    return [...this._state.lineDash];
  }

  setLineDash(segments: number[]): void {
    this._state.lineDash = Array.isArray(segments) ? segments.filter((s) => Number.isFinite(s)) : [];
  }

  translate(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this._state.matrix = multiplyMatrices(this._state.matrix, [1, 0, 0, 1, x, y]);
  }

  scale(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this._state.matrix = multiplyMatrices(this._state.matrix, [x, 0, 0, y, 0, 0]);
  }

  rotate(angle: number): void {
    if (!Number.isFinite(angle)) return;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    this._state.matrix = multiplyMatrices(this._state.matrix, [c, s, -s, c, 0, 0]);
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this._state.matrix = multiplyMatrices(this._state.matrix, [a, b, c, d, e, f]);
  }

  setTransform(aOrMatrix: number | DOMMatrix2DInit, b?: number, c?: number, d?: number, e?: number, f?: number): void {
    let ma: number, mb: number, mc: number, md: number, me: number, mf: number;
    if (typeof aOrMatrix === "object" && aOrMatrix !== null) {
      ma = aOrMatrix.a ?? 1;
      mb = aOrMatrix.b ?? 0;
      mc = aOrMatrix.c ?? 0;
      md = aOrMatrix.d ?? 1;
      me = aOrMatrix.e ?? 0;
      mf = aOrMatrix.f ?? 0;
    } else {
      ma = aOrMatrix;
      mb = b ?? 0;
      mc = c ?? 0;
      md = d ?? 1;
      me = e ?? 0;
      mf = f ?? 0;
    }
    const dpr = this.dprNormalization;
    if (
      dpr !== 1 &&
      Math.abs(ma - dpr) < 1e-3 &&
      Math.abs(md - dpr) < 1e-3 &&
      Math.abs(mb) < 1e-6 &&
      Math.abs(mc) < 1e-6 &&
      Math.abs(me) < 1e-6 &&
      Math.abs(mf) < 1e-6
    ) {
      this._state.matrix = [1, 0, 0, 1, 0, 0];
      return;
    }
    this._state.matrix = [ma, mb, mc, md, me, mf];
  }

  resetTransform(): void {
    this._state.matrix = [1, 0, 0, 1, 0, 0];
  }

  getTransform(): { a: number; b: number; c: number; d: number; e: number; f: number } {
    const [a, b, c, d, e, f] = this._state.matrix;
    return { a, b, c, d, e, f };
  }

  beginPath(): void {
    this._pathParts = [];
    this._hasCur = false;
  }

  closePath(): void {
    if (this._hasCur) {
      this._pathParts.push("Z");
      this._curX = this._subX;
      this._curY = this._subY;
    }
  }

  moveTo(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this._pathParts.push(`M ${n(x)} ${n(y)}`);
    this._curX = x;
    this._curY = y;
    this._subX = x;
    this._subY = y;
    this._hasCur = true;
  }

  lineTo(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!this._hasCur) {
      this.moveTo(x, y);
      return;
    }
    this._pathParts.push(`L ${n(x)} ${n(y)}`);
    this._curX = x;
    this._curY = y;
  }

  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
    if (!this._hasCur) this.moveTo(cp1x, cp1y);
    this._pathParts.push(`C ${n(cp1x)} ${n(cp1y)}, ${n(cp2x)} ${n(cp2y)}, ${n(x)} ${n(y)}`);
    this._curX = x;
    this._curY = y;
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    if (!this._hasCur) this.moveTo(cpx, cpy);
    this._pathParts.push(`Q ${n(cpx)} ${n(cpy)}, ${n(x)} ${n(y)}`);
    this._curX = x;
    this._curY = y;
  }

  rect(x: number, y: number, w: number, h: number): void {
    this._pathParts.push(
      `M ${n(x)} ${n(y)} L ${n(x + w)} ${n(y)} L ${n(x + w)} ${n(y + h)} L ${n(x)} ${n(y + h)} Z`
    );
    this._curX = x;
    this._curY = y;
    this._subX = x;
    this._subY = y;
    this._hasCur = true;
  }

  roundRect(x: number, y: number, w: number, h: number, radii: number | number[] = 0): void {
    const arr = Array.isArray(radii) ? radii : [radii];
    const maxR = Math.min(Math.abs(w) / 2, Math.abs(h) / 2);
    const clampR = (val: number) => Math.max(0, Math.min(maxR, Number(val) || 0));
    let tl = 0, tr = 0, br = 0, bl = 0;
    if (arr.length === 1) {
      tl = tr = br = bl = clampR(arr[0]);
    } else if (arr.length === 2) {
      tl = br = clampR(arr[0]);
      tr = bl = clampR(arr[1]);
    } else if (arr.length === 3) {
      tl = clampR(arr[0]);
      tr = bl = clampR(arr[1]);
      br = clampR(arr[2]);
    } else if (arr.length >= 4) {
      tl = clampR(arr[0]);
      tr = clampR(arr[1]);
      br = clampR(arr[2]);
      bl = clampR(arr[3]);
    }
    if (tl === 0 && tr === 0 && br === 0 && bl === 0) {
      this.rect(x, y, w, h);
      return;
    }
    this.moveTo(x + tl, y);
    this.lineTo(x + w - tr, y);
    if (tr > 0) this._pathParts.push(`A ${n(tr)} ${n(tr)} 0 0 1 ${n(x + w)} ${n(y + tr)}`);
    this.lineTo(x + w, y + h - br);
    if (br > 0) this._pathParts.push(`A ${n(br)} ${n(br)} 0 0 1 ${n(x + w - br)} ${n(y + h)}`);
    this.lineTo(x + bl, y + h);
    if (bl > 0) this._pathParts.push(`A ${n(bl)} ${n(bl)} 0 0 1 ${n(x)} ${n(y + h - bl)}`);
    this.lineTo(x, y + tl);
    if (tl > 0) this._pathParts.push(`A ${n(tl)} ${n(tl)} 0 0 1 ${n(x + tl)} ${n(y)}`);
    this.closePath();
  }

  arc(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false
  ): void {
    this.ellipse(x, y, radius, radius, 0, startAngle, endAngle, counterclockwise);
  }

  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false
  ): void {
    if (radiusX < 0 || radiusY < 0 || !Number.isFinite(radiusX) || !Number.isFinite(radiusY)) return;
    const rx = Math.max(0, radiusX);
    const ry = Math.max(0, radiusY);
    const rotDeg = (rotation * 180) / Math.PI;
    const cosR = Math.cos(rotation);
    const sinR = Math.sin(rotation);

    const pointAt = (ang: number): [number, number] => {
      const lx = rx * Math.cos(ang);
      const ly = ry * Math.sin(ang);
      return [x + lx * cosR - ly * sinR, y + lx * sinR + ly * cosR];
    };

    const [sx, sy] = pointAt(startAngle);
    if (!this._hasCur) {
      this._pathParts.push(`M ${n(sx)} ${n(sy)}`);
      this._subX = sx;
      this._subY = sy;
      this._hasCur = true;
    } else {
      this._pathParts.push(`L ${n(sx)} ${n(sy)}`);
    }

    if (rx === 0 && ry === 0) {
      this._curX = sx;
      this._curY = sy;
      return;
    }

    const rawSpan = endAngle - startAngle;
    const sweepFlag = counterclockwise ? 0 : 1;

    // Split full circles/ellipses into two 180° arcs because identical start/end SVG arc endpoints render nothing.
    if (Math.abs(rawSpan) >= FULL_CIRCLE_EPS) {
      const midAngle = startAngle + (counterclockwise ? -Math.PI : Math.PI);
      const [mx, my] = pointAt(midAngle);
      const [ex, ey] = pointAt(endAngle);
      this._pathParts.push(`A ${n(rx)} ${n(ry)} ${n(rotDeg)} 0 ${sweepFlag} ${n(mx)} ${n(my)}`);
      this._pathParts.push(`A ${n(rx)} ${n(ry)} ${n(rotDeg)} 0 ${sweepFlag} ${n(ex)} ${n(ey)}`);
      this._curX = ex;
      this._curY = ey;
      return;
    }

    let delta = rawSpan;
    if (!counterclockwise) {
      delta = ((delta % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      if (delta === 0 && Math.abs(rawSpan) > 1e-6) delta = Math.PI * 2;
    } else {
      delta = ((delta % (Math.PI * 2)) - Math.PI * 2) % (Math.PI * 2);
      if (delta === 0 && Math.abs(rawSpan) > 1e-6) delta = -Math.PI * 2;
    }

    if (Math.abs(delta) < 1e-6) {
      this._curX = sx;
      this._curY = sy;
      return;
    }

    const largeArcFlag = Math.abs(delta) > Math.PI ? 1 : 0;
    const [ex, ey] = pointAt(endAngle);
    this._pathParts.push(`A ${n(rx)} ${n(ry)} ${n(rotDeg)} ${largeArcFlag} ${sweepFlag} ${n(ex)} ${n(ey)}`);
    this._curX = ex;
    this._curY = ey;
  }

  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
    if (!this._hasCur) {
      this.moveTo(x1, y1);
      return;
    }
    const x0 = this._curX;
    const y0 = this._curY;
    const v1x = x0 - x1;
    const v1y = y0 - y1;
    const v2x = x2 - x1;
    const v2y = y2 - y1;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 === 0 || len2 === 0 || radius <= 0) {
      this.lineTo(x1, y1);
      return;
    }
    const cosAngle = (v1x * v2x + v1y * v2y) / (len1 * len2);
    if (Math.abs(cosAngle) >= 1 - 1e-6) {
      this.lineTo(x1, y1);
      return;
    }
    const tanHalf = Math.tan(Math.acos(Math.max(-1, Math.min(1, cosAngle))) / 2);
    const dist = radius / tanHalf;
    const t1x = x1 + (v1x / len1) * dist;
    const t1y = y1 + (v1y / len1) * dist;
    const t2x = x1 + (v2x / len2) * dist;
    const t2y = y1 + (v2y / len2) * dist;
    this.lineTo(t1x, t1y);
    const cross = v1x * v2y - v1y * v2x;
    const sweepFlag = cross < 0 ? 1 : 0;
    this._pathParts.push(`A ${n(radius)} ${n(radius)} 0 0 ${sweepFlag} ${n(t2x)} ${n(t2y)}`);
    this._curX = t2x;
    this._curY = t2y;
  }

  private resolvePaint(style: any): string {
    if (style instanceof SvgCanvasGradient) {
      if (!this._registeredGradIds.has(style.id)) {
        this._registeredGradIds.add(style.id);
        this._defs.push(style.toSvgDef());
      }
      return `url(#${style.id})`;
    }
    if (typeof style === "string" && style.trim()) return style;
    return "none";
  }

  private commonAttrs(): string {
    const parts: string[] = [];
    if (this._state.globalAlpha < 1) {
      parts.push(`opacity="${n(Math.max(0, this._state.globalAlpha))}"`);
    }
    if (this._state.clipPathId) {
      parts.push(`clip-path="url(#${this._state.clipPathId})"`);
    }
    const tf = formatMatrixAttr(this._state.matrix);
    if (tf) parts.push(tf.trim());
    return parts.length ? " " + parts.join(" ") : "";
  }

  private strokeAttrs(): string {
    const paint = this.resolvePaint(this._state.strokeStyle);
    const parts: string[] = [
      `stroke="${escapeXml(paint)}"`,
      `stroke-width="${n(this._state.lineWidth)}"`,
      `stroke-linecap="${this._state.lineCap}"`,
      `stroke-linejoin="${this._state.lineJoin}"`,
    ];
    if (this._state.lineJoin === "miter" && this._state.miterLimit !== 10) {
      parts.push(`stroke-miterlimit="${n(this._state.miterLimit)}"`);
    }
    if (this._state.lineDash.length > 0) {
      parts.push(`stroke-dasharray="${this._state.lineDash.map(n).join(",")}"`);
      if (this._state.lineDashOffset !== 0) {
        parts.push(`stroke-dashoffset="${n(this._state.lineDashOffset)}"`);
      }
    }
    return parts.join(" ");
  }

  fill(fillRule?: CanvasFillRule): void {
    if (this._pathParts.length === 0) return;
    const fill = this.resolvePaint(this._state.fillStyle);
    if (fill === "none" || fill === "transparent") return;
    const ruleAttr = fillRule === "evenodd" ? ` fill-rule="evenodd"` : "";
    this._elements.push(
      `<path d="${this._pathParts.join(" ")}" fill="${escapeXml(fill)}" stroke="none"${ruleAttr}${this.commonAttrs()} />`
    );
  }

  stroke(): void {
    if (this._pathParts.length === 0) return;
    const paint = this.resolvePaint(this._state.strokeStyle);
    if (paint === "none" || paint === "transparent" || this._state.lineWidth <= 0) return;
    this._elements.push(
      `<path d="${this._pathParts.join(" ")}" fill="none" ${this.strokeAttrs()}${this.commonAttrs()} />`
    );
  }

  clip(): void {
    if (this._pathParts.length === 0) return;
    const id = `sf_clip_${++this._idCounter}`;
    const tf = formatMatrixAttr(this._state.matrix);
    this._defs.push(`<clipPath id="${id}"><path d="${this._pathParts.join(" ")}"${tf} /></clipPath>`);
    this._state.clipPathId = id;
  }

  clearRect(_x: number, _y: number, _w: number, _h: number): void {
    // Intentionally preserve SVG background and earlier layers when Chart.js calls clearCanvas().
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const fill = this.resolvePaint(this._state.fillStyle);
    if (fill === "none" || fill === "transparent" || w === 0 || h === 0) return;
    const rx = w < 0 ? x + w : x;
    const ry = h < 0 ? y + h : y;
    const rw = Math.abs(w);
    const rh = Math.abs(h);
    this._elements.push(
      `<rect x="${n(rx)}" y="${n(ry)}" width="${n(rw)}" height="${n(rh)}" fill="${escapeXml(fill)}" stroke="none"${this.commonAttrs()} />`
    );
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    const paint = this.resolvePaint(this._state.strokeStyle);
    if (paint === "none" || paint === "transparent" || this._state.lineWidth <= 0) return;
    const rx = w < 0 ? x + w : x;
    const ry = h < 0 ? y + h : y;
    const rw = Math.abs(w);
    const rh = Math.abs(h);
    this._elements.push(
      `<rect x="${n(rx)}" y="${n(ry)}" width="${n(rw)}" height="${n(rh)}" fill="none" ${this.strokeAttrs()}${this.commonAttrs()} />`
    );
  }

  fillText(text: string, x: number, y: number): void {
    if (text === undefined || text === null || text === "") return;
    const fill = this.resolvePaint(this._state.fillStyle);
    if (fill === "none" || fill === "transparent") return;
    this._elements.push(
      `<text x="${n(x)}" y="${n(y)}" fill="${escapeXml(fill)}" text-anchor="${mapTextAnchor(this._state.textAlign)}" dominant-baseline="${mapDominantBaseline(this._state.textBaseline)}" ${parseCssFontAttrs(this._state.font)}${this.commonAttrs()}>${escapeXml(text)}</text>`
    );
  }

  strokeText(text: string, x: number, y: number): void {
    if (text === undefined || text === null || text === "") return;
    this._elements.push(
      `<text x="${n(x)}" y="${n(y)}" fill="none" ${this.strokeAttrs()} text-anchor="${mapTextAnchor(this._state.textAlign)}" dominant-baseline="${mapDominantBaseline(this._state.textBaseline)}" ${parseCssFontAttrs(this._state.font)}${this.commonAttrs()}>${escapeXml(text)}</text>`
    );
  }

  measureText(text: string): TextMetrics {
    if (this.realCtx && typeof this.realCtx.measureText === "function") {
      try {
        this.realCtx.save?.();
        this.realCtx.font = this._state.font;
        const metrics = this.realCtx.measureText(text);
        this.realCtx.restore?.();
        return metrics;
      } catch {
        // fall through to approximation
      }
    }
    const fontMatch = this._state.font.match(/(\d+(?:\.\d+)?)px/i);
    const size = fontMatch ? parseFloat(fontMatch[1]) : 12;
    const width = String(text ?? "").length * size * 0.56;
    return {
      width,
      actualBoundingBoxAscent: size * 0.8,
      actualBoundingBoxDescent: size * 0.2,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: width,
      fontBoundingBoxAscent: size * 0.85,
      fontBoundingBoxDescent: size * 0.2,
    } as TextMetrics;
  }

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): SvgCanvasGradient {
    return new SvgCanvasGradient(`sf_grad_${++this._idCounter}`, "linear", [x0, y0, x1, y1]);
  }

  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): SvgCanvasGradient {
    return new SvgCanvasGradient(`sf_grad_${++this._idCounter}`, "radial", [x0, y0, r0, x1, y1, r1]);
  }

  createPattern(_image: any, _repetition: string | null): string {
    return typeof this._state.fillStyle === "string" ? this._state.fillStyle : "#6366f1";
  }

  drawImage(img: any, dx: number, dy: number, dw?: number, dh?: number, _dx2?: number, _dy2?: number, _dw2?: number, _dh2?: number): void {
    try {
      if (img && typeof img.toDataURL === "function") {
        const href = img.toDataURL("image/png");
        const w = dw ?? img.width ?? this.width;
        const h = dh ?? img.height ?? this.height;
        this._elements.push(
          `<image href="${escapeXml(href)}" x="${n(dx)}" y="${n(dy)}" width="${n(w)}" height="${n(h)}"${this.commonAttrs()} />`
        );
      }
    } catch {
      // Ignore tainted canvas
    }
  }

  toSvgString(options?: { backgroundColor?: string; title?: string }): string {
    const bg = options?.backgroundColor ?? "#101015";
    const defsXml = this._defs.length ? `<defs>${this._defs.join("")}</defs>` : "";
    const titleXml = options?.title ? `<title>${escapeXml(options.title)}</title>` : "";
    const bgRect =
      bg && bg !== "transparent"
        ? `<rect width="${n(this.width)}" height="${n(this.height)}" rx="8" fill="${escapeXml(bg)}" />`
        : "";
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${n(this.width)} ${n(this.height)}" width="${n(this.width)}" height="${n(this.height)}">${titleXml}${defsXml}${bgRect}${this._elements.join("")}</svg>`;
  }
}

/**
 * Exports a live Chart.js instance (standard, multi-series, or choropleth) to a vector SVG
 * by temporarily attaching a recording `SvgCanvas2DContext` and re-invoking `chart.draw()`.
 */
export function exportChartJsToSvg(
  chart: any,
  options?: { backgroundColor?: string; title?: string }
): string {
  if (!chart) return "";
  const width = Number(chart.width) || Number(chart.canvas?.clientWidth) || 600;
  const height = Number(chart.height) || Number(chart.canvas?.clientHeight) || 300;
  const bg = options?.backgroundColor ?? "#101015";
  const origCtx = chart.ctx ?? null;

  const svgCtx = new SvgCanvas2DContext(width, height, {
    realCtx: origCtx,
    canvas: chart.canvas,
    devicePixelRatio: chart.currentDevicePixelRatio || 1,
  });

  // Track every sub-object holding a ctx reference in Chart.js v4 so we restore cleanly.
  const swapped: Array<{ target: any; key: string; prev: any }> = [];
  const swapCtx = (target: any, key = "ctx") => {
    if (target && typeof target === "object" && key in target) {
      swapped.push({ target, key, prev: target[key] });
      target[key] = svgCtx;
    }
  };

  try {
    swapCtx(chart, "ctx");
    if (Array.isArray(chart._layers)) {
      for (const layer of chart._layers) swapCtx(layer, "ctx");
    }
    if (Array.isArray(chart.boxes)) {
      for (const box of chart.boxes) swapCtx(box, "ctx");
    }
    if (chart.scales && typeof chart.scales === "object") {
      for (const scale of Object.values(chart.scales)) swapCtx(scale, "ctx");
    }
    if (Array.isArray(chart._metasets)) {
      for (const meta of chart._metasets) {
        swapCtx(meta?.controller, "_ctx");
        swapCtx(meta?.controller, "ctx");
      }
    }
    swapCtx(chart.legend, "ctx");
    swapCtx(chart.titleBlock, "ctx");
    swapCtx(chart.tooltip, "ctx");

    if (typeof chart.draw === "function") {
      chart.draw();
    }

    if (svgCtx.elementCount > 0) {
      return svgCtx.toSvgString({ backgroundColor: bg, title: options?.title });
    }
  } catch {
    // Fall back to raster-in-SVG below if draw fails on mock/unusual plugin
  } finally {
    for (let i = swapped.length - 1; i >= 0; i--) {
      const { target, key, prev } = swapped[i];
      target[key] = prev;
    }
    try {
      if (origCtx && typeof chart.draw === "function") chart.draw();
    } catch {
      // Ignore redraw error in test mocks
    }
  }

  // Fallback: embed canvas bitmap inside a valid SVG container if no vector ops were recorded
  try {
    if (chart.canvas && typeof chart.canvas.toDataURL === "function") {
      const pngUrl = chart.canvas.toDataURL("image/png");
      const titleXml = options?.title ? `<title>${escapeXml(options.title)}</title>` : "";
      return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${n(width)} ${n(height)}" width="${n(width)}" height="${n(height)}">${titleXml}<rect width="${n(width)}" height="${n(height)}" rx="8" fill="${escapeXml(bg)}" /><image href="${escapeXml(pngUrl)}" width="${n(width)}" height="${n(height)}" /></svg>`;
    }
  } catch {
    // Ignore
  }

  return svgCtx.toSvgString({ backgroundColor: bg, title: options?.title });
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
