/**
 * Workflow step category classification and type definitions.
 * This module is safe for client-side imports (no server dependencies).
 */

import type { FormValidatorType } from "./formValidator";
import type {
  TransformFilterRule,
  TransformFieldEdit,
  TransformFieldMapping,
  TransformOutputMode,
  TransformStringOpType,
} from "./dataTransformer";
export type {
  FormValidatorType,
  TransformFilterRule,
  TransformFieldEdit,
  TransformFieldMapping,
  TransformOutputMode,
  TransformStringOpType,
};

export type StepCategory = "source" | "transform" | "target";

/**
 * Checks if a connection is designated as an OAuth token provider.
 * Client-safe helper (no backend/node dependencies).
 */
export function isOAuthProvider(conn: any): boolean {
  if (!conn) return false;
  if (conn.type === "oauth") return true;
  if (conn.oauthProvider === true) return true;
  if (conn.oauthProvider === false) return false;
  return conn.authType === "oauth" && Boolean(conn.tokenUrl);
}

const EXTERNAL_STEP_TYPES = new Set([
  "grpc",
  "grpc_stream",
  "rest",
  "rest_stream",
  "database",
  "surreal_live",
  "s3",
  "authz",
  "oauth_token",
]);

/**
 * Returns true for step types that make outbound calls to external services/databases
 * and therefore support the per-step Dry Run preview toggle.
 */
export function isExternalStepType(type?: string): boolean {
  if (!type) return true; // default step type is "grpc"
  return EXTERNAL_STEP_TYPES.has(type);
}

/**
 * Returns true for service/network step types that can act either as a flow-starting
 * "source" (0 upstream connections) or as an intermediate "transform" (1+ upstream connections).
 */
export function isDualRoleStepType(type?: string): boolean {
  switch (type) {
    case "table":
    case "chart":
    case "infographic":
    case "transform":
    case "text_transform":
    case "loop":
    case "join":
    case "timer":
    case "approval":
      return false;
    default:
      return true;
  }
}

export function getStepCategory(type?: string, explicitCategory?: StepCategory, sourceStepIds?: string[]): StepCategory {
  // Terminal visual sinks can only be targets
  if (type === "table" || type === "chart" || type === "infographic") {
    return "target";
  }

  // Pure processing/control-flow steps are always transforms
  if (
    type === "transform" ||
    type === "text_transform" ||
    type === "loop" ||
    type === "join" ||
    type === "timer" ||
    type === "approval"
  ) {
    return "transform";
  }

  // Dual-role service calls (gRPC, REST, DB, S3, AuthZ, OAuth, streams) automatically
  // act as transforms whenever connected to one or more upstream steps — even if previously saved as "source".
  if (sourceStepIds && sourceStepIds.length > 0) {
    return "transform";
  }

  return explicitCategory || "source";
}

export interface StepVariable {
  id: string;
  name: string; // The bracketed token or expression, e.g. "DB_Table" or "count((SELECT id FROM incident_source)) > 0;"
  alias?: string; // Human-friendly alias, e.g. "has_incidents" or "target_table"
  direction: "up" | "down"; // "up" = green (upload/output), "down" = input variable
  isLiteral?: boolean; // When true: excluded from dashboard form requirements, sent literally as {{ name }}
  type?: "string" | "password" | "number" | "boolean" | "select" | "list" | "textarea" | "query" | "any";
  options?: string; // Comma-separated options when type === "select"
  required?: boolean;
  /** Default/test value used when running the workflow directly (overridden by Dashboard form inputs). */
  defaultValue?: string | number | boolean | string[];
  /** When true, Dashboards will not flag this variable as missing even without a form field (uses workflow default). */
  optionalOnDashboard?: boolean;
  validator?: FormValidatorType;
  validatorPattern?: string;
  validatorMin?: number;
  validatorMax?: number;
  validatorMessage?: string;
  description?: string;
  value?: any; // Last evaluated value
}

export interface WorkflowStep {
  id: string;
  type?: "grpc" | "table" | "chart" | "database" | "rest" | "grpc_stream" | "rest_stream" | "surreal_live" | "infographic" | "transform" | "text_transform" | "loop" | "join" | "timer" | "s3" | "oauth_token" | "authz" | "approval";
  category?: StepCategory;
  /** Data flow direction: "read" fetches data FROM the source, "write" sends data TO the source. */
  direction?: "read" | "write";
  /** Session-only Dry Run preview flag for outbound external steps (never persisted as true). */
  dryRun?: boolean;
  /** Windmill-style "Skip failure" toggle: if this step/branch fails, log the error and continue without aborting sibling branches or the workflow. */
  skipFailure?: boolean;
  /** Upstream/Downstream variables detected or configured in this step. */
  variables?: StepVariable[];
  transformExpression?: string;
  transformType?: "jsonata" | "filter" | "map" | "merge";
  transformMode?: "visual" | "jsonata";
  transformInputPath?: string;
  transformFilterLogic?: "all" | "any";
  transformFilters?: TransformFilterRule[];
  transformFieldEdits?: TransformFieldEdit[];
  transformMapFields?: TransformFieldMapping[];
  transformPluckField?: string;
  transformSortBy?: string;
  transformSortDir?: "asc" | "desc";
  transformDedupeBy?: string;
  transformLimit?: number;
  transformOutputMode?: TransformOutputMode;
  transformWrapKey?: string;
  /** Loop / For-Each step fields */
  loopItemsPath?: string;
  loopItemVar?: string;
  loopConcurrency?: number;
  loopOnError?: "stop" | "continue";
  loopMaxIterations?: number;
  loopOnLimit?: "error" | "truncate";
  loopDelayMs?: number;
  runAfterLoop?: boolean;
  /** Text / Regex / PEM Pipeline step fields */
  textInputPath?: string;
  textTemplate?: string;
  textPipelineMode?: "pipeline" | "operations";
  textPipelineCommand?: string;
  textOperations?: import("./textProcessor").TextTransformOperation[];
  textOutputFormat?: import("./textProcessor").TextOutputFormat;
  sourceStepIds?: string[];
  mergeStrategy?: "concat" | "merge_object" | "keyed" | "zip_by_key" | "array";
  /** Join / Merge step fields */
  joinKeyField?: string;
  joinMode?: "left" | "inner";
  joinBranchAliases?: Record<string, string>;
  /** Windmill-style "Skip failing branches" toggle on a Join step: continue merging surviving branches if an upstream branch fails. */
  joinSkipFailure?: boolean;
  /** Timer / Delay step fields */
  timerDuration?: number | string;
  timerUnit?: "ms" | "s" | "m";
  /** When true (default), Timer forwards its upstream step response so inserting a delay between steps preserves data flow. */
  timerPassThrough?: boolean;
  infographicSyntax?: string;
  infographicTemplate?: string;
  infographicEditable?: boolean;
  databaseName?: string;
  databaseUrl?: string;
  databaseUser?: string;
  databasePass?: string;
  databaseNs?: string;
  databaseAuthLevel?: "auto" | "database" | "namespace" | "root";
  serviceName?: string;
  methodName?: string;
  protoContent?: string;
  grpcProtoId?: string;
  grpcDescriptorSet?: string;
  grpcSchemaConnectionId?: string;
  grpcParsedProto?: import("./protoParser").ParsedProto;
  restUrl?: string;
  restMethod?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  requestBodyTemplate?: string;
  headersTemplate?: string;
  serverAddress?: string;
  useTls?: boolean;
  acceptInvalidCert?: boolean;
  caId?: string;
  timeoutMs?: number;
  dataPath?: string;
  xKey?: string;
  yKey?: string;
  chartType?: "bar" | "line";
  columns?: string[];
  authType?: "none" | "basic" | "bearer" | "oauth" | "auth_step";
  authUsername?: string;
  authPassword?: string;
  bearerToken?: string;
  /** Specific connection to use strictly for authentication / tokens (leaving endpoint URL intact). */
  authConnectionId?: string;
  /** Step ID of an upstream Authentication (oauth_token) step whose extracted token this step reuses. */
  authStepId?: string;
  /** Optional explicit variable name (produced by an Authentication step) whose token this step reuses. */
  authTokenVar?: string;
  /** Output variable name where an oauth_token step stores its extracted access token (e.g. "rrm_token"). */
  tokenOutputVar?: string;
  /** Authentication step (oauth_token) overridable fields — all support {{ variable }} templates. */
  tokenUrl?: string;
  tokenMethod?: string;
  tokenAuthScheme?: "none" | "basic" | "bearer";
  tokenGrantType?: "password" | "client_credentials" | "custom";
  tokenContentType?: "application/x-www-form-urlencoded" | "application/json";
  tokenClientId?: string;
  tokenClientSecret?: string;
  tokenUsername?: string;
  tokenPassword?: string;
  tokenBearerToken?: string;
  tokenScope?: string;
  tokenBody?: string;
  tokenHeaders?: string;
  tokenPath?: string;
  tokenHeaderName?: string;
  tokenHeaderPrefix?: string;
  tokenMetadataKey?: string;
  connectionId?: string;
  connectionMode?: "saved" | "custom";
  // S3 storage step overrides & file selector fields (outputs filenames/URIs only, never binary file content)
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3Prefix?: string;
  s3Pattern?: string;
  s3SelectedKeys?: string[];
  s3ForcePathStyle?: boolean;
  s3MaxKeys?: number;
  s3OutputFormat?: "uri" | "key" | "filename";
  // Authorization (AuthZEN / RRM / Cerbos) PDP step fields
  authzProvider?: "authzen_grpc" | "authzen_rest" | "rrm_grpc" | "cerbos_rest";
  authzOnDeny?: "enforce" | "continue";
  authzSpaceId?: string;
  authzSubjectType?: string;
  authzSubjectId?: string;
  authzSubjectProperties?: string;
  authzActionName?: string;
  authzActionProperties?: string;
  authzResourceType?: string;
  authzResourceId?: string;
  authzResourceProperties?: string;
  authzContext?: string;
  authzCustomPayload?: boolean;
  // Human Approval Gate step fields
  approvalGroup?: string;
  approvalTitle?: string;
  approvalMessage?: string;
  approvalDisallowSelf?: boolean;
  approvalTimeoutMinutes?: number;
}
