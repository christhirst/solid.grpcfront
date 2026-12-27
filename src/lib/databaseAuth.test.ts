import { describe, expect, test } from "bun:test";
import { buildAccessContext } from "./groupAuth";
import {
  buildDatabaseMetaResponse,
  isDatabaseAccessible,
  isValidDatabaseIdentifier,
  normalizeDatabaseMeta,
  unwrapQueryRows,
} from "./databaseAuth";

describe("databaseAuth helpers", () => {
  test("isValidDatabaseIdentifier accepts safe identifiers and rejects injection", () => {
    expect(isValidDatabaseIdentifier("research_db_1")).toBe(true);
    expect(isValidDatabaseIdentifier("main")).toBe(true);
    expect(isValidDatabaseIdentifier("bad-name")).toBe(false);
    expect(isValidDatabaseIdentifier("foo; DROP TABLE x")).toBe(false);
    expect(isValidDatabaseIdentifier("`foo`")).toBe(false);
    expect(isValidDatabaseIdentifier("")).toBe(false);
    expect(isValidDatabaseIdentifier(null)).toBe(false);
  });

  test("unwrapQueryRows unwraps SurrealDB v2 statement result arrays cleanly", () => {
    expect(unwrapQueryRows([[{ id: "a:1" }, { id: "a:2" }]])).toEqual([
      { id: "a:1" },
      { id: "a:2" },
    ]);
    expect(unwrapQueryRows([[]])).toEqual([]);
    expect(unwrapQueryRows([])).toEqual([]);
    expect(unwrapQueryRows([{ id: "flat:1" }])).toEqual([{ id: "flat:1" }]);
  });

  test("normalizeDatabaseMeta preserves optional description and defaults", () => {
    expect(normalizeDatabaseMeta("research_ai")).toEqual({
      name: "research_ai",
      owner: "anonymous",
      tags: [],
    });
    expect(
      normalizeDatabaseMeta("research_ai", {
        owner: "user-1",
        tags: ["science"],
        description: "  Collected AI papers  ",
      })
    ).toEqual({
      name: "research_ai",
      owner: "user-1",
      tags: ["science"],
      description: "Collected AI papers",
    });
  });

  test("isDatabaseAccessible preserves anonymous/admin/owner/tag rules", () => {
    const anon = buildAccessContext({ sub: "anonymous", idpRole: "viewer" });
    const admin = buildAccessContext({ sub: "admin-1", idpRole: "admin" });
    const untagged = normalizeDatabaseMeta("public_db");
    const owned = normalizeDatabaseMeta("private_db", { owner: "alice", tags: [] });
    const tagged = normalizeDatabaseMeta("team_db", { owner: "anonymous", tags: ["science"] });

    // Anonymous can only view untagged/ownerless DBs, never write
    expect(isDatabaseAccessible(anon, untagged, "view")).toBe(true);
    expect(isDatabaseAccessible(anon, untagged, "write")).toBe(false);
    expect(isDatabaseAccessible(anon, owned, "view")).toBe(false);
    expect(isDatabaseAccessible(anon, tagged, "view")).toBe(false);

    // Admin can view and write all DBs
    expect(isDatabaseAccessible(admin, untagged, "view")).toBe(true);
    expect(isDatabaseAccessible(admin, owned, "view")).toBe(true);
    expect(isDatabaseAccessible(admin, tagged, "write")).toBe(true);

    const metaResp = buildDatabaseMetaResponse(
      admin,
      normalizeDatabaseMeta("research_ai", {
        owner: "admin-1",
        tags: ["science"],
        description: "Papers",
      })
    );
    expect(metaResp.description).toBe("Papers");
    expect(metaResp.owner).toBe("admin-1");
    expect(metaResp.tags).toEqual(["science"]);
    expect(metaResp.permissions.canView).toBe(true);
  });
});
