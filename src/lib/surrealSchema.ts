/**
 * Pure, client-safe parser for SurrealDB `INFO FOR DATABASE;` and `INFO FOR TABLE;` responses.
 */

export type TableSchemaMode = "schemafull" | "schemaless";

export interface TableSchemaSummary {
  name: string;
  mode: TableSchemaMode;
  comment?: string;
  rawDdl: string;
}

export interface TableFieldSchema {
  name: string;
  type: string;
  optional: boolean;
  defaultExpr?: string;
  assertExpr?: string;
  comment?: string;
  rawDdl: string;
}

export interface TableIndexSchema {
  name: string;
  columns: string[];
  unique: boolean;
  rawDdl: string;
}

export interface TableSchemaDetails {
  name: string;
  mode: TableSchemaMode;
  comment?: string;
  fields: TableFieldSchema[];
  indexes: TableIndexSchema[];
  rawDdl: string;
}

const FIELD_CLAUSE_KEYWORDS = new Set([
  "TYPE",
  "DEFAULT",
  "VALUE",
  "ASSERT",
  "COMMENT",
  "PERMISSIONS",
  "READONLY",
  "FLEXIBLE",
  "REFERENCE",
  "ON",
]);

const TABLE_CLAUSE_KEYWORDS = new Set([
  "TYPE",
  "SCHEMAFULL",
  "SCHEMALESS",
  "DROP",
  "CHANGEFEED",
  "AS",
  "COMMENT",
  "PERMISSIONS",
]);

const INDEX_STOP_KEYWORDS = new Set([
  "UNIQUE",
  "SEARCH",
  "HNSW",
  "MTREE",
  "BM25",
  "FULLTEXT",
  "COMMENT",
  "CONCURRENTLY",
]);

interface TopLevelToken {
  text: string;
  upper: string;
  start: number;
  end: number;
  isQuoted: boolean;
}

/**
 * Unescape a SurrealQL single- or double-quoted string literal.
 */
function unquoteSurrealString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return trimmed;
  const quote = trimmed[0];
  if ((quote !== "'" && quote !== '"') || trimmed[trimmed.length - 1] !== quote) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  return inner.replace(/\\(['"\\nrt])/g, (_m, ch: string) => {
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return ch;
    }
  });
}

function unquoteIdentifier(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1).replace(/\\`/g, "`");
  }
  return trimmed;
}

/**
 * Tokenize whitespace-separated words at nesting depth 0 (outside quotes, backticks,
 * `<>`, `()`, `[]`, `{}`). Preserves character offsets into the original DDL string.
 */
function tokenizeTopLevel(ddl: string): TopLevelToken[] {
  const tokens: TopLevelToken[] = [];
  const len = ddl.length;
  let i = 0;
  let trackAngles = false;

  while (i < len) {
    while (i < len && /\s/.test(ddl[i])) i++;
    if (i >= len) break;

    const start = i;
    const ch = ddl[i];

    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < len) {
        if (ddl[i] === "\\") {
          i += 2;
          continue;
        }
        if (ddl[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      const text = ddl.slice(start, i);
      tokens.push({ text, upper: text.toUpperCase(), start, end: i, isQuoted: true });
      continue;
    }

    let angle = 0;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let inQuote: string | null = null;
    let inBacktick = false;

    while (i < len) {
      const c = ddl[i];
      if (inQuote) {
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === inQuote) inQuote = null;
        i++;
        continue;
      }
      if (inBacktick) {
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "`") inBacktick = false;
        i++;
        continue;
      }

      if (c === "'" || c === '"') {
        inQuote = c;
        i++;
        continue;
      }
      if (c === "`") {
        inBacktick = true;
        i++;
        continue;
      }
      // Only track generic `<...>` depth while inside a `TYPE` expression so
      // comparison operators (`<`, `<=`, `>`, `>=`) in `ASSERT`/`PERMISSIONS`
      // clauses never trap the tokenizer inside a bogus angle-bracket depth.
      if (trackAngles && c === "<") angle++;
      else if (trackAngles && c === ">" && angle > 0) angle--;
      else if (c === "(") paren++;
      else if (c === ")" && paren > 0) paren--;
      else if (c === "[") bracket++;
      else if (c === "]" && bracket > 0) bracket--;
      else if (c === "{") brace++;
      else if (c === "}" && brace > 0) brace--;
      else if (c === ";" && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
        break;
      } else if (/\s/.test(c) && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
        break;
      }
      i++;
    }

    if (i > start) {
      const text = ddl.slice(start, i);
      const upper = text.toUpperCase();
      tokens.push({ text, upper, start, end: i, isQuoted: false });
      if (upper === "TYPE") {
        trackAngles = true;
      } else if (trackAngles && FIELD_CLAUSE_KEYWORDS.has(upper)) {
        trackAngles = false;
      }
    }
    if (i < len && ddl[i] === ";") {
      break;
    }
  }

  return tokens;
}

function extractClauseMap(
  ddl: string,
  tokens: TopLevelToken[],
  startIndex: number,
  keywords: Set<string>
): Record<string, string> {
  const clauses: Record<string, string> = {};
  let i = startIndex;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok.isQuoted && keywords.has(tok.upper)) {
      const key = tok.upper;
      const valStart = tok.end;
      let j = i + 1;
      while (j < tokens.length && (tokens[j].isQuoted || !keywords.has(tokens[j].upper))) {
        j++;
      }
      const valEnd = j > i + 1 ? tokens[j - 1].end : valStart;
      const val = ddl.slice(valStart, valEnd).trim();
      clauses[key] = val;
      i = j;
      continue;
    }
    i++;
  }

  return clauses;
}

function extractComment(clauses: Record<string, string>): string | undefined {
  const raw = clauses.COMMENT;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const unquoted = unquoteSurrealString(trimmed);
  return unquoted || undefined;
}

function hasTopLevelMode(tokens: TopLevelToken[], mode: "SCHEMAFULL" | "SCHEMALESS"): boolean {
  return tokens.some((t) => !t.isQuoted && t.upper === mode);
}

/**
 * Split a type expression by top-level `|` (outside `<>`, `()`, `[]`).
 */
function splitTopLevelUnion(typeStr: string): string[] {
  const parts: string[] = [];
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let start = 0;

  for (let i = 0; i < typeStr.length; i++) {
    const c = typeStr[i];
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === "(") paren++;
    else if (c === ")" && paren > 0) paren--;
    else if (c === "[") bracket++;
    else if (c === "]" && bracket > 0) bracket--;
    else if (c === "|" && angle === 0 && paren === 0 && bracket === 0) {
      parts.push(typeStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(typeStr.slice(start).trim());
  return parts.filter(Boolean);
}

function isOptionWrapped(typeStr: string): boolean {
  const trimmed = typeStr.trim();
  if (!/^option\s*</i.test(trimmed) || !trimmed.endsWith(">")) return false;
  const openIdx = trimmed.indexOf("<");
  let depth = 0;
  for (let i = openIdx; i < trimmed.length; i++) {
    if (trimmed[i] === "<") depth++;
    else if (trimmed[i] === ">") {
      depth--;
      if (depth === 0) {
        return i === trimmed.length - 1;
      }
    }
  }
  return false;
}

export function isOptionalSurrealType(typeStr: string): boolean {
  const trimmed = typeStr.trim();
  if (!trimmed) return true;
  if (isOptionWrapped(trimmed)) return true;

  const unionParts = splitTopLevelUnion(trimmed).map((p) => p.toLowerCase());
  if (unionParts.some((p) => p === "none" || p === "null" || p === "any")) return true;
  if (unionParts.length === 1 && isOptionWrapped(unionParts[0])) return true;

  return false;
}

/**
 * Parse `INFO FOR DATABASE;` response (either the statement object directly or `[statementObj]`).
 */
export function parseDatabaseTables(infoForDb: any): TableSchemaSummary[] {
  const infoObj = Array.isArray(infoForDb) ? infoForDb[0] : infoForDb;
  const tablesMap = infoObj?.tables;
  if (!tablesMap || typeof tablesMap !== "object") return [];

  const summaries: TableSchemaSummary[] = [];
  for (const [rawName, rawValue] of Object.entries(tablesMap)) {
    const name = unquoteIdentifier(rawName);
    const rawDdl = typeof rawValue === "string" ? rawValue.trim() : "";
    const tokens = tokenizeTopLevel(rawDdl);
    const mode: TableSchemaMode = hasTopLevelMode(tokens, "SCHEMAFULL")
      ? "schemafull"
      : "schemaless";
    const clauses = extractClauseMap(rawDdl, tokens, 0, TABLE_CLAUSE_KEYWORDS);
    const comment = extractComment(clauses);

    summaries.push({
      name,
      mode,
      ...(comment ? { comment } : {}),
      rawDdl,
    });
  }

  return summaries;
}

function parseFieldDdl(fallbackName: string, rawValue: unknown): TableFieldSchema {
  const name = unquoteIdentifier(fallbackName);
  const rawDdl = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!rawDdl) {
    return { name, type: "any", optional: true, rawDdl: "" };
  }

  const tokens = tokenizeTopLevel(rawDdl);
  // Find the `ON` token so field names/clauses before it (e.g. DEFINE FIELD [OVERWRITE|IF NOT EXISTS] <name>)
  // cannot collide with clause keyword scanning.
  const onIdx = tokens.findIndex((t) => !t.isQuoted && t.upper === "ON");
  let clauseStart = 0;
  if (onIdx >= 0) {
    // Skip `ON [TABLE] <table_name>`
    const nextIsTable =
      onIdx + 1 < tokens.length &&
      !tokens[onIdx + 1].isQuoted &&
      tokens[onIdx + 1].upper === "TABLE";
    clauseStart = onIdx + (nextIsTable ? 3 : 2);
  }

  const clauses = extractClauseMap(rawDdl, tokens, clauseStart, FIELD_CLAUSE_KEYWORDS);
  const type = clauses.TYPE ? clauses.TYPE.trim() : "any";
  const optional = isOptionalSurrealType(type);
  const defaultExpr = clauses.DEFAULT
    ? clauses.DEFAULT.replace(/^ALWAYS\s+/i, "").trim() || undefined
    : undefined;
  const assertExpr = clauses.ASSERT ? clauses.ASSERT.trim() || undefined : undefined;
  const comment = extractComment(clauses);

  return {
    name,
    type,
    optional,
    ...(defaultExpr ? { defaultExpr } : {}),
    ...(assertExpr ? { assertExpr } : {}),
    ...(comment ? { comment } : {}),
    rawDdl,
  };
}

function parseIndexDdl(fallbackName: string, rawValue: unknown): TableIndexSchema {
  const name = unquoteIdentifier(fallbackName);
  const rawDdl = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!rawDdl) {
    return { name, columns: [], unique: false, rawDdl: "" };
  }

  const tokens = tokenizeTopLevel(rawDdl);
  const onIdx = tokens.findIndex((t) => !t.isQuoted && t.upper === "ON");
  let scanStart = 0;
  if (onIdx >= 0) {
    const nextIsTable =
      onIdx + 1 < tokens.length &&
      !tokens[onIdx + 1].isQuoted &&
      tokens[onIdx + 1].upper === "TABLE";
    scanStart = onIdx + (nextIsTable ? 3 : 2);
  }

  const columns: string[] = [];
  let unique = false;

  for (let i = scanStart; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.isQuoted && (tok.upper === "FIELDS" || tok.upper === "COLUMNS")) {
      const colStart = tok.end;
      let j = i + 1;
      while (j < tokens.length && (tokens[j].isQuoted || !INDEX_STOP_KEYWORDS.has(tokens[j].upper))) {
        j++;
      }
      const colEnd = j > i + 1 ? tokens[j - 1].end : colStart;
      const colSlice = rawDdl.slice(colStart, colEnd).trim();
      for (const part of colSlice.split(",")) {
        const cleaned = unquoteIdentifier(part.trim());
        if (cleaned) columns.push(cleaned);
      }
      i = j - 1;
      continue;
    }
    if (!tok.isQuoted && tok.upper === "UNIQUE") {
      unique = true;
    }
  }

  return {
    name,
    columns,
    unique,
    rawDdl,
  };
}

/**
 * Parse a table's DDL (from `INFO FOR DATABASE;`) and its `INFO FOR TABLE;` response
 * into structured schema details.
 */
export function parseTableSchema(
  tableName: string,
  tableDdl: string,
  infoForTable: any
): TableSchemaDetails {
  const cleanName = unquoteIdentifier(tableName);
  const cleanDdl = typeof tableDdl === "string" ? tableDdl.trim() : "";
  const tableTokens = tokenizeTopLevel(cleanDdl);
  const mode: TableSchemaMode = hasTopLevelMode(tableTokens, "SCHEMAFULL")
    ? "schemafull"
    : "schemaless";
  const tableClauses = extractClauseMap(cleanDdl, tableTokens, 0, TABLE_CLAUSE_KEYWORDS);
  const comment = extractComment(tableClauses);

  const infoObj = Array.isArray(infoForTable) ? infoForTable[0] : infoForTable;
  const fieldsMap = infoObj?.fields;
  const indexesMap = infoObj?.indexes;

  const fields: TableFieldSchema[] = [];
  if (fieldsMap && typeof fieldsMap === "object") {
    for (const [fName, fDdl] of Object.entries(fieldsMap)) {
      fields.push(parseFieldDdl(fName, fDdl));
    }
  }

  const indexes: TableIndexSchema[] = [];
  if (indexesMap && typeof indexesMap === "object") {
    for (const [idxName, idxDdl] of Object.entries(indexesMap)) {
      indexes.push(parseIndexDdl(idxName, idxDdl));
    }
  }

  return {
    name: cleanName,
    mode,
    ...(comment ? { comment } : {}),
    fields,
    indexes,
    rawDdl: cleanDdl,
  };
}

function isTopLevelFieldName(fieldName: string): boolean {
  return Boolean(fieldName) && !fieldName.includes(".") && !fieldName.includes("[");
}

/**
 * Compute ordered table columns for display:
 * 1. `id` (when schema or any row exists)
 * 2. Top-level schema fields in definition order (excluding nested `a.b` and wildcard `a[*]`)
 * 3. Any extra keys present across ALL rows (not just `rows[0]`), in first-seen order
 */
export function computeTableColumns(
  schema: TableSchemaDetails | null | undefined,
  rows: any[]
): string[] {
  const safeRows = Array.isArray(rows) ? rows : [];
  const hasSchemaFields = Boolean(schema?.fields?.some((f) => isTopLevelFieldName(f.name)));
  const hasObjectRow = safeRows.some((r) => r && typeof r === "object" && !Array.isArray(r));

  if (!hasSchemaFields && !hasObjectRow) {
    return [];
  }

  const cols: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    cols.push(name);
  };

  add("id");

  if (schema?.fields) {
    for (const field of schema.fields) {
      if (isTopLevelFieldName(field.name)) {
        add(field.name);
      }
    }
  }

  for (const row of safeRows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    for (const key of Object.keys(row)) {
      add(key);
    }
  }

  return cols;
}
