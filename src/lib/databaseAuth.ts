import { RecordId } from "surrealdb";
import { getDb } from "~/lib/db";
import { getEffectiveAccessContext } from "~/lib/auth";
import {
  canAccessResource,
  getResourcePermissions,
  type EffectiveAccessContext,
  type GroupRight,
} from "~/lib/groupAuth";

const DB_IDENTIFIER_RE = /^[a-zA-Z0-9_]+$/;

export interface DatabaseMetaInfo {
  name: string;
  owner: string;
  tags: string[];
  description?: string;
  created_at?: string;
  updated_at?: string;
}

export function isValidDatabaseIdentifier(name: unknown): name is string {
  return typeof name === "string" && DB_IDENTIFIER_RE.test(name);
}

/**
 * Unwrap a single-statement SurrealDB v2+ `db.query()` result (`[rows]`) into a flat array.
 */
export function unwrapQueryRows<T = any>(result: any): T[] {
  if (!Array.isArray(result) || result.length === 0) return [];
  const first = result[0];
  if (Array.isArray(first)) return first as T[];
  return result as T[];
}

export function normalizeDatabaseMeta(dbName: string, raw?: any): DatabaseMetaInfo {
  const description =
    typeof raw?.description === "string" && raw.description.trim()
      ? raw.description.trim()
      : undefined;
  return {
    name: dbName,
    owner: typeof raw?.owner === "string" && raw.owner ? raw.owner : "anonymous",
    tags: Array.isArray(raw?.tags) ? raw.tags.map((t: unknown) => String(t)) : [],
    ...(description ? { description } : {}),
    ...(typeof raw?.created_at === "string" ? { created_at: raw.created_at } : {}),
    ...(typeof raw?.updated_at === "string" ? { updated_at: raw.updated_at } : {}),
  };
}

export function isDatabaseAccessible(
  ctx: EffectiveAccessContext,
  meta: DatabaseMetaInfo,
  requiredRight: GroupRight = "view"
): boolean {
  const hasRealOwner = Boolean(meta.owner && meta.owner !== "anonymous");
  const hasTags = Array.isArray(meta.tags) && meta.tags.length > 0;

  if (ctx.sub === "anonymous") {
    if (requiredRight !== "view") return false;
    return !hasRealOwner && !hasTags;
  }

  return canAccessResource(ctx, meta, requiredRight);
}

export function buildDatabaseMetaResponse(
  ctx: EffectiveAccessContext,
  meta: DatabaseMetaInfo
) {
  return {
    name: meta.name,
    owner: meta.owner || "anonymous",
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    ...(meta.description ? { description: meta.description } : {}),
    permissions: getResourcePermissions(ctx, meta),
  };
}

export async function loadDatabaseMeta(db: any, dbName: string): Promise<DatabaseMetaInfo> {
  try {
    const metaId = new RecordId("database_meta", dbName);
    const res = await db.select(metaId);
    const row = Array.isArray(res) ? res[0] : res;
    if (row) return normalizeDatabaseMeta(dbName, row);
  } catch {
    // Ignore if database_meta table does not exist yet
  }
  return normalizeDatabaseMeta(dbName);
}

export interface RequireDatabaseAccessOptions {
  /** Require `ctx.capabilities.canManageDatabase` even for anonymous callers (e.g. writes/queries). */
  requireManageCapability?: boolean;
  /** Custom 403 message when `canManageDatabase` is missing. */
  manageErrorMessage?: string;
}

export type DatabaseAccessResult =
  | { ok: true; db: any; ctx: EffectiveAccessContext; meta: DatabaseMetaInfo }
  | { ok: false; response: Response };

/**
 * Shared auth guard matching `src/routes/api/database/index.ts` semantics:
 * - Validates `dbName` identifier
 * - Checks `canManageDatabase` for non-anonymous users (or all users if `requireManageCapability` is set)
 * - Checks `database_meta` ownership/group tags (anonymous users may only view untagged/ownerless DBs)
 */
export async function requireDatabaseAccess(
  request: Request,
  dbName: string | undefined,
  requiredRight: GroupRight = "view",
  options: RequireDatabaseAccessOptions = {}
): Promise<DatabaseAccessResult> {
  if (!isValidDatabaseIdentifier(dbName)) {
    return {
      ok: false,
      response: Response.json({ success: false, error: "Invalid database name" }, { status: 400 }),
    };
  }

  const db = await getDb();
  const ctx = await getEffectiveAccessContext(request, db);
  const manageError =
    options.manageErrorMessage || "Admin role is required to access Database management.";

  if (options.requireManageCapability) {
    if (!ctx.capabilities.canManageDatabase) {
      return {
        ok: false,
        response: Response.json({ success: false, error: manageError }, { status: 403 }),
      };
    }
  } else if (ctx.sub !== "anonymous" && !ctx.capabilities.canManageDatabase) {
    return {
      ok: false,
      response: Response.json({ success: false, error: manageError }, { status: 403 }),
    };
  }

  const meta = await loadDatabaseMeta(db, dbName);
  if (!isDatabaseAccessible(ctx, meta, requiredRight)) {
    return {
      ok: false,
      response: Response.json(
        { success: false, error: "You do not have permission to access this database." },
        { status: 403 }
      ),
    };
  }

  return { ok: true, db, ctx, meta };
}
