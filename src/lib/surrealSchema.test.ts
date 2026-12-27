import { describe, expect, test } from "bun:test";
import {
  computeTableColumns,
  isOptionalSurrealType,
  parseDatabaseTables,
  parseTableSchema,
} from "./surrealSchema";

describe("parseDatabaseTables", () => {
  test("parses SCHEMAFULL and SCHEMALESS tables with comments from INFO FOR DATABASE", () => {
    const info = {
      tables: {
        articles:
          "DEFINE TABLE articles TYPE NORMAL SCHEMAFULL COMMENT 'Researched web articles' PERMISSIONS FULL",
        notes: "DEFINE TABLE notes TYPE NORMAL SCHEMALESS PERMISSIONS NONE",
        events:
          "DEFINE TABLE IF NOT EXISTS `events` TYPE NORMAL SCHEMAFULL COMMENT 'User\\'s events' PERMISSIONS FULL",
      },
    };

    const result = parseDatabaseTables(info);
    expect(result).toEqual([
      {
        name: "articles",
        mode: "schemafull",
        comment: "Researched web articles",
        rawDdl:
          "DEFINE TABLE articles TYPE NORMAL SCHEMAFULL COMMENT 'Researched web articles' PERMISSIONS FULL",
      },
      {
        name: "notes",
        mode: "schemaless",
        rawDdl: "DEFINE TABLE notes TYPE NORMAL SCHEMALESS PERMISSIONS NONE",
      },
      {
        name: "events",
        mode: "schemafull",
        comment: "User's events",
        rawDdl:
          "DEFINE TABLE IF NOT EXISTS `events` TYPE NORMAL SCHEMAFULL COMMENT 'User\\'s events' PERMISSIONS FULL",
      },
    ]);
  });

  test("handles wrapped array result from db.query and empty/missing tables", () => {
    const wrapped = [
      {
        tables: {
          items: "DEFINE TABLE items TYPE NORMAL SCHEMAFULL PERMISSIONS FULL",
        },
      },
    ];
    expect(parseDatabaseTables(wrapped)).toHaveLength(1);
    expect(parseDatabaseTables(wrapped)[0].mode).toBe("schemafull");
    expect(parseDatabaseTables({})).toEqual([]);
    expect(parseDatabaseTables(null)).toEqual([]);
  });
});

describe("isOptionalSurrealType", () => {
  test("detects option<T>, unions with null/none, and required types", () => {
    expect(isOptionalSurrealType("option<string>")).toBe(true);
    expect(isOptionalSurrealType("option<array<string>>")).toBe(true);
    expect(isOptionalSurrealType("string | null")).toBe(true);
    expect(isOptionalSurrealType("int | none")).toBe(true);
    expect(isOptionalSurrealType("any")).toBe(true);
    expect(isOptionalSurrealType("string")).toBe(false);
    expect(isOptionalSurrealType("datetime")).toBe(false);
    expect(isOptionalSurrealType("array<option<string>>")).toBe(false);
    expect(isOptionalSurrealType("option<string> | int")).toBe(false);
  });
});

describe("parseTableSchema", () => {
  test("parses fields with option<T>, datetime, array<string>, DEFAULT, ASSERT, COMMENT, and UNIQUE indexes", () => {
    const tableDdl =
      "DEFINE TABLE research_items TYPE NORMAL SCHEMAFULL COMMENT 'Collected research items' PERMISSIONS FULL";
    const infoForTable = {
      fields: {
        title:
          "DEFINE FIELD title ON research_items TYPE string COMMENT 'Article headline' PERMISSIONS FULL",
        url: "DEFINE FIELD url ON research_items TYPE string ASSERT string::is::url($value) COMMENT 'Canonical source URL' PERMISSIONS FULL",
        summary:
          "DEFINE FIELD summary ON TABLE research_items TYPE option<string> DEFAULT '' COMMENT 'Optional short summary' PERMISSIONS FULL",
        tags: "DEFINE FIELD tags ON research_items TYPE array<string> DEFAULT [] PERMISSIONS FULL",
        "tags[*]":
          "DEFINE FIELD tags[*] ON research_items TYPE string PERMISSIONS FULL",
        published_at:
          "DEFINE FIELD published_at ON research_items TYPE option<datetime> PERMISSIONS FULL",
        ingested_at:
          "DEFINE FIELD ingested_at ON research_items TYPE datetime DEFAULT time::now() PERMISSIONS FULL",
        confidence:
          "DEFINE FIELD confidence ON research_items TYPE float DEFAULT 0.5 ASSERT $value >= 0 AND $value <= 1 COMMENT 'Score in [0, 1]' PERMISSIONS FULL",
        "meta.source":
          "DEFINE FIELD meta.source ON research_items TYPE option<string> PERMISSIONS FULL",
      },
      indexes: {
        idx_url_unique:
          "DEFINE INDEX idx_url_unique ON research_items FIELDS url UNIQUE",
        idx_author_date:
          "DEFINE INDEX idx_author_date ON TABLE research_items COLUMNS title, published_at",
      },
    };

    const schema = parseTableSchema("research_items", tableDdl, infoForTable);
    expect(schema.name).toBe("research_items");
    expect(schema.mode).toBe("schemafull");
    expect(schema.comment).toBe("Collected research items");
    expect(schema.fields).toHaveLength(9);

    const byName = Object.fromEntries(schema.fields.map((f) => [f.name, f]));
    expect(byName.title).toMatchObject({
      name: "title",
      type: "string",
      optional: false,
      comment: "Article headline",
    });
    expect(byName.url).toMatchObject({
      name: "url",
      type: "string",
      optional: false,
      assertExpr: "string::is::url($value)",
      comment: "Canonical source URL",
    });
    expect(byName.summary).toMatchObject({
      name: "summary",
      type: "option<string>",
      optional: true,
      defaultExpr: "''",
      comment: "Optional short summary",
    });
    expect(byName.tags).toMatchObject({
      name: "tags",
      type: "array<string>",
      optional: false,
      defaultExpr: "[]",
    });
    expect(byName["tags[*]"]).toMatchObject({
      name: "tags[*]",
      type: "string",
      optional: false,
    });
    expect(byName.published_at).toMatchObject({
      name: "published_at",
      type: "option<datetime>",
      optional: true,
    });
    expect(byName.ingested_at).toMatchObject({
      name: "ingested_at",
      type: "datetime",
      optional: false,
      defaultExpr: "time::now()",
    });
    expect(byName.confidence).toMatchObject({
      name: "confidence",
      type: "float",
      optional: false,
      defaultExpr: "0.5",
      assertExpr: "$value >= 0 AND $value <= 1",
      comment: "Score in [0, 1]",
    });

    expect(schema.indexes).toEqual([
      {
        name: "idx_url_unique",
        columns: ["url"],
        unique: true,
        rawDdl: "DEFINE INDEX idx_url_unique ON research_items FIELDS url UNIQUE",
      },
      {
        name: "idx_author_date",
        columns: ["title", "published_at"],
        unique: false,
        rawDdl:
          "DEFINE INDEX idx_author_date ON TABLE research_items COLUMNS title, published_at",
      },
    ]);
  });

  test("handles SCHEMALESS table with no fields or indexes and quoted keywords inside literals", () => {
    const schema = parseTableSchema(
      "raw_docs",
      "DEFINE TABLE raw_docs TYPE NORMAL SCHEMALESS PERMISSIONS FULL",
      {
        fields: {
          note: "DEFINE FIELD note ON raw_docs TYPE option<string> DEFAULT 'DEFAULT ASSERT' COMMENT 'Not a TYPE keyword' PERMISSIONS FULL",
        },
        indexes: {},
      }
    );

    expect(schema.mode).toBe("schemaless");
    expect(schema.comment).toBeUndefined();
    expect(schema.indexes).toEqual([]);
    expect(schema.fields[0]).toMatchObject({
      name: "note",
      type: "option<string>",
      optional: true,
      defaultExpr: "'DEFAULT ASSERT'",
      comment: "Not a TYPE keyword",
    });
  });
});

describe("computeTableColumns", () => {
  test("returns id and top-level schema fields in order for empty SCHEMAFULL tables", () => {
    const schema = parseTableSchema(
      "papers",
      "DEFINE TABLE papers TYPE NORMAL SCHEMAFULL",
      {
        fields: {
          title: "DEFINE FIELD title ON papers TYPE string",
          authors: "DEFINE FIELD authors ON papers TYPE array<string>",
          "authors[*]": "DEFINE FIELD authors[*] ON papers TYPE string",
          "meta.doi": "DEFINE FIELD meta.doi ON papers TYPE option<string>",
          published_at: "DEFINE FIELD published_at ON papers TYPE option<datetime>",
        },
        indexes: {},
      }
    );

    expect(computeTableColumns(schema, [])).toEqual([
      "id",
      "title",
      "authors",
      "published_at",
    ]);
  });

  test("includes sparse optional fields and extra keys across ALL rows (not just row 0)", () => {
    const schema = parseTableSchema(
      "items",
      "DEFINE TABLE items TYPE NORMAL SCHEMAFULL",
      {
        fields: {
          id: "DEFINE FIELD id ON items TYPE record<items>",
          title: "DEFINE FIELD title ON items TYPE string",
          summary: "DEFINE FIELD summary ON items TYPE option<string>",
        },
        indexes: {},
      }
    );

    const rows = [
      { id: "items:1", title: "First" },
      { id: "items:2", title: "Second", summary: "Has summary", extra_b: 123 },
      { id: "items:3", title: "Third", extra_a: true },
    ];

    expect(computeTableColumns(schema, rows)).toEqual([
      "id",
      "title",
      "summary",
      "extra_b",
      "extra_a",
    ]);
  });

  test("returns keys across all rows when schema is absent (SCHEMALESS)", () => {
    const rows = [
      { id: "logs:1", msg: "hello" },
      { id: "logs:2", level: "warn", msg: "oops" },
    ];
    expect(computeTableColumns(null, rows)).toEqual(["id", "msg", "level"]);
    expect(computeTableColumns(null, [])).toEqual([]);
  });
});
