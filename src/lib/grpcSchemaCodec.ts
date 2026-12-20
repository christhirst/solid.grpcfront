import protobuf from "protobufjs";
import descriptor from "protobufjs/ext/descriptor/index.js";
import {
  isProtoStructFormat,
  protoStructToJson,
  protoValueToJson,
} from "~/lib/authzenProto";

const INTEGER_32_TYPES = new Set([
  "int32",
  "uint32",
  "sint32",
  "fixed32",
  "sfixed32",
]);

const INTEGER_64_TYPES = new Set([
  "int64",
  "uint64",
  "sint64",
  "fixed64",
  "sfixed64",
]);

const FLOAT_TYPES = new Set(["float", "double"]);

const WRAPPER_TYPES = new Set([
  "google.protobuf.StringValue",
  "google.protobuf.BoolValue",
  "google.protobuf.Int32Value",
  "google.protobuf.UInt32Value",
  "google.protobuf.Int64Value",
  "google.protobuf.UInt64Value",
  "google.protobuf.FloatValue",
  "google.protobuf.DoubleValue",
  "google.protobuf.BytesValue",
]);

const WELL_KNOWN_TYPES = new Set([
  "google.protobuf.Struct",
  "google.protobuf.Value",
  "google.protobuf.ListValue",
  "google.protobuf.Timestamp",
  "google.protobuf.Duration",
  "google.protobuf.FieldMask",
  "google.protobuf.Empty",
  ...WRAPPER_TYPES,
]);

export function toSnakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

export function toCamelCase(name: string): string {
  return name.replace(/_([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

export function normalizeTypeFullName(
  type: protobuf.Type | protobuf.Enum | null | undefined
): string {
  return type?.fullName?.replace(/^\./, "") ?? "";
}

export function isWellKnownType(fullName: string): boolean {
  return WELL_KNOWN_TYPES.has(fullName.replace(/^\./, ""));
}

function isPlainRecord(val: unknown): val is Record<string, any> {
  return (
    val !== null &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    !(val instanceof Date) &&
    !(val instanceof Uint8Array)
  );
}

function lookupInputValue(
  input: Record<string, any>,
  fieldName: string
): { found: boolean; value: any } {
  if (Object.prototype.hasOwnProperty.call(input, fieldName)) {
    return { found: true, value: input[fieldName] };
  }
  const camel = toCamelCase(fieldName);
  if (camel !== fieldName && Object.prototype.hasOwnProperty.call(input, camel)) {
    return { found: true, value: input[camel] };
  }
  const snake = toSnakeCase(fieldName);
  if (snake !== fieldName && Object.prototype.hasOwnProperty.call(input, snake)) {
    return { found: true, value: input[snake] };
  }
  return { found: false, value: undefined };
}

function findObjectKey(
  obj: Record<string, any>,
  fieldName: string
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(obj, fieldName)) return fieldName;
  const camel = toCamelCase(fieldName);
  if (camel !== fieldName && Object.prototype.hasOwnProperty.call(obj, camel)) {
    return camel;
  }
  const snake = toSnakeCase(fieldName);
  if (snake !== fieldName && Object.prototype.hasOwnProperty.call(obj, snake)) {
    return snake;
  }
  return undefined;
}

function isProto3OptionalField(field: protobuf.Field): boolean {
  if ((field.options as any)?.proto3_optional === true) return true;
  if (
    field.partOf &&
    field.partOf.name.startsWith("_") &&
    field.partOf.fieldsArray.length === 1
  ) {
    return true;
  }
  return false;
}

/**
 * Checks whether a field represents a protobuf `map<K, V>` encoded as a repeated
 * synthetic `*Entry` nested message (as produced by `protobuf.Root.fromDescriptor`).
 */
export function isDescriptorMapField(field: protobuf.Field): boolean {
  if (!field.repeated || !(field.resolvedType instanceof protobuf.Type)) {
    return false;
  }
  const rt = field.resolvedType;
  return Boolean(
    rt.options?.map_entry &&
      rt.fieldsArray.length === 2 &&
      rt.fields?.key &&
      rt.fields?.value &&
      rt.parent === field.parent
  );
}

/**
 * Checks whether a `protobuf.Type` is a synthetic `map<K, V>` entry message.
 */
export function isSyntheticMapEntryType(type: protobuf.Type): boolean {
  return Boolean(
    type.options?.map_entry &&
      type.fieldsArray.length === 2 &&
      type.fields?.key &&
      type.fields?.value
  );
}

function isProtoValueShape(val: any): boolean {
  if (!isPlainRecord(val)) return false;
  const keys = Object.keys(val);
  if (keys.length === 0) return false;
  const allowed = new Set([
    "null_value",
    "nullValue",
    "number_value",
    "numberValue",
    "string_value",
    "stringValue",
    "bool_value",
    "boolValue",
    "struct_value",
    "structValue",
    "list_value",
    "listValue",
    "kind",
  ]);
  return keys.every((k) => allowed.has(k));
}

function coerceBytes(val: unknown): Uint8Array | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof Buffer !== "undefined") {
    if (Buffer.isBuffer(val)) return val;
    if (val instanceof Uint8Array) return Buffer.from(val);
    if (Array.isArray(val) && val.every((n) => typeof n === "number")) {
      return Buffer.from(val);
    }
    if (typeof val === "string") {
      const normalized = val.trim().replace(/-/g, "+").replace(/_/g, "/");
      return Buffer.from(normalized, "base64");
    }
    return undefined;
  }
  if (val instanceof Uint8Array) return val;
  if (Array.isArray(val) && val.every((n) => typeof n === "number")) {
    return new Uint8Array(val);
  }
  if (typeof val === "string") {
    const normalized = val.trim().replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(normalized);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return undefined;
}

function bytesToBase64(val: unknown): string {
  if (typeof val === "string") return val;
  if (typeof Buffer !== "undefined") {
    if (Buffer.isBuffer(val)) return val.toString("base64");
    if (val instanceof Uint8Array) return Buffer.from(val).toString("base64");
  }
  if (val instanceof Uint8Array) {
    let bin = "";
    for (let i = 0; i < val.length; i++) bin += String.fromCharCode(val[i]);
    return btoa(bin);
  }
  return String(val ?? "");
}

function coerceScalar(scalarType: string, val: unknown): any {
  if (val === undefined || val === null) return undefined;

  if (scalarType === "string") {
    if (typeof val === "string") return val;
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  }

  if (scalarType === "bool") {
    if (typeof val === "boolean") return val;
    if (typeof val === "number") return val !== 0;
    if (typeof val === "string") {
      const norm = val.trim().toLowerCase();
      if (norm === "true" || norm === "1" || norm === "yes" || norm === "on") {
        return true;
      }
      if (
        norm === "false" ||
        norm === "0" ||
        norm === "no" ||
        norm === "off" ||
        norm === ""
      ) {
        return false;
      }
      return Boolean(norm);
    }
    return Boolean(val);
  }

  if (INTEGER_32_TYPES.has(scalarType)) {
    if (typeof val === "string" && val.trim() === "") return undefined;
    const num = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(num)) return undefined;
    const truncated = Math.trunc(num);
    if (scalarType === "uint32" || scalarType === "fixed32") {
      return truncated >>> 0;
    }
    return truncated | 0;
  }

  if (INTEGER_64_TYPES.has(scalarType)) {
    if (typeof val === "bigint") return val.toString(10);
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return undefined;
      return String(Math.trunc(val));
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) return undefined;
      if (/^-?\d+$/.test(trimmed)) return trimmed;
      const num = Number(trimmed);
      if (Number.isFinite(num)) return String(Math.trunc(num));
      return undefined;
    }
    if (typeof val === "boolean") return val ? "1" : "0";
    return undefined;
  }

  if (FLOAT_TYPES.has(scalarType)) {
    if (typeof val === "string" && val.trim() === "") return undefined;
    const num = typeof val === "number" ? val : Number(val);
    return Number.isFinite(num) ? num : undefined;
  }

  if (scalarType === "bytes") {
    return coerceBytes(val);
  }

  return val;
}

function coerceEnumValue(enumType: protobuf.Enum, val: unknown): number | string | undefined {
  if (val === undefined || val === null) return undefined;

  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return undefined;

    if (Object.prototype.hasOwnProperty.call(enumType.values, trimmed)) {
      return trimmed;
    }

    const lower = trimmed.toLowerCase();
    for (const key of Object.keys(enumType.values)) {
      if (key.toLowerCase() === lower) {
        return key;
      }
    }

    if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isFinite(parsed)) return parsed;
    }

    return undefined;
  }

  if (typeof val === "number" && Number.isFinite(val)) {
    return Math.trunc(val);
  }

  return undefined;
}

function valueTypeUsesCamelCase(type: protobuf.Type | null | undefined): boolean {
  if (!type) return false;
  return Boolean(
    type.fields?.stringValue ||
      type.fields?.nullValue ||
      type.fields?.structValue ||
      type.fields?.listValue
  );
}

function isDescriptorStructFormat(val: any): boolean {
  if (!isPlainRecord(val) || !Array.isArray(val.fields)) return false;
  if (Object.keys(val).length !== 1) return false;
  return val.fields.every(
    (entry: any) => isPlainRecord(entry) && typeof entry.key === "string" && "value" in entry
  );
}

function unwrapProtoValue(val: any): any {
  if (val === null || val === undefined) return null;
  if (typeof val !== "object" || Array.isArray(val)) return val;
  if (Object.keys(val).length === 0) return null;

  if ("string_value" in val && val.string_value !== undefined) return val.string_value;
  if ("stringValue" in val && val.stringValue !== undefined) return val.stringValue;
  if ("number_value" in val && val.number_value !== undefined) return val.number_value;
  if ("numberValue" in val && val.numberValue !== undefined) return val.numberValue;
  if ("bool_value" in val && val.bool_value !== undefined) return val.bool_value;
  if ("boolValue" in val && val.boolValue !== undefined) return val.boolValue;
  if (
    ("null_value" in val && val.null_value !== undefined) ||
    ("nullValue" in val && val.nullValue !== undefined)
  ) {
    return null;
  }
  if ("struct_value" in val && val.struct_value !== undefined) {
    return unwrapProtoStruct(val.struct_value);
  }
  if ("structValue" in val && val.structValue !== undefined) {
    return unwrapProtoStruct(val.structValue);
  }
  if ("list_value" in val && val.list_value !== undefined) {
    const values = Array.isArray(val.list_value?.values) ? val.list_value.values : [];
    return values.map((v: any) => unwrapProtoValue(v));
  }
  if ("listValue" in val && val.listValue !== undefined) {
    const values = Array.isArray(val.listValue?.values) ? val.listValue.values : [];
    return values.map((v: any) => unwrapProtoValue(v));
  }
  if (isDescriptorStructFormat(val) || isProtoStructFormat(val)) {
    return unwrapProtoStruct(val);
  }
  return protoValueToJson(val);
}

function unwrapProtoStruct(val: any): Record<string, any> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return {};
  if (Array.isArray(val.fields) && Object.keys(val).length === 1) {
    const out: Record<string, any> = {};
    for (const entry of val.fields) {
      if (isPlainRecord(entry) && entry.key !== undefined) {
        out[String(entry.key)] = unwrapProtoValue(entry.value);
      }
    }
    return out;
  }
  if (isProtoStructFormat(val)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.fields)) {
      out[k] = unwrapProtoValue(v);
    }
    return out;
  }
  return protoStructToJson(val);
}

function coerceProtoValueForType(
  valueType: protobuf.Type | null | undefined,
  rawVal: unknown
): Record<string, any> {
  const plain = isProtoValueShape(rawVal) ? unwrapProtoValue(rawVal) : rawVal;
  const camel = valueTypeUsesCamelCase(valueType);

  if (plain === null || plain === undefined) {
    return camel ? { nullValue: 0 } : { null_value: 0 };
  }
  if (typeof plain === "boolean") {
    return camel ? { boolValue: plain } : { bool_value: plain };
  }
  if (typeof plain === "number") {
    const num = Number.isFinite(plain) ? plain : 0;
    return camel ? { numberValue: num } : { number_value: num };
  }
  if (typeof plain === "string") {
    return camel ? { stringValue: plain } : { string_value: plain };
  }
  if (Array.isArray(plain)) {
    const listVal = {
      values: plain.map((item) => coerceProtoValueForType(valueType, item)),
    };
    return camel ? { listValue: listVal } : { list_value: listVal };
  }
  if (typeof plain === "object") {
    const structType = valueType?.fields?.structValue?.resolvedType as protobuf.Type | undefined ??
      valueType?.fields?.struct_value?.resolvedType as protobuf.Type | undefined;
    const structVal = coerceProtoStructForType(structType, valueType, plain);
    return camel ? { structValue: structVal } : { struct_value: structVal };
  }
  return camel
    ? { stringValue: String(plain) }
    : { string_value: String(plain) };
}

function coerceProtoStructForType(
  structType: protobuf.Type | null | undefined,
  explicitValueType: protobuf.Type | null | undefined,
  rawObj: unknown
): { fields: Record<string, any> | Array<{ key: string; value: Record<string, any> }> } {
  const fieldsField = structType?.fields?.fields;
  const usesDescriptorEntries = Boolean(
    fieldsField && isDescriptorMapField(fieldsField)
  );
  const descriptorEntryValueField = usesDescriptorEntries
    ? (fieldsField!.resolvedType as protobuf.Type).fields?.value
    : undefined;
  const valueType =
    explicitValueType ??
    (descriptorEntryValueField?.resolvedType as protobuf.Type | undefined) ??
    (fieldsField?.resolvedType as protobuf.Type | undefined) ??
    null;

  if (!isPlainRecord(rawObj)) {
    return { fields: usesDescriptorEntries ? [] : {} };
  }

  const plainObj =
    isDescriptorStructFormat(rawObj) || isProtoStructFormat(rawObj)
      ? unwrapProtoStruct(rawObj)
      : rawObj;

  if (usesDescriptorEntries) {
    const entries: Array<{ key: string; value: Record<string, any> }> = [];
    for (const [k, v] of Object.entries(plainObj)) {
      if (v === undefined) continue;
      entries.push({ key: k, value: coerceProtoValueForType(valueType, v) });
    }
    return { fields: entries };
  }

  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(plainObj)) {
    if (v === undefined) continue;
    fields[k] = coerceProtoValueForType(valueType, v);
  }
  return { fields };
}

function coerceProtoListValueForType(
  listType: protobuf.Type | null | undefined,
  rawVal: unknown
): { values: Record<string, any>[] } {
  const valueType =
    (listType?.fields?.values?.resolvedType as protobuf.Type | undefined) ?? null;

  let items: unknown[] = [];
  if (Array.isArray(rawVal)) {
    items = rawVal;
  } else if (isPlainRecord(rawVal) && Array.isArray(rawVal.values)) {
    items = rawVal.values;
  } else if (rawVal !== null && rawVal !== undefined) {
    items = [rawVal];
  }

  return {
    values: items.map((item) => coerceProtoValueForType(valueType, item)),
  };
}

function normalizeTimestampSecondsAndNanos(
  secondsNum: number,
  nanosNum: number
): { seconds: string; nanos: number } {
  let totalSeconds = Math.trunc(secondsNum);
  let nanos = Math.trunc(nanosNum);
  if (nanos >= 1_000_000_000 || nanos <= -1_000_000_000) {
    totalSeconds += Math.trunc(nanos / 1_000_000_000);
    nanos %= 1_000_000_000;
  }
  if (nanos < 0) {
    totalSeconds -= 1;
    nanos += 1_000_000_000;
  }
  return { seconds: String(totalSeconds), nanos };
}

function coerceTimestamp(rawVal: unknown): { seconds: string; nanos: number } | undefined {
  if (rawVal === undefined || rawVal === null) return undefined;

  if (rawVal instanceof Date) {
    const ms = rawVal.getTime();
    if (Number.isNaN(ms)) return undefined;
    const sec = Math.floor(ms / 1000);
    const nanos = Math.round((ms - sec * 1000) * 1_000_000);
    return normalizeTimestampSecondsAndNanos(sec, nanos);
  }

  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal)) return undefined;
    const secFloat = Math.abs(rawVal) >= 1e11 ? rawVal / 1000 : rawVal;
    const sec = Math.floor(secFloat);
    const nanos = Math.round((secFloat - sec) * 1_000_000_000);
    return normalizeTimestampSecondsAndNanos(sec, nanos);
  }

  if (typeof rawVal === "string") {
    const trimmed = rawVal.trim();
    if (!trimmed) return undefined;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return coerceTimestamp(Number(trimmed));
    }
    const ms = Date.parse(trimmed);
    if (Number.isNaN(ms)) return undefined;
    const sec = Math.floor(ms / 1000);
    const fracMatch = trimmed.match(/\.(\d+)/);
    const nanos = fracMatch
      ? Number.parseInt(fracMatch[1].padEnd(9, "0").slice(0, 9), 10)
      : Math.round((ms - sec * 1000) * 1_000_000);
    return normalizeTimestampSecondsAndNanos(sec, nanos);
  }

  if (isPlainRecord(rawVal)) {
    const rawSec = rawVal.seconds ?? 0;
    const rawNanos = rawVal.nanos ?? 0;
    const secNum = typeof rawSec === "string" && /^-?\d+$/.test(rawSec.trim())
      ? Number(rawSec.trim())
      : Number(rawSec);
    const nanosNum = Number(rawNanos);
    if (!Number.isFinite(secNum) || !Number.isFinite(nanosNum)) return undefined;
    return normalizeTimestampSecondsAndNanos(secNum, nanosNum);
  }

  return undefined;
}

function normalizeDurationSign(
  secondsNum: number,
  nanosNum: number
): { seconds: string; nanos: number } {
  let sec = Math.trunc(secondsNum);
  let nanos = Math.trunc(nanosNum);
  if (nanos >= 1_000_000_000 || nanos <= -1_000_000_000) {
    sec += Math.trunc(nanos / 1_000_000_000);
    nanos %= 1_000_000_000;
  }
  if (sec > 0 && nanos < 0) {
    sec -= 1;
    nanos += 1_000_000_000;
  } else if (sec < 0 && nanos > 0) {
    sec += 1;
    nanos -= 1_000_000_000;
  }
  return { seconds: String(sec), nanos };
}

function coerceDuration(rawVal: unknown): { seconds: string; nanos: number } | undefined {
  if (rawVal === undefined || rawVal === null) return undefined;

  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal)) return undefined;
    const sec = Math.trunc(rawVal);
    const nanos = Math.round((rawVal - sec) * 1_000_000_000);
    return normalizeDurationSign(sec, nanos);
  }

  if (typeof rawVal === "string") {
    const trimmed = rawVal.trim();
    if (!trimmed) return undefined;

    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return coerceDuration(Number(trimmed));
    }

    const unitFactors: Record<string, number> = {
      ns: 1e-9,
      us: 1e-6,
      "µs": 1e-6,
      ms: 1e-3,
      s: 1,
      m: 60,
      h: 3600,
    };

    const signMatch = trimmed.match(/^([+-])?(.*)$/);
    const globalSign = signMatch?.[1] === "-" ? -1 : 1;
    const body = (signMatch?.[2] ?? "").trim();
    const tokenRe = /(\d+(?:\.\d+)?)\s*(ns|us|µs|ms|s|m|h)/gi;
    let totalSeconds = 0;
    let consumed = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(body)) !== null) {
      if (match.index !== consumed && body.slice(consumed, match.index).trim() !== "") {
        return undefined;
      }
      const val = Number(match[1]);
      const factor = unitFactors[match[2].toLowerCase()];
      if (!Number.isFinite(val) || !factor) return undefined;
      totalSeconds += val * factor;
      consumed = match.index + match[0].length;
    }
    if (consumed === 0 || body.slice(consumed).trim() !== "") return undefined;
    return coerceDuration(globalSign * totalSeconds);
  }

  if (isPlainRecord(rawVal)) {
    const rawSec = rawVal.seconds ?? 0;
    const rawNanos = rawVal.nanos ?? 0;
    const secNum = typeof rawSec === "string" && /^-?\d+$/.test(rawSec.trim())
      ? Number(rawSec.trim())
      : Number(rawSec);
    const nanosNum = Number(rawNanos);
    if (!Number.isFinite(secNum) || !Number.isFinite(nanosNum)) return undefined;
    return normalizeDurationSign(secNum, nanosNum);
  }

  return undefined;
}

function coerceFieldMask(rawVal: unknown): { paths: string[] } | undefined {
  if (rawVal === undefined || rawVal === null) return undefined;
  if (Array.isArray(rawVal)) {
    return {
      paths: rawVal
        .map((p) => String(p ?? "").trim())
        .filter((p) => p.length > 0),
    };
  }
  if (typeof rawVal === "string") {
    return {
      paths: rawVal
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0),
    };
  }
  if (isPlainRecord(rawVal) && Array.isArray(rawVal.paths)) {
    return {
      paths: rawVal.paths
        .map((p: unknown) => String(p ?? "").trim())
        .filter((p: string) => p.length > 0),
    };
  }
  return { paths: [] };
}

function coerceWrapperType(fullName: string, rawVal: unknown): { value: any } | undefined {
  if (rawVal === undefined || rawVal === null) return undefined;
  const unwrapped =
    isPlainRecord(rawVal) && Object.prototype.hasOwnProperty.call(rawVal, "value")
      ? rawVal.value
      : rawVal;
  if (unwrapped === undefined || unwrapped === null) return undefined;

  const scalarMap: Record<string, string> = {
    "google.protobuf.StringValue": "string",
    "google.protobuf.BoolValue": "bool",
    "google.protobuf.Int32Value": "int32",
    "google.protobuf.UInt32Value": "uint32",
    "google.protobuf.Int64Value": "int64",
    "google.protobuf.UInt64Value": "uint64",
    "google.protobuf.FloatValue": "float",
    "google.protobuf.DoubleValue": "double",
    "google.protobuf.BytesValue": "bytes",
  };
  const scalarType = scalarMap[fullName];
  if (!scalarType) return undefined;
  const coerced = coerceScalar(scalarType, unwrapped);
  return coerced === undefined ? undefined : { value: coerced };
}

function coerceWellKnownType(
  fullName: string,
  type: protobuf.Type,
  rawVal: unknown
): any {
  switch (fullName) {
    case "google.protobuf.Empty":
      return {};
    case "google.protobuf.Struct":
      return rawVal === undefined || rawVal === null
        ? undefined
        : coerceProtoStructForType(type, null, rawVal);
    case "google.protobuf.Value":
      return coerceProtoValueForType(type, rawVal);
    case "google.protobuf.ListValue":
      return rawVal === undefined || rawVal === null
        ? undefined
        : coerceProtoListValueForType(type, rawVal);
    case "google.protobuf.Timestamp":
      return coerceTimestamp(rawVal);
    case "google.protobuf.Duration":
      return coerceDuration(rawVal);
    case "google.protobuf.FieldMask":
      return coerceFieldMask(rawVal);
    default:
      if (WRAPPER_TYPES.has(fullName)) {
        return coerceWrapperType(fullName, rawVal);
      }
      return undefined;
  }
}

function describeExpectedMessageShape(type: protobuf.Type): string {
  const names = type.fieldsArray.map((f) => f.name);
  if (names.length === 0) return "{}";
  const preview = names.slice(0, 8).join(", ");
  return `{ ${preview}${names.length > 8 ? ", ..." : ""} }`;
}

function coerceFieldValue(
  field: protobuf.Field,
  val: unknown,
  fieldPath?: string
): any {
  const resolved = field.resolvedType;
  if (resolved instanceof protobuf.Type) {
    const fullName = normalizeTypeFullName(resolved);
    if (isWellKnownType(fullName)) {
      return coerceWellKnownType(fullName, resolved, val);
    }
    if (!isPlainRecord(val)) {
      if (val === null || val === undefined || val === "") {
        return undefined;
      }
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed) return undefined;
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch (parseErr: any) {
            const loc = fieldPath || field.name;
            const err: any = new Error(
              `Invalid JSON object string for gRPC field '${loc}' ('${fullName || resolved.name}'): ${parseErr?.message || String(parseErr)}`
            );
            err.errorSource = "client_schema";
            throw err;
          }
          if (isPlainRecord(parsed)) {
            return coerceGrpcRequest(resolved, parsed, fieldPath);
          }
        }
      }
      const actualType = Array.isArray(val) ? "array" : typeof val;
      const loc = fieldPath || field.name;
      const err: any = new Error(
        `Invalid value for gRPC field '${loc}': expected JSON object matching '${fullName || resolved.name}' (${describeExpectedMessageShape(resolved)}), got ${actualType}.`
      );
      err.errorSource = "client_schema";
      throw err;
    }
    return coerceGrpcRequest(resolved, val, fieldPath);
  }
  if (resolved instanceof protobuf.Enum) {
    return coerceEnumValue(resolved, val);
  }
  return coerceScalar(field.type, val);
}

/**
 * Inspect whether a cached base64 FileDescriptorSet is compatible with a gRPC request
 * (i.e., contains the service/method and recognizes all top-level payload keys).
 * Used to detect stale cached reflection schemas when a remote gRPC server adds new fields.
 */
export function inspectDescriptorRequestCompatibility(
  descriptorSetBase64: string,
  serviceName: string,
  methodName: string,
  payload: unknown
): { methodMissing: boolean; unknownKeys: string[] } {
  if (!descriptorSetBase64 || !serviceName || !methodName) {
    return { methodMissing: false, unknownKeys: [] };
  }
  try {
    const fds = descriptor.FileDescriptorSet.decode(
      Buffer.from(descriptorSetBase64, "base64")
    );
    const root = (
      protobuf.Root as typeof protobuf.Root & {
        fromDescriptor(value: protobuf.Message): protobuf.Root;
      }
    ).fromDescriptor(fds);
    root.resolveAll();

    const cleanSvc = serviceName.replace(/^\./, "").trim();
    const svc = root.lookupService(cleanSvc);
    const method =
      svc?.methods?.[methodName] ||
      Object.values(svc?.methods || {}).find(
        (m) => m.name.toLowerCase() === methodName.toLowerCase()
      );
    if (!method || !method.resolvedRequestType) {
      return { methodMissing: true, unknownKeys: [] };
    }
    if (!isPlainRecord(payload)) {
      return { methodMissing: false, unknownKeys: [] };
    }
    const reqType = method.resolvedRequestType;
    if (isWellKnownType(normalizeTypeFullName(reqType))) {
      return { methodMissing: false, unknownKeys: [] };
    }
    const known = new Set<string>();
    for (const f of reqType.fieldsArray) {
      known.add(f.name);
      known.add(toCamelCase(f.name));
      known.add(toSnakeCase(f.name));
    }
    const unknownKeys = Object.keys(payload).filter((k) => !known.has(k));
    return { methodMissing: false, unknownKeys };
  } catch {
    return { methodMissing: true, unknownKeys: [] };
  }
}

/**
 * Coerce arbitrary user JSON into a wire-safe object matching a `protobuf.Type` schema.
 * Handles snake_case/camelCase keys, nulls on optional/oneof fields, scalar/enum/bytes
 * coercions, maps, repeated fields, and Google Well-Known Types across both `.proto`
 * (`keepCase: true`) and reflection (`Root.fromDescriptor`) schemas.
 */
export function coerceGrpcRequest(
  type: protobuf.Type,
  input: unknown,
  pathPrefix = ""
): Record<string, any> {
  const rootFullName = normalizeTypeFullName(type);
  if (isWellKnownType(rootFullName)) {
    return coerceWellKnownType(rootFullName, type, input) ?? {};
  }

  if (!isPlainRecord(input)) {
    return {};
  }

  const out: Record<string, any> = {};
  const chosenOneofs = new Set<string>();

  for (const field of type.fieldsArray) {
    const { found, value } = lookupInputValue(input, field.name);
    if (!found) continue;
    const currentFieldPath = pathPrefix ? `${pathPrefix}.${field.name}` : field.name;

    const isNativeMap = field.map || field instanceof protobuf.MapField;
    const isDescMap = !isNativeMap && isDescriptorMapField(field);
    if (isNativeMap || isDescMap) {
      let keyType = "string";
      let valueResolver: protobuf.Field = field;
      if (isNativeMap) {
        keyType = (field as protobuf.MapField).keyType;
      } else {
        const entryType = field.resolvedType as protobuf.Type;
        keyType = entryType.fields.key.type;
        valueResolver = entryType.fields.value;
      }

      const valFullName = normalizeTypeFullName(valueResolver.resolvedType);
      const isValueWkt = valFullName === "google.protobuf.Value";

      const pairs: Array<[any, any]> = [];
      if (isPlainRecord(value)) {
        for (const [k, v] of Object.entries(value)) {
          pairs.push([k, v]);
        }
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (isPlainRecord(item) && "key" in item) {
            pairs.push([item.key, item.value]);
          }
        }
      } else {
        continue;
      }

      const coercedEntries: Array<[any, any]> = [];
      for (const [rawKey, entryVal] of pairs) {
        if (entryVal === undefined) continue;
        if (entryVal === null && !isValueWkt) continue;

        const coercedKey = coerceScalar(keyType, rawKey);
        if (coercedKey === undefined) continue;

        const coercedEntry = coerceFieldValue(
          valueResolver,
          entryVal,
          `${currentFieldPath}.${String(coercedKey)}`
        );
        if (coercedEntry !== undefined) {
          coercedEntries.push([
            isNativeMap ? String(coercedKey) : coercedKey,
            coercedEntry,
          ]);
        }
      }

      if (isNativeMap) {
        const mapOut: Record<string, any> = {};
        for (const [k, v] of coercedEntries) {
          mapOut[k] = v;
        }
        out[field.name] = mapOut;
      } else {
        out[field.name] = coercedEntries.map(([key, val]) => ({
          key,
          value: val,
        }));
      }
      continue;
    }

    if (field.repeated) {
      if (value === undefined || value === null) continue;
      const elemFullName = normalizeTypeFullName(field.resolvedType);
      const isValueWkt = elemFullName === "google.protobuf.Value";
      let items: unknown[];
      if (Array.isArray(value)) {
        items = value;
      } else if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          try {
            const parsed = JSON.parse(trimmed);
            items = Array.isArray(parsed) ? parsed : [value];
          } catch (parseErr: any) {
            if (field.resolvedType instanceof protobuf.Type && !isWellKnownType(elemFullName)) {
              const err: any = new Error(
                `Invalid JSON array string for gRPC field '${currentFieldPath}' ('${elemFullName || field.resolvedType.name}[]'): ${parseErr?.message || String(parseErr)}`
              );
              err.errorSource = "client_schema";
              throw err;
            }
            items = [value];
          }
        } else {
          items = [value];
        }
      } else {
        items = [value];
      }
      const listOut: any[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item === undefined) continue;
        if (item === null && !isValueWkt) continue;
        const coercedItem = coerceFieldValue(field, item, `${currentFieldPath}[${i}]`);
        if (coercedItem !== undefined) {
          listOut.push(coercedItem);
        }
      }
      out[field.name] = listOut;
      continue;
    }

    const fieldFullName = normalizeTypeFullName(field.resolvedType);
    const isValueWkt = fieldFullName === "google.protobuf.Value";

    if (value === undefined || (value === null && !isValueWkt)) {
      continue;
    }

    // Track non-synthetic oneof groups so we never populate competing alternatives.
    const realOneof =
      field.partOf && !isProto3OptionalField(field) ? field.partOf.name : undefined;
    if (realOneof && chosenOneofs.has(realOneof)) {
      continue;
    }

    const coerced = coerceFieldValue(field, value, currentFieldPath);
    if (coerced !== undefined) {
      out[field.name] = coerced;
      if (realOneof) {
        chosenOneofs.add(realOneof);
      }
    }
  }

  return out;
}

function normalizeTimestampResponse(val: any): any {
  if (typeof val === "string") return val;
  if (!isPlainRecord(val)) return val;
  const rawSec = val.seconds ?? "0";
  const rawNanos = val.nanos ?? 0;
  try {
    const secBig = BigInt(String(rawSec).trim() || "0");
    const nanosNum = Math.trunc(Number(rawNanos) || 0);
    const msBig = secBig * 1000n + BigInt(Math.trunc(nanosNum / 1_000_000));
    const date = new Date(Number(msBig));
    if (Number.isNaN(date.getTime())) return val;
    const subMsNanos = Math.abs(nanosNum % 1_000_000);
    const iso = date.toISOString();
    if (subMsNanos === 0) return iso;
    const totalNanosStr = String(Math.abs(nanosNum)).padStart(9, "0").replace(/0+$/, "");
    return iso.replace(/\.\d+Z$/, `.${totalNanosStr}Z`);
  } catch {
    return val;
  }
}

function normalizeDurationResponse(val: any): any {
  if (typeof val === "string") return val;
  if (!isPlainRecord(val)) return val;
  const rawSec = val.seconds ?? "0";
  const rawNanos = val.nanos ?? 0;
  try {
    const secBig = BigInt(String(rawSec).trim() || "0");
    const nanosNum = Math.trunc(Number(rawNanos) || 0);
    const isNegative = secBig < 0n || nanosNum < 0;
    const absSec = secBig < 0n ? -secBig : secBig;
    const absNanos = Math.abs(nanosNum);
    const sign = isNegative && (absSec > 0n || absNanos > 0) ? "-" : "";
    if (absNanos === 0) {
      return `${sign}${absSec.toString()}s`;
    }
    const frac = String(absNanos).padStart(9, "0").replace(/0+$/, "");
    return `${sign}${absSec.toString()}.${frac}s`;
  } catch {
    return val;
  }
}

function normalizeProtoValueResponse(val: any): any {
  return unwrapProtoValue(val);
}

function normalizeWellKnownResponse(fullName: string, val: any): any {
  if (val === undefined || val === null) return val;
  switch (fullName) {
    case "google.protobuf.Struct":
      return unwrapProtoStruct(val);
    case "google.protobuf.Value":
      return normalizeProtoValueResponse(val);
    case "google.protobuf.ListValue": {
      if (Array.isArray(val)) {
        return val.map((item) => normalizeProtoValueResponse(item));
      }
      const values = Array.isArray(val?.values) ? val.values : [];
      return values.map((item: any) => normalizeProtoValueResponse(item));
    }
    case "google.protobuf.Timestamp":
      return normalizeTimestampResponse(val);
    case "google.protobuf.Duration":
      return normalizeDurationResponse(val);
    case "google.protobuf.FieldMask":
      return isPlainRecord(val)
        ? { ...val, paths: Array.isArray(val.paths) ? val.paths : [] }
        : val;
    case "google.protobuf.Empty":
      return {};
    default:
      if (WRAPPER_TYPES.has(fullName)) {
        if (!isPlainRecord(val)) return val;
        const inner = val.value;
        if (fullName === "google.protobuf.BytesValue" && inner !== undefined && inner !== null) {
          return bytesToBase64(inner);
        }
        return inner ?? null;
      }
      return val;
  }
}

function normalizeFieldResponseValue(field: protobuf.Field, val: any): any {
  if (val === undefined || val === null) return val;
  const resolved = field.resolvedType;
  if (resolved instanceof protobuf.Type) {
    return normalizeGrpcResponse(resolved, val);
  }
  if (field.type === "bytes") {
    return bytesToBase64(val);
  }
  return val;
}

/**
 * Recursively unwrap Google Well-Known Types (Struct, Value, ListValue, Timestamp,
 * Duration, primitive *Value wrappers) and Buffer bytes fields in a decoded gRPC
 * response back into plain JSON-friendly JavaScript values.
 */
export function normalizeGrpcResponse(type: protobuf.Type, response: any): any {
  if (response === undefined || response === null) return response;

  const rootFullName = normalizeTypeFullName(type);
  if (isWellKnownType(rootFullName)) {
    return normalizeWellKnownResponse(rootFullName, response);
  }

  if (!isPlainRecord(response)) return response;

  const out: Record<string, any> = { ...response };

  for (const field of type.fieldsArray) {
    const key = findObjectKey(out, field.name);
    if (!key) continue;

    const rawVal = out[key];
    if (rawVal === undefined || rawVal === null) continue;

    const isNativeMap = field.map || field instanceof protobuf.MapField;
    const isDescMap = !isNativeMap && isDescriptorMapField(field);
    if (isNativeMap || isDescMap) {
      if (isNativeMap) {
        if (!isPlainRecord(rawVal)) continue;
        const mapOut: Record<string, any> = {};
        for (const [mk, mv] of Object.entries(rawVal)) {
          mapOut[mk] = normalizeFieldResponseValue(field, mv);
        }
        out[key] = mapOut;
      } else {
        const entryType = field.resolvedType as protobuf.Type;
        const valField = entryType.fields.value;
        if (Array.isArray(rawVal)) {
          const mapOut: Record<string, any> = {};
          for (const entry of rawVal) {
            if (isPlainRecord(entry) && entry.key !== undefined) {
              mapOut[String(entry.key)] = normalizeFieldResponseValue(
                valField,
                entry.value
              );
            }
          }
          out[key] = mapOut;
        } else if (isPlainRecord(rawVal)) {
          const mapOut: Record<string, any> = {};
          for (const [mk, mv] of Object.entries(rawVal)) {
            mapOut[mk] = normalizeFieldResponseValue(valField, mv);
          }
          out[key] = mapOut;
        }
      }
      continue;
    }

    if (field.repeated) {
      if (!Array.isArray(rawVal)) continue;
      out[key] = rawVal.map((item) => normalizeFieldResponseValue(field, item));
      continue;
    }

    out[key] = normalizeFieldResponseValue(field, rawVal);
  }

  return out;
}
