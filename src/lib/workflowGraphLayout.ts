/**
 * Pure, client-safe DAG layout and edge Bezier path helpers for the workflow graph.
 * Supports Windmill-style Top-to-Bottom ("vertical") and classic Left-to-Right ("horizontal") layouts.
 */

import type { StepCategory } from "./stepCategories";

export type GraphOrientation = "vertical" | "horizontal";

export interface LayoutGraphNode {
  id: string;
  category: StepCategory;
}

export interface LayoutGraphEdge {
  source: string;
  target: string;
}

export interface NodePosition {
  x: number;
  y: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export const VERTICAL_NODE_WIDTH = 276;
export const VERTICAL_NODE_HEIGHT = 185;
export const VERTICAL_LANE_GAP_X = 64;
export const VERTICAL_LAYER_GAP_Y = 95;
export const VERTICAL_LANE_X_SPACING = VERTICAL_NODE_WIDTH + VERTICAL_LANE_GAP_X; // 340
export const VERTICAL_LAYER_Y_SPACING = VERTICAL_NODE_HEIGHT + VERTICAL_LAYER_GAP_Y; // 280

export const HORIZONTAL_NODE_WIDTH = 300;
export const HORIZONTAL_NODE_HEIGHT = 230;
export const HORIZONTAL_LAYER_X_SPACING = 310 + 190; // 500
export const HORIZONTAL_NODE_Y_SPACING = 230 + 75; // 305

/**
 * Computes deterministic, non-overlapping DAG coordinates for all workflow nodes.
 * Uses a two-pass Fork/Join centering algorithm so parallel branches look symmetrical.
 */
export function computeWorkflowAutoLayout(
  nodes: LayoutGraphNode[],
  edges: LayoutGraphEdge[],
  orientation: GraphOrientation = "vertical"
): Record<string, NodePosition> {
  if (!Array.isArray(nodes) || nodes.length === 0) return {};

  const nodeById = new Map<string, LayoutGraphNode>();
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();

  for (const n of nodes) {
    if (!n?.id || nodeById.has(n.id)) continue;
    nodeById.set(n.id, n);
    incoming.set(n.id, []);
    outgoing.set(n.id, []);
  }

  for (const edge of edges || []) {
    if (!edge?.source || !edge?.target || edge.source === edge.target) continue;
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    const inList = incoming.get(edge.target)!;
    if (!inList.includes(edge.source)) inList.push(edge.source);
    const outList = outgoing.get(edge.source)!;
    if (!outList.includes(edge.target)) outList.push(edge.target);
  }

  // Compute topological layer rank respecting Source -> Transform -> Target
  const rankMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const computeRank = (nodeId: string): number => {
    if (rankMemo.has(nodeId)) return rankMemo.get(nodeId)!;
    const node = nodeById.get(nodeId);
    if (!node) return 0;
    const baseRank = node.category === "source" ? 0 : node.category === "transform" ? 1 : 2;
    if (visiting.has(nodeId)) return baseRank;
    visiting.add(nodeId);
    const parents = incoming.get(nodeId) || [];
    let maxParentRank = -1;
    for (const pId of parents) {
      maxParentRank = Math.max(maxParentRank, computeRank(pId));
    }
    visiting.delete(nodeId);
    const rank = Math.max(baseRank, maxParentRank + 1);
    rankMemo.set(nodeId, rank);
    return rank;
  };

  for (const n of nodeById.values()) computeRank(n.id);

  // Ensure terminal targets sit on the final layer when upstream ranks are deeper
  let maxNonTargetRank = 0;
  for (const n of nodeById.values()) {
    if (n.category !== "target") {
      maxNonTargetRank = Math.max(maxNonTargetRank, rankMemo.get(n.id) || 0);
    }
  }
  for (const n of nodeById.values()) {
    if (n.category === "target") {
      const currentRank = rankMemo.get(n.id) || 2;
      rankMemo.set(n.id, Math.max(currentRank, maxNonTargetRank + 1));
    }
  }

  // Group nodes into ordered layers
  const distinctRanks = Array.from(new Set(rankMemo.values())).sort((a, b) => a - b);
  const rankToLayer = new Map<number, number>(distinctRanks.map((r, idx) => [r, idx]));
  const layers: LayoutGraphNode[][] = distinctRanks.map(() => []);
  for (const n of nodeById.values()) {
    const layerIdx = rankToLayer.get(rankMemo.get(n.id) || 0) || 0;
    layers[layerIdx].push(n);
  }

  const positions: Record<string, NodePosition> = {};

  if (orientation === "vertical") {
    const START_X = 80;
    const START_Y = 72;
    const xPos = new Map<string, number>();

    // Pass 1 (Top -> Bottom): center Join nodes under parent midpoints & pack without X overlap
    for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
      const layer = layers[layerIdx];
      const desired = new Map<string, number>();
      layer.forEach((n, idx) => {
        const parentsWithX = (incoming.get(n.id) || []).filter((p) => xPos.has(p));
        if (parentsWithX.length > 0) {
          const avgX =
            parentsWithX.reduce((sum, p) => sum + (xPos.get(p) || 0), 0) / parentsWithX.length;
          desired.set(n.id, avgX);
        } else {
          desired.set(n.id, START_X + idx * VERTICAL_LANE_X_SPACING);
        }
      });

      layer.sort((a, b) => (desired.get(a.id) ?? 0) - (desired.get(b.id) ?? 0));

      let minAllowedX = START_X;
      for (const node of layer) {
        const placedX = Math.max(minAllowedX, desired.get(node.id) ?? minAllowedX);
        xPos.set(node.id, placedX);
        minAllowedX = placedX + VERTICAL_LANE_X_SPACING;
      }
    }

    // Pass 2 (Bottom -> Top): center Fork roots above their parallel child lanes
    for (let layerIdx = layers.length - 2; layerIdx >= 0; layerIdx--) {
      const layer = layers[layerIdx];
      const updated = layer.map((node) => {
        const kids = (outgoing.get(node.id) || []).filter((k) => xPos.has(k));
        if (kids.length >= 2) {
          const kidXs = kids.map((k) => xPos.get(k)!);
          const mid = (Math.min(...kidXs) + Math.max(...kidXs)) / 2;
          return { node, targetX: Math.max(START_X, mid) };
        }
        return { node, targetX: xPos.get(node.id) ?? START_X };
      });

      updated.sort((a, b) => a.targetX - b.targetX);

      let minAllowedX = START_X;
      for (const item of updated) {
        const finalX = Math.max(minAllowedX, item.targetX);
        xPos.set(item.node.id, finalX);
        minAllowedX = finalX + VERTICAL_LANE_X_SPACING;
      }
    }

    for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
      const y = START_Y + layerIdx * VERTICAL_LAYER_Y_SPACING;
      for (const node of layers[layerIdx]) {
        positions[node.id] = { x: xPos.get(node.id) ?? START_X, y };
      }
    }
    return positions;
  }

  // Horizontal (Left -> Right) layout
  const START_X = 80;
  const START_Y = 80;
  const yPos = new Map<string, number>();

  // Pass 1 (Left -> Right): center Join nodes between incoming parents & pack without Y overlap
  for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
    const layer = layers[layerIdx];
    const desired = new Map<string, number>();
    layer.forEach((n, idx) => {
      const parentsWithY = (incoming.get(n.id) || []).filter((p) => yPos.has(p));
      if (parentsWithY.length > 0) {
        const avgY =
          parentsWithY.reduce((sum, p) => sum + (yPos.get(p) || 0), 0) / parentsWithY.length;
        desired.set(n.id, avgY);
      } else {
        desired.set(n.id, START_Y + idx * HORIZONTAL_NODE_Y_SPACING);
      }
    });

    layer.sort((a, b) => (desired.get(a.id) ?? 0) - (desired.get(b.id) ?? 0));

    let minAllowedY = START_Y;
    for (const node of layer) {
      const placedY = Math.max(minAllowedY, desired.get(node.id) ?? minAllowedY);
      yPos.set(node.id, placedY);
      minAllowedY = placedY + HORIZONTAL_NODE_Y_SPACING;
    }
  }

  // Pass 2 (Right -> Left): center Fork roots vertically between their parallel child branches
  for (let layerIdx = layers.length - 2; layerIdx >= 0; layerIdx--) {
    const layer = layers[layerIdx];
    const updated = layer.map((node) => {
      const kids = (outgoing.get(node.id) || []).filter((k) => yPos.has(k));
      if (kids.length >= 2) {
        const kidYs = kids.map((k) => yPos.get(k)!);
        const mid = (Math.min(...kidYs) + Math.max(...kidYs)) / 2;
        return { node, targetY: Math.max(START_Y, mid) };
      }
      return { node, targetY: yPos.get(node.id) ?? START_Y };
    });

    updated.sort((a, b) => a.targetY - b.targetY);

    let minAllowedY = START_Y;
    for (const item of updated) {
      const finalY = Math.max(minAllowedY, item.targetY);
      yPos.set(item.node.id, finalY);
      minAllowedY = finalY + HORIZONTAL_NODE_Y_SPACING;
    }
  }

  for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
    const x = START_X + layerIdx * HORIZONTAL_LAYER_X_SPACING;
    for (const node of layers[layerIdx]) {
      positions[node.id] = { x, y: yPos.get(node.id) ?? START_Y };
    }
  }

  return positions;
}

/**
 * Generates a smooth SVG cubic Bezier edge path matching the active graph orientation.
 */
export function computeWorkflowEdgePath(
  start: Point2D,
  end: Point2D,
  orientation: GraphOrientation = "vertical"
): string {
  if (orientation === "vertical") {
    if (end.y >= start.y - 10) {
      const dy = Math.max(48, Math.min(220, Math.abs(end.y - start.y) * 0.48));
      return `M ${start.x} ${start.y} C ${start.x} ${start.y + dy}, ${end.x} ${end.y - dy}, ${end.x} ${end.y}`;
    }
    // Node manually dragged above its parent — curve cleanly outward so the wire stays legible
    const dy = Math.max(70, Math.min(200, Math.abs(start.y - end.y) * 0.45));
    const side = end.x >= start.x ? 1 : -1;
    const bulgeX = Math.abs(end.x - start.x) < 90 ? side * 80 : 0;
    return `M ${start.x} ${start.y} C ${start.x + bulgeX} ${start.y + dy}, ${end.x + bulgeX} ${end.y - dy}, ${end.x} ${end.y}`;
  }

  const dx = Math.max(60, Math.min(240, Math.abs(end.x - start.x) * 0.45));
  return `M ${start.x} ${start.y} C ${start.x + dx} ${start.y}, ${end.x - dx} ${end.y}, ${end.x} ${end.y}`;
}
