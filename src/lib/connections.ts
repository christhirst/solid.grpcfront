import get from "lodash.get";
import * as grpc from "@grpc/grpc-js";
import { Surreal, RecordId } from "surrealdb";
import { listS3Objects, signS3RequestV4 } from "~/lib/s3Executor";
import {
  getCredentialSecuritySummary,
  CONNECTION_SECRET_FIELDS,
  MASKED_SECRET_PLACEHOLDER,
  type CredentialSecurityStatus,
} from "~/lib/vaultRef";

export type ConnectionType = "http" | "grpc" | "surrealdb" | "oauth" | "s3";
export type AuthType = "none" | "basic" | "bearer" | "oauth";

export interface OAuthConfig {
  tokenUrl?: string;
  tokenMethod?: string;
  tokenAuthScheme?: "none" | "basic" | "bearer";
  tokenUsername?: string;
  tokenPassword?: string;
  tokenBearerToken?: string;
  tokenGrantType?: "password" | "client_credentials" | "custom";
  tokenClientId?: string;
  tokenClientSecret?: string;
  tokenScope?: string;
  tokenContentType?: "application/x-www-form-urlencoded" | "application/json";
  tokenBody?: string;
  tokenHeaders?: string;
  tokenPath?: string;
  tokenHeaderName?: string;
  tokenHeaderPrefix?: string;
  tokenMetadataKey?: string;
}

export interface ConnectionBase {
  id: string;
  name: string;
  type: ConnectionType;
  description?: string;
  owner?: string;
  tags?: string[];
  visibility?: string;
  oauthProvider?: boolean;
  oauthVerifiedAt?: string;
  oauthLastError?: string;
  secretStorage?: "openbao" | "db";
  credentialSecurity?: CredentialSecurityStatus;
  vaultFields?: string[];
  encryptedFields?: string[];
  cleartextFields?: string[];
  key_version?: string;
  key_rotated_at?: string;
  created_at?: string;
  updated_at?: string;
}

export interface HttpConnection extends ConnectionBase, OAuthConfig {
  type: "http";
  url: string;
  method?: string;
  headers?: string;
  authType?: AuthType;
  username?: string;
  password?: string;
  bearerToken?: string;
  caId?: string;

  // Legacy fields for backward compatibility
  authScheme?: "none" | "basic" | "bearer";
  body?: string;
}

export interface AuthConnection extends ConnectionBase, OAuthConfig {
  type: "oauth";
  authType?: "oauth";
  url?: string;
  caId?: string;
  acceptInvalidCert?: boolean;
}

export interface GrpcConnection extends ConnectionBase, OAuthConfig {
  type: "grpc";
  serverAddress: string;
  useTls?: boolean;
  caId?: string;
  acceptInvalidCert?: boolean;
  protoId?: string;
  metadata?: string;
  authType?: AuthType;
  username?: string;
  password?: string;
  bearerToken?: string;
}

export type SurrealAuthLevel = "auto" | "database" | "namespace" | "root";

export interface SurrealDbConnection extends ConnectionBase {
  type: "surrealdb";
  url: string;
  username?: string;
  password?: string;
  namespace?: string;
  database?: string;
  authLevel?: SurrealAuthLevel;
  timeoutMs?: number;
}

export interface S3Connection extends ConnectionBase {
  type: "s3";
  endpoint: string;
  region?: string;
  bucket: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  prefix?: string;
  forcePathStyle?: boolean;
  caId?: string;
  acceptInvalidCert?: boolean;
}

export type Connection = HttpConnection | AuthConnection | GrpcConnection | SurrealDbConnection | S3Connection;

/**
 * Normalizes connection objects from the database or API requests.
 */
export function normalizeConnection(raw: any): Connection {
  if (!raw) return raw;

  const rawId = raw.id ? raw.id.toString().replace(/[⟨⟩]/g, "") : "";
  let type: ConnectionType = raw.type === "auth" ? "oauth" : raw.type;

  if (!type) {
    if (raw.bucket || raw.accessKeyId) {
      type = "s3";
    } else if (raw.serverAddress) {
      type = "grpc";
    } else if (raw.namespace || raw.database || (raw.url && (raw.url.startsWith("ws://") || raw.url.startsWith("wss://")))) {
      type = "surrealdb";
    } else {
      type = "http";
    }
  }

  if (type === "s3") {
    const s3Norm = {
      ...raw,
      id: rawId,
      type: "s3" as const,
      endpoint: raw.endpoint || raw.url || "https://s3.amazonaws.com",
      region: raw.region || "us-east-1",
      bucket: (raw.bucket || "").replace(/^s3:\/\//i, "").replace(/\/+$/, ""),
      accessKeyId: raw.accessKeyId || "",
      secretAccessKey: raw.secretAccessKey || "",
      sessionToken: raw.sessionToken || undefined,
      prefix: raw.prefix || "",
      forcePathStyle: raw.forcePathStyle !== undefined ? Boolean(raw.forcePathStyle) : true,
      caId: raw.caId || undefined,
      acceptInvalidCert: raw.acceptInvalidCert !== undefined ? Boolean(raw.acceptInvalidCert) : undefined,
    };
    const sec = getCredentialSecuritySummary(s3Norm, CONNECTION_SECRET_FIELDS);
    return {
      ...s3Norm,
      secretStorage: raw.secretStorage || (sec.status === "openbao" ? "openbao" : "db"),
      credentialSecurity: sec.status,
      vaultFields: sec.vaultFields,
      encryptedFields: sec.encryptedFields,
      cleartextFields: sec.cleartextFields,
      key_version: raw.key_version || undefined,
      key_rotated_at: raw.key_rotated_at || undefined,
    };
  }

  // Handle legacy OAuth connection format
  let authType = raw.authType;
  if (!authType) {
    if (type === "oauth" || (raw.tokenPath && raw.url && !raw.tokenUrl)) {
      authType = "oauth";
    } else if (raw.bearerToken) {
      authType = "bearer";
    } else if (raw.username || raw.password) {
      authType = "basic";
    } else {
      authType = "none";
    }
  }

  // If it's a legacy record where token settings were stored on the top level
  const tokenUrl = raw.tokenUrl || (type === "oauth" || (raw.tokenPath && !raw.tokenUrl) ? raw.url : undefined);
  const tokenMethod = raw.tokenMethod || (type === "oauth" ? (raw.method || "POST") : "POST");
  const tokenAuthScheme = raw.tokenAuthScheme || raw.authScheme || "none";
  const tokenBody = raw.tokenBody || (type === "oauth" ? (raw.body || "{}") : "{}");
  const tokenHeaders = raw.tokenHeaders || (type === "oauth" ? (raw.headers || "{}") : "{}");
  const tokenPath = raw.tokenPath || "access_token";

  let tokenContentType = raw.tokenContentType;
  let tokenGrantType = raw.tokenGrantType;
  let tokenClientId = raw.tokenClientId;
  let tokenClientSecret = raw.tokenClientSecret;
  let tokenScope = raw.tokenScope;
  let tokenUsername = raw.tokenUsername;
  let tokenPassword = raw.tokenPassword;

  // Infer URL-encoded OIDC fields if tokenBody was saved as a form-urlencoded string
  if (typeof tokenBody === "string" && tokenBody.trim() && !tokenBody.trim().startsWith("{") && tokenBody.includes("=")) {
    try {
      const params = new URLSearchParams(tokenBody.trim());
      if (!tokenContentType) tokenContentType = "application/x-www-form-urlencoded";
      if (!tokenGrantType && params.get("grant_type")) tokenGrantType = params.get("grant_type") as any;
      if (!tokenClientId && params.get("client_id")) tokenClientId = params.get("client_id") || undefined;
      const bodySecret = params.get("client_secret");
      if (!tokenClientSecret && bodySecret && bodySecret !== "********") tokenClientSecret = bodySecret;
      if (!tokenScope && params.get("scope")) tokenScope = params.get("scope") || undefined;
      if (!tokenUsername && params.get("username")) tokenUsername = params.get("username") || undefined;
      const bodyPass = params.get("password");
      if (!tokenPassword && bodyPass && bodyPass !== "********") tokenPassword = bodyPass;
    } catch {}
  }

  const oauthProvider =
    type === "oauth"
      ? true
      : raw.oauthProvider !== undefined
        ? Boolean(raw.oauthProvider)
        : Boolean(authType === "oauth" && tokenUrl);

  const rawAuthLevel = String(raw.authLevel || raw.userLevel || "").trim().toLowerCase();
  const normalizedAuthLevel: SurrealAuthLevel | undefined =
    type === "surrealdb"
      ? rawAuthLevel === "database" || rawAuthLevel === "db"
        ? "database"
        : rawAuthLevel === "namespace" || rawAuthLevel === "ns"
          ? "namespace"
          : rawAuthLevel === "root"
            ? "root"
            : "auto"
      : undefined;

  const normalizedObj = {
    ...raw,
    id: rawId,
    type,
    authType: type === "oauth" ? "oauth" : authType,
    ...(normalizedAuthLevel ? { authLevel: normalizedAuthLevel } : {}),
    oauthProvider,
    oauthVerifiedAt: raw.oauthVerifiedAt || undefined,
    oauthLastError: raw.oauthLastError || undefined,
    tokenUrl,
    tokenMethod,
    tokenAuthScheme,
    tokenUsername,
    tokenPassword,
    tokenGrantType,
    tokenClientId,
    tokenClientSecret,
    tokenScope,
    tokenContentType,
    tokenBody,
    tokenHeaders,
    tokenPath,
    tokenHeaderName: raw.tokenHeaderName || "Authorization",
    tokenHeaderPrefix: raw.tokenHeaderPrefix !== undefined ? raw.tokenHeaderPrefix : "Bearer ",
    tokenMetadataKey: raw.tokenMetadataKey || "authorization",
    timeoutMs: raw.timeoutMs !== undefined ? Number(raw.timeoutMs) : undefined,
  };
  const sec = getCredentialSecuritySummary(normalizedObj, CONNECTION_SECRET_FIELDS);
  return {
    ...normalizedObj,
    secretStorage: raw.secretStorage || (sec.status === "openbao" ? "openbao" : "db"),
    credentialSecurity: sec.status,
    vaultFields: sec.vaultFields,
    encryptedFields: sec.encryptedFields,
    cleartextFields: sec.cleartextFields,
    key_version: raw.key_version || undefined,
    key_rotated_at: raw.key_rotated_at || undefined,
  };
}

export { isOAuthProvider } from "./stepCategories";

/**
 * Helper to fetch a CA cert content from DB by caId
 */
export async function getCaCertContent(caId?: string): Promise<string | undefined> {
  if (!caId || caId === "accept_all" || caId === "__accept_all__") return undefined;
  try {
    const { getDb } = await import("~/lib/db");
    const db = await getDb();
    const dbId = caId.includes(":") ? caId.split(":")[1] : caId;
    const certRecord = await db.select(new RecordId("ca_cert", dbId));
    const cert = Array.isArray(certRecord) ? certRecord[0] : certRecord;
    return cert?.content;
  } catch (err) {
    console.error("[CA] Failed to fetch CA cert content:", err);
    return undefined;
  }
}

function normalizeHttpEndpointUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  const firstSegment = trimmed.split("/")[0];
  if (
    !trimmed.startsWith("/") &&
    firstSegment.toLowerCase() !== "api" &&
    /^[a-zA-Z0-9._-]+(:\d+)?$/.test(firstSegment)
  ) {
    return `http://${trimmed}`;
  }
  const separator = trimmed.startsWith("/") ? "" : "/";
  const port = process.env.PORT || 3000;
  return `http://127.0.0.1:${port}${separator}${trimmed}`;
}

/**
 * Fetch OAuth / Pre-request token (supports both OIDC application/x-www-form-urlencoded and JSON bodies)
 */
export async function fetchPreRequestToken(rawConfig: {
  tokenUrl?: string;
  tokenMethod?: string;
  tokenAuthScheme?: string;
  tokenUsername?: string;
  tokenPassword?: string;
  tokenBearerToken?: string;
  tokenGrantType?: string;
  tokenClientId?: string;
  tokenClientSecret?: string;
  tokenScope?: string;
  tokenContentType?: string;
  tokenBody?: string;
  tokenHeaders?: string;
  tokenPath?: string;
  caId?: string;
  acceptInvalidCert?: boolean;
  timeoutMs?: number;
}): Promise<{ success: boolean; token?: string; response?: any; latencyMs?: number; error?: string }> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  const config = await resolveObjectSecrets(rawConfig);
  const {
    tokenUrl,
    tokenMethod = "POST",
    tokenAuthScheme = "none",
    tokenUsername,
    tokenPassword,
    tokenBearerToken,
    tokenGrantType,
    tokenClientId,
    tokenClientSecret,
    tokenScope,
    tokenContentType,
    tokenBody,
    tokenHeaders,
    tokenPath = "access_token",
    caId,
    acceptInvalidCert,
  } = config;

  if (!tokenUrl) {
    return { success: false, error: "Token endpoint URL is required for OAuth token retrieval." };
  }

  const startTime = Date.now();
  try {
    const headers: Record<string, string> = {};

    if (tokenHeaders) {
      try {
        const parsed = typeof tokenHeaders === "string" ? JSON.parse(tokenHeaders) : tokenHeaders;
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            headers[k] = String(v);
          }
        }
      } catch (e: any) {
        return { success: false, error: `Failed to parse custom token headers JSON: ${e.message}` };
      }
    }

    const existingContentTypeKey = Object.keys(headers).find((k) => k.toLowerCase() === "content-type");
    const existingContentType = existingContentTypeKey ? headers[existingContentTypeKey] : "";
    const trimmedBody = (tokenBody || "").trim();
    const looksLikeFormString = Boolean(
      trimmedBody &&
      trimmedBody !== "{}" &&
      !trimmedBody.startsWith("{") &&
      !trimmedBody.startsWith("[") &&
      trimmedBody.includes("=")
    );

    const isFormUrlEncoded = Boolean(
      tokenContentType === "application/x-www-form-urlencoded" ||
      existingContentType.toLowerCase().includes("application/x-www-form-urlencoded") ||
      (tokenGrantType && tokenGrantType !== "custom") ||
      tokenClientId ||
      looksLikeFormString
    );

    if (isFormUrlEncoded) {
      if (existingContentTypeKey && existingContentTypeKey !== "Content-Type") {
        delete headers[existingContentTypeKey];
      }
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (!existingContentTypeKey) {
      headers["Content-Type"] = "application/json";
    }

    const cleanSecret = (val?: string): string | undefined =>
      typeof val === "string" && val.length > 0 && val !== MASKED_SECRET_PLACEHOLDER
        ? val
        : undefined;
    const effClientSecret = cleanSecret(tokenClientSecret);
    const effTokenPassword = cleanSecret(tokenPassword);
    const effTokenBearer = cleanSecret(tokenBearerToken);
    const hasClientCreds = Boolean(tokenClientId || effClientSecret);

    if (tokenAuthScheme === "basic") {
      // RFC 6749 §2.3.1 (client_secret_basic): authenticate the OAuth client via Basic Auth
      // when client_id/client_secret are configured; fall back to tokenUsername/tokenPassword
      // only for legacy non-OIDC Basic-authenticated token endpoints.
      const basicUser = hasClientCreds ? (tokenClientId || "") : (tokenUsername || "");
      const basicPass = hasClientCreds ? (effClientSecret || "") : (effTokenPassword || "");
      if (basicUser || basicPass) {
        const auth = Buffer.from(`${basicUser}:${basicPass}`).toString("base64");
        headers["Authorization"] = `Basic ${auth}`;
      }
    } else if (tokenAuthScheme === "bearer" && effTokenBearer) {
      headers["Authorization"] = `Bearer ${effTokenBearer}`;
    }

    let finalBody: string | undefined = undefined;
    if (tokenMethod !== "GET") {
      if (isFormUrlEncoded) {
        const params = new URLSearchParams();
        // First parse existing body if any (ignoring masked placeholders)
        if (trimmedBody && trimmedBody !== "{}") {
          if (trimmedBody.startsWith("{")) {
            try {
              const parsedObj = JSON.parse(trimmedBody);
              if (parsedObj && typeof parsedObj === "object") {
                for (const [k, v] of Object.entries(parsedObj)) {
                  if (v !== undefined && v !== null && v !== "" && v !== MASKED_SECRET_PLACEHOLDER) {
                    params.set(k, String(v));
                  }
                }
              }
            } catch {}
          } else {
            const existingParams = new URLSearchParams(trimmedBody);
            existingParams.forEach((v, k) => {
              if (v !== MASKED_SECRET_PLACEHOLDER) params.set(k, v);
            });
          }
        }
        // Apply structured OIDC / FerrisKey fields if provided
        if (tokenGrantType && tokenGrantType !== "custom") {
          params.set("grant_type", tokenGrantType);
        }
        const usedBasicForClientAuth = Boolean(
          tokenAuthScheme === "basic" && tokenClientId && effClientSecret
        );
        if (usedBasicForClientAuth) {
          // RFC 6749 §2.3: avoid duplicating client credentials in the body when sent via Basic Auth header
          params.delete("client_id");
          params.delete("client_secret");
        } else {
          if (tokenClientId) {
            params.set("client_id", tokenClientId);
          }
          if (effClientSecret) {
            params.set("client_secret", effClientSecret);
          }
        }
        const usedBasicForUserCreds = tokenAuthScheme === "basic" && !hasClientCreds;
        if (!usedBasicForUserCreds && (!tokenGrantType || tokenGrantType === "password")) {
          if (tokenUsername) params.set("username", tokenUsername);
          if (effTokenPassword) params.set("password", effTokenPassword);
        }
        if (tokenScope) {
          params.set("scope", tokenScope);
        }
        finalBody = params.toString();
      } else {
        finalBody = tokenBody || undefined;
      }
    }

    const targetUrl = normalizeHttpEndpointUrl(tokenUrl);

    const fetchOptions: any = {
      method: tokenMethod || "POST",
      headers,
    };

    if (tokenMethod !== "GET" && finalBody !== undefined) {
      fetchOptions.body = finalBody;
    }

    if (caId || acceptInvalidCert) {
      const caCert = await getCaCertContent(caId);
      const isAcceptAll = Boolean(acceptInvalidCert || caId === "accept_all" || caId === "__accept_all__");
      if (caCert || isAcceptAll) {
        fetchOptions.tls = {
          ca: caCert,
          rejectUnauthorized: !isAcceptAll,
        };
      }
    }

    const effectiveTimeoutMs = Number(rawConfig.timeoutMs) > 0 ? Number(rawConfig.timeoutMs) : 15000;
    fetchOptions.signal = AbortSignal.timeout(effectiveTimeoutMs);

    const res = await fetch(targetUrl, fetchOptions);
    const latencyMs = Date.now() - startTime;

    let resData: any;
    const contentType = res.headers.get("content-type");
    if (contentType && contentType.includes("application/json")) {
      resData = await res.json();
    } else {
      const text = await res.text();
      try {
        resData = JSON.parse(text);
      } catch {
        resData = text;
      }
    }

    if (!res.ok) {
      const rawErrText = typeof resData === "object" ? JSON.stringify(resData) : String(resData);
      let hint = "";
      if (res.status === 401 && /\/realms\/[^/]+\/?$/i.test(targetUrl.split("?")[0])) {
        hint = ` Hint: '${targetUrl}' looks like an OIDC realm base URL — append '/protocol/openid-connect/token'.`;
      } else if (res.status === 400 && /update_password/i.test(rawErrText)) {
        hint = " Hint: The user's password in the IdP is still marked temporary (required action 'update_password'). Re-set the password with temporary=false or complete a browser sign-in once.";
      }
      return {
        success: false,
        latencyMs,
        response: resData,
        error: `Token endpoint returned HTTP ${res.status}: ${rawErrText}${hint}`,
      };
    }

    let token = get(resData, tokenPath);
    if (!token && resData && typeof resData === "object") {
      token = resData.access_token ?? resData.token ?? resData.id_token ?? get(resData, "data.access_token");
    }
    if (!token) {
      return {
        success: false,
        latencyMs,
        response: resData,
        error: `Token not found at JSON path '${tokenPath}'. Full response: ${JSON.stringify(resData)}`,
      };
    }

    return {
      success: true,
      token: String(token),
      response: resData,
      latencyMs,
    };
  } catch (err: any) {
    return {
      success: false,
      latencyMs: Date.now() - startTime,
      error: `Failed to fetch access token: ${err.message}`,
    };
  }
}

export interface JwtInspection {
  iss?: string;
  sub?: string;
  preferred_username?: string;
  azp?: string;
  aud?: string | string[];
  scope?: string;
  roles?: string[];
  client_roles?: Record<string, string[]>;
  groups?: string[];
  iat?: string;
  exp?: string;
  expired?: boolean;
  expiresInSeconds?: number;
}

export interface AuthTestResult {
  success: boolean;
  warning?: boolean;
  authTest: true;
  type: ConnectionType;
  authType?: string;
  status?: number;
  statusText?: string;
  latencyMs?: number;
  token?: string;
  tokenResult?: any;
  authDetails?: Record<string, any>;
  response?: any;
  message?: string;
  error?: string;
  oauthVerifiedAt?: string;
}

/**
 * Safely decodes non-secret claims from a 3-part JWT (header.payload.signature).
 * Returns null if the token is not a valid JWT or cannot be parsed.
 */
export function inspectJwtToken(token: string): JwtInspection | null {
  if (typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1]) return null;

  try {
    const payloadRaw = Buffer.from(parts[1], "base64url").toString("utf8");
    const claims = JSON.parse(payloadRaw);
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
      return null;
    }

    const result: JwtInspection = {};
    if (typeof claims.iss === "string") result.iss = claims.iss;
    if (typeof claims.sub === "string") result.sub = claims.sub;
    if (typeof claims.preferred_username === "string") {
      result.preferred_username = claims.preferred_username;
    }
    if (typeof claims.azp === "string") result.azp = claims.azp;
    if (typeof claims.aud === "string" || Array.isArray(claims.aud)) {
      result.aud = claims.aud;
    }
    if (typeof claims.scope === "string") result.scope = claims.scope;

    const topRoles = Array.isArray(claims.roles)
      ? claims.roles.filter((r: unknown): r is string => typeof r === "string")
      : [];
    const realmRoles = Array.isArray(claims.realm_access?.roles)
      ? claims.realm_access.roles.filter((r: unknown): r is string => typeof r === "string")
      : [];
    const mergedRoles = Array.from(new Set([...topRoles, ...realmRoles]));
    if (mergedRoles.length > 0) {
      result.roles = mergedRoles;
    }

    if (claims.resource_access && typeof claims.resource_access === "object" && !Array.isArray(claims.resource_access)) {
      const clientRoles: Record<string, string[]> = {};
      for (const [clientKey, entry] of Object.entries(claims.resource_access as Record<string, any>)) {
        if (Array.isArray(entry?.roles)) {
          const valid = entry.roles.filter((r: unknown): r is string => typeof r === "string");
          if (valid.length > 0) clientRoles[clientKey] = valid;
        }
      }
      if (Object.keys(clientRoles).length > 0) {
        result.client_roles = clientRoles;
      }
    }

    if (Array.isArray(claims.groups)) {
      const validGroups = claims.groups.filter((g: unknown): g is string => typeof g === "string");
      if (validGroups.length > 0) result.groups = validGroups;
    }

    if (typeof claims.iat === "number" && Number.isFinite(claims.iat)) {
      result.iat = new Date(claims.iat * 1000).toISOString();
    }
    if (typeof claims.exp === "number" && Number.isFinite(claims.exp)) {
      const expMs = claims.exp * 1000;
      const nowMs = Date.now();
      result.exp = new Date(expMs).toISOString();
      result.expired = expMs <= nowMs;
      result.expiresInSeconds = Math.round((expMs - nowMs) / 1000);
    }

    return result;
  } catch {
    return null;
  }
}

async function resolveHttpTlsOptions(caId?: string, acceptInvalidCert?: boolean) {
  if (!caId && !acceptInvalidCert) return undefined;
  const caCert = await getCaCertContent(caId);
  const isAcceptAll = Boolean(acceptInvalidCert || caId === "accept_all" || caId === "__accept_all__");
  if (!caCert && !isAcceptAll) return undefined;
  return {
    ca: caCert,
    rejectUnauthorized: !isAcceptAll,
  };
}

function parseJsonObjectField(
  raw: unknown,
  label: string
): { ok: true; data: Record<string, string> } | { ok: false; error: string } {
  if (!raw) return { ok: true, data: {} };
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `Invalid ${label}: expected a JSON object.` };
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = String(v);
    }
    return { ok: true, data: out };
  } catch (e: any) {
    return { ok: false, error: `Invalid ${label}: ${e.message}` };
  }
}

function extractS3XmlError(xmlText: string): string {
  const codeMatch = xmlText.match(/<Code>([\s\S]*?)<\/Code>/i);
  const msgMatch = xmlText.match(/<Message>([\s\S]*?)<\/Message>/i);
  const code = codeMatch?.[1]?.trim();
  const msg = msgMatch?.[1]?.trim();
  if (code || msg) {
    return `${code || "S3Error"}: ${msg || xmlText.slice(0, 300)}`;
  }
  return xmlText.slice(0, 300) || "Empty error response";
}

async function readHttpTestBody(res: Response): Promise<any> {
  const contentType = res.headers.get("content-type");
  if (contentType && contentType.includes("application/json")) {
    return await res.json();
  }
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 1000);
  }
}

/**
 * Test HTTP authentication only (OAuth token fetch, Basic, or Bearer).
 */
export async function testHttpAuth(rawConfig: any): Promise<AuthTestResult> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  let config: any;
  try {
    config = await resolveObjectSecrets(rawConfig);
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "http",
      error: err?.message || "Failed to resolve HTTP connection secrets.",
    };
  }

  const authType = config.authType || (config.tokenPath || config.tokenUrl ? "oauth" : "none");

  if (authType === "none") {
    return {
      success: false,
      authTest: true,
      type: "http",
      authType: "none",
      error: "No authentication configured (Auth Strategy is set to None). Select Basic, Bearer, or Pre-request OAuth to test authentication.",
    };
  }

  if (authType === "oauth") {
    if (!config.tokenUrl) {
      return {
        success: false,
        authTest: true,
        type: "http",
        authType: "oauth",
        error: "Token Endpoint URL is required to test Pre-request OAuth authentication.",
      };
    }

    const allowLegacyCredFallback = Boolean(
      config.type === "oauth" || (!config.tokenClientId && !config.tokenGrantType)
    );
    const tokenResult = await fetchPreRequestToken({
      tokenUrl: config.tokenUrl,
      tokenMethod: config.tokenMethod || config.method || "POST",
      tokenAuthScheme: config.tokenAuthScheme || config.authScheme,
      tokenUsername: config.tokenUsername ?? (allowLegacyCredFallback ? config.username : undefined),
      tokenPassword: config.tokenPassword ?? (allowLegacyCredFallback ? config.password : undefined),
      tokenBearerToken: config.tokenBearerToken ?? (allowLegacyCredFallback ? config.bearerToken : undefined),
      tokenGrantType: config.tokenGrantType,
      tokenClientId: config.tokenClientId,
      tokenClientSecret: config.tokenClientSecret,
      tokenScope: config.tokenScope,
      tokenContentType: config.tokenContentType,
      tokenBody: config.tokenBody ?? config.body,
      tokenHeaders: config.tokenHeaders ?? config.headers,
      tokenPath: config.tokenPath || "access_token",
      caId: config.caId,
      acceptInvalidCert: config.acceptInvalidCert,
    });

    if (!tokenResult.success) {
      return {
        success: false,
        authTest: true,
        type: "http",
        authType: "oauth",
        latencyMs: tokenResult.latencyMs,
        tokenResult,
        response: tokenResult.response,
        error: tokenResult.error || "Pre-request OAuth token retrieval failed.",
      };
    }

    const jwt = tokenResult.token ? inspectJwtToken(tokenResult.token) : null;
    return {
      success: true,
      authTest: true,
      type: "http",
      authType: "oauth",
      latencyMs: tokenResult.latencyMs,
      token: tokenResult.token,
      tokenResult,
      authDetails: {
        method: "OAuth / Pre-request Token",
        tokenUrl: config.tokenUrl,
        headerName: config.tokenHeaderName || "Authorization",
        headerPrefix: config.tokenHeaderPrefix !== undefined ? config.tokenHeaderPrefix : "Bearer ",
        tokenPath: config.tokenPath || "access_token",
        ...(jwt ? { jwt } : {}),
      },
      response: tokenResult.response,
      message: `OAuth authentication succeeded (${tokenResult.latencyMs ?? 0}ms). Access token retrieved from ${config.tokenUrl}.`,
    };
  }

  if (authType === "basic" && !config.username && !config.password) {
    return {
      success: false,
      authTest: true,
      type: "http",
      authType: "basic",
      error: "Basic authentication requires a Username or Password.",
    };
  }

  const rawBearer = typeof config.bearerToken === "string" ? config.bearerToken.trim() : "";
  const jwt = authType === "bearer" && rawBearer ? inspectJwtToken(rawBearer) : null;

  if (authType === "bearer" && !rawBearer) {
    return {
      success: false,
      authTest: true,
      type: "http",
      authType: "bearer",
      error: "Bearer Token is required to test Bearer authentication.",
    };
  }

  if (!config.url) {
    const expiredNote = jwt?.expired ? ` Note: Bearer token JWT expired at ${jwt.exp}.` : "";
    return {
      success: false,
      authTest: true,
      type: "http",
      authType,
      ...(jwt ? { authDetails: { method: "Bearer Token", jwt } } : {}),
      error: `Endpoint / Base URL is required to verify ${authType === "basic" ? "Basic" : "Bearer"} authentication against the server.${expiredNote}`,
    };
  }

  const parsedHeaders = parseJsonObjectField(config.headers, "custom headers JSON");
  if (!parsedHeaders.ok) {
    return {
      success: false,
      authTest: true,
      type: "http",
      authType,
      error: parsedHeaders.error,
    };
  }

  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    ...parsedHeaders.data,
  };

  if (authType === "basic") {
    const encoded = Buffer.from(`${config.username || ""}:${config.password || ""}`).toString("base64");
    headers["Authorization"] = `Basic ${encoded}`;
  } else {
    headers["Authorization"] = `Bearer ${rawBearer}`;
  }

  const startTime = Date.now();
  try {
    const tls = await resolveHttpTlsOptions(config.caId, config.acceptInvalidCert);
    const fetchOptions: any = {
      method: config.method || "GET",
      headers,
      signal: AbortSignal.timeout(10000),
      ...(tls ? { tls } : {}),
    };

    const res = await fetch(normalizeHttpEndpointUrl(config.url), fetchOptions);
    const latencyMs = Date.now() - startTime;
    const resData = await readHttpTestBody(res);
    const wwwAuthenticate = res.headers.get("www-authenticate") || undefined;

    const authDetails: Record<string, any> =
      authType === "basic"
        ? {
            method: "Basic Auth",
            username: config.username || "(empty)",
            status: res.status,
            ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
          }
        : {
            method: "Bearer Token",
            status: res.status,
            ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
            ...(jwt ? { jwt } : {}),
          };

    if (res.status === 401) {
      const expiredHint = authType === "bearer" && jwt?.expired ? ` Bearer token JWT expired at ${jwt.exp}.` : "";
      return {
        success: false,
        authTest: true,
        type: "http",
        authType,
        status: res.status,
        statusText: res.statusText,
        latencyMs,
        authDetails,
        response: resData,
        error: `Authentication failed (HTTP 401 Unauthorized)${wwwAuthenticate ? ` [${wwwAuthenticate}]` : ""}.${expiredHint}`,
      };
    }

    if (res.status === 403) {
      return {
        success: false,
        authTest: true,
        type: "http",
        authType,
        status: res.status,
        statusText: res.statusText,
        latencyMs,
        authDetails,
        response: resData,
        error: "Authentication rejected / insufficient permissions (HTTP 403 Forbidden).",
      };
    }

    if (res.ok) {
      return {
        success: true,
        authTest: true,
        type: "http",
        authType,
        status: res.status,
        statusText: res.statusText,
        latencyMs,
        authDetails,
        response: resData,
        message: `${authType === "basic" ? "Basic" : "Bearer"} authentication succeeded (HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}).`,
      };
    }

    return {
      success: false,
      authTest: true,
      type: "http",
      authType,
      status: res.status,
      statusText: res.statusText,
      latencyMs,
      authDetails,
      response: resData,
      error: `Server returned HTTP ${res.status} (${res.statusText || "Error"}); unable to confirm authentication. Check the endpoint URL and HTTP method.`,
    };
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "http",
      authType,
      latencyMs: Date.now() - startTime,
      ...(jwt ? { authDetails: { method: "Bearer Token", jwt } } : {}),
      error: `HTTP Auth Check Failed: ${err?.message || err}`,
    };
  }
}

type GrpcProbeOutcome =
  | { ok: true }
  | { ok: false; code?: number; message: string };

async function probeGrpcHealth(
  client: grpc.Client,
  metadata: grpc.Metadata,
  timeoutMs = 5000
): Promise<GrpcProbeOutcome> {
  return await new Promise<GrpcProbeOutcome>((resolve) => {
    client.makeUnaryRequest(
      "/grpc.health.v1.Health/Check",
      (b: Buffer) => b,
      (b: Buffer) => b,
      Buffer.alloc(0),
      metadata,
      { deadline: new Date(Date.now() + timeoutMs) },
      (err) => {
        if (!err) {
          resolve({ ok: true });
        } else {
          resolve({
            ok: false,
            code: err.code,
            message: err.details || err.message || "gRPC Health Check error",
          });
        }
      }
    );
  });
}

async function probeGrpcReflectionAuth(
  client: grpc.Client,
  version: "v1" | "v1alpha",
  metadata: grpc.Metadata,
  timeoutMs = 5000
): Promise<GrpcProbeOutcome> {
  return await new Promise<GrpcProbeOutcome>((resolve) => {
    let settled = false;
    const stream = client.makeBidiStreamRequest(
      `/grpc.reflection.${version}.ServerReflection/ServerReflectionInfo`,
      (b: Buffer) => b,
      (b: Buffer) => b,
      metadata,
      { deadline: new Date(Date.now() + timeoutMs) }
    );

    const finish = (outcome: GrpcProbeOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
      try {
        stream.cancel();
      } catch {}
    };

    stream.on("data", () => {
      finish({ ok: true });
    });
    stream.on("error", (err: any) => {
      finish({
        ok: false,
        code: err?.code,
        message: err?.details || err?.message || "gRPC Reflection probe error",
      });
    });
    stream.on("status", (st: grpc.StatusObject) => {
      if (st.code === grpc.status.OK) {
        finish({ ok: true });
      } else {
        finish({
          ok: false,
          code: st.code,
          message: st.details || "gRPC Reflection probe error",
        });
      }
    });
    stream.on("end", () => {
      // Wait for status event if no data arrived; safety fallback below
    });

    try {
      // Protobuf wire encoding for ServerReflectionRequest { list_services: "" } (field 7, wire type 2, len 0)
      stream.write(Buffer.from([0x3a, 0x00]));
      stream.end();
    } catch (err: any) {
      finish({ ok: false, message: err?.message || "Failed to write reflection probe" });
    }
  });
}

/**
 * Test gRPC authentication (Pre-request OAuth token fetch, or Basic/Bearer metadata probe).
 */
export async function testGrpcAuth(rawConfig: any): Promise<AuthTestResult> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  let config: any;
  try {
    config = await resolveObjectSecrets(rawConfig);
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "grpc",
      error: err?.message || "Failed to resolve gRPC connection secrets.",
    };
  }

  const authType = config.authType || "none";

  if (authType === "none") {
    return {
      success: false,
      authTest: true,
      type: "grpc",
      authType: "none",
      error: "No authentication configured (Auth Strategy is set to None). Select Basic, Bearer, or Pre-request OAuth to test authentication.",
    };
  }

  if (authType === "oauth") {
    if (!config.tokenUrl) {
      return {
        success: false,
        authTest: true,
        type: "grpc",
        authType: "oauth",
        error: "Token Endpoint URL is required to test Pre-request OAuth authentication.",
      };
    }

    const tokenResult = await fetchPreRequestToken({
      tokenUrl: config.tokenUrl,
      tokenMethod: config.tokenMethod || "POST",
      tokenAuthScheme: config.tokenAuthScheme,
      tokenUsername: config.tokenUsername,
      tokenPassword: config.tokenPassword,
      tokenBearerToken: config.tokenBearerToken,
      tokenGrantType: config.tokenGrantType,
      tokenClientId: config.tokenClientId,
      tokenClientSecret: config.tokenClientSecret,
      tokenScope: config.tokenScope,
      tokenContentType: config.tokenContentType,
      tokenBody: config.tokenBody,
      tokenHeaders: config.tokenHeaders,
      tokenPath: config.tokenPath || "access_token",
      caId: config.caId,
      acceptInvalidCert: config.acceptInvalidCert,
    });

    if (!tokenResult.success) {
      return {
        success: false,
        authTest: true,
        type: "grpc",
        authType: "oauth",
        latencyMs: tokenResult.latencyMs,
        tokenResult,
        response: tokenResult.response,
        error: tokenResult.error || "Pre-request OAuth token retrieval failed.",
      };
    }

    const jwt = tokenResult.token ? inspectJwtToken(tokenResult.token) : null;
    return {
      success: true,
      authTest: true,
      type: "grpc",
      authType: "oauth",
      latencyMs: tokenResult.latencyMs,
      token: tokenResult.token,
      tokenResult,
      authDetails: {
        method: "OAuth / Pre-request Token",
        metadataKey: config.tokenMetadataKey || "authorization",
        headerPrefix: config.tokenHeaderPrefix !== undefined ? config.tokenHeaderPrefix : "Bearer ",
        tokenUrl: config.tokenUrl,
        ...(jwt ? { jwt } : {}),
      },
      response: tokenResult.response,
      message: `OAuth authentication succeeded (${tokenResult.latencyMs ?? 0}ms). Access token retrieved from ${config.tokenUrl}.`,
    };
  }

  if (authType === "basic" && !config.username && !config.password) {
    return {
      success: false,
      authTest: true,
      type: "grpc",
      authType: "basic",
      error: "Basic authentication requires a Username or Password.",
    };
  }

  const rawBearer = typeof config.bearerToken === "string" ? config.bearerToken.trim() : "";
  const jwt = authType === "bearer" && rawBearer ? inspectJwtToken(rawBearer) : null;

  if (authType === "bearer" && !rawBearer) {
    return {
      success: false,
      authTest: true,
      type: "grpc",
      authType: "bearer",
      error: "Bearer Token is required to test Bearer authentication.",
    };
  }

  if (!config.serverAddress) {
    return {
      success: false,
      authTest: true,
      type: "grpc",
      authType,
      ...(jwt ? { authDetails: { method: "Bearer Token", jwt } } : {}),
      error: "gRPC Server address (host:port) is required to test gRPC authentication.",
    };
  }

  const parsedMeta = parseJsonObjectField(config.metadata, "gRPC metadata JSON");
  if (!parsedMeta.ok) {
    return {
      success: false,
      authTest: true,
      type: "grpc",
      authType,
      error: parsedMeta.error,
    };
  }

  const grpcMeta = new grpc.Metadata();
  for (const [k, v] of Object.entries(parsedMeta.data)) {
    if (k.trim()) grpcMeta.set(k.trim().toLowerCase(), v);
  }
  const authLabel = authType === "basic" ? "Basic Auth" : "Bearer Token";
  const authValue =
    authType === "basic"
      ? `Basic ${Buffer.from(`${config.username || ""}:${config.password || ""}`).toString("base64")}`
      : `Bearer ${rawBearer}`;
  grpcMeta.set("authorization", authValue);

  const baseAuthDetails: Record<string, any> = {
    method: authLabel,
    serverAddress: config.serverAddress,
    ...(authType === "basic" ? { username: config.username || "(empty)" } : {}),
    ...(jwt ? { jwt } : {}),
  };

  const startTime = Date.now();
  let client: grpc.Client | null = null;
  try {
    let caCert: string | undefined;
    if (config.caId) {
      caCert = await getCaCertContent(config.caId);
    }
    const isAcceptAll = Boolean(
      config.acceptInvalidCert || config.caId === "accept_all" || config.caId === "__accept_all__"
    );
    const credentials = config.useTls
      ? grpc.credentials.createSsl(
          caCert ? Buffer.from(caCert) : null,
          undefined,
          undefined,
          isAcceptAll ? { rejectUnauthorized: false, checkServerIdentity: () => undefined } : undefined
        )
      : grpc.credentials.createInsecure();

    client = new grpc.Client(config.serverAddress, credentials);

    const isAuthRejected = (code?: number) =>
      code === grpc.status.UNAUTHENTICATED || code === grpc.status.PERMISSION_DENIED;
    const authCodeName = (code?: number) =>
      code === grpc.status.UNAUTHENTICATED ? "UNAUTHENTICATED" : "PERMISSION_DENIED";

    const healthOutcome = await probeGrpcHealth(client, grpcMeta, 5000);
    if (healthOutcome.ok) {
      return {
        success: true,
        authTest: true,
        type: "grpc",
        authType,
        latencyMs: Date.now() - startTime,
        authDetails: { ...baseAuthDetails, probe: "grpc.health.v1.Health/Check" },
        message: `gRPC ${authLabel} authentication succeeded (verified via gRPC Health Check).`,
      };
    }

    if (isAuthRejected(healthOutcome.code)) {
      return {
        success: false,
        authTest: true,
        type: "grpc",
        authType,
        latencyMs: Date.now() - startTime,
        authDetails: { ...baseAuthDetails, probe: "grpc.health.v1.Health/Check" },
        error: `gRPC authentication failed (${authCodeName(healthOutcome.code)}): ${healthOutcome.message}`,
      };
    }

    if (healthOutcome.code !== grpc.status.UNIMPLEMENTED) {
      return {
        success: false,
        authTest: true,
        type: "grpc",
        authType,
        latencyMs: Date.now() - startTime,
        authDetails: { ...baseAuthDetails, probe: "grpc.health.v1.Health/Check" },
        error: `gRPC probe error: ${healthOutcome.message}`,
      };
    }

    for (const version of ["v1", "v1alpha"] as const) {
      const reflOutcome = await probeGrpcReflectionAuth(client, version, grpcMeta, 5000);
      if (reflOutcome.ok) {
        return {
          success: true,
          authTest: true,
          type: "grpc",
          authType,
          latencyMs: Date.now() - startTime,
          authDetails: { ...baseAuthDetails, probe: `grpc.reflection.${version}.ServerReflection` },
          message: `gRPC ${authLabel} authentication succeeded (verified via Server Reflection ${version}).`,
        };
      }
      if (isAuthRejected(reflOutcome.code)) {
        return {
          success: false,
          authTest: true,
          type: "grpc",
          authType,
          latencyMs: Date.now() - startTime,
          authDetails: { ...baseAuthDetails, probe: `grpc.reflection.${version}.ServerReflection` },
          error: `gRPC authentication failed (${authCodeName(reflOutcome.code)}): ${reflOutcome.message}`,
        };
      }
      if (reflOutcome.code !== grpc.status.UNIMPLEMENTED) {
        return {
          success: false,
          authTest: true,
          type: "grpc",
          authType,
          latencyMs: Date.now() - startTime,
          authDetails: { ...baseAuthDetails, probe: `grpc.reflection.${version}.ServerReflection` },
          error: `gRPC probe error: ${reflOutcome.message}`,
        };
      }
    }

    const latencyMs = Date.now() - startTime;
    if (authType === "bearer" && jwt?.expired) {
      return {
        success: false,
        authTest: true,
        type: "grpc",
        authType,
        latencyMs,
        authDetails: { ...baseAuthDetails, probe: "UNIMPLEMENTED" },
        error: `Bearer token JWT expired at ${jwt.exp} (standard Health & Reflection probes returned UNIMPLEMENTED).`,
      };
    }

    return {
      success: true,
      warning: true,
      authTest: true,
      type: "grpc",
      authType,
      latencyMs,
      authDetails: { ...baseAuthDetails, probe: "UNIMPLEMENTED" },
      message: `Connected to gRPC server at ${config.serverAddress} and transmitted ${authLabel} authorization metadata without UNAUTHENTICATED/PERMISSION_DENIED rejection (standard Health & Reflection probes returned UNIMPLEMENTED).`,
    };
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "grpc",
      authType,
      latencyMs: Date.now() - startTime,
      authDetails: baseAuthDetails,
      error: `gRPC Auth Check Failed: ${err?.message || err}`,
    };
  } finally {
    try {
      client?.close();
    } catch {}
  }
}

/**
 * Test SurrealDB authentication across configured user scopes.
 */
export async function testSurrealDbAuth(rawConfig: any): Promise<AuthTestResult> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  const { buildSurrealAuthAttempts, normalizeSurrealAuthLevel } = await import("~/lib/db");
  let config: any;
  try {
    config = await resolveObjectSecrets(rawConfig);
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "surrealdb",
      error: err?.message || "Failed to resolve SurrealDB connection secrets.",
    };
  }

  const { url, username, password, namespace, database } = config;
  const authLevel = normalizeSurrealAuthLevel(config.authLevel || config.userLevel);
  const timeoutMs = Number(config.timeoutMs || config.timeout || 5000);

  if (!url) {
    return {
      success: false,
      authTest: true,
      type: "surrealdb",
      authType: "surrealdb",
      error: "SurrealDB endpoint URL is required.",
    };
  }

  if (!username && !password) {
    return {
      success: false,
      authTest: true,
      type: "surrealdb",
      authType: "none",
      error: "No SurrealDB credentials configured. Enter a username and password to test authentication.",
    };
  }

  const effectiveUser = username || "root";
  const startTime = Date.now();
  const authAttempts = buildSurrealAuthAttempts(
    effectiveUser,
    password || "",
    namespace,
    database,
    authLevel
  );

  const tryConnect = async (auth: Record<string, string>) => {
    const s = new Surreal();
    let timer: any;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          Promise.resolve(s.close()).catch(() => {});
        } catch {}
        reject(new Error(`Connection to SurrealDB at ${url} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
    });

    const versionCheck = process.env.SURREALDB_VERSION_CHECK === "false" ? false : true;

    try {
      await Promise.race([
        (async () => {
          await s.connect(url, { authentication: auth as any, versionCheck });
          if (namespace) {
            await s.use({ namespace, database: database || undefined });
          }
          await s.query("RETURN true;");
        })(),
        timeoutPromise,
      ]);
      return s;
    } catch (err) {
      try {
        Promise.resolve(s.close()).catch(() => {});
      } catch {}
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  const attemptedScopes: Array<{ scope: string; ok: boolean; error?: string }> = [];
  let lastError: any;
  let transportError: string | null = null;

  for (const auth of authAttempts) {
    const scope = auth.database ? "database" : auth.namespace ? "namespace" : "root";
    try {
      const client = await tryConnect(auth);
      try {
        Promise.resolve(client.close()).catch(() => {});
      } catch {}
      attemptedScopes.push({ scope, ok: true });
      const latencyMs = Date.now() - startTime;

      return {
        success: true,
        authTest: true,
        type: "surrealdb",
        authType: "surrealdb",
        latencyMs,
        authDetails: {
          method: "SurrealDB Signin",
          username: effectiveUser,
          requestedScope: authLevel,
          authenticatedScope: scope,
          ...(namespace ? { namespace } : {}),
          ...(database ? { database } : {}),
          attemptedScopes,
        },
        message: `SurrealDB authentication succeeded for user '${effectiveUser}' (scope: ${scope.toUpperCase()}${namespace ? `, NS: ${namespace}` : ""}${database ? `, DB: ${database}` : ""}).`,
      };
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      attemptedScopes.push({ scope, ok: false, error: errMsg });
      lastError = err;
      const lower = errMsg.toLowerCase();
      if (
        lower.includes("timed out") ||
        lower.includes("econnrefused") ||
        lower.includes("enotfound") ||
        lower.includes("websocket") ||
        lower.includes("unable to connect")
      ) {
        transportError = errMsg;
        break;
      }
    }
  }

  return {
    success: false,
    authTest: true,
    type: "surrealdb",
    authType: "surrealdb",
    latencyMs: Date.now() - startTime,
    authDetails: {
      method: "SurrealDB Signin",
      username: effectiveUser,
      requestedScope: authLevel,
      ...(namespace ? { namespace } : {}),
      ...(database ? { database } : {}),
      attemptedScopes,
    },
    error: transportError
      ? `Unable to reach SurrealDB at ${url} to verify credentials: ${transportError}`
      : `SurrealDB authentication failed for user '${effectiveUser}': ${lastError?.message || lastError}`,
  };
}

/**
 * Test S3 SigV4 authentication.
 */
export async function testS3Auth(rawConfig: any): Promise<AuthTestResult> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  let config: any;
  try {
    config = await resolveObjectSecrets(rawConfig);
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "s3",
      authType: "sigv4",
      error: err?.message || "Failed to resolve S3 connection secrets.",
    };
  }

  const accessKeyId = typeof config.accessKeyId === "string" ? config.accessKeyId.trim() : "";
  const secretAccessKey = typeof config.secretAccessKey === "string" ? config.secretAccessKey.trim() : "";
  const sessionToken = typeof config.sessionToken === "string" ? config.sessionToken.trim() : "";

  if (!accessKeyId || !secretAccessKey) {
    return {
      success: false,
      authTest: true,
      type: "s3",
      authType: "sigv4",
      error: "S3 SigV4 authentication requires both Access Key ID and Secret Access Key.",
    };
  }

  let rawEndpoint = (config.endpoint || config.url || "https://s3.amazonaws.com").trim();
  if (rawEndpoint && !rawEndpoint.startsWith("http://") && !rawEndpoint.startsWith("https://")) {
    rawEndpoint = `https://${rawEndpoint}`;
  }
  const region = (config.region || "us-east-1").trim() || "us-east-1";
  const bucket = (config.bucket || "").trim().replace(/^s3:\/\//i, "").replace(/\/+$/, "");
  const acceptInvalidCert = Boolean(
    config.acceptInvalidCert || config.caId === "accept_all" || config.caId === "__accept_all__"
  );

  let caCert: string | undefined;
  if (config.caId) {
    caCert = await getCaCertContent(config.caId);
  }

  const baseAuthDetails: Record<string, any> = {
    method: "AWS SigV4",
    accessKeyId,
    region,
    ...(bucket ? { bucket } : {}),
    hasSessionToken: Boolean(sessionToken),
  };

  if (bucket) {
    const res = await listS3Objects({
      endpoint: rawEndpoint,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
      sessionToken: sessionToken || undefined,
      prefix: config.prefix,
      forcePathStyle: config.forcePathStyle !== undefined ? Boolean(config.forcePathStyle) : true,
      caCert,
      acceptInvalidCert,
      maxKeys: 1,
    });

    if (!res.success) {
      return {
        success: false,
        authTest: true,
        type: "s3",
        authType: "sigv4",
        latencyMs: res.latencyMs,
        authDetails: baseAuthDetails,
        error: res.error || "S3 SigV4 authentication failed.",
      };
    }

    return {
      success: true,
      authTest: true,
      type: "s3",
      authType: "sigv4",
      latencyMs: res.latencyMs,
      authDetails: baseAuthDetails,
      message: `S3 SigV4 authentication succeeded for bucket s3://${bucket} (${res.latencyMs}ms).`,
    };
  }

  const startTime = Date.now();
  try {
    const targetUrl = new URL("/", rawEndpoint);
    const signedHeaders = signS3RequestV4({
      method: "GET",
      url: targetUrl,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken: sessionToken || undefined,
    });

    const fetchOptions: any = {
      method: "GET",
      headers: {
        Accept: "application/xml, text/xml, */*",
        ...signedHeaders,
      },
      signal: AbortSignal.timeout(10000),
    };
    if (caCert || acceptInvalidCert) {
      fetchOptions.tls = {
        ca: caCert,
        rejectUnauthorized: !acceptInvalidCert,
      };
    }

    const res = await fetch(targetUrl.toString(), fetchOptions);
    const latencyMs = Date.now() - startTime;
    const xmlText = await res.text();

    if (!res.ok) {
      const detail = extractS3XmlError(xmlText);
      return {
        success: false,
        authTest: true,
        type: "s3",
        authType: "sigv4",
        status: res.status,
        statusText: res.statusText,
        latencyMs,
        authDetails: { ...baseAuthDetails, status: res.status },
        error: `S3 SigV4 authentication failed (HTTP ${res.status}): ${detail}`,
      };
    }

    return {
      success: true,
      authTest: true,
      type: "s3",
      authType: "sigv4",
      status: res.status,
      statusText: res.statusText,
      latencyMs,
      authDetails: { ...baseAuthDetails, status: res.status },
      message: `S3 SigV4 authentication succeeded against ${rawEndpoint} (HTTP ${res.status}, ${latencyMs}ms).`,
    };
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "s3",
      authType: "sigv4",
      latencyMs: Date.now() - startTime,
      authDetails: baseAuthDetails,
      error: `S3 SigV4 Request Failed: ${err?.message || err}`,
    };
  }
}

/**
 * Test standalone Auth Connection (type: "oauth").
 * Gracefully identifies template Auth Connections whose credentials were left empty
 * to be filled via workflow variables / dashboard forms.
 */
export async function testOAuthAuth(rawConfig: any): Promise<AuthTestResult> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  let config: any;
  try {
    config = await resolveObjectSecrets(rawConfig);
  } catch (err: any) {
    return {
      success: false,
      authTest: true,
      type: "oauth",
      authType: "oauth",
      error: err?.message || "Failed to resolve Auth Connection secrets.",
    };
  }

  const tokenUrl = (config.tokenUrl || config.url || "").trim();
  if (!tokenUrl) {
    return {
      success: false,
      authTest: true,
      type: "oauth",
      authType: "oauth",
      error: "Token Endpoint URL is required to test this Auth Connection.",
    };
  }

  const grantType = config.tokenGrantType || "password";
  const bodyStr = typeof config.tokenBody === "string" ? config.tokenBody.trim() : "";
  const bodyParams =
    bodyStr && !bodyStr.startsWith("{") && bodyStr.includes("=")
      ? new URLSearchParams(bodyStr)
      : null;
  const effUser = (config.tokenUsername || bodyParams?.get("username") || "").trim();
  const effPass = (config.tokenPassword || bodyParams?.get("password") || "").trim();
  const effClientId = (config.tokenClientId || bodyParams?.get("client_id") || "").trim();
  const effClientSecret = (config.tokenClientSecret || bodyParams?.get("client_secret") || "").trim();

  if (
    config.tokenContentType !== "application/json" &&
    grantType === "password" &&
    (!effUser || !effPass)
  ) {
    const missing = [!effUser ? "username" : null, !effPass ? "password" : null].filter(Boolean).join(" and ");
    return {
      success: false,
      warning: true,
      authTest: true,
      type: "oauth",
      authType: "oauth",
      authDetails: {
        method: "Auth Connection (Template Mode)",
        tokenUrl,
        grantType,
        ...(effClientId ? { clientId: effClientId } : {}),
        templateMode: true,
      },
      error: `Missing ${missing} on this Auth Connection. If you intentionally left credentials empty as a reusable login template, fill them with {{ variables }} in a Workflow Authentication step (or enter test credentials above to verify login now).`,
    };
  }

  if (
    config.tokenContentType !== "application/json" &&
    grantType === "client_credentials" &&
    (!effClientId || !effClientSecret)
  ) {
    const missing = [!effClientId ? "client_id" : null, !effClientSecret ? "client_secret" : null]
      .filter(Boolean)
      .join(" and ");
    return {
      success: false,
      warning: true,
      authTest: true,
      type: "oauth",
      authType: "oauth",
      authDetails: {
        method: "Auth Connection (Template Mode)",
        tokenUrl,
        grantType,
        ...(effClientId ? { clientId: effClientId } : {}),
        templateMode: true,
      },
      error: `Missing ${missing} on this Auth Connection. If you intentionally left credentials empty as a reusable template, fill them with {{ variables }} in a Workflow Authentication step.`,
    };
  }

  const tokenResult = await fetchPreRequestToken({
    tokenUrl,
    tokenMethod: config.tokenMethod || "POST",
    tokenAuthScheme: config.tokenAuthScheme || "none",
    tokenUsername: config.tokenUsername,
    tokenPassword: config.tokenPassword,
    tokenBearerToken: config.tokenBearerToken,
    tokenGrantType: config.tokenGrantType,
    tokenClientId: config.tokenClientId,
    tokenClientSecret: config.tokenClientSecret,
    tokenScope: config.tokenScope,
    tokenContentType: config.tokenContentType,
    tokenBody: config.tokenBody,
    tokenHeaders: config.tokenHeaders,
    tokenPath: config.tokenPath || "access_token",
    caId: config.caId,
    acceptInvalidCert: config.acceptInvalidCert,
  });

  if (!tokenResult.success) {
    return {
      success: false,
      authTest: true,
      type: "oauth",
      authType: "oauth",
      latencyMs: tokenResult.latencyMs,
      tokenResult,
      response: tokenResult.response,
      error: tokenResult.error || "OAuth token retrieval failed.",
    };
  }

  const jwt = tokenResult.token ? inspectJwtToken(tokenResult.token) : null;
  return {
    success: true,
    authTest: true,
    type: "oauth",
    authType: "oauth",
    latencyMs: tokenResult.latencyMs,
    token: tokenResult.token,
    tokenResult,
    authDetails: {
      method: "Auth Connection (OAuth2 / OIDC)",
      tokenUrl,
      headerName: config.tokenHeaderName || "Authorization",
      headerPrefix: config.tokenHeaderPrefix !== undefined ? config.tokenHeaderPrefix : "Bearer ",
      metadataKey: config.tokenMetadataKey || "authorization",
      tokenPath: config.tokenPath || "access_token",
      ...(jwt ? { jwt } : {}),
    },
    response: tokenResult.response,
    message: `Auth Connection login succeeded (${tokenResult.latencyMs ?? 0}ms). Access token retrieved from ${tokenUrl}.`,
  };
}

/**
 * Dispatcher for testing authentication across all connection protocols.
 */
export async function testConnectionAuth(rawConfig: any): Promise<AuthTestResult> {
  const normalized = normalizeConnection(rawConfig);
  if (normalized.type === "oauth") {
    return testOAuthAuth(normalized);
  }
  if (normalized.type === "grpc") {
    return testGrpcAuth(normalized);
  }
  if (normalized.type === "surrealdb") {
    return testSurrealDbAuth(normalized);
  }
  if (normalized.type === "s3") {
    return testS3Auth(normalized);
  }
  return testHttpAuth(normalized);
}

/**
 * Test HTTP Connection
 */
export async function testHttpConnection(rawConfig: any): Promise<any> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  const config = await resolveObjectSecrets(rawConfig);
  let tokenResult: any = null;
  let authToken: string | undefined = undefined;

  const authType = config.authType || (config.tokenPath || config.tokenUrl ? "oauth" : "none");

  // 1. Fetch token if OAuth pre-request is configured
  if (authType === "oauth") {
    const allowLegacyCredFallback = Boolean(
      config.type === "oauth" || (!config.tokenClientId && !config.tokenGrantType)
    );
    tokenResult = await fetchPreRequestToken({
      tokenUrl: config.tokenUrl || config.url,
      tokenMethod: config.tokenMethod || config.method || "POST",
      tokenAuthScheme: config.tokenAuthScheme || config.authScheme,
      tokenUsername: config.tokenUsername || (allowLegacyCredFallback ? config.username : undefined),
      tokenPassword: config.tokenPassword || (allowLegacyCredFallback ? config.password : undefined),
      tokenBearerToken: config.tokenBearerToken || (allowLegacyCredFallback ? config.bearerToken : undefined),
      tokenGrantType: config.tokenGrantType,
      tokenClientId: config.tokenClientId,
      tokenClientSecret: config.tokenClientSecret,
      tokenScope: config.tokenScope,
      tokenContentType: config.tokenContentType,
      tokenBody: config.tokenBody || config.body,
      tokenHeaders: config.tokenHeaders || config.headers,
      tokenPath: config.tokenPath || "access_token",
      caId: config.caId,
      acceptInvalidCert: config.acceptInvalidCert,
    });

    if (!tokenResult.success) {
      return {
        success: false,
        type: "http",
        tokenResult,
        error: `Pre-request token fetch failed: ${tokenResult.error}`,
      };
    }
    authToken = tokenResult.token;
  }

  // If there's no separate target URL or if this is just testing the token retrieval
  const targetUrl = config.url;
  if (!targetUrl || targetUrl === config.tokenUrl) {
    return {
      success: true,
      type: "http",
      latencyMs: tokenResult?.latencyMs,
      tokenResult,
      token: authToken,
      response: tokenResult?.response,
      message: "Pre-request access_token fetched successfully.",
    };
  }

  // 2. Perform test HTTP call to target URL
  const startTime = Date.now();
  try {
    const headers: Record<string, string> = {
      "Accept": "application/json, text/plain, */*",
    };

    if (config.headers) {
      try {
        const parsed = typeof config.headers === "string" ? JSON.parse(config.headers) : config.headers;
        Object.assign(headers, parsed);
      } catch (e: any) {
        return {
          success: false,
          type: "http",
          tokenResult,
          error: `Invalid custom headers JSON: ${e.message}`,
        };
      }
    }

    if (authType === "basic" && (config.username || config.password)) {
      const auth = Buffer.from(`${config.username || ""}:${config.password || ""}`).toString("base64");
      headers["Authorization"] = `Basic ${auth}`;
    } else if (authType === "bearer" && config.bearerToken) {
      headers["Authorization"] = `Bearer ${config.bearerToken}`;
    } else if (authType === "oauth" && authToken) {
      const headerName = config.tokenHeaderName || "Authorization";
      const prefix = config.tokenHeaderPrefix !== undefined ? config.tokenHeaderPrefix : "Bearer ";
      headers[headerName] = `${prefix}${authToken}`;
    }

    const resolvedUrl = normalizeHttpEndpointUrl(targetUrl);

    const fetchOptions: any = {
      method: config.method || "GET",
      headers,
    };

    if (config.caId) {
      const caCert = await getCaCertContent(config.caId);
      const isAcceptAll = config.caId === "accept_all" || config.caId === "__accept_all__";
      if (caCert || isAcceptAll) {
        fetchOptions.tls = {
          ca: caCert,
          rejectUnauthorized: !isAcceptAll,
        };
      }
    }

    const res = await fetch(resolvedUrl, fetchOptions);
    const latencyMs = Date.now() - startTime;

    let resData: any;
    const contentType = res.headers.get("content-type");
    if (contentType && contentType.includes("application/json")) {
      resData = await res.json();
    } else {
      const text = await res.text();
      try {
        resData = JSON.parse(text);
      } catch {
        resData = text.slice(0, 1000);
      }
    }

    const resHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });

    return {
      success: res.ok,
      type: "http",
      status: res.status,
      statusText: res.statusText,
      latencyMs,
      tokenResult,
      token: authToken,
      response: resData,
      headers: resHeaders,
      error: !res.ok ? `HTTP ${res.status}: ${typeof resData === "object" ? JSON.stringify(resData) : resData}` : undefined,
    };
  } catch (err: any) {
    return {
      success: false,
      type: "http",
      latencyMs: Date.now() - startTime,
      tokenResult,
      token: authToken,
      error: `HTTP Request Failed: ${err.message}`,
    };
  }
}

/**
 * Test gRPC Connection
 */
export async function testGrpcConnection(rawConfig: any): Promise<any> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  const config = await resolveObjectSecrets(rawConfig);
  const { serverAddress, useTls, caId, acceptInvalidCert, metadata, authType } = config;

  if (!serverAddress) {
    return { success: false, type: "grpc", error: "gRPC Server address (host:port) is required." };
  }

  let tokenResult: any = null;
  let authToken: string | undefined = undefined;

  // 1. Fetch pre-request token if configured
  if (authType === "oauth") {
    tokenResult = await fetchPreRequestToken({
      tokenUrl: config.tokenUrl,
      tokenMethod: config.tokenMethod,
      tokenAuthScheme: config.tokenAuthScheme,
      tokenUsername: config.tokenUsername,
      tokenPassword: config.tokenPassword,
      tokenBearerToken: config.tokenBearerToken,
      tokenGrantType: config.tokenGrantType,
      tokenClientId: config.tokenClientId,
      tokenClientSecret: config.tokenClientSecret,
      tokenScope: config.tokenScope,
      tokenContentType: config.tokenContentType,
      tokenBody: config.tokenBody,
      tokenHeaders: config.tokenHeaders,
      tokenPath: config.tokenPath || "access_token",
      caId: config.caId,
      acceptInvalidCert: config.acceptInvalidCert,
    });

    if (!tokenResult.success) {
      return {
        success: false,
        type: "grpc",
        tokenResult,
        error: `Pre-request token fetch failed: ${tokenResult.error}`,
      };
    }
    authToken = tokenResult.token;
  } else if (authType === "basic" && (config.username || config.password)) {
    authToken = `Basic ${Buffer.from(`${config.username || ""}:${config.password || ""}`).toString("base64")}`;
  } else if (authType === "bearer" && config.bearerToken) {
    authToken = `Bearer ${config.bearerToken}`;
  }

  const startTime = Date.now();
  try {
    let caCert: string | undefined = undefined;
    if (caId) {
      caCert = await getCaCertContent(caId);
    }

    const credentials = useTls
      ? grpc.credentials.createSsl(
          caCert ? Buffer.from(caCert) : null,
          undefined,
          undefined,
          acceptInvalidCert || caId === "accept_all" ? { rejectUnauthorized: false, checkServerIdentity: () => undefined } : undefined,
        )
      : grpc.credentials.createInsecure();

    const client = new grpc.Client(serverAddress, credentials);

    // Wait for channel connectivity state
    const deadline = new Date(Date.now() + 5000); // 5 seconds connection deadline

    const connected = await new Promise<boolean>((resolve) => {
      client.waitForReady(deadline, (err) => {
        if (err) {
          resolve(false);
        } else {
          resolve(true);
        }
      });
    });

    const latencyMs = Date.now() - startTime;
    client.close();

    if (!connected) {
      return {
        success: false,
        type: "grpc",
        serverAddress,
        latencyMs,
        tokenResult,
        token: authToken,
        error: `Failed to establish connection to gRPC server at ${serverAddress} within 5s timeout.`,
      };
    }

    return {
      success: true,
      type: "grpc",
      serverAddress,
      useTls: !!useTls,
      latencyMs,
      tokenResult,
      token: authToken,
      message: `Successfully connected to gRPC server at ${serverAddress}${useTls ? " (TLS)" : " (Insecure)"}.`,
    };
  } catch (err: any) {
    return {
      success: false,
      type: "grpc",
      serverAddress,
      latencyMs: Date.now() - startTime,
      tokenResult,
      error: `gRPC Connection Error: ${err.message}`,
    };
  }
}

/**
 * Test SurrealDB Connection
 */
export async function testSurrealDbConnection(rawConfig: any): Promise<any> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  const { buildSurrealAuthAttempts, normalizeSurrealAuthLevel } = await import("~/lib/db");
  const config = await resolveObjectSecrets(rawConfig);
  const { url, username, password, namespace, database } = config;
  const authLevel = normalizeSurrealAuthLevel(config.authLevel || config.userLevel);
  const timeoutMs = Number(config.timeoutMs || config.timeout || 5000);

  if (!url) {
    return { success: false, type: "surrealdb", error: "SurrealDB endpoint URL is required." };
  }

  const startTime = Date.now();

  const tryConnect = async (auth?: any) => {
    const s = new Surreal();
    let timer: any;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          Promise.resolve(s.close()).catch(() => {});
        } catch {}
        reject(new Error(`Connection to SurrealDB at ${url} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
    });

    const versionCheck = process.env.SURREALDB_VERSION_CHECK === "false" ? false : true;

    try {
      await Promise.race([
        (async () => {
          if (auth) {
            await s.connect(url, { authentication: auth, versionCheck });
          } else {
            await s.connect(url, { versionCheck });
          }
          if (namespace) {
            await s.use({ namespace, database: database || undefined });
          }
          // Run lightweight ping query that works for all user roles (VIEWER/EDITOR/OWNER)
          await s.query("RETURN true;");
        })(),
        timeoutPromise,
      ]);
      return { client: s };
    } catch (err) {
      try {
        Promise.resolve(s.close()).catch(() => {});
      } catch {}
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  const authAttempts: Array<any> =
    username || password
      ? buildSurrealAuthAttempts(username || "root", password || "", namespace, database, authLevel)
      : [undefined];

  let lastError: any;
  for (const auth of authAttempts) {
    try {
      const { client } = await tryConnect(auth);
      const latencyMs = Date.now() - startTime;
      let serverVersion: string | undefined;
      try {
        const v = await client.version();
        serverVersion = v?.version;
      } catch {}
      let infoResult: any = null;
      try {
        infoResult = await client.query("INFO FOR DB;");
      } catch {}
      try {
        Promise.resolve(client.close()).catch(() => {});
      } catch {}

      const matchedScope = !auth
        ? "unauthenticated"
        : auth.database
          ? "database"
          : auth.namespace
            ? "namespace"
            : "root";

      return {
        success: true,
        type: "surrealdb",
        url,
        namespace: namespace || "default",
        database: database || "default",
        authLevel: matchedScope,
        version: serverVersion,
        latencyMs,
        info: infoResult,
        message: `Successfully connected to SurrealDB at ${url} (NS: ${namespace || "default"}, DB: ${database || "default"}, User Scope: ${matchedScope.toUpperCase()}${serverVersion ? `, Version: ${serverVersion}` : ""}).`,
      };
    } catch (err: any) {
      lastError = err;
    }
  }

  return {
    success: false,
    type: "surrealdb",
    url,
    latencyMs: Date.now() - startTime,
    error: `SurrealDB Connection Failed: ${lastError?.message || lastError}`,
  };
}

/**
 * Test S3 Connection
 */
export async function testS3Connection(rawConfig: any): Promise<any> {
  const { resolveObjectSecrets } = await import("~/lib/openbao");
  const config = await resolveObjectSecrets(rawConfig);
  const endpoint = config.endpoint || config.url || "https://s3.amazonaws.com";
  const bucket = (config.bucket || "").replace(/^s3:\/\//i, "").replace(/\/+$/, "");
  const region = config.region || "us-east-1";

  if (!bucket) {
    return {
      success: false,
      type: "s3",
      error: "S3 Bucket Name is required.",
    };
  }

  let caCert: string | undefined;
  if (config.caId) {
    caCert = await getCaCertContent(config.caId);
  }

  const res = await listS3Objects({
    endpoint,
    region,
    bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
    prefix: config.prefix,
    forcePathStyle: config.forcePathStyle !== undefined ? Boolean(config.forcePathStyle) : true,
    caCert,
    acceptInvalidCert: Boolean(config.acceptInvalidCert || config.caId === "accept_all"),
    maxKeys: 10,
  });

  if (!res.success) {
    return {
      success: false,
      type: "s3",
      endpoint,
      bucket,
      latencyMs: res.latencyMs,
      error: res.error,
    };
  }

  return {
    success: true,
    type: "s3",
    endpoint,
    bucket,
    region,
    latencyMs: res.latencyMs,
    response: {
      bucket: res.bucket,
      count: res.count,
      sampleUris: res.uris.slice(0, 5),
    },
    message: `Successfully connected to S3 bucket s3://${bucket} (${res.count} file(s) found${config.prefix ? ` under prefix '${config.prefix}'` : ""}).`,
  };
}

