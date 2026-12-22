import { describe, expect, it } from "bun:test";
import {
  HORIZONTAL_LAYER_X_SPACING,
  HORIZONTAL_NODE_Y_SPACING,
  VERTICAL_LANE_X_SPACING,
  VERTICAL_LAYER_Y_SPACING,
  computeWorkflowAutoLayout,
  computeWorkflowEdgePath,
  type LayoutGraphEdge,
  type LayoutGraphNode,
} from "./workflowGraphLayout";

describe("workflowGraphLayout", () => {
  it("returns empty map for empty graph", () => {
    expect(computeWorkflowAutoLayout([], [], "vertical")).toEqual({});
    expect(computeWorkflowAutoLayout([], [], "horizontal")).toEqual({});
  });

  it("lays out Fork/Join DAG top-to-bottom in vertical mode with centered Fork/Join and no horizontal overlap", () => {
    const nodes: LayoutGraphNode[] = [
      { id: "src", category: "source" },
      { id: "b1", category: "transform" },
      { id: "b2", category: "transform" },
      { id: "join", category: "transform" },
      { id: "tbl", category: "target" },
    ];
    const edges: LayoutGraphEdge[] = [
      { source: "src", target: "b1" },
      { source: "src", target: "b2" },
      { source: "b1", target: "join" },
      { source: "b2", target: "join" },
      { source: "join", target: "tbl" },
    ];

    const pos = computeWorkflowAutoLayout(nodes, edges, "vertical");

    // Layer Y order strictly increases Source -> Branches -> Join -> Target
    expect(pos.src.y).toBeLessThan(pos.b1.y);
    expect(pos.b1.y).toBe(pos.b2.y);
    expect(pos.b1.y + VERTICAL_LAYER_Y_SPACING).toBe(pos.join.y);
    expect(pos.join.y + VERTICAL_LAYER_Y_SPACING).toBe(pos.tbl.y);

    // Parallel branches do not overlap horizontally
    expect(Math.abs(pos.b2.x - pos.b1.x)).toBeGreaterThanOrEqual(VERTICAL_LANE_X_SPACING);

    // Fork root and Join node are horizontally centered between b1 and b2
    const midX = (pos.b1.x + pos.b2.x) / 2;
    expect(pos.src.x).toBe(midX);
    expect(pos.join.x).toBe(midX);
    expect(pos.tbl.x).toBe(midX);
  });

  it("lays out Fork/Join DAG left-to-right in horizontal mode with centered Fork/Join and no vertical overlap", () => {
    const nodes: LayoutGraphNode[] = [
      { id: "src", category: "source" },
      { id: "b1", category: "transform" },
      { id: "b2", category: "transform" },
      { id: "join", category: "transform" },
      { id: "tbl", category: "target" },
    ];
    const edges: LayoutGraphEdge[] = [
      { source: "src", target: "b1" },
      { source: "src", target: "b2" },
      { source: "b1", target: "join" },
      { source: "b2", target: "join" },
      { source: "join", target: "tbl" },
    ];

    const pos = computeWorkflowAutoLayout(nodes, edges, "horizontal");

    // Column X order strictly increases Source -> Branches -> Join -> Target
    expect(pos.src.x + HORIZONTAL_LAYER_X_SPACING).toBe(pos.b1.x);
    expect(pos.b1.x).toBe(pos.b2.x);
    expect(pos.b1.x + HORIZONTAL_LAYER_X_SPACING).toBe(pos.join.x);
    expect(pos.join.x + HORIZONTAL_LAYER_X_SPACING).toBe(pos.tbl.x);

    // Parallel branches do not overlap vertically
    expect(Math.abs(pos.b2.y - pos.b1.y)).toBeGreaterThanOrEqual(HORIZONTAL_NODE_Y_SPACING);

    // Fork root and Join node are vertically centered between b1 and b2
    const midY = (pos.b1.y + pos.b2.y) / 2;
    expect(pos.src.y).toBe(midY);
    expect(pos.join.y).toBe(midY);
    expect(pos.tbl.y).toBe(midY);
  });

  it("pushes terminal targets to the final layer even when another branch is deeper", () => {
    const nodes: LayoutGraphNode[] = [
      { id: "src", category: "source" },
      { id: "t1", category: "transform" },
      { id: "t2", category: "transform" },
      { id: "chart", category: "target" },
      { id: "table", category: "target" },
    ];
    const edges: LayoutGraphEdge[] = [
      { source: "src", target: "t1" },
      { source: "t1", target: "t2" },
      { source: "src", target: "chart" },
      { source: "t2", target: "table" },
    ];

    const pos = computeWorkflowAutoLayout(nodes, edges, "vertical");
    expect(pos.chart.y).toBe(pos.table.y);
    expect(pos.chart.y).toBeGreaterThan(pos.t2.y);
  });

  it("handles cycles safely without infinite recursion", () => {
    const nodes: LayoutGraphNode[] = [
      { id: "a", category: "transform" },
      { id: "b", category: "transform" },
    ];
    const edges: LayoutGraphEdge[] = [
      { source: "a", target: "b" },
      { source: "b", target: "a" },
    ];

    const pos = computeWorkflowAutoLayout(nodes, edges, "vertical");
    expect(Number.isFinite(pos.a.x)).toBe(true);
    expect(Number.isFinite(pos.a.y)).toBe(true);
    expect(Number.isFinite(pos.b.x)).toBe(true);
    expect(Number.isFinite(pos.b.y)).toBe(true);
  });

  it("generates vertical cubic Bezier paths (normal and upward drag) and horizontal paths", () => {
    const vertDown = computeWorkflowEdgePath({ x: 200, y: 100 }, { x: 350, y: 340 }, "vertical");
    expect(vertDown).toMatch(/^M 200 100 C 200 \d+(\.\d+)?, 350 \d+(\.\d+)?, 350 340$/);
    // Control point 1 drops downward (>100), control point 2 approaches from above (<340)
    const matchDown = vertDown.match(/C 200 ([\d.]+), 350 ([\d.]+),/);
    expect(Number(matchDown?.[1])).toBeGreaterThan(100);
    expect(Number(matchDown?.[2])).toBeLessThan(340);

    // Upward drag (end.y < start.y) curves outward in X when aligned vertically
    const vertUp = computeWorkflowEdgePath({ x: 200, y: 400 }, { x: 210, y: 100 }, "vertical");
    expect(vertUp).toContain("M 200 400 C 280");

    // Horizontal mode curves horizontally
    const horiz = computeWorkflowEdgePath({ x: 100, y: 200 }, { x: 400, y: 300 }, "horizontal");
    expect(horiz).toMatch(/^M 100 200 C \d+(\.\d+)? 200, \d+(\.\d+)? 300, 400 300$/);
  });
});
