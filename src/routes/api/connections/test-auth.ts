import { APIEvent } from "@solidjs/start/server";
import { RecordId } from "surrealdb";
import { getDb } from "~/lib/db";
import { normalizeConnection, testConnectionAuth } from "~/lib/connections";
import { getEffectiveAccessContext } from "~/lib/auth";
import { canAccessResource } from "~/lib/groupAuth";
import { CONNECTION_SECRET_FIELDS } from "~/lib/vaultRef";
import { mergeMaskedConnectionSecrets } from "~/lib/crypto/envelope";

export async function POST(event: APIEvent) {
  try {
    const body = await new Response(event.request.body).json();
    let config: any = mergeMaskedConnectionSecrets(body || {}, null, CONNECTION_SECRET_FIELDS);
    let targetDbId: string | undefined;
    let canEditTarget = false;
    let db: any;

    // Resolve saved connection from DB when connectionId is supplied so masked `"********"` secrets restore cleanly
    if (body?.connectionId) {
      db = await getDb();
      const ctx = await getEffectiveAccessContext(event.request, db);
      const rawId = String(body.connectionId);
      const dbId = (rawId.includes(":") ? rawId.split(":")[1] : rawId).replace(/[⟨⟩]/g, "").trim();
      const record = await db.select(new RecordId("connection", dbId));
      const conn = Array.isArray(record) ? record[0] : record;
      if (!conn) {
        return new Response(
          JSON.stringify({
            success: false,
            authTest: true,
            error: `Connection ${body.connectionId} not found`,
          }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        );
      }
      const hasRealOwner = Boolean(conn.owner && conn.owner !== "anonymous");
      const hasTags = Array.isArray(conn.tags) && conn.tags.length > 0;
      if (
        ctx.sub === "anonymous"
          ? hasRealOwner || hasTags
          : !canAccessResource(ctx, conn, "view")
      ) {
        return Response.json(
          {
            success: false,
            authTest: true,
            error: "You do not have permission to test authentication for this connection.",
          },
          { status: 403 }
        );
      }

      config = mergeMaskedConnectionSecrets({ ...conn, ...body }, conn, CONNECTION_SECRET_FIELDS);
      targetDbId = dbId;
      canEditTarget = ctx.sub === "anonymous" || canAccessResource(ctx, conn, "write");
    }

    const normalized = normalizeConnection(config);
    const result = await testConnectionAuth(normalized);

    if (targetDbId && db && canEditTarget && result.authType === "oauth") {
      if (result.success) {
        try {
          const verifiedAt = new Date().toISOString();
          await db.query("UPDATE $id MERGE $data", {
            id: new RecordId("connection", targetDbId),
            data: {
              oauthVerifiedAt: verifiedAt,
              oauthLastError: null,
              oauthProvider: true,
              updated_at: verifiedAt,
            },
          });
          result.oauthVerifiedAt = verifiedAt;
        } catch {}
      } else {
        try {
          await db.query("UPDATE $id MERGE $data", {
            id: new RecordId("connection", targetDbId),
            data: {
              oauthLastError: result.error || "OAuth authentication failed",
              updated_at: new Date().toISOString(),
            },
          });
        } catch {}
      }
    }

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(
      JSON.stringify({
        success: false,
        authTest: true,
        error: err?.message || "Failed to test connection authentication",
      }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}
