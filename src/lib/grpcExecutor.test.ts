import { afterEach, describe, expect, it } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import protobuf from "protobufjs";
import descriptor from "protobufjs/ext/descriptor/index.js";
import { writeFileSync, rmSync, mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  executeGrpcCall,
  executeGrpcStreamCall,
  getGrpcCacheStats,
  _clearGrpcCachesForTest,
} from "./grpcExecutor";
import { generateSkeleton, parseProtoContent } from "./protoParser";

const SAMPLE_PROTO = `
syntax = "proto3";
package test.v1;
service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
}
message HelloRequest { string name = 1; }
message HelloReply { string message = 1; }
`;

const MULTI_COMPLEX_PROTO = `
syntax = "proto3";
package multi.v1;

import "google/protobuf/struct.proto";
import "google/protobuf/timestamp.proto";
import "google/protobuf/duration.proto";
import "google/protobuf/wrappers.proto";

enum ItemMode {
  ITEM_MODE_UNSPECIFIED = 0;
  ITEM_MODE_READ = 1;
  ITEM_MODE_WRITE = 2;
}

service AlphaService {
  rpc Ping (SimpleMsg) returns (SimpleMsg);
}

service ComplexService {
  rpc ProcessItem (ItemRequest) returns (ItemResponse);
  rpc StreamServer (ItemRequest) returns (stream ItemResponse);
  rpc StreamClient (stream ItemRequest) returns (ItemResponse);
  rpc StreamBidi (stream ItemRequest) returns (stream ItemResponse);
  rpc FailInternal (SimpleMsg) returns (SimpleMsg);
}

message SimpleMsg {
  string note = 1;
}

message ItemRequest {
  string item_name = 1;
  ItemMode mode = 2;
  bytes raw_payload = 3;
  optional string optional_hint = 4;
  map<string, int32> counters = 5;
  google.protobuf.Struct metadata_struct = 6;
  google.protobuf.Timestamp requested_at = 7;
  google.protobuf.Duration timeout = 8;
  google.protobuf.StringValue label = 9;
  oneof target {
    string route_key = 10;
    int32 shard_id = 11;
  }
}

message ItemResponse {
  string echo_name = 1;
  ItemMode echoed_mode = 2;
  string received_auth = 3;
  string received_bin_hex = 4;
  map<string, int32> counters = 5;
  google.protobuf.Struct result_struct = 6;
  google.protobuf.Timestamp processed_at = 7;
  google.protobuf.Duration elapsed = 8;
  google.protobuf.StringValue echoed_label = 9;
}
`;

const activeServers: grpc.Server[] = [];

async function startComplexServer(): Promise<{
  serverAddress: string;
  descriptorSet: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), "grpc-test-"));
  let pkgDef: protoLoader.PackageDefinition;
  let descriptorSetB64: string;
  try {
    const protoPath = join(dir, "complex.proto");
    writeFileSync(protoPath, MULTI_COMPLEX_PROTO, "utf-8");
    pkgDef = await protoLoader.load(protoPath, {
      keepCase: true,
      longs: String,
      enums: String,
      bytes: String,
      defaults: true,
      arrays: true,
      objects: true,
      oneofs: true,
      json: true,
    });

    const root = new protobuf.Root();
    await root.load(protoPath, { keepCase: true });
    root.resolveAll();
    descriptorSetB64 = Buffer.from(
      descriptor.FileDescriptorSet.encode(
        (root as protobuf.Root & { toDescriptor(syntax: string): protobuf.Message }).toDescriptor("proto3")
      ).finish()
    ).toString("base64");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const grpcObj: any = grpc.loadPackageDefinition(pkgDef);
  const server = new grpc.Server();
  activeServers.push(server);

  const buildResponse = (req: any, md?: grpc.Metadata) => {
    const auth = md?.get("authorization")?.[0]?.toString() ?? "";
    const bin = md?.get("trace-bin")?.[0];
    const binHex = Buffer.isBuffer(bin) ? bin.toString("hex") : "";

    return {
      echo_name: req.item_name || "",
      echoed_mode: req.mode || "ITEM_MODE_UNSPECIFIED",
      received_auth: auth,
      received_bin_hex: binHex,
      counters: req.counters || {},
      result_struct: req.metadata_struct || { fields: {} },
      processed_at: req.requested_at || { seconds: "0", nanos: 0 },
      elapsed: req.timeout || { seconds: "0", nanos: 0 },
      echoed_label: req.label || null,
    };
  };

  server.addService(grpcObj.multi.v1.AlphaService.service, {
    Ping: (call: any, cb: any) => cb(null, call.request),
  });

  server.addService(grpcObj.multi.v1.ComplexService.service, {
    ProcessItem: (call: any, cb: any) => {
      cb(null, buildResponse(call.request, call.metadata));
    },
    StreamServer: (call: any) => {
      call.write(buildResponse({ ...call.request, item_name: `${call.request.item_name}:1` }, call.metadata));
      call.write(buildResponse({ ...call.request, item_name: `${call.request.item_name}:2` }, call.metadata));
      call.end();
    },
    StreamClient: (call: any, cb: any) => {
      const names: string[] = [];
      let lastReq: any = {};
      call.on("data", (chunk: any) => {
        names.push(chunk.item_name || "");
        lastReq = chunk;
      });
      call.on("end", () => {
        cb(null, buildResponse({ ...lastReq, item_name: names.join("+") }, call.metadata));
      });
    },
    StreamBidi: (call: any) => {
      call.on("data", (chunk: any) => {
        call.write(buildResponse(chunk, call.metadata));
      });
      call.on("end", () => call.end());
    },
    FailInternal: (_call: any, cb: any) => {
      cb({
        code: grpc.status.INTERNAL,
        details: "Synthetic internal failure from remote service",
      });
    },
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => (err ? reject(err) : resolve(boundPort))
    );
  });

  return { serverAddress: `127.0.0.1:${port}`, descriptorSet: descriptorSetB64 };
}

describe("grpcExecutor proto and client caching", () => {
  afterEach(() => {
    _clearGrpcCachesForTest();
    for (const s of activeServers.splice(0)) {
      s.forceShutdown();
    }
  });

  it("reuses parsed proto definitions and gRPC clients across calls", async () => {
    _clearGrpcCachesForTest();

    const r1 = await executeGrpcCall({
      protoContent: SAMPLE_PROTO,
      serverAddress: "127.0.0.1:59999",
      serviceName: "test.v1.Greeter",
      methodName: "NonExistentMethod",
      requestBody: {},
      useTls: false,
    });
    expect(r1.success).toBe(false);
    expect(r1.errorSource).toBe("client_schema");
    expect(r1.error).toContain("NonExistentMethod");

    const statsAfterFirst = getGrpcCacheStats();
    expect(statsAfterFirst.protoMisses).toBe(1);
    expect(statsAfterFirst.protoHits).toBe(0);
    expect(statsAfterFirst.protoSize).toBe(1);
    expect(statsAfterFirst.clientSize).toBe(1);

    const r2 = await executeGrpcCall({
      protoContent: SAMPLE_PROTO,
      serverAddress: "127.0.0.1:59999",
      serviceName: "test.v1.Greeter",
      methodName: "NonExistentMethod",
      requestBody: {},
      useTls: false,
    });
    expect(r2.success).toBe(false);

    const statsAfterSecond = getGrpcCacheStats();
    expect(statsAfterSecond.protoMisses).toBe(1);
    expect(statsAfterSecond.protoHits).toBe(1);
    expect(statsAfterSecond.protoSize).toBe(1);
    expect(statsAfterSecond.clientSize).toBe(1);
  });

  it("rejects unknown service names strictly without misrouting to another service", async () => {
    const { serverAddress } = await startComplexServer();
    const res = await executeGrpcCall({
      protoContent: MULTI_COMPLEX_PROTO,
      serverAddress,
      serviceName: "multi.v1.DoesNotExist",
      methodName: "Ping",
      requestBody: {},
      useTls: false,
    });
    expect(res.success).toBe(false);
    expect(res.errorSource).toBe("client_schema");
    expect(res.error).toContain("Available services");
    expect(res.error).toContain("multi.v1.AlphaService");
  });

  it("coerces complex types and metadata across unary .proto AND descriptorSet reflection calls", async () => {
    const { serverAddress, descriptorSet } = await startComplexServer();
    const requestInput = {
      itemName: "widget-alpha",
      mode: "item_mode_write",
      rawPayload: Buffer.from("payload").toString("base64"),
      optionalHint: null,
      counters: { hits: "5" },
      metadataStruct: { owner: "alice", nested: { ok: true }, items: [1, 2] },
      requestedAt: "2026-03-01T12:00:00Z",
      timeout: "2.5s",
      label: "Primary",
      routeKey: "eu-west",
      shardId: null,
    };

    const meta = {
      Authorization: "Bearer tok-1\r\n",
      "Trace-Bin": Buffer.from("ab", "utf-8").toString("base64"),
    };

    const protoRes = await executeGrpcCall({
      protoContent: MULTI_COMPLEX_PROTO,
      serverAddress,
      serviceName: "multi.v1.ComplexService",
      methodName: "processItem",
      requestBody: requestInput,
      metadata: meta,
      useTls: false,
    });

    expect(protoRes.success).toBe(true);
    expect(protoRes.data.echo_name).toBe("widget-alpha");
    expect(protoRes.data.echoed_mode).toBe("ITEM_MODE_WRITE");
    expect(protoRes.data.received_auth).toBe("Bearer tok-1");
    expect(protoRes.data.received_bin_hex).toBe("6162");
    expect(protoRes.data.counters).toEqual({ hits: 5 });
    expect(protoRes.data.result_struct).toEqual(requestInput.metadataStruct);
    expect(protoRes.data.processed_at).toBe("2026-03-01T12:00:00.000Z");
    expect(protoRes.data.elapsed).toBe("2.5s");
    expect(protoRes.data.echoed_label).toBe("Primary");

    // Reflection mode (protoContent empty, descriptorSet provided)
    const descRes = await executeGrpcCall({
      protoContent: "",
      descriptorSet,
      serverAddress,
      serviceName: "multi.v1.ComplexService",
      methodName: "/multi.v1.ComplexService/ProcessItem",
      requestBody: requestInput,
      metadata: meta,
      useTls: false,
    });

    expect(descRes.success).toBe(true);
    expect(descRes.data.echo_name).toBe("widget-alpha");
    expect(descRes.data.counters).toEqual({ hits: 5 });
    expect(descRes.data.result_struct).toEqual(requestInput.metadataStruct);
    expect(descRes.data.processed_at).toBe("2026-03-01T12:00:00.000Z");
    expect(descRes.data.elapsed).toBe("2.5s");
    expect(descRes.data.echoed_label).toBe("Primary");
  });

  it("coerces and normalizes server, client, and bidi streaming calls", async () => {
    const { serverAddress } = await startComplexServer();

    const serverChunks: any[] = [];
    await new Promise<void>((resolve, reject) => {
      executeGrpcStreamCall(
        {
          protoContent: MULTI_COMPLEX_PROTO,
          serverAddress,
          serviceName: "multi.v1.ComplexService",
          methodName: "StreamServer",
          requestBody: {
            itemName: "stream-s",
            metadataStruct: { channel: "live" },
          },
          useTls: false,
        },
        (c) => serverChunks.push(c),
        reject,
        resolve
      );
    });
    expect(serverChunks).toHaveLength(2);
    expect(serverChunks[0].echo_name).toBe("stream-s:1");
    expect(serverChunks[0].result_struct).toEqual({ channel: "live" });

    const clientChunks: any[] = [];
    await new Promise<void>((resolve, reject) => {
      executeGrpcStreamCall(
        {
          protoContent: MULTI_COMPLEX_PROTO,
          serverAddress,
          serviceName: "multi.v1.ComplexService",
          methodName: "StreamClient",
          requestBody: {},
          streamInputs: [
            { itemName: "one", timeout: "1s" },
            { itemName: "two", timeout: "2s" },
          ],
          useTls: false,
        },
        (c) => clientChunks.push(c),
        reject,
        resolve
      );
    });
    expect(clientChunks).toHaveLength(1);
    expect(clientChunks[0].echo_name).toBe("one+two");
    expect(clientChunks[0].elapsed).toBe("2s");

    const bidiChunks: any[] = [];
    await new Promise<void>((resolve, reject) => {
      executeGrpcStreamCall(
        {
          protoContent: MULTI_COMPLEX_PROTO,
          serverAddress,
          serviceName: "multi.v1.ComplexService",
          methodName: "StreamBidi",
          requestBody: {},
          streamInputs: [
            { itemName: "b1", label: "L1" },
            { itemName: "b2", label: "L2" },
          ],
          useTls: false,
        },
        (c) => bidiChunks.push(c),
        reject,
        resolve
      );
    });
    expect(bidiChunks.map((c) => c.echo_name)).toEqual(["b1", "b2"]);
    expect(bidiChunks.map((c) => c.echoed_label)).toEqual(["L1", "L2"]);
  });

  it("attributes remote server errors vs transport errors clearly", async () => {
    const { serverAddress } = await startComplexServer();

    const serverErr = await executeGrpcCall({
      protoContent: MULTI_COMPLEX_PROTO,
      serverAddress,
      serviceName: "multi.v1.ComplexService",
      methodName: "FailInternal",
      requestBody: { note: "trigger" },
      useTls: false,
    });
    expect(serverErr.success).toBe(false);
    expect(serverErr.errorSource).toBe("remote_grpc_server");
    expect(serverErr.grpcCode).toBe(grpc.status.INTERNAL);
    expect(serverErr.grpcCodeName).toBe("INTERNAL");
    expect(serverErr.error).toContain("Remote gRPC server");
    expect(serverErr.error).toContain("INTERNAL (13)");
    expect(serverErr.error).toContain("Synthetic internal failure");

    const transportErr = await executeGrpcCall({
      protoContent: SAMPLE_PROTO,
      serverAddress: "127.0.0.1:59998",
      serviceName: "test.v1.Greeter",
      methodName: "SayHello",
      requestBody: { name: "x" },
      useTls: false,
      timeoutMs: 300,
    });
    expect(transportErr.success).toBe(false);
    expect(transportErr.errorSource).toBe("transport");
  });

  it("handles server-streaming RPC invoked via executeGrpcCall without crashing or hanging", async () => {
    const net = await import("node:net");
    const { serverAddress } = await startComplexServer();

    // Blackhole TCP server with short timeout must resolve cleanly with DEADLINE_EXCEEDED (no EventEmitter crash)
    const blackhole = net.createServer(() => {});
    await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
    const blackholePort = (blackhole.address() as { port: number }).port;
    try {
      const timeoutRes = await executeGrpcCall({
        protoContent: MULTI_COMPLEX_PROTO,
        serverAddress: `127.0.0.1:${blackholePort}`,
        serviceName: "multi.v1.ComplexService",
        methodName: "StreamServer",
        requestBody: { itemName: "crash-repro" },
        useTls: false,
        timeoutMs: 80,
      });
      expect(timeoutRes.success).toBe(false);
      expect(timeoutRes.grpcCodeName).toBe("DEADLINE_EXCEEDED");
    } finally {
      blackhole.close();
    }

    // Live finite server stream invoked via executeGrpcCall collects chunks into an array
    const liveRes = await executeGrpcCall({
      protoContent: MULTI_COMPLEX_PROTO,
      serverAddress,
      serviceName: "multi.v1.ComplexService",
      methodName: "StreamServer",
      requestBody: { itemName: "delegated" },
      useTls: false,
      timeoutMs: 3000,
    });
    expect(liveRes.success).toBe(true);
    expect(Array.isArray(liveRes.data)).toBe(true);
    expect(liveRes.data).toHaveLength(2);
    expect(liveRes.data[0].echo_name).toBe("delegated:1");
  });

  it("executes unary RPC via executeGrpcStreamCall cleanly without argument error", async () => {
    const { serverAddress } = await startComplexServer();
    const chunks: any[] = [];
    await new Promise<void>((resolve, reject) => {
      executeGrpcStreamCall(
        {
          protoContent: MULTI_COMPLEX_PROTO,
          serverAddress,
          serviceName: "multi.v1.ComplexService",
          methodName: "ProcessItem",
          requestBody: { itemName: "unary-via-stream" },
          useTls: false,
          timeoutMs: 3000,
        },
        (c) => chunks.push(c),
        reject,
        resolve
      );
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].echo_name).toBe("unary-via-stream");
  });
});

describe("protoParser schema extraction and skeletons", () => {
  it("preserves user package with WKT imports and generates clean skeletons", () => {
    const parsed = parseProtoContent(MULTI_COMPLEX_PROTO);
    expect(parsed.package).toBe("multi.v1");

    const reqFields = parsed.messageTypes["multi.v1.ItemRequest"];
    expect(reqFields).toBeDefined();

    const modeField = reqFields.find((f) => f.name === "mode");
    expect(modeField?.enumValues).toEqual([
      "ITEM_MODE_UNSPECIFIED",
      "ITEM_MODE_READ",
      "ITEM_MODE_WRITE",
    ]);

    const optField = reqFields.find((f) => f.name === "optional_hint");
    expect(optField?.optional).toBe(true);

    const oneofField = reqFields.find((f) => f.name === "route_key");
    expect(oneofField?.oneof).toBe("target");

    const skeleton = generateSkeleton(parsed.messageTypes, "multi.v1.ItemRequest");
    expect(skeleton.mode).toBe("ITEM_MODE_UNSPECIFIED");
    expect(skeleton.counters).toEqual({});
    expect(skeleton.metadata_struct).toEqual({});
    expect(skeleton.requested_at).toBe("");
    expect(skeleton.timeout).toBe("0s");
    expect(skeleton.label).toBe("");

    const withRepeated = parseProtoContent(`
      syntax = "proto3";
      package rep.v1;
      message PolicyInput {
        string policy_id = 1;
        string description = 2;
        string cedar_text = 3;
      }
      message TreeNode {
        string label = 1;
        repeated TreeNode children = 2;
      }
      message ListReq {
        repeated string tags = 1;
        repeated PolicyInput ns_policies = 2;
        TreeNode root = 3;
      }
    `);
    expect(generateSkeleton(withRepeated.messageTypes, "rep.v1.ListReq")).toEqual({
      tags: [],
      ns_policies: [
        {
          policy_id: "",
          description: "",
          cedar_text: "",
        },
      ],
      root: {
        label: "",
        children: [],
      },
    });
  });
});
