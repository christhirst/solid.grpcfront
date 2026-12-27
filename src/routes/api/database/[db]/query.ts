import { APIEvent } from "@solidjs/start/server";
import { getDynamicDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import { requireDatabaseAccess } from "~/lib/databaseAuth";

export async function POST(event: APIEvent) {
  try {
    const dbName = event.params.db;
    const access = await requireDatabaseAccess(event.request, dbName, "write", {
      requireManageCapability: true,
      manageErrorMessage: "Admin role is required to execute database console queries.",
    });
    if (!access.ok) return access.response;

    const { query } = await readJsonBody(event);
    if (!query || typeof query !== "string") {
      return new Response(JSON.stringify({ success: false, error: "Query string required" }), { status: 400 });
    }

    const db = await getDynamicDb(dbName!);

    const result = await db.query(query);

    return new Response(JSON.stringify({ success: true, data: result }), {
      headers: { "content-type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
}
