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
  | "transform"
  | "external"
  | "approval"
  | "target";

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
  label: string;
  targetProtocol: string;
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
    return { headline: truncateText(headline, 32), subtitle, pills };
  }

  if (type === "rest" || type === "rest_stream") {
    const method = (step.restMethod || (step.direction === "write" ? "POST" : "GET")).toUpperCase();
    pills.push(method);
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
    return {
      headline: connectionName ? truncateText(connectionName, 30) : "OAuth2 Token",
      subtitle: "Fetches access token",
      pills: ["OAuth2"],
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
  targetStep?: WorkflowStep
): GraphEdgeDescriptor {
  const srcTheme = getStepVisualTheme(sourceStep?.type, sourceStep?.category);
  const tgtTheme = getStepVisualTheme(targetStep?.type, targetStep?.category);
  const isLoopEdge = sourceStep?.type === "loop" && !targetStep?.runAfterLoop;
  const isDryRunTarget = Boolean(targetStep?.dryRun && isExternalStepType(targetStep?.type));
  const targetIsExternal = Boolean(targetStep && isExternalStepType(targetStep.type));

  const targetProtocol = `${tgtTheme.icon} ${tgtTheme.shortTag}`;
  const drySuffix = isDryRunTarget ? " 🧪" : "";

  let label = "";
  let color = srcTheme.accentHex;

  if (isLoopEdge) {
    color = "#f59e0b";
    label = `🔁 For Each ➔ ${targetProtocol}${drySuffix}`;
  } else if (sourceStep?.type === "loop" && targetStep?.runAfterLoop) {
    color = "#10b981";
    label = `After Loop ➔ ${targetProtocol}${drySuffix}`;
  } else if (targetIsExternal) {
    color = tgtTheme.accentHex;
    label = `➔ ${targetProtocol}${drySuffix}`;
  } else if (targetStep?.type === "loop") {
    color = "#f59e0b";
    label = `➔ 🔁 Loop`;
  } else if (tgtTheme.archetype === "transform") {
    color = "#a855f7";
    label = `➔ ${targetProtocol}`;
  } else if (tgtTheme.archetype === "target") {
    color = tgtTheme.accentHex;
    label = `➔ ${targetProtocol}`;
  } else {
    label = targetStep ? `➔ ${targetProtocol}${drySuffix}` : "";
  }

  return {
    color,
    dashed: isLoopEdge || isDryRunTarget,
    isLoopEdge,
    isDryRunTarget,
    label,
    targetProtocol,
  };
}
