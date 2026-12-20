import { describe, expect, it } from "bun:test";
import "@grpc/proto-loader";
import protobuf from "protobufjs";
import descriptor from "protobufjs/ext/descriptor/index.js";
import {
  coerceGrpcRequest,
  inspectDescriptorRequestCompatibility,
  normalizeGrpcResponse,
} from "./grpcSchemaCodec";

const COMPLEX_PROTO = `
syntax = "proto3";
package codec.v1;

import "google/protobuf/struct.proto";
import "google/protobuf/timestamp.proto";
import "google/protobuf/duration.proto";
import "google/protobuf/field_mask.proto";
import "google/protobuf/wrappers.proto";
import "google/protobuf/empty.proto";

enum Priority {
  PRIORITY_UNSPECIFIED = 0;
  PRIORITY_LOW = 1;
  PRIORITY_HIGH = 2;
}

message NestedMeta {
  string tag_name = 1;
  int32 weight = 2;
}

message ComplexPayload {
  string display_name = 1;
  bool is_enabled = 2;
  int32 count_i32 = 3;
  int64 count_i64 = 4;
  double score_ratio = 5;
  bytes raw_blob = 6;
  Priority priority_level = 7;
  repeated string labels = 8;
  map<string, int32> metric_map = 9;
  map<string, NestedMeta> nested_map = 10;
  optional string maybe_note = 11;
  oneof target_choice {
    string target_url = 12;
    int32 target_port = 13;
  }
  google.protobuf.Struct extra_data = 14;
  google.protobuf.Value dynamic_val = 15;
  google.protobuf.ListValue dynamic_list = 16;
  google.protobuf.Timestamp created_at = 17;
  google.protobuf.Duration ttl_duration = 18;
  google.protobuf.FieldMask update_mask = 19;
  google.protobuf.StringValue wrapped_title = 20;
  google.protobuf.Int64Value wrapped_limit = 21;
  google.protobuf.BoolValue wrapped_flag = 22;
  google.protobuf.BytesValue wrapped_bytes = 23;
  google.protobuf.Empty ping_empty = 24;
  NestedMeta nested_meta = 25;
}
`;

function loadRoots() {
  const protoRoot = new protobuf.Root();
  const parsed = protobuf.parse(COMPLEX_PROTO, protoRoot, { keepCase: true });
  for (const imp of parsed.imports || []) {
    const commonDef = (protobuf as any).common?.get?.(imp);
    if (commonDef?.nested) protoRoot.addJSON(commonDef.nested);
  }
  protoRoot.resolveAll();

  const dsBytes = descriptor.FileDescriptorSet.encode(
    (protoRoot as protobuf.Root & { toDescriptor(syntax: string): protobuf.Message }).toDescriptor("proto3")
  ).finish();
  const descriptorRoot = (
    protobuf.Root as typeof protobuf.Root & {
      fromDescriptor(value: protobuf.Message): protobuf.Root;
    }
  ).fromDescriptor(descriptor.FileDescriptorSet.decode(dsBytes));
  descriptorRoot.resolveAll();

  return { protoRoot, descriptorRoot };
}

describe("grpcSchemaCodec", () => {
  const { protoRoot, descriptorRoot } = loadRoots();
  const protoMsgType = protoRoot.lookupType("codec.v1.ComplexPayload");
  const descMsgType = descriptorRoot.lookupType("codec.v1.ComplexPayload");

  it("coerces scalars, enums, bytes, snake/camel keys, and omits nulls cleanly", () => {
    const coerced = coerceGrpcRequest(protoMsgType, {
      displayName: { hello: "world" },
      isEnabled: "true",
      countI32: "42.9",
      countI64: 9007199254740991,
      scoreRatio: "3.14",
      rawBlob: Buffer.from("solid-bytes").toString("base64"),
      priorityLevel: "priority_high",
      labels: "single-tag",
      maybeNote: null,
      targetUrl: "https://example.com",
      targetPort: null,
      nestedMeta: null,
      wrappedFlag: "false",
    });

    expect(coerced.display_name).toBe('{"hello":"world"}');
    expect(coerced.is_enabled).toBe(true);
    expect(coerced.count_i32).toBe(42);
    expect(coerced.count_i64).toBe("9007199254740991");
    expect(coerced.score_ratio).toBe(3.14);
    expect(Buffer.from(coerced.raw_blob).toString("utf-8")).toBe("solid-bytes");
    expect(coerced.priority_level).toBe("PRIORITY_HIGH");
    expect(coerced.labels).toEqual(["single-tag"]);
    expect("maybe_note" in coerced).toBe(false);
    expect(coerced.target_url).toBe("https://example.com");
    expect("target_port" in coerced).toBe(false);
    expect("nested_meta" in coerced).toBe(false);
    expect(coerced.wrapped_flag).toEqual({ value: false });
  });

  it("enforces single non-null oneof member and skips blank enums or empty numeric strings", () => {
    const coerced = coerceGrpcRequest(protoMsgType, {
      priority_level: "",
      count_i32: "",
      count_i64: "",
      score_ratio: "",
      target_url: "https://first.example",
      target_port: 8443,
      repeated: null,
      labels: null,
      metric_map: null,
    });

    expect("priority_level" in coerced).toBe(false);
    expect("count_i32" in coerced).toBe(false);
    expect("count_i64" in coerced).toBe(false);
    expect("score_ratio" in coerced).toBe(false);
    expect(coerced.target_url).toBe("https://first.example");
    expect("target_port" in coerced).toBe(false);
    expect("labels" in coerced).toBe(false);
    expect("metric_map" in coerced).toBe(false);

    // Works with protobufjs verification directly
    expect(protoMsgType.verify(coerced)).toBeNull();
  });

  it("coerces and normalizes all Well-Known Types in both .proto and descriptor roots", () => {
    const userPayload = {
      dynamicVal: null,
      dynamicList: [1, "two", { nested: true }],
      extraData: {
        role: "admin",
        count: 7,
        active: true,
        nothing: null,
        nested: { tags: ["a", "b"] },
      },
      createdAt: "2026-06-15T10:30:00.250Z",
      ttlDuration: "1.5s",
      updateMask: "display_name,extra_data.role",
      wrappedTitle: "Wrapped Title",
      wrappedLimit: 123456,
      wrappedBytes: [1, 2, 3],
      pingEmpty: { ignored: true },
      metricMap: { ok: "9", err: 2 },
      nestedMap: {
        first: { tagName: "blue", weight: "5" },
      },
    };

    // 1. KeepCase .proto root (protobufjs common WKT Value uses camelCase kind fields)
    const protoCoerced = coerceGrpcRequest(protoMsgType, userPayload);
    expect(protoCoerced.dynamic_val).toEqual({ nullValue: 0 });
    expect(protoCoerced.extra_data.fields.role).toEqual({ stringValue: "admin" });
    expect(protoCoerced.extra_data.fields.nothing).toEqual({ nullValue: 0 });
    const encodedProto = protoMsgType.encode(protoMsgType.fromObject(protoCoerced)).finish();
    expect(encodedProto.byteLength).toBeGreaterThan(0);
    expect(protoCoerced.created_at).toEqual({
      seconds: "1781519400",
      nanos: 250_000_000,
    });
    expect(protoCoerced.ttl_duration).toEqual({ seconds: "1", nanos: 500_000_000 });
    expect(protoCoerced.update_mask).toEqual({
      paths: ["display_name", "extra_data.role"],
    });
    expect(protoCoerced.wrapped_title).toEqual({ value: "Wrapped Title" });
    expect(protoCoerced.wrapped_limit).toEqual({ value: "123456" });
    expect(protoCoerced.ping_empty).toEqual({});
    expect(protoCoerced.metric_map).toEqual({ ok: 9, err: 2 });
    expect(protoCoerced.nested_map).toEqual({
      first: { tag_name: "blue", weight: 5 },
    });

    const protoRoundTrip = normalizeGrpcResponse(protoMsgType, protoCoerced);
    expect(protoRoundTrip.extra_data).toEqual(userPayload.extraData);
    expect(protoRoundTrip.dynamic_val).toBeNull();
    expect(protoRoundTrip.dynamic_list).toEqual(userPayload.dynamicList);
    expect(protoRoundTrip.created_at).toBe("2026-06-15T10:30:00.250Z");
    expect(protoRoundTrip.ttl_duration).toBe("1.5s");
    expect(protoRoundTrip.wrapped_title).toBe("Wrapped Title");
    expect(protoRoundTrip.wrapped_limit).toBe("123456");
    expect(protoRoundTrip.wrapped_bytes).toBe(Buffer.from([1, 2, 3]).toString("base64"));

    // 2. Reflection FileDescriptorSet root (uses camelCase Value fields and repeated MapEntry)
    const descCoerced = coerceGrpcRequest(descMsgType, userPayload);
    expect(descCoerced.dynamic_val).toEqual({ nullValue: 0 });
    expect(Array.isArray(descCoerced.extra_data.fields)).toBe(true);
    expect(Array.isArray(descCoerced.metric_map)).toBe(true);
    expect(descCoerced.metric_map).toEqual([
      { key: "ok", value: 9 },
      { key: "err", value: 2 },
    ]);

    // Encode + decode with descriptor type to simulate real wire reflection round-trip
    const encoded = descMsgType.encode(descMsgType.fromObject(descCoerced)).finish();
    const decoded = descMsgType.toObject(descMsgType.decode(encoded), {
      longs: String,
      enums: String,
      bytes: String,
      defaults: true,
      arrays: true,
      objects: true,
      oneofs: true,
      json: true,
    });
    const descRoundTrip = normalizeGrpcResponse(descMsgType, decoded);
    expect(descRoundTrip.extra_data).toEqual(userPayload.extraData);
    expect(descRoundTrip.metric_map).toEqual({ ok: 9, err: 2 });
    expect(descRoundTrip.nested_map).toEqual({
      first: { tag_name: "blue", weight: 5 },
    });
    expect(descRoundTrip.created_at).toBe("2026-06-15T10:30:00.250Z");
    expect(descRoundTrip.ttl_duration).toBe("1.5s");
    expect(descRoundTrip.wrapped_title).toBe("Wrapped Title");
  });

  it("handles negative duration sign alignment and sub-ms timestamps accurately", () => {
    const coerced = coerceGrpcRequest(protoMsgType, {
      ttlDuration: "-250ms",
      createdAt: "2026-01-01T00:00:00.000000500Z",
    });
    expect(coerced.ttl_duration).toEqual({ seconds: "0", nanos: -250_000_000 });
    expect(coerced.created_at).toEqual({ seconds: "1767225600", nanos: 500 });

    const normalized = normalizeGrpcResponse(protoMsgType, coerced);
    expect(normalized.ttl_duration).toBe("-0.25s");
    expect(normalized.created_at).toBe("2026-01-01T00:00:00.0000005Z");
  });

  it("throws a clear client_schema error when non-object primitives are passed for message fields and detects stale descriptors", () => {
    const policyProto = protobuf.parse(`
      syntax = "proto3";
      package rrm.v1;
      message PolicyInput {
        string policy_id = 1;
        string description = 2;
        string cedar_text = 3;
      }
      message CreateSpaceRequest {
        string space_id = 1;
        repeated PolicyInput ns_policies = 2;
      }
      service AdminService {
        rpc CreateSpace (CreateSpaceRequest) returns (CreateSpaceRequest);
      }
    `, { keepCase: true }).root;
    policyProto.resolveAll();

    const createReqType = policyProto.lookupType("rrm.v1.CreateSpaceRequest");
    expect(() =>
      coerceGrpcRequest(createReqType, {
        space_id: "test3",
        ns_policies: ["permit(principal, action, resource);"],
      })
    ).toThrow(
      "Invalid value for gRPC field 'ns_policies[0]': expected JSON object matching 'rrm.v1.PolicyInput' ({ policy_id, description, cedar_text }), got string."
    );

    // Valid PolicyInput objects coerce cleanly
    expect(
      coerceGrpcRequest(createReqType, {
        space_id: "test3",
        ns_policies: [
          { policy_id: "ns-default", description: "default", cedar_text: "permit(principal, action, resource);" },
        ],
      })
    ).toEqual({
      space_id: "test3",
      ns_policies: [
        { policy_id: "ns-default", description: "default", cedar_text: "permit(principal, action, resource);" },
      ],
    });

    // Valid JSON object string inside repeated message array coerces cleanly
    expect(
      coerceGrpcRequest(createReqType, {
        space_id: "test3",
        ns_policies: [
          JSON.stringify({
            policy_id: "my-policy-001",
            description: "Grant view access",
            cedar_text: "permit(principal, action, resource);",
            extra_ignored_field: 123,
          }),
        ],
      })
    ).toEqual({
      space_id: "test3",
      ns_policies: [
        {
          policy_id: "my-policy-001",
          description: "Grant view access",
          cedar_text: "permit(principal, action, resource);",
        },
      ],
    });

    // Valid JSON array string passed directly to a repeated message field coerces cleanly
    expect(
      coerceGrpcRequest(createReqType, {
        space_id: "test3",
        ns_policies: JSON.stringify([
          { policy_id: "p1", description: "d1", cedar_text: "permit(principal, action, resource);" },
        ]),
      })
    ).toEqual({
      space_id: "test3",
      ns_policies: [
        { policy_id: "p1", description: "d1", cedar_text: "permit(principal, action, resource);" },
      ],
    });

    // Malformed JSON object string throws a clear JSON syntax client_schema error
    expect(() =>
      coerceGrpcRequest(createReqType, {
        space_id: "test3",
        ns_policies: ['{"policy_id": "broken"'],
      })
    ).toThrow(/expected JSON object matching 'rrm\.v1\.PolicyInput'/);

    expect(() =>
      coerceGrpcRequest(createReqType, {
        space_id: "test3",
        ns_policies: ['{"policy_id": broken}'],
      })
    ).toThrow(/Invalid JSON object string for gRPC field 'ns_policies\[0\]'/);

    // Malformed JSON array string passed to repeated message field throws clear parse error
    expect(() =>
      coerceGrpcRequest(createReqType, {
        space_id: "test3",
        ns_policies: '[{"policy_id": broken}]',
      })
    ).toThrow(/Invalid JSON array string for gRPC field 'ns_policies'/);

    // Scalar string field containing JSON stays a verbatim string (not parsed into object)
    expect(
      coerceGrpcRequest(protoMsgType, {
        display_name: '{"keep":"as-string"}',
      })
    ).toEqual({
      display_name: '{"keep":"as-string"}',
    });

    // Empty string on an optional singular message field stays omitted without throwing
    expect(coerceGrpcRequest(protoMsgType, { nested_meta: "" })).toEqual({});

    // Descriptor compatibility check detects unknown keys (e.g., new server field missing from cached descriptor)
    const dsBase64 = Buffer.from(
      descriptor.FileDescriptorSet.encode(
        (policyProto as protobuf.Root & { toDescriptor(syntax: string): protobuf.Message }).toDescriptor("proto3")
      ).finish()
    ).toString("base64");
    expect(
      inspectDescriptorRequestCompatibility(dsBase64, "rrm.v1.AdminService", "CreateSpace", {
        space_id: "test3",
        ns_policies: [],
      })
    ).toEqual({ methodMissing: false, unknownKeys: [] });
    expect(
      inspectDescriptorRequestCompatibility(dsBase64, "rrm.v1.AdminService", "CreateSpace", {
        space_id: "test3",
        kind: "POLICY_KIND_APP",
      })
    ).toEqual({ methodMissing: false, unknownKeys: ["kind"] });
  });
});
