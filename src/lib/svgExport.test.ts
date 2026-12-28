import { describe, expect, it } from "bun:test";
import {
  buildTimelineSvg,
  buildWorkflowGraphSvg,
  escapeXml,
  finalizeEChartsSvg,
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

describe("finalizeEChartsSvg", () => {
  it("injects background rect and escaped title into ECharts SVG output", () => {
    const raw = `<svg width="640" height="320" xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="0 0 640 320"><rect width="640" height="320" x="0" y="0" fill="none"></rect><g><path d="M0 0 L10 10" /></g></svg>`;
    const out = finalizeEChartsSvg(raw, {
      backgroundColor: "#101015",
      title: "Latency & Errors <p99>",
    });

    expect(out.startsWith("<svg ")).toBe(true);
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain('viewBox="0 0 640 320"');
    expect(out).toContain("<title>Latency &amp; Errors &lt;p99&gt;</title>");
    expect(out).toContain('<rect width="640" height="320" rx="8" fill="#101015" />');
    // Background rect precedes ECharts content
    expect(out.indexOf('fill="#101015"')).toBeLessThan(out.indexOf("<g>"));
  });

  it("fills missing xmlns, viewBox, and numeric dimensions from fallback options", () => {
    const raw = `<?xml version="1.0" encoding="UTF-8"?>\n<svg width="100%" height="100%"><g id="chart" /></svg>`;
    const out = finalizeEChartsSvg(raw, {
      width: 800,
      height: 450,
      backgroundColor: "#f8fafc",
      borderRadius: 0,
    });

    expect(out).not.toContain("<?xml");
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain('viewBox="0 0 800 450"');
    expect(out).toContain('width="800"');
    expect(out).toContain('height="450"');
    expect(out).toContain('<rect width="800" height="450" fill="#f8fafc" />');
  });

  it("skips background rect for transparent/none and avoids duplicating existing title", () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><title>Existing</title><g /></svg>`;
    const out = finalizeEChartsSvg(raw, {
      backgroundColor: "transparent",
      title: "Override",
    });

    expect(out).toContain('viewBox="0 0 300 200"');
    expect(out).not.toContain("<rect ");
    expect((out.match(/<title>/g) || []).length).toBe(1);
    expect(out).toContain("<title>Existing</title>");
  });

  it("handles self-closing svg tags and returns empty string for non-svg input", () => {
    expect(finalizeEChartsSvg("")).toBe("");
    expect(finalizeEChartsSvg("<div>not svg</div>")).toBe("");

    const out = finalizeEChartsSvg('<svg width="200" height="100" />', {
      backgroundColor: "#0a0a0f",
    });
    expect(out).toBe(
      '<svg width="200" height="100" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" rx="8" fill="#0a0a0f" /></svg>'
    );
  });
});
