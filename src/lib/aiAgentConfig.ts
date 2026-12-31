import { RecordId } from "surrealdb";
import { getDb } from "~/lib/db";
import {
  ALL_PLATFORM_ROLES,
  type EffectiveAccessContext,
  type PlatformRole,
} from "~/lib/groupAuth";
import {
  MASKED_SECRET_PLACEHOLDER,
  isEncryptedSecretValue,
  isVaultSecretRef,
} from "~/lib/vaultRef";
import { decryptRecordSecrets, encryptRecordSecrets } from "~/lib/crypto/envelope";

export type AiAgentVisibility = "authenticated" | "roles" | "all";
export type AiAgentAuthzMode = "allow_all" | "rrm_audit" | "rrm_enforce";
export type AiAgentInboundAuthType = "none" | "bearer" | "api_key";
export type AiAgentRrmProvider = "authzen_rest" | "authzen_grpc" | "rrm_grpc";
export type AiAgentRrmAuthType = "none" | "basic" | "bearer";

export const AI_AGENT_SECRET_FIELDS = [
  "apiAgentAuthToken",
  "rrmAuthPassword",
  "rrmBearerToken",
] as const;

export const DEFAULT_AI_AGENT_TITLE = "SolidFlow AI Helper";
export const DEFAULT_AI_AGENT_PLACEHOLDER =
  "Ask SolidFlow AI Helper to research a topic, build charts/dashboards, or manage workflows...";
export const DEFAULT_AI_AGENT_SUGGESTED_PROMPTS = [
  "Research a topic with ai-agent and build a dashboard chart",
  "Show a bar chart of workflows and dashboards",
  "List all workflows and dashboards",
  "Show all configured connections",
  "Inspect available databases and tables",
];
export const DEFAULT_AI_AGENT_TIMEOUT_MS = 600_000;
export const DEFAULT_AI_AGENT_RRM_ACTION = "agent_prompt";
export const DEFAULT_AI_AGENT_RRM_RESOURCE_TYPE = "AiAgent";
export const DEFAULT_AI_AGENT_RRM_RESOURCE_ID = "solidflow";

export interface AiAgentConfig {
  enabled: boolean;
  url: string;
  caId?: string;
  acceptInvalidCert: boolean;
  apiAgentAuthType: AiAgentInboundAuthType;
  apiAgentAuthHeader?: string;
  apiAgentAuthToken?: string;
  defaultAppIds: string[];
  defaultModel?: string;
  defaultMaxSteps?: number;
  timeoutMs: number;
  title: string;
  placeholder: string;
  suggestedPrompts: string[];
  visibility: AiAgentVisibility;
  allowedRoles: PlatformRole[];
  showOnPublicDashboards: boolean;
  rrmMode: AiAgentAuthzMode;
  rrmProvider: AiAgentRrmProvider;
  rrmConnectionId?: string;
  rrmUrl?: string;
  rrmNamespace?: string;
  rrmActionName: string;
  rrmResourceType: string;
  rrmResourceId: string;
  rrmAuthType: AiAgentRrmAuthType;
  rrmAuthUsername?: string;
  rrmAuthPassword?: string;
  rrmBearerToken?: string;
  rrmCaId?: string;
  rrmAcceptInvalidCert: boolean;
  source: "db" | "env" | "none";
  configured: boolean;
  updatedAt?: string;
}

export interface SanitizedAiAgentConfig
  extends Omit<AiAgentConfig, "apiAgentAuthToken" | "rrmAuthPassword" | "rrmBearerToken"> {
  apiAgentAuthToken: string;
  rrmAuthPassword: string;
  rrmBearerToken: string;
  hasApiAgentAuthToken: boolean;
  hasRrmAuthPassword: boolean;
  hasRrmBearerToken: boolean;
  envDefaults: {
    hasUrl: boolean;
    urlPreview?: string;
  };
}

export interface PublicAiAgentStatus {
  available: boolean;
  configured: boolean;
  title: string;
  placeholder: string;
  suggestedPrompts: string[];
  authzMode: AiAgentAuthzMode;
  rrmNamespace?: string;
  canConfigure: boolean;
}

export type AiAgentConfigInput = Partial<
  Omit<AiAgentConfig, "source" | "configured" | "updatedAt">
>;

const AI_AGENT_CONFIG_ID = "ai_agent_config:main";
const DB_CONFIG_TTL_MS = 15_000;

let cachedDbConfig: { value: Record<string, any> | null; expiresAt: number } | null = null;

export function clearAiAgentConfigCache(): void {
  cachedDbConfig = null;
}

function normalizeUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\/+$/, "");
}

function parseAppIds(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .map((item) => String(item ?? "").trim())
          .filter(Boolean)
      )
    );
  }
  if (typeof raw === "string") {
    return Array.from(
      new Set(
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );
  }
  return [];
}

function parseSuggestedPrompts(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((item) => String(item ?? "").trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned.slice(0, 12) : [...DEFAULT_AI_AGENT_SUGGESTED_PROMPTS];
  }
  if (typeof raw === "string") {
    const cleaned = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned.slice(0, 12) : [...DEFAULT_AI_AGENT_SUGGESTED_PROMPTS];
  }
  return [...DEFAULT_AI_AGENT_SUGGESTED_PROMPTS];
}

function parseAllowedRoles(raw: unknown): PlatformRole[] {
  const valid = new Set<string>(ALL_PLATFORM_ROLES);
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const filtered = Array.from(
    new Set(
      items
        .map((r) => String(r ?? "").trim().toLowerCase())
        .filter((r): r is PlatformRole => valid.has(r))
    )
  );
  return filtered.length > 0 ? filtered : [...ALL_PLATFORM_ROLES];
}

function normalizeVisibility(raw: unknown): AiAgentVisibility {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "roles" || val === "all" || val === "authenticated") return val;
  return "authenticated";
}

function normalizeAuthzMode(raw: unknown): AiAgentAuthzMode {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "rrm_audit" || val === "rrm_enforce" || val === "allow_all") return val;
  return "allow_all";
}

function normalizeInboundAuthType(raw: unknown): AiAgentInboundAuthType {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "bearer" || val === "api_key" || val === "none") return val;
  return "none";
}

function normalizeRrmProvider(raw: unknown): AiAgentRrmProvider {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "authzen_rest" || val === "authzen_grpc" || val === "rrm_grpc") return val;
  return "authzen_rest";
}

function normalizeRrmAuthType(raw: unknown): AiAgentRrmAuthType {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "basic" || val === "bearer" || val === "none") return val;
  return "none";
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.floor(num);
}

function parseOptionalBool(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const low = raw.trim().toLowerCase();
    if (low === "true" || low === "1" || low === "yes") return true;
    if (low === "false" || low === "0" || low === "no") return false;
  }
  return undefined;
}

function readEnvDefaults(env: NodeJS.ProcessEnv | Record<string, string | undefined>) {
  const url = normalizeUrl(env.API_AGENT_URL);
  const enabledExplicit = parseOptionalBool(env.API_AGENT_ENABLED);
  const defaultAppIds = parseAppIds(env.API_AGENT_APP_IDS);
  const defaultModel = (env.API_AGENT_MODEL || "").trim() || undefined;
  const defaultMaxSteps = parsePositiveInt(env.API_AGENT_MAX_STEPS);
  const timeoutMs = parsePositiveInt(env.API_AGENT_TIMEOUT_MS) || DEFAULT_AI_AGENT_TIMEOUT_MS;
  const apiAgentAuthType = normalizeInboundAuthType(env.API_AGENT_AUTH_TYPE);
  const apiAgentAuthHeader = (env.API_AGENT_AUTH_HEADER || "").trim() || "X-API-Key";
  const apiAgentAuthToken = (env.API_AGENT_AUTH_TOKEN || "").trim() || undefined;
  const rrmMode = normalizeAuthzMode(env.API_AGENT_RRM_MODE);
  const rrmProvider = normalizeRrmProvider(env.API_AGENT_RRM_PROVIDER);
  const rrmUrl = normalizeUrl(env.API_AGENT_RRM_URL) || undefined;
  const rrmNamespace = (env.API_AGENT_RRM_NAMESPACE || "").trim() || undefined;

  return {
    url,
    enabledExplicit,
    defaultAppIds,
    defaultModel,
    defaultMaxSteps,
    timeoutMs,
    apiAgentAuthType,
    apiAgentAuthHeader,
    apiAgentAuthToken,
    rrmMode,
    rrmProvider,
    rrmUrl,
    rrmNamespace,
  };
}

function previewUrl(rawUrl: string): string | undefined {
  const trimmed = normalizeUrl(rawUrl);
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host}`;
  } catch {
    return trimmed;
  }
}

/**
 * Pure config resolver merging DB record over environment variable defaults.
 * Exported for deterministic unit testing.
 */
export function resolveAiAgentConfigFromSources(
  dbCfg: Record<string, any> | null | undefined,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  override?: AiAgentConfigInput
): AiAgentConfig {
  const envDef = readEnvDefaults(env);
  const hasDb = Boolean(dbCfg && typeof dbCfg === "object");

  const mergedUrl = normalizeUrl(
    override?.url !== undefined
      ? override.url
      : hasDb && dbCfg?.url !== undefined
        ? dbCfg.url
        : envDef.url
  );

  let enabled: boolean;
  if (override?.enabled !== undefined) {
    enabled = Boolean(override.enabled);
  } else if (hasDb && typeof dbCfg?.enabled === "boolean") {
    // Explicit DB enabled: false always overrides env API_AGENT_URL
    enabled = dbCfg.enabled;
  } else if (envDef.enabledExplicit !== undefined) {
    enabled = envDef.enabledExplicit;
  } else {
    enabled = Boolean(envDef.url);
  }

  let source: AiAgentConfig["source"] = "none";
  if (hasDb && (dbCfg?.url !== undefined || typeof dbCfg?.enabled === "boolean")) {
    source = "db";
  } else if (envDef.url || envDef.enabledExplicit !== undefined) {
    source = "env";
  }

  const pickStr = (
    ov: string | undefined,
    dbVal: unknown,
    envVal?: string
  ): string | undefined => {
    if (ov !== undefined) return ov.trim() || undefined;
    if (hasDb && dbVal !== undefined && dbVal !== null) {
      return String(dbVal).trim() || undefined;
    }
    return envVal;
  };

  const apiAgentAuthType = normalizeInboundAuthType(
    override?.apiAgentAuthType ?? (hasDb ? dbCfg?.apiAgentAuthType : undefined) ?? envDef.apiAgentAuthType
  );
  const apiAgentAuthHeader =
    pickStr(
      override?.apiAgentAuthHeader,
      hasDb ? dbCfg?.apiAgentAuthHeader : undefined,
      envDef.apiAgentAuthHeader
    ) || "X-API-Key";
  const apiAgentAuthToken = pickStr(
    override?.apiAgentAuthToken,
    hasDb ? dbCfg?.apiAgentAuthToken : undefined,
    envDef.apiAgentAuthToken
  );

  const defaultAppIds =
    override?.defaultAppIds !== undefined
      ? parseAppIds(override.defaultAppIds)
      : hasDb && dbCfg?.defaultAppIds !== undefined
        ? parseAppIds(dbCfg.defaultAppIds)
        : envDef.defaultAppIds;

  const defaultModel = pickStr(
    override?.defaultModel,
    hasDb ? dbCfg?.defaultModel : undefined,
    envDef.defaultModel
  );
  const defaultMaxSteps =
    override?.defaultMaxSteps !== undefined
      ? parsePositiveInt(override.defaultMaxSteps)
      : hasDb && dbCfg?.defaultMaxSteps !== undefined
        ? parsePositiveInt(dbCfg.defaultMaxSteps)
        : envDef.defaultMaxSteps;
  const timeoutMs =
    parsePositiveInt(
      override?.timeoutMs !== undefined
        ? override.timeoutMs
        : hasDb && dbCfg?.timeoutMs !== undefined
          ? dbCfg.timeoutMs
          : envDef.timeoutMs
    ) || DEFAULT_AI_AGENT_TIMEOUT_MS;

  const title =
    pickStr(override?.title, hasDb ? dbCfg?.title : undefined, DEFAULT_AI_AGENT_TITLE) ||
    DEFAULT_AI_AGENT_TITLE;
  const placeholder =
    pickStr(
      override?.placeholder,
      hasDb ? dbCfg?.placeholder : undefined,
      DEFAULT_AI_AGENT_PLACEHOLDER
    ) || DEFAULT_AI_AGENT_PLACEHOLDER;
  const suggestedPrompts =
    override?.suggestedPrompts !== undefined
      ? parseSuggestedPrompts(override.suggestedPrompts)
      : hasDb && dbCfg?.suggestedPrompts !== undefined
        ? parseSuggestedPrompts(dbCfg.suggestedPrompts)
        : [...DEFAULT_AI_AGENT_SUGGESTED_PROMPTS];

  const visibility = normalizeVisibility(
    override?.visibility ?? (hasDb ? dbCfg?.visibility : undefined) ?? "authenticated"
  );
  const allowedRoles = parseAllowedRoles(
    override?.allowedRoles ?? (hasDb ? dbCfg?.allowedRoles : undefined) ?? [...ALL_PLATFORM_ROLES]
  );
  const showOnPublicDashboards = Boolean(
    override?.showOnPublicDashboards ?? (hasDb ? dbCfg?.showOnPublicDashboards : undefined) ?? false
  );

  const rrmMode = normalizeAuthzMode(
    override?.rrmMode ?? (hasDb ? dbCfg?.rrmMode : undefined) ?? envDef.rrmMode
  );
  const rrmProvider = normalizeRrmProvider(
    override?.rrmProvider ?? (hasDb ? dbCfg?.rrmProvider : undefined) ?? envDef.rrmProvider
  );
  const rrmConnectionId = pickStr(
    override?.rrmConnectionId,
    hasDb ? dbCfg?.rrmConnectionId : undefined
  );
  const rrmUrl = normalizeUrl(
    override?.rrmUrl !== undefined
      ? override.rrmUrl
      : hasDb && dbCfg?.rrmUrl !== undefined
        ? dbCfg.rrmUrl
        : envDef.rrmUrl || ""
  ) || undefined;
  const rrmNamespace = pickStr(
    override?.rrmNamespace,
    hasDb ? dbCfg?.rrmNamespace : undefined,
    envDef.rrmNamespace
  );
  const rrmActionName =
    pickStr(
      override?.rrmActionName,
      hasDb ? dbCfg?.rrmActionName : undefined,
      DEFAULT_AI_AGENT_RRM_ACTION
    ) || DEFAULT_AI_AGENT_RRM_ACTION;
  const rrmResourceType =
    pickStr(
      override?.rrmResourceType,
      hasDb ? dbCfg?.rrmResourceType : undefined,
      DEFAULT_AI_AGENT_RRM_RESOURCE_TYPE
    ) || DEFAULT_AI_AGENT_RRM_RESOURCE_TYPE;
  const rrmResourceId =
    pickStr(
      override?.rrmResourceId,
      hasDb ? dbCfg?.rrmResourceId : undefined,
      DEFAULT_AI_AGENT_RRM_RESOURCE_ID
    ) || DEFAULT_AI_AGENT_RRM_RESOURCE_ID;

  const rrmAuthType = normalizeRrmAuthType(
    override?.rrmAuthType ?? (hasDb ? dbCfg?.rrmAuthType : undefined) ?? "none"
  );
  const rrmAuthUsername = pickStr(
    override?.rrmAuthUsername,
    hasDb ? dbCfg?.rrmAuthUsername : undefined
  );
  const rrmAuthPassword = pickStr(
    override?.rrmAuthPassword,
    hasDb ? dbCfg?.rrmAuthPassword : undefined
  );
  const rrmBearerToken = pickStr(
    override?.rrmBearerToken,
    hasDb ? dbCfg?.rrmBearerToken : undefined
  );
  const rrmCaId = pickStr(override?.rrmCaId, hasDb ? dbCfg?.rrmCaId : undefined);
  const rrmAcceptInvalidCert = Boolean(
    override?.rrmAcceptInvalidCert ?? (hasDb ? dbCfg?.rrmAcceptInvalidCert : undefined) ?? false
  );

  const caId = pickStr(override?.caId, hasDb ? dbCfg?.caId : undefined);
  const acceptInvalidCert = Boolean(
    override?.acceptInvalidCert ?? (hasDb ? dbCfg?.acceptInvalidCert : undefined) ?? false
  );

  return {
    enabled,
    url: mergedUrl,
    caId,
    acceptInvalidCert,
    apiAgentAuthType,
    apiAgentAuthHeader,
    apiAgentAuthToken,
    defaultAppIds,
    defaultModel,
    defaultMaxSteps,
    timeoutMs,
    title,
    placeholder,
    suggestedPrompts,
    visibility,
    allowedRoles,
    showOnPublicDashboards,
    rrmMode,
    rrmProvider,
    rrmConnectionId,
    rrmUrl,
    rrmNamespace,
    rrmActionName,
    rrmResourceType,
    rrmResourceId,
    rrmAuthType,
    rrmAuthUsername,
    rrmAuthPassword,
    rrmBearerToken,
    rrmCaId,
    rrmAcceptInvalidCert,
    source,
    configured: Boolean(mergedUrl),
    updatedAt: typeof dbCfg?.updatedAt === "string" ? dbCfg.updatedAt : undefined,
  };
}

async function loadDbAiAgentConfig(): Promise<Record<string, any> | null> {
  const now = Date.now();
  if (cachedDbConfig && cachedDbConfig.expiresAt > now) {
    return cachedDbConfig.value;
  }
  try {
    const db = await getDb();
    if (!db) return null;
    const rec: any = await db.select(new RecordId("ai_agent_config", "main")).catch(() => null);
    const rawVal = Array.isArray(rec) ? rec[0] : rec;
    let val = rawVal && typeof rawVal === "object" ? rawVal : null;
    if (
      val &&
      AI_AGENT_SECRET_FIELDS.some((field) => isEncryptedSecretValue(val?.[field]))
    ) {
      val = decryptRecordSecrets(
        { ...val, id: AI_AGENT_CONFIG_ID },
        AI_AGENT_SECRET_FIELDS,
        undefined,
        AI_AGENT_CONFIG_ID
      );
    }
    cachedDbConfig = { value: val, expiresAt: now + DB_CONFIG_TTL_MS };
    return val;
  } catch {
    return null;
  }
}

export async function getAiAgentConfig(
  override?: AiAgentConfigInput,
  envOverride?: NodeJS.ProcessEnv | Record<string, string | undefined>
): Promise<AiAgentConfig> {
  const dbCfg = await loadDbAiAgentConfig();
  return resolveAiAgentConfigFromSources(dbCfg, envOverride ?? process.env, override);
}

export async function saveAiAgentConfig(input: AiAgentConfigInput): Promise<AiAgentConfig> {
  const db = await getDb();
  if (!db) throw new Error("Database not available to save AI Agent configuration");

  const existingRes: any = await db
    .select(new RecordId("ai_agent_config", "main"))
    .catch(() => null);
  const existingRaw = Array.isArray(existingRes) ? existingRes[0] : existingRes;
  const existing = existingRaw && typeof existingRaw === "object" ? existingRaw : null;

  const url = normalizeUrl(input.url !== undefined ? input.url : existing?.url || "");
  const enabled =
    input.enabled !== undefined
      ? Boolean(input.enabled)
      : typeof existing?.enabled === "boolean"
        ? existing.enabled
        : Boolean(url);

  const pickSecretForSave = (field: (typeof AI_AGENT_SECRET_FIELDS)[number]): string => {
    const incoming = input[field];
    if (incoming === undefined) {
      return existing?.[field] ? MASKED_SECRET_PLACEHOLDER : "";
    }
    return String(incoming).trim();
  };

  const basePayload: Record<string, any> = {
    enabled,
    url,
    caId: (input.caId !== undefined ? input.caId : existing?.caId || "").trim(),
    acceptInvalidCert: Boolean(
      input.acceptInvalidCert !== undefined
        ? input.acceptInvalidCert
        : existing?.acceptInvalidCert
    ),
    apiAgentAuthType: normalizeInboundAuthType(
      input.apiAgentAuthType ?? existing?.apiAgentAuthType
    ),
    apiAgentAuthHeader:
      (
        (input.apiAgentAuthHeader !== undefined
          ? input.apiAgentAuthHeader
          : existing?.apiAgentAuthHeader) || "X-API-Key"
      ).trim(),
    apiAgentAuthToken: pickSecretForSave("apiAgentAuthToken"),
    defaultAppIds: parseAppIds(
      input.defaultAppIds !== undefined ? input.defaultAppIds : existing?.defaultAppIds
    ),
    defaultModel: (
      input.defaultModel !== undefined ? input.defaultModel : existing?.defaultModel || ""
    ).trim(),
    defaultMaxSteps:
      parsePositiveInt(
        input.defaultMaxSteps !== undefined
          ? input.defaultMaxSteps
          : existing?.defaultMaxSteps
      ) ?? null,
    timeoutMs:
      parsePositiveInt(
        input.timeoutMs !== undefined ? input.timeoutMs : existing?.timeoutMs
      ) || DEFAULT_AI_AGENT_TIMEOUT_MS,
    title:
      (input.title !== undefined ? input.title : existing?.title || DEFAULT_AI_AGENT_TITLE).trim() ||
      DEFAULT_AI_AGENT_TITLE,
    placeholder:
      (
        input.placeholder !== undefined
          ? input.placeholder
          : existing?.placeholder || DEFAULT_AI_AGENT_PLACEHOLDER
      ).trim() || DEFAULT_AI_AGENT_PLACEHOLDER,
    suggestedPrompts: parseSuggestedPrompts(
      input.suggestedPrompts !== undefined
        ? input.suggestedPrompts
        : existing?.suggestedPrompts
    ),
    visibility: normalizeVisibility(input.visibility ?? existing?.visibility),
    allowedRoles: parseAllowedRoles(input.allowedRoles ?? existing?.allowedRoles),
    showOnPublicDashboards: Boolean(
      input.showOnPublicDashboards !== undefined
        ? input.showOnPublicDashboards
        : existing?.showOnPublicDashboards
    ),
    rrmMode: normalizeAuthzMode(input.rrmMode ?? existing?.rrmMode),
    rrmProvider: normalizeRrmProvider(input.rrmProvider ?? existing?.rrmProvider),
    rrmConnectionId: (
      input.rrmConnectionId !== undefined
        ? input.rrmConnectionId
        : existing?.rrmConnectionId || ""
    ).trim(),
    rrmUrl: normalizeUrl(input.rrmUrl !== undefined ? input.rrmUrl : existing?.rrmUrl || ""),
    rrmNamespace: (
      input.rrmNamespace !== undefined ? input.rrmNamespace : existing?.rrmNamespace || ""
    ).trim(),
    rrmActionName:
      (
        input.rrmActionName !== undefined
          ? input.rrmActionName
          : existing?.rrmActionName || DEFAULT_AI_AGENT_RRM_ACTION
      ).trim() || DEFAULT_AI_AGENT_RRM_ACTION,
    rrmResourceType:
      (
        input.rrmResourceType !== undefined
          ? input.rrmResourceType
          : existing?.rrmResourceType || DEFAULT_AI_AGENT_RRM_RESOURCE_TYPE
      ).trim() || DEFAULT_AI_AGENT_RRM_RESOURCE_TYPE,
    rrmResourceId:
      (
        input.rrmResourceId !== undefined
          ? input.rrmResourceId
          : existing?.rrmResourceId || DEFAULT_AI_AGENT_RRM_RESOURCE_ID
      ).trim() || DEFAULT_AI_AGENT_RRM_RESOURCE_ID,
    rrmAuthType: normalizeRrmAuthType(input.rrmAuthType ?? existing?.rrmAuthType),
    rrmAuthUsername: (
      input.rrmAuthUsername !== undefined
        ? input.rrmAuthUsername
        : existing?.rrmAuthUsername || ""
    ).trim(),
    rrmAuthPassword: pickSecretForSave("rrmAuthPassword"),
    rrmBearerToken: pickSecretForSave("rrmBearerToken"),
    rrmCaId: (input.rrmCaId !== undefined ? input.rrmCaId : existing?.rrmCaId || "").trim(),
    rrmAcceptInvalidCert: Boolean(
      input.rrmAcceptInvalidCert !== undefined
        ? input.rrmAcceptInvalidCert
        : existing?.rrmAcceptInvalidCert
    ),
    updatedAt: new Date().toISOString(),
  };

  let payload: Record<string, any> = basePayload;
  const hasAnySecret = AI_AGENT_SECRET_FIELDS.some((field) => {
    const val = basePayload[field];
    return (
      typeof val === "string" &&
      val.trim().length > 0 &&
      !isVaultSecretRef(val) &&
      (val !== MASKED_SECRET_PLACEHOLDER || Boolean(existing?.[field]))
    );
  });

  if (hasAnySecret) {
    payload = encryptRecordSecrets(
      AI_AGENT_CONFIG_ID,
      basePayload,
      existing,
      AI_AGENT_SECRET_FIELDS
    );
  } else {
    delete payload.encrypted_dek;
    delete payload.key_version;
    delete payload.key_rotated_at;
    for (const field of AI_AGENT_SECRET_FIELDS) {
      if (payload[field] === MASKED_SECRET_PLACEHOLDER) {
        payload[field] = existing?.[field] || "";
      }
    }
  }

  try {
    await db.upsert(new RecordId("ai_agent_config", "main")).content(payload);
  } catch {
    await db.query(`UPSERT ai_agent_config:main CONTENT $data`, { data: payload });
  }

  clearAiAgentConfigCache();
  return getAiAgentConfig();
}

export async function deleteAiAgentConfig(): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available to delete AI Agent configuration");
  try {
    await db.delete(new RecordId("ai_agent_config", "main"));
  } catch {
    await db.query(`DELETE ai_agent_config:main;`).catch(() => {});
  }
  clearAiAgentConfigCache();
}

export function sanitizeAiAgentConfigForAdmin(
  cfg: AiAgentConfig,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): SanitizedAiAgentConfig {
  const envUrl = normalizeUrl(env.API_AGENT_URL);
  const hasApiAgentAuthToken = Boolean(cfg.apiAgentAuthToken?.trim());
  const hasRrmAuthPassword = Boolean(cfg.rrmAuthPassword?.trim());
  const hasRrmBearerToken = Boolean(cfg.rrmBearerToken?.trim());

  const {
    apiAgentAuthToken: _a,
    rrmAuthPassword: _p,
    rrmBearerToken: _b,
    ...rest
  } = cfg;

  return {
    ...rest,
    apiAgentAuthToken: hasApiAgentAuthToken ? MASKED_SECRET_PLACEHOLDER : "",
    rrmAuthPassword: hasRrmAuthPassword ? MASKED_SECRET_PLACEHOLDER : "",
    rrmBearerToken: hasRrmBearerToken ? MASKED_SECRET_PLACEHOLDER : "",
    hasApiAgentAuthToken,
    hasRrmAuthPassword,
    hasRrmBearerToken,
    envDefaults: {
      hasUrl: Boolean(envUrl),
      urlPreview: previewUrl(envUrl),
    },
  };
}

export function isPublicDashboardPath(pathname?: string | null): boolean {
  if (!pathname) return false;
  const clean = pathname.split("?")[0].split("#")[0].trim();
  return clean === "/p" || clean.startsWith("/p/");
}

export function canUserAccessAiAgent(
  cfg: AiAgentConfig,
  ctx: EffectiveAccessContext,
  pathname?: string | null
): { allowed: boolean; reason?: string } {
  if (!cfg.configured || !cfg.url) {
    return { allowed: false, reason: "AI Agent is not configured." };
  }
  if (!cfg.enabled) {
    return { allowed: false, reason: "AI Agent is disabled." };
  }
  if (isPublicDashboardPath(pathname) && !cfg.showOnPublicDashboards) {
    return { allowed: false, reason: "AI Agent is hidden on public dashboards." };
  }
  if (cfg.visibility === "all") {
    return { allowed: true };
  }
  if (!ctx || !ctx.sub || ctx.sub === "anonymous") {
    return { allowed: false, reason: "Sign in to use the AI Helper." };
  }
  if (cfg.visibility === "authenticated") {
    return { allowed: true };
  }
  if (cfg.visibility === "roles") {
    const allowed = cfg.allowedRoles.includes(ctx.platformRole);
    return allowed
      ? { allowed: true }
      : {
          allowed: false,
          reason: `AI Helper is restricted to roles: ${cfg.allowedRoles.join(", ")}.`,
        };
  }
  return { allowed: false, reason: "AI Agent access denied." };
}

export function buildPublicAgentStatus(
  cfg: AiAgentConfig,
  ctx: EffectiveAccessContext,
  pathname?: string | null
): PublicAiAgentStatus {
  const access = canUserAccessAiAgent(cfg, ctx, pathname);
  return {
    available: access.allowed,
    configured: cfg.configured,
    title: cfg.title || DEFAULT_AI_AGENT_TITLE,
    placeholder: cfg.placeholder || DEFAULT_AI_AGENT_PLACEHOLDER,
    suggestedPrompts:
      cfg.suggestedPrompts.length > 0
        ? cfg.suggestedPrompts
        : [...DEFAULT_AI_AGENT_SUGGESTED_PROMPTS],
    authzMode: cfg.rrmMode,
    rrmNamespace: cfg.rrmMode !== "allow_all" ? cfg.rrmNamespace : undefined,
    canConfigure: Boolean(ctx?.isAdmin),
  };
}
