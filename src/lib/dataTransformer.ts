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

export type TransformStringOpType =
  | "delete"
  | "replace"
  | "regex_replace"
  | "strip_prefix"
  | "strip_suffix"
  | "trim_chars"
  | "trim"
  | "lowercase"
  | "uppercase"
  | "prepend"
  | "append";

export interface TransformFieldEdit {
  id: string;
  field: string;
  op: TransformStringOpType;
  find?: string;
  replace?: string;
  caseSensitive?: boolean;
  targetField?: string;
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
  fieldEdits?: TransformFieldEdit[];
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

export type MergeStrategy = "concat" | "merge_object" | "keyed" | "zip_by_key" | "array";

export interface MergeTransformOptions {
  branchAliases?: Record<string, string>;
  joinKeyField?: string;
  joinMode?: "left" | "inner";
  /** Keep keyed/array wrapper even when only 1 branch input is present (used by Join steps). */
  preserveShapeForSingleSource?: boolean;
}

/**
 * Merges multiple upstream step outputs according to `mergeStrategy`.
 * Supports `concat`, `merge_object`, `keyed` (with optional branch aliases),
 * `array` (ordered tuple), and `zip_by_key` (`left` / `inner` array join on a shared field).
 */
export function mergeTransformSources(
  sources: Array<{ stepId: string; data: any }>,
  strategy: MergeStrategy = "concat",
  options?: MergeTransformOptions
): any {
  if (!sources || sources.length === 0) {
    if (strategy === "keyed" || strategy === "merge_object") return {};
    if (strategy === "concat" || strategy === "array" || strategy === "zip_by_key") return [];
    return null;
  }

  const aliasFor = (stepId: string) => {
    const raw = options?.branchAliases?.[stepId];
    return typeof raw === "string" && raw.trim() ? raw.trim() : stepId;
  };

  if (sources.length === 1 && !options?.preserveShapeForSingleSource) {
    return sources[0].data;
  }

  if (strategy === "keyed") {
    const keyed: Record<string, any> = {};
    for (const s of sources) {
      keyed[aliasFor(s.stepId)] = s.data;
    }
    return keyed;
  }

  if (strategy === "array") {
    return sources.map((s) => s.data);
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
        merged[aliasFor(s.stepId)] = s.data;
      }
    }
    return merged;
  }

  if (strategy === "zip_by_key") {
    const keyField = (options?.joinKeyField || "id").trim() || "id";
    const joinMode = options?.joinMode === "inner" ? "inner" : "left";

    const toItemList = (raw: any): any[] => {
      if (Array.isArray(raw)) return raw;
      const resolved = resolveInputArray(raw);
      if (resolved.items.length > 0) return resolved.items;
      if (isPlainObject(raw)) return [raw];
      return [];
    };

    const leftItems = toItemList(sources[0].data);
    if (sources.length === 1) return leftItems;

    const rightMaps = sources.slice(1).map((src) => {
      const map = new Map<string, any>();
      for (const item of toItemList(src.data)) {
        const keyVal = getValueByPath(item, keyField);
        if (keyVal !== undefined && keyVal !== null && String(keyVal) !== "") {
          map.set(String(keyVal), item);
        }
      }
      return { stepId: src.stepId, alias: aliasFor(src.stepId), map };
    });

    const joined: any[] = [];
    for (const leftItem of leftItems) {
      const keyVal = getValueByPath(leftItem, keyField);
      const lookupKey =
        keyVal !== undefined && keyVal !== null && String(keyVal) !== ""
          ? String(keyVal)
          : null;

      let allMatched = true;
      const matchedRights: Array<{ alias: string; item: any }> = [];
      for (const rm of rightMaps) {
        const match = lookupKey !== null ? rm.map.get(lookupKey) : undefined;
        if (match !== undefined) {
          matchedRights.push({ alias: rm.alias, item: match });
        } else {
          allMatched = false;
        }
      }

      if (joinMode === "inner" && !allMatched) {
        continue;
      }

      const combined: Record<string, any> = isPlainObject(leftItem)
        ? { ...leftItem }
        : { value: leftItem };

      for (const { alias, item } of matchedRights) {
        if (isPlainObject(item)) {
          for (const [k, v] of Object.entries(item)) {
            if (k === keyField && combined[k] !== undefined) continue;
            combined[k] = v;
          }
        } else {
          combined[alias] = item;
        }
      }

      joined.push(combined);
    }
    return joined;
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

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Immutably sets a dot-separated path on an object/array, shallow-cloning along the path
 * so cached upstream run logs are never mutated in place.
 */
export function setValueByPathImmutable(obj: any, path: string, value: any): any {
  const trimmed = (path || "").trim();
  if (!trimmed || trimmed === "." || trimmed === "$") {
    return value;
  }
  const normalized = trimmed.startsWith("$.") ? trimmed.slice(2) : trimmed;
  const parts = normalized.split(".").filter(Boolean);
  if (parts.length === 0) return value;

  function assign(cur: any, idx: number): any {
    const key = parts[idx];
    const isLast = idx === parts.length - 1;
    if (Array.isArray(cur)) {
      const arrIdx = Number.parseInt(key, 10);
      if (Number.isNaN(arrIdx) || arrIdx < 0) return cur;
      const copy = [...cur];
      copy[arrIdx] = isLast ? value : assign(copy[arrIdx], idx + 1);
      return copy;
    }
    const base = isPlainObject(cur) ? { ...cur } : {};
    base[key] = isLast ? value : assign(base[key], idx + 1);
    return base;
  }

  return assign(obj, 0);
}

/**
 * Applies a single string edit operation to a scalar value.
 * Non-string values (null, undefined, numbers, objects, arrays) are returned unchanged.
 */
export function applyStringOp(input: any, edit: TransformFieldEdit): any {
  if (typeof input !== "string") return input;
  const find = edit.find ?? "";
  const repl = edit.replace ?? "";
  const caseSensitive = Boolean(edit.caseSensitive);

  switch (edit.op) {
    case "delete": {
      if (!find) return input;
      if (caseSensitive) {
        return input.split(find).join("");
      }
      return input.replace(new RegExp(escapeRegex(find), "gi"), "");
    }
    case "replace": {
      if (!find) return input;
      if (caseSensitive) {
        return input.split(find).join(repl);
      }
      return input.replace(new RegExp(escapeRegex(find), "gi"), () => repl);
    }
    case "regex_replace": {
      if (!find) return input;
      try {
        const re = new RegExp(find, caseSensitive ? "g" : "gi");
        return input.replace(re, repl);
      } catch {
        return input;
      }
    }
    case "strip_prefix": {
      if (!find) return input;
      const matches = caseSensitive
        ? input.startsWith(find)
        : input.toLowerCase().startsWith(find.toLowerCase());
      return matches ? input.slice(find.length) : input;
    }
    case "strip_suffix": {
      if (!find) return input;
      const matches = caseSensitive
        ? input.endsWith(find)
        : input.toLowerCase().endsWith(find.toLowerCase());
      return matches ? input.slice(0, input.length - find.length) : input;
    }
    case "trim_chars": {
      if (!find) return input.trim();
      let start = 0;
      let end = input.length;
      while (start < end && find.includes(input[start])) start++;
      while (end > start && find.includes(input[end - 1])) end--;
      return input.slice(start, end);
    }
    case "trim":
      return input.trim();
    case "lowercase":
      return input.toLowerCase();
    case "uppercase":
      return input.toUpperCase();
    case "prepend":
      return `${repl || find}${input}`;
    case "append":
      return `${input}${repl || find}`;
    default:
      return input;
  }
}

/**
 * Sequentially applies field string edits to a single array item (object or primitive string).
 */
export function applyFieldEdits(item: any, edits: TransformFieldEdit[]): any {
  if (!Array.isArray(edits) || edits.length === 0) return item;
  let current = item;

  for (const edit of edits) {
    if (!edit || !edit.op) continue;
    const srcPath = (edit.field || "").trim();
    const explicitTarget = (edit.targetField || "").trim();
    const dstPath = explicitTarget || srcPath;

    if (!srcPath || srcPath === "." || srcPath === "$") {
      const nextVal = applyStringOp(current, edit);
      if (!dstPath || dstPath === "." || dstPath === "$") {
        current = nextVal;
      } else if (isPlainObject(current) || Array.isArray(current)) {
        current = setValueByPathImmutable(current, dstPath, nextVal);
      }
      continue;
    }

    if (isPlainObject(current) || Array.isArray(current)) {
      const orig = getValueByPath(current, srcPath);
      const nextVal = applyStringOp(orig, edit);
      if (nextVal !== orig || (explicitTarget && explicitTarget !== srcPath)) {
        current = setValueByPathImmutable(current, dstPath, nextVal);
      }
    }
  }

  return current;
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

  const activeFieldEdits = (config.fieldEdits || []).filter((e) => Boolean(e && e.op));
  if (activeFieldEdits.length > 0) {
    result = result.map((item) => applyFieldEdits(item, activeFieldEdits));
  }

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

function wrapFieldEditJsonata(expr: string, edit: TransformFieldEdit): string {
  const find = edit.find ?? "";
  const repl = edit.replace ?? "";
  const flags = edit.caseSensitive ? "" : "i";
  switch (edit.op) {
    case "delete":
      if (!find) return expr;
      return edit.caseSensitive
        ? `$replace($string(${expr}), ${escapeJsonataString(find)}, '')`
        : `$replace($string(${expr}), /${escapeRegex(find).replace(/\//g, "\\/")}/i, '')`;
    case "replace":
      if (!find) return expr;
      return edit.caseSensitive
        ? `$replace($string(${expr}), ${escapeJsonataString(find)}, ${escapeJsonataString(repl)})`
        : `$replace($string(${expr}), /${escapeRegex(find).replace(/\//g, "\\/")}/i, ${escapeJsonataString(repl)})`;
    case "regex_replace":
      if (!find) return expr;
      return `$replace($string(${expr}), /${find.replace(/\//g, "\\/")}/${flags}, ${escapeJsonataString(repl)})`;
    case "strip_prefix":
      if (!find) return expr;
      return `$replace($string(${expr}), /^${escapeRegex(find).replace(/\//g, "\\/")}/${flags}, '')`;
    case "strip_suffix":
      if (!find) return expr;
      return `$replace($string(${expr}), /${escapeRegex(find).replace(/\//g, "\\/")}$/${flags}, '')`;
    case "trim_chars": {
      if (!find) return `$trim($string(${expr}))`;
      const cls = find.replace(/[\\\-\]]/g, "\\$&").replace(/\//g, "\\/");
      return `$replace($string(${expr}), /^[${cls}]+|[${cls}]+$/, '')`;
    }
    case "trim":
      return `$trim($string(${expr}))`;
    case "lowercase":
      return `$lowercase($string(${expr}))`;
    case "uppercase":
      return `$uppercase($string(${expr}))`;
    case "prepend":
      return `${escapeJsonataString(repl || find)} & $string(${expr})`;
    case "append":
      return `$string(${expr}) & ${escapeJsonataString(repl || find)}`;
    default:
      return expr;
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

  const activeEdits = (config.fieldEdits || []).filter((e) => Boolean(e && e.op));
  if (activeEdits.length > 0) {
    const primitiveEdits = activeEdits.filter((e) => {
      const f = (e.field || "").trim();
      return !f || f === "." || f === "$";
    });
    const fieldEdits = activeEdits.filter((e) => {
      const f = (e.field || "").trim();
      return Boolean(f && f !== "." && f !== "$");
    });

    if (primitiveEdits.length > 0) {
      let valExpr = "$";
      for (const e of primitiveEdits) {
        valExpr = wrapFieldEditJsonata(valExpr, e);
      }
      expr = `(${expr}).(${valExpr})`;
    }

    if (fieldEdits.length > 0) {
      const perTarget = new Map<string, string>();
      for (const e of fieldEdits) {
        const src = e.field.trim();
        const dst = (e.targetField || "").trim() || src;
        const baseExpr = perTarget.get(dst) ?? perTarget.get(src) ?? src;
        perTarget.set(dst, wrapFieldEditJsonata(baseExpr, e));
      }
      const pairs = Array.from(perTarget.entries())
        .map(([k, v]) => `"${k}": ${v}`)
        .join(", ");
      expr = `${expr}.$merge([$, { ${pairs} }])`;
    }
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

/**
 * Returns all step IDs that lie downstream of `stepId` via `sourceStepIds` links.
 * Used to prevent users from accidentally wiring a downstream step back as an upstream source.
 */
export function getDownstreamStepIds(
  stepId: string,
  steps: WorkflowStep[]
): Set<string> {
  const result = new Set<string>();
  if (!stepId || !Array.isArray(steps) || steps.length === 0) return result;

  const childrenMap = new Map<string, Set<string>>();
  for (const s of steps) {
    childrenMap.set(s.id, new Set<string>());
  }
  for (const s of steps) {
    for (const parentId of s.sourceStepIds || []) {
      if (parentId !== s.id && childrenMap.has(parentId)) {
        childrenMap.get(parentId)!.add(s.id);
      }
    }
  }

  const queue: string[] = [stepId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const children = childrenMap.get(cur);
    if (!children) continue;
    for (const childId of children) {
      if (childId === stepId || result.has(childId)) continue;
      result.add(childId);
      queue.push(childId);
    }
  }
  return result;
}

/**
 * Detects circular dependencies among workflow steps based on `sourceStepIds`.
 * Returns an array of cycle chains, e.g. `[["step_loop", "step_delete", "step_loop"]]`.
 */
export function detectStepCycles(steps: WorkflowStep[]): string[][] {
  if (!Array.isArray(steps) || steps.length === 0) return [];

  const stepIds = new Set(steps.map((s) => s.id));
  const childrenMap = new Map<string, string[]>();
  for (const s of steps) {
    childrenMap.set(s.id, []);
  }

  const cycles: string[][] = [];
  const seenCycleKeys = new Set<string>();

  for (const s of steps) {
    for (const parentId of s.sourceStepIds || []) {
      if (parentId === s.id) {
        const key = `${s.id}->${s.id}`;
        if (!seenCycleKeys.has(key)) {
          seenCycleKeys.add(key);
          cycles.push([s.id, s.id]);
        }
        continue;
      }
      if (stepIds.has(parentId)) {
        childrenMap.get(parentId)!.push(s.id);
      }
    }
  }

  // 0 = unvisited, 1 = on current DFS path, 2 = completely explored
  const state = new Map<string, number>();
  const path: string[] = [];

  function dfs(nodeId: string) {
    state.set(nodeId, 1);
    path.push(nodeId);

    for (const nextId of childrenMap.get(nodeId) || []) {
      const nextState = state.get(nextId) || 0;
      if (nextState === 1) {
        const startIdx = path.indexOf(nextId);
        if (startIdx >= 0) {
          const cycle = [...path.slice(startIdx), nextId];
          const canon = [...cycle.slice(0, -1)].sort().join("|");
          if (!seenCycleKeys.has(canon)) {
            seenCycleKeys.add(canon);
            cycles.push(cycle);
          }
        }
      } else if (nextState === 0) {
        dfs(nextId);
      }
    }

    path.pop();
    state.set(nodeId, 2);
  }

  for (const s of steps) {
    if ((state.get(s.id) || 0) === 0) {
      dfs(s.id);
    }
  }

  return cycles;
}

/**
 * Checks whether a Loop step's `loopItemsPath` erroneously references an iteration-scoped
 * variable (`{{ item... }}`, `{{ $item... }}`, `{{ loop... }}`, `{{ $loop... }}`, or the
 * custom `loopItemVar`), which does not exist before the loop starts.
 */
export function hasInvalidLoopItemsPath(rawPath?: string, itemVar = "item"): boolean {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) return false;
  const cleanVar = (itemVar || "item").trim() || "item";
  const varPattern = new RegExp(
    `\\{\\{\\s*(?:\\$?(?:item|loop)|${escapeRegex(cleanVar)})(?:\\.[^{}]*)?\\s*\\}\\}`,
    "i"
  );
  return varPattern.test(trimmed);
}
