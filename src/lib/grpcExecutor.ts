import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import protobuf from "protobufjs";
import descriptor from "protobufjs/ext/descriptor/index.js";
import { createHash } from "node:crypto";
import { writeFileSync, rmSync, mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { coerceGrpcRequest, normalizeGrpcResponse } from "~/lib/grpcSchemaCodec";

const LOADER_OPTIONS: protoLoader.Options = {
  keepCase: true,
  longs: String,
  enums: String,
  bytes: String,
  defaults: true,
  arrays: true,
  objects: true,
  oneofs: true,
  json: true,
};

const MAX_PROTO_CACHE = 50;
const MAX_CLIENT_CACHE = 64;
const CLIENT_IDLE_TTL_MS = 5 * 60 * 1000;

interface CachedProtoEntry {
  grpcObject: any;
  root: protobuf.Root;
}

const grpcObjectCache = new Map<string, Promise<CachedProtoEntry>>();
const grpcClientCache = new Map<string, { client: any; lastUsed: number }>();
let protoHits = 0;
let protoMisses = 0;

class ClientSchemaError extends Error {
  readonly errorSource = "client_schema" as const;
  constructor(message: string) {
    super(message);
    this.name = "ClientSchemaError";
  }
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

const grpcSweepTimer = setInterval(() => {
  const cutoff = Date.now() - CLIENT_IDLE_TTL_MS;
  for (const [k, entry] of grpcClientCache) {
    if (entry.lastUsed < cutoff) {
      grpcClientCache.delete(k);
      try {
        entry.client?.close?.();
      } catch {}
    }
  }
}, 60_000);
if (typeof (grpcSweepTimer as any).unref === "function") {
  (grpcSweepTimer as any).unref();
}

export function getGrpcCacheStats() {
  return {
    protoHits,
    protoMisses,
    protoSize: grpcObjectCache.size,
    clientSize: grpcClientCache.size,
  };
}

export function _clearGrpcCachesForTest(): void {
  grpcObjectCache.clear();
  for (const entry of grpcClientCache.values()) {
    try {
      entry.client?.close?.();
    } catch {}
  }
  grpcClientCache.clear();
  protoHits = 0;
  protoMisses = 0;
}

async function getOrLoadGrpcObject(
  protoContent: string,
  descriptorSet?: string
): Promise<{ grpcObject: any; root: protobuf.Root; protoHash: string }> {
  const protoHash = sha1(
    descriptorSet ? `desc:${descriptorSet}` : `proto:${protoContent || ""}`
  );
  const existing = grpcObjectCache.get(protoHash);
  if (existing) {
    protoHits++;
    grpcObjectCache.delete(protoHash);
    grpcObjectCache.set(protoHash, existing);
    const loaded = await existing;
    return { ...loaded, protoHash };
  }

  protoMisses++;
  while (grpcObjectCache.size >= MAX_PROTO_CACHE) {
    const oldestKey = grpcObjectCache.keys().next().value;
    if (oldestKey === undefined) break;
    grpcObjectCache.delete(oldestKey);
  }

  const loadPromise = (async (): Promise<CachedProtoEntry> => {
    let packageDefinition: protoLoader.PackageDefinition;
    let root: protobuf.Root;

    if (descriptorSet) {
      const buf = Buffer.from(descriptorSet, "base64");
      packageDefinition = protoLoader.loadFileDescriptorSetFromBuffer(
        buf,
        LOADER_OPTIONS
      );
      const decoded = descriptor.FileDescriptorSet.decode(buf);
      root = (
        protobuf.Root as typeof protobuf.Root & {
          fromDescriptor(value: protobuf.Message): protobuf.Root;
        }
      ).fromDescriptor(decoded);
      root.resolveAll();
    } else {
      if (!protoContent || !protoContent.trim()) {
        throw new ClientSchemaError(
          "No .proto schema or server reflection descriptorSet provided."
        );
      }
      const tempDir = mkdtempSync(join(tmpdir(), "grpc-exec-"));
      try {
        const protoPath = join(tempDir, "service.proto");
        writeFileSync(protoPath, protoContent, "utf-8");
        packageDefinition = await protoLoader.load(protoPath, LOADER_OPTIONS);
        root = new protobuf.Root();
        await root.load(protoPath, { keepCase: true });
        root.resolveAll();
      } finally {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {}
      }
    }

    return {
      grpcObject: grpc.loadPackageDefinition(packageDefinition),
      root,
    };
  })().catch((err) => {
    if (grpcObjectCache.get(protoHash) === loadPromise) {
      grpcObjectCache.delete(protoHash);
    }
    if (err instanceof ClientSchemaError) throw err;
    throw new ClientSchemaError(
      `Failed to load gRPC schema: ${err?.message || String(err)}`
    );
  });

  grpcObjectCache.set(protoHash, loadPromise);
  const loaded = await loadPromise;
  return { ...loaded, protoHash };
}

function isServiceConstructor(val: any): boolean {
  return typeof val === "function" && Boolean(val.service);
}

function listAvailableServices(obj: any, prefix = ""): string[] {
  if (!obj || typeof obj !== "object") return [];
  const found: string[] = [];
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (isServiceConstructor(val)) {
      found.push(nextPath);
    } else if (val && typeof val === "object") {
      found.push(...listAvailableServices(val, nextPath));
    }
  }
  return found;
}

function findServiceByKeyName(
  obj: any,
  targetName: string,
  caseInsensitive: boolean
): any {
  if (!obj || typeof obj !== "object") return null;
  const expected = caseInsensitive ? targetName.toLowerCase() : targetName;
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    const keyNorm = caseInsensitive ? key.toLowerCase() : key;
    if (keyNorm === expected && isServiceConstructor(val)) {
      return val;
    }
    if (val && typeof val === "object") {
      const nested = findServiceByKeyName(val, targetName, caseInsensitive);
      if (nested) return nested;
    }
  }
  return null;
}

function findServiceConstructor(grpcObject: any, serviceName: string): any {
  const cleanName = serviceName.trim().replace(/^\./, "");
  if (!cleanName) return null;

  const parts = cleanName.split(".");
  let current: any = grpcObject;
  for (const part of parts) {
    if (current && current[part] !== undefined) {
      current = current[part];
    } else {
      current = null;
      break;
    }
  }
  if (isServiceConstructor(current)) return current;

  const shortName = parts[parts.length - 1];
  if (isServiceConstructor(grpcObject[shortName])) {
    return grpcObject[shortName];
  }

  return (
    findServiceByKeyName(grpcObject, shortName, false) ||
    findServiceByKeyName(grpcObject, shortName, true)
  );
}

function findProtoService(
  root: protobuf.Root,
  serviceName: string
): protobuf.Service | null {
  const cleanName = serviceName.trim().replace(/^\./, "");
  if (!cleanName) return null;

  try {
    return root.lookupService(cleanName);
  } catch {}

  const shortName = cleanName.split(".").pop() || cleanName;
  const candidates: protobuf.Service[] = [];

  function walk(ns: protobuf.NamespaceBase) {
    for (const child of ns.nestedArray) {
      if (child instanceof protobuf.Service) {
        const full = child.fullName.replace(/^\./, "");
        if (
          full.toLowerCase() === cleanName.toLowerCase() ||
          child.name.toLowerCase() === shortName.toLowerCase()
        ) {
          candidates.push(child);
        }
      } else if (child instanceof protobuf.Namespace) {
        walk(child);
      }
    }
  }

  walk(root);
  return candidates[0] || null;
}

function resolveGrpcMethod(
  root: protobuf.Root,
  ServiceConstructor: any,
  client: any,
  serviceName: string,
  methodName: string
): {
  callableKey: string;
  methodDef: any;
  protoMethod: protobuf.Method | null;
} {
  const trimmed = methodName.trim();
  const normalizedMethod = trimmed.includes("/")
    ? trimmed.slice(trimmed.lastIndexOf("/") + 1)
    : trimmed;

  const candidates = new Set<string>();
  if (normalizedMethod) {
    candidates.add(normalizedMethod);
    candidates.add(
      normalizedMethod.charAt(0).toLowerCase() + normalizedMethod.slice(1)
    );
    candidates.add(
      normalizedMethod.charAt(0).toUpperCase() + normalizedMethod.slice(1)
    );
  }

  let callableKey: string | undefined;
  for (const candidate of candidates) {
    if (typeof client[candidate] === "function") {
      callableKey = candidate;
      break;
    }
  }

  const serviceDef = ServiceConstructor.service || {};
  if (!callableKey) {
    const lowerTarget = normalizedMethod.toLowerCase();
    for (const [defKey, defVal] of Object.entries<any>(serviceDef)) {
      const orig = typeof defVal?.originalName === "string" ? defVal.originalName : "";
      if (
        (defKey.toLowerCase() === lowerTarget ||
          orig.toLowerCase() === lowerTarget) &&
        typeof client[defKey] === "function"
      ) {
        callableKey = defKey;
        break;
      }
    }
  }

  if (!callableKey) {
    const available = Object.keys(serviceDef).join(", ") || "none";
    throw new ClientSchemaError(
      `Method "${methodName}" not found on service "${serviceName}". Available methods: ${available}`
    );
  }

  const methodDef = serviceDef[callableKey] || client[callableKey];
  const protoService = findProtoService(root, serviceName);
  let protoMethod: protobuf.Method | null = null;
  if (protoService) {
    const lowerTarget = normalizedMethod.toLowerCase();
    protoMethod =
      protoService.methods[callableKey] ||
      protoService.methods[normalizedMethod] ||
      protoService.methodsArray.find(
        (m) => m.name.toLowerCase() === lowerTarget
      ) ||
      null;
    if (protoMethod) {
      protoMethod.resolve();
    }
  }

  return { callableKey, methodDef, protoMethod };
}

function buildGrpcMetadata(metadata?: Record<string, string>): grpc.Metadata {
  const grpcMetadata = new grpc.Metadata();
  if (!metadata) return grpcMetadata;

  for (const [rawKey, rawValue] of Object.entries(metadata)) {
    if (rawValue === undefined || rawValue === null) continue;
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;

    if (key.endsWith("-bin")) {
      const b64 = String(rawValue).trim().replace(/-/g, "+").replace(/_/g, "/");
      grpcMetadata.add(key, Buffer.from(b64, "base64"));
    } else {
      const sanitized = String(rawValue).replace(/[\r\n]+/g, " ").trim();
      grpcMetadata.add(key, sanitized);
    }
  }
  return grpcMetadata;
}

function getGrpcStatusName(code: number): string {
  const name = (grpc.status as unknown as Record<number, string>)[code];
  return typeof name === "string" ? name : String(code);
}

export type GrpcErrorSource = "remote_grpc_server" | "client_schema" | "transport";

interface FormattedGrpcError {
  message: string;
  errorSource: GrpcErrorSource;
  grpcCode?: number;
  grpcCodeName?: string;
  grpcStatus?: string;
  metadata?: any;
}

function formatGrpcError(
  err: any,
  serverAddress: string,
  serviceName: string,
  methodName: string
): FormattedGrpcError {
  if (err instanceof ClientSchemaError || err?.errorSource === "client_schema") {
    return {
      message: err?.message || "Unknown gRPC client schema error",
      errorSource: "client_schema",
    };
  }

  const hasGrpcCode = typeof err?.code === "number";
  if (hasGrpcCode) {
    const code = err.code as number;
    const codeName = getGrpcStatusName(code);
    const details =
      typeof err.details === "string" && err.details.trim()
        ? err.details.trim()
        : err.message || "Unknown gRPC error";
    const isTransport =
      code === grpc.status.UNAVAILABLE ||
      code === grpc.status.DEADLINE_EXCEEDED ||
      code === grpc.status.CANCELLED;

    const errorSource: GrpcErrorSource = isTransport
      ? "transport"
      : "remote_grpc_server";

    const message = isTransport
      ? `gRPC transport error (${codeName} / ${code}) calling ${serverAddress} ${serviceName}/${methodName}: ${details}`
      : `Remote gRPC server (${serverAddress}) returned ${codeName} (${code}) on ${serviceName}/${methodName}: ${details}`;

    return {
      message,
      errorSource,
      grpcCode: code,
      grpcCodeName: codeName,
      grpcStatus: details,
      metadata: err.metadata?.toJSON?.() || {},
    };
  }

  return {
    message: err?.message || String(err) || "Unknown gRPC error",
    errorSource: "transport",
  };
}

function getOrCreateGrpcClient(
  ServiceConstructor: any,
  protoHash: string,
  params: Pick<
    GrpcCallParams,
    "serverAddress" | "serviceName" | "useTls" | "caCert" | "acceptInvalidCert"
  >
): any {
  const caHash = params.caCert ? sha1(params.caCert) : "";
  const clientKey = `${params.serverAddress}|${params.useTls ? 1 : 0}|${caHash}|${params.acceptInvalidCert ? 1 : 0}|${protoHash}|${params.serviceName}`;

  const existing = grpcClientCache.get(clientKey);
  if (existing) {
    existing.lastUsed = Date.now();
    grpcClientCache.delete(clientKey);
    grpcClientCache.set(clientKey, existing);
    return existing.client;
  }

  while (grpcClientCache.size >= MAX_CLIENT_CACHE) {
    const oldestKey = grpcClientCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = grpcClientCache.get(oldestKey);
    grpcClientCache.delete(oldestKey);
    try {
      oldest?.client?.close?.();
    } catch {}
  }

  const credentials = params.useTls
    ? grpc.credentials.createSsl(
        params.caCert ? Buffer.from(params.caCert) : null,
        undefined,
        undefined,
        params.acceptInvalidCert
          ? { rejectUnauthorized: false, checkServerIdentity: () => undefined }
          : undefined
      )
    : grpc.credentials.createInsecure();

  const client = new ServiceConstructor(params.serverAddress, credentials);
  grpcClientCache.set(clientKey, { client, lastUsed: Date.now() });
  return client;
}

export interface GrpcCallParams {
  protoContent: string;
  /** Base64 FileDescriptorSet discovered through server reflection. */
  descriptorSet?: string;
  serverAddress: string;
  serviceName: string;
  methodName: string;
  requestBody: Record<string, any>;
  useTls: boolean;
  /** PEM-encoded CA certificate to trust. When set, overrides system root CAs. */
  caCert?: string;
  /** Use TLS but do not validate the peer certificate. Intended for development only. */
  acceptInvalidCert?: boolean;
  metadata?: Record<string, string>;
  /** Optional call deadline timeout in milliseconds (defaults to 15000ms for unary, 60000ms for streams). */
  timeoutMs?: number;
}

export interface GrpcCallResult {
  success: boolean;
  data?: any;
  error?: string;
  errorSource?: GrpcErrorSource;
  grpcCode?: number;
  grpcCodeName?: string;
  grpcStatus?: string;
  metadata?: any;
  latencyMs?: number;
}

/**
 * Common utility to execute a dynamic unary gRPC call from proto content or reflected descriptorSet.
 */
export async function executeGrpcCall(params: GrpcCallParams): Promise<GrpcCallResult> {
  const { protoContent, serverAddress, serviceName, methodName, requestBody, metadata } = params;
  const startTime = Date.now();
  const effectiveTimeoutMs = Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : 15000;

  try {
    const { grpcObject, root, protoHash } = await getOrLoadGrpcObject(
      protoContent,
      params.descriptorSet
    );
    const ServiceConstructor = findServiceConstructor(grpcObject, serviceName);

    if (!ServiceConstructor) {
      const available = listAvailableServices(grpcObject);
      throw new ClientSchemaError(
        `Service "${serviceName}" not found in proto definition. Available services: ${
          available.length > 0 ? available.join(", ") : "none"
        }`
      );
    }

    const client = getOrCreateGrpcClient(ServiceConstructor, protoHash, params);
    const { callableKey, methodDef, protoMethod } = resolveGrpcMethod(
      root,
      ServiceConstructor,
      client,
      serviceName,
      methodName
    );

    const isRequestStream = Boolean(methodDef?.requestStream ?? protoMethod?.requestStream ?? false);
    const isResponseStream = Boolean(methodDef?.responseStream ?? protoMethod?.responseStream ?? false);

    // If a streaming RPC is invoked via the unary helper (e.g. step.type === "grpc"),
    // delegate cleanly to executeGrpcStreamCall so @grpc/grpc-js never discards a
    // ClientReadableStream without an "error" listener (which crashes the process and hangs).
    if (isRequestStream || isResponseStream) {
      const remainingMs = effectiveTimeoutMs - (Date.now() - startTime);
      if (remainingMs <= 0) {
        throw Object.assign(new Error(`Deadline exceeded after ${effectiveTimeoutMs}ms`), {
          code: grpc.status.DEADLINE_EXCEEDED,
          details: `Deadline exceeded after ${effectiveTimeoutMs}ms`,
        });
      }
      const chunks: any[] = [];
      await new Promise<void>((resolve, reject) => {
        executeGrpcStreamCall(
          { ...params, timeoutMs: Math.max(1, remainingMs) },
          (chunk) => chunks.push(chunk),
          (err) => reject(err),
          () => resolve()
        ).catch(reject);
      });
      return {
        success: true,
        data: chunks,
        latencyMs: Date.now() - startTime,
      };
    }

    const effectiveRequestBody = protoMethod?.resolvedRequestType
      ? coerceGrpcRequest(protoMethod.resolvedRequestType, requestBody ?? {})
      : requestBody ?? {};

    const grpcMetadata = buildGrpcMetadata(metadata);
    const remainingMs = effectiveTimeoutMs - (Date.now() - startTime);
    if (remainingMs <= 0) {
      throw Object.assign(new Error(`Deadline exceeded after ${effectiveTimeoutMs}ms`), {
        code: grpc.status.DEADLINE_EXCEEDED,
        details: `Deadline exceeded after ${effectiveTimeoutMs}ms`,
      });
    }
    const deadline = new Date(Date.now() + remainingMs);

    const response = await new Promise<any>((resolve, reject) => {
      let settled = false;
      let unaryCall: any = null;
      const safetyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          unaryCall?.cancel?.();
        } catch {}
        reject(
          Object.assign(new Error(`Deadline exceeded after ${effectiveTimeoutMs}ms`), {
            code: grpc.status.DEADLINE_EXCEEDED,
            details: `Deadline exceeded after ${effectiveTimeoutMs}ms`,
          })
        );
      }, remainingMs);

      unaryCall = client[callableKey](
        effectiveRequestBody,
        grpcMetadata,
        { deadline },
        (err: any, rawResponse: any) => {
          if (settled) return;
          settled = true;
          clearTimeout(safetyTimer);
          if (err) {
            reject(err);
          } else {
            resolve(
              protoMethod?.resolvedResponseType
                ? normalizeGrpcResponse(protoMethod.resolvedResponseType, rawResponse)
                : rawResponse
            );
          }
        }
      );
      if (unaryCall && typeof unaryCall.on === "function") {
        unaryCall.on("error", () => {});
      }
    });

    const latencyMs = Date.now() - startTime;

    return {
      success: true,
      data: response,
      latencyMs,
    };
  } catch (err: any) {
    const formatted = formatGrpcError(err, serverAddress, serviceName, methodName);
    return {
      success: false,
      error: formatted.message,
      errorSource: formatted.errorSource,
      grpcCode: formatted.grpcCode,
      grpcCodeName: formatted.grpcCodeName,
      grpcStatus: formatted.grpcStatus,
      metadata: formatted.metadata,
    };
  }
}

export interface GrpcStreamCallParams extends GrpcCallParams {
  streamType?: "server" | "client" | "bidi";
  streamInputs?: Record<string, any>[];
}

/**
 * Execute dynamic streaming gRPC call (server, client, or bidirectional streaming).
 */
export async function executeGrpcStreamCall(
  params: GrpcStreamCallParams,
  onData: (chunk: any) => void,
  onError: (error: any) => void,
  onEnd: () => void
): Promise<{ cancel: () => void }> {
  const { protoContent, serverAddress, serviceName, methodName, requestBody, metadata, streamInputs } =
    params;
  const startedAt = Date.now();
  const effectiveTimeoutMs = Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : 60000;
  let callStream: any = null;
  let cleaned = false;
  let settled = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (cleaned) return;
    cleaned = true;
    if (callStream && typeof callStream.cancel === "function") {
      try {
        callStream.cancel();
      } catch {}
    }
  };

  const emitFormattedError = (err: any) => {
    if (settled) return;
    settled = true;
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    const formatted = formatGrpcError(err, serverAddress, serviceName, methodName);
    const enriched = Object.assign(new Error(formatted.message), {
      errorSource: formatted.errorSource,
      grpcCode: formatted.grpcCode,
      grpcCodeName: formatted.grpcCodeName,
      grpcStatus: formatted.grpcStatus,
      code: formatted.grpcCode,
      details: formatted.grpcStatus,
      metadata: formatted.metadata,
    });
    onError(enriched);
  };

  const emitEnd = () => {
    if (settled) return;
    settled = true;
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    onEnd();
  };

  // Wall-clock JS safety guard so the stream always terminates at effectiveTimeoutMs
  // even if schema loading or transport stalls before @grpc/grpc-js fires DEADLINE_EXCEEDED.
  timeoutTimer = setTimeout(() => {
    if (settled) return;
    const err = Object.assign(new Error(`Deadline exceeded after ${effectiveTimeoutMs}ms`), {
      code: grpc.status.DEADLINE_EXCEEDED,
      details: `Deadline exceeded after ${effectiveTimeoutMs}ms`,
    });
    emitFormattedError(err);
    cleanup();
  }, effectiveTimeoutMs);

  try {
    const { grpcObject, root, protoHash } = await getOrLoadGrpcObject(
      protoContent,
      params.descriptorSet
    );
    if (settled || cleaned) {
      cleanup();
      return { cancel: cleanup };
    }

    const ServiceConstructor = findServiceConstructor(grpcObject, serviceName);

    if (!ServiceConstructor) {
      const available = listAvailableServices(grpcObject);
      throw new ClientSchemaError(
        `Service "${serviceName}" not found in proto definition. Available services: ${
          available.length > 0 ? available.join(", ") : "none"
        }`
      );
    }

    const client = getOrCreateGrpcClient(ServiceConstructor, protoHash, params);
    const { callableKey, methodDef, protoMethod } = resolveGrpcMethod(
      root,
      ServiceConstructor,
      client,
      serviceName,
      methodName
    );

    const coercePayload = (payload: any) =>
      protoMethod?.resolvedRequestType
        ? coerceGrpcRequest(protoMethod.resolvedRequestType, payload ?? {})
        : payload ?? {};

    const normalizeChunk = (chunk: any) =>
      protoMethod?.resolvedResponseType
        ? normalizeGrpcResponse(protoMethod.resolvedResponseType, chunk)
        : chunk;

    const grpcMetadata = buildGrpcMetadata(metadata);

    const isRequestStream = Boolean(methodDef?.requestStream ?? protoMethod?.requestStream ?? false);
    const isResponseStream = Boolean(methodDef?.responseStream ?? protoMethod?.responseStream ?? false);

    const remainingMs = effectiveTimeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      emitFormattedError(
        Object.assign(new Error(`Deadline exceeded after ${effectiveTimeoutMs}ms`), {
          code: grpc.status.DEADLINE_EXCEEDED,
          details: `Deadline exceeded after ${effectiveTimeoutMs}ms`,
        })
      );
      cleanup();
      return { cancel: cleanup };
    }
    const deadline = new Date(Date.now() + remainingMs);

    if (!isRequestStream && !isResponseStream) {
      // Unary RPC invoked via grpc_stream step
      callStream = client[callableKey](
        coercePayload(requestBody),
        grpcMetadata,
        { deadline },
        (err: any, response: any) => {
          if (err) {
            emitFormattedError(err);
          } else {
            if (!settled) onData(normalizeChunk(response));
            emitEnd();
          }
          cleanup();
        }
      );
      if (callStream && typeof callStream.on === "function") {
        callStream.on("error", () => {});
      }
    } else if (isRequestStream && !isResponseStream) {
      // Client streaming
      callStream = client[callableKey](
        grpcMetadata,
        { deadline },
        (err: any, response: any) => {
          if (err) {
            emitFormattedError(err);
          } else {
            if (!settled) onData(normalizeChunk(response));
            emitEnd();
          }
          cleanup();
        }
      );
      if (callStream && typeof callStream.on === "function") {
        callStream.on("error", () => {});
      }

      const inputs =
        Array.isArray(streamInputs) && streamInputs.length > 0
          ? streamInputs
          : [requestBody];
      for (const input of inputs) {
        callStream.write(coercePayload(input));
      }
      callStream.end();
    } else if (isRequestStream && isResponseStream) {
      // Bidirectional streaming
      callStream = client[callableKey](grpcMetadata, { deadline });

      callStream.on("data", (data: any) => {
        if (!settled) onData(normalizeChunk(data));
      });
      callStream.on("error", (err: any) => {
        emitFormattedError(err);
        cleanup();
      });
      callStream.on("end", () => {
        emitEnd();
        cleanup();
      });

      const inputs =
        Array.isArray(streamInputs) && streamInputs.length > 0
          ? streamInputs
          : [requestBody];
      for (const input of inputs) {
        callStream.write(coercePayload(input));
      }
      callStream.end();
    } else {
      // Server streaming
      callStream = client[callableKey](
        coercePayload(requestBody),
        grpcMetadata,
        { deadline }
      );

      callStream.on("data", (data: any) => {
        if (!settled) onData(normalizeChunk(data));
      });
      callStream.on("error", (err: any) => {
        emitFormattedError(err);
        cleanup();
      });
      callStream.on("end", () => {
        emitEnd();
        cleanup();
      });
    }

    return {
      cancel: cleanup,
    };
  } catch (err: any) {
    emitFormattedError(err);
    cleanup();
    return { cancel: () => {} };
  }
}
