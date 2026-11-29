import { describe, expect, it } from "bun:test";
import { bootstrapDefaultData } from "./bootstrap";

describe("bootstrapDefaultData", () => {
  it("registers built-in authzen.proto without seeding dashboards, workflows, or connections", async () => {
    const queries: Array<{ sql: string; vars?: Record<string, any> }> = [];
    const mockDb = {
      select: async () => null,
      query: async (sql: string, vars?: Record<string, any>) => {
        queries.push({ sql, vars });
        return [];
      },
    };

    await bootstrapDefaultData(mockDb);

    expect(queries.length).toBe(1);
    expect(queries[0].sql).toContain("UPSERT $id CONTENT $data;");
    expect(String(queries[0].vars?.id)).toBe("proto_file:authzen");
    expect(queries[0].vars?.data?.name).toBe("authzen.proto");

    const allSql = queries.map((q) => q.sql).join("\n").toLowerCase();
    expect(allSql).not.toContain("dashboard");
    expect(allSql).not.toContain("workflow");
    expect(allSql).not.toContain("connection");
  });

  it("does not overwrite proto_file:authzen when it already exists", async () => {
    const queries: Array<{ sql: string; vars?: Record<string, any> }> = [];
    const mockDb = {
      select: async () => ({ id: "proto_file:authzen", name: "authzen.proto" }),
      query: async (sql: string, vars?: Record<string, any>) => {
        queries.push({ sql, vars });
        return [];
      },
    };

    await bootstrapDefaultData(mockDb);

    expect(queries.length).toBe(0);
  });
});
