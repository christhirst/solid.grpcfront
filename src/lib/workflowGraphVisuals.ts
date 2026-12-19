/**
 * Visual metadata helpers for the Rete.js workflow graph and SVG workflow export.
 * Client-safe (zero server/Node imports).
 */

import {
  getStepCategory,
  isExternalStepType,
  type StepCategory,
  type WorkflowStep,
} from "./stepCategories";

export type StepVisualArchetype =
  | "loop"
  | "join"
  | "timer"
  | "transform"
  | "external"
  | "approval"
  | "target";

/** Curated light pastel/luminous palette so parallel branches and connecting lines stand out clearly on dark graphs. */
export const LIGHT_EDGE_PALETTE = [
  "#86efac", // Light Green
  "#7dd3fc", // Light Sky
  "#fcd34d", // Light Amber
  "#f9a8d4", // Light Pink
  "#c4b5fd", // Light Violet
  "#5eead4", // Light Teal
  "#fdba74", // Light Peach
  "#bef264", // Light Lime
  "#a5b4fc", // Light Indigo
  "#fda4af", // Light Rose
] as const;

export interface GraphEdgeTopologyMeta {
  edgeKey: string;
  sourceId: string;
  targetId: string;
  color: string;
  branchIndex: number;
  isForkEdge: boolean;
  isJoinEdge: boolean;
  forkBranchSlot?: number;
  inputSlotIndex: number;
}

export interface WorkflowGraphTopology {
  inDegree: Record<string, number>;
  outDegree: Record<string, number>;
  forkStepIds: Set<string>;
  joinStepIds: Set<string>;
  edges: Record<string, GraphEdgeTopologyMeta>;
  incomingByStep: Record<string, GraphEdgeTopologyMeta[]>;
  outgoingByStep: Record<string, GraphEdgeTopologyMeta[]>;
}

export interface StepVisualTheme {
  archetype: StepVisualArchetype;
  icon: string;
  protocolLabel: string;
  shortTag: string;
  accentHex: string;
  headerBg: string;
  borderColor: string;
  badgeBg: string;
  badgeText: string;
  socketColor: string;
}

export interface StepNodeSummary {
  headline: string;
  subtitle: string;
  pills: string[];
}

export interface GraphEdgeDescriptor {
  color: string;
  dashed: boolean;
  isLoopEdge: boolean;
  isDryRunTarget: boolean;
  isForkEdge?: boolean;
  isJoinEdge?: boolean;
  branchIndex?: number;
  label: string;
  targetProtocol: string;
}

/**
 * Analyzes the workflow DAG to identify Fork (fan-out) and Join (fan-in) nodes and assign
 * deterministic, branch-coherent light colors so every parallel branch is visually unmistakable.
 */
export function analyzeWorkflowGraphTopology(steps: WorkflowStep[]): WorkflowGraphTopology {
  const list = Array.isArray(steps) ? steps : [];
  const stepMap = new Map<string, WorkflowStep>();
  const parentsMap = new Map<string, string[]>();
  const childrenMap = new Map<string, string[]>();

  for (const s of list) {
    if (!s?.id) continue;
    stepMap.set(s.id, s);
    parentsMap.set(s.id, []);
    childrenMap.set(s.id, []);
  }

  for (const s of list) {
    if (!s?.id) continue;
    const seen = new Set<string>();
    for (const srcId of s.sourceStepIds || []) {
      if (!srcId || srcId === s.id || !stepMap.has(srcId) || seen.has(srcId)) continue;
      seen.add(srcId);
      parentsMap.get(s.id)!.push(srcId);
      childrenMap.get(srcId)!.push(s.id);
    }
  }

  // Topological order (Kahn's algorithm preserving declared step order for ties)
  const remainingIn = new Map<string, number>();
  const queue: string[] = [];
  for (const s of list) {
    if (!s?.id) continue;
    const deg = parentsMap.get(s.id)!.length;
    remainingIn.set(s.id, deg);
    if (deg === 0) queue.push(s.id);
  }
  const topoOrder: string[] = [];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    topoOrder.push(id);
    for (const childId of childrenMap.get(id) || []) {
      const nextDeg = (remainingIn.get(childId) || 1) - 1;
      remainingIn.set(childId, nextDeg);
      if (nextDeg <= 0 && !visited.has(childId)) {
        queue.push(childId);
      }
    }
  }
  // Fallback for cyclic or remaining nodes
  for (const s of list) {
    if (s?.id && !visited.has(s.id)) topoOrder.push(s.id);
  }

  const inDegree: Record<string, number> = {};
  const outDegree: Record<string, number> = {};
  const forkStepIds = new Set<string>();
  const joinStepIds = new Set<string>();
  const edges: Record<string, GraphEdgeTopologyMeta> = {};
  const incomingByStep: Record<string, GraphEdgeTopologyMeta[]> = {};
  const outgoingByStep: Record<string, GraphEdgeTopologyMeta[]> = {};

  for (const s of list) {
    if (!s?.id) continue;
    const pCount = parentsMap.get(s.id)!.length;
    const cCount = childrenMap.get(s.id)!.length;
    inDegree[s.id] = pCount;
    outDegree[s.id] = cCount;
    incomingByStep[s.id] = [];
    outgoingByStep[s.id] = [];
    if (cCount >= 2) forkStepIds.add(s.id);
    if (pCount >= 2 || s.type === "join") joinStepIds.add(s.id);
  }

  let colorCursor = 0;
  const allocateBranch = (): { color: string; branchIndex: number } => {
    const color = LIGHT_EDGE_PALETTE[colorCursor % LIGHT_EDGE_PALETTE.length];
    colorCursor += 1;
    return { color, branchIndex: colorCursor };
  };

  const nodeBranch = new Map<string, { color: string; branchIndex: number }>();

  for (const srcId of topoOrder) {
    const parents = parentsMap.get(srcId) || [];
    const children = childrenMap.get(srcId) || [];
    const srcStep = stepMap.get(srcId);

    // Determine incoming branch identity for non-fork continuation
    if (parents.length === 1) {
      const incomingEdge = edges[`${parents[0]}->${srcId}`];
      if (incomingEdge && srcStep?.type !== "join") {
        nodeBranch.set(srcId, {
          color: incomingEdge.color,
          branchIndex: incomingEdge.branchIndex,
        });
      }
    }

    if (children.length === 0) continue;

    if (children.length >= 2) {
      // Fork split: every outgoing branch gets a distinct fresh light color
      children.forEach((dstId, idx) => {
        const branch = allocateBranch();
        const dstParents = parentsMap.get(dstId) || [];
        const edgeKey = `${srcId}->${dstId}`;
        const meta: GraphEdgeTopologyMeta = {
          edgeKey,
          sourceId: srcId,
          targetId: dstId,
          color: branch.color,
          branchIndex: branch.branchIndex,
          isForkEdge: true,
          isJoinEdge: joinStepIds.has(dstId),
          forkBranchSlot: idx + 1,
          inputSlotIndex: Math.max(0, dstParents.indexOf(srcId)),
        };
        edges[edgeKey] = meta;
        outgoingByStep[srcId].push(meta);
        incomingByStep[dstId].push(meta);
      });
    } else {
      // Single outgoing continuation: keep branch color along the lane, or start fresh after root/join
      const dstId = children[0];
      const dstParents = parentsMap.get(dstId) || [];
      let branch = nodeBranch.get(srcId);
      if (!branch || parents.length >= 2 || srcStep?.type === "join") {
        branch = allocateBranch();
        nodeBranch.set(srcId, branch);
      }
      const edgeKey = `${srcId}->${dstId}`;
      const meta: GraphEdgeTopologyMeta = {
        edgeKey,
        sourceId: srcId,
        targetId: dstId,
        color: branch.color,
        branchIndex: branch.branchIndex,
        isForkEdge: false,
        isJoinEdge: joinStepIds.has(dstId),
        inputSlotIndex: Math.max(0, dstParents.indexOf(srcId)),
      };
      edges[edgeKey] = meta;
      outgoingByStep[srcId].push(meta);
      incomingByStep[dstId].push(meta);
    }
  }

  return {
    inDegree,
    outDegree,
    forkStepIds,
    joinStepIds,
    edges,
    incomingByStep,
    outgoingByStep,
  };
}

function truncateText(text: string, maxLen = 34): string {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function getStepVisualTheme(
  type?: string,
  category?: StepCategory
): StepVisualTheme {
  const resolvedType = type || "grpc";
  const cat = category || getStepCategory(resolvedType);

  switch (resolvedType) {
    case "loop":
      return {
        archetype: "loop",
        icon: "🔁",
        protocolLabel: "LOOP · FOR EACH",
        shortTag: "Loop",
        accentHex: "#f59e0b",
        headerBg: "rgba(245, 158, 11, 0.16)",
        borderColor: "rgba(245, 158, 11, 0.78)",
        badgeBg: "rgba(245, 158, 11, 0.22)",
        badgeText: "#fcd34d",
        socketColor: "#f59e0b",
      };
    case "join":
      return {
        archetype: "join",
        icon: "⑃",
        protocolLabel: "JOIN · MERGE",
        shortTag: "Join",
        accentHex: "#34d399",
        headerBg: "rgba(52, 211, 153, 0.16)",
        borderColor: "rgba(52, 211, 153, 0.78)",
        badgeBg: "rgba(52, 211, 153, 0.22)",
        badgeText: "#a7f3d0",
        socketColor: "#34d399",
      };
    case "timer":
      return {
        archetype: "timer",
        icon: "⏱️",
        protocolLabel: "TIMER · DELAY",
        shortTag: "Timer",
        accentHex: "#38bdf8",
        headerBg: "rgba(56, 189, 248, 0.16)",
        borderColor: "rgba(56, 189, 248, 0.76)",
        badgeBg: "rgba(56, 189, 248, 0.22)",
        badgeText: "#bae6fd",
        socketColor: "#38bdf8",
      };
    case "transform":
      return {
        archetype: "transform",
        icon: "🔀",
        protocolLabel: "DATA TRANSFORM",
        shortTag: "Transform",
        accentHex: "#a855f7",
        headerBg: "rgba(168, 85, 247, 0.16)",
        borderColor: "rgba(168, 85, 247, 0.75)",
        badgeBg: "rgba(168, 85, 247, 0.22)",
        badgeText: "#d8b4fe",
        socketColor: "#a855f7",
      };
    case "text_transform":
      return {
        archetype: "transform",
        icon: "🧪",
        protocolLabel: "REGEX / TEXT",
        shortTag: "Regex",
        accentHex: "#d946ef",
        headerBg: "rgba(217, 70, 239, 0.15)",
        borderColor: "rgba(217, 70, 239, 0.72)",
        badgeBg: "rgba(217, 70, 239, 0.22)",
        badgeText: "#f0abfc",
        socketColor: "#d946ef",
      };
    case "approval":
      return {
        archetype: "approval",
        icon: "✅",
        protocolLabel: "APPROVAL GATE",
        shortTag: "Approval",
        accentHex: "#fb7185",
        headerBg: "rgba(251, 113, 133, 0.15)",
        borderColor: "rgba(251, 113, 133, 0.72)",
        badgeBg: "rgba(251, 113, 133, 0.22)",
        badgeText: "#fda4af",
        socketColor: "#fb7185",
      };
    case "grpc":
    case "grpc_stream":
      return {
        archetype: "external",
        icon: "⚡",
        protocolLabel: resolvedType === "grpc_stream" ? "gRPC STREAM" : "gRPC",
        shortTag: resolvedType === "grpc_stream" ? "gRPC Stream" : "gRPC",
        accentHex: "#3b82f6",
        headerBg: "rgba(59, 130, 246, 0.16)",
        borderColor: "rgba(59, 130, 246, 0.75)",
        badgeBg: "rgba(59, 130, 246, 0.22)",
        badgeText: "#93c5fd",
        socketColor: "#3b82f6",
      };
    case "rest":
    case "rest_stream":
      return {
        archetype: "external",
        icon: "🌐",
        protocolLabel: resolvedType === "rest_stream" ? "HTTP STREAM" : "HTTP / REST",
        shortTag: resolvedType === "rest_stream" ? "HTTP Stream" : "HTTP",
        accentHex: "#06b6d4",
        headerBg: "rgba(6, 182, 212, 0.16)",
        borderColor: "rgba(6, 182, 212, 0.75)",
        badgeBg: "rgba(6, 182, 212, 0.22)",
        badgeText: "#67e8f9",
        socketColor: "#06b6d4",
      };
    case "database":
    case "surreal_live":
      return {
        archetype: "external",
        icon: "🗄️",
        protocolLabel: resolvedType === "surreal_live" ? "SURREAL LIVE" : "SURREALDB",
        shortTag: resolvedType === "surreal_live" ? "Live DB" : "SurrealDB",
        accentHex: "#14b8a6",
        headerBg: "rgba(20, 184, 166, 0.16)",
        borderColor: "rgba(20, 184, 166, 0.75)",
        badgeBg: "rgba(20, 184, 166, 0.22)",
        badgeText: "#5eead4",
        socketColor: "#14b8a6",
      };
    case "s3":
      return {
        archetype: "external",
        icon: "🪣",
        protocolLabel: "S3 STORAGE",
        shortTag: "S3",
        accentHex: "#f97316",
        headerBg: "rgba(249, 115, 22, 0.16)",
        borderColor: "rgba(249, 115, 22, 0.75)",
        badgeBg: "rgba(249, 115, 22, 0.22)",
        badgeText: "#fdba74",
        socketColor: "#f97316",
      };
    case "authz":
      return {
        archetype: "external",
        icon: "🛡️",
        protocolLabel: "AUTHZ PDP",
        shortTag: "AuthZ",
        accentHex: "#22c55e",
        headerBg: "rgba(34, 197, 94, 0.16)",
        borderColor: "rgba(34, 197, 94, 0.72)",
        badgeBg: "rgba(34, 197, 94, 0.22)",
        badgeText: "#86efac",
        socketColor: "#22c55e",
      };
    case "oauth_token":
      return {
        archetype: "external",
        icon: "🔑",
        protocolLabel: "OAUTH TOKEN",
        shortTag: "OAuth",
        accentHex: "#eab308",
        headerBg: "rgba(234, 179, 8, 0.16)",
        borderColor: "rgba(234, 179, 8, 0.72)",
        badgeBg: "rgba(234, 179, 8, 0.22)",
        badgeText: "#fde047",
        socketColor: "#eab308",
      };
    case "table":
      return {
        archetype: "target",
        icon: "📊",
        protocolLabel: "DATA TABLE",
        shortTag: "Table",
        accentHex: "#10b981",
        headerBg: "rgba(16, 185, 129, 0.16)",
        borderColor: "rgba(16, 185, 129, 0.75)",
        badgeBg: "rgba(16, 185, 129, 0.22)",
        badgeText: "#6ee7b7",
        socketColor: "#10b981",
      };
    case "chart":
      return {
        archetype: "target",
        icon: "📈",
        protocolLabel: "CHART TARGET",
        shortTag: "Chart",
        accentHex: "#ec4899",
        headerBg: "rgba(236, 72, 153, 0.16)",
        borderColor: "rgba(236, 72, 153, 0.75)",
        badgeBg: "rgba(236, 72, 153, 0.22)",
        badgeText: "#f9a8d4",
        socketColor: "#ec4899",
      };
    case "infographic":
      return {
        archetype: "target",
        icon: "🦋",
        protocolLabel: "INFOGRAPHIC",
        shortTag: "Infographic",
        accentHex: "#f43f5e",
        headerBg: "rgba(244, 63, 94, 0.16)",
        borderColor: "rgba(244, 63, 94, 0.75)",
        badgeBg: "rgba(244, 63, 94, 0.22)",
        badgeText: "#fda4af",
        socketColor: "#f43f5e",
      };
    default:
      return {
        archetype: cat === "target" ? "target" : cat === "transform" ? "transform" : "external",
        icon: "⚡",
        protocolLabel: resolvedType.toUpperCase(),
        shortTag: resolvedType,
        accentHex: "#6366f1",
        headerBg: "rgba(99, 102, 241, 0.16)",
        borderColor: "rgba(99, 102, 241, 0.72)",
        badgeBg: "rgba(99, 102, 241, 0.22)",
        badgeText: "#a5b4fc",
        socketColor: "#6366f1",
      };
  }
}

export function summarizeStepForNode(
  step: WorkflowStep,
  connectionName?: string
): StepNodeSummary {
  const type = step.type || "grpc";
  const pills: string[] = [];

  if (type === "join") {
    const strategy = step.mergeStrategy || "keyed";
    const branchCount = Array.isArray(step.sourceStepIds) ? step.sourceStepIds.length : 0;
    const strategyHeadline: Record<string, string> = {
      keyed: "Keyed Object Merge",
      merge_object: "Deep Merge Objects",
      concat: "Concatenate Lists",
      zip_by_key: `Join on "${(step.joinKeyField || "id").trim() || "id"}"`,
      array: "Ordered Branch Array",
    };
    pills.push(strategy);
    if (strategy === "zip_by_key") {
      pills.push(step.joinMode === "inner" ? "inner" : "left");
    }
    if (step.joinSkipFailure) {
      pills.push("skip_failure");
    }
    return {
      headline: strategyHeadline[strategy] || "Join Branches",
      subtitle:
        branchCount > 0
          ? `Waits for ${branchCount} ${branchCount === 1 ? "branch" : "branches"}`
          : "Connect 2+ parallel branches",
      pills,
    };
  }

  if (type === "timer") {
    const rawDur =
      step.timerDuration !== undefined && step.timerDuration !== ""
        ? String(step.timerDuration)
        : "5";
    const unit = step.timerUnit || "s";
    const passThrough = step.timerPassThrough !== false;
    pills.push(`${rawDur}${unit}`);
    pills.push(passThrough ? "pass-through" : "delay only");
    return {
      headline: `Wait ${rawDur}${unit}`,
      subtitle: passThrough ? "Delays then forwards upstream data" : "Pauses workflow execution",
      pills,
    };
  }

  if (type === "loop") {
    const itemVar = (step.loopItemVar || "item").trim() || "item";
    const maxIter = step.loopMaxIterations ?? 100;
    const onErr = (step.loopOnError || "stop") === "stop" ? "stop on err" : "continue";
    pills.push(`{{ ${itemVar} }}`);
    pills.push(`max ${maxIter}`);
    pills.push(onErr);
    if ((step.loopConcurrency || 1) > 1) {
      pills.push(`×${step.loopConcurrency} parallel`);
    }
    return {
      headline: step.loopItemsPath?.trim()
        ? `For each in ${truncateText(step.loopItemsPath, 24)}`
        : "For each item in list",
      subtitle: "Iterates downstream body steps",
      pills,
    };
  }

  if (type === "transform") {
    const isJsonata = step.transformMode === "jsonata";
    if (isJsonata) {
      pills.push("JSONata");
      return {
        headline: truncateText(step.transformExpression || "$", 32),
        subtitle: "Custom JSONata expression",
        pills,
      };
    }
    const filterCount = (step.transformFilters || []).length;
    const editCount = (step.transformFieldEdits || []).length;
    const mapCount = (step.transformMapFields || []).filter((m) => m.targetKey?.trim()).length;
    if (filterCount > 0) pills.push(`${filterCount} filter${filterCount === 1 ? "" : "s"}`);
    if (editCount > 0) pills.push(`${editCount} text edit${editCount === 1 ? "" : "s"}`);
    if (step.transformPluckField?.trim()) {
      pills.push(`pluck: ${step.transformPluckField.trim()}`);
    } else if (mapCount > 0) {
      pills.push(`${mapCount} mapped`);
    }
    if (step.transformLimit && step.transformLimit > 0) {
      pills.push(`limit ${step.transformLimit}`);
    }
    if (pills.length === 0) pills.push("pass-through");
    return {
      headline: step.transformInputPath?.trim()
        ? `List: ${truncateText(step.transformInputPath, 26)}`
        : "Visual Filter & Clean",
      subtitle:
        filterCount > 0 || editCount > 0
          ? `${filterCount} filter(s) · ${editCount} string edit(s)`
          : "Auto-unwraps list payloads",
      pills,
    };
  }

  if (type === "text_transform") {
    const mode = step.textPipelineMode || "pipeline";
    pills.push(mode === "operations" ? `${(step.textOperations || []).length} ops` : "sed/grep");
    if (step.textOutputFormat) pills.push(step.textOutputFormat);
    return {
      headline: truncateText(step.textPipelineCommand || "Text / Regex Pipeline", 32),
      subtitle: step.textInputPath ? `Path: ${step.textInputPath}` : "Text / PEM processor",
      pills,
    };
  }

  if (type === "grpc" || type === "grpc_stream") {
    const shortSvc = (step.serviceName || "").split(".").pop() || "";
    const headline = step.methodName
      ? shortSvc
        ? `${shortSvc}.${step.methodName}`
        : step.methodName
      : "Unconfigured gRPC RPC";
    const subtitle = connectionName
      ? `Conn: ${truncateText(connectionName, 26)}`
      : step.serverAddress
        ? truncateText(step.serverAddress, 30)
        : "Saved / workflow host";
    if (step.direction === "write") pills.push("📤 Write");
    else if (step.direction === "read") pills.push("📥 Read");
    if (step.authType === "auth_step") {
      pills.push(`🔐 ${step.authTokenVar || step.authStepId || "auth"}`);
    }
    return { headline: truncateText(headline, 32), subtitle, pills };
  }

  if (type === "rest" || type === "rest_stream") {
    const method = (step.restMethod || (step.direction === "write" ? "POST" : "GET")).toUpperCase();
    pills.push(method);
    if (step.authType === "auth_step") {
      pills.push(`🔐 ${step.authTokenVar || step.authStepId || "auth"}`);
    }
    const headline = step.restUrl ? truncateText(step.restUrl, 30) : "Unconfigured HTTP URL";
    const subtitle = connectionName
      ? `Conn: ${truncateText(connectionName, 26)}`
      : "HTTP / REST endpoint";
    return { headline, subtitle, pills };
  }

  if (type === "database" || type === "surreal_live") {
    const rawQuery = (step.requestBodyTemplate || "").trim();
    const firstLine = rawQuery.split(/\r?\n/)[0] || "";
    const headline = firstLine
      ? truncateText(firstLine, 32)
      : type === "surreal_live"
        ? "LIVE SELECT stream"
        : "SurrealQL query";
    const dbLabel =
      connectionName ||
      [step.databaseNs, step.databaseName].filter(Boolean).join("/") ||
      "Default SurrealDB";
    return {
      headline,
      subtitle: `DB: ${truncateText(dbLabel, 26)}`,
      pills,
    };
  }

  if (type === "s3") {
    const bucket = step.s3Bucket || connectionName || "S3 Bucket";
    if (step.s3OutputFormat) pills.push(step.s3OutputFormat);
    return {
      headline: truncateText(bucket, 30),
      subtitle: step.s3Prefix ? `Prefix: ${truncateText(step.s3Prefix, 24)}` : "Object storage listing",
      pills,
    };
  }

  if (type === "authz") {
    pills.push(step.authzProvider || "authzen_grpc");
    pills.push(step.authzOnDeny === "continue" ? "audit" : "enforce");
    return {
      headline: `${step.authzActionName || "access"} → ${step.authzResourceType || "resource"}`,
      subtitle: connectionName ? `PDP: ${truncateText(connectionName, 26)}` : "Policy Decision Point",
      pills,
    };
  }

  if (type === "oauth_token") {
    const outVar = typeof step.tokenOutputVar === "string" && step.tokenOutputVar.trim()
      ? step.tokenOutputVar.trim()
      : "auth_token";
    const authPills = [`→ {{ ${outVar} }}`];
    if (step.tokenGrantType) authPills.push(step.tokenGrantType);
    return {
      headline: connectionName ? truncateText(connectionName, 28) : "Authentication / Login",
      subtitle: `Extracts token → ${outVar}`,
      pills: authPills,
    };
  }

  if (type === "approval") {
    return {
      headline: truncateText(step.approvalTitle || "Human Approval Gate", 30),
      subtitle: step.approvalGroup ? `Group: ${step.approvalGroup}` : "Waits for approver",
      pills: ["manual gate"],
    };
  }

  if (type === "table") {
    const colCount = Array.isArray(step.columns) ? step.columns.length : 0;
    if (colCount > 0) pills.push(`${colCount} cols`);
    return {
      headline: step.dataPath ? `Path: ${truncateText(step.dataPath, 24)}` : "Data Table Sink",
      subtitle: "Tabular visualization",
      pills,
    };
  }

  if (type === "chart") {
    const chartType = step.chartType || "bar";
    pills.push(chartType);
    return {
      headline: `${chartType.toUpperCase()} Chart`,
      subtitle: step.xKey && step.yKey ? `${step.xKey} vs ${step.yKey}` : "Chart visualization",
      pills,
    };
  }

  if (type === "infographic") {
    return {
      headline: truncateText(step.infographicTemplate || "AntV Infographic", 30),
      subtitle: "Infographic diagram",
      pills: ["diagram"],
    };
  }

  return {
    headline: step.id,
    subtitle: type,
    pills,
  };
}

/**
 * Computes color, line style, and midpoint label for a connection edge between two steps
 * so loops, transforms, and outbound protocol calls are immediately clear on the canvas.
 */
export function describeGraphEdge(
  sourceStep?: WorkflowStep,
  targetStep?: WorkflowStep,
  edgeMeta?: GraphEdgeTopologyMeta
): GraphEdgeDescriptor {
  const srcTheme = getStepVisualTheme(sourceStep?.type, sourceStep?.category);
  const tgtTheme = getStepVisualTheme(targetStep?.type, targetStep?.category);
  const isLoopEdge = sourceStep?.type === "loop" && !targetStep?.runAfterLoop;
  const isDryRunTarget = Boolean(targetStep?.dryRun && isExternalStepType(targetStep?.type));
  const targetIsExternal = Boolean(targetStep && isExternalStepType(targetStep.type));

  const targetProtocol = `${tgtTheme.icon} ${tgtTheme.shortTag}`;
  const drySuffix = isDryRunTarget ? " 🧪" : "";

  let label = "";
  let color = edgeMeta?.color || srcTheme.accentHex;

  if (isLoopEdge) {
    color = edgeMeta?.color || "#f59e0b";
    label = `🔁 For Each ➔ ${targetProtocol}${drySuffix}`;
  } else if (sourceStep?.type === "loop" && targetStep?.runAfterLoop) {
    color = edgeMeta?.color || "#10b981";
    label = `After Loop ➔ ${targetProtocol}${drySuffix}`;
  } else if (edgeMeta?.isForkEdge && edgeMeta?.isJoinEdge) {
    label = `⑂ B${edgeMeta.branchIndex} ➔ ${targetProtocol}${drySuffix}`;
  } else if (edgeMeta?.isForkEdge) {
    label = `⑂ Branch ${edgeMeta.forkBranchSlot ?? edgeMeta.branchIndex} ➔ ${targetProtocol}${drySuffix}`;
  } else if (edgeMeta?.isJoinEdge) {
    label = `⑃ Branch ${edgeMeta.branchIndex} ➔ ${targetProtocol}${drySuffix}`;
  } else if (targetIsExternal) {
    if (!edgeMeta) color = tgtTheme.accentHex;
    label = `➔ ${targetProtocol}${drySuffix}`;
  } else if (targetStep?.type === "loop") {
    if (!edgeMeta) color = "#f59e0b";
    label = `➔ 🔁 Loop`;
  } else if (targetStep?.type === "join") {
    if (!edgeMeta) color = "#34d399";
    label = `➔ ⑃ Join`;
  } else if (targetStep?.type === "timer") {
    if (!edgeMeta) color = "#38bdf8";
    label = `➔ ⏱️ Timer`;
  } else if (tgtTheme.archetype === "transform") {
    if (!edgeMeta) color = "#a855f7";
    label = `➔ ${targetProtocol}`;
  } else if (tgtTheme.archetype === "target") {
    if (!edgeMeta) color = tgtTheme.accentHex;
    label = `➔ ${targetProtocol}`;
  } else {
    label = targetStep ? `➔ ${targetProtocol}${drySuffix}` : "";
  }

  return {
    color,
    dashed: isLoopEdge || isDryRunTarget,
    isLoopEdge,
    isDryRunTarget,
    isForkEdge: edgeMeta?.isForkEdge,
    isJoinEdge: edgeMeta?.isJoinEdge,
    branchIndex: edgeMeta?.branchIndex,
    label,
    targetProtocol,
  };
}
