import { getStepCategory, type WorkflowStep } from "~/lib/stepCategories";

export type TransformFilterOperator =
  | "is_empty"
  | "is_not_empty"
  | "is_null"
  | "is_not_null"
  | "equals"
  | "not_equals"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "ends_with"
  | "regex"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "not_in";

export interface TransformFilterRule {
  id: string;
  field: string;
  operator: TransformFilterOperator;
  value?: string;
  caseSensitive?: boolean;
}

export interface TransformFieldMapping {
  id: string;
  targetKey: string;
  sourcePath: string;
}

export type TransformOutputMode = "array" | "first" | "count" | "wrap_object";

export interface VisualTransformConfig {
  inputPath?: string;
  filterLogic?: "all" | "any";
  filters?: TransformFilterRule[];
  mapFields?: TransformFieldMapping[];
  pluckField?: string;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  dedupeBy?: string;
  limit?: number;
  outputMode?: TransformOutputMode;
  wrapKey?: string;
}

export interface DetectedArrayPath {
  path: string;
  count: number;
  sampleFields: string[];
}

export interface VisualTransformResult {
  output: any;
  totalInputItems: number;
  matchedCount: number;
  resolvedPath: string;
}

export const UNARY_FILTER_OPERATORS = new Set<TransformFilterOperator>([
  "is_empty",
  "is_not_empty",
  "is_null",
  "is_not_null",
]);

export function isUnaryFilterOperator(op?: string): boolean {
  return Boolean(op && UNARY_FILTER_OPERATORS.has(op as TransformFilterOperator));
}

function isPlainObject(val: unknown): val is Record<string, any> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/**
 * Safely reads a dot-separated path (supporting numeric array indices) from any value.
 */
export function getValueByPath(obj: any, path?: string): any {
  const trimmed = (path || "").trim();
  if (!trimmed || trimmed === "." || trimmed === "$") {
    return obj;
  }
  const normalized = trimmed.startsWith("$.") ? trimmed.slice(2) : trimmed;
  const parts = normalized.split(".").filter(Boolean);
  let cur: any = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number.parseInt(part, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= cur.length) {
        return undefined;
      }
      cur = cur[idx];
    } else if (typeof cur === "object") {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/**
 * Merges multiple upstream step outputs according to `mergeStrategy`.
 */
export function mergeTransformSources(
  sources: Array<{ stepId: string; data: any }>,
  strategy: "concat" | "merge_object" | "keyed" = "concat"
): any {
  if (!sources || sources.length === 0) return null;
  if (sources.length === 1) return sources[0].data;

  if (strategy === "keyed") {
    const keyed: Record<string, any> = {};
    for (const s of sources) {
      keyed[s.stepId] = s.data;
    }
    return keyed;
  }

  if (strategy === "merge_object") {
    const merged: Record<string, any> = {};
    for (const s of sources) {
      if (isPlainObject(s.data)) {
        for (const [k, v] of Object.entries(s.data)) {
          if (isPlainObject(merged[k]) && isPlainObject(v)) {
            merged[k] = { ...merged[k], ...v };
          } else {
            merged[k] = v;
          }
        }
      } else if (s.data !== undefined) {
        merged[s.stepId] = s.data;
      }
    }
    return merged;
  }

  // Default: concat arrays/items
  const out: any[] = [];
  for (const s of sources) {
    if (Array.isArray(s.data)) {
      out.push(...s.data);
    } else if (s.data !== undefined && s.data !== null) {
      out.push(s.data);
    }
  }
  return out;
}

/**
 * Extracts unique field paths (top-level + depth-2 nested keys) from sample array items.
 */
export function extractItemFields(items: any[]): string[] {
  const fields = new Set<string>();
  const sample = (items || []).slice(0, 20);
  for (const item of sample) {
    if (!isPlainObject(item)) continue;
    for (const [k, v] of Object.entries(item)) {
      fields.add(k);
      if (isPlainObject(v)) {
        for (const subKey of Object.keys(v)) {
          fields.add(`${k}.${subKey}`);
        }
      }
    }
  }
  return Array.from(fields);
}

/**
 * Discovers all arrays within an upstream payload (root array + nested dot-paths)
 * so UI controls can offer one-click selection.
 */
export function detectArrayPaths(data: any, maxDepth = 3): DetectedArrayPath[] {
  const results: DetectedArrayPath[] = [];
  const seenPaths = new Set<string>();

  function walk(val: any, path: string, depth: number) {
    if (Array.isArray(val)) {
      if (!seenPaths.has(path)) {
        seenPaths.add(path);
        results.push({
          path,
          count: val.length,
          sampleFields: extractItemFields(val),
        });
      }
      return;
    }
    if (depth >= maxDepth || !isPlainObject(val)) return;
    for (const [k, child] of Object.entries(val)) {
      const nextPath = path ? `${path}.${k}` : k;
      walk(child, nextPath, depth + 1);
    }
  }

  walk(data, "", 0);
  return results;
}

/**
 * Resolves an upstream payload into a list of items, auto-unwrapping a sole top-level
 * array field (such as `{ workflows: [...] }` or `{ items: [...] }`) when no explicit path is given.
 */
export function resolveInputArray(
  rawInput: any,
  explicitPath?: string
): { items: any[]; resolvedPath: string } {
  const trimmedPath = (explicitPath || "").trim();
  if (trimmedPath && trimmedPath !== "." && trimmedPath !== "$") {
    const extracted = getValueByPath(rawInput, trimmedPath);
    if (Array.isArray(extracted)) {
      return { items: extracted, resolvedPath: trimmedPath };
    }
    if (extracted === undefined || extracted === null) {
      return { items: [], resolvedPath: trimmedPath };
    }
    return { items: [extracted], resolvedPath: trimmedPath };
  }

  if (Array.isArray(rawInput)) {
    return { items: rawInput, resolvedPath: "" };
  }

  if (isPlainObject(rawInput)) {
    const arrayKeys = Object.keys(rawInput).filter((k) => Array.isArray(rawInput[k]));
    if (arrayKeys.length === 1) {
      const key = arrayKeys[0];
      return { items: rawInput[key], resolvedPath: key };
    }
    return { items: [rawInput], resolvedPath: "" };
  }

  if (rawInput === undefined || rawInput === null) {
    return { items: [], resolvedPath: "" };
  }
  return { items: [rawInput], resolvedPath: "" };
}

function isEmptyValue(val: any): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === "string") return val.trim() === "";
  if (Array.isArray(val)) return val.length === 0;
  return false;
}

function valuesEqual(actual: any, rawExpected: string, caseSensitive: boolean): boolean {
  const expectedTrimmed = rawExpected.trim();
  const expectedLower = expectedTrimmed.toLowerCase();

  if (actual === null || actual === undefined) {
    return expectedLower === "null" || expectedLower === "none";
  }

  if (typeof actual === "boolean") {
    if (expectedLower === "true" || expectedLower === "1") return actual === true;
    if (expectedLower === "false" || expectedLower === "0") return actual === false;
  }

  if (typeof actual === "number" && expectedTrimmed !== "") {
    const expNum = Number(expectedTrimmed);
    if (Number.isFinite(expNum)) {
      return actual === expNum;
    }
  }

  const actualStr = String(actual);
  if (caseSensitive) {
    return actualStr === rawExpected;
  }
  return actualStr.toLowerCase() === rawExpected.toLowerCase();
}

function compareNumericOrString(actual: any, rawExpected: string): number | null {
  if (actual === null || actual === undefined) return null;
  const expTrim = rawExpected.trim();
  if (!expTrim) return null;

  const actualNum = typeof actual === "number" ? actual : Number(actual);
  const expNum = Number(expTrim);
  if (
    typeof actual !== "boolean" &&
    String(actual).trim() !== "" &&
    Number.isFinite(actualNum) &&
    Number.isFinite(expNum)
  ) {
    return actualNum - expNum;
  }

  return String(actual).localeCompare(expTrim);
}

/**
 * Evaluates a single visual filter rule against one item.
 */
export function evaluateFilterRule(item: any, rule: TransformFilterRule): boolean {
  const val = rule.field?.trim() ? getValueByPath(item, rule.field.trim()) : item;
  const expected = rule.value ?? "";
  const caseSensitive = Boolean(rule.caseSensitive);

  switch (rule.operator) {
    case "is_empty":
      return isEmptyValue(val);
    case "is_not_empty":
      return !isEmptyValue(val);
    case "is_null":
      return val === null || val === undefined;
    case "is_not_null":
      return val !== null && val !== undefined;
    case "equals":
      return valuesEqual(val, expected, caseSensitive);
    case "not_equals":
      return !valuesEqual(val, expected, caseSensitive);
    case "contains": {
      if (val === null || val === undefined) return false;
      if (Array.isArray(val)) {
        return val.some((el) => valuesEqual(el, expected, caseSensitive));
      }
      const hay = String(val);
      return caseSensitive
        ? hay.includes(expected)
        : hay.toLowerCase().includes(expected.toLowerCase());
    }
    case "not_contains": {
      if (val === null || val === undefined) return true;
      if (Array.isArray(val)) {
        return !val.some((el) => valuesEqual(el, expected, caseSensitive));
      }
      const hay = String(val);
      return caseSensitive
        ? !hay.includes(expected)
        : !hay.toLowerCase().includes(expected.toLowerCase());
    }
    case "starts_with": {
      if (val === null || val === undefined) return false;
      const hay = String(val);
      return caseSensitive
        ? hay.startsWith(expected)
        : hay.toLowerCase().startsWith(expected.toLowerCase());
    }
    case "ends_with": {
      if (val === null || val === undefined) return false;
      const hay = String(val);
      return caseSensitive
        ? hay.endsWith(expected)
        : hay.toLowerCase().endsWith(expected.toLowerCase());
    }
    case "regex": {
      if (val === null || val === undefined) return false;
      try {
        const re = new RegExp(expected, caseSensitive ? "" : "i");
        return re.test(String(val));
      } catch {
        return false;
      }
    }
    case "gt": {
      const cmp = compareNumericOrString(val, expected);
      return cmp !== null && cmp > 0;
    }
    case "gte": {
      const cmp = compareNumericOrString(val, expected);
      return cmp !== null && cmp >= 0;
    }
    case "lt": {
      const cmp = compareNumericOrString(val, expected);
      return cmp !== null && cmp < 0;
    }
    case "lte": {
      const cmp = compareNumericOrString(val, expected);
      return cmp !== null && cmp <= 0;
    }
    case "in":
    case "not_in": {
      const candidates = expected
        .split(",")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      const matched = candidates.some((cand) => valuesEqual(val, cand, caseSensitive));
      return rule.operator === "in" ? matched : !matched;
    }
    default:
      return true;
  }
}

function compareSortValues(a: any, b: any): number {
  const aNil = a === null || a === undefined;
  const bNil = b === null || b === undefined;
  if (aNil && bNil) return 0;
  if (aNil) return 1;
  if (bNil) return -1;

  const aNum = typeof a === "number" ? a : Number(a);
  const bNum = typeof b === "number" ? b : Number(b);
  if (
    typeof a !== "boolean" &&
    typeof b !== "boolean" &&
    String(a).trim() !== "" &&
    String(b).trim() !== "" &&
    Number.isFinite(aNum) &&
    Number.isFinite(bNum)
  ) {
    return aNum - bNum;
  }

  return String(a).localeCompare(String(b));
}

/**
 * Executes a visual data transformation configuration against any upstream step output.
 */
export function executeVisualTransform(
  rawInput: any,
  config: VisualTransformConfig
): VisualTransformResult {
  const { items, resolvedPath } = resolveInputArray(rawInput, config.inputPath);
  const totalInputItems = items.length;

  const activeFilters = (config.filters || []).filter((f) => Boolean(f && f.operator));
  const useAny = config.filterLogic === "any";

  let result =
    activeFilters.length === 0
      ? [...items]
      : items.filter((item) =>
          useAny
            ? activeFilters.some((rule) => evaluateFilterRule(item, rule))
            : activeFilters.every((rule) => evaluateFilterRule(item, rule))
        );

  const matchedCount = result.length;

  const dedupePath = (config.dedupeBy || "").trim();
  if (dedupePath) {
    const seen = new Set<string>();
    result = result.filter((item) => {
      const val = getValueByPath(item, dedupePath);
      const key =
        val === undefined
          ? "__undefined__"
          : val === null
            ? "__null__"
            : typeof val === "object"
              ? JSON.stringify(val)
              : `${typeof val}:${String(val)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  const sortPath = (config.sortBy || "").trim();
  if (sortPath) {
    const dir = config.sortDir === "desc" ? -1 : 1;
    result.sort((a, b) => compareSortValues(getValueByPath(a, sortPath), getValueByPath(b, sortPath)) * dir);
  }

  if (typeof config.limit === "number" && Number.isFinite(config.limit) && config.limit > 0) {
    result = result.slice(0, Math.floor(config.limit));
  }

  const pluckPath = (config.pluckField || "").trim();
  const activeMappings = (config.mapFields || []).filter((m) => m.targetKey.trim().length > 0);
  if (pluckPath) {
    result = result.map((item) => getValueByPath(item, pluckPath));
  } else if (activeMappings.length > 0) {
    result = result.map((item) => {
      const mapped: Record<string, any> = {};
      for (const m of activeMappings) {
        const key = m.targetKey.trim();
        const src = (m.sourcePath || key).trim();
        mapped[key] = getValueByPath(item, src);
      }
      return mapped;
    });
  }

  const mode: TransformOutputMode = config.outputMode || "array";
  let output: any;
  if (mode === "first") {
    output = result[0] ?? null;
  } else if (mode === "count") {
    output = { count: result.length, total: totalInputItems };
  } else if (mode === "wrap_object") {
    const wrapKey = (config.wrapKey || "items").trim() || "items";
    output = { [wrapKey]: result };
  } else {
    output = result;
  }

  return {
    output,
    totalInputItems,
    matchedCount,
    resolvedPath,
  };
}

function escapeJsonataString(val: string): string {
  return `'${val.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function ruleToJsonataPredicate(rule: TransformFilterRule): string {
  const field = rule.field?.trim() || "$";
  const val = rule.value ?? "";
  switch (rule.operator) {
    case "is_empty":
      return `($not($exists(${field})) or ${field} = null or $trim($string(${field})) = '')`;
    case "is_not_empty":
      return `($exists(${field}) and ${field} != null and $trim($string(${field})) != '')`;
    case "is_null":
      return `($not($exists(${field})) or ${field} = null)`;
    case "is_not_null":
      return `($exists(${field}) and ${field} != null)`;
    case "equals":
      if (val.trim().toLowerCase() === "null") return `${field} = null`;
      if (val === "true" || val === "false" || /^-?\d+(\.\d+)?$/.test(val.trim())) {
        return `${field} = ${val.trim()}`;
      }
      return `${field} = ${escapeJsonataString(val)}`;
    case "not_equals":
      if (val.trim().toLowerCase() === "null") return `${field} != null`;
      if (val === "true" || val === "false" || /^-?\d+(\.\d+)?$/.test(val.trim())) {
        return `${field} != ${val.trim()}`;
      }
      return `${field} != ${escapeJsonataString(val)}`;
    case "contains":
      return `$contains($string(${field}), ${escapeJsonataString(val)})`;
    case "not_contains":
      return `$not($contains($string(${field}), ${escapeJsonataString(val)}))`;
    case "starts_with":
      return `$contains($string(${field}), /^${val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/)`;
    case "ends_with":
      return `$contains($string(${field}), /${val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$/)`;
    case "regex":
      return `$contains($string(${field}), /${val.replace(/\//g, "\\/")}/i)`;
    case "gt":
      return `${field} > ${Number.isFinite(Number(val)) && val.trim() !== "" ? Number(val) : escapeJsonataString(val)}`;
    case "gte":
      return `${field} >= ${Number.isFinite(Number(val)) && val.trim() !== "" ? Number(val) : escapeJsonataString(val)}`;
    case "lt":
      return `${field} < ${Number.isFinite(Number(val)) && val.trim() !== "" ? Number(val) : escapeJsonataString(val)}`;
    case "lte":
      return `${field} <= ${Number.isFinite(Number(val)) && val.trim() !== "" ? Number(val) : escapeJsonataString(val)}`;
    case "in":
      return `${field} in [${val.split(",").map((s) => escapeJsonataString(s.trim())).join(", ")}]`;
    case "not_in":
      return `$not(${field} in [${val.split(",").map((s) => escapeJsonataString(s.trim())).join(", ")}])`;
    default:
      return "true";
  }
}

/**
 * Generates an equivalent JSONata expression (using `[]` array wrapping) for a visual config.
 */
export function generateEquivalentJsonata(config: VisualTransformConfig): string {
  const path = (config.inputPath || "").trim();
  let expr = path ? `source.${path}` : "source";

  const activeFilters = (config.filters || []).filter((f) => Boolean(f && f.operator));
  if (activeFilters.length > 0) {
    const joiner = config.filterLogic === "any" ? " or " : " and ";
    const pred = activeFilters.map(ruleToJsonataPredicate).join(joiner);
    expr = `${expr}[${pred}]`;
  }

  const pluck = (config.pluckField || "").trim();
  const mappings = (config.mapFields || []).filter((m) => m.targetKey.trim().length > 0);
  if (pluck) {
    expr = `${expr}.${pluck}`;
  } else if (mappings.length > 0) {
    const pairs = mappings
      .map((m) => `  "${m.targetKey.trim()}": ${(m.sourcePath || m.targetKey).trim()}`)
      .join(",\n");
    expr = `${expr}.{\n${pairs}\n}`;
  }

  const mode = config.outputMode || "array";
  if (mode === "array") {
    return `[${expr}]`;
  }
  if (mode === "first") {
    return `[${expr}][0]`;
  }
  if (mode === "count") {
    return `{"count": $count([${expr}]), "total": $count([${path ? `source.${path}` : "source"}])}`;
  }
  const wrapKey = (config.wrapKey || "items").trim() || "items";
  return `{"${wrapKey}": [${expr}]}`;
}

/**
 * Collects all downstream workflow step IDs that belong to a `loop` step's body,
 * stopping before terminal targets (`table`, `chart`, `infographic`) or steps marked `runAfterLoop`.
 * Returned in topological order matching `orderedSteps`.
 */
export function collectLoopBodyStepIds(
  loopStepId: string,
  orderedSteps: WorkflowStep[]
): string[] {
  if (!loopStepId || !Array.isArray(orderedSteps) || orderedSteps.length === 0) {
    return [];
  }

  const stepMap = new Map<string, WorkflowStep>();
  const childrenMap = new Map<string, Set<string>>();
  for (const s of orderedSteps) {
    stepMap.set(s.id, s);
    childrenMap.set(s.id, new Set<string>());
  }

  for (const s of orderedSteps) {
    const refs = new Set<string>(Array.isArray(s.sourceStepIds) ? s.sourceStepIds : []);
    const blob = JSON.stringify(s);
    for (const m of blob.matchAll(/\bsteps\.([a-zA-Z0-9_-]+)/g)) {
      if (m[1]) refs.add(m[1]);
    }
    for (const parentId of refs) {
      if (parentId !== s.id && childrenMap.has(parentId)) {
        childrenMap.get(parentId)!.add(s.id);
      }
    }
  }

  const bodySet = new Set<string>();
  const visited = new Set<string>([loopStepId]);
  const queue: string[] = [loopStepId];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const children = childrenMap.get(cur);
    if (!children) continue;
    for (const childId of children) {
      if (visited.has(childId)) continue;
      visited.add(childId);

      const childStep = stepMap.get(childId);
      if (!childStep) continue;
      const cat = getStepCategory(
        childStep.type,
        childStep.category,
        childStep.sourceStepIds
      );
      if (cat === "target" || childStep.runAfterLoop) {
        continue;
      }
      bodySet.add(childId);
      queue.push(childId);
    }
  }

  return orderedSteps.filter((s) => bodySet.has(s.id)).map((s) => s.id);
}
