import { APIEvent } from "@solidjs/start/server";
import { getDynamicDb } from "~/lib/db";
import { isValidDatabaseIdentifier, requireDatabaseAccess } from "~/lib/databaseAuth";
import { parseDatabaseTables, parseTableSchema } from "~/lib/surrealSchema";

export async function GET({ params, request }: APIEvent) {
  try {
    const dbName = params.db;
    const tableName = params.table;

    const access = await requireDatabaseAccess(request, dbName, "view");
    if (!access.ok) return access.response;

    if (!isValidDatabaseIdentifier(tableName)) {
      return Response.json({ success: false, error: "Invalid table name" }, { status: 400 });
    }

    const db = await getDynamicDb(dbName!);
    const infoDbRes = await db.query("INFO FOR DATABASE;");
    const summaries = parseDatabaseTables(infoDbRes?.[0]);
    const summary = summaries.find((t) => t.name === tableName);

    if (!summary) {
      return Response.json(
        { success: false, error: `Table '${tableName}' not found in database '${dbName}'.` },
        { status: 404 }
      );
    }

    const infoTableRes = await db.query(`INFO FOR TABLE \`${tableName}\`;`);
    const schema = parseTableSchema(tableName, summary.rawDdl, infoTableRes?.[0]);

    return Response.json({ success: true, data: schema });
  } catch (err: any) {
    return Response.json({ success: false, error: err.message }, { status: 500 });
  }
}
