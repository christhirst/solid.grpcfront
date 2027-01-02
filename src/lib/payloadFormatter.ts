import { generateSkeleton, parseProtoContent, type ParsedProto, type ProtoMethod, type ProtoService } from "~/lib/protoParser";

export type MagicFormatResult =
  | { ok: true; formatted: string; repaired: boolean }
  | { ok: false; error: string };

/**
 * Lexer-based template-safe JSON repair:
 * - Preserves `{{ ... }}` placeholders both inside and outside quotes
 * - Strips JS-style `// ...` and `/* ... *\/` comments outside strings
 * - Converts single-quoted strings/keys to double-quoted JSON strings
 * - Quotes unquoted object keys (e.g. `{ foo: 1 }`)
 * - Removes trailing commas before `}` or `]`
 * - Escapes raw newlines/tabs inside string literals and fixes `\{{`
 */
function repairTemplateJson(
  input: string,
  sentinelPrefix = ""
): { text: string; sentinels: Array<{ token: string; raw: string }> } {
  const sentinels: Array<{ token: string; raw: string }> = [];
  const makeSentinel = (raw: string) => {
    const token = `__SF_TPL_${sentinelPrefix}${sentinels.length}__`;
    sentinels.push({ token, raw });
    return `"${token}"`;
  };

  let out = "";
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    // Line comment outside string
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < len && input[i] !== "\n") i++;
      continue;
    }

    // Block comment outside string
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < len && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    // Unquoted template expression {{ ... }} outside string
    if (ch === "{" && input[i + 1] === "{") {
      const endIdx = input.indexOf("}}", i + 2);
      if (endIdx !== -1) {
        const rawTpl = input.slice(i, endIdx + 2);
        out += makeSentinel(rawTpl);
        i = endIdx + 2;
        continue;
      }
    }

    // Double-quoted string literal
    if (ch === '"') {
      out += '"';
      i++;
      while (i < len) {
        const sc = input[i];
        if (sc === "\\") {
          const next = input[i + 1];
          // Fix invalid `\{{` escape sequence inside JSON strings
          if (next === "{" && input[i + 2] === "{") {
            out += "\\\\{{";
            i += 3;
            continue;
          }
          if (next !== undefined) {
            out += "\\" + next;
            i += 2;
            continue;
          }
          out += "\\\\";
          i++;
          continue;
        }
        if (sc === '"') {
          out += '"';
          i++;
          break;
        }
        if (sc === "\n") {
          // Close dangling EOL quote before next key/bracket if this string wasn't closed
          const rest = input.slice(i + 1);
          if (/^[ \t]*(?:[\]}]|"[^"]*"\s*:|[a-zA-Z_$][\w$-]*\s*:)/.test(rest)) {
            out += '"\n';
            i++;
            break;
          }
          out += "\\n";
          i++;
          continue;
        }
        if (sc === "\r") {
          i++;
          continue;
        }
        if (sc === "\t") {
          out += "\\t";
          i++;
          continue;
        }
        out += sc;
        i++;
      }
      continue;
    }

    // Single-quoted string literal -> convert to double-quoted JSON string
    if (ch === "'") {
      out += '"';
      i++;
      while (i < len) {
        const sc = input[i];
        if (sc === "\\") {
          const next = input[i + 1];
          if (next === "'") {
            out += "'";
            i += 2;
            continue;
          }
          if (next === '"') {
            out += '\\"';
            i += 2;
            continue;
          }
          if (next !== undefined) {
            out += "\\" + next;
            i += 2;
            continue;
          }
          out += "\\\\";
          i++;
          continue;
        }
        if (sc === "'") {
          out += '"';
          i++;
          break;
        }
        if (sc === '"') {
          out += '\\"';
          i++;
          continue;
        }
        if (sc === "\n") {
          out += "\\n";
          i++;
          continue;
        }
        if (sc === "\r") {
          i++;
          continue;
        }
        if (sc === "\t") {
          out += "\\t";
          i++;
          continue;
        }
        out += sc;
        i++;
      }
      continue;
    }

    // Unquoted object key (identifier followed by optional whitespace and `:`)
    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_$-]/.test(input[j])) j++;
      const ident = input.slice(i, j);
      let k = j;
      while (k < len && (input[k] === " " || input[k] === "\t")) k++;
      if (input[k] === ":") {
        // Confirm we are in key position (preceded by `{`, `,`, or start/whitespace)
        let prev = out.length - 1;
        while (prev >= 0 && /\s/.test(out[prev])) prev--;
        if (prev < 0 || out[prev] === "{" || out[prev] === ",") {
          out += `"${ident}"`;
          i = j;
          continue;
        }
      }
      out += ident;
      i = j;
      continue;
    }

    out += ch;
    i++;
  }

  // Remove trailing commas before `}` or `]` outside strings
  let cleaned = "";
  let inStr = false;
  let esc = false;
  for (let idx = 0; idx < out.length; idx++) {
    const ch = out[idx];
    if (inStr) {
      cleaned += ch;
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let look = idx + 1;
      while (look < out.length && /\s/.test(out[look])) look++;
      if (out[look] === "}" || out[look] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return { text: cleaned, sentinels };
}

function restoreSentinels(
  formatted: string,
  sentinels: Array<{ token: string; raw: string }>
): string {
  let out = formatted;
  for (const s of sentinels) {
    out = out.replaceAll(`"${s.token}"`, s.raw);
  }
  return out;
}

function parseTemplateJson(
  raw: string,
  sentinelPrefix = ""
):
  | {
      ok: true;
      value: any;
      sentinels: Array<{ token: string; raw: string }>;
      repaired: boolean;
    }
  | { ok: false; error: string } {
  try {
    return {
      ok: true,
      value: JSON.parse(raw),
      sentinels: [],
      repaired: false,
    };
  } catch {
    // Fall through to template-safe repair
  }

  try {
    const { text, sentinels } = repairTemplateJson(raw, sentinelPrefix);
    return {
      ok: true,
      value: JSON.parse(text),
      sentinels,
      repaired: true,
    };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || "Invalid JSON payload",
    };
  }
}

/**
 * Bruno-style "Magic Format" for JSON request payload templates.
 * Preserves `{{ ... }}` placeholders both quoted and unquoted, repairs common JSON
 * mistakes (trailing commas, single quotes, unquoted keys, comments, dangling quotes),
 * and leaves input untouched on unrecoverable parse errors.
 */
export function magicFormatPayload(raw: string): MagicFormatResult {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { ok: true, formatted: "{}", repaired: false };
  }

  // Standalone template reference like `{{ steps.step_1.response }}`
  if (/^\{\{\s*[^{}]+?\s*\}\}$/.test(trimmed)) {
    return { ok: true, formatted: trimmed, repaired: false };
  }

  const parsed = parseTemplateJson(trimmed);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  const formatted = restoreSentinels(
    JSON.stringify(parsed.value, null, 2),
    parsed.sentinels
  );
  return { ok: true, formatted, repaired: parsed.repaired };
}

export interface SyncPayloadResult {
  payload: string;
  mode: "generated" | "synced";
  added: string[];
  removed: string[];
  changed: boolean;
}

function isPlainObject(val: unknown): val is Record<string, any> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function isTemplateValue(val: unknown, sentinelTokens: Set<string>): boolean {
  if (typeof val !== "string") return false;
  return sentinelTokens.has(val) || /\{\{[\s\S]*\}\}/.test(val);
}

/**
 * Reconcile an existing JSON payload template against a schema skeleton:
 * - Preserves all existing user values (including quoted and unquoted `{{ ... }}` templates)
 * - Adds parameters present in the schema but missing in the existing payload
 * - Deletes parameters present in the existing payload but absent from the schema
 * - Leaves free-form nested empty-object fields (`map<K, V>`, `google.protobuf.Struct`) intact
 * - Reconciles `repeated` message arrays item-by-item against the schema element skeleton
 * Falls back to full generation when current input is empty, `{}`, standalone `{{ ... }}`, or unparseable.
 */
export function syncPayloadWithSchema(
  currentRaw: string,
  schemaRaw: string
): SyncPayloadResult {
  const schemaParsed = parseTemplateJson((schemaRaw ?? "").trim() || "{}", "SCH_");
  if (!schemaParsed.ok || !isPlainObject(schemaParsed.value)) {
    return {
      payload: schemaRaw,
      mode: "generated",
      added: [],
      removed: [],
      changed: currentRaw !== schemaRaw,
    };
  }

  const schemaObj = schemaParsed.value;
  const schemaKeys = Object.keys(schemaObj);
  const trimmedCurrent = (currentRaw ?? "").trim();

  const fallbackGenerate = (): SyncPayloadResult => {
    const formattedSchema = restoreSentinels(
      JSON.stringify(schemaObj, null, 2),
      schemaParsed.sentinels
    );
    return {
      payload: formattedSchema,
      mode: "generated",
      added: schemaKeys,
      removed: [],
      changed: currentRaw !== formattedSchema,
    };
  };

  if (!trimmedCurrent || /^\{\{\s*[^{}]+?\s*\}\}$/.test(trimmedCurrent)) {
    return fallbackGenerate();
  }

  const currentParsed = parseTemplateJson(trimmedCurrent, "CUR_");
  if (!currentParsed.ok || !isPlainObject(currentParsed.value)) {
    return fallbackGenerate();
  }

  const currentObj = currentParsed.value;
  if (Object.keys(currentObj).length === 0 && schemaKeys.length > 0) {
    return fallbackGenerate();
  }

  const allSentinels = [...currentParsed.sentinels, ...schemaParsed.sentinels];
  const sentinelTokens = new Set(allSentinels.map((s) => s.token));
  const added: string[] = [];
  const removed: string[] = [];

  const reconcileObject = (
    cur: Record<string, any>,
    sch: Record<string, any>,
    pathPrefix: string,
    depth: number
  ): Record<string, any> => {
    const schKeys = Object.keys(sch);
    if (schKeys.length === 0) {
      if (depth > 0) {
        // Nested empty object represents a map<K, V> or google.protobuf.Struct — preserve user keys
        return cur;
      }
      for (const k of Object.keys(cur)) {
        removed.push(pathPrefix ? `${pathPrefix}.${k}` : k);
      }
      return {};
    }

    const result: Record<string, any> = {};
    for (const key of schKeys) {
      const schemaVal = sch[key];
      const fieldPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (!Object.prototype.hasOwnProperty.call(cur, key)) {
        added.push(fieldPath);
        result[key] = schemaVal;
        continue;
      }

      const existingVal = cur[key];
      if (isTemplateValue(existingVal, sentinelTokens)) {
        result[key] = existingVal;
      } else if (isPlainObject(existingVal) && isPlainObject(schemaVal)) {
        result[key] = reconcileObject(existingVal, schemaVal, fieldPath, depth + 1);
      } else if (
        Array.isArray(existingVal) &&
        Array.isArray(schemaVal) &&
        schemaVal.length === 1 &&
        isPlainObject(schemaVal[0]) &&
        Object.keys(schemaVal[0]).length > 0
      ) {
        result[key] = existingVal.map((item, idx) =>
          isPlainObject(item)
            ? reconcileObject(item, schemaVal[0], `${fieldPath}[${idx}]`, depth + 1)
            : item
        );
      } else {
        result[key] = existingVal;
      }
    }

    for (const key of Object.keys(cur)) {
      if (!Object.prototype.hasOwnProperty.call(sch, key)) {
        removed.push(pathPrefix ? `${pathPrefix}.${key}` : key);
      }
    }

    return result;
  };

  const merged = reconcileObject(currentObj, schemaObj, "", 0);
  const formatted = restoreSentinels(JSON.stringify(merged, null, 2), allSentinels);

  return {
    payload: formatted,
    mode: "synced",
    added,
    removed,
    changed: formatted !== currentRaw,
  };
}

export interface ResolvedGrpcStepSchema {
  parsedProto: ParsedProto;
  service: ProtoService;
  method: ProtoMethod;
  requestType: string;
}

export interface GrpcRequestSchemaField {
  name: string;
  typeLabel: string;
  repeated: boolean;
  optional: boolean;
  nestedFields?: string[];
  enumValues?: string[];
}

export interface GrpcRequestSchemaInfo {
  requestType: string;
  fields: GrpcRequestSchemaField[];
}

/**
 * Extract displayable request field metadata from a resolved gRPC step schema.
 */
export function extractGrpcRequestSchemaInfo(
  resolved: ResolvedGrpcStepSchema | null
): GrpcRequestSchemaInfo | null {
  if (!resolved?.parsedProto?.messageTypes) return null;
  const pp = resolved.parsedProto;
  const reqType = String(resolved.method.requestType || "");
  const cleanType = reqType.replace(/^\./, "");
  const rawFields = pp.messageTypes[reqType] || pp.messageTypes[cleanType];
  if (!Array.isArray(rawFields)) return null;

  const fields: GrpcRequestSchemaField[] = rawFields.map((f: any) => {
    const fType = String(f.type || "").replace(/^\./, "");
    const nestedDef =
      !f.enumValues && !f.mapKey
        ? pp.messageTypes[f.type] || pp.messageTypes[fType]
        : undefined;
    const nestedFields =
      Array.isArray(nestedDef) && !fType.startsWith("google.protobuf.")
        ? nestedDef.map((nf: any) => String(nf.name))
        : undefined;
    const enumValues = Array.isArray(f.enumValues)
      ? (f.enumValues as string[])
      : undefined;
    const mapLabel = f.mapKey
      ? `map<${f.mapKey}, ${f.mapValue || "any"}>`
      : undefined;
    const typeLabel = mapLabel
      ? mapLabel
      : `${fType}${f.repeated ? "[]" : ""}`;
    return {
      name: String(f.name),
      typeLabel,
      repeated: Boolean(f.repeated),
      optional: Boolean(f.optional),
      nestedFields,
      enumValues,
    };
  });

  return {
    requestType: cleanType,
    fields,
  };
}

/**
 * Resolve a gRPC step's parsed schema, service, and method using the same precedence
 * as `GrpcMethodPicker`.
 */
export function resolveGrpcStepSchema(
  step: any,
  connections: any[] = [],
  savedProtos: any[] = [],
  fallbackProto: ParsedProto | null = null
): ResolvedGrpcStepSchema | null {
  if (!step?.serviceName || !step?.methodName) return null;

  const isCustom =
    step.connectionMode === "custom"
      ? true
      : step.connectionMode === "saved"
        ? false
        : step.connectionId
          ? false
          : step.serverAddress
            ? true
            : !connections.some((c: any) => c?.type === "grpc");

  const conn = !isCustom
    ? connections.find((c: any) => c?.id === step.connectionId && c?.type === "grpc")
    : undefined;

  let parsedProto: ParsedProto | null = null;

  const manualProtoId = step.grpcProtoId || "";
  if (manualProtoId) {
    const saved = savedProtos.find((p: any) => p?.id === manualProtoId);
    if (saved?.content) {
      try {
        parsedProto = parseProtoContent(saved.content);
      } catch {}
    }
  }

  if (!parsedProto && step.grpcParsedProto?.services) {
    parsedProto = step.grpcParsedProto as ParsedProto;
  }

  if (!parsedProto && conn?.protoId) {
    const saved = savedProtos.find((p: any) => p?.id === conn.protoId);
    if (saved?.content) {
      try {
        parsedProto = parseProtoContent(saved.content);
      } catch {}
    }
  }

  if (!parsedProto && step.protoContent) {
    try {
      parsedProto = parseProtoContent(step.protoContent);
    } catch {}
  }

  if (!parsedProto && fallbackProto) {
    parsedProto = fallbackProto;
  }

  if (!parsedProto?.services) return null;

  const service = parsedProto.services.find((s) => s.fullName === step.serviceName);
  if (!service) return null;
  const method = service.methods?.find((m) => m.name === step.methodName);
  if (!method) return null;

  return {
    parsedProto,
    service,
    method,
    requestType: String(method.requestType || "").replace(/^\./, ""),
  };
}

/**
 * Generate a formatted JSON skeleton for a gRPC step from its resolved schema.
 */
export function generateGrpcPayloadFromSchema(
  step: any,
  connections: any[] = [],
  savedProtos: any[] = [],
  fallbackProto: ParsedProto | null = null
): { payload: string; requestType: string } | null {
  const resolved = resolveGrpcStepSchema(step, connections, savedProtos, fallbackProto);
  if (!resolved) return null;
  const skeleton = generateSkeleton(resolved.parsedProto.messageTypes, resolved.method.requestType);
  return {
    payload: JSON.stringify(skeleton, null, 2),
    requestType: resolved.requestType,
  };
}

const SKIP_VAR_PREFIXES = ["steps.", "auth.", "oauth.", "connections.", "$user."];

/**
 * Generate a JSON payload template for an HTTP/REST step when a schema/template is known:
 * 1. Saved HTTP connection's default `body` template (formatted via `magicFormatPayload`)
 * 2. Known downstream variables (`step.variables`, `workflowVariables`, or `{{ ... }}` in `step.restUrl`)
 */
export function generateHttpPayloadTemplate(
  step: any,
  connections: any[] = [],
  workflowVariables: Array<{ name?: string; direction?: string }> = []
): { payload: string; sourceLabel: string } | null {
  if (!step) return null;

  // Priority 1: saved HTTP connection body template
  if (step.connectionMode !== "custom" && step.connectionId) {
    const conn = connections.find((c: any) => c?.id === step.connectionId && c?.type === "http");
    const connBody = typeof conn?.body === "string" ? conn.body.trim() : "";
    if (connBody) {
      const formatted = magicFormatPayload(connBody);
      return {
        payload: formatted.ok ? formatted.formatted : connBody,
        sourceLabel: conn.name || "HTTP Connection",
      };
    }
  }

  // Priority 2: known downstream variables / URL template params
  const fields: Record<string, string> = {};
  const addVar = (rawName: string | undefined) => {
    const rawRef = String(rawName || "").trim();
    if (!rawRef) return;
    if (SKIP_VAR_PREFIXES.some((p) => rawRef.startsWith(p))) return;
    const key = rawRef
      .replace(/^(form|dashboard_form|variables)\./, "")
      .replace(/[^a-zA-Z0-9_]/g, "_")
      .replace(/^_+|_+$/g, "");
    if (!key || key in fields) return;
    fields[key] = `{{ ${rawRef} }}`;
  };

  for (const v of Array.isArray(step.variables) ? step.variables : []) {
    if (v?.direction !== "up") addVar(v?.name);
  }
  for (const v of Array.isArray(workflowVariables) ? workflowVariables : []) {
    if (v?.direction !== "up") addVar(v?.name);
  }
  if (typeof step.restUrl === "string" && step.restUrl.includes("{{")) {
    for (const match of step.restUrl.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
      addVar(match[1]);
    }
  }

  if (Object.keys(fields).length > 0) {
    return {
      payload: JSON.stringify(fields, null, 2),
      sourceLabel: "Variables",
    };
  }

  return null;
}
