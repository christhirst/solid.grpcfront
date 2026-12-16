import { createHash } from "node:crypto";
import type { EffectiveAccessContext } from "./groupAuth";

function normalizeEtagToken(raw: string): string {
  return raw.trim().replace(/^W\//i, "");
}

/**
 * Checks whether an incoming HTTP `If-None-Match` header matches the computed ETag.
 * Handles weak (`W/`) prefixes, `*`, and comma-separated ETag lists.
 */
export function isEtagMatch(request: Request, etag: string): boolean {
  const header = request.headers.get("if-none-match");
  if (!header || !etag) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = normalizeEtagToken(etag);
  return trimmed
    .split(",")
    .map((part) => normalizeEtagToken(part))
    .some((candidate) => candidate.length > 0 && candidate === target);
}

function hashFingerprint(prefix: string, parts: string[]): string {
  const digest = createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
  return `W/"${prefix}-${digest}"`;
}

function formatContextKey(ctx: EffectiveAccessContext): string {
  const grants = Array.isArray(ctx.activeGrants)
    ? ctx.activeGrants
        .map((g) => `${g.group}:${[...(g.rights || [])].sort().join(",")}`)
        .sort()
        .join(";")
    : "";
  return `${ctx.sub}|${ctx.platformRole}|${ctx.isAdmin ? "1" : "0"}|${ctx.isSimulating ? "1" : "0"}|${ctx.disableOwnerBypass ? "1" : "0"}|${grants}`;
}

function extractRows(res: any): any[] {
  if (!Array.isArray(res)) return [];
  if (Array.isArray(res[0])) return res[0];
  return res;
}

async function queryVoteFingerprint(db: any, kind: "workflow" | "dashboard"): Promise<string> {
  try {
    const res = await db.query(
      "SELECT count() AS c, math::sum(value) AS s, math::max(updated_at) AS m FROM vote WHERE target_kind = $kind GROUP ALL;",
      { kind }
    );
    const rows = extractRows(res);
    const r = rows[0];
    if (!r) return "0|0|";
    return `${Number(r.c || 0)}|${Number(r.s || 0)}|${String(r.m || "")}`;
  } catch {
    return "0|0|";
  }
}

/**
 * Computes a lightweight weak ETag for `GET /api/workflows` without fetching heavy
 * `steps`, `protoContent`, or `graph` payloads, allowing unchanged background polls
 * to short-circuit with `304 Not Modified`.
 */
export async function computeWorkflowListEtag(
  db: any,
  ctx: EffectiveAccessContext,
  q: string
): Promise<string> {
  const [metaRows, voteSig] = await Promise.all([
    (async () => {
      try {
        const res = await db.query(
          "SELECT id, updated_at, tags, owner, visibility, name FROM workflow ORDER BY updated_at DESC"
        );
        return extractRows(res);
      } catch (e: any) {
        if (e?.message?.includes("does not exist")) return [];
        throw e;
      }
    })(),
    queryVoteFingerprint(db, "workflow"),
  ]);

  const rowSigs = metaRows.map((w: any) => {
    const id = w?.id ? String(w.id).replace(/[⟨⟩`]/g, "") : "";
    const tags = Array.isArray(w?.tags) ? [...w.tags].sort().join(",") : "";
    return `${id}|${w?.updated_at || ""}|${w?.name || ""}|${w?.owner || ""}|${w?.visibility || ""}|${tags}`;
  });

  return hashFingerprint("wf", [formatContextKey(ctx), `q:${q}`, `v:${voteSig}`, ...rowSigs]);
}

/**
 * Computes a lightweight weak ETag for `GET /api/dashboards` without fetching heavy
 * `buttons` / widget configs, allowing unchanged background polls to return `304 Not Modified`.
 */
export async function computeDashboardListEtag(
  db: any,
  ctx: EffectiveAccessContext,
  q: string,
  libraryOnly: boolean
): Promise<string> {
  const [metaRows, voteSig] = await Promise.all([
    (async () => {
      try {
        const res = await db.query(
          "SELECT id, updated_at, tags, content_tags, owner, isPublic, slug, namespace, name FROM dashboard ORDER BY updated_at DESC"
        );
        return extractRows(res);
      } catch (e: any) {
        if (e?.message?.includes("does not exist")) return [];
        throw e;
      }
    })(),
    queryVoteFingerprint(db, "dashboard"),
  ]);

  const rowSigs = metaRows.map((d: any) => {
    const id = d?.id ? String(d.id).replace(/[⟨⟩`]/g, "") : "";
    const tags = Array.isArray(d?.tags) ? [...d.tags].sort().join(",") : "";
    const cTags = Array.isArray(d?.content_tags) ? [...d.content_tags].sort().join(",") : "";
    return `${id}|${d?.updated_at || ""}|${d?.name || ""}|${d?.owner || ""}|${d?.isPublic ? "1" : "0"}|${d?.namespace || ""}|${d?.slug || ""}|${tags}|${cTags}`;
  });

  return hashFingerprint("db", [
    formatContextKey(ctx),
    `q:${q}`,
    `lib:${libraryOnly ? "1" : "0"}`,
    `v:${voteSig}`,
    ...rowSigs,
  ]);
}
