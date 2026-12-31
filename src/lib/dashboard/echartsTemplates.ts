/**
 * Curated pure-JSON Apache ECharts 6 starter templates for the Dashboard & Workflow
 * ECharts Option Editor. Every template must render cleanly in `echarts@6.1.0`
 * (canvas + SSR SVG) with zero JavaScript callbacks.
 */

export interface EChartsTemplateItem {
  id: string;
  name: string;
  category: "ECharts 6" | "Composite" | "Statistical" | "Hierarchy" | "Flow" | "Live";
  description: string;
  option: Record<string, any>;
}

const MBTI_TYPES = [
  "ENFJ",
  "ENFP",
  "ENTJ",
  "ENTP",
  "ESFJ",
  "ESFP",
  "ESTJ",
  "ESTP",
  "INFJ",
  "INFP",
  "INTJ",
  "INTP",
  "ISFJ",
  "ISFP",
  "ISTJ",
  "ISTP",
];

// Deterministic compact 16x16 compatibility score matrix (1..5)
const MBTI_DATA: [string, string, number][] = MBTI_TYPES.flatMap((x, xi) =>
  MBTI_TYPES.map((y, yi) => {
    const shared =
      (x[0] === y[0] ? 1 : 0) +
      (x[1] === y[1] ? 1 : 0) +
      (x[2] === y[2] ? 1 : 0) +
      (x[3] === y[3] ? 1 : 0);
    // Highlight classic N-complement pairs & balanced matches
    const score =
      x[1] === y[1]
        ? Math.min(5, Math.max(1, 5 - Math.abs(shared - 2) - ((xi + yi) % 2 === 0 ? 0 : 1)))
        : Math.max(1, shared === 0 ? 3 : 2 + (shared % 2));
    return [x, y, score] as [string, string, number];
  })
);

export const ECHARTS_TEMPLATES: EChartsTemplateItem[] = [
  {
    id: "matrix-mbti",
    name: "Matrix (MBTI Compatibility)",
    category: "ECharts 6",
    description: "ECharts 6 matrix coordinate system with color-coded compatibility grid.",
    option: {
      title: {
        text: "MBTI Compatibility Matrix",
        subtext: "ECharts 6 Matrix Coordinate System",
        left: "center",
        top: 6,
      },
      tooltip: {
        trigger: "item",
        formatter: "{@[0]} + {@[1]}: Score {@[2]}/5",
      },
      visualMap: {
        type: "piecewise",
        orient: "horizontal",
        left: "center",
        bottom: 4,
        pieces: [
          { value: 5, label: "Ideal", color: "#22c55e" },
          { value: 4, label: "Great", color: "#3b82f6" },
          { value: 3, label: "Good", color: "#a855f7" },
          { value: 2, label: "Work", color: "#f59e0b" },
          { value: 1, label: "Low", color: "#ef4444" },
        ],
      },
      matrix: {
        top: 56,
        bottom: 44,
        left: 20,
        right: 20,
        x: {
          data: MBTI_TYPES,
          label: { fontSize: 10 },
        },
        y: {
          data: MBTI_TYPES,
          label: { fontSize: 10 },
        },
        corner: {
          data: [{ coord: [-1, -1], value: "MBTI" }],
        },
      },
      series: [
        {
          type: "scatter",
          coordinateSystem: "matrix",
          symbol: "roundRect",
          symbolSize: 16,
          data: MBTI_DATA,
          encode: { x: 0, y: 1, value: 2 },
        },
      ],
    },
  },
  {
    id: "watermark-composite",
    name: "Watermark Composite",
    category: "Composite",
    description: "Multi-grid bars + pies + titles with declarative tiled watermark.",
    option: {
      watermark: {
        text: "SolidFlow",
        opacity: 0.14,
        fontSize: 18,
        rotate: -25,
      },
      tooltip: {},
      title: [
        {
          text: "Component Breakdown",
          subtext: "Total 1,420",
          left: "26%",
          top: 8,
          textAlign: "center",
        },
        {
          text: "Core Builders",
          left: "75%",
          top: 8,
          textAlign: "center",
        },
        {
          text: "Themes",
          left: "75%",
          top: "52%",
          textAlign: "center",
        },
      ],
      grid: [
        { top: 56, width: "44%", bottom: "54%", left: 80, containLabel: true },
        { top: "56%", width: "44%", bottom: 24, left: 80, containLabel: true },
      ],
      xAxis: [
        { type: "value", max: 600, gridIndex: 0 },
        { type: "value", max: 600, gridIndex: 1 },
      ],
      yAxis: [
        {
          type: "category",
          gridIndex: 0,
          data: ["Matrix", "Watermark", "Sankey", "Heatmap", "Bar"],
        },
        {
          type: "category",
          gridIndex: 1,
          data: ["Radar", "Gauge", "Treemap", "Graph"],
        },
      ],
      series: [
        {
          name: "Primary",
          type: "bar",
          stack: "chart",
          xAxisIndex: 0,
          yAxisIndex: 0,
          data: [320, 260, 410, 380, 520],
          label: { show: true, position: "right" },
        },
        {
          name: "Secondary",
          type: "bar",
          stack: "component",
          xAxisIndex: 1,
          yAxisIndex: 1,
          data: [290, 340, 240, 420],
          label: { show: true, position: "right" },
        },
        {
          name: "Builders",
          type: "pie",
          radius: [0, "26%"],
          center: ["75%", "30%"],
          data: [
            { name: "Dashboard", value: 460 },
            { name: "Workflow", value: 320 },
            { name: "AI Agent", value: 640 },
          ],
        },
        {
          name: "Themes",
          type: "pie",
          radius: [0, "26%"],
          center: ["75%", "76%"],
          data: [
            { name: "Dark", value: 820 },
            { name: "Light", value: 360 },
            { name: "Custom", value: 240 },
          ],
        },
      ],
    },
  },
  {
    id: "spreadsheet-matrix",
    name: "Spreadsheet Matrix Table",
    category: "ECharts 6",
    description: "Structured matrix cell table inspired by ECharts 6 spreadsheet layouts.",
    option: {
      title: { text: "Regional Revenue Matrix", left: "center", top: 6 },
      tooltip: { trigger: "item" },
      matrix: {
        top: 48,
        left: 20,
        right: 20,
        bottom: 20,
        x: { data: ["Q1", "Q2", "Q3", "Q4"] },
        y: { data: ["North", "South", "East", "West"] },
        corner: { data: [{ coord: [-1, -1], value: "Region" }] },
        body: {
          data: [
            { coord: [0, 0], value: "120k" },
            { coord: [1, 0], value: "180k" },
            { coord: [2, 0], value: "150k" },
            { coord: [3, 0], value: "210k" },
            { coord: [0, 1], value: "95k" },
            { coord: [1, 1], value: "140k" },
            { coord: [2, 1], value: "210k" },
            { coord: [3, 1], value: "185k" },
            { coord: [0, 2], value: "150k" },
            { coord: [1, 2], value: "165k" },
            { coord: [2, 2], value: "140k" },
            { coord: [3, 2], value: "230k" },
            { coord: [0, 3], value: "160k" },
            { coord: [1, 3], value: "130k" },
            { coord: [2, 3], value: "195k" },
            { coord: [3, 3], value: "175k" },
          ],
        },
      },
    },
  },
  {
    id: "heatmap",
    name: "2D Heatmap",
    category: "Statistical",
    description: "Activity intensity grid with continuous visualMap legend.",
    option: {
      title: { text: "Weekly Activity Heatmap", left: "center" },
      tooltip: { position: "top" },
      grid: { top: 44, left: 64, right: 24, bottom: 56 },
      xAxis: { type: "category", data: ["Mon", "Tue", "Wed", "Thu", "Fri"] },
      yAxis: { type: "category", data: ["Morning", "Noon", "Evening"] },
      visualMap: {
        min: 0,
        max: 100,
        orient: "horizontal",
        left: "center",
        bottom: 4,
        inRange: { color: ["#1e1b4b", "#6366f1", "#ec4899", "#f43f5e"] },
      },
      series: [
        {
          type: "heatmap",
          data: [
            [0, 0, 25], [1, 0, 48], [2, 0, 62], [3, 0, 55], [4, 0, 40],
            [0, 1, 70], [1, 1, 88], [2, 1, 95], [3, 1, 76], [4, 1, 64],
            [0, 2, 32], [1, 2, 50], [2, 2, 44], [3, 2, 68], [4, 2, 82],
          ],
          label: { show: true },
        },
      ],
    },
  },
  {
    id: "sankey",
    name: "Sankey Flow",
    category: "Flow",
    description: "Weighted flow diagram connecting source nodes to targets.",
    option: {
      title: { text: "Budget Flow (Sankey)", left: "center" },
      tooltip: { trigger: "item", triggerOn: "mousemove" },
      series: [
        {
          type: "sankey",
          top: 44,
          bottom: 20,
          emphasis: { focus: "adjacency" },
          data: [
            { name: "Revenue" },
            { name: "Grants" },
            { name: "R&D" },
            { name: "Operations" },
            { name: "Marketing" },
          ],
          links: [
            { source: "Revenue", target: "R&D", value: 45 },
            { source: "Revenue", target: "Operations", value: 35 },
            { source: "Revenue", target: "Marketing", value: 20 },
            { source: "Grants", target: "R&D", value: 25 },
            { source: "Grants", target: "Operations", value: 10 },
          ],
        },
      ],
    },
  },
  {
    id: "radar",
    name: "Multi-Axis Radar",
    category: "Statistical",
    description: "Compare multiple profiles across shared normalized axes.",
    option: {
      title: { text: "Capability Comparison", left: "center" },
      legend: { bottom: 0 },
      radar: {
        indicator: [
          { name: "Speed", max: 100 },
          { name: "Reliability", max: 100 },
          { name: "Scale", max: 100 },
          { name: "Security", max: 100 },
          { name: "UX", max: 100 },
        ],
        radius: "58%",
      },
      series: [
        {
          type: "radar",
          data: [
            { name: "Current", value: [82, 91, 78, 95, 86] },
            { name: "Target", value: [95, 98, 92, 99, 94] },
          ],
        },
      ],
    },
  },
  {
    id: "gauge",
    name: "KPI Gauge",
    category: "Statistical",
    description: "Single metric dial with formatted percentage readout.",
    option: {
      title: { text: "System Health Score", left: "center" },
      series: [
        {
          type: "gauge",
          startAngle: 200,
          endAngle: -20,
          progress: { show: true, width: 14 },
          axisLine: { lineStyle: { width: 14 } },
          detail: { valueAnimation: true, formatter: "{value}%", fontSize: 24 },
          data: [{ value: 84, name: "Health" }],
        },
      ],
    },
  },
  {
    id: "treemap",
    name: "Treemap",
    category: "Hierarchy",
    description: "Nested proportional area breakdown of hierarchical data.",
    option: {
      title: { text: "Resource Allocation", left: "center" },
      tooltip: {},
      series: [
        {
          type: "treemap",
          top: 40,
          bottom: 12,
          data: [
            {
              name: "Infrastructure",
              value: 60,
              children: [
                { name: "Compute", value: 35 },
                { name: "Storage", value: 15 },
                { name: "Network", value: 10 },
              ],
            },
            {
              name: "Data & AI",
              value: 40,
              children: [
                { name: "Inference", value: 25 },
                { name: "SurrealDB", value: 15 },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    id: "sunburst",
    name: "Sunburst",
    category: "Hierarchy",
    description: "Concentric radial hierarchy chart.",
    option: {
      title: { text: "Portfolio Sunburst", left: "center" },
      series: [
        {
          type: "sunburst",
          radius: ["15%", "82%"],
          center: ["50%", "54%"],
          label: { rotate: "radial", fontSize: 10 },
          data: [
            {
              name: "Platform",
              children: [
                { name: "UI", value: 30 },
                { name: "API", value: 25 },
              ],
            },
            {
              name: "Agents",
              children: [
                { name: "Research", value: 28 },
                { name: "Orchestrator", value: 17 },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    id: "funnel",
    name: "Funnel",
    category: "Flow",
    description: "Stage-by-stage conversion funnel.",
    option: {
      title: { text: "Pipeline Funnel", left: "center" },
      tooltip: { trigger: "item", formatter: "{b}: {c}%" },
      series: [
        {
          type: "funnel",
          top: 44,
          bottom: 16,
          left: "12%",
          width: "76%",
          label: { show: true, position: "inside" },
          data: [
            { value: 100, name: "Ingested" },
            { value: 78, name: "Validated" },
            { value: 56, name: "Enriched" },
            { value: 38, name: "Approved" },
            { value: 24, name: "Published" },
          ],
        },
      ],
    },
  },
  {
    id: "calendar",
    name: "Calendar Heatmap",
    category: "Statistical",
    description: "Daily time-series heatmap across a calendar month range.",
    option: {
      title: { text: "Daily Events (Q1 2026)", left: "center" },
      tooltip: {},
      visualMap: {
        min: 0,
        max: 20,
        orient: "horizontal",
        left: "center",
        bottom: 4,
        inRange: { color: ["#1e1b4b", "#6366f1", "#14b8a6", "#f59e0b"] },
      },
      calendar: {
        top: 56,
        left: 44,
        right: 24,
        cellSize: ["auto", 18],
        range: ["2026-01-01", "2026-03-31"],
      },
      series: [
        {
          type: "heatmap",
          coordinateSystem: "calendar",
          data: [
            ["2026-01-05", 6], ["2026-01-12", 14], ["2026-01-19", 9],
            ["2026-01-26", 18], ["2026-02-03", 12], ["2026-02-11", 4],
            ["2026-02-20", 17], ["2026-03-02", 15], ["2026-03-14", 20],
            ["2026-03-25", 11],
          ],
        },
      ],
    },
  },
  {
    id: "graph",
    name: "Network Graph",
    category: "Flow",
    description: "Relationship network with circular layout and directed edges.",
    option: {
      title: { text: "Service Dependency Graph", left: "center" },
      tooltip: {},
      series: [
        {
          type: "graph",
          layout: "circular",
          top: 48,
          bottom: 24,
          symbolSize: 38,
          roam: true,
          label: { show: true },
          edgeSymbol: ["circle", "arrow"],
          edgeSymbolSize: [4, 9],
          data: [
            { name: "UI" },
            { name: "api-agent" },
            { name: "ai-agent" },
            { name: "solid-api" },
            { name: "SurrealDB" },
          ],
          links: [
            { source: "UI", target: "api-agent" },
            { source: "api-agent", target: "ai-agent" },
            { source: "api-agent", target: "solid-api" },
            { source: "ai-agent", target: "SurrealDB" },
            { source: "solid-api", target: "SurrealDB" },
          ],
        },
      ],
    },
  },
  {
    id: "candlestick",
    name: "Candlestick (OHLC)",
    category: "Statistical",
    description: "Open-close-low-high financial candlestick with zoom slider.",
    option: {
      title: { text: "Index OHLC", left: "center" },
      tooltip: { trigger: "axis" },
      grid: { top: 44, left: 48, right: 20, bottom: 56 },
      xAxis: { type: "category", data: ["Mon", "Tue", "Wed", "Thu", "Fri"] },
      yAxis: { scale: true },
      dataZoom: [{ type: "inside" }, { type: "slider", height: 18, bottom: 8 }],
      series: [
        {
          type: "candlestick",
          data: [
            [20, 34, 10, 38],
            [40, 35, 30, 50],
            [31, 38, 30, 44],
            [38, 22, 18, 42],
            [22, 36, 19, 41],
          ],
        },
      ],
    },
  },
  {
    id: "boxplot",
    name: "Boxplot",
    category: "Statistical",
    description: "Five-number statistical distribution summary per group.",
    option: {
      title: { text: "Latency Distribution (ms)", left: "center" },
      tooltip: { trigger: "item" },
      grid: { top: 44, left: 52, right: 20, bottom: 32 },
      xAxis: { type: "category", data: ["API", "DB", "gRPC", "LLM"] },
      yAxis: { type: "value" },
      series: [
        {
          type: "boxplot",
          data: [
            [12, 24, 38, 52, 84],
            [4, 9, 15, 22, 41],
            [8, 16, 26, 39, 65],
            [120, 260, 420, 680, 950],
          ],
        },
      ],
    },
  },
  {
    id: "parallel",
    name: "Parallel Coordinates",
    category: "Statistical",
    description: "Multi-dimensional profile comparison across parallel vertical axes.",
    option: {
      title: { text: "Model Tradeoffs", left: "center" },
      parallel: { top: 56, left: 48, right: 48, bottom: 24 },
      parallelAxis: [
        { dim: 0, name: "Latency" },
        { dim: 1, name: "Cost" },
        { dim: 2, name: "Accuracy" },
        { dim: 3, name: "Context", type: "category", data: ["32k", "128k", "1M"] },
      ],
      series: [
        {
          type: "parallel",
          lineStyle: { width: 2, opacity: 0.7 },
          data: [
            [180, 0.2, 82, "32k"],
            [350, 0.8, 91, "128k"],
            [620, 2.4, 96, "1M"],
          ],
        },
      ],
    },
  },
  {
    id: "live-dataset",
    name: "Live Workflow Dataset ($data)",
    category: "Live",
    description: "Auto-binds live rows returned by the attached SolidFlow workflow.",
    option: {
      title: { text: "Live Workflow Chart", left: "center" },
      tooltip: { trigger: "axis" },
      legend: { bottom: 0 },
      grid: { top: 44, left: 48, right: 20, bottom: 42 },
      dataset: { source: "$data" },
      xAxis: { type: "category" },
      yAxis: { type: "value" },
      series: [{ type: "bar" }],
    },
  },
];
