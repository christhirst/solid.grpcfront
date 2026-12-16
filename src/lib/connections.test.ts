import { afterAll, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import protobuf from "protobufjs";
import { inspectJwtToken, testConnectionAuth } from "./connections";

function makeJwt(claims: Record<string, any>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fakesig`;
}

const serversToStop: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];
const grpcServersToStop: grpc.Server[] = [];

afterAll(() => {
  for (const s of serversToStop.splice(0)) {
    try {
      s.stop(true);
    } catch {}
  }
  for (const gs of grpcServersToStop.splice(0)) {
    try {
      gs.forceShutdown();
    } catch {}
  }
});

async function startHttpServer(
  handler: (req: Request) => Response | Promise<Response>
): Promise<string> {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: handler,
  });
  serversToStop.push(server);
  return `http://127.0.0.1:${server.port}`;
}

async function startGrpcAuthServer(opts: {
  health?: "ok" | "unimplemented";
  reflection?: "v1" | "unimplemented";
  expectedAuth?: string;
}): Promise<string> {
  const server = new grpc.Server();
  grpcServersToStop.push(server);

  if (opts.health === "ok") {
    server.addService(
      {
        Check: {
          path: "/grpc.health.v1.Health/Check",
          requestStream: false,
          responseStream: false,
          requestSerialize: (v: Buffer) => v,
          requestDeserialize: (b: Buffer) => b,
          responseSerialize: (v: Buffer) => v,
          responseDeserialize: (b: Buffer) => b,
        },
      },
      {
        Check: (call: any, callback: any) => {
          const auth = call.metadata.get("authorization")[0];
          if (opts.expectedAuth && auth !== opts.expectedAuth) {
            callback({ code: grpc.status.UNAUTHENTICATED, details: "Invalid authorization metadata" });
            return;
          }
          callback(null, Buffer.alloc(0));
        },
      }
    );
  }

  if (opts.reflection === "v1") {
    const wire = protobuf.parse(
      `syntax = "proto3";
       message Request { optional string list_services = 7; }
       message Response { Services list_services_response = 6; }
       message Services { repeated Service service = 1; }
       message Service { string name = 1; }`,
      { keepCase: true }
    ).root;
    const reqType = wire.lookupType("Request");
    const resType = wire.lookupType("Response");

    server.addService(
      {
        ServerReflectionInfo: {
          path: "/grpc.reflection.v1.ServerReflection/ServerReflectionInfo",
          requestStream: true,
          responseStream: true,
          requestSerialize: (v: any) => Buffer.from(reqType.encode(v).finish()),
          requestDeserialize: (b: Buffer) => reqType.toObject(reqType.decode(b)),
          responseSerialize: (v: any) => Buffer.from(resType.encode(v).finish()),
          responseDeserialize: (b: Buffer) => resType.toObject(resType.decode(b)),
        },
      },
      {
        ServerReflectionInfo: (call: any) => {
          call.on("error", () => {});
          call.on("data", () => {
            const auth = call.metadata.get("authorization")[0];
            if (opts.expectedAuth && auth !== opts.expectedAuth) {
              call.emit("error", {
                code: grpc.status.PERMISSION_DENIED,
                details: "Missing or invalid token",
              });
              return;
            }
            call.write({ list_services_response: { service: [{ name: "example.Health" }] } });
          });
        },
      }
    );
  }

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => (err ? reject(err) : resolve(boundPort))
    );
  });
  return `127.0.0.1:${port}`;
}

describe("inspectJwtToken", () => {
  test("parses valid future JWT claims without throwing", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const token = makeJwt({
      iss: "https://idp.example.com",
      sub: "user-123",
      aud: "solidflow",
      scope: "openid profile",
      iat: nowSec - 10,
      exp: nowSec + 3600,
    });
    const inspected = inspectJwtToken(token);
    expect(inspected).not.toBeNull();
    expect(inspected?.iss).toBe("https://idp.example.com");
    expect(inspected?.sub).toBe("user-123");
    expect(inspected?.aud).toBe("solidflow");
    expect(inspected?.scope).toBe("openid profile");
    expect(inspected?.expired).toBe(false);
    expect((inspected?.expiresInSeconds || 0) > 3500).toBe(true);
  });

  test("marks expired JWT as expired", () => {
    const pastSec = Math.floor(Date.now() / 1000) - 600;
    const token = makeJwt({ sub: "user-expired", exp: pastSec });
    const inspected = inspectJwtToken(token);
    expect(inspected).not.toBeNull();
    expect(inspected?.expired).toBe(true);
    expect((inspected?.expiresInSeconds || 0) < 0).toBe(true);
  });

  test("returns null for opaque or malformed tokens", () => {
    expect(inspectJwtToken("not-a-jwt")).toBeNull();
    expect(inspectJwtToken("a.b")).toBeNull();
    expect(inspectJwtToken("a.!!!.c")).toBeNull();
    expect(inspectJwtToken("")).toBeNull();
  });
});

describe("testConnectionAuth - HTTP", () => {
  test("fails cleanly when authType is none", async () => {
    const res = await testConnectionAuth({
      type: "http",
      url: "http://127.0.0.1:1/unused",
      authType: "none",
    });
    expect(res.success).toBe(false);
    expect(res.authTest).toBe(true);
    expect(res.error).toContain("No authentication configured");
  });

  test("handles Basic auth missing credentials, 200, 401, and 403", async () => {
    const missing = await testConnectionAuth({
      type: "http",
      url: "http://127.0.0.1:1",
      authType: "basic",
    });
    expect(missing.success).toBe(false);
    expect(missing.error).toContain("Username or Password");

    const baseUrl = await startHttpServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/forbidden") {
        return new Response("Forbidden", { status: 403 });
      }
      const auth = req.headers.get("authorization");
      const expected = `Basic ${Buffer.from("alice:s3cr3t").toString("base64")}`;
      if (auth === expected) {
        return Response.json({ ok: true });
      }
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="SolidFlow"' },
      });
    });

    const okRes = await testConnectionAuth({
      type: "http",
      url: `${baseUrl}/me`,
      authType: "basic",
      username: "alice",
      password: "s3cr3t",
    });
    expect(okRes.success).toBe(true);
    expect(okRes.status).toBe(200);
    expect(okRes.authDetails?.username).toBe("alice");
    expect(JSON.stringify(okRes)).not.toContain("s3cr3t");

    const unauthRes = await testConnectionAuth({
      type: "http",
      url: `${baseUrl}/me`,
      authType: "basic",
      username: "alice",
      password: "wrong",
    });
    expect(unauthRes.success).toBe(false);
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.authDetails?.wwwAuthenticate).toContain("SolidFlow");
    expect(unauthRes.error).toContain("401");

    const forbidRes = await testConnectionAuth({
      type: "http",
      url: `${baseUrl}/forbidden`,
      authType: "basic",
      username: "alice",
      password: "s3cr3t",
    });
    expect(forbidRes.success).toBe(false);
    expect(forbidRes.status).toBe(403);
    expect(forbidRes.error).toContain("403");
  });

  test("handles Bearer auth missing token, valid JWT 200, and expired JWT 401 without leaking raw token", async () => {
    const missing = await testConnectionAuth({
      type: "http",
      url: "http://127.0.0.1:1",
      authType: "bearer",
      bearerToken: "",
    });
    expect(missing.success).toBe(false);
    expect(missing.error).toContain("Bearer Token is required");

    const validJwt = makeJwt({
      iss: "https://auth.local",
      sub: "svc-user",
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    const expiredJwt = makeJwt({
      iss: "https://auth.local",
      sub: "svc-user",
      exp: Math.floor(Date.now() / 1000) - 600,
    });

    const baseUrl = await startHttpServer((req) => {
      const auth = req.headers.get("authorization");
      if (auth === `Bearer ${validJwt}`) {
        return Response.json({ authenticated: true });
      }
      return new Response("Token rejected", { status: 401 });
    });

    const okRes = await testConnectionAuth({
      type: "http",
      url: baseUrl,
      authType: "bearer",
      bearerToken: validJwt,
    });
    expect(okRes.success).toBe(true);
    expect(okRes.token).toBeUndefined();
    expect(okRes.authDetails?.jwt?.sub).toBe("svc-user");
    expect(okRes.authDetails?.jwt?.expired).toBe(false);
    expect(JSON.stringify(okRes)).not.toContain(validJwt);

    const expRes = await testConnectionAuth({
      type: "http",
      url: baseUrl,
      authType: "bearer",
      bearerToken: expiredJwt,
    });
    expect(expRes.success).toBe(false);
    expect(expRes.status).toBe(401);
    expect(expRes.error).toContain("expired");
    expect(JSON.stringify(expRes)).not.toContain(expiredJwt);
  });

  test("handles OAuth auth testing in isolation without calling the main API URL", async () => {
    const missingUrl = await testConnectionAuth({
      type: "http",
      url: "http://127.0.0.1:1/api",
      authType: "oauth",
    });
    expect(missingUrl.success).toBe(false);
    expect(missingUrl.error).toContain("Token Endpoint URL is required");

    let apiCalls = 0;
    const issuedJwt = makeJwt({
      sub: "oauth-client",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const baseUrl = await startHttpServer(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/data") {
        apiCalls++;
        return Response.json({ items: [1, 2, 3] });
      }
      if (url.pathname === "/oauth/token") {
        const text = await req.text();
        if (text.includes("username=good")) {
          return Response.json({ access_token: issuedJwt, token_type: "Bearer" });
        }
        return Response.json({ error: "invalid_grant" }, { status: 401 });
      }
      return new Response("Not found", { status: 404 });
    });

    const okRes = await testConnectionAuth({
      type: "http",
      url: `${baseUrl}/api/data`,
      authType: "oauth",
      tokenUrl: `${baseUrl}/oauth/token`,
      tokenContentType: "application/x-www-form-urlencoded",
      tokenGrantType: "password",
      tokenClientId: "admin-cli",
      tokenUsername: "good",
      tokenPassword: "secret",
    });
    expect(okRes.success).toBe(true);
    expect(okRes.authType).toBe("oauth");
    expect(okRes.token).toBe(issuedJwt);
    expect(okRes.authDetails?.jwt?.sub).toBe("oauth-client");
    expect(apiCalls).toBe(0);

    const failRes = await testConnectionAuth({
      type: "http",
      url: `${baseUrl}/api/data`,
      authType: "oauth",
      tokenUrl: `${baseUrl}/oauth/token`,
      tokenContentType: "application/x-www-form-urlencoded",
      tokenGrantType: "password",
      tokenClientId: "admin-cli",
      tokenUsername: "bad",
      tokenPassword: "wrong",
    });
    expect(failRes.success).toBe(false);
    expect(failRes.error).toContain("401");
    expect(apiCalls).toBe(0);
  });
});

describe("testConnectionAuth - gRPC", () => {
  test("fails cleanly when authType is none", async () => {
    const res = await testConnectionAuth({
      type: "grpc",
      serverAddress: "127.0.0.1:50051",
      authType: "none",
    });
    expect(res.success).toBe(false);
    expect(res.error).toContain("No authentication configured");
  });

  test("tests OAuth token retrieval without requiring a live gRPC server", async () => {
    const baseUrl = await startHttpServer(() =>
      Response.json({ access_token: "grpc-oauth-token" })
    );
    const res = await testConnectionAuth({
      type: "grpc",
      serverAddress: "127.0.0.1:1",
      authType: "oauth",
      tokenUrl: `${baseUrl}/token`,
      tokenContentType: "application/json",
      tokenBody: '{"grant_type":"client_credentials"}',
    });
    expect(res.success).toBe(true);
    expect(res.authType).toBe("oauth");
    expect(res.token).toBe("grpc-oauth-token");
  });

  test("validates missing gRPC credentials and serverAddress", async () => {
    const noCreds = await testConnectionAuth({
      type: "grpc",
      serverAddress: "127.0.0.1:50051",
      authType: "bearer",
    });
    expect(noCreds.success).toBe(false);
    expect(noCreds.error).toContain("Bearer Token is required");

    const noAddr = await testConnectionAuth({
      type: "grpc",
      serverAddress: "",
      authType: "basic",
      username: "u",
      password: "p",
    });
    expect(noAddr.success).toBe(false);
    expect(noAddr.error).toContain("Server address");
  });

  test("verifies gRPC metadata via Health Check probe", async () => {
    const expectedBasic = `Basic ${Buffer.from("grpcuser:grpcpw").toString("base64")}`;
    const addr = await startGrpcAuthServer({
      health: "ok",
      expectedAuth: expectedBasic,
    });

    const okRes = await testConnectionAuth({
      type: "grpc",
      serverAddress: addr,
      useTls: false,
      authType: "basic",
      username: "grpcuser",
      password: "grpcpw",
    });
    expect(okRes.success).toBe(true);
    expect(okRes.warning).toBeUndefined();
    expect(okRes.authDetails?.probe).toBe("grpc.health.v1.Health/Check");
    expect(JSON.stringify(okRes)).not.toContain("grpcpw");

    const failRes = await testConnectionAuth({
      type: "grpc",
      serverAddress: addr,
      useTls: false,
      authType: "basic",
      username: "grpcuser",
      password: "bad",
    });
    expect(failRes.success).toBe(false);
    expect(failRes.error).toContain("UNAUTHENTICATED");
  });

  test("falls back to Reflection probe and handles UNIMPLEMENTED gracefully", async () => {
    const reflAddr = await startGrpcAuthServer({
      health: "unimplemented",
      reflection: "v1",
      expectedAuth: "Bearer good-token",
    });

    const reflOk = await testConnectionAuth({
      type: "grpc",
      serverAddress: reflAddr,
      useTls: false,
      authType: "bearer",
      bearerToken: "good-token",
    });
    expect(reflOk.success).toBe(true);
    expect(reflOk.authDetails?.probe).toBe("grpc.reflection.v1.ServerReflection");

    const reflDenied = await testConnectionAuth({
      type: "grpc",
      serverAddress: reflAddr,
      useTls: false,
      authType: "bearer",
      bearerToken: "bad-token",
    });
    expect(reflDenied.success).toBe(false);
    expect(reflDenied.error).toContain("PERMISSION_DENIED");

    const bareAddr = await startGrpcAuthServer({
      health: "unimplemented",
      reflection: "unimplemented",
    });

    const warnOk = await testConnectionAuth({
      type: "grpc",
      serverAddress: bareAddr,
      useTls: false,
      authType: "bearer",
      bearerToken: "opaque-token",
    });
    expect(warnOk.success).toBe(true);
    expect(warnOk.warning).toBe(true);
    expect(warnOk.authDetails?.probe).toBe("UNIMPLEMENTED");

    const expiredJwt = makeJwt({ sub: "u", exp: Math.floor(Date.now() / 1000) - 100 });
    const expiredFail = await testConnectionAuth({
      type: "grpc",
      serverAddress: bareAddr,
      useTls: false,
      authType: "bearer",
      bearerToken: expiredJwt,
    });
    expect(expiredFail.success).toBe(false);
    expect(expiredFail.error).toContain("expired");
  });
});

describe("testConnectionAuth - SurrealDB & S3", () => {
  test("SurrealDB fails cleanly when URL or credentials are missing", async () => {
    const noUrl = await testConnectionAuth({
      type: "surrealdb",
      url: "",
      username: "root",
      password: "pw",
    });
    expect(noUrl.success).toBe(false);
    expect(noUrl.error).toContain("URL is required");

    const noCreds = await testConnectionAuth({
      type: "surrealdb",
      url: "ws://127.0.0.1:8000/rpc",
      username: "",
      password: "",
    });
    expect(noCreds.success).toBe(false);
    expect(noCreds.error).toContain("No SurrealDB credentials configured");
  });

  test("S3 fails when accessKeyId or secretAccessKey is missing and tests SigV4 against mock S3", async () => {
    const missingKeys = await testConnectionAuth({
      type: "s3",
      endpoint: "http://127.0.0.1:9000",
      bucket: "demo",
      accessKeyId: "minioadmin",
    });
    expect(missingKeys.success).toBe(false);
    expect(missingKeys.error).toContain("Access Key ID and Secret Access Key");

    const s3Url = await startHttpServer((req) => {
      const auth = req.headers.get("authorization") || "";
      if (!auth.startsWith("AWS4-HMAC-SHA256")) {
        return new Response("<Error><Code>AccessDenied</Code><Message>Missing SigV4</Message></Error>", { status: 403 });
      }
      if (auth.includes("Credential=badkey/")) {
        return new Response(
          "<Error><Code>SignatureDoesNotMatch</Code><Message>Invalid signature</Message></Error>",
          { status: 403 }
        );
      }
      return new Response("<ListAllMyBucketsResult><Buckets/></ListAllMyBucketsResult>", {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      });
    });

    const okWithBucket = await testConnectionAuth({
      type: "s3",
      endpoint: s3Url,
      region: "us-east-1",
      bucket: "my-bucket",
      accessKeyId: "AKIAVALID",
      secretAccessKey: "supersecretkey",
      forcePathStyle: true,
    });
    expect(okWithBucket.success).toBe(true);
    expect(okWithBucket.authDetails?.accessKeyId).toBe("AKIAVALID");
    expect(JSON.stringify(okWithBucket)).not.toContain("supersecretkey");

    const okWithoutBucket = await testConnectionAuth({
      type: "s3",
      endpoint: s3Url,
      region: "us-east-1",
      bucket: "",
      accessKeyId: "AKIAVALID",
      secretAccessKey: "supersecretkey",
    });
    expect(okWithoutBucket.success).toBe(true);
    expect(okWithoutBucket.status).toBe(200);

    const badSig = await testConnectionAuth({
      type: "s3",
      endpoint: s3Url,
      region: "us-east-1",
      bucket: "",
      accessKeyId: "badkey",
      secretAccessKey: "wrongsecret",
    });
    expect(badSig.success).toBe(false);
    expect(badSig.status).toBe(403);
    expect(badSig.error).toContain("SignatureDoesNotMatch");
    expect(JSON.stringify(badSig)).not.toContain("wrongsecret");
  });
});
