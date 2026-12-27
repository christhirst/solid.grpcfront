import { APIEvent } from "@solidjs/start/server";
import { getDynamicDb } from "~/lib/db";
import { readJsonBody } from "~/lib/requestUtils";
import {
  isValidDatabaseIdentifier,
  requireDatabaseAccess,
  unwrapQueryRows,
} from "~/lib/databaseAuth";

export async function GET({ params, request }: APIEvent) {
  try {
    const dbName = params.db;
    const tableName = params.table;

    const access = await requireDatabaseAccess(request, dbName, "view");
    if (!access.ok) return access.response;

    if (!isValidDatabaseIdentifier(tableName)) {
      return new Response(JSON.stringify({ success: false, error: "Invalid table name" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    const url = new URL(request.url);
    const parsedLimit = Number.parseInt(url.searchParams.get("limit") || "500", 10);
    const parsedStart = Number.parseInt(url.searchParams.get("start") || "0", 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(5000, Math.max(1, parsedLimit)) : 500;
    const start = Number.isFinite(parsedStart) ? Math.max(0, parsedStart) : 0;

    const db = await getDynamicDb(dbName!);

    // Select paginated records and unwrap SurrealDB v2 statement result (`[rows]`) to a flat array
    const result = await db.query(`SELECT * FROM \`${tableName}\` LIMIT $limit START $start`, {
      limit,
      start,
    });
    const records = unwrapQueryRows(result);

    return new Response(JSON.stringify({ success: true, data: records }), {
      headers: { "content-type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
}

export async function POST(event: APIEvent) {
  try {
    const dbName = event.params.db;
    const tableName = event.params.table;

    const access = await requireDatabaseAccess(event.request, dbName, "write", {
      requireManageCapability: true,
      manageErrorMessage: "Admin role is required to create database records.",
    });
    if (!access.ok) return access.response;

    if (!isValidDatabaseIdentifier(tableName)) {
      return new Response(JSON.stringify({ success: false, error: "Invalid table name" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    const { data } = await readJsonBody(event);
    if (!data || typeof data !== "object") {
      return new Response(JSON.stringify({ success: false, error: "Data object required" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    const db = await getDynamicDb(dbName!);

    const result = await db.query(`CREATE \`${tableName}\` CONTENT $data`, { data });

    return new Response(JSON.stringify({ success: true, data: unwrapQueryRows(result) }), {
      headers: { "content-type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
}
