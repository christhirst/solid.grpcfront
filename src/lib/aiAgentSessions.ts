import { RecordId } from "surrealdb";
import type { EffectiveAccessContext } from "~/lib/groupAuth";

export interface OwnedAiAgentSession {
  session_id: string;
  owner_sub: string;
  title: string;
  created_at: string;
  updated_at: string;
}

function cleanSessionId(sessionId: string): string {
  return String(sessionId || "")
    .trim()
    .replace(/^ai_agent_session:/, "")
    .replace(/[⟨⟩]/g, "");
}

function unwrapRows(result: any): any[] {
  if (!result) return [];
  if (Array.isArray(result)) {
    return Array.isArray(result[0]) ? result[0] : result;
  }
  return [result];
}

export async function recordAgentSessionOwnership(
  db: any,
  input: { sessionId: string; ownerSub: string; title?: string }
): Promise<void> {
  const sid = cleanSessionId(input.sessionId);
  if (!db || !sid) return;
  const now = new Date().toISOString();
  const ownerSub = (input.ownerSub || "anonymous").trim() || "anonymous";
  const title = (input.title || "AI Helper conversation").trim().slice(0, 80);

  try {
    const rid = new RecordId("ai_agent_session", sid);
    const existingRes = await db.select(rid).catch(() => null);
    const existing = Array.isArray(existingRes) ? existingRes[0] : existingRes;
    const data = {
      session_id: sid,
      owner_sub: existing?.owner_sub || ownerSub,
      title: existing?.title || title,
      created_at: existing?.created_at || now,
      updated_at: now,
    };
    try {
      await db.upsert(rid).content(data);
    } catch {
      await db.query("UPSERT $id CONTENT $data", { id: rid, data });
    }
  } catch (err: any) {
    console.warn("[AI Agent Session] Failed to record ownership:", err?.message || err);
  }
}

export async function canAccessAgentSession(
  db: any,
  sessionId: string,
  ctx: EffectiveAccessContext
): Promise<boolean> {
  if (ctx?.isAdmin) return true;
  const sid = cleanSessionId(sessionId);
  if (!db || !sid) return false;

  try {
    const rid = new RecordId("ai_agent_session", sid);
    const rec = await db.select(rid).catch(() => null);
    const row = Array.isArray(rec) ? rec[0] : rec;
    if (!row) return false;
    const ownerSub = String(row.owner_sub || "");
    return ownerSub === (ctx?.sub || "anonymous");
  } catch {
    return false;
  }
}

export async function listOwnedAgentSessions(
  db: any,
  ctx: EffectiveAccessContext,
  limit = 25
): Promise<OwnedAiAgentSession[]> {
  if (!db) return [];
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 25, 1), 100);
  const ownerSub = ctx?.sub || "anonymous";

  try {
    const res = await db.query(
      "SELECT * FROM ai_agent_session WHERE owner_sub = $ownerSub ORDER BY updated_at DESC LIMIT $limit;",
      { ownerSub, limit: safeLimit }
    );
    return unwrapRows(res)
      .filter((r) => r && r.session_id)
      .map((r) => ({
        session_id: String(r.session_id),
        owner_sub: String(r.owner_sub || ownerSub),
        title: String(r.title || "AI Helper conversation"),
        created_at: String(r.created_at || r.updated_at || ""),
        updated_at: String(r.updated_at || r.created_at || ""),
      }));
  } catch (err: any) {
    if (!String(err?.message || "").includes("does not exist")) {
      console.warn("[AI Agent Session] Failed to list sessions:", err?.message || err);
    }
    return [];
  }
}

export async function deleteAgentSessionOwnership(db: any, sessionId: string): Promise<void> {
  const sid = cleanSessionId(sessionId);
  if (!db || !sid) return;
  try {
    await db.delete(new RecordId("ai_agent_session", sid));
  } catch {
    await db.query("DELETE $id;", { id: new RecordId("ai_agent_session", sid) }).catch(() => {});
  }
}
