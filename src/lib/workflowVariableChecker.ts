import type { StepVariable } from "./stepCategories";
import type { FormValidatorType } from "./formValidator";
import { parseListFieldValue, type FormField } from "~/lib/dashboard/widgetTypes";
import { normalizeId } from "~/lib/dashboard/triggerHelpers";

const BRACKET_TOKEN_RE = /(\\+)?\{\{\s*([^{}]+?)\s*\}\}/g;
const CALC_KEYWORD_RE = /\b(SELECT|FROM|WHERE|count\(|LET|RETURN|IF)\b/i;
const CALC_OPERATOR_RE = /[><=+\-*/]/;
const NON_ALNUM_UNDERSCORE_RE = /[^a-zA-Z0-9_]/g;

function stripFormPrefix(name: string): string {
  let clean = name.trim();
  if (clean.startsWith("form.")) clean = clean.slice(5);
  if (clean.startsWith("dashboard_form.")) clean = clean.slice(15);
  return clean.trim();
}

export function hasNonEmptyDefault(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === "string") return val !== "";
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

export function coerceVariableDefault(raw: unknown, type?: string): unknown {
  if (!hasNonEmptyDefault(raw)) return undefined;
  if (type === "number") {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
    const n = Number(String(raw).trim());
    return Number.isFinite(n) ? n : raw;
  }
  if (type === "boolean") {
    if (typeof raw === "boolean") return raw;
    const lower = String(raw).trim().toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
    return Boolean(raw);
  }
  if (type === "list") {
    return parseListFieldValue(raw);
  }
  return raw;
}

/**
 * Parses all {{ ... }} brackets from a text string and categorizes them into
 * Upstream (🟢 "up" - outputs/calculations) or Downstream (🔴 "down" - dashboard input parameters).
 */
export function parseBracketTokens(text?: string): StepVariable[] {
  if (!text || typeof text !== "string") return [];
  const results: StepVariable[] = [];
  const seen = new Set<string>();
  BRACKET_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = BRACKET_TOKEN_RE.exec(text)) !== null) {
    const slashes = m[1];
    const raw = m[2].trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);

    const isEscaped = Boolean(slashes && slashes.length % 2 === 1);

    const isStepRef =
      raw.startsWith("steps.") ||
      raw.startsWith("auth.") ||
      raw.startsWith("vars.") ||
      raw.startsWith("oauth.") ||
      raw.startsWith("oauth_token.") ||
      raw.startsWith("connections.") ||
      raw.startsWith("connection.") ||
      raw === "access_token" ||
      raw === "token" ||
      raw === "$user" ||
      raw.startsWith("$user.") ||
      raw === "item" ||
      raw.startsWith("item.") ||
      raw === "$item" ||
      raw.startsWith("$item.") ||
      raw === "loop" ||
      raw.startsWith("loop.") ||
      raw === "$loop" ||
      raw.startsWith("$loop.") ||
      raw === "webhook" ||
      raw.startsWith("webhook.");
    const isCalculation = CALC_KEYWORD_RE.test(raw) || CALC_OPERATOR_RE.test(raw);

    // Upstream (Green): Calculated expressions, queries, or step references
    // Downstream (Red): Input parameters from dashboard / form
    const direction: "up" | "down" = (isStepRef || isCalculation) ? "up" : "down";

    results.push({
      id: `var_${results.length}_${raw.replace(NON_ALNUM_UNDERSCORE_RE, "_")}`,
      name: raw,
      direction,
      isLiteral: isEscaped ? true : undefined,
      type: isCalculation ? "query" : "string",
    });
  }
  return results;
}

export interface WorkflowDashboardUsage {
  count: number;
  dashboardNames: string[];
  dashboardIds: string[];
}

/**
 * Computes how many dashboards configure/reference this workflow across:
 * - Direct execution: btn.workflowId
 * - Condition workflows: btn.conditionWorkflowId
 * - Conditional rerouting rules: btn.conditionRules (setWorkflow action and elseAction)
 * - Multi-series charts: btn.chartSeries (series.workflowId)
 * Returns deduplicated count and dashboard names.
 */
export function getWorkflowDashboardUsage(
  workflowOrId: any,
  dashboards: any[]
): WorkflowDashboardUsage {
  const idStr = typeof workflowOrId === "string" ? workflowOrId : String(workflowOrId?.id || "");
  const rawId = normalizeId(idStr);
  if (!rawId) {
    return { count: 0, dashboardNames: [], dashboardIds: [] };
  }

  const matchedDashboards = new Map<string, string>();

  for (const dash of dashboards || []) {
    const dashId = normalizeId(typeof dash?.id === "string" ? dash.id : String(dash?.id || ""));
    const dashName = dash?.name || "Untitled Dashboard";
    let isUsedInDash = false;

    for (const btn of dash?.buttons || []) {
      if (btn.workflowId && normalizeId(btn.workflowId) === rawId) {
        isUsedInDash = true;
        break;
      }
      if (btn.conditionWorkflowId && normalizeId(btn.conditionWorkflowId) === rawId) {
        isUsedInDash = true;
        break;
      }
      if (Array.isArray(btn.conditionRules)) {
        for (const rule of btn.conditionRules) {
          if (
            (rule.action === "setWorkflow" && rule.targetValue && normalizeId(rule.targetValue) === rawId) ||
            (rule.elseAction === "setWorkflow" && rule.elseTargetValue && normalizeId(rule.elseTargetValue) === rawId)
          ) {
            isUsedInDash = true;
            break;
          }
        }
        if (isUsedInDash) break;
      }
      if (Array.isArray(btn.chartSeries)) {
        for (const series of btn.chartSeries) {
          if (series.workflowId && normalizeId(series.workflowId) === rawId) {
            isUsedInDash = true;
            break;
          }
        }
        if (isUsedInDash) break;
      }
      if (Array.isArray(btn.surveyConfig?.steps)) {
        for (const step of btn.surveyConfig.steps) {
          if (step?.workflowId && normalizeId(step.workflowId) === rawId) {
            isUsedInDash = true;
            break;
          }
        }
        if (isUsedInDash) break;
      }
    }

    if (isUsedInDash && dashId) {
      matchedDashboards.set(dashId, dashName);
    }
  }

  return {
    count: matchedDashboards.size,
    dashboardNames: Array.from(matchedDashboards.values()),
    dashboardIds: Array.from(matchedDashboards.keys()),
  };
}

/**
 * Detects all bracketed variables across all template fields of a step,
 * merging with any existing variable configurations/aliases.
 */
export function detectStepVariables(step: any): StepVariable[] {
  if (!step) return [];
  const existingMap = new Map<string, StepVariable>();
  (step.variables || []).forEach((v: StepVariable) => {
    if (v.name) existingMap.set(v.name.trim(), v);
  });

  const textsToScan = [
    step.requestBodyTemplate,
    typeof step.body === "string" ? step.body : undefined,
    step.headersTemplate,
    typeof step.headers === "string" ? step.headers : undefined,
    step.restUrl,
    step.url,
    step.databaseName,
    step.databaseUrl,
    step.databaseUser,
    step.databasePass,
    step.databaseNs,
    step.transformExpression,
    step.transformInputPath,
    step.loopItemsPath,
    step.s3Bucket,
    step.s3Prefix,
    step.s3Pattern,
    step.authzSpaceId,
    step.authzSubjectType,
    step.authzSubjectId,
    step.authzSubjectProperties,
    step.authzActionName,
    step.authzActionProperties,
    step.authzResourceType,
    step.authzResourceId,
    step.authzResourceProperties,
    step.authzContext,
    step.approvalTitle,
    step.approvalMessage,
    typeof step.timerDuration === "string" ? step.timerDuration : undefined,
    step.tokenUrl,
    step.tokenUsername,
    step.tokenPassword,
    step.tokenClientId,
    step.tokenClientSecret,
    step.tokenScope,
    typeof step.tokenBody === "string" ? step.tokenBody : undefined,
    typeof step.tokenHeaders === "string" ? step.tokenHeaders : undefined,
    step.bearerToken,
    step.authUsername,
    step.authPassword,
  ].filter(Boolean) as string[];

  const secretTemplateFields = [
    step.tokenPassword,
    step.tokenClientSecret,
    step.authPassword,
  ].filter((t): t is string => typeof t === "string" && t.includes("{{"));
  const inferredPasswordTokens = new Set<string>();
  for (const sText of secretTemplateFields) {
    for (const tok of parseBracketTokens(sText)) {
      if (tok.direction === "down") {
        inferredPasswordTokens.add(tok.name);
      }
    }
  }

  const detectedTokens: StepVariable[] = [];
  const seen = new Set<string>();

  for (const text of textsToScan) {
    const tokens = parseBracketTokens(text);
    for (const tok of tokens) {
      if (!seen.has(tok.name)) {
        seen.add(tok.name);
        const existing = existingMap.get(tok.name);
        const inferredType =
          tok.direction === "down" && inferredPasswordTokens.has(tok.name)
            ? "password"
            : tok.type;
        if (existing) {
          detectedTokens.push({
            ...tok,
            ...existing,
            type: existing.type || inferredType,
            name: tok.name, // ensure name is preserved
            isLiteral: existing.isLiteral !== undefined ? existing.isLiteral : tok.isLiteral,
          });
        } else {
          detectedTokens.push({ ...tok, type: inferredType });
        }
      }
    }
  }

  // Also include any manually added variables in step.variables that might not be in templates
  (step.variables || []).forEach((v: StepVariable) => {
    if (v.name && !seen.has(v.name.trim())) {
      seen.add(v.name.trim());
      detectedTokens.push(v);
    }
  });

  return detectedTokens;
}

export interface WorkflowDownstreamVariable extends StepVariable {
  /** Steps in the workflow whose templates or step variable configs reference this variable. */
  usedInSteps: Array<{ stepId: string; stepName: string }>;
  /** True when a non-empty workflow-level or fallback default value is configured. */
  hasDefaultValue: boolean;
  /** True when explicitly configured in workflow.variables (not only auto-detected on steps). */
  definedOnWorkflow: boolean;
}

export interface ResolvedWorkflowVariableDefaults {
  workflowDefaults: Record<string, unknown>;
  stepOverrides: Record<string, unknown>;
  aliasToCanonical: Record<string, string>;
}

function mergeStepVariableMetadata(
  base: StepVariable | undefined,
  incoming: StepVariable,
  preferIncoming: boolean
): StepVariable {
  if (!base) return { ...incoming };
  const primary = preferIncoming ? incoming : base;
  const fallback = preferIncoming ? base : incoming;
  return {
    ...fallback,
    ...primary,
    id: primary.id || fallback.id,
    name: base.name || incoming.name,
    direction: "down",
    alias: primary.alias?.trim() ? primary.alias : fallback.alias,
    type: primary.type && primary.type !== "string" ? primary.type : fallback.type || primary.type || "string",
    options: primary.options !== undefined && primary.options !== "" ? primary.options : fallback.options,
    required: primary.required !== undefined ? primary.required : fallback.required,
    defaultValue: hasNonEmptyDefault(primary.defaultValue)
      ? primary.defaultValue
      : hasNonEmptyDefault(fallback.defaultValue)
        ? fallback.defaultValue
        : undefined,
    optionalOnDashboard:
      primary.optionalOnDashboard !== undefined
        ? primary.optionalOnDashboard
        : fallback.optionalOnDashboard,
    validator:
      primary.validator && primary.validator !== "none"
        ? primary.validator
        : fallback.validator || primary.validator,
    validatorPattern:
      primary.validatorPattern !== undefined && primary.validatorPattern !== ""
        ? primary.validatorPattern
        : fallback.validatorPattern,
    validatorMin: primary.validatorMin !== undefined ? primary.validatorMin : fallback.validatorMin,
    validatorMax: primary.validatorMax !== undefined ? primary.validatorMax : fallback.validatorMax,
    validatorMessage:
      primary.validatorMessage !== undefined && primary.validatorMessage !== ""
        ? primary.validatorMessage
        : fallback.validatorMessage,
    description:
      primary.description !== undefined && primary.description !== ""
        ? primary.description
        : fallback.description,
  };
}

/**
 * Collects all unique downstream variables across workflow-level `workflow.variables`,
 * all workflow steps, and workflow `authConfig`, merging shared metadata and tracking
 * which steps reference each variable.
 */
export function collectWorkflowDownstreamVariables(workflow: any): WorkflowDownstreamVariable[] {
  if (!workflow) return [];

  const customLoopVars = new Set<string>();
  const producedAuthVars = new Set<string>();
  for (const step of workflow.steps || []) {
    if (step?.type === "loop") {
      const v = typeof step.loopItemVar === "string" ? step.loopItemVar.trim() : "";
      if (v) customLoopVars.add(v);
    }
    if (step?.type === "oauth_token") {
      const rawOut = typeof step.tokenOutputVar === "string" ? step.tokenOutputVar.trim() : "";
      const cleanOut = rawOut
        .replace(/^\{\{\s*|\s*\}\}$/g, "")
        .replace(/^(vars|auth)\./, "")
        .replace(/[^a-zA-Z0-9_]/g, "");
      if (cleanOut) producedAuthVars.add(cleanOut);
    }
  }

  const isCustomLoopToken = (cleanName: string) =>
    Array.from(customLoopVars).some((lv) => cleanName === lv || cleanName.startsWith(`${lv}.`));
  const isProducedAuthVar = (cleanName: string) =>
    producedAuthVars.has(cleanName) ||
    Array.from(producedAuthVars).some((av) => cleanName.startsWith(`${av}.`));

  const mergedByName = new Map<string, StepVariable>();
  const usedInStepsByName = new Map<string, Array<{ stepId: string; stepName: string }>>();
  const definedOnWorkflowSet = new Set<string>();
  const order: string[] = [];

  const ensureEntry = (cleanName: string, incoming: StepVariable, fromWorkflow: boolean) => {
    if (!cleanName || isCustomLoopToken(cleanName) || isProducedAuthVar(cleanName)) return;
    if (!mergedByName.has(cleanName)) {
      order.push(cleanName);
      mergedByName.set(cleanName, { ...incoming, name: cleanName, direction: "down" });
    } else {
      const existing = mergedByName.get(cleanName)!;
      mergedByName.set(
        cleanName,
        mergeStepVariableMetadata(existing, { ...incoming, name: cleanName, direction: "down" }, fromWorkflow)
      );
    }
    if (fromWorkflow) {
      definedOnWorkflowSet.add(cleanName);
    }
  };

  // 1. Workflow-level declared variables (authoritative defaults & shared metadata)
  if (Array.isArray(workflow.variables)) {
    for (const rawVar of workflow.variables) {
      if (!rawVar || !rawVar.name || rawVar.isLiteral) continue;
      if (rawVar.direction === "up") continue;
      const cleanName = stripFormPrefix(String(rawVar.name));
      ensureEntry(cleanName, rawVar, true);
    }
  }

  // 2. Step-level detected and manually configured downstream variables
  (workflow.steps || []).forEach((step: any, sIdx: number) => {
    const stepId = String(step?.id || `step_${sIdx + 1}`);
    const stepName =
      step?.name?.trim() ||
      step?.methodName?.trim() ||
      step?.restUrl?.trim() ||
      `Step ${sIdx + 1} (${step?.type || "step"})`;

    for (const v of detectStepVariables(step)) {
      if (v.direction !== "down" || v.isLiteral) continue;
      const cleanName = stripFormPrefix(v.name);
      if (!cleanName || isCustomLoopToken(cleanName)) continue;

      ensureEntry(cleanName, v, false);

      let list = usedInStepsByName.get(cleanName);
      if (!list) {
        list = [];
        usedInStepsByName.set(cleanName, list);
      }
      if (!list.some((item) => item.stepId === stepId)) {
        list.push({ stepId, stepName });
      }
    }
  });

  // 3. AuthConfig bracket tokens
  if (workflow.authConfig) {
    const authFields = [
      workflow.authConfig.requestTemplate,
      workflow.authConfig.body,
      workflow.authConfig.url,
    ];
    for (const text of authFields) {
      for (const v of parseBracketTokens(text)) {
        if (v.direction === "down" && !v.isLiteral) {
          const cleanName = stripFormPrefix(v.name);
          ensureEntry(cleanName, v, false);
        }
      }
    }
  }

  return order.map((cleanName) => {
    const meta = mergedByName.get(cleanName)!;
    return {
      ...meta,
      name: cleanName,
      direction: "down",
      usedInSteps: usedInStepsByName.get(cleanName) || [],
      hasDefaultValue: hasNonEmptyDefault(meta.defaultValue),
      definedOnWorkflow: definedOnWorkflowSet.has(cleanName),
    };
  });
}

/**
 * Resolves effective default/test values and alias mappings for a workflow (and optional current step).
 * Precedence at runtime: Dashboard form inputs > step override default > workflow default.
 */
export function resolveWorkflowVariableDefaults(
  workflow: any,
  step?: any
): ResolvedWorkflowVariableDefaults {
  const workflowDefaults: Record<string, unknown> = {};
  const stepOverrides: Record<string, unknown> = {};
  const aliasToCanonical: Record<string, string> = {};

  if (!workflow) {
    return { workflowDefaults, stepOverrides, aliasToCanonical };
  }

  const downstreamVars = collectWorkflowDownstreamVariables(workflow);
  const wfVarByClean = new Map<string, StepVariable>();
  if (Array.isArray(workflow.variables)) {
    for (const v of workflow.variables) {
      if (!v || !v.name || v.isLiteral || v.direction === "up") continue;
      const clean = stripFormPrefix(String(v.name));
      if (clean) wfVarByClean.set(clean, v);
    }
  }

  for (const v of downstreamVars) {
    const clean = stripFormPrefix(v.name);
    if (!clean) continue;
    const cleanAlias = v.alias?.trim().replace(/^\{\{\s*|\s*\}\}$/g, "") || "";
    if (cleanAlias && cleanAlias !== clean && !aliasToCanonical[cleanAlias]) {
      aliasToCanonical[cleanAlias] = clean;
    }

    if (hasNonEmptyDefault(v.defaultValue)) {
      const coerced = coerceVariableDefault(v.defaultValue, v.type);
      if (coerced !== undefined) {
        workflowDefaults[clean] = coerced;
        if (cleanAlias && !(cleanAlias in workflowDefaults)) {
          workflowDefaults[cleanAlias] = coerced;
        }
      }
    }
  }

  // Also index aliases defined on individual steps (in case a step defines an alias differently)
  for (const s of workflow.steps || []) {
    for (const sv of s?.variables || []) {
      if (!sv || !sv.name || sv.isLiteral || sv.direction === "up") continue;
      const clean = stripFormPrefix(String(sv.name));
      const cleanAlias = sv.alias?.trim().replace(/^\{\{\s*|\s*\}\}$/g, "") || "";
      if (clean && cleanAlias && cleanAlias !== clean && !aliasToCanonical[cleanAlias]) {
        aliasToCanonical[cleanAlias] = clean;
      }
    }
  }

  // Per-step explicit defaultValue overrides (overrides workflow default for this step only)
  if (step && Array.isArray(step.variables)) {
    for (const sv of step.variables) {
      if (!sv || !sv.name || sv.isLiteral || sv.direction === "up") continue;
      if (!hasNonEmptyDefault(sv.defaultValue)) continue;
      const clean = stripFormPrefix(String(sv.name));
      if (!clean) continue;
      const wfMeta = wfVarByClean.get(clean);
      const effectiveType = sv.type || wfMeta?.type || "string";
      const coerced = coerceVariableDefault(sv.defaultValue, effectiveType);
      if (coerced !== undefined) {
        stepOverrides[clean] = coerced;
        const cleanAlias = (sv.alias || wfMeta?.alias || "")
          .trim()
          .replace(/^\{\{\s*|\s*\}\}$/g, "");
        if (cleanAlias && !(cleanAlias in stepOverrides)) {
          stepOverrides[cleanAlias] = coerced;
        }
      }
    }
  }

  return { workflowDefaults, stepOverrides, aliasToCanonical };
}

function collectWorkflowVariables(
  workflow: any,
  stepVarMap?: Map<string, StepVariable>
): string[] {
  if (!workflow) return [];
  const downstream = collectWorkflowDownstreamVariables(workflow);
  const vars: string[] = [];
  for (const v of downstream) {
    vars.push(v.name);
    if (stepVarMap) {
      stepVarMap.set(v.name, v);
    }
  }
  return vars;
}

export function extractFormVariables(workflow: any): string[] {
  return collectWorkflowVariables(workflow);
}

export interface VariableConfigStatus {
  name: string;
  alias?: string;
  type?: string;
  options?: string;
  required?: boolean;
  defaultValue?: unknown;
  optionalOnDashboard?: boolean;
  satisfiedByDefault?: boolean;
  validator?: FormValidatorType;
  validatorPattern?: string;
  validatorMin?: number;
  validatorMax?: number;
  validatorMessage?: string;
  isConfigured: boolean;
}

const VALID_FORM_FIELD_TYPES = new Set<FormField["type"]>([
  "string",
  "password",
  "number",
  "boolean",
  "select",
  "radio",
  "checkbox_group",
  "rating",
  "date",
  "list",
  "textarea",
]);

/** Maps a workflow StepVariable or VariableConfigStatus into a dashboard FormField, preserving type and validator rules. */
export function buildFormFieldFromVariable(
  item: (Partial<Omit<StepVariable, "type">> & { name: string; type?: string }) | VariableConfigStatus
): FormField {
  const mappedType: FormField["type"] =
    item.type && VALID_FORM_FIELD_TYPES.has(item.type as FormField["type"])
      ? (item.type as FormField["type"])
      : "string";
  const field: FormField = {
    name: item.name,
    label: item.alias?.trim() || item.name,
    type: mappedType,
    required: item.required ?? true,
  };
  if (item.options !== undefined && item.options !== "") field.options = item.options;
  if (hasNonEmptyDefault((item as any).defaultValue) && !field.placeholder) {
    field.placeholder = Array.isArray((item as any).defaultValue)
      ? (item as any).defaultValue.join(", ")
      : String((item as any).defaultValue);
  }
  if (item.validator !== undefined) field.validator = item.validator;
  if (item.validatorPattern !== undefined && item.validatorPattern !== "") {
    field.validatorPattern = item.validatorPattern;
  }
  if (item.validatorMin !== undefined) field.validatorMin = item.validatorMin;
  if (item.validatorMax !== undefined) field.validatorMax = item.validatorMax;
  if (item.validatorMessage !== undefined && item.validatorMessage !== "") {
    field.validatorMessage = item.validatorMessage;
  }
  return field;
}

function addConfiguredFieldNames(fields: any[] | undefined, target: Set<string>): void {
  for (const f of fields || []) {
    const trimmed = f?.name?.trim() || "";
    if (!trimmed) continue;
    const clean = stripFormPrefix(trimmed);
    if (clean) target.add(clean);
  }
}

function buildVariableStatusSummary(
  reqVars: string[],
  configuredNames: Set<string>,
  stepVarsByName: Map<string, StepVariable>
): {
  missingVars: string[];
  configuredVars: string[];
  varsWithStatus: VariableConfigStatus[];
} {
  const varsWithStatus: VariableConfigStatus[] = [];
  const missingVars: string[] = [];
  const configuredVars: string[] = [];

  for (const v of reqVars) {
    const matching = stepVarsByName.get(v);
    const hasExplicitDashboardInput = configuredNames.has(v);
    const satisfiedByDefault =
      !hasExplicitDashboardInput && Boolean(matching?.optionalOnDashboard);
    const isConfigured = hasExplicitDashboardInput || satisfiedByDefault;
    if (isConfigured) {
      configuredVars.push(v);
    } else {
      missingVars.push(v);
    }
    varsWithStatus.push({
      name: v,
      alias: matching?.alias?.trim() || undefined,
      type: matching?.type || "string",
      options: matching?.options,
      required: matching?.required,
      defaultValue: hasNonEmptyDefault(matching?.defaultValue) ? matching?.defaultValue : undefined,
      optionalOnDashboard: matching?.optionalOnDashboard,
      satisfiedByDefault,
      validator: matching?.validator,
      validatorPattern: matching?.validatorPattern,
      validatorMin: matching?.validatorMin,
      validatorMax: matching?.validatorMax,
      validatorMessage: matching?.validatorMessage,
      isConfigured,
    });
  }

  return { missingVars, configuredVars, varsWithStatus };
}

export function checkWidgetVariablesConfigured(workflow: any, formConfig: any[]) {
  if (!workflow) {
    return {
      hasVariables: false,
      allConfigured: true,
      reqVars: [] as string[],
      missingVars: [] as string[],
      configuredVars: [] as string[],
      varsWithStatus: [] as VariableConfigStatus[],
    };
  }
  const stepVarsByName = new Map<string, StepVariable>();
  const reqVars = collectWorkflowVariables(workflow, stepVarsByName);
  if (reqVars.length === 0) {
    return {
      hasVariables: false,
      allConfigured: true,
      reqVars: [] as string[],
      missingVars: [] as string[],
      configuredVars: [] as string[],
      varsWithStatus: [] as VariableConfigStatus[],
    };
  }
  const configuredNames = new Set<string>();
  addConfiguredFieldNames(formConfig, configuredNames);

  const { missingVars, configuredVars, varsWithStatus } = buildVariableStatusSummary(
    reqVars,
    configuredNames,
    stepVarsByName
  );

  return {
    hasVariables: true,
    allConfigured: missingVars.length === 0,
    reqVars,
    missingVars,
    configuredVars,
    varsWithStatus,
  };
}

export interface WidgetVariableCheckResult {
  hasVariables: boolean;
  allConfigured: boolean;
  reqVars: string[];
  missingVars: string[];
  configuredVars: string[];
  varsWithStatus: VariableConfigStatus[];
}

export interface DashboardUnconfiguredWidget {
  widgetId: string;
  widgetLabel: string;
  widgetType: string;
  missingVars: string[];
  reqVars: string[];
  workflowNames: string[];
}

export interface DashboardVariableConfigStatus {
  hasVariables: boolean;
  allConfigured: boolean;
  totalMissingCount: number;
  missingVars: string[];
  unconfiguredWidgets: DashboardUnconfiguredWidget[];
  byWidgetId: Record<string, WidgetVariableCheckResult>;
}

function collectChainedFieldsByWidgetId(buttons: any[]): Map<string, Set<string>> {
  const byId = new Map<string, any>();
  for (const b of buttons || []) {
    if (b?.id) byId.set(String(b.id), b);
  }
  const carried = new Map<string, Set<string>>();
  for (const b of buttons || []) {
    if (!b?.id) continue;
    carried.set(String(b.id), new Set<string>());
  }

  // Propagate fields along sequential form chains (nextWidgetId) with cycle protection
  for (const startBtn of buttons || []) {
    if (!startBtn?.id) continue;
    const accumulated = new Set<string>();
    const visited = new Set<string>([String(startBtn.id)]);
    addConfiguredFieldNames(startBtn.formConfig, accumulated);

    let curr = startBtn;
    while (curr?.sequenceConfig?.nextWidgetId) {
      if (curr.sequenceConfig?.carryAnswersForward === false) break;
      const nextId = String(curr.sequenceConfig.nextWidgetId);
      if (visited.has(nextId)) break;
      visited.add(nextId);
      const nextBtn = byId.get(nextId);
      if (!nextBtn) break;
      if (nextBtn.sequenceConfig?.carryAnswersForward !== false) {
        const targetSet = carried.get(nextId);
        if (targetSet) {
          for (const fieldName of accumulated) targetSet.add(fieldName);
        }
      }
      addConfiguredFieldNames(nextBtn.formConfig, accumulated);
      curr = nextBtn;
    }
  }

  return carried;
}

/**
 * Evaluates whether EVERY widget on a dashboard supplies all required downstream variables
 * for every workflow it binds (primary workflow, per-step survey workflows, condition workflow,
 * conditional setWorkflow targets, and chart series workflows).
 *
 * Recognizes all dashboard data inputs: form fields, survey step fields, toggle `formVarName`,
 * and carried-forward fields in sequential form chains (`sequenceConfig`), as well as workflow
 * variables explicitly marked `optionalOnDashboard: true`.
 */
export function checkDashboardVariablesConfigured(
  dashboard: any,
  workflows: any[]
): DashboardVariableConfigStatus {
  const buttons: any[] = Array.isArray(dashboard?.buttons) ? dashboard.buttons : [];
  const wfById = new Map<string, any>();
  for (const wf of workflows || []) {
    const rawId = normalizeId(typeof wf?.id === "string" ? wf.id : String(wf?.id || ""));
    if (rawId) wfById.set(rawId, wf);
  }

  const chainedFieldsMap = collectChainedFieldsByWidgetId(buttons);
  const byWidgetId: Record<string, WidgetVariableCheckResult> = {};
  const unconfiguredWidgets: DashboardUnconfiguredWidget[] = [];
  const dashboardMissingSet = new Set<string>();
  let dashboardHasVariables = false;

  const lookupWorkflow = (wfId?: string) => {
    if (!wfId) return undefined;
    const raw = normalizeId(String(wfId));
    return raw ? wfById.get(raw) : undefined;
  };

  for (const btn of buttons) {
    const widgetId = String(btn?.id || "");
    const wt = btn?.widgetType || "button";

    const baseInputs = new Set<string>();
    addConfiguredFieldNames(btn?.formConfig, baseInputs);
    if (wt === "toggle") {
      const toggleVar = stripFormPrefix(String(btn?.formVarName || "toggle_state"));
      if (toggleVar) baseInputs.add(toggleVar);
    }
    const chained = chainedFieldsMap.get(widgetId);
    if (chained) {
      for (const name of chained) baseInputs.add(name);
    }

    const surveySteps: any[] = Array.isArray(btn?.surveyConfig?.steps) ? btn.surveyConfig.steps : [];
    const accumulateSurvey = btn?.surveyConfig?.passAccumulatedAnswers !== false;

    const getSurveyInputsUpTo = (stepIdx: number): Set<string> => {
      const set = new Set<string>(baseInputs);
      if (wt !== "survey") return set;
      const start = accumulateSurvey ? 0 : stepIdx;
      for (let i = start; i <= stepIdx && i < surveySteps.length; i++) {
        addConfiguredFieldNames(surveySteps[i]?.fields, set);
      }
      return set;
    };

    const allSurveyInputs =
      wt === "survey" && surveySteps.length > 0
        ? getSurveyInputsUpTo(surveySteps.length - 1)
        : baseInputs;

    // Collect (workflow, availableInputs) pairs for every workflow this widget invokes
    const bindings: Array<{ wf: any; inputs: Set<string> }> = [];
    const addBinding = (wfId: string | undefined, inputs: Set<string>) => {
      const wf = lookupWorkflow(wfId);
      if (wf) bindings.push({ wf, inputs });
    };

    addBinding(btn?.workflowId, allSurveyInputs);
    if (btn?.conditionWorkflowId && btn.conditionWorkflowId !== btn.workflowId) {
      addBinding(btn.conditionWorkflowId, allSurveyInputs);
    }
    if (Array.isArray(btn?.conditionRules)) {
      for (const rule of btn.conditionRules) {
        if (rule?.action === "setWorkflow" && rule.targetValue) {
          addBinding(rule.targetValue, allSurveyInputs);
        }
        if (rule?.elseAction === "setWorkflow" && rule.elseTargetValue) {
          addBinding(rule.elseTargetValue, allSurveyInputs);
        }
      }
    }
    if (Array.isArray(btn?.chartSeries)) {
      for (const series of btn.chartSeries) {
        if (series?.workflowId) {
          addBinding(series.workflowId, baseInputs);
        }
      }
    }
    if (wt === "survey") {
      surveySteps.forEach((step: any, sIdx: number) => {
        if (step?.workflowId) {
          addBinding(step.workflowId, getSurveyInputsUpTo(sIdx));
        }
      });
    }

    // Aggregate variable status across all bound workflows on this widget
    const mergedVars = new Map<string, VariableConfigStatus>();
    const varOrder: string[] = [];
    const boundWorkflowNames = new Set<string>();

    for (const { wf, inputs } of bindings) {
      const stepVarsByName = new Map<string, StepVariable>();
      const reqVars = collectWorkflowVariables(wf, stepVarsByName);
      if (reqVars.length === 0) continue;

      const summary = buildVariableStatusSummary(reqVars, inputs, stepVarsByName);
      if (summary.missingVars.length > 0 && wf?.name) {
        boundWorkflowNames.add(String(wf.name));
      }

      for (const item of summary.varsWithStatus) {
        const existing = mergedVars.get(item.name);
        if (!existing) {
          varOrder.push(item.name);
          mergedVars.set(item.name, item);
        } else {
          // Strictest check wins: if any bound workflow on this widget lacks this var, mark unconfigured
          mergedVars.set(item.name, {
            ...existing,
            ...item,
            alias: existing.alias || item.alias,
            defaultValue: existing.defaultValue !== undefined ? existing.defaultValue : item.defaultValue,
            isConfigured: existing.isConfigured && item.isConfigured,
            satisfiedByDefault: existing.satisfiedByDefault || item.satisfiedByDefault,
          });
        }
      }
    }

    const varsWithStatus = varOrder.map((name) => mergedVars.get(name)!);
    const missingVars = varsWithStatus.filter((v) => !v.isConfigured).map((v) => v.name);
    const configuredVars = varsWithStatus.filter((v) => v.isConfigured).map((v) => v.name);
    const widgetResult: WidgetVariableCheckResult = {
      hasVariables: varsWithStatus.length > 0,
      allConfigured: missingVars.length === 0,
      reqVars: varOrder,
      missingVars,
      configuredVars,
      varsWithStatus,
    };

    if (widgetId) {
      byWidgetId[widgetId] = widgetResult;
    }

    if (widgetResult.hasVariables) {
      dashboardHasVariables = true;
    }
    if (!widgetResult.allConfigured) {
      for (const m of missingVars) dashboardMissingSet.add(m);
      unconfiguredWidgets.push({
        widgetId,
        widgetLabel: btn?.label?.trim() || "Untitled widget",
        widgetType: wt,
        missingVars,
        reqVars: varOrder,
        workflowNames: Array.from(boundWorkflowNames),
      });
    }
  }

  const missingVars = Array.from(dashboardMissingSet);
  return {
    hasVariables: dashboardHasVariables,
    allConfigured: unconfiguredWidgets.length === 0,
    totalMissingCount: unconfiguredWidgets.reduce((acc, w) => acc + w.missingVars.length, 0),
    missingVars,
    unconfiguredWidgets,
    byWidgetId,
  };
}

export function checkWorkflowConfiguredInDashboards(workflow: any, dashboards: any[]) {
  if (!workflow) {
    return {
      hasVariables: false,
      hasLinkedDashboard: false,
      allConfigured: true,
      reqVars: [] as string[],
      missingVars: [] as string[],
      configuredVars: [] as string[],
      varsWithStatus: [] as VariableConfigStatus[],
    };
  }
  const stepVarsByName = new Map<string, StepVariable>();
  const reqVars = collectWorkflowVariables(workflow, stepVarsByName);
  if (reqVars.length === 0) {
    return {
      hasVariables: false,
      hasLinkedDashboard: false,
      allConfigured: true,
      reqVars: [] as string[],
      missingVars: [] as string[],
      configuredVars: [] as string[],
      varsWithStatus: [] as VariableConfigStatus[],
    };
  }
  const idStr = typeof workflow.id === "string" ? workflow.id : String(workflow.id || "");
  const wfId = idStr.includes(":") ? idStr : `workflow:${idStr}`;
  const rawId = idStr.includes(":") ? idStr.split(":")[1] : idStr;

  const allDashboardConfiguredNames = new Set<string>();
  let hasLinkedDashboard = false;

  for (const dash of dashboards || []) {
    for (const btn of dash.buttons || []) {
      const bWfId = btn.workflowId;
      if (bWfId === wfId || bWfId === rawId || (bWfId && bWfId.endsWith(rawId))) {
        hasLinkedDashboard = true;
        addConfiguredFieldNames(btn.formConfig, allDashboardConfiguredNames);
      }

      const surveySteps: any[] = Array.isArray(btn.surveyConfig?.steps) ? btn.surveyConfig.steps : [];
      const topLevelMatch = Boolean(bWfId) && (bWfId === wfId || bWfId === rawId || bWfId.endsWith(rawId));
      for (let stepIdx = 0; stepIdx < surveySteps.length; stepIdx++) {
        const step = surveySteps[stepIdx];
        const sWf = step?.workflowId;
        const stepMatch = Boolean(sWf) && (sWf === wfId || sWf === rawId || sWf.endsWith(rawId));
        if (!topLevelMatch && !stepMatch) continue;
        if (stepMatch) hasLinkedDashboard = true;
        // Final workflow sees every step; a step workflow sees all steps up to and including its own.
        const upTo = topLevelMatch ? surveySteps.length - 1 : stepIdx;
        if (stepIdx > upTo) continue;
        addConfiguredFieldNames(step.fields, allDashboardConfiguredNames);
      }
      if (topLevelMatch && surveySteps.length > 0) hasLinkedDashboard = true;
    }
  }

  const { missingVars, configuredVars, varsWithStatus } = buildVariableStatusSummary(
    reqVars,
    allDashboardConfiguredNames,
    stepVarsByName
  );

  return {
    hasVariables: true,
    hasLinkedDashboard,
    allConfigured: hasLinkedDashboard && missingVars.length === 0,
    reqVars,
    missingVars,
    configuredVars,
    varsWithStatus,
  };
}

export interface UpstreamVariable {
  name: string;
  alias?: string;
  type?: string;
  stepId?: string;
  stepName?: string;
}

/**
 * Extracts all upstream (upload/outgoing/calculated) variables across a workflow.
 * These are outputs/expressions generated by steps that are available for
 * dashboard conditional rules and display widgets.
 */
export function extractUpstreamVariables(workflow: any): UpstreamVariable[] {
  if (!workflow || !Array.isArray(workflow.steps)) return [];
  const results: UpstreamVariable[] = [];
  const seen = new Set<string>();

  workflow.steps.forEach((step: any, sIdx: number) => {
    const stepVars = detectStepVariables(step);
    stepVars.forEach((v) => {
      if (v.direction === "up" && !v.isLiteral) {
        const key = `${v.name}::${v.alias || ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            name: v.name,
            alias: v.alias?.trim() || undefined,
            type: v.type || "query",
            stepId: step.id,
            stepName: step.name || `Step ${sIdx + 1} (${step.type || "step"})`,
          });
        }
      }
    });
  });

  return results;
}

/** Removes all CR/LF line breaks so single-line/JSON default inputs stay compact and valid. */
export function stripLineBreaks(value: string): string {
  return value.replace(/[\r\n]+/g, "");
}

