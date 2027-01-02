import { describe, expect, test } from "bun:test";
import {
  extractGrpcRequestSchemaInfo,
  generateGrpcPayloadFromSchema,
  generateHttpPayloadTemplate,
  magicFormatPayload,
  resolveGrpcStepSchema,
} from "./payloadFormatter";
import { parseProtoContent } from "./protoParser";

const SAMPLE_PROTO = `
syntax = "proto3";
package demo.v1;

service UserService {
  rpc CreateUser (CreateUserRequest) returns (CreateUserResponse);
}

message CreateUserRequest {
  string name = 1;
  int32 age = 2;
  bool active = 3;
}

message CreateUserResponse {
  string id = 1;
}
`;

describe("magicFormatPayload", () => {
  test("returns {} for empty input", () => {
    expect(magicFormatPayload("")).toEqual({ ok: true, formatted: "{}", repaired: false });
    expect(magicFormatPayload("   ")).toEqual({ ok: true, formatted: "{}", repaired: false });
  });

  test("leaves standalone template reference untouched", () => {
    expect(magicFormatPayload("  {{ steps.step_1.response }}  ")).toEqual({
      ok: true,
      formatted: "{{ steps.step_1.response }}",
      repaired: false,
    });
  });

  test("formats valid minified JSON cleanly without repaired flag", () => {
    const res = magicFormatPayload('{"a":1,"b":"{{ form.name }}"}');
    expect(res).toEqual({
      ok: true,
      formatted: '{\n  "a": 1,\n  "b": "{{ form.name }}"\n}',
      repaired: false,
    });
  });

  test("repairs comments, single quotes, unquoted keys, trailing commas, and preserves unquoted templates", () => {
    const raw = `{
      // inline comment
      name: 'Alice',
      /* block comment */
      limit: {{ form.limit }},
      tags: ["one", "two",],
    }`;
    const res = magicFormatPayload(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect(res.formatted).toBe(
      '{\n  "name": "Alice",\n  "limit": {{ form.limit }},\n  "tags": [\n    "one",\n    "two"\n  ]\n}'
    );
  });

  test("returns ok:false on unrecoverable invalid JSON without throwing", () => {
    const res = magicFormatPayload('{"a": [1, 2');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.length).toBeGreaterThan(0);
  });
});

describe("generateGrpcPayloadFromSchema", () => {
  test("generates skeleton from resolved proto schema and returns null when method missing", () => {
    const parsed = parseProtoContent(SAMPLE_PROTO);
    const step = {
      id: "s1",
      type: "grpc",
      serviceName: "demo.v1.UserService",
      methodName: "CreateUser",
    };

    const result = generateGrpcPayloadFromSchema(step, [], [], parsed);
    expect(result).not.toBeNull();
    expect(result?.requestType).toBe("demo.v1.CreateUserRequest");
    expect(JSON.parse(result!.payload)).toEqual({
      name: "",
      age: 0,
      active: false,
    });

    expect(
      generateGrpcPayloadFromSchema({ ...step, methodName: "" }, [], [], parsed)
    ).toBeNull();
  });

  test("extractGrpcRequestSchemaInfo returns typed field list and null when unresolved", () => {
    const parsed = parseProtoContent(SAMPLE_PROTO);
    const resolved = resolveGrpcStepSchema(
      {
        id: "s1",
        type: "grpc",
        serviceName: "demo.v1.UserService",
        methodName: "CreateUser",
      },
      [],
      [],
      parsed
    );
    const info = extractGrpcRequestSchemaInfo(resolved);
    expect(info).not.toBeNull();
    expect(info?.requestType).toBe("demo.v1.CreateUserRequest");
    expect(info?.fields.map((f) => `${f.name}:${f.typeLabel}`)).toEqual([
      "name:string",
      "age:int32",
      "active:bool",
    ]);
    expect(extractGrpcRequestSchemaInfo(null)).toBeNull();
  });
});

describe("generateHttpPayloadTemplate", () => {
  test("uses saved HTTP connection body template when available", () => {
    const conns = [
      {
        id: "connection:http1",
        type: "http",
        name: "Billing API",
        body: "{ customerId: '{{ form.id }}', amount: 100, }",
      },
    ];
    const res = generateHttpPayloadTemplate(
      { connectionId: "connection:http1", connectionMode: "saved" },
      conns,
      []
    );
    expect(res).toEqual({
      sourceLabel: "Billing API",
      payload: '{\n  "customerId": "{{ form.id }}",\n  "amount": 100\n}',
    });
  });

  test("falls back to downstream variables and URL template placeholders", () => {
    const res = generateHttpPayloadTemplate(
      {
        connectionMode: "custom",
        restUrl: "https://example.test/users/{{ user_id }}",
        variables: [
          { name: "email", direction: "down" },
          { name: "out_flag", direction: "up" },
        ],
      },
      [],
      [{ name: "steps.prev.response.id", direction: "down" }, { name: "role", direction: "down" }]
    );
    expect(res).toEqual({
      sourceLabel: "Variables",
      payload: '{\n  "email": "{{ email }}",\n  "role": "{{ role }}",\n  "user_id": "{{ user_id }}"\n}',
    });
  });

  test("returns null when no connection body or variables are known", () => {
    expect(
      generateHttpPayloadTemplate(
        { connectionMode: "custom", restUrl: "https://example.test/items" },
        [],
        []
      )
    ).toBeNull();
  });
});
