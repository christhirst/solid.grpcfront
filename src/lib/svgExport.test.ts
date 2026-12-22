import { describe, expect, it } from "bun:test";
import {
  SvgCanvas2DContext,
  buildTimelineSvg,
  buildWorkflowGraphSvg,
  escapeXml,
  exportChartJsToSvg,
  sanitizeSvgFilename,
} from "./svgExport";

describe("escapeXml & sanitizeSvgFilename", () => {
  it("escapes XML special characters", () => {
    expect(escapeXml(`<tag attr="a&b">'test'</tag>`)).toBe(
      "&lt;tag attr=&quot;a&amp;b&quot;&gt;&apos;test&apos;&lt;/tag&gt;"
    );
  });

  it("sanitizes filenames and enforces .svg suffix", () => {
    expect(sanitizeSvgFilename("Monthly Revenue (Q4)")).toBe("monthly-revenue-q4.svg");
    expect(sanitizeSvgFilename("my-chart.svg")).toBe("my-chart.svg");
    expect(sanitizeSvgFilename("   ")).toBe("solidflow-export.svg");
  });
});

describe("SvgCanvas2DContext & exportChartJsToSvg", () => {
  it("records vector primitives (rects, paths, circles, gradients, clipPaths, text)", () => {
    const ctx = new SvgCanvas2DContext(400, 240);
    const grad = ctx.createLinearGradient(0, 0, 0, 200);
    grad.addColorStop(0, "#a855f7");
    grad.addColorStop(1, "#3b82f6");

    ctx.save();
    ctx.beginPath();
    ctx.rect(10, 10, 380, 200);
    ctx.clip();

    ctx.fillStyle = grad;
    ctx.fillRect(30, 50, 40, 140);

    ctx.beginPath();
    ctx.moveTo(40, 120);
    ctx.bezierCurveTo(80, 80, 140, 140, 200, 90);
    ctx.strokeStyle = "#22c55e";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Full circle point/pie test splits into two SVG arcs
    ctx.beginPath();
    ctx.arc(200, 90, 12, 0, Math.PI * 2);
    ctx.fillStyle = "#ec4899";
    ctx.fill();

    ctx.font = 'bold 12px "Inter", sans-serif';
    ctx.textAlign = "center";
    ctx.fillText("Q1 <Top>", 50, 40);
    ctx.restore();

    const svg = ctx.toSvgString({ backgroundColor: "#101015", title: "Revenue" });
    expect(svg).toContain("<svg ");
    expect(svg).toContain("<title>Revenue</title>");
    expect(svg).toContain("<linearGradient ");
    expect(svg).toContain("<clipPath ");
    expect(svg).toContain('<rect x="30" y="50" width="40" height="140"');
    expect(svg).toContain("C 80 80, 140 140, 200 90");
    // Two 180-deg A segments for full circle
    expect((svg.match(/A 12 12 0 0 1/g) || []).length).toBe(2);
    expect(svg).toContain("Q1 &lt;Top&gt;");
    expect(svg).toContain('text-anchor="middle"');
  });

  it("swaps and restores all Chart.js contexts around draw()", () => {
    const origCtx = { tag: "realCtx", measureText: () => ({ width: 20 }) } as any;
    const layer = { ctx: origCtx };
    const box = { ctx: origCtx };
    const xScale = { ctx: origCtx };
    const controller = { _ctx: origCtx, ctx: origCtx };
    const legend = { ctx: origCtx };

    let drawCalls = 0;
    const mockChart: any = {
      width: 500,
      height: 260,
      ctx: origCtx,
      _layers: [layer],
      boxes: [box],
      scales: { x: xScale },
      _metasets: [{ controller }],
      legend,
      draw() {
        drawCalls++;
        if (this.ctx !== origCtx) {
          this.ctx.fillStyle = "#6366f1";
          this.ctx.fillRect(20, 20, 60, 120);
          layer.ctx.fillStyle = "#ffffff";
          layer.ctx.fillText("2026", 50, 160);
        }
      },
    };

    const svg = exportChartJsToSvg(mockChart, { title: "Orders" });
    expect(drawCalls).toBe(2); // 1 for SVG recording + 1 clean redraw on origCtx
    expect(svg).toContain('width="500" height="260"');
    expect(svg).toContain('<rect x="20" y="20" width="60" height="120"');
    expect(svg).toContain(">2026</text>");
    // Every original context is restored
    expect(mockChart.ctx).toBe(origCtx);
    expect(layer.ctx).toBe(origCtx);
    expect(box.ctx).toBe(origCtx);
    expect(xScale.ctx).toBe(origCtx);
    expect(controller._ctx).toBe(origCtx);
    expect(controller.ctx).toBe(origCtx);
    expect(legend.ctx).toBe(origCtx);
  });
});

describe("buildTimelineSvg", () => {
  it("generates an SVG timeline with ticks, stems, dots, and event labels", () => {
    const svg = buildTimelineSvg(
      [
        { year: -50, date: "50 BCE", header: "Event A", text: "Ancient event", importance: 4 },
        { year: 2026, date: "2026", header: "Launch & Scale", importance: 5 },
      ],
      { title: "History" }
    );
    expect(svg).toContain("<svg ");
    expect(svg).toContain("<title>History</title>");
    expect(svg).toContain("50 BCE");
    expect(svg).toContain("Event A");
    expect(svg).toContain("Launch &amp; Scale");
    expect(svg).toContain("<circle ");
    expect(svg).toContain("<line ");
  });
});

describe("buildWorkflowGraphSvg", () => {
  it("generates an SVG workflow graph with category cards and Bezier edges", () => {
    const svg = buildWorkflowGraphSvg(
      [
        { id: "n1", stepId: "step_1", type: "rest", category: "source", direction: "read", x: 100, y: 120, subtitle: "GET /items" },
        { id: "n2", stepId: "step_2", type: "chart", category: "target", x: 520, y: 120, subtitle: "Bar Chart" },
      ],
      [{ fromNodeId: "n1", toNodeId: "n2" }],
      { title: "Pipeline" }
    );
    expect(svg).toContain("<svg ");
    expect(svg).toContain("<title>Pipeline</title>");
    expect(svg).toContain("step_1");
    expect(svg).toContain("step_2");
    expect(svg).toContain("SOURCE");
    expect(svg).toContain("TARGET");
    expect(svg).toContain("<path d=\"M ");
    expect(svg).toContain(" C ");
  });

  it("renders loop rings, dry-run badges, inside-loop ribbons, and annotated edge labels", () => {
    const svg = buildWorkflowGraphSvg(
      [
        {
          id: "lp",
          stepId: "lp",
          type: "loop",
          category: "transform",
          x: 0,
          y: 0,
          accentHex: "#f59e0b",
          protocolLabel: "🔁 LOOP · FOR EACH",
        },
        {
          id: "del",
          stepId: "del",
          type: "grpc",
          category: "transform",
          x: 420,
          y: 0,
          accentHex: "#3b82f6",
          protocolLabel: "⚡ gRPC",
          dryRun: true,
          insideLoop: true,
        },
      ],
      [
        {
          fromNodeId: "lp",
          toNodeId: "del",
          color: "#f59e0b",
          label: "🔁 For Each ➔ ⚡ gRPC 🧪",
          dashed: true,
        },
      ],
      { title: "Test Flow" }
    );
    expect(svg).toContain("DRY RUN");
    expect(svg).toContain("Inside Loop");
    expect(svg).toContain("For Each");
    expect(svg).toContain("stroke-dasharray");
  });

  it("renders FORK and JOIN badges with distinct light branch edge colors in exported SVG", () => {
    const svg = buildWorkflowGraphSvg(
      [
        { id: "start", stepId: "start", type: "grpc", category: "source", x: 0, y: 120, isFork: true, forkCount: 2 },
        { id: "db", stepId: "db", type: "database", category: "transform", x: 420, y: 0 },
        { id: "grpc2", stepId: "grpc2", type: "grpc", category: "transform", x: 420, y: 240 },
        { id: "join", stepId: "join", type: "join", category: "transform", x: 840, y: 120, isJoin: true, joinCount: 2 },
      ],
      [
        { fromNodeId: "start", toNodeId: "db", color: "#86efac", label: "⑂ Branch 1 ➔ 🗄️ SurrealDB" },
        { fromNodeId: "start", toNodeId: "grpc2", color: "#7dd3fc", label: "⑂ Branch 2 ➔ ⚡ gRPC" },
        { fromNodeId: "db", toNodeId: "join", color: "#86efac", label: "⑃ Branch 1 ➔ ⑃ Join" },
        { fromNodeId: "grpc2", toNodeId: "join", color: "#7dd3fc", label: "⑃ Branch 2 ➔ ⑃ Join" },
      ],
      { title: "Fork Join Flow" }
    );
    expect(svg).toContain("FORK ×2");
    expect(svg).toContain("JOIN ×2");
    expect(svg).toContain("#86efac");
    expect(svg).toContain("#7dd3fc");
  });

  it("connects bottom-center to top-center anchors when orientation is vertical", () => {
    const svg = buildWorkflowGraphSvg(
      [
        { id: "n1", stepId: "step_1", type: "rest", category: "source", x: 100, y: 100, width: 280, height: 180 },
        { id: "n2", stepId: "step_2", type: "table", category: "target", x: 100, y: 380, width: 280, height: 180 },
      ],
      [{ fromNodeId: "n1", toNodeId: "n2", color: "#86efac" }],
      { title: "Vertical Flow", orientation: "vertical" }
    );
    // Expected offX = 60 - 100 = -40 -> x_center = 100 - 40 + 140 = 200
    // Expected offY = 60 - 100 + 32 = -8 -> y1 = 100 - 8 + 180 = 272, y2 = 380 - 8 = 372
    expect(svg).toContain("M 200 272 C 200 ");
    expect(svg).toContain(", 200 372");
    expect(svg).toContain('<circle cx="200" cy="272"');
    expect(svg).toContain('<circle cx="200" cy="372"');
  });
});
