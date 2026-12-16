import type { StepVariable } from "./stepCategories";
import type { FormValidatorType } from "./formValidator";
import type { FormField } from "~/lib/dashboard/widgetTypes";
import { normalizeId } from "~/lib/dashboard/triggerHelpers";

const BRACKET_TOKEN_RE = /(\\+)?\{\{\s*([^{}]+?)\s*\}\}/g;
const CALC_KEYWORD_RE = /\b(SELECT|FROM|WHERE|count\(|LET|RETURN|IF)\b/i;
const CALC_OPERATOR_RE = /[><=+\-*/]/;
const NON_ALNUM_UNDERSCORE_RE = /[^a-zA-Z0-9_]/g;

function stripFormPrefix(name: string): string {
  let clean = name;
  if (clean.startsWith("form.")) clean = clean.slice(5);
  if (clean.startsWith("dashboard_form.")) clean = clean.slice(15);
  return clean;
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
      raw.startsWith("$loop.");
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
  ].filter(Boolean) as string[];

  const detectedTokens: StepVariable[] = [];
  const seen = new Set<string>();

  for (const text of textsToScan) {
    const tokens = parseBracketTokens(text);
    for (const tok of tokens) {
      if (!seen.has(tok.name)) {
        seen.add(tok.name);
        const existing = existingMap.get(tok.name);
        if (existing) {
          detectedTokens.push({
            ...tok,
            ...existing,
            name: tok.name, // ensure name is preserved
            isLiteral: existing.isLiteral !== undefined ? existing.isLiteral : tok.isLiteral,
          });
        } else {
          detectedTokens.push(tok);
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

function collectWorkflowVariables(
  workflow: any,
  stepVarMap?: Map<string, StepVariable>
): string[] {
  if (!workflow) return [];
  const vars = new Set<string>();

  const customLoopVars = new Set<string>();
  for (const step of workflow.steps || []) {
    if (step?.type === "loop") {
      const v = typeof step.loopItemVar === "string" ? step.loopItemVar.trim() : "";
      if (v) customLoopVars.add(v);
    }
  }

  // 1. Check all steps for detected or configured downstream variables
  for (const step of workflow.steps || []) {
    for (const v of detectStepVariables(step)) {
      const cleanName = stripFormPrefix(v.name);
      const isCustomLoopToken = Array.from(customLoopVars).some(
        (lv) => cleanName === lv || cleanName.startsWith(`${lv}.`)
      );
      if (isCustomLoopToken) continue;

      if (stepVarMap && !stepVarMap.has(cleanName)) {
        stepVarMap.set(cleanName, v);
      }
      if (v.direction === "down" && !v.isLiteral) {
        vars.add(cleanName);
      }
    }
  }

  // 2. Also check workflow authConfig
  if (workflow.authConfig) {
    const authFields = [
      workflow.authConfig.requestTemplate,
      workflow.authConfig.body,
      workflow.authConfig.url,
    ];
    for (const text of authFields) {
      for (const v of parseBracketTokens(text)) {
        if (v.direction === "down" && !v.isLiteral) {
          vars.add(stripFormPrefix(v.name));
        }
      }
    }
  }

  return Array.from(vars);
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
  validator?: FormValidatorType;
  validatorPattern?: string;
  validatorMin?: number;
  validatorMax?: number;
  validatorMessage?: string;
  isConfigured: boolean;
}

const VALID_FORM_FIELD_TYPES = new Set<FormField["type"]>([
  "string",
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
    const isConfigured = configuredNames.has(v);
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

