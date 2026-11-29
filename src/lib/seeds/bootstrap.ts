import { RecordId } from "surrealdb";
import { AUTHZEN_PROTO_CONTENT } from "~/lib/authzenProto";

/**
 * Ensures built-in system schemas (such as OpenID AuthZEN 1.0 `authzen.proto`)
 * are registered in SurrealDB on server startup. Does NOT seed default dashboards,
 * workflows, or connections.
 */
export async function bootstrapDefaultData(db: any): Promise<void> {
  try {
    const authzenProtoId = new RecordId("proto_file", "authzen");
    const existingProto = await db.select(authzenProtoId).catch(() => null);
    const protoRecord = Array.isArray(existingProto) ? existingProto[0] : existingProto;
    if (!protoRecord) {
      const now = new Date().toISOString();
      await db.query("UPSERT $id CONTENT $data;", {
        id: authzenProtoId,
        data: {
          name: "authzen.proto",
          content: AUTHZEN_PROTO_CONTENT,
          owner: "anonymous",
          visibility: "public",
          tags: ["public", "authzen"],
          created_at: now,
          updated_at: now,
        },
      });
    }
  } catch (e: any) {
    console.warn("[DB] [BOOTSTRAP] Error during built-in proto schema check/registration:", e?.message || e);
  }
}
