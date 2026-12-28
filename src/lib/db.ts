import { Surreal, RecordId, StringRecordId, Table } from "surrealdb";
import * as Sentry from "@sentry/node";
import { initWorkflowScheduler } from "./workflowScheduler";
import { logger } from "./logger";
import { bootstrapDefaultData } from "./seeds/bootstrap";

const console = {
    log: (...args: any[]) => logger.info(...args),
    error: (...args: any[]) => logger.error(...args),
    warn: (...args: any[]) => logger.warn(...args),
};

// ---------------------------------------------------------------------------
// TracedDb — wraps every SurrealDB call with a Sentry span
// ---------------------------------------------------------------------------

const QUERY_MAX_LEN = 300; // max chars of query logged in span attributes

function truncate(s: string, max = QUERY_MAX_LEN): string {
    return s.length > max ? s.slice(0, max) + "…" : s;
}

export const STANDARD_TABLES = [
    "workflow",
    "connection",
    "workflow_run",
    "dashboard",
    "database_meta",
    "proto_file",
    "ca_cert",
    "user_profile",
    "group_namespace",
    "group_member",
    "vault_config",
    "ai_agent_config",
    "ai_agent_session",
    "vote",
] as const;

export const STANDARD_TABLES_SQL = STANDARD_TABLES.map(
    (tbl) => `DEFINE TABLE IF NOT EXISTS ${tbl} TYPE NORMAL SCHEMALESS PERMISSIONS FULL;`
).join("\n");

/**
 * Extract a human-readable table/resource name from a RecordId, Table, or string.
 * E.g. RecordId("workflow", "abc") → "workflow"
 */
export function resourceName(thing: any): string {
    if (!thing) return "unknown";
    if (typeof thing === "string") return thing.split(":")[0];
    if (thing.tb) return String(thing.tb);
    if (thing.table) return String(thing.table);
    if (thing.name) return String(thing.name);
    return String(thing).split(":")[0];
}

/**
 * Normalize string table names and record ID strings for SurrealDB v2+ SDK methods.
 * In surrealdb v2.x, raw strings passed to select/live bind as string values instead of
 * table identifiers unless wrapped in `Table` or `StringRecordId`.
 */
export function normalizeThing(thing: any): any {
    if (typeof thing === "string") {
        const trimmed = thing.trim();
        if (!trimmed) return thing;
        return trimmed.includes(":") ? new StringRecordId(trimmed) : new Table(trimmed);
    }
    return thing;
}

const isDebugSurreal = () => process.env.DEBUG_SURREAL === "true" || process.env.DEBUG_SURREAL === "1";

function isConnectionError(err: any): boolean {
    if (!err) return false;
    const msg = String(err.message || err).toLowerCase();
    return (
        msg.includes("connectionunavailable") ||
        msg.includes("connection closed") ||
        msg.includes("websocket is not open") ||
        msg.includes("callterminated") ||
        msg.includes("unexpectedconnection") ||
        msg.includes("socket hang up") ||
        msg.includes("econnrefused") ||
        msg.includes("econnreset") ||
        msg.includes("broken pipe") ||
        msg.includes("not connected")
    );
}

/**
 * TracedDb wraps a Surreal instance and instruments every operation with
 * Sentry spans. All methods use `any` to avoid SurrealDB's complex generic
 * constraints — the runtime behaviour is identical.
 */
class TracedDb {
    private inner: Surreal;
    private dbLabel: string;
    private onConnError?: () => void;
    private liveSubscriptions = new Map<string, any>();

    constructor(inner: Surreal, label = "main", onConnError?: () => void) {
        this.inner = inner;
        this.dbLabel = label;
        this.onConnError = onConnError;
    }

    private handleError(op: string, err: any): void {
        console.error(`[DB] ${op} failed: ${err?.message || err}`);
        if (isConnectionError(err)) {
            console.warn(`[DB] Connection failure detected during ${op} (${err?.message}). Resetting connection cache.`);
            if (this.onConnError) {
                this.onConnError();
            } else {
                resetDbConnection();
            }
        }
        Sentry.captureException(err);
    }

    /** Forward .query() with a Sentry span */
    async query(surql: string, vars?: Record<string, unknown>): Promise<any> {
        if (isDebugSurreal()) {
            console.log(`[DB] Executing query: ${truncate(surql, 100)}`);
        }
        return Sentry.startSpan(
            {
                name: truncate(surql, 80),
                op: "db.query",
                attributes: {
                    "db.system": "surrealdb",
                    "db.name": this.dbLabel,
                    "db.statement": truncate(surql),
                },
            },
            async (span) => {
                try {
                    const result = await (this.inner as any).query(surql, vars);
                    // Try to add row count
                    if (Array.isArray(result)) {
                        const first = (result as any[])[0];
                        if (Array.isArray(first)) {
                            if (isDebugSurreal()) {
                                console.log(
                                    `[DB] Query returned ${first.length} rows`,
                                );
                            }
                            span.setAttribute("db.row_count", first.length);
                        }
                    }
                    return result;
                } catch (err: any) {
                    this.handleError("Query", err);
                    throw err;
                }
            },
        );
    }

    /** Forward .select() with a Sentry span */
    async select(thing: any): Promise<any> {
        const resource = resourceName(thing);
        const target = normalizeThing(thing);
        if (isDebugSurreal()) {
            console.log(`[DB] SELECT ${resource}`);
        }
        return Sentry.startSpan(
            {
                name: `SELECT ${resource}`,
                op: "db.select",
                attributes: {
                    "db.system": "surrealdb",
                    "db.name": this.dbLabel,
                    "db.collection.name": resource,
                },
            },
            async (span) => {
                try {
                    const result = await (this.inner as any).select(target);
                    if (Array.isArray(result)) {
                        if (isDebugSurreal()) {
                            console.log(`[DB] SELECT ${resource} returned ${result.length} rows`);
                        }
                        span.setAttribute("db.row_count", result.length);
                    }
                    return result;
                } catch (err: any) {
                    this.handleError(`SELECT ${resource}`, err);
                    throw err;
                }
            },
        );
    }

    /** Forward .create() with a Sentry span */
    async create(thing: any, data?: any): Promise<any> {
        const resource = resourceName(thing);
        const target = normalizeThing(thing);
        if (isDebugSurreal()) {
            console.log(`[DB] CREATE ${resource}`);
        }
        return Sentry.startSpan(
            {
                name: `CREATE ${resource}`,
                op: "db.create",
                attributes: {
                    "db.system": "surrealdb",
                    "db.name": this.dbLabel,
                    "db.collection.name": resource,
                },
            },
            async () => {
                try {
                    const req = (this.inner as any).create(target);
                    const res = await (data !== undefined && typeof req?.content === "function" ? req.content(data) : req);
                    if (isDebugSurreal()) {
                        console.log(`[DB] CREATE ${resource} successful`);
                    }
                    return res;
                } catch (err: any) {
                    this.handleError(`CREATE ${resource}`, err);
                    throw err;
                }
            },
        );
    }

    /** Forward .update() with a Sentry span */
    async update(thing: any, data?: any): Promise<any> {
        const resource = resourceName(thing);
        const target = normalizeThing(thing);
        if (isDebugSurreal()) {
            console.log(`[DB] UPDATE ${resource}`);
        }
        return Sentry.startSpan(
            {
                name: `UPDATE ${resource}`,
                op: "db.update",
                attributes: {
                    "db.system": "surrealdb",
                    "db.name": this.dbLabel,
                    "db.collection.name": resource,
                },
            },
            async () => {
                try {
                    const req = (this.inner as any).update(target);
                    const res = await (data !== undefined && typeof req?.content === "function" ? req.content(data) : req);
                    if (isDebugSurreal()) {
                        console.log(`[DB] UPDATE ${resource} successful`);
                    }
                    return res;
                } catch (err: any) {
                    this.handleError(`UPDATE ${resource}`, err);
                    throw err;
                }
            },
        );
    }

    /** Forward .upsert() with support for direct data or fluent .content()/.merge() chaining */
    upsert(thing: any, data?: any): any {
        const resource = resourceName(thing);
        const target = normalizeThing(thing);
        const runUpsert = (mode: "none" | "content" | "merge" | "replace" | "patch", payload?: any) => {
            if (isDebugSurreal()) {
                console.log(`[DB] UPSERT ${resource}`);
            }
            return Sentry.startSpan(
                {
                    name: `UPSERT ${resource}`,
                    op: "db.upsert",
                    attributes: {
                        "db.system": "surrealdb",
                        "db.name": this.dbLabel,
                        "db.collection.name": resource,
                    },
                },
                async () => {
                    try {
                        const req = (this.inner as any).upsert(target);
                        const res = await (
                            mode !== "none" && payload !== undefined && typeof req?.[mode] === "function"
                                ? req[mode](payload)
                                : req
                        );
                        if (isDebugSurreal()) {
                            console.log(`[DB] UPSERT ${resource} successful`);
                        }
                        return res;
                    } catch (err: any) {
                        this.handleError(`UPSERT ${resource}`, err);
                        throw err;
                    }
                },
            );
        };

        if (data !== undefined) {
            return runUpsert("content", data);
        }

        let promise: Promise<any> | null = null;
        const getDefaultPromise = () => (promise ??= runUpsert("none"));
        return {
            content: (payload: any) => runUpsert("content", payload),
            merge: (payload: any) => runUpsert("merge", payload),
            replace: (payload: any) => runUpsert("replace", payload),
            patch: (payload: any) => runUpsert("patch", payload),
            then: (onfulfilled?: any, onrejected?: any) => getDefaultPromise().then(onfulfilled, onrejected),
            catch: (onrejected?: any) => getDefaultPromise().catch(onrejected),
            finally: (onfinally?: any) => getDefaultPromise().finally(onfinally),
        };
    }

    /** Forward .delete() with a Sentry span */
    async delete(thing: any): Promise<any> {
        const resource = resourceName(thing);
        const target = normalizeThing(thing);
        if (isDebugSurreal()) {
            console.log(`[DB] DELETE ${resource}`);
        }
        return Sentry.startSpan(
            {
                name: `DELETE ${resource}`,
                op: "db.delete",
                attributes: {
                    "db.system": "surrealdb",
                    "db.name": this.dbLabel,
                    "db.collection.name": resource,
                },
            },
            async () => {
                try {
                    const res = await (this.inner as any).delete(target);
                    if (isDebugSurreal()) {
                        console.log(`[DB] DELETE ${resource} successful`);
                    }
                    return res;
                } catch (err: any) {
                    this.handleError(`DELETE ${resource}`, err);
                    throw err;
                }
            },
        );
    }

    /** Forward .use() with a Sentry span */
    async use(opts: { namespace?: string; database?: string }): Promise<any> {
        if (isDebugSurreal()) {
            console.log(`[DB] USE NS:${opts.namespace} DB:${opts.database}`);
        }
        return Sentry.startSpan(
            {
                name: `USE ${opts.namespace || ""}/${opts.database || ""}`,
                op: "db.use",
                attributes: {
                    "db.system": "surrealdb",
                    "db.namespace": opts.namespace || "",
                    "db.name": opts.database || "",
                },
            },
            async () => {
                try {
                    return await this.inner.use(opts);
                } catch (err: any) {
                    this.handleError("USE", err);
                    throw err;
                }
            },
        );
    }

    /** Forward .live() with a Sentry span */
    async live(table: string, callback?: (action: string, result: any) => void): Promise<string> {
        if (isDebugSurreal()) {
            console.log(`[DB] LIVE ${table}`);
        }
        return Sentry.startSpan(
            {
                name: `LIVE ${table}`,
                op: "db.live",
                attributes: {
                    "db.system": "surrealdb",
                    "db.name": this.dbLabel,
                    "db.collection.name": table,
                },
            },
            async () => {
                try {
                    const target = normalizeThing(table);
                    const subOrUuid = await (this.inner as any).live(target, callback);
                    if (subOrUuid && typeof subOrUuid === "object" && ("id" in subOrUuid || typeof subOrUuid.subscribe === "function")) {
                        const uuidStr = String(subOrUuid.id || "");
                        if (uuidStr) {
                            this.liveSubscriptions.set(uuidStr, subOrUuid);
                        }
                        if (callback && typeof subOrUuid.subscribe === "function") {
                            subOrUuid.subscribe((msg: any) => {
                                if (msg && typeof msg === "object" && "action" in msg) {
                                    callback(String(msg.action), msg.value !== undefined ? msg.value : msg.result);
                                }
                            });
                        }
                        if (isDebugSurreal()) {
                            console.log(`[DB] LIVE ${table} started with UUID ${uuidStr}`);
                        }
                        return uuidStr;
                    }
                    const queryUuid = String(subOrUuid);
                    if (isDebugSurreal()) {
                        console.log(`[DB] LIVE ${table} started with UUID ${queryUuid}`);
                    }
                    return queryUuid;
                } catch (err: any) {
                    this.handleError(`LIVE ${table}`, err);
                    throw err;
                }
            },
        );
    }

    /** Forward .subscribeLive() or .listenLive() */
    async subscribeLive(queryUuid: string, callback: (action: string, result: any) => void): Promise<void> {
        const sub = this.liveSubscriptions.get(String(queryUuid));
        if (sub && typeof sub.subscribe === "function") {
            sub.subscribe((msg: any) => {
                if (msg && typeof msg === "object" && "action" in msg) {
                    callback(String(msg.action), msg.value !== undefined ? msg.value : msg.result);
                }
            });
            return;
        }
        if (typeof (this.inner as any).subscribeLive === "function") {
            await (this.inner as any).subscribeLive(queryUuid, callback);
        } else if (typeof (this.inner as any).listenLive === "function") {
            await (this.inner as any).listenLive(queryUuid, callback);
        }
    }

    /** Forward .kill() to terminate a live query */
    async kill(queryUuid: string): Promise<void> {
        if (isDebugSurreal()) {
            console.log(`[DB] KILL LIVE ${queryUuid}`);
        }
        try {
            const key = String(queryUuid);
            const sub = this.liveSubscriptions.get(key);
            if (sub) {
                this.liveSubscriptions.delete(key);
                if (typeof sub.kill === "function") {
                    await sub.kill();
                    return;
                }
            }
            if (typeof (this.inner as any).kill === "function") {
                await (this.inner as any).kill(queryUuid);
            } else {
                await (this.inner as any).query(`KILL u"${key.replace(/[^a-fA-F0-9-]/g, "")}";`);
            }
        } catch (err: any) {
            this.handleError(`KILL LIVE ${queryUuid}`, err);
        }
    }

    /** Close the underlying Surreal connection */
    async close(): Promise<void> {
        this.liveSubscriptions.clear();
        try {
            await (this.inner as any).close();
        } catch {}
    }
}


// ---------------------------------------------------------------------------
// Connection management (unchanged caching logic, now with tracing)
// ---------------------------------------------------------------------------

/**
 * Helper to connect a Surreal instance with a timeout, ensuring socket cleanup on timeout
 */
async function connectWithTimeout(
    s: Surreal,
    url: string,
    opts?: any,
    timeoutMs = 3000,
): Promise<void> {
    let timer: any;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            try {
                Promise.resolve(s.close()).catch(() => {});
            } catch {}
            reject(new Error(`SurrealDB connection to ${url} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
    });

    const connectOpts = {
        ...(opts || {}),
        ...(process.env.SURREALDB_VERSION_CHECK === "false" ? { versionCheck: false } : {}),
    };

    try {
        await Promise.race([
            s.connect(url, connectOpts),
            timeoutPromise,
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export type SurrealAuthLevel = "auto" | "database" | "namespace" | "root";

export function normalizeSurrealAuthLevel(raw?: string | null): SurrealAuthLevel {
    const val = (raw || "").trim().toLowerCase();
    if (val === "database" || val === "db") return "database";
    if (val === "namespace" || val === "ns") return "namespace";
    if (val === "root") return "root";
    return "auto";
}

export function buildSurrealAuthAttempts(
    user: string,
    pass: string,
    namespace?: string,
    database?: string,
    authLevel: SurrealAuthLevel = "auto",
): Array<Record<string, string>> {
    const level = normalizeSurrealAuthLevel(authLevel);
    const rootAuth = { username: user, password: pass };
    const nsAuth = namespace ? { namespace, username: user, password: pass } : null;
    const dbAuth = namespace && database ? { namespace, database, username: user, password: pass } : null;

    const candidates: Array<Record<string, string> | null> = [];
    if (level === "namespace") {
        candidates.push(nsAuth, dbAuth, rootAuth);
    } else if (level === "database") {
        candidates.push(dbAuth, nsAuth, rootAuth);
    } else if (level === "root") {
        candidates.push(rootAuth, nsAuth, dbAuth);
    } else {
        // auto
        if (user === "root" || !namespace) {
            candidates.push(rootAuth, nsAuth, dbAuth);
        } else if (!database) {
            candidates.push(nsAuth, rootAuth);
        } else {
            candidates.push(dbAuth, nsAuth, rootAuth);
        }
    }

    const seen = new Set<string>();
    const result: Array<Record<string, string>> = [];
    for (const c of candidates) {
        if (!c) continue;
        const sig = JSON.stringify(c);
        if (!seen.has(sig)) {
            seen.add(sig);
            result.push(c);
        }
    }
    return result;
}

/**
 * Creates and connects a Surreal client with timeout and sensible auth fallback.
 * Critical: When connection fails, a fresh Surreal instance MUST be created because
 * reusing an errored/closed Surreal client in the v2 SDK throws ConnectionUnavailableError.
 */
async function createConnectedClient(
    url: string,
    user: string,
    pass: string,
    namespace?: string,
    database?: string,
    connectTimeoutMs = 3000,
    authLevel: SurrealAuthLevel = "auto",
): Promise<Surreal> {
    const authAttempts = buildSurrealAuthAttempts(user, pass, namespace, database, authLevel);

    let lastError: any;
    for (const auth of authAttempts) {
        const client = new Surreal();
        try {
            await connectWithTimeout(client, url, { authentication: auth }, connectTimeoutMs);
            return client;
        } catch (err: any) {
            lastError = err;
            try {
                Promise.resolve(client.close()).catch(() => {});
            } catch {}
            console.warn(
                `[DB] Auth attempt failed (${Object.keys(auth).join(", ")}) [ns=${auth.namespace || "-"}, db=${auth.database || "-"}, user=${auth.username || "-"}]: ${err?.message || err}`,
            );
            // If the server timed out at the socket level, retrying other auth scopes won't succeed.
            if (String(err?.message || "").toLowerCase().includes("timed out")) {
                throw err;
            }
        }
    }
    throw lastError;
}

// Cache the connection promise so concurrent requests await the same initial connection.
// We avoid globalThis as it can cause Nitro worker hangs when dealing with WebSockets/WASM.
let dbPromise: Promise<TracedDb> | null = null;

interface PoolEntry {
    promise: Promise<TracedDb>;
    lastUsed: number;
}
const MAX_POOL_ENTRIES = 32;
const POOL_IDLE_TTL_MS = 10 * 60 * 1000;
const dynamicDbs = new Map<string, PoolEntry>();
const customDbs = new Map<string, PoolEntry>();

function touchPoolEntry(map: Map<string, PoolEntry>, key: string): Promise<TracedDb> | null {
    const existing = map.get(key);
    if (!existing) return null;
    existing.lastUsed = Date.now();
    map.delete(key);
    map.set(key, existing);
    return existing.promise;
}

function evictPoolEntry(map: Map<string, PoolEntry>, key: string): void {
    const existing = map.get(key);
    if (!existing) return;
    map.delete(key);
    existing.promise.then((traced) => traced.close()).catch(() => {});
}

function evictPoolOverflow(map: Map<string, PoolEntry>): void {
    while (map.size >= MAX_POOL_ENTRIES) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        evictPoolEntry(map, oldestKey);
    }
}

const poolSweepTimer = setInterval(() => {
    const cutoff = Date.now() - POOL_IDLE_TTL_MS;
    for (const [k, entry] of dynamicDbs) {
        if (entry.lastUsed < cutoff) evictPoolEntry(dynamicDbs, k);
    }
    for (const [k, entry] of customDbs) {
        if (entry.lastUsed < cutoff) evictPoolEntry(customDbs, k);
    }
}, 60_000);
if (typeof (poolSweepTimer as any).unref === "function") {
    (poolSweepTimer as any).unref();
}

const DEFAULT_SURREALDB_URL = "wss://app.ux-ti.com/rpc";
const DEFAULT_SURREALDB_USER = "solid";
const DEFAULT_SURREALDB_PASS = "sol1d";
const DEFAULT_SURREALDB_NS = "solidflow";
const DEFAULT_SURREALDB_DB = "main";

export async function getDb(): Promise<TracedDb> {
    if (dbPromise) {
        return dbPromise;
    }

    dbPromise = Sentry.startSpan(
        {
            name: "SurrealDB Connect (main)",
            op: "db.connect",
            attributes: { "db.system": "surrealdb" },
        },
        async (connectSpan) => {
            // Define connection credentials with sensible fallbacks
            const url = process.env.SURREALDB_URL || DEFAULT_SURREALDB_URL;
            const user = process.env.SURREALDB_USER || DEFAULT_SURREALDB_USER;
            const pass = process.env.SURREALDB_PASS || DEFAULT_SURREALDB_PASS;
            const namespace = process.env.SURREALDB_NS || DEFAULT_SURREALDB_NS;
            const database = process.env.SURREALDB_DB || DEFAULT_SURREALDB_DB;
            const authLevel = normalizeSurrealAuthLevel(process.env.SURREALDB_AUTH_LEVEL);
            const connectTimeoutMs = Number(process.env.SURREALDB_CONNECT_TIMEOUT_MS || 8000);

            connectSpan.setAttribute("db.url", url);
            connectSpan.setAttribute("db.namespace", namespace);
            connectSpan.setAttribute("db.name", database);

            console.log(`[DB] [INIT] Connecting to SurrealDB at ${url}...`);

            try {
                console.log(`[DB] [INIT] Authenticating as user: ${user} (scope: ${authLevel})`);
                const db = await createConnectedClient(url, user, pass, namespace, database, connectTimeoutMs, authLevel);

                // Ensure namespace and database exist (ignore IAM errors for DB-scoped users)
                try {
                    console.log(`[DB] [INIT] Ensuring namespace exists: ${namespace}`);
                    await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}`);
                } catch (e: any) {
                    // DB-level users do not have permissions to DEFINE NAMESPACE
                }
                await db.use({ namespace });
                
                try {
                    console.log(`[DB] [INIT] Ensuring database exists: ${database}`);
                    await db.query(`DEFINE DATABASE IF NOT EXISTS ${database}`);
                } catch (e: any) {
                    // DB-level users do not have permissions to DEFINE DATABASE
                }
                await db.use({ namespace, database });

                // Ensure standard tables exist
                try {
                    await db.query(STANDARD_TABLES_SQL);
                } catch (e: any) {
                    // Ignore if unable to define tables
                }

                // Define indexes asynchronously in the background so we do NOT block getDb() on startup
                db.query(`
                    DEFINE INDEX IF NOT EXISTS vote_target ON vote FIELDS target_kind, target_key;
                    DEFINE INDEX IF NOT EXISTS vote_user ON vote FIELDS target_kind, user_sub;
                    DEFINE INDEX IF NOT EXISTS idx_dashboard_updated ON dashboard FIELDS updated_at;
                    DEFINE INDEX IF NOT EXISTS idx_workflow_updated ON workflow FIELDS updated_at;
                    DEFINE INDEX IF NOT EXISTS idx_workflow_run_lookup ON workflow_run FIELDS workflowId, startTime;
                    DEFINE INDEX IF NOT EXISTS idx_workflow_run_status ON workflow_run FIELDS status, startTime;
                    DEFINE INDEX IF NOT EXISTS idx_group_member_sub ON group_member FIELDS userSub;
                    DEFINE INDEX IF NOT EXISTS idx_group_member_username ON group_member FIELDS username;
                    DEFINE FIELD IF NOT EXISTS username_lc ON group_member VALUE string::lowercase(username ?? '');
                    DEFINE INDEX IF NOT EXISTS idx_group_member_username_lc ON group_member FIELDS username_lc;
                    UPDATE group_member SET username_lc = string::lowercase(username ?? '') WHERE username_lc = NONE;
                    DEFINE INDEX IF NOT EXISTS idx_group_namespace_owner ON group_namespace FIELDS owner;
                    DEFINE INDEX IF NOT EXISTS idx_connection_key_version ON connection FIELDS key_version;
                    DEFINE INDEX IF NOT EXISTS idx_ai_agent_session_owner ON ai_agent_session FIELDS owner_sub, updated_at;
                `).catch((e: any) => console.warn("[DB] [INIT] Background index definition warning:", e?.message));

                console.log(
                    `[DB] [INIT] Successfully connected to ${namespace}/${database}`,
                );

                const traced = new TracedDb(db, database, () => resetDbConnection());

                // Initialize workflow scheduler and built-in system schemas ONCE on the server
                if (typeof window === "undefined" && !isBootstrapped) {
                    isBootstrapped = true;
                    bootstrapDefaultData(traced).catch((err) =>
                        console.error("[DB] [INIT] Failed to register built-in schemas:", err)
                    );

                    console.log("[DB] [INIT] Initializing workflow scheduler...");
                    // Run in background so it doesn't block the first request
                    initWorkflowScheduler().catch((err) =>
                        console.error("[DB] [INIT] Failed to init scheduler:", err),
                    );
                }

                return traced;
            } catch (err: any) {
                console.error("[DB] [INIT] Failed to connect to SurrealDB:", err.message);
                Sentry.captureException(err);
                dbPromise = null;
                throw err;
            }
        },
    );

    return dbPromise;
}

let isBootstrapped = false;

export function resetDbConnection() {
    if (dbPromise) {
        dbPromise.then((traced) => traced.close()).catch(() => {});
        dbPromise = null;
    }
}

export async function getDynamicDb(dbName: string): Promise<TracedDb> {
    const cached = touchPoolEntry(dynamicDbs, dbName);
    if (cached) {
        return cached;
    }

    evictPoolOverflow(dynamicDbs);
    const entry: PoolEntry = { promise: null as any, lastUsed: Date.now() };
    const promise = Sentry.startSpan(
        {
            name: `SurrealDB Connect (${dbName})`,
            op: "db.connect",
            attributes: {
                "db.system": "surrealdb",
                "db.name": dbName,
            },
        },
        async (connectSpan) => {
            const url = process.env.SURREALDB_URL || DEFAULT_SURREALDB_URL;
            const user = process.env.SURREALDB_USER || DEFAULT_SURREALDB_USER;
            const pass = process.env.SURREALDB_PASS || DEFAULT_SURREALDB_PASS;
            const namespace = process.env.SURREALDB_NS || DEFAULT_SURREALDB_NS;
            const authLevel = normalizeSurrealAuthLevel(process.env.SURREALDB_AUTH_LEVEL);
            const connectTimeoutMs = Number(process.env.SURREALDB_CONNECT_TIMEOUT_MS || 8000);

            connectSpan.setAttribute("db.url", url);
            connectSpan.setAttribute("db.namespace", namespace);

            console.log(
                `[DB] [DYNAMIC] Connecting to dynamic database '${dbName}' at ${url}...`,
            );
            try {
                const s = await createConnectedClient(url, user, pass, namespace, dbName, connectTimeoutMs, authLevel);
                await s.use({ namespace, database: dbName });
                console.log(`[DB] [DYNAMIC] Successfully connected to '${dbName}'`);
                const traced = new TracedDb(s, dbName, () => {
                    if (dynamicDbs.get(dbName) === entry) {
                        evictPoolEntry(dynamicDbs, dbName);
                    } else {
                        traced.close().catch(() => {});
                    }
                });
                return traced;
            } catch (err: any) {
                console.error(
                    `[DB] [DYNAMIC] Failed to connect to dynamic database ${dbName}:`,
                    err.message,
                );
                Sentry.captureException(err);
                if (dynamicDbs.get(dbName) === entry) {
                    dynamicDbs.delete(dbName);
                }
                throw err;
            }
        },
    );

    entry.promise = promise;
    dynamicDbs.set(dbName, entry);
    return promise;
}

export interface CustomDbOpts {
    url?: string;
    user?: string;
    pass?: string;
    namespace?: string;
    database?: string;
    authLevel?: SurrealAuthLevel;
    timeoutMs?: number;
}

export async function getCustomDb(opts: CustomDbOpts): Promise<TracedDb> {
    const url = opts.url || process.env.SURREALDB_URL || DEFAULT_SURREALDB_URL;
    const user = opts.user || process.env.SURREALDB_USER || DEFAULT_SURREALDB_USER;
    const pass = opts.pass || process.env.SURREALDB_PASS || DEFAULT_SURREALDB_PASS;
    const namespace = opts.namespace || process.env.SURREALDB_NS || DEFAULT_SURREALDB_NS;
    const database = opts.database || "main";
    const authLevel = normalizeSurrealAuthLevel(opts.authLevel);
    const connectTimeoutMs = opts.timeoutMs || Number(process.env.SURREALDB_CONNECT_TIMEOUT_MS || 8000);

    const cacheKey = `${url}|${user}|${pass}|${namespace}|${database}|${authLevel}`;

    const cached = touchPoolEntry(customDbs, cacheKey);
    if (cached) {
        return cached;
    }

    evictPoolOverflow(customDbs);
    const entry: PoolEntry = { promise: null as any, lastUsed: Date.now() };
    const promise = Sentry.startSpan(
        {
            name: `SurrealDB Connect (custom: ${database})`,
            op: "db.connect",
            attributes: {
                "db.system": "surrealdb",
                "db.name": database,
            },
        },
        async (connectSpan) => {
            connectSpan.setAttribute("db.url", url);
            connectSpan.setAttribute("db.namespace", namespace);

            console.log(
                `[DB] [CUSTOM] Connecting to custom database '${database}' (ns: '${namespace}', user: '${user}', scope: ${authLevel}) at ${url}...`,
            );
            try {
                const s = await createConnectedClient(url, user, pass, namespace, database, connectTimeoutMs, authLevel);
                
                await s.use({ namespace, database });
                
                console.log(`[DB] [CUSTOM] Successfully connected to '${database}'`);
                const traced = new TracedDb(s, database, () => {
                    if (customDbs.get(cacheKey) === entry) {
                        evictPoolEntry(customDbs, cacheKey);
                    } else {
                        traced.close().catch(() => {});
                    }
                });
                return traced;
            } catch (err: any) {
                console.error(
                    `[DB] [CUSTOM] Failed to connect to custom database ${database}:`,
                    err.message,
                );
                Sentry.captureException(err);
                if (customDbs.get(cacheKey) === entry) {
                    customDbs.delete(cacheKey);
                }
                throw err;
            }
        },
    );

    entry.promise = promise;
    customDbs.set(cacheKey, entry);
    return promise;
}

