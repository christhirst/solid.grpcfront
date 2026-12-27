import { APIEvent } from "@solidjs/start/server";
import { getDynamicDb } from "~/lib/db";
import { requireDatabaseAccess } from "~/lib/databaseAuth";
import { parseDatabaseTables } from "~/lib/surrealSchema";

export async function GET({ params, request }: APIEvent) {
  try {
    const dbName = params.db;
    const access = await requireDatabaseAccess(request, dbName, "view");
    if (!access.ok) return access.response;

    const db = await getDynamicDb(dbName!);

    // INFO FOR DATABASE returns an object with a 'tables' map of table name -> DEFINE TABLE DDL
    const info = await db.query("INFO FOR DATABASE;");
    const tables = parseDatabaseTables(info?.[0]);

    return new Response(
      JSON.stringify({
        success: true,
        // Keep `data` as string[] for backwards compatibility
        data: tables.map((t) => t.name),
        tables,
      }),
      {
        headers: { "content-type": "application/json" },
      }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
}
