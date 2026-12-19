import { createSignal, createMemo, onMount, onCleanup, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { createClientResource } from "~/lib/clientResource";
import { type ConnectionType, type AuthType, type SurrealAuthLevel } from "~/lib/connections";
import { isOAuthProvider } from "~/lib/stepCategories";
import { isVaultSecretRef, MASKED_SECRET_PLACEHOLDER } from "~/lib/vaultRef";
import { ResourceTagEditor } from "~/components/ResourceTagEditor";

const fetchVaultStatus = async () => {
  if (isServer) return null;
  try {
    const res = await fetch("/api/vault", { credentials: "include" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
};

const fetchEncryptionStatus = async () => {
  if (isServer) return null;
  try {
    const res = await fetch("/api/encryption/status", { credentials: "include" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
};

const fetchConnections = async () => {
  if (isServer) return [];
  try {
    const res = await fetch("/api/connections", { credentials: "include" });
    const json = await res.json();
    return json.success ? json.data : [];
  } catch {
    return [];
  }
};

const fetchCas = async () => {
  if (isServer) return [];
  try {
    const res = await fetch("/api/cas", { credentials: "include" });
    const json = await res.json();
    return json.success ? json.data : [];
  } catch {
    return [];
  }
};

const fetchProtos = async () => {
  if (isServer) return [];
  try {
    const res = await fetch("/api/protos", { credentials: "include" });
    const json = await res.json();
    return json.success ? json.data : [];
  } catch {
    return [];
  }
};

function getMethodStreamKind(m: any): string {
  if (m?.requestStream && m?.responseStream) return "Bidi Stream";
  if (m?.requestStream) return "Client Stream";
  if (m?.responseStream) return "Server Stream";
  return "Unary";
}

function getMethodStreamBadge(kind: string): { bg: string; text: string; border: string } {
  switch (kind) {
    case "Bidi Stream":
      return { bg: "bg-purple-500/10", text: "text-purple-400", border: "border-purple-500/20" };
    case "Client Stream":
      return { bg: "bg-blue-500/10", text: "text-blue-400", border: "border-blue-500/20" };
    case "Server Stream":
      return { bg: "bg-amber-500/10", text: "text-amber-400", border: "border-amber-500/20" };
    default:
      return { bg: "bg-emerald-500/10", text: "text-emerald-400", border: "border-emerald-500/20" };
  }
}

export default function Connections() {
  const [connections, { refetch }] = createClientResource(() => (isServer ? false : true), fetchConnections);
  const [cas, { refetch: refetchCas }] = createClientResource(() => (isServer ? false : true), fetchCas);
  const [protos, { refetch: refetchProtos }] = createClientResource(() => (isServer ? false : true), fetchProtos);
  const [vaultStatus, { refetch: refetchVault }] = createClientResource(() => (isServer ? false : true), fetchVaultStatus);
  const [encryptionStatus, { refetch: refetchEncryption }] = createClientResource(() => (isServer ? false : true), fetchEncryptionStatus);

  onMount(() => {
    refetch();
    refetchCas();
    refetchProtos();
    refetchVault();
    refetchEncryption();
    const reload = () => {
      refetch();
      refetchCas();
      refetchProtos();
      refetchVault();
      refetchEncryption();
    };
    window.addEventListener("user-groups-changed", reload);
    onCleanup(() => {
      window.removeEventListener("user-groups-changed", reload);
    });
  });

  // Filters & Search
  const [activeTab, setActiveTab] = createSignal<"all" | "oauth" | "http" | "grpc" | "surrealdb" | "s3">("all");
  const [searchQuery, setSearchQuery] = createSignal("");

  // Form / Editor state
  const [selectedConnection, setSelectedConnection] = createSignal<any>(null);
  const [isEditing, setIsEditing] = createSignal(false);
  const [isNew, setIsNew] = createSignal(false);

  // Common Fields
  const [connType, setConnType] = createSignal<ConnectionType>("http");
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [tags, setTags] = createSignal<string[]>([]);
  const [secretStorage, setSecretStorage] = createSignal<"openbao" | "db">("db");

  // OpenBao Vault Modal State
  const [isVaultModalOpen, setIsVaultModalOpen] = createSignal(false);
  const [vaultUrl, setVaultUrl] = createSignal("http://127.0.0.1:8200");
  const [vaultToken, setVaultToken] = createSignal("");
  const [vaultMount, setVaultMount] = createSignal("secret");
  const [vaultNamespace, setVaultNamespace] = createSignal("");
  const [vaultCaId, setVaultCaId] = createSignal("");
  const [vaultAcceptInvalidCert, setVaultAcceptInvalidCert] = createSignal(false);
  const [isTestingVault, setIsTestingVault] = createSignal(false);
  const [isSavingVault, setIsSavingVault] = createSignal(false);
  const [isMigratingVault, setIsMigratingVault] = createSignal(false);
  const [migratingConnId, setMigratingConnId] = createSignal<string | null>(null);
  const [vaultModalFeedback, setVaultModalFeedback] = createSignal<{ ok: boolean; message: string } | null>(null);

  // Envelope Encryption & Key Rotation Modal State
  const [isEncryptionModalOpen, setIsEncryptionModalOpen] = createSignal(false);
  const [rotationMode, setRotationMode] = createSignal<"rewrap" | "reencrypt">("rewrap");
  const [rotateIncludeCleartext, setRotateIncludeCleartext] = createSignal(true);
  const [rotateDryRun, setRotateDryRun] = createSignal(false);
  const [isRotatingKeys, setIsRotatingKeys] = createSignal(false);
  const [rotationFeedback, setRotationFeedback] = createSignal<{ ok: boolean; message: string } | null>(null);

  // HTTP Fields
  const [url, setUrl] = createSignal("");
  const [method, setMethod] = createSignal("GET");
  const [headers, setHeaders] = createSignal("{}");
  const [caId, setCaId] = createSignal("");

  // Auth Fields (HTTP & gRPC)
  const [authType, setAuthType] = createSignal<AuthType>("none");
  const [username, setUsername] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [bearerToken, setBearerToken] = createSignal("");

  // OAuth / Pre-request Token Fields
  const [tokenUrl, setTokenUrl] = createSignal("");
  const [tokenMethod, setTokenMethod] = createSignal("POST");
  const [tokenAuthScheme, setTokenAuthScheme] = createSignal<"none" | "basic" | "bearer">("none");
  const [tokenUsername, setTokenUsername] = createSignal("");
  const [tokenPassword, setTokenPassword] = createSignal("");
  const [tokenBearerToken, setTokenBearerToken] = createSignal("");
  const [tokenContentType, setTokenContentType] = createSignal<"application/x-www-form-urlencoded" | "application/json">("application/x-www-form-urlencoded");
  const [tokenGrantType, setTokenGrantType] = createSignal<"password" | "client_credentials" | "custom">("password");
  const [tokenClientId, setTokenClientId] = createSignal("admin-cli");
  const [tokenClientSecret, setTokenClientSecret] = createSignal("");
  const [tokenScope, setTokenScope] = createSignal("");
  const [tokenBody, setTokenBody] = createSignal("{}");
  const [tokenHeaders, setTokenHeaders] = createSignal('{"Content-Type": "application/x-www-form-urlencoded"}');
  const [tokenPath, setTokenPath] = createSignal("access_token");
  const [tokenHeaderName, setTokenHeaderName] = createSignal("Authorization");
  const [tokenHeaderPrefix, setTokenHeaderPrefix] = createSignal("Bearer ");
  const [tokenMetadataKey, setTokenMetadataKey] = createSignal("authorization");
  const [oauthProvider, setOauthProvider] = createSignal(true);
  const [isTestingToken, setIsTestingToken] = createSignal(false);
  const [copiedToken, setCopiedToken] = createSignal(false);

  // gRPC Fields
  const [serverAddress, setServerAddress] = createSignal("");
  const [useTls, setUseTls] = createSignal(false);
  const [acceptInvalidCert, setAcceptInvalidCert] = createSignal(false);
  const [protoId, setProtoId] = createSignal("");
  const [grpcMetadata, setGrpcMetadata] = createSignal("{}");

  // SurrealDB Fields
  const [dbUrl, setDbUrl] = createSignal("ws://127.0.0.1:8000/rpc");
  const [dbUsername, setDbUsername] = createSignal("root");
  const [dbPassword, setDbPassword] = createSignal("");
  const [dbNamespace, setDbNamespace] = createSignal("solidflow");
  const [dbDatabase, setDbDatabase] = createSignal("main");
  const [dbAuthLevel, setDbAuthLevel] = createSignal<SurrealAuthLevel>("auto");
  const [dbTimeoutMs, setDbTimeoutMs] = createSignal<number>(5000);

  // S3 Fields
  const [s3Endpoint, setS3Endpoint] = createSignal("https://s3.amazonaws.com");
  const [s3Region, setS3Region] = createSignal("us-east-1");
  const [s3Bucket, setS3Bucket] = createSignal("");
  const [s3AccessKeyId, setS3AccessKeyId] = createSignal("");
  const [s3SecretAccessKey, setS3SecretAccessKey] = createSignal("");
  const [s3SessionToken, setS3SessionToken] = createSignal("");
  const [s3Prefix, setS3Prefix] = createSignal("");
  const [s3ForcePathStyle, setS3ForcePathStyle] = createSignal(true);
  const [isBrowsingS3, setIsBrowsingS3] = createSignal(false);
  const [s3BrowseResult, setS3BrowseResult] = createSignal<any>(null);
  const [s3BrowseError, setS3BrowseError] = createSignal<string | null>(null);

  // Testing & Saving States
  const [testResult, setTestResult] = createSignal<any>(null);
  const [isTesting, setIsTesting] = createSignal(false);
  const [isTestingAuth, setIsTestingAuth] = createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  const [isDeleting, setIsDeleting] = createSignal<string | null>(null);
  const [inlineTestingId, setInlineTestingId] = createSignal<string | null>(null);
  const [cardTestResults, setCardTestResults] = createSignal<Record<string, any>>({});

  // gRPC Reflection States (modal)
  const [isReflecting, setIsReflecting] = createSignal(false);
  const [reflectionResult, setReflectionResult] = createSignal<any>(null);
  const [reflectionError, setReflectionError] = createSignal<string | null>(null);

  // gRPC Services Inspector Modal (card action)
  const [inspectingConn, setInspectingConn] = createSignal<any>(null);
  const [isInspectLoading, setIsInspectLoading] = createSignal(false);
  const [inspectResult, setInspectResult] = createSignal<any>(null);
  const [inspectError, setInspectError] = createSignal<string | null>(null);
  const [inspectFilter, setInspectFilter] = createSignal("");

  const filteredConnections = createMemo(() => {
    const list = connections() || [];
    const tab = activeTab();
    const q = searchQuery().toLowerCase().trim();

    return list.filter((conn: any) => {
      const type = conn.type || (conn.bucket ? "s3" : conn.serverAddress ? "grpc" : (conn.namespace || conn.database ? "surrealdb" : "http"));
      const matchesTab = tab === "all" || type === tab;
      if (!matchesTab) return false;

      if (!q) return true;
      const matchName = conn.name?.toLowerCase().includes(q);
      const matchUrl = conn.url?.toLowerCase().includes(q) || conn.endpoint?.toLowerCase().includes(q) || conn.tokenUrl?.toLowerCase().includes(q);
      const matchAddr = conn.serverAddress?.toLowerCase().includes(q);
      const matchDb = conn.database?.toLowerCase().includes(q) || conn.namespace?.toLowerCase().includes(q);
      const matchBucket = conn.bucket?.toLowerCase().includes(q);
      return matchName || matchUrl || matchAddr || matchDb || matchBucket;
    });
  });

  const connectionCounts = createMemo(() => {
    const list = connections() || [];
    let oauthCount = 0;
    let httpCount = 0;
    let grpcCount = 0;
    let surrealCount = 0;
    let s3Count = 0;

    for (const c of list) {
      const type = c.type || (c.bucket ? "s3" : c.serverAddress ? "grpc" : (c.namespace || c.database ? "surrealdb" : "http"));
      if (type === "oauth") oauthCount++;
      else if (type === "grpc") grpcCount++;
      else if (type === "surrealdb") surrealCount++;
      else if (type === "s3") s3Count++;
      else httpCount++;
    }

    return { all: list.length, oauth: oauthCount, http: httpCount, grpc: grpcCount, surrealdb: surrealCount, s3: s3Count };
  });

  const resetForm = () => {
    setName("");
    setDescription("");
    setTags([]);
    setSecretStorage(vaultStatus()?.connected ? "openbao" : "db");
    setUrl("");
    setMethod("GET");
    setHeaders("{}");
    setCaId("");
    setAuthType("none");
    setUsername("");
    setPassword("");
    setBearerToken("");
    setTokenUrl("");
    setTokenMethod("POST");
    setTokenAuthScheme("none");
    setTokenUsername("");
    setTokenPassword("");
    setTokenBearerToken("");
    setTokenContentType("application/x-www-form-urlencoded");
    setTokenGrantType("password");
    setTokenClientId("admin-cli");
    setTokenClientSecret("");
    setTokenScope("");
    setTokenBody("grant_type=password&client_id=admin-cli");
    setTokenHeaders('{"Content-Type": "application/x-www-form-urlencoded"}');
    setTokenPath("access_token");
    setTokenHeaderName("Authorization");
    setTokenHeaderPrefix("Bearer ");
    setTokenMetadataKey("authorization");
    setOauthProvider(true);
    setServerAddress("");
    setUseTls(false);
    setAcceptInvalidCert(false);
    setProtoId("");
    setGrpcMetadata("{}");
    setDbUrl("ws://127.0.0.1:8000/rpc");
    setDbUsername("root");
    setDbPassword("");
    setDbNamespace("solidflow");
    setDbDatabase("main");
    setDbAuthLevel("auto");
    setDbTimeoutMs(5000);
    setS3Endpoint("https://s3.amazonaws.com");
    setS3Region("us-east-1");
    setS3Bucket("");
    setS3AccessKeyId("");
    setS3SecretAccessKey("");
    setS3SessionToken("");
    setS3Prefix("");
    setS3ForcePathStyle(true);
    setIsBrowsingS3(false);
    setS3BrowseResult(null);
    setS3BrowseError(null);
    setTestResult(null);
    setIsReflecting(false);
    setReflectionResult(null);
    setReflectionError(null);
  };

  const syncFormEncodedBody = (opts?: {
    grantType?: "password" | "client_credentials" | "custom";
    clientId?: string;
    clientSecret?: string;
    authScheme?: "none" | "basic" | "bearer";
    user?: string;
    pass?: string;
    scope?: string;
  }) => {
    const gt = opts?.grantType ?? tokenGrantType();
    if (gt === "custom") return;
    const cid = opts?.clientId ?? tokenClientId();
    const csec = opts?.clientSecret ?? tokenClientSecret();
    const scheme = opts?.authScheme ?? tokenAuthScheme();
    const usr = opts?.user ?? tokenUsername();
    const pwd = opts?.pass ?? tokenPassword();
    const scp = opts?.scope ?? tokenScope();

    const params = new URLSearchParams();
    params.set("grant_type", gt);
    const hasSecret = Boolean(csec && csec.trim().length > 0);
    const sendClientInBasicHeader = scheme === "basic" && Boolean(cid) && hasSecret;
    if (!sendClientInBasicHeader) {
      if (cid) params.set("client_id", cid);
      if (hasSecret && csec !== MASKED_SECRET_PLACEHOLDER) params.set("client_secret", csec);
    }
    if (gt === "password") {
      if (usr) params.set("username", usr);
      if (pwd && pwd !== MASKED_SECRET_PLACEHOLDER) params.set("password", pwd);
    }
    if (scp) params.set("scope", scp);
    setTokenBody(params.toString());
  };

  const applyFerrisKeyPreset = () => {
    setAuthType("oauth");
    if (!name().trim() || name() === "New HTTP Connection") {
      setName("FerrisKey IDP");
    }
    if (!url().trim() || url() === "https://api.example.com") {
      setUrl("http://ferriskey-api:3333/api/realms/master/users");
    }
    setMethod("GET");
    if (!tokenUrl().trim()) {
      setTokenUrl("https://auth.ux-ti.com/api/realms/master/protocol/openid-connect/token");
    }
    setTokenMethod("POST");
    setTokenAuthScheme("none");
    setTokenContentType("application/x-www-form-urlencoded");
    setTokenGrantType("password");
    setTokenClientId("admin-cli");
    if (!tokenUsername().trim()) {
      setTokenUsername("admin");
    }
    setTokenHeaders('{"Content-Type": "application/x-www-form-urlencoded"}');
    setTokenPath("access_token");
    setTokenHeaderName("Authorization");
    setTokenHeaderPrefix("Bearer ");
    syncFormEncodedBody({
      grantType: "password",
      clientId: "admin-cli",
      user: tokenUsername() || "admin",
      pass: tokenPassword(),
    });
  };

  const startNew = (type: ConnectionType = "http") => {
    setIsNew(true);
    setIsEditing(true);
    setSelectedConnection(null);
    resetForm();
    setConnType(type);

    if (type === "oauth") {
      setName("New Auth Connection");
      setAuthType("oauth");
      setOauthProvider(true);
      setTokenMethod("POST");
      setTokenContentType("application/x-www-form-urlencoded");
      setTokenGrantType("password");
      setTokenAuthScheme("basic");
      setTokenClientId("");
      setTokenClientSecret("");
      setTokenUsername("");
      setTokenPassword("");
      setTokenScope("openid");
      setTokenBody("grant_type=password&scope=openid");
      setTokenHeaders(JSON.stringify({ "Content-Type": "application/x-www-form-urlencoded" }, null, 2));
      setTokenPath("access_token");
      setTokenHeaderName("Authorization");
      setTokenHeaderPrefix("Bearer ");
      setTokenMetadataKey("authorization");
    } else if (type === "http") {
      setName("New HTTP Connection");
      setUrl("https://api.example.com");
      setMethod("GET");
    } else if (type === "grpc") {
      setName("New gRPC Connection");
      setServerAddress("localhost:50051");
    } else if (type === "surrealdb") {
      setName("New SurrealDB Connection");
      setDbUrl("ws://127.0.0.1:8000/rpc");
      setDbNamespace("solidflow");
      setDbDatabase("main");
      setDbTimeoutMs(5000);
    } else if (type === "s3") {
      setName("New S3 Storage Connection");
      setS3Endpoint("https://s3.amazonaws.com");
      setS3Region("us-east-1");
      setS3Bucket("my-bucket");
      setS3ForcePathStyle(true);
    }
  };

  const startEdit = (conn: any) => {
    setIsNew(false);
    setIsEditing(true);
    setSelectedConnection(conn);
    resetForm();

    const type: ConnectionType = conn.type || (conn.bucket ? "s3" : conn.serverAddress ? "grpc" : (conn.namespace || conn.database ? "surrealdb" : "http"));
    setConnType(type);

    setName(conn.name || "");
    setDescription(conn.description || "");
    setTags(Array.isArray(conn.tags) ? conn.tags : []);
    setSecretStorage(
      conn.credentialSecurity === "openbao"
        ? "openbao"
        : conn.secretStorage === "openbao"
          ? "openbao"
          : vaultStatus()?.connected && conn.credentialSecurity === "none"
            ? "openbao"
            : "db"
    );

    // HTTP
    setUrl(conn.url || "");
    setMethod(conn.method || "GET");
    setHeaders(typeof conn.headers === "object" ? JSON.stringify(conn.headers, null, 2) : (conn.headers || "{}"));
    setCaId(conn.caId || "");

    // Auth
    setAuthType(conn.authType || (conn.tokenPath ? "oauth" : "none"));
    setUsername(conn.username || "");
    setPassword(conn.password || "");
    setBearerToken(conn.bearerToken || "");

    // Token Fetch
    setTokenUrl(conn.tokenUrl || (conn.authType === "oauth" ? conn.url : ""));
    setTokenMethod(conn.tokenMethod || "POST");
    setTokenAuthScheme(conn.tokenAuthScheme || conn.authScheme || "none");
    setTokenUsername(conn.tokenUsername || "");
    setTokenPassword(conn.tokenPassword || "");
    setTokenBearerToken(conn.tokenBearerToken || "");
    const rawTBody = typeof conn.tokenBody === "object" ? JSON.stringify(conn.tokenBody, null, 2) : (conn.tokenBody || conn.body || "{}");
    const rawTHeaders = typeof conn.tokenHeaders === "object" ? JSON.stringify(conn.tokenHeaders, null, 2) : (conn.tokenHeaders || "{}");
    const inferredFormEncoded =
      conn.tokenContentType === "application/x-www-form-urlencoded" ||
      Boolean(conn.tokenGrantType) ||
      Boolean(conn.tokenClientId) ||
      (typeof rawTBody === "string" && rawTBody.trim() && !rawTBody.trim().startsWith("{") && rawTBody.includes("=")) ||
      rawTHeaders.toLowerCase().includes("application/x-www-form-urlencoded");
    setTokenContentType(inferredFormEncoded ? "application/x-www-form-urlencoded" : (conn.tokenContentType || "application/json"));
    setTokenGrantType(conn.tokenGrantType || (inferredFormEncoded ? "password" : "custom"));
    setTokenClientId(conn.tokenClientId || (inferredFormEncoded ? "admin-cli" : ""));
    setTokenClientSecret(conn.tokenClientSecret || "");
    setTokenScope(conn.tokenScope || "");
    setTokenBody(rawTBody);
    setTokenHeaders(rawTHeaders);
    setTokenPath(conn.tokenPath || "access_token");
    setTokenHeaderName(conn.tokenHeaderName || "Authorization");
    setTokenHeaderPrefix(conn.tokenHeaderPrefix !== undefined ? conn.tokenHeaderPrefix : "Bearer ");
    setTokenMetadataKey(conn.tokenMetadataKey || "authorization");
    setOauthProvider(conn.oauthProvider !== undefined ? Boolean(conn.oauthProvider) : (conn.authType === "oauth" && Boolean(conn.tokenUrl)));

    // gRPC
    setServerAddress(conn.serverAddress || "");
    setUseTls(!!conn.useTls);
    setAcceptInvalidCert(!!conn.acceptInvalidCert);
    setProtoId(conn.protoId || "");
    setGrpcMetadata(typeof conn.metadata === "object" ? JSON.stringify(conn.metadata, null, 2) : (conn.metadata || "{}"));

    // SurrealDB
    setDbUrl(conn.url || "ws://127.0.0.1:8000/rpc");
    setDbUsername(conn.username || "root");
    setDbPassword(conn.password || "");
    setDbNamespace(conn.namespace || "solidflow");
    setDbDatabase(conn.database || "main");
    setDbAuthLevel((conn.authLevel as SurrealAuthLevel) || "auto");
    setDbTimeoutMs(conn.timeoutMs || 5000);

    // S3
    setS3Endpoint(conn.endpoint || conn.url || "https://s3.amazonaws.com");
    setS3Region(conn.region || "us-east-1");
    setS3Bucket(conn.bucket || "");
    setS3AccessKeyId(conn.accessKeyId || "");
    setS3SecretAccessKey(conn.secretAccessKey || "");
    setS3SessionToken(conn.sessionToken || "");
    setS3Prefix(conn.prefix || "");
    setS3ForcePathStyle(conn.forcePathStyle !== undefined ? Boolean(conn.forcePathStyle) : true);

    setTestResult(null);
  };

  const cancelEdit = () => {
    setIsEditing(false);
    setIsNew(false);
    setSelectedConnection(null);
    setTestResult(null);
    setIsReflecting(false);
    setReflectionResult(null);
    setReflectionError(null);
  };

  const getPayload = () => {
    const type = connType();
    const base = {
      name: name().trim(),
      type,
      description: description().trim() || undefined,
      tags: tags(),
      secretStorage: secretStorage(),
    };

    const isFormOAuth = (type === "oauth" || authType() === "oauth") && tokenContentType() === "application/x-www-form-urlencoded";

    if (type === "oauth") {
      return {
        ...base,
        authType: "oauth" as const,
        oauthProvider: true,
        caId: caId() || undefined,
        acceptInvalidCert: caId() === "accept_all" || acceptInvalidCert() || undefined,
        tokenUrl: tokenUrl().trim(),
        tokenMethod: tokenMethod(),
        tokenAuthScheme: tokenAuthScheme(),
        tokenUsername: tokenUsername().trim() || undefined,
        tokenPassword: tokenPassword() || undefined,
        tokenBearerToken: tokenAuthScheme() === "bearer" ? (tokenBearerToken() || undefined) : undefined,
        tokenContentType: tokenContentType(),
        tokenGrantType: isFormOAuth ? tokenGrantType() : undefined,
        tokenClientId: isFormOAuth ? (tokenClientId().trim() || undefined) : undefined,
        tokenClientSecret: isFormOAuth && tokenClientSecret() ? tokenClientSecret() : undefined,
        tokenScope: isFormOAuth && tokenScope().trim() ? tokenScope().trim() : undefined,
        tokenBody: tokenBody(),
        tokenHeaders: tokenHeaders(),
        tokenPath: tokenPath() || "access_token",
        tokenHeaderName: tokenHeaderName() || "Authorization",
        tokenHeaderPrefix: tokenHeaderPrefix(),
        tokenMetadataKey: tokenMetadataKey() || "authorization",
      };
    } else if (type === "http") {
      return {
        ...base,
        url: url().trim() || (authType() === "oauth" ? tokenUrl().trim() : ""),
        method: method(),
        headers: headers(),
        authType: authType(),
        username: authType() === "basic" ? username() : undefined,
        password: authType() === "basic" ? password() : undefined,
        bearerToken: authType() === "bearer" ? bearerToken() : undefined,
        caId: caId() || undefined,
        // Pre-request token fields
        tokenUrl: authType() === "oauth" ? tokenUrl().trim() : undefined,
        tokenMethod: authType() === "oauth" ? tokenMethod() : undefined,
        tokenAuthScheme: authType() === "oauth" ? tokenAuthScheme() : undefined,
        tokenUsername:
          authType() === "oauth" && (tokenAuthScheme() === "basic" || isFormOAuth)
            ? tokenUsername()
            : undefined,
        tokenPassword:
          authType() === "oauth" && (tokenAuthScheme() === "basic" || isFormOAuth)
            ? tokenPassword()
            : undefined,
        tokenBearerToken: authType() === "oauth" && tokenAuthScheme() === "bearer" ? tokenBearerToken() : undefined,
        tokenContentType: authType() === "oauth" ? tokenContentType() : undefined,
        tokenGrantType: isFormOAuth ? tokenGrantType() : undefined,
        tokenClientId: isFormOAuth ? tokenClientId() : undefined,
        tokenClientSecret: isFormOAuth && tokenClientSecret() ? tokenClientSecret() : undefined,
        tokenScope: isFormOAuth && tokenScope() ? tokenScope() : undefined,
        tokenBody: authType() === "oauth" ? tokenBody() : undefined,
        tokenHeaders: authType() === "oauth" ? tokenHeaders() : undefined,
        tokenPath: authType() === "oauth" ? tokenPath() : undefined,
        tokenHeaderName: authType() === "oauth" ? tokenHeaderName() : undefined,
        tokenHeaderPrefix: authType() === "oauth" ? tokenHeaderPrefix() : undefined,
        oauthProvider: authType() === "oauth" ? oauthProvider() : false,
      };
    } else if (type === "grpc") {
      return {
        ...base,
        serverAddress: serverAddress().trim(),
        useTls: useTls(),
        caId: useTls() ? (caId() || undefined) : undefined,
        acceptInvalidCert: useTls() ? acceptInvalidCert() : undefined,
        protoId: protoId() || undefined,
        metadata: grpcMetadata(),
        authType: authType(),
        username: authType() === "basic" ? username() : undefined,
        password: authType() === "basic" ? password() : undefined,
        bearerToken: authType() === "bearer" ? bearerToken() : undefined,
        // Pre-request token fields
        tokenUrl: authType() === "oauth" ? tokenUrl().trim() : undefined,
        tokenMethod: authType() === "oauth" ? tokenMethod() : undefined,
        tokenAuthScheme: authType() === "oauth" ? tokenAuthScheme() : undefined,
        tokenUsername:
          authType() === "oauth" && (tokenAuthScheme() === "basic" || isFormOAuth)
            ? tokenUsername()
            : undefined,
        tokenPassword:
          authType() === "oauth" && (tokenAuthScheme() === "basic" || isFormOAuth)
            ? tokenPassword()
            : undefined,
        tokenBearerToken: authType() === "oauth" && tokenAuthScheme() === "bearer" ? tokenBearerToken() : undefined,
        tokenContentType: authType() === "oauth" ? tokenContentType() : undefined,
        tokenGrantType: isFormOAuth ? tokenGrantType() : undefined,
        tokenClientId: isFormOAuth ? tokenClientId() : undefined,
        tokenClientSecret: isFormOAuth && tokenClientSecret() ? tokenClientSecret() : undefined,
        tokenScope: isFormOAuth && tokenScope() ? tokenScope() : undefined,
        tokenBody: authType() === "oauth" ? tokenBody() : undefined,
        tokenHeaders: authType() === "oauth" ? tokenHeaders() : undefined,
        tokenPath: authType() === "oauth" ? tokenPath() : undefined,
        tokenMetadataKey: authType() === "oauth" ? tokenMetadataKey() : undefined,
        tokenHeaderPrefix: authType() === "oauth" ? tokenHeaderPrefix() : undefined,
        oauthProvider: authType() === "oauth" ? oauthProvider() : false,
      };
    } else if (type === "s3") {
      return {
        ...base,
        endpoint: s3Endpoint().trim() || "https://s3.amazonaws.com",
        region: s3Region().trim() || "us-east-1",
        bucket: s3Bucket().trim().replace(/^s3:\/\//i, "").replace(/\/+$/, ""),
        accessKeyId: s3AccessKeyId().trim() || undefined,
        secretAccessKey: s3SecretAccessKey() || undefined,
        sessionToken: s3SessionToken().trim() || undefined,
        prefix: s3Prefix().trim() || undefined,
        forcePathStyle: s3ForcePathStyle(),
        caId: caId() || undefined,
        acceptInvalidCert: acceptInvalidCert(),
      };
    } else {
      return {
        ...base,
        url: dbUrl().trim(),
        username: dbUsername().trim() || undefined,
        password: dbPassword() || undefined,
        namespace: dbNamespace().trim() || undefined,
        database: dbDatabase().trim() || undefined,
        authLevel: dbAuthLevel() || "auto",
        timeoutMs: dbTimeoutMs() ? Number(dbTimeoutMs()) : 5000,
      };
    }
  };

  const testTokenOnly = async () => {
    setIsTestingToken(true);
    setTestResult(null);
    try {
      const payload = getPayload();
      const bodyPayload = selectedConnection()?.id
        ? { ...payload, connectionId: selectedConnection()?.id }
        : payload;
      const res = await fetch("/api/connections/test-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(15000),
      });
      const json = await res.json();
      setTestResult({
        ...json,
        message: json.success
          ? `Successfully fetched access_token from IDP (${json.latencyMs ?? 0}ms).`
          : undefined,
      });
      if (json.success && selectedConnection()?.id) {
        refetch();
      }
    } catch (e: any) {
      setTestResult({ success: false, error: e.message });
    } finally {
      setIsTestingToken(false);
    }
  };

  const testConnection = async () => {
    setIsTesting(true);
    setTestResult(null);

    try {
      const payload = getPayload();
      const bodyPayload = selectedConnection()?.id
        ? { ...payload, connectionId: selectedConnection()?.id }
        : payload;
      const clientTimeoutMs = ((payload as any).timeoutMs || 5000) + 3000;
      const res = await fetch("/api/connections/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(clientTimeoutMs),
      });
      const json = await res.json();
      setTestResult(json);
    } catch (e: any) {
      setTestResult({ success: false, error: e.message });
    } finally {
      setIsTesting(false);
    }
  };

  const testAuthentication = async () => {
    setIsTestingAuth(true);
    setTestResult(null);

    try {
      const payload = getPayload();
      const bodyPayload = selectedConnection()?.id
        ? { ...payload, connectionId: selectedConnection()?.id }
        : payload;
      const clientTimeoutMs = Math.max(((payload as any).timeoutMs || 5000) + 5000, 15000);
      const res = await fetch("/api/connections/test-auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(clientTimeoutMs),
      });
      const json = await res.json();
      setTestResult(json);
      if (json.success && json.oauthVerifiedAt && selectedConnection()?.id) {
        setSelectedConnection((prev: any) =>
          prev ? { ...prev, oauthVerifiedAt: json.oauthVerifiedAt, oauthLastError: null } : prev
        );
        refetch();
      }
    } catch (e: any) {
      setTestResult({ success: false, authTest: true, error: e.message });
    } finally {
      setIsTestingAuth(false);
    }
  };

  const testConnectionFromCard = async (conn: any, e: Event) => {
    e.preventDefault();
    e.stopPropagation();

    const id = conn.id;
    setInlineTestingId(id);

    try {
      const clientTimeoutMs = (conn.timeoutMs || 5000) + 3000;
      const res = await fetch("/api/connections/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ connectionId: id }),
        signal: AbortSignal.timeout(clientTimeoutMs),
      });
      const json = await res.json();
      setCardTestResults((prev) => ({ ...prev, [id]: json }));
    } catch (e: any) {
      setCardTestResults((prev) => ({ ...prev, [id]: { success: false, error: e.message } }));
    } finally {
      setInlineTestingId(null);
    }
  };

  const fetchReflection = async () => {
    setIsReflecting(true);
    setReflectionResult(null);
    setReflectionError(null);

    try {
      const payload = getPayload();
      const addr = (payload as any).serverAddress;
      if (!addr) {
        setReflectionError("Please provide a Server Address first (host:port).");
        return;
      }
      const connId = selectedConnection()?.id;
      const targetId = connId ? connId.replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim() : "adhoc";
      const res = await fetch(`/api/connections/${encodeURIComponent(targetId)}/reflection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
      const json = await res.json();
      if (!json.success) {
        setReflectionError(json.error || "Server reflection failed");
      } else {
        setReflectionResult(json.data);
      }
    } catch (e: any) {
      setReflectionError(e.message || "Failed to contact server for reflection");
    } finally {
      setIsReflecting(false);
    }
  };

  const inspectConnectionFromCard = async (conn: any, e: Event) => {
    e.preventDefault();
    e.stopPropagation();

    setInspectingConn(conn);
    setIsInspectLoading(true);
    setInspectResult(null);
    setInspectError(null);
    setInspectFilter("");

    try {
      const id = (conn.id || "").replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
      const res = await fetch(`/api/connections/${encodeURIComponent(id)}/reflection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(conn),
        signal: AbortSignal.timeout(10000),
      });
      const json = await res.json();
      if (!json.success) {
        setInspectError(json.error || "Server reflection unavailable");
      } else {
        setInspectResult(json.data);
      }
    } catch (e: any) {
      setInspectError(e.message || "Failed to inspect reflection");
    } finally {
      setIsInspectLoading(false);
    }
  };

  const closeInspection = () => {
    setInspectingConn(null);
    setInspectResult(null);
    setInspectError(null);
  };

  const filteredInspectedServices = createMemo(() => {
    const data = inspectResult();
    const services = data?.parsedProto?.services || [];
    const query = inspectFilter().toLowerCase().trim();
    if (!query) return services;

    return services.filter((s: any) => {
      const matchService = (s.fullName || s.name || "").toLowerCase().includes(query);
      const matchMethods = (s.methods || []).some((m: any) =>
        (m.name || "").toLowerCase().includes(query) ||
        (m.requestType || "").toLowerCase().includes(query) ||
        (m.responseType || "").toLowerCase().includes(query)
      );
      return matchService || matchMethods;
    });
  });

  const browseS3Objects = async () => {
    setIsBrowsingS3(true);
    setS3BrowseResult(null);
    setS3BrowseError(null);

    try {
      const payload = getPayload();
      if (!(payload as any).bucket) {
        setS3BrowseError("Please enter a Bucket Name first.");
        return;
      }
      const connId = selectedConnection()?.id;
      const targetId = connId ? connId.replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim() : "adhoc";
      const res = await fetch(`/api/connections/${encodeURIComponent(targetId)}/s3-objects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
      const json = await res.json();
      if (!json.success) {
        setS3BrowseError(json.error || "Failed to list S3 bucket objects");
      } else {
        setS3BrowseResult(json.data);
      }
    } catch (e: any) {
      setS3BrowseError(e.message || "Failed to contact S3 endpoint");
    } finally {
      setIsBrowsingS3(false);
    }
  };

  const saveConnection = async () => {
    if (!name().trim()) {
      alert("Connection Name is required.");
      return;
    }

    if (connType() === "oauth" && !tokenUrl().trim()) {
      alert("Token Endpoint URL is required for an Auth Connection.");
      return;
    }

    if (connType() === "http" && !url().trim() && !(authType() === "oauth" && tokenUrl().trim())) {
      alert("URL (or Token Endpoint URL when using Pre-request OAuth) is required for HTTP connection.");
      return;
    }

    if (connType() === "grpc" && !serverAddress().trim()) {
      alert("Server Address is required for gRPC connection.");
      return;
    }

    if (connType() === "surrealdb" && !dbUrl().trim()) {
      alert("Database URL is required for SurrealDB connection.");
      return;
    }

    if (connType() === "s3" && !s3Bucket().trim()) {
      alert("Bucket Name is required for S3 connection.");
      return;
    }

    setIsSaving(true);
    try {
      const payload = getPayload();
      const connId = selectedConnection()?.id;
      const endpoint = isNew() ? "/api/connections" : `/api/connections/${connId.includes(":") ? connId.split(":")[1] : connId}`;
      const httpMethod = isNew() ? "POST" : "PUT";

      const res = await fetch(endpoint, {
        method: httpMethod,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();

      if (json.success) {
        setIsEditing(false);
        setIsNew(false);
        window.dispatchEvent(new CustomEvent("user-groups-changed"));
        refetch();
        refetchEncryption();
      } else {
        alert("Failed to save connection: " + json.error);
      }
    } catch (e: any) {
      alert("Error saving connection: " + e.message);
    } finally {
      setIsSaving(false);
    }
  };

  const deleteConnection = async (id: string, e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!confirm("Are you sure you want to delete this connection?")) return;

    setIsDeleting(id);
    try {
      const connDbId = id.includes(":") ? id.split(":")[1] : id;
      const res = await fetch(`/api/connections/${connDbId}`, { method: "DELETE" });
      const json = await res.json();
      if (json.success) {
        if (selectedConnection()?.id === id) {
          setIsEditing(false);
        }
        refetch();
      } else {
        alert("Failed to delete connection: " + json.error);
      }
    } catch (e: any) {
      alert("Error deleting connection: " + e.message);
    } finally {
      setIsDeleting(null);
    }
  };

  const openVaultModal = () => {
    const st = vaultStatus();
    setVaultUrl(st?.url || "http://127.0.0.1:8200");
    setVaultToken(st?.hasToken ? "********" : "");
    setVaultMount(st?.mount || "secret");
    setVaultNamespace(st?.namespace || "");
    setVaultCaId(st?.caId || "");
    setVaultAcceptInvalidCert(Boolean(st?.acceptInvalidCert));
    setVaultModalFeedback(null);
    setIsVaultModalOpen(true);
  };

  const testVaultSettings = async () => {
    setIsTestingVault(true);
    setVaultModalFeedback(null);
    try {
      const res = await fetch("/api/vault", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test",
          url: vaultUrl(),
          token: vaultToken(),
          mount: vaultMount(),
          namespace: vaultNamespace(),
          caId: vaultCaId(),
          acceptInvalidCert: vaultAcceptInvalidCert(),
        }),
      });
      const json = await res.json();
      if (json.connected) {
        setVaultModalFeedback({
          ok: true,
          message: `Connected to OpenBao (${json.version || "KV v2"}) at ${json.url}, mount "${json.mount}".`,
        });
      } else {
        setVaultModalFeedback({
          ok: false,
          message: json.error || "Failed to connect to OpenBao.",
        });
      }
    } catch (e: any) {
      setVaultModalFeedback({ ok: false, message: e.message || "OpenBao test failed" });
    } finally {
      setIsTestingVault(false);
    }
  };

  const saveVaultSettings = async () => {
    setIsSavingVault(true);
    setVaultModalFeedback(null);
    try {
      const res = await fetch("/api/vault", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save",
          url: vaultUrl(),
          token: vaultToken(),
          mount: vaultMount(),
          namespace: vaultNamespace(),
          caId: vaultCaId(),
          acceptInvalidCert: vaultAcceptInvalidCert(),
        }),
      });
      const json = await res.json();
      await refetchVault();
      if (json.connected) {
        setVaultModalFeedback({
          ok: true,
          message: "OpenBao configuration saved and verified.",
        });
      } else {
        setVaultModalFeedback({
          ok: false,
          message: json.error || "Saved configuration, but OpenBao is currently unreachable.",
        });
      }
    } catch (e: any) {
      setVaultModalFeedback({ ok: false, message: e.message || "Failed to save OpenBao settings" });
    } finally {
      setIsSavingVault(false);
    }
  };

  const migrateAllSecretsToVault = async () => {
    setIsMigratingVault(true);
    setVaultModalFeedback(null);
    try {
      const res = await fetch("/api/vault", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "migrate_all" }),
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setVaultModalFeedback({ ok: true, message: json.message });
        refetch();
        refetchEncryption();
      } else {
        setVaultModalFeedback({ ok: false, message: json.error || "Migration failed" });
      }
    } catch (e: any) {
      setVaultModalFeedback({ ok: false, message: e.message || "Migration failed" });
    } finally {
      setIsMigratingVault(false);
    }
  };

  const migrateSingleConnectionToOpenBao = async (conn: any, e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!vaultStatus()?.connected) {
      openVaultModal();
      return;
    }
    const connId = conn.id;
    const dbId = connId.includes(":") ? connId.split(":")[1] : connId;
    setMigratingConnId(connId);
    try {
      const res = await fetch(`/api/connections/${dbId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...conn,
          secretStorage: "openbao",
        }),
      });
      const json = await res.json();
      if (json.success) {
        refetch();
        refetchEncryption();
      } else {
        alert("Failed to migrate credentials to OpenBao: " + json.error);
      }
    } catch (err: any) {
      alert("Error migrating connection to OpenBao: " + err.message);
    } finally {
      setMigratingConnId(null);
    }
  };

  const openEncryptionModal = () => {
    setRotationFeedback(null);
    refetchEncryption();
    setIsEncryptionModalOpen(true);
  };

  const runKeyRotation = async () => {
    setIsRotatingKeys(true);
    setRotationFeedback(null);
    try {
      const res = await fetch("/api/encryption/rotate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: rotationMode(),
          includeLegacyCleartext: rotateIncludeCleartext(),
          dryRun: rotateDryRun(),
        }),
      });
      const json = await res.json();
      if (json.ok || json.success) {
        const prefix = json.dryRun ? "[Dry Run] " : "";
        const vaultMsg = json.vaultConfigRotated ? " · Vault token rotated" : "";
        setRotationFeedback({
          ok: true,
          message: `${prefix}Active key ${json.activeKeyVersion}: rotated ${json.rotatedCount} encrypted record(s), encrypted ${json.migratedCleartextCount} legacy cleartext record(s), skipped ${json.skippedCount}${vaultMsg}. Remaining outdated: ${json.remainingOutdatedCount}.`,
        });
        if (!json.dryRun) {
          refetch();
          refetchEncryption();
          refetchVault();
        }
      } else {
        const errDetail = Array.isArray(json.failed) && json.failed.length > 0
          ? ` (${json.failed.length} failed: ${json.failed[0].error})`
          : "";
        setRotationFeedback({
          ok: false,
          message: (json.error || "Key rotation finished with errors") + errDetail,
        });
      }
    } catch (e: any) {
      setRotationFeedback({ ok: false, message: e?.message || "Failed to rotate encryption keys" });
    } finally {
      setIsRotatingKeys(false);
    }
  };

  const SecretFieldBadge = (props: { value: string; compact?: boolean }) => {
    const isRef = () => isVaultSecretRef(props.value);
    const isBaoMode = () => isRef() || secretStorage() === "openbao";
    const isEncMode = () => !isBaoMode() && Boolean(encryptionStatus()?.configured);
    return (
      <Show when={props.value.trim()}>
        <span
          class={`${props.compact ? "text-[9px]" : "text-[10px]"} font-bold px-1.5 py-0.5 rounded border ${
            isBaoMode()
              ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
              : isEncMode()
                ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/30"
                : "bg-amber-500/15 text-amber-300 border-amber-500/30"
          }`}
        >
          {isRef()
            ? "🔒 OpenBao Ref"
            : secretStorage() === "openbao"
              ? "🔒 OpenBao Safe"
              : isEncMode()
                ? `🔐 DB Encrypted (${encryptionStatus()?.activeKeyVersion || "v1"})`
                : "⚠️ DB Cleartext"}
        </span>
      </Show>
    );
  };

  return (
    <main class="mx-auto max-w-7xl 2xl:max-w-[90rem] px-4 sm:px-6 py-12">
      {/* Header */}
      <div class="mb-8 flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 class="text-5xl font-extrabold tracking-tight text-white mb-2">Connections</h1>
          <p class="text-[15px] text-[#8b8b9e]">Manage Auth (OAuth/OIDC), HTTP, gRPC, SurrealDB, and S3 storage connections</p>
        </div>

        <Show when={!isEditing()}>
          <div class="flex flex-wrap items-center gap-2">
            <button
              onClick={openVaultModal}
              class={`rounded-xl border px-3.5 py-2.5 text-xs font-bold flex items-center gap-2 transition-all ${
                vaultStatus()?.connected
                  ? "border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 shadow-lg shadow-emerald-500/5"
                  : "border-[#2a2a3a] bg-[#14141c] hover:bg-[#1b1b26] text-[#8b8b9e] hover:text-white"
              }`}
              title="Configure OpenBao Vault for external secret storage"
            >
              <span>{vaultStatus()?.connected ? "🔒" : "🗄️"}</span>
              <span>
                {vaultStatus()?.connected
                  ? `OpenBao Vault: Connected (${vaultStatus()?.mount || "secret"})`
                  : "OpenBao Vault: Not Connected"}
              </span>
            </button>
            <button
              onClick={openEncryptionModal}
              class={`rounded-xl border px-3.5 py-2.5 text-xs font-bold flex items-center gap-2 transition-all ${
                encryptionStatus()?.configured
                  ? "border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 shadow-lg shadow-cyan-500/5"
                  : "border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 shadow-lg shadow-amber-500/5"
              }`}
              title="Inspect AES-256-GCM DB Envelope Encryption status and rotate master keys"
            >
              <span>{encryptionStatus()?.configured ? "🔐" : "⚠️"}</span>
              <span>
                {encryptionStatus()?.configured
                  ? `DB Encryption: AES-256-GCM (${encryptionStatus()?.activeKeyVersion || "v1"})`
                  : "DB Encryption: Unconfigured"}
              </span>
              <Show
                when={
                  (encryptionStatus()?.stats?.outdatedKeyCount || 0) +
                    (encryptionStatus()?.stats?.legacyCleartextCount || 0) >
                  0
                }
              >
                <span class="rounded-full bg-amber-500/25 border border-amber-500/40 px-1.5 py-0.5 text-[10px] font-bold text-amber-200">
                  {(encryptionStatus()?.stats?.outdatedKeyCount || 0) +
                    (encryptionStatus()?.stats?.legacyCleartextCount || 0)}{" "}
                  to rotate
                </span>
              </Show>
            </button>
            <button
              onClick={() => startNew("oauth")}
              class="rounded-xl border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 font-semibold px-4 py-2.5 text-sm flex items-center gap-2 transition-all shadow-lg shadow-rose-500/5 hover:-translate-y-0.5"
              title="Create a dedicated Auth / OAuth2 connection (saved credentials or empty login template for workflows)"
            >
              <span>🔐</span>
              + Auth
            </button>
            <button
              onClick={() => startNew("http")}
              class="rounded-xl border border-blue-500/30 bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 font-semibold px-4 py-2.5 text-sm flex items-center gap-2 transition-all shadow-lg shadow-blue-500/5 hover:-translate-y-0.5"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
              + HTTP
            </button>
            <button
              onClick={() => startNew("grpc")}
              class="rounded-xl border border-purple-500/30 bg-purple-500/10 hover:bg-purple-500/20 text-purple-400 font-semibold px-4 py-2.5 text-sm flex items-center gap-2 transition-all shadow-lg shadow-purple-500/5 hover:-translate-y-0.5"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path></svg>
              + gRPC
            </button>
            <button
              onClick={() => startNew("surrealdb")}
              class="rounded-xl border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 font-semibold px-4 py-2.5 text-sm flex items-center gap-2 transition-all shadow-lg shadow-emerald-500/5 hover:-translate-y-0.5"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>
              + SurrealDB
            </button>
            <button
              onClick={() => startNew("s3")}
              class="rounded-xl border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 font-semibold px-4 py-2.5 text-sm flex items-center gap-2 transition-all shadow-lg shadow-amber-500/5 hover:-translate-y-0.5"
            >
              <span>🪣</span>
              + S3 Storage
            </button>
          </div>
        </Show>
      </div>

      {/* Filter Tabs & Search Bar */}
      <Show when={!isEditing()}>
        <div class="mb-8 flex flex-col md:flex-row gap-4 items-center justify-between border-b border-[#2a2a3a]/60 pb-6">
          <div class="flex items-center gap-2 overflow-x-auto w-full md:w-auto p-1 bg-[#111118] border border-[#2a2a3a] rounded-xl">
            <button
              onClick={() => setActiveTab("all")}
              class={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2 ${
                activeTab() === "all" ? "bg-blue-600 text-white shadow-lg shadow-blue-500/20" : "text-[#8b8b9e] hover:text-white"
              }`}
            >
              All
              <span class={`px-1.5 py-0.2 text-[10px] rounded-full ${activeTab() === "all" ? "bg-white/20 text-white" : "bg-[#1e1e2e] text-[#8b8b9e]"}`}>
                {connectionCounts().all}
              </span>
            </button>
            <button
              onClick={() => setActiveTab("oauth")}
              class={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2 ${
                activeTab() === "oauth" ? "bg-rose-600 text-white shadow-lg shadow-rose-500/20" : "text-[#8b8b9e] hover:text-white"
              }`}
            >
              <span>🔐</span>
              Auth
              <span class={`px-1.5 py-0.2 text-[10px] rounded-full ${activeTab() === "oauth" ? "bg-white/20 text-white" : "bg-[#1e1e2e] text-[#8b8b9e]"}`}>
                {connectionCounts().oauth}
              </span>
            </button>
            <button
              onClick={() => setActiveTab("http")}
              class={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2 ${
                activeTab() === "http" ? "bg-blue-600 text-white shadow-lg shadow-blue-500/20" : "text-[#8b8b9e] hover:text-white"
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
              HTTP
              <span class={`px-1.5 py-0.2 text-[10px] rounded-full ${activeTab() === "http" ? "bg-white/20 text-white" : "bg-[#1e1e2e] text-[#8b8b9e]"}`}>
                {connectionCounts().http}
              </span>
            </button>
            <button
              onClick={() => setActiveTab("grpc")}
              class={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2 ${
                activeTab() === "grpc" ? "bg-purple-600 text-white shadow-lg shadow-purple-500/20" : "text-[#8b8b9e] hover:text-white"
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path></svg>
              gRPC
              <span class={`px-1.5 py-0.2 text-[10px] rounded-full ${activeTab() === "grpc" ? "bg-white/20 text-white" : "bg-[#1e1e2e] text-[#8b8b9e]"}`}>
                {connectionCounts().grpc}
              </span>
            </button>
            <button
              onClick={() => setActiveTab("surrealdb")}
              class={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2 ${
                activeTab() === "surrealdb" ? "bg-emerald-600 text-white shadow-lg shadow-emerald-500/20" : "text-[#8b8b9e] hover:text-white"
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>
              SurrealDB
              <span class={`px-1.5 py-0.2 text-[10px] rounded-full ${activeTab() === "surrealdb" ? "bg-white/20 text-white" : "bg-[#1e1e2e] text-[#8b8b9e]"}`}>
                {connectionCounts().surrealdb}
              </span>
            </button>
            <button
              onClick={() => setActiveTab("s3")}
              class={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2 ${
                activeTab() === "s3" ? "bg-amber-600 text-white shadow-lg shadow-amber-500/20" : "text-[#8b8b9e] hover:text-white"
              }`}
            >
              <span>🪣</span>
              S3
              <span class={`px-1.5 py-0.2 text-[10px] rounded-full ${activeTab() === "s3" ? "bg-white/20 text-white" : "bg-[#1e1e2e] text-[#8b8b9e]"}`}>
                {connectionCounts().s3}
              </span>
            </button>
          </div>

          <div class="relative w-full md:w-64">
            <input
              type="text"
              placeholder="Search connections..."
              value={searchQuery()}
              onInput={(e) => setSearchQuery(e.currentTarget.value)}
              class="w-full bg-[#111118] border border-[#2a2a3a] rounded-xl px-3.5 py-2 pl-9 text-xs text-white placeholder:text-[#5b5b6e] focus:border-blue-500 focus:outline-none"
            />
            <svg class="absolute left-3 top-2.5 text-[#5b5b6e]" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          </div>
        </div>
      </Show>

      {/* Main Grid: List + Editor */}
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* Connection List */}
        <div class={isEditing() ? "lg:col-span-5 space-y-4" : "lg:col-span-12 space-y-4"}>
          <Show
            when={!connections.loading}
            fallback={
              <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                <div class="h-44 bg-[#111118]/80 rounded-2xl animate-pulse border border-[#1e1e2e]"></div>
                <div class="h-44 bg-[#111118]/80 rounded-2xl animate-pulse border border-[#1e1e2e]"></div>
                <div class="h-44 bg-[#111118]/80 rounded-2xl animate-pulse border border-[#1e1e2e]"></div>
              </div>
            }
          >
            <Show
              when={filteredConnections().length > 0}
              fallback={
                <Show when={!isEditing()}>
                  <div class="card flex flex-col items-center justify-center p-16 text-center border-dashed border-[#2a2a3a]">
                    <div class="mb-6 rounded-full bg-[#1e1e2e] p-6 text-[#5b5b6e]">
                      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                      </svg>
                    </div>
                    <h3 class="mb-2 text-xl font-bold text-white">No connections found</h3>
                    <p class="mb-6 max-w-md text-[#8b8b9e] text-sm">
                      {searchQuery() ? `No connections match "${searchQuery()}".` : "Configure HTTP, gRPC, SurrealDB, or S3 storage connections to use across workflows."}
                    </p>
                    <div class="flex flex-wrap items-center justify-center gap-3">
                      <button onClick={() => startNew("oauth")} class="btn-primary bg-rose-600 hover:bg-rose-700">Add Auth</button>
                      <button onClick={() => startNew("http")} class="btn-primary">Add HTTP</button>
                      <button onClick={() => startNew("grpc")} class="btn-secondary">Add gRPC</button>
                      <button onClick={() => startNew("surrealdb")} class="btn-secondary">Add SurrealDB</button>
                      <button onClick={() => startNew("s3")} class="btn-secondary">Add S3 Storage</button>
                    </div>
                  </div>
                </Show>
              }
            >
              <div class={`grid gap-4 ${isEditing() ? "grid-cols-1" : "grid-cols-1 md:grid-cols-2 lg:grid-cols-3"}`}>
                <For each={filteredConnections()}>
                  {(conn: any) => {
                    const type = conn.type || (conn.bucket ? "s3" : conn.serverAddress ? "grpc" : (conn.namespace || conn.database ? "surrealdb" : "http"));
                    const isSelected = () => selectedConnection()?.id === conn.id;
                    const cardTest = () => cardTestResults()[conn.id];

                    return (
                      <div
                        onClick={() => startEdit(conn)}
                        class={`card p-5 cursor-pointer transition-all duration-300 flex flex-col justify-between group ${
                          isSelected()
                            ? "border-blue-500 bg-blue-500/5 shadow-lg shadow-blue-500/10 ring-1 ring-blue-500"
                            : "hover:border-[#3a3a4a] hover:-translate-y-0.5 hover:shadow-xl"
                        }`}
                      >
                        <div>
                          {/* Card Header: Type Badge + Actions */}
                          <div class="flex items-start justify-between mb-3">
                            <div class="flex items-center gap-2">
                              <Show when={type === "oauth"}>
                                <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30">
                                  <span class="text-sm">🔐</span>
                                </div>
                                <span class="text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider bg-rose-500/15 text-rose-300 border border-rose-500/30">Auth / OAuth</span>
                              </Show>

                              <Show when={type === "http"}>
                                <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-400 ring-1 ring-blue-500/20">
                                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
                                </div>
                                <span class="text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider bg-blue-500/10 text-blue-400 border border-blue-500/20">HTTP</span>
                              </Show>

                              <Show when={type === "grpc"}>
                                <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-purple-500/10 text-purple-400 ring-1 ring-purple-500/20">
                                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path></svg>
                                </div>
                                <span class="text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider bg-purple-500/10 text-purple-400 border border-purple-500/20">gRPC</span>
                              </Show>

                              <Show when={type === "surrealdb"}>
                                <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-400 ring-1 ring-emerald-500/20">
                                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>
                                </div>
                                <span class="text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">SurrealDB</span>
                              </Show>

                              <Show when={type === "s3"}>
                                <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-400 ring-1 ring-amber-500/20">
                                  <span class="text-sm">🪣</span>
                                </div>
                                <span class="text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider bg-amber-500/10 text-amber-400 border border-amber-500/20">S3 Storage</span>
                              </Show>
                            </div>

                            <Show when={conn.permissions?.canDelete !== false}>
                              <button
                                class="text-[#5b5b6e] hover:text-red-400 transition-colors p-1"
                                onClick={(e) => deleteConnection(conn.id, e)}
                                disabled={isDeleting() === conn.id}
                                title="Delete Connection"
                              >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"></path><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path></svg>
                              </button>
                            </Show>
                          </div>

                          {/* Title & Target Details */}
                          <div class="flex items-start justify-between gap-2 mb-1">
                            <h3 class="text-base font-bold text-white group-hover:text-blue-400 transition-colors">{conn.name}</h3>
                            <div class="flex items-center gap-1 shrink-0">
                              <Show when={conn.credentialSecurity === "openbao"}>
                                <span
                                  class="rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-300 flex items-center gap-1"
                                  title="All credentials on this connection are stored encrypted in OpenBao KV v2"
                                >
                                  🔒 OpenBao Safe
                                </span>
                              </Show>
                              <Show when={conn.credentialSecurity === "encrypted"}>
                                <span
                                  class="rounded-md border border-cyan-500/40 bg-cyan-500/15 px-2 py-0.5 text-[10px] font-bold text-cyan-300 flex items-center gap-1"
                                  title={`Credentials encrypted in SurrealDB with AES-256-GCM Envelope Encryption (key ${conn.key_version || "v1"})`}
                                >
                                  🔐 DB Encrypted ({conn.key_version || "v1"})
                                </span>
                                <Show
                                  when={
                                    encryptionStatus()?.activeKeyVersion &&
                                    conn.key_version &&
                                    conn.key_version !== encryptionStatus()?.activeKeyVersion
                                  }
                                >
                                  <span
                                    class="rounded-md border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-200"
                                    title={`Active master key is ${encryptionStatus()?.activeKeyVersion}; click DB Encryption in header to rotate.`}
                                  >
                                    Rotate → {encryptionStatus()?.activeKeyVersion}
                                  </span>
                                </Show>
                              </Show>
                              <Show when={conn.credentialSecurity === "cleartext" || conn.credentialSecurity === "mixed"}>
                                <span
                                  class="rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-bold text-amber-300 flex items-center gap-1"
                                  title="Warning: Legacy unencrypted credentials present in SurrealDB"
                                >
                                  ⚠️ Legacy Cleartext
                                </span>
                              </Show>
                            </div>
                          </div>
                          <Show when={Array.isArray(conn.tags) && conn.tags.length > 0}>
                            <div class="mb-2 flex flex-wrap gap-1">
                              <For each={conn.tags}>
                                {(tag: string) => (
                                  <span class="rounded-full border border-purple-500/30 bg-purple-500/15 px-2 py-0.5 font-mono text-[9px] font-semibold text-purple-300">
                                    {tag}
                                  </span>
                                )}
                              </For>
                            </div>
                          </Show>
                          
                          <Show when={type === "oauth"}>
                            <p class="text-xs font-mono text-[#8b8b9e] break-all line-clamp-1 mb-2">{conn.tokenUrl || conn.url || "(No token endpoint)"}</p>
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <span class="text-[9px] font-bold px-1.5 py-0.5 bg-rose-500/15 text-rose-300 rounded border border-rose-500/30 font-mono">
                                {conn.tokenGrantType || "oauth2"}
                              </span>
                              <Show when={conn.tokenClientId}>
                                <span class="text-[9px] font-mono px-1.5 py-0.5 bg-[#1e1e2e] text-[#c4c4d4] rounded border border-[#2a2a3a]">
                                  client: {conn.tokenClientId}
                                </span>
                              </Show>
                              <Show
                                when={Boolean(conn.tokenUsername && conn.tokenPassword) || conn.tokenGrantType === "client_credentials"}
                                fallback={
                                  <span
                                    class="text-[9px] font-semibold px-1.5 py-0.5 bg-indigo-500/15 text-indigo-300 rounded border border-indigo-500/30"
                                    title="Credentials are left empty — fill via {{ variables }} in Workflow Authentication steps or Dashboard forms"
                                  >
                                    🧩 Workflow Template (Vars)
                                  </span>
                                }
                              >
                                <span class="text-[9px] font-medium px-1.5 py-0.5 bg-emerald-500/10 text-emerald-300 rounded border border-emerald-500/20">
                                  Creds Saved
                                </span>
                              </Show>
                              <Show when={conn.oauthVerifiedAt}>
                                <span class="text-[9px] font-medium px-1.5 py-0.5 bg-emerald-500/15 text-emerald-300 rounded border border-emerald-500/30 flex items-center gap-1" title={`Token verified at ${conn.oauthVerifiedAt}`}>
                                  <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> Verified
                                </span>
                              </Show>
                            </div>
                          </Show>

                          <Show when={type === "http"}>
                            <p class="text-xs font-mono text-[#8b8b9e] break-all line-clamp-1 mb-2">{conn.url}</p>
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <span class="text-[9px] font-bold px-1.5 py-0.5 bg-[#1e1e2e] text-[#8b8b9e] rounded border border-[#2a2a3a] uppercase">{conn.method || "GET"}</span>
                              <Show when={isOAuthProvider(conn)}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-amber-500/15 text-amber-300 rounded border border-amber-500/30 flex items-center gap-1">
                                  <span>🔑</span> OAuth Provider
                                </span>
                                <Show when={conn.oauthVerifiedAt}>
                                  <span class="text-[9px] font-medium px-1.5 py-0.5 bg-emerald-500/15 text-emerald-300 rounded border border-emerald-500/30 flex items-center gap-1" title={`Token verified at ${conn.oauthVerifiedAt}`}>
                                    <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> Verified
                                  </span>
                                </Show>
                                <Show when={!conn.oauthVerifiedAt}>
                                  <span class="text-[9px] font-medium px-1.5 py-0.5 bg-amber-500/10 text-amber-400/80 rounded border border-amber-500/20">
                                    ⚠ Not tested
                                  </span>
                                </Show>
                              </Show>
                              <Show when={conn.authType === "basic"}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-blue-500/10 text-blue-400 rounded border border-blue-500/20">Basic Auth</span>
                              </Show>
                              <Show when={conn.authType === "bearer"}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-purple-500/10 text-purple-400 rounded border border-purple-500/20">Bearer Token</span>
                              </Show>
                            </div>
                          </Show>

                          <Show when={type === "grpc"}>
                            <p class="text-xs font-mono text-[#8b8b9e] break-all line-clamp-1 mb-2">{conn.serverAddress}</p>
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <span class={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${conn.useTls ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20" : "bg-[#1e1e2e] text-[#8b8b9e] border-[#2a2a3a]"}`}>
                                {conn.useTls ? "TLS" : "Insecure"}
                              </span>
                              <Show when={conn.authType === "basic"}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-blue-500/10 text-blue-400 rounded border border-blue-500/20">Basic Auth</span>
                              </Show>
                              <Show when={conn.authType === "bearer"}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-purple-500/10 text-purple-400 rounded border border-purple-500/20">Bearer Token</span>
                              </Show>
                              <Show when={isOAuthProvider(conn)}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-amber-500/15 text-amber-300 rounded border border-amber-500/30 flex items-center gap-1">
                                  <span>🔑</span> OAuth Provider
                                </span>
                                <Show when={conn.oauthVerifiedAt}>
                                  <span class="text-[9px] font-medium px-1.5 py-0.5 bg-emerald-500/15 text-emerald-300 rounded border border-emerald-500/30 flex items-center gap-1" title={`Token verified at ${conn.oauthVerifiedAt}`}>
                                    <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> Verified
                                  </span>
                                </Show>
                                <Show when={!conn.oauthVerifiedAt}>
                                  <span class="text-[9px] font-medium px-1.5 py-0.5 bg-amber-500/10 text-amber-400/80 rounded border border-amber-500/20">
                                    ⚠ Not tested
                                  </span>
                                </Show>
                              </Show>
                              <Show when={conn.protoId}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-purple-500/10 text-purple-400 rounded border border-purple-500/20">Proto Linked</span>
                              </Show>
                            </div>
                          </Show>

                          <Show when={type === "surrealdb"}>
                            <p class="text-xs font-mono text-[#8b8b9e] break-all line-clamp-1 mb-2">{conn.url}</p>
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <span class="text-[9px] font-bold px-1.5 py-0.5 bg-emerald-500/10 text-emerald-400 rounded border border-emerald-500/20 font-mono">
                                NS: {conn.namespace || "solidflow"} / DB: {conn.database || "main"}
                              </span>
                              <span class="text-[9px] font-bold px-1.5 py-0.5 bg-cyan-500/10 text-cyan-300 rounded border border-cyan-500/20 font-mono uppercase">
                                User: {conn.authLevel || "auto"}
                              </span>
                              <Show when={conn.timeoutMs}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-[#1e1e2e] text-[#8b8b9e] rounded border border-[#2a2a3a] font-mono">
                                  {conn.timeoutMs}ms
                                </span>
                              </Show>
                            </div>
                          </Show>

                          <Show when={type === "s3"}>
                            <p class="text-xs font-mono text-amber-300 break-all line-clamp-1 mb-1">s3://{conn.bucket}{conn.prefix ? `/${conn.prefix.replace(/^\/+/, "")}` : ""}</p>
                            <p class="text-[11px] font-mono text-[#8b8b9e] break-all line-clamp-1 mb-2">{conn.endpoint}</p>
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <span class="text-[9px] font-bold px-1.5 py-0.5 bg-amber-500/10 text-amber-400 rounded border border-amber-500/20 font-mono">
                                {conn.region || "us-east-1"}
                              </span>
                              <Show when={conn.forcePathStyle !== false}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-[#1e1e2e] text-[#8b8b9e] rounded border border-[#2a2a3a]">
                                  Path-Style
                                </span>
                              </Show>
                              <Show when={conn.accessKeyId}>
                                <span class="text-[9px] font-bold px-1.5 py-0.5 bg-blue-500/10 text-blue-400 rounded border border-blue-500/20">
                                  SigV4 Keys
                                </span>
                              </Show>
                            </div>
                          </Show>
                        </div>

                        {/* Card Footer: Quick Test Result & Button */}
                        <div class="mt-4 pt-3 border-t border-[#2a2a3a]/40 flex items-center justify-between">
                          <Show
                            when={cardTest()}
                            fallback={<span class="text-[10px] text-[#5b5b6e]">Click to edit / configure</span>}
                          >
                            <div class="flex items-center gap-1 text-[10px]">
                              <Show when={cardTest().success} fallback={<span class="text-red-400 font-bold">✗ Failed</span>}>
                                <span class="text-emerald-400 font-bold flex items-center gap-1">
                                  <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                                  ✓ Connected ({cardTest().latencyMs}ms)
                                </span>
                              </Show>
                            </div>
                          </Show>

                          <div class="flex items-center gap-1.5">
                            <Show when={(conn.credentialSecurity === "cleartext" || conn.credentialSecurity === "mixed") && vaultStatus()?.connected}>
                              <button
                                onClick={(e) => migrateSingleConnectionToOpenBao(conn, e)}
                                disabled={migratingConnId() === conn.id}
                                class="px-2 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-[10px] font-semibold border border-emerald-500/30 transition-colors flex items-center gap-1 disabled:opacity-50"
                                title="Offload cleartext password/token from SurrealDB into OpenBao Vault"
                              >
                                {migratingConnId() === conn.id ? "Securing..." : "🔒 Move to OpenBao"}
                              </button>
                            </Show>
                            <Show when={type === "grpc"}>
                              <button
                                onClick={(e) => inspectConnectionFromCard(conn, e)}
                                class="px-2 py-1 rounded bg-purple-500/10 hover:bg-purple-500/20 text-purple-300 hover:text-white text-[10px] font-semibold border border-purple-500/20 transition-colors flex items-center gap-1"
                                title="Inspect Services & Methods via gRPC Reflection"
                              >
                                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
                                Services
                              </button>
                            </Show>

                            <button
                              onClick={(e) => testConnectionFromCard(conn, e)}
                              disabled={inlineTestingId() === conn.id}
                              class="px-2.5 py-1 rounded bg-[#1e1e2e] hover:bg-[#2a2a3a] text-[#8b8b9e] hover:text-white text-[10px] font-semibold border border-[#2a2a3a] transition-colors flex items-center gap-1 disabled:opacity-50"
                            >
                              <Show when={inlineTestingId() === conn.id} fallback="Test">
                                <svg class="animate-spin h-3 w-3 text-blue-400" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                                Testing...
                              </Show>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </Show>
        </div>

        {/* Connection Editor Form */}
        <Show when={isEditing()}>
          <div class="lg:col-span-7 card p-6 space-y-6">
            <div class="flex items-start justify-between border-b border-[#2a2a3a]/60 pb-4">
              <div>
                <h2 class="text-xl font-bold text-white mb-1">
                  {isNew()
                    ? `New ${connType() === "oauth" ? "Auth (OAuth)" : connType().toUpperCase()} Connection`
                    : `Edit Connection: ${name() || "Untitled"}`}
                </h2>
                <p class="text-xs text-[#8b8b9e]">Configure protocol settings, credentials, and authentication</p>
              </div>

              {/* Type Switcher (only when creating new) */}
              <Show when={isNew()}>
                <div class="flex flex-wrap p-1 bg-[#151520] border border-[#2a2a3a] rounded-lg">
                  <button
                    onClick={() => {
                      setConnType("oauth");
                      setAuthType("oauth");
                      setOauthProvider(true);
                    }}
                    class={`px-3 py-1 text-xs font-bold rounded transition-all ${connType() === "oauth" ? "bg-rose-600 text-white" : "text-rose-300/80 hover:text-white"}`}
                  >
                    🔐 Auth
                  </button>
                  <button
                    onClick={() => setConnType("http")}
                    class={`px-3 py-1 text-xs font-bold rounded transition-all ${connType() === "http" ? "bg-blue-600 text-white" : "text-[#8b8b9e] hover:text-white"}`}
                  >
                    HTTP
                  </button>
                  <button
                    onClick={() => setConnType("grpc")}
                    class={`px-3 py-1 text-xs font-bold rounded transition-all ${connType() === "grpc" ? "bg-purple-600 text-white" : "text-[#8b8b9e] hover:text-white"}`}
                  >
                    gRPC
                  </button>
                  <button
                    onClick={() => setConnType("surrealdb")}
                    class={`px-3 py-1 text-xs font-bold rounded transition-all ${connType() === "surrealdb" ? "bg-emerald-600 text-white" : "text-[#8b8b9e] hover:text-white"}`}
                  >
                    SurrealDB
                  </button>
                  <button
                    onClick={() => setConnType("s3")}
                    class={`px-3 py-1 text-xs font-bold rounded transition-all ${connType() === "s3" ? "bg-amber-600 text-white" : "text-[#8b8b9e] hover:text-white"}`}
                  >
                    S3
                  </button>
                </div>
              </Show>
            </div>

            <div class="space-y-4">
              {/* Common Name & Description */}
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Connection Name *</label>
                  <input
                    type="text"
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                    value={name()}
                    onInput={(e) => setName(e.currentTarget.value)}
                    placeholder="e.g. Stripe API or Production SurrealDB"
                  />
                </div>
                <div>
                  <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Description (Optional)</label>
                  <input
                    type="text"
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                    value={description()}
                    onInput={(e) => setDescription(e.currentTarget.value)}
                    placeholder="Brief description of this connection"
                  />
                </div>
              </div>
              <div>
                <label class="mb-1.5 block text-xs font-medium text-[#8b8b9e]">Group Tags (Sharing & RBAC)</label>
                <ResourceTagEditor tags={tags()} onChange={setTags} />
              </div>

              {/* ---------------- CREDENTIAL STORAGE MODE (OPENBAO VS DB ENCRYPTED) ---------------- */}
              <div class={`p-4 rounded-xl border space-y-2.5 ${
                secretStorage() === "openbao"
                  ? "bg-emerald-500/5 border-emerald-500/30"
                  : encryptionStatus()?.configured
                    ? "bg-cyan-500/5 border-cyan-500/30"
                    : "bg-amber-500/5 border-amber-500/30"
              }`}>
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h4 class="text-xs font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
                      <span>{secretStorage() === "openbao" ? "🔒" : encryptionStatus()?.configured ? "🔐" : "⚠️"}</span>
                      <span>Credential Storage Security</span>
                    </h4>
                    <p class="text-[11px] text-[#8b8b9e]">
                      Choose where passwords, Bearer tokens, and OAuth secrets for this connection are stored
                    </p>
                  </div>

                  <div class="flex p-1 bg-[#111118] border border-[#2a2a3a] rounded-lg shrink-0">
                    <button
                      type="button"
                      onClick={() => setSecretStorage("openbao")}
                      class={`px-3 py-1.5 text-xs font-bold rounded transition-all flex items-center gap-1.5 ${
                        secretStorage() === "openbao"
                          ? "bg-emerald-600 text-white shadow"
                          : "text-emerald-400/80 hover:text-white"
                      }`}
                    >
                      <span>🔒</span>
                      <span>OpenBao Vault (Safe)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSecretStorage("db")}
                      class={`px-3 py-1.5 text-xs font-bold rounded transition-all flex items-center gap-1.5 ${
                        secretStorage() === "db"
                          ? encryptionStatus()?.configured
                            ? "bg-cyan-600 text-white shadow"
                            : "bg-amber-600 text-white shadow"
                          : encryptionStatus()?.configured
                            ? "text-cyan-400/80 hover:text-white"
                            : "text-amber-400/80 hover:text-white"
                      }`}
                    >
                      <span>{encryptionStatus()?.configured ? "🔐" : "⚠️"}</span>
                      <span>
                        {encryptionStatus()?.configured
                          ? "DB Encrypted (AES-256-GCM)"
                          : "DB Storage (Key Unconfigured)"}
                      </span>
                    </button>
                  </div>
                </div>

                <Show when={secretStorage() === "openbao"}>
                  <div class="text-[11px] text-emerald-300/90 flex items-center justify-between gap-2 bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-3 py-2">
                    <span>
                      <strong>🔒 OpenBao Mode:</strong> Passwords and tokens entered below will be stored encrypted in OpenBao KV v2 (<code class="font-mono text-[10px]">{vaultStatus()?.mount || "secret"}/solidflow/connections/...</code>). SurrealDB only stores a <code class="font-mono text-[10px]">bao:...</code> reference pointer. You can also paste an existing <code class="font-mono text-[10px]">bao:mount/path#key</code> reference directly into any password field.
                    </span>
                    <Show when={!vaultStatus()?.connected}>
                      <button
                        type="button"
                        onClick={openVaultModal}
                        class="shrink-0 px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 font-bold text-[10px]"
                      >
                        Configure OpenBao
                      </button>
                    </Show>
                  </div>
                </Show>

                <Show when={secretStorage() === "db" && encryptionStatus()?.configured}>
                  <div class="text-[11px] text-cyan-300/90 flex items-center justify-between gap-2 bg-cyan-500/10 border border-cyan-500/25 rounded-lg px-3 py-2">
                    <span>
                      <strong>🔐 Envelope Encryption Active ({encryptionStatus()?.activeKeyVersion}):</strong> Passwords and tokens entered below are encrypted with per-record 256-bit DEKs, unique 96-bit nonces (<code class="font-mono text-[10px]">aes-256-gcm</code>), and AAD binding before storage in SurrealDB.
                    </span>
                    <button
                      type="button"
                      onClick={openEncryptionModal}
                      class="shrink-0 px-2.5 py-1 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/30 text-cyan-200 font-bold text-[10px]"
                    >
                      Key Status
                    </button>
                  </div>
                </Show>

                <Show when={secretStorage() === "db" && !encryptionStatus()?.configured}>
                  <div class="text-[11px] text-amber-300/90 flex items-center justify-between gap-2 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-2">
                    <span>
                      <strong>⚠️ Master Key Not Configured:</strong> Saving new passwords to SurrealDB requires configuring <code class="font-mono text-[10px]">ENCRYPTION_MASTER_KEY_V1</code> (run <code class="font-mono text-[10px]">bun run keys:generate</code>) or selecting OpenBao Vault above.
                    </span>
                    <button
                      type="button"
                      onClick={openVaultModal}
                      class="shrink-0 px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-emerald-300 font-bold text-[10px]"
                    >
                      {vaultStatus()?.connected ? "Switch to OpenBao" : "Setup OpenBao"}
                    </button>
                  </div>
                </Show>
              </div>

              {/* ---------------- HTTP CONFIGURATION ---------------- */}
              <Show when={connType() === "http"}>
                <div class="space-y-4 pt-2 border-t border-[#2a2a3a]/40">
                  <div class="grid grid-cols-1 md:grid-cols-4 gap-4">
                    <div class="md:col-span-3">
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Endpoint / Base URL *</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-blue-500 focus:outline-none"
                        value={url()}
                        onInput={(e) => setUrl(e.currentTarget.value)}
                        placeholder="https://api.example.com/v1"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Method</label>
                      <select
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={method()}
                        onChange={(e) => setMethod(e.currentTarget.value)}
                      >
                        <option value="GET">GET</option>
                        <option value="POST">POST</option>
                        <option value="PUT">PUT</option>
                        <option value="DELETE">DELETE</option>
                        <option value="PATCH">PATCH</option>
                      </select>
                    </div>
                  </div>

                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Custom Headers (JSON)</label>
                      <textarea
                        class="w-full h-20 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2.5 text-xs font-mono text-purple-300 focus:border-blue-500 focus:outline-none"
                        value={headers()}
                        onInput={(e) => setHeaders(e.currentTarget.value)}
                        placeholder='{"Accept": "application/json"}'
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Trusted CA Certificate</label>
                      <select
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={caId()}
                        onChange={(e) => setCaId(e.currentTarget.value)}
                      >
                        <option value="">System Default Root CAs</option>
                        <option value="accept_all">Accept All / Insecure (Dev)</option>
                        <For each={cas() || []}>
                          {(c: any) => (
                            <option value={c.id}>{c.name} ({c.id})</option>
                          )}
                        </For>
                      </select>
                      <p class="text-[10px] text-[#5b5b6e] mt-1">Select a custom CA certificate uploaded in /TrustedCA</p>
                    </div>
                  </div>
                </div>
              </Show>

              {/* ---------------- gRPC CONFIGURATION ---------------- */}
              <Show when={connType() === "grpc"}>
                <div class="space-y-4 pt-2 border-t border-[#2a2a3a]/40">
                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Server Address (host:port) *</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-blue-500 focus:outline-none"
                        value={serverAddress()}
                        onInput={(e) => setServerAddress(e.currentTarget.value)}
                        placeholder="localhost:50051 or grpc.example.com:443"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Associated Proto File (Optional)</label>
                      <select
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={protoId()}
                        onChange={(e) => setProtoId(e.currentTarget.value)}
                      >
                        <option value="">None (Generic / Inferred)</option>
                        <For each={protos() || []}>
                          {(p: any) => (
                            <option value={p.id}>{p.name} ({p.id})</option>
                          )}
                        </For>
                      </select>
                    </div>
                  </div>

                  {/* TLS & CA Settings */}
                  <div class="p-4 rounded-xl bg-[#111118] border border-[#2a2a3a] space-y-3">
                    <div class="flex items-center justify-between">
                      <div class="flex items-center gap-2">
                        <input
                          type="checkbox"
                          id="useTlsCheckbox"
                          checked={useTls()}
                          onChange={(e) => setUseTls(e.currentTarget.checked)}
                          class="h-4 w-4 rounded border-[#2a2a3a] bg-[#1e1e2e] text-blue-600 focus:ring-blue-500"
                        />
                        <label for="useTlsCheckbox" class="text-xs font-bold text-white cursor-pointer">
                          Enable TLS / SSL Connection
                        </label>
                      </div>

                      <Show when={useTls()}>
                        <div class="flex items-center gap-2">
                          <input
                            type="checkbox"
                            id="acceptInvalidCertCheckbox"
                            checked={acceptInvalidCert()}
                            onChange={(e) => setAcceptInvalidCert(e.currentTarget.checked)}
                            class="h-4 w-4 rounded border-[#2a2a3a] bg-[#1e1e2e] text-amber-500 focus:ring-amber-500"
                          />
                          <label for="acceptInvalidCertCheckbox" class="text-xs text-amber-400 cursor-pointer">
                            Accept Self-Signed / Invalid Certs
                          </label>
                        </div>
                      </Show>
                    </div>

                    <Show when={useTls()}>
                      <div>
                        <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">CA Certificate Override</label>
                        <select
                          class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-blue-500 focus:outline-none"
                          value={caId()}
                          onChange={(e) => setCaId(e.currentTarget.value)}
                        >
                          <option value="">System Default Root CAs</option>
                          <For each={cas() || []}>
                            {(c: any) => (
                              <option value={c.id}>{c.name} ({c.id})</option>
                            )}
                          </For>
                        </select>
                      </div>
                    </Show>
                  </div>

                  <div>
                    <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Default gRPC Metadata / Headers (JSON)</label>
                    <textarea
                      class="w-full h-16 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2.5 text-xs font-mono text-purple-300 focus:border-blue-500 focus:outline-none"
                      value={grpcMetadata()}
                      onInput={(e) => setGrpcMetadata(e.currentTarget.value)}
                      placeholder='{"x-tenant-id": "acme"}'
                    />
                  </div>

                  {/* Server Reflection Section in Modal */}
                  <div class="p-4 rounded-xl bg-[#111118] border border-[#2a2a3a] space-y-3">
                    <div class="flex items-center justify-between gap-3">
                      <div>
                        <h4 class="text-xs font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-purple-400"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
                          Server Reflection
                        </h4>
                        <p class="text-[11px] text-[#8b8b9e]">Fetch available services and methods dynamically from live gRPC server</p>
                      </div>
                      <button
                        type="button"
                        onClick={fetchReflection}
                        disabled={isReflecting() || !serverAddress().trim()}
                        class="px-3 py-1.5 rounded-lg bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 text-xs font-semibold border border-purple-500/30 transition-all flex items-center gap-1.5 disabled:opacity-40 shrink-0"
                      >
                        <Show when={isReflecting()} fallback={
                          <>
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 21h5v-5"></path></svg>
                            Fetch Services & Methods
                          </>
                        }>
                          <svg class="animate-spin h-3 w-3 text-purple-400" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                          Discovering...
                        </Show>
                      </button>
                    </div>

                    <Show when={reflectionError()}>
                      <div class="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-300 space-y-1">
                        <div class="font-bold flex items-center gap-1.5 text-red-400">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                          Reflection Unavailable
                        </div>
                        <p class="font-mono text-[11px] text-red-200/90 break-all">{reflectionError()}</p>
                        <p class="text-[10px] text-zinc-400 pt-1">Tip: If the server does not support gRPC reflection, upload a .proto file under Proto Files and link it above.</p>
                      </div>
                    </Show>

                    <Show when={reflectionResult()?.parsedProto?.services}>
                      <div class="space-y-2 pt-2 border-t border-[#2a2a3a]/40">
                        <div class="flex items-center justify-between text-xs">
                          <span class="text-emerald-400 font-semibold flex items-center gap-1.5">
                            <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                            Discovered {reflectionResult().parsedProto.services.length} Service(s) and {
                              reflectionResult().parsedProto.services.reduce((acc: number, s: any) => acc + (s.methods?.length || 0), 0)
                            } Method(s)
                          </span>
                        </div>
                        <div class="max-h-56 overflow-y-auto space-y-2 pr-1">
                          <For each={reflectionResult().parsedProto.services}>
                            {(service: any) => (
                              <div class="p-2.5 rounded-lg bg-[#0a0a0f] border border-[#2a2a3a] space-y-1.5">
                                <div class="flex items-center justify-between">
                                  <span class="font-mono text-xs font-bold text-purple-300 truncate">{service.fullName || service.name}</span>
                                  <span class="text-[10px] text-[#8b8b9e] shrink-0 ml-2">{service.methods?.length || 0} method(s)</span>
                                </div>
                                <div class="space-y-1 pl-2 border-l border-[#2a2a3a]">
                                  <For each={service.methods || []}>
                                    {(method: any) => {
                                      const streamKind = getMethodStreamKind(method);
                                      const badge = getMethodStreamBadge(streamKind);
                                      return (
                                        <div class="flex items-center justify-between gap-2 text-[11px] py-0.5">
                                          <div class="font-mono text-zinc-300 truncate">
                                            <span class="text-blue-400 font-medium">{method.name}</span>
                                            <span class="text-[#6b6b7e]">({method.requestType})</span>
                                            <span class="text-[#6b6b7e]"> → </span>
                                            <span class="text-emerald-400/90">{method.responseType}</span>
                                          </div>
                                          <span class={`text-[9px] font-bold px-1.5 py-0.2 rounded border shrink-0 ${badge.bg} ${badge.text} ${badge.border}`}>
                                            {streamKind}
                                          </span>
                                        </div>
                                      );
                                    }}
                                  </For>
                                </div>
                              </div>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                  </div>
                </div>
              </Show>

              {/* ---------------- SURREALDB CONFIGURATION ---------------- */}
              <Show when={connType() === "surrealdb"}>
                <div class="space-y-4 pt-2 border-t border-[#2a2a3a]/40">
                  <div>
                    <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">SurrealDB Endpoint URL *</label>
                    <input
                      type="text"
                      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-blue-500 focus:outline-none"
                      value={dbUrl()}
                      onInput={(e) => setDbUrl(e.currentTarget.value)}
                      placeholder="ws://127.0.0.1:8000/rpc or http://localhost:8000"
                    />
                  </div>

                  <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Namespace (NS)</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={dbNamespace()}
                        onInput={(e) => setDbNamespace(e.currentTarget.value)}
                        placeholder="solidflow"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Database (DB)</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={dbDatabase()}
                        onInput={(e) => setDbDatabase(e.currentTarget.value)}
                        placeholder="main"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Timeout (ms)</label>
                      <input
                        type="number"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none font-mono"
                        value={dbTimeoutMs()}
                        onInput={(e) => setDbTimeoutMs(Number(e.currentTarget.value) || 5000)}
                        placeholder="5000"
                        min="500"
                        step="500"
                      />
                    </div>
                  </div>

                  <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">User Scope / Auth Level</label>
                      <select
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={dbAuthLevel()}
                        onChange={(e) => setDbAuthLevel(e.currentTarget.value as SurrealAuthLevel)}
                      >
                        <option value="auto">🔄 Auto-Detect (DB → NS → Root)</option>
                        <option value="namespace">🏢 Namespace User (ON NAMESPACE)</option>
                        <option value="database">🗄️ Database User (ON DATABASE)</option>
                        <option value="root">👑 Root User (ON ROOT)</option>
                      </select>
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Username</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={dbUsername()}
                        onInput={(e) => setDbUsername(e.currentTarget.value)}
                        placeholder="root"
                      />
                    </div>
                    <div>
                      <div class="mb-1 flex items-center justify-between">
                        <label class="text-xs font-medium text-[#8b8b9e]">Password</label>
                        <SecretFieldBadge value={dbPassword()} />
                      </div>
                      <input
                        type={isVaultSecretRef(dbPassword()) ? "text" : "password"}
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
                        value={dbPassword()}
                        onInput={(e) => setDbPassword(e.currentTarget.value)}
                        placeholder="Password or bao:secret/path#password"
                      />
                    </div>
                  </div>
                </div>
              </Show>

              {/* ---------------- S3 STORAGE CONFIGURATION ---------------- */}
              <Show when={connType() === "s3"}>
                <div class="space-y-4 pt-2 border-t border-[#2a2a3a]/40">
                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">S3 Endpoint URL *</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                        value={s3Endpoint()}
                        onInput={(e) => setS3Endpoint(e.currentTarget.value)}
                        placeholder="https://s3.amazonaws.com or http://localhost:9000"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Bucket Name *</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                        value={s3Bucket()}
                        onInput={(e) => setS3Bucket(e.currentTarget.value)}
                        placeholder="e.g. my-data-bucket"
                      />
                    </div>
                  </div>

                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Region</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                        value={s3Region()}
                        onInput={(e) => setS3Region(e.currentTarget.value)}
                        placeholder="us-east-1"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Default Prefix / Folder (Optional)</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                        value={s3Prefix()}
                        onInput={(e) => setS3Prefix(e.currentTarget.value)}
                        placeholder="e.g. datasets/2026/"
                      />
                    </div>
                  </div>

                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Access Key ID</label>
                      <input
                        type="text"
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                        value={s3AccessKeyId()}
                        onInput={(e) => setS3AccessKeyId(e.currentTarget.value)}
                        placeholder="AKIA... or minioadmin"
                      />
                    </div>
                    <div>
                      <div class="mb-1 flex items-center justify-between">
                        <label class="text-xs font-medium text-[#8b8b9e]">Secret Access Key</label>
                        <SecretFieldBadge value={s3SecretAccessKey()} />
                      </div>
                      <input
                        type={isVaultSecretRef(s3SecretAccessKey()) ? "text" : "password"}
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white font-mono focus:border-amber-500 focus:outline-none"
                        value={s3SecretAccessKey()}
                        onInput={(e) => setS3SecretAccessKey(e.currentTarget.value)}
                        placeholder="Secret Access Key or bao:secret/path#secretAccessKey"
                      />
                    </div>
                  </div>

                  <div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
                    <div class="flex items-center gap-2 p-3 rounded-xl bg-[#111118] border border-[#2a2a3a]">
                      <input
                        type="checkbox"
                        id="s3ForcePathStyle"
                        checked={s3ForcePathStyle()}
                        onChange={(e) => setS3ForcePathStyle(e.currentTarget.checked)}
                        class="h-4 w-4 rounded border-[#2a2a3a] bg-[#1e1e2e] text-amber-500 focus:ring-amber-500"
                      />
                      <label for="s3ForcePathStyle" class="text-xs text-white cursor-pointer">
                        Force Path-Style Addressing (<code class="text-amber-300 font-mono">endpoint/bucket/key</code>)
                      </label>
                    </div>
                    <div>
                      <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Trusted CA Certificate</label>
                      <select
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-amber-500 focus:outline-none"
                        value={caId()}
                        onChange={(e) => setCaId(e.currentTarget.value)}
                      >
                        <option value="">System Default Root CAs</option>
                        <option value="accept_all">Accept All / Self-Signed (Dev)</option>
                        <For each={cas() || []}>
                          {(c: any) => (
                            <option value={c.id}>{c.name} ({c.id})</option>
                          )}
                        </For>
                      </select>
                    </div>
                  </div>

                  {/* S3 Bucket Browser Preview */}
                  <div class="p-4 rounded-xl bg-[#111118] border border-[#2a2a3a] space-y-3">
                    <div class="flex items-center justify-between gap-3">
                      <div>
                        <h4 class="text-xs font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
                          <span>🪣</span>
                          <span>Bucket File Discovery (URI Only)</span>
                        </h4>
                        <p class="text-[11px] text-[#8b8b9e]">
                          List object keys as <code class="text-amber-300 font-mono">s3://bucket/filename</code> without downloading file contents
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={browseS3Objects}
                        disabled={isBrowsingS3() || !s3Bucket().trim()}
                        class="px-3 py-1.5 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 text-xs font-semibold border border-amber-500/30 transition-all flex items-center gap-1.5 disabled:opacity-40 shrink-0"
                      >
                        <Show when={isBrowsingS3()} fallback={<span>🪣 Browse Bucket Files</span>}>
                          <svg class="animate-spin h-3 w-3 text-amber-400" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                          Listing...
                        </Show>
                      </button>
                    </div>

                    <Show when={s3BrowseError()}>
                      <div class="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-300">
                        <span class="font-bold text-red-400">Error: </span>
                        <span class="font-mono">{s3BrowseError()}</span>
                      </div>
                    </Show>

                    <Show when={s3BrowseResult()}>
                      <div class="space-y-2 pt-2 border-t border-[#2a2a3a]/40">
                        <div class="flex items-center justify-between text-xs">
                          <span class="text-emerald-400 font-semibold">
                            ✓ Found {s3BrowseResult().count} file(s) in s3://{s3BrowseResult().bucket}
                          </span>
                          <span class="text-[10px] font-mono text-[#8b8b9e]">{s3BrowseResult().latencyMs}ms</span>
                        </div>
                        <Show when={(s3BrowseResult().objects || []).length > 0}>
                          <div class="max-h-48 overflow-y-auto space-y-1 bg-[#0a0a0f] p-2 rounded-lg border border-[#2a2a3a]">
                            <For each={s3BrowseResult().objects}>
                              {(obj: any) => (
                                <div class="flex items-center justify-between gap-2 text-[11px] px-2 py-1 rounded hover:bg-[#161622] font-mono">
                                  <span class="text-amber-300 truncate">{obj.s3Uri}</span>
                                  <span class="text-[10px] text-[#6b6b7e] shrink-0">{obj.size} B</span>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    </Show>
                  </div>
                </div>
              </Show>

              {/* ---------------- AUTHENTICATION / PRE-REQUEST TOKEN (AUTH, HTTP & gRPC) ---------------- */}
              <Show when={connType() === "oauth" || connType() === "http" || connType() === "grpc"}>
                <div class={`p-4 rounded-xl bg-[#111118] border space-y-4 ${connType() === "oauth" ? "border-rose-500/30" : "border-[#2a2a3a]"}`}>
                  <Show
                    when={connType() !== "oauth"}
                    fallback={
                      <div class="space-y-3">
                        <div class="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <h4 class="text-xs font-bold text-rose-300 uppercase tracking-wider flex items-center gap-1.5">
                              <span>🔐</span> Standalone Auth Connection (OAuth2 / OIDC)
                            </h4>
                            <p class="text-[11px] text-[#8b8b9e] mt-0.5">
                              Save full OAuth credentials for 1-click login, or leave <code class="font-mono text-[10px] text-rose-200">username</code>, <code class="font-mono text-[10px] text-rose-200">password</code>, or <code class="font-mono text-[10px] text-rose-200">client_id</code> empty to supply them dynamically via <code class="font-mono text-[10px] text-indigo-300">{`{{ variables }}`}</code> in a Workflow Authentication step or Dashboard form.
                            </p>
                          </div>
                        </div>
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                          <div>
                            <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Trusted CA Certificate (Optional)</label>
                            <select
                              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-rose-500 focus:outline-none"
                              value={caId()}
                              onChange={(e) => setCaId(e.currentTarget.value)}
                            >
                              <option value="">System Default Root CAs</option>
                              <option value="accept_all">Accept All / Insecure (Dev)</option>
                              <For each={cas() || []}>
                                {(c: any) => (
                                  <option value={c.id}>{c.name} ({c.id})</option>
                                )}
                              </For>
                            </select>
                          </div>
                          <div>
                            <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Header Prefix</label>
                            <input
                              type="text"
                              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
                              value={tokenHeaderPrefix()}
                              onInput={(e) => setTokenHeaderPrefix(e.currentTarget.value)}
                              placeholder="Bearer "
                            />
                          </div>
                        </div>
                      </div>
                    }
                  >
                    <div class="flex items-center justify-between">
                      <div>
                        <h4 class="text-xs font-bold text-white uppercase tracking-wider">Authentication Strategy</h4>
                        <p class="text-[11px] text-[#8b8b9e]">Select static credentials or dynamic pre-request OAuth token fetching</p>
                      </div>

                      <div class="flex p-1 bg-[#151520] border border-[#2a2a3a] rounded-lg">
                        <button
                          onClick={() => setAuthType("none")}
                          class={`px-2.5 py-1 text-xs font-bold rounded transition-all ${authType() === "none" ? "bg-blue-600 text-white" : "text-[#8b8b9e] hover:text-white"}`}
                        >
                          None
                        </button>
                        <button
                          onClick={() => setAuthType("basic")}
                          class={`px-2.5 py-1 text-xs font-bold rounded transition-all ${authType() === "basic" ? "bg-blue-600 text-white" : "text-[#8b8b9e] hover:text-white"}`}
                        >
                          Basic
                        </button>
                        <button
                          onClick={() => setAuthType("bearer")}
                          class={`px-2.5 py-1 text-xs font-bold rounded transition-all ${authType() === "bearer" ? "bg-blue-600 text-white" : "text-[#8b8b9e] hover:text-white"}`}
                        >
                          Bearer
                        </button>
                        <button
                          onClick={() => setAuthType("oauth")}
                          class={`px-2.5 py-1 text-xs font-bold rounded transition-all ${authType() === "oauth" ? "bg-amber-600 text-white shadow" : "text-amber-400 hover:text-white"}`}
                        >
                          Pre-request OAuth
                        </button>
                      </div>
                    </div>
                  </Show>

                  {/* Basic Auth Form */}
                  <Show when={authType() === "basic"}>
                    <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-[#2a2a3a]/40">
                      <div>
                        <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Username</label>
                        <input
                          type="text"
                          class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-blue-500 focus:outline-none"
                          value={username()}
                          onInput={(e) => setUsername(e.currentTarget.value)}
                        />
                      </div>
                      <div>
                        <div class="mb-1 flex items-center justify-between">
                          <label class="text-xs font-medium text-[#8b8b9e]">Password</label>
                          <SecretFieldBadge value={password()} />
                        </div>
                        <input
                          type={isVaultSecretRef(password()) ? "text" : "password"}
                          class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-blue-500 focus:outline-none"
                          value={password()}
                          onInput={(e) => setPassword(e.currentTarget.value)}
                          placeholder="Password or bao:secret/path#password"
                        />
                      </div>
                    </div>
                  </Show>

                  {/* Static Bearer Token Form */}
                  <Show when={authType() === "bearer"}>
                    <div class="pt-2 border-t border-[#2a2a3a]/40">
                      <div class="mb-1 flex items-center justify-between">
                        <label class="text-xs font-medium text-[#8b8b9e]">Static Bearer Token</label>
                        <SecretFieldBadge value={bearerToken()} />
                      </div>
                      <input
                        type={isVaultSecretRef(bearerToken()) ? "text" : "password"}
                        class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-blue-500 focus:outline-none"
                        value={bearerToken()}
                        onInput={(e) => setBearerToken(e.currentTarget.value)}
                        placeholder="eyJhbGciOi... or bao:secret/path#bearerToken"
                      />
                    </div>
                  </Show>

                  {/* Dynamic Pre-request OAuth Token Form */}
                  <Show when={connType() === "oauth" || authType() === "oauth"}>
                    <div class="space-y-3 pt-2 border-t border-amber-500/20">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-center gap-2 text-amber-400 text-xs font-bold">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>
                          Pre-request Token Retrieval Configuration (IDP / OIDC / OAuth2)
                        </div>
                        <div class="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={applyFerrisKeyPreset}
                            class="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 text-[11px] font-semibold transition-colors"
                            title="Load FerrisKey / Keycloak OpenID Connect token endpoint defaults (grant_type=password, client_id=admin-cli)"
                          >
                            ⚡ Load FerrisKey / OIDC Preset
                          </button>
                          <button
                            type="button"
                            onClick={testTokenOnly}
                            disabled={isTesting() || isTestingAuth() || isTestingToken()}
                            class="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-300 text-[11px] font-semibold transition-colors disabled:opacity-40"
                          >
                            {isTestingToken() ? "Fetching Token..." : "🔑 Fetch Token Only"}
                          </button>
                        </div>
                      </div>

                      {/* Workflow OAuth Provider Designation Toggle */}
                      <div class="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25">
                        <div class="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            id="oauthProviderCheckbox"
                            checked={oauthProvider()}
                            onChange={(e) => setOauthProvider(e.currentTarget.checked)}
                            class="w-4 h-4 rounded border-[#2a2a3a] bg-[#1e1e2e] text-amber-500 focus:ring-0 cursor-pointer"
                          />
                          <label for="oauthProviderCheckbox" class="text-xs text-amber-200 cursor-pointer select-none">
                            <span class="font-bold">🔑 Make available as OAuth Token Provider in Workflows</span>
                            <span class="block text-[10px] text-[#8b8b9e]">Allows workflow steps to authenticate with this IDP's token independently of its endpoint URL.</span>
                          </label>
                        </div>
                        <Show when={selectedConnection()?.oauthVerifiedAt}>
                          <span class="shrink-0 text-[10px] font-mono text-emerald-300 bg-emerald-500/20 border border-emerald-500/30 px-2 py-0.5 rounded" title={`Verified at ${selectedConnection()?.oauthVerifiedAt}`}>
                            ✓ Verified
                          </span>
                        </Show>
                        <Show when={!selectedConnection()?.oauthVerifiedAt}>
                          <span class="shrink-0 text-[10px] font-mono text-amber-300/80 bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 rounded">
                            ⚠ Not tested
                          </span>
                        </Show>
                      </div>

                      <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
                        <div class="md:col-span-3">
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Endpoint URL *</label>
                          <input
                            type="text"
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                            value={tokenUrl()}
                            onInput={(e) => setTokenUrl(e.currentTarget.value)}
                            placeholder="https://auth.ux-ti.com/api/realms/master/protocol/openid-connect/token"
                          />
                          <Show when={/\/realms\/[^/]+\/?$/i.test(tokenUrl().trim().split("?")[0])}>
                            <div class="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                              <span>
                                ⚠️ Looks like an OIDC realm base URL (missing <code class="font-mono text-[10px]">/protocol/openid-connect/token</code>).
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setTokenUrl(`${tokenUrl().trim().replace(/\/+$/, "")}/protocol/openid-connect/token`)
                                }
                                class="rounded bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-100 hover:bg-amber-500/35 transition-colors"
                              >
                                Append /protocol/openid-connect/token
                              </button>
                            </div>
                          </Show>
                        </div>
                        <div>
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Method</label>
                          <select
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-amber-500 focus:outline-none"
                            value={tokenMethod()}
                            onChange={(e) => setTokenMethod(e.currentTarget.value)}
                          >
                            <option value="POST">POST</option>
                            <option value="GET">GET</option>
                          </select>
                        </div>
                      </div>

                      {/* Content-Type / OIDC Form Mode Selector */}
                      <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <div>
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Payload Encoding</label>
                          <select
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-amber-500 focus:outline-none"
                            value={tokenContentType()}
                            onChange={(e) => {
                              const ct = e.currentTarget.value as "application/json" | "application/x-www-form-urlencoded";
                              setTokenContentType(ct);
                              if (ct === "application/x-www-form-urlencoded") {
                                setTokenHeaders(JSON.stringify({ "Content-Type": "application/x-www-form-urlencoded" }, null, 2));
                                syncFormEncodedBody();
                              } else {
                                setTokenHeaders(JSON.stringify({ "Content-Type": "application/json" }, null, 2));
                              }
                            }}
                          >
                            <option value="application/x-www-form-urlencoded">Form URL-Encoded (FerrisKey / OIDC / OAuth2)</option>
                            <option value="application/json">JSON Body (application/json)</option>
                          </select>
                        </div>

                        <div>
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Request Auth Scheme</label>
                          <select
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-amber-500 focus:outline-none"
                            value={tokenAuthScheme()}
                            onChange={(e) => {
                              const nextScheme = e.currentTarget.value as "none" | "basic" | "bearer";
                              setTokenAuthScheme(nextScheme);
                              if (tokenContentType() === "application/x-www-form-urlencoded") {
                                syncFormEncodedBody({ authScheme: nextScheme });
                              }
                            }}
                          >
                            <option value="none">None (Credentials in Form/Body)</option>
                            <option value="basic">Basic Auth Header (Client ID : Secret)</option>
                            <option value="bearer">Static Bearer Token</option>
                          </select>
                        </div>

                        <div>
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">JSON Token Path</label>
                          <input
                            type="text"
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                            value={tokenPath()}
                            onInput={(e) => setTokenPath(e.currentTarget.value)}
                            placeholder="access_token"
                          />
                        </div>
                      </div>

                      {/* Form URL-Encoded OIDC Builder (FerrisKey / Keycloak style) */}
                      <Show when={tokenContentType() === "application/x-www-form-urlencoded"}>
                        <div class="p-3 rounded-xl bg-amber-500/5 border border-amber-500/20 space-y-3">
                          <div class="flex items-center justify-between">
                            <span class="text-[11px] font-semibold text-amber-300">
                              OIDC / FerrisKey Form Parameters (<code class="font-mono text-[10px]">application/x-www-form-urlencoded</code>)
                            </span>
                            <span class="text-[10px] text-[#8b8b9e]">Syncs automatically with request body</span>
                          </div>
                          <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                            <div>
                              <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">grant_type</label>
                              <select
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                value={tokenGrantType()}
                                onChange={(e) => {
                                  const gt = e.currentTarget.value as "password" | "client_credentials" | "custom";
                                  setTokenGrantType(gt);
                                  syncFormEncodedBody({ grantType: gt });
                                }}
                              >
                                <option value="password">password</option>
                                <option value="client_credentials">client_credentials</option>
                              </select>
                            </div>
                            <div>
                              <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">client_id</label>
                              <input
                                type="text"
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                value={tokenClientId()}
                                onInput={(e) => {
                                  const cid = e.currentTarget.value;
                                  setTokenClientId(cid);
                                  syncFormEncodedBody({ clientId: cid });
                                }}
                                placeholder="admin-cli"
                              />
                            </div>
                            <div>
                              <div class="mb-1 flex items-center justify-between">
                                <label class="text-[11px] font-medium text-[#8b8b9e]">client_secret (optional)</label>
                                <SecretFieldBadge value={tokenClientSecret()} compact={true} />
                              </div>
                              <input
                                type={isVaultSecretRef(tokenClientSecret()) ? "text" : "password"}
                                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                value={tokenClientSecret()}
                                onInput={(e) => {
                                  const cs = e.currentTarget.value;
                                  setTokenClientSecret(cs);
                                  syncFormEncodedBody({ clientSecret: cs });
                                }}
                                placeholder="Optional client secret or bao:..."
                              />
                            </div>
                          </div>

                          <Show when={tokenGrantType() === "password"}>
                            <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                              <div>
                                <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">username</label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                  value={tokenUsername()}
                                  onInput={(e) => {
                                    const u = e.currentTarget.value;
                                    setTokenUsername(u);
                                    syncFormEncodedBody({ user: u });
                                  }}
                                  placeholder="admin"
                                />
                              </div>
                              <div>
                                <div class="mb-1 flex items-center justify-between">
                                  <label class="text-[11px] font-medium text-[#8b8b9e]">password</label>
                                  <SecretFieldBadge value={tokenPassword()} compact={true} />
                                </div>
                                <input
                                  type={isVaultSecretRef(tokenPassword()) ? "text" : "password"}
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                  value={tokenPassword()}
                                  onInput={(e) => {
                                    const p = e.currentTarget.value;
                                    setTokenPassword(p);
                                    syncFormEncodedBody({ pass: p });
                                  }}
                                  placeholder="•••••••• or bao:secret/path#tokenPassword"
                                />
                              </div>
                              <div>
                                <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">scope (optional)</label>
                                <input
                                  type="text"
                                  class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                                  value={tokenScope()}
                                  onInput={(e) => {
                                    const s = e.currentTarget.value;
                                    setTokenScope(s);
                                    syncFormEncodedBody({ scope: s });
                                  }}
                                  placeholder="openid profile email"
                                />
                              </div>
                            </div>
                          </Show>
                        </div>
                      </Show>

                      <Show when={tokenAuthScheme() === "basic" && tokenContentType() === "application/x-www-form-urlencoded"}>
                        <div class="rounded-lg border border-blue-500/25 bg-blue-500/10 px-3 py-2 text-[11px] text-blue-200">
                          🔐 <span class="font-semibold">RFC 6749 <code class="font-mono text-[10px]">client_secret_basic</code>:</span>{" "}
                          The <code class="font-mono text-[10px]">Authorization: Basic</code> header will automatically encode{" "}
                          <code class="font-mono text-[10px]">client_id : client_secret</code> from the fields above, while{" "}
                          <code class="font-mono text-[10px]">username</code> and <code class="font-mono text-[10px]">password</code> are sent in the form body.
                        </div>
                      </Show>

                      <Show when={tokenAuthScheme() === "basic" && tokenContentType() !== "application/x-www-form-urlencoded"}>
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                          <div>
                            <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Basic Auth Username / Client ID</label>
                            <input
                              type="text"
                              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-amber-500 focus:outline-none"
                              value={tokenUsername()}
                              onInput={(e) => setTokenUsername(e.currentTarget.value)}
                            />
                          </div>
                          <div>
                            <div class="mb-1 flex items-center justify-between">
                              <label class="text-[11px] font-medium text-[#8b8b9e]">Basic Auth Password / Client Secret</label>
                              <SecretFieldBadge value={tokenPassword()} compact={true} />
                            </div>
                            <input
                              type={isVaultSecretRef(tokenPassword()) ? "text" : "password"}
                              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-amber-500 focus:outline-none"
                              value={tokenPassword()}
                              onInput={(e) => setTokenPassword(e.currentTarget.value)}
                            />
                          </div>
                        </div>
                      </Show>

                      <Show when={tokenAuthScheme() === "bearer"}>
                        <div>
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Request Bearer Token</label>
                          <input
                            type="password"
                            class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-amber-500 focus:outline-none"
                            value={tokenBearerToken()}
                            onInput={(e) => setTokenBearerToken(e.currentTarget.value)}
                          />
                        </div>
                      </Show>

                      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div>
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">
                            Token Request Body ({tokenContentType() === "application/x-www-form-urlencoded" ? "URL-Encoded or JSON" : "JSON"})
                          </label>
                          <textarea
                            class="w-full h-20 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-xs font-mono text-amber-300 focus:border-amber-500 focus:outline-none"
                            value={tokenBody()}
                            onInput={(e) => setTokenBody(e.currentTarget.value)}
                            placeholder={tokenContentType() === "application/x-www-form-urlencoded" ? "grant_type=password&client_id=admin-cli&username=admin&password=..." : '{"grant_type": "client_credentials"}'}
                          />
                        </div>
                        <div>
                          <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Request Headers (JSON)</label>
                          <textarea
                            class="w-full h-20 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-xs font-mono text-amber-300 focus:border-amber-500 focus:outline-none"
                            value={tokenHeaders()}
                            onInput={(e) => setTokenHeaders(e.currentTarget.value)}
                            placeholder={tokenContentType() === "application/x-www-form-urlencoded" ? '{"Content-Type": "application/x-www-form-urlencoded"}' : '{"Content-Type": "application/json"}'}
                          />
                        </div>
                      </div>
                    </div>
                  </Show>
                </div>
              </Show>

              {/* ---------------- LIVE TEST RESULTS PANEL ---------------- */}
              <Show when={testResult()}>
                <div class={`p-4 rounded-xl border text-xs space-y-2 ${
                  testResult().warning
                    ? "bg-amber-500/10 border-amber-500/30 text-amber-300"
                    : testResult().success
                      ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                      : "bg-red-500/10 border-red-500/30 text-red-300"
                }`}>
                  <div class="flex items-center justify-between font-bold uppercase tracking-wider">
                    <span class="flex items-center gap-1.5">
                      <Show
                        when={testResult().success}
                        fallback={
                          <>
                            <svg class="h-4 w-4 text-red-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                            <Show when={testResult().authTest} fallback="Test Failed">
                              Authentication Failed
                            </Show>
                          </>
                        }
                      >
                        <Show
                          when={testResult().warning}
                          fallback={
                            <>
                              <svg class="h-4 w-4 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>
                              <Show when={testResult().authTest} fallback="Test Succeeded">
                                Authentication Succeeded
                              </Show>
                            </>
                          }
                        >
                          <svg class="h-4 w-4 text-amber-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>
                          <Show when={testResult().authTest} fallback="Test Checked">
                            Authentication Checked
                          </Show>
                        </Show>
                      </Show>
                    </span>
                    <Show when={testResult().latencyMs !== undefined}>
                      <span class="font-mono text-[10px] lowercase text-[#8b8b9e]">{testResult().latencyMs}ms</span>
                    </Show>
                  </div>

                  <Show when={testResult().message}>
                    <p class="text-xs">{testResult().message}</p>
                  </Show>

                  <Show when={testResult().error}>
                    <p class="text-xs font-mono break-all text-red-400">{testResult().error}</p>
                  </Show>

                  {/* Auth Verification Details (Method, Scope, JWT claims, etc.) */}
                  <Show when={testResult().authDetails}>
                    <div class="p-2.5 rounded bg-black/40 border border-[#2a2a3a] text-[11px] space-y-1.5">
                      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono">
                        <Show when={testResult().authDetails.method}>
                          <span>
                            <span class="text-[#8b8b9e]">Method:</span>{" "}
                            <span class="text-white font-semibold">{testResult().authDetails.method}</span>
                          </span>
                        </Show>
                        <Show when={testResult().authDetails.status !== undefined}>
                          <span>
                            <span class="text-[#8b8b9e]">HTTP:</span>{" "}
                            <span class="text-white">{testResult().authDetails.status}</span>
                          </span>
                        </Show>
                        <Show when={testResult().authDetails.username}>
                          <span>
                            <span class="text-[#8b8b9e]">User:</span>{" "}
                            <span class="text-white">{testResult().authDetails.username}</span>
                          </span>
                        </Show>
                        <Show when={testResult().authDetails.accessKeyId}>
                          <span>
                            <span class="text-[#8b8b9e]">Access Key:</span>{" "}
                            <span class="text-white">{testResult().authDetails.accessKeyId}</span>
                          </span>
                        </Show>
                        <Show when={testResult().authDetails.region}>
                          <span>
                            <span class="text-[#8b8b9e]">Region:</span>{" "}
                            <span class="text-white">{testResult().authDetails.region}</span>
                          </span>
                        </Show>
                        <Show when={testResult().authDetails.authenticatedScope}>
                          <span>
                            <span class="text-[#8b8b9e]">Scope:</span>{" "}
                            <span class="text-emerald-300 uppercase">{testResult().authDetails.authenticatedScope}</span>
                          </span>
                        </Show>
                        <Show when={testResult().authDetails.probe}>
                          <span>
                            <span class="text-[#8b8b9e]">Probe:</span>{" "}
                            <span class="text-purple-300">{testResult().authDetails.probe}</span>
                          </span>
                        </Show>
                      </div>

                      <Show when={testResult().authDetails.wwwAuthenticate}>
                        <div class="font-mono text-[10px] text-amber-300 break-all">
                          <span class="text-[#8b8b9e]">WWW-Authenticate:</span> {testResult().authDetails.wwwAuthenticate}
                        </div>
                      </Show>

                      <Show when={Array.isArray(testResult().authDetails.attemptedScopes) && testResult().authDetails.attemptedScopes.length > 0}>
                        <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                          <span class="text-[10px] text-[#8b8b9e]">Attempted Scopes:</span>
                          <For each={testResult().authDetails.attemptedScopes}>
                            {(attempt: any) => (
                              <span
                                class={`px-1.5 py-0.5 rounded border font-mono text-[10px] ${
                                  attempt.ok
                                    ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-300"
                                    : "bg-red-500/10 border-red-500/30 text-red-300"
                                }`}
                                title={attempt.error || "Succeeded"}
                              >
                                {attempt.ok ? "✓" : "✗"} {attempt.scope}
                              </span>
                            )}
                          </For>
                        </div>
                      </Show>

                      <Show when={testResult().authDetails.jwt}>
                        <div class="pt-1 border-t border-[#2a2a3a]/60 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[10px]">
                          <span class="text-amber-300 font-bold">JWT Claims:</span>
                          <Show when={testResult().authDetails.jwt.preferred_username}>
                            <span>
                              <span class="text-[#8b8b9e]">user:</span> {testResult().authDetails.jwt.preferred_username}
                            </span>
                          </Show>
                          <Show when={testResult().authDetails.jwt.azp}>
                            <span>
                              <span class="text-[#8b8b9e]">azp:</span> {testResult().authDetails.jwt.azp}
                            </span>
                          </Show>
                          <Show when={testResult().authDetails.jwt.sub}>
                            <span>
                              <span class="text-[#8b8b9e]">sub:</span> {testResult().authDetails.jwt.sub}
                            </span>
                          </Show>
                          <Show when={testResult().authDetails.jwt.iss}>
                            <span>
                              <span class="text-[#8b8b9e]">iss:</span> {testResult().authDetails.jwt.iss}
                            </span>
                          </Show>
                          <Show when={Array.isArray(testResult().authDetails.jwt.roles) && testResult().authDetails.jwt.roles.length > 0}>
                            <span>
                              <span class="text-[#8b8b9e]">roles:</span> {testResult().authDetails.jwt.roles.join(", ")}
                            </span>
                          </Show>
                          <Show when={testResult().authDetails.jwt.client_roles && Object.keys(testResult().authDetails.jwt.client_roles).length > 0}>
                            <span>
                              <span class="text-[#8b8b9e]">client_roles:</span>{" "}
                              {Object.entries(testResult().authDetails.jwt.client_roles as Record<string, string[]>)
                                .map(([c, rs]) => `${c}=[${rs.join(",")}]`)
                                .join("; ")}
                            </span>
                          </Show>
                          <Show when={Array.isArray(testResult().authDetails.jwt.groups) && testResult().authDetails.jwt.groups.length > 0}>
                            <span>
                              <span class="text-[#8b8b9e]">groups:</span> {testResult().authDetails.jwt.groups.join(", ")}
                            </span>
                          </Show>
                          <Show when={testResult().authDetails.jwt.exp}>
                            <span>
                              <span class="text-[#8b8b9e]">exp:</span> {testResult().authDetails.jwt.exp}
                            </span>
                          </Show>
                          <Show when={testResult().authDetails.jwt.expired !== undefined}>
                            <span
                              class={`px-1.5 py-0.2 rounded border font-bold ${
                                testResult().authDetails.jwt.expired
                                  ? "bg-red-500/15 border-red-500/30 text-red-300"
                                  : "bg-emerald-500/15 border-emerald-500/30 text-emerald-300"
                              }`}
                            >
                              {testResult().authDetails.jwt.expired ? "Expired" : "Valid"}
                            </span>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  </Show>

                  {/* If pre-request token was fetched */}
                  <Show when={testResult().token}>
                    <div class="p-2.5 rounded bg-black/40 border border-emerald-500/20 font-mono text-[11px] flex items-center justify-between gap-2">
                      <div class="break-all">
                        <span class="text-emerald-400 font-bold">Extracted access_token:</span>{" "}
                        {testResult().token.length > 64 ? `${testResult().token.slice(0, 64)}...` : testResult().token}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(testResult().token);
                          setCopiedToken(true);
                          setTimeout(() => setCopiedToken(false), 2000);
                        }}
                        class="shrink-0 px-2 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 text-[10px] font-sans font-semibold"
                      >
                        {copiedToken() ? "✓ Copied" : "Copy Token"}
                      </button>
                    </div>
                  </Show>

                  {/* If HTTP response preview */}
                  <Show when={testResult().response}>
                    <div class="p-2 rounded bg-black/40 border border-emerald-500/20 font-mono text-[10px] break-all max-h-32 overflow-y-auto">
                      <span class="text-emerald-400 font-bold">Response:</span> {JSON.stringify(testResult().response, null, 2)}
                    </div>
                  </Show>
                </div>
              </Show>

              {/* ---------------- FORM ACTION BUTTONS ---------------- */}
              <div class="pt-4 border-t border-[#2a2a3a]/60 flex flex-wrap items-center justify-between gap-3">
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={testConnection}
                    disabled={isTesting() || isTestingAuth() || isTestingToken()}
                    class="btn-secondary text-xs flex items-center gap-2 disabled:opacity-40"
                  >
                    <Show when={isTesting()} fallback={
                      <>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
                        Test Connection
                      </>
                    }>
                      <svg class="animate-spin h-3.5 w-3.5 text-blue-500" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                      Testing Connection...
                    </Show>
                  </button>

                  <button
                    type="button"
                    onClick={testAuthentication}
                    disabled={isTesting() || isTestingAuth() || isTestingToken()}
                    class="btn-secondary text-xs flex items-center gap-2 disabled:opacity-40 !border-amber-500/40 !text-amber-300 hover:!bg-amber-500/10 hover:!border-amber-400/60"
                    title="Verify authentication credentials / token retrieval for this connection"
                  >
                    <Show when={isTestingAuth()} fallback={
                      <>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path><polyline points="9 12 11 14 15 10"></polyline></svg>
                        Test Auth
                      </>
                    }>
                      <svg class="animate-spin h-3.5 w-3.5 text-amber-400" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                      Testing Auth...
                    </Show>
                  </button>
                </div>

                <div class="flex items-center gap-3">
                  <button type="button" onClick={cancelEdit} class="btn-secondary text-xs">Cancel</button>
                  <button
                    type="button"
                    onClick={saveConnection}
                    disabled={isSaving() || !name().trim()}
                    class="btn-primary bg-blue-600 hover:bg-blue-500 text-white text-xs disabled:opacity-40 flex items-center gap-2"
                  >
                    <Show when={isSaving()} fallback="Save Connection">
                      <svg class="animate-spin h-3.5 w-3.5 text-white" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                      Saving...
                    </Show>
                  </button>
                </div>
              </div>

            </div>
          </div>
        </Show>

        {/* ---------------- gRPC SERVICES INSPECTOR MODAL ---------------- */}
        <Show when={inspectingConn()}>
          <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200">
            <div class="relative w-full max-w-2xl rounded-2xl border border-purple-500/30 bg-[#0d0d14] p-6 shadow-2xl flex flex-col max-h-[85vh]">
              {/* Header */}
              <div class="flex items-start justify-between pb-4 border-b border-[#2a2a3a]">
                <div class="flex items-center gap-3">
                  <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-purple-500/10 text-purple-400 ring-1 ring-purple-500/30">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
                  </div>
                  <div>
                    <h3 class="text-base font-bold text-white flex items-center gap-2">
                      <span>gRPC Server Reflection</span>
                      <span class="text-xs px-2 py-0.5 rounded bg-purple-500/10 text-purple-400 border border-purple-500/20 font-mono">
                        {inspectingConn()?.serverAddress}
                      </span>
                    </h3>
                    <p class="text-xs text-[#8b8b9e]">{inspectingConn()?.name}</p>
                  </div>
                </div>
                <button
                  onClick={closeInspection}
                  class="text-[#5b5b6e] hover:text-white transition-colors p-1 rounded-lg hover:bg-[#1e1e2e]"
                  title="Close"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                </button>
              </div>

              {/* Body */}
              <div class="flex-1 overflow-y-auto py-4 space-y-4">
                {/* Loading state */}
                <Show when={isInspectLoading()}>
                  <div class="py-12 flex flex-col items-center justify-center gap-3 text-zinc-400">
                    <svg class="animate-spin h-6 w-6 text-purple-400" viewBox="0 0 24 24" fill="none"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                    <p class="text-xs">Querying gRPC server reflection from <span class="font-mono text-purple-300">{inspectingConn()?.serverAddress}</span>...</p>
                  </div>
                </Show>

                {/* Error state */}
                <Show when={!isInspectLoading() && inspectError()}>
                  <div class="p-4 rounded-xl bg-red-500/10 border border-red-500/20 space-y-2">
                    <div class="flex items-center gap-2 text-sm font-bold text-red-400">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                      Server Reflection Unavailable
                    </div>
                    <p class="text-xs font-mono text-red-200/90 break-all">{inspectError()}</p>
                    <div class="pt-2 text-[11px] text-zinc-400 leading-relaxed border-t border-red-500/20">
                      This host does not support the gRPC server reflection protocol (<code class="text-purple-300 font-mono">grpc.reflection.v1</code> or <code class="text-purple-300 font-mono">v1alpha</code>), or could not be reached. You can upload your service's <code class="text-white font-mono">.proto</code> schema file in the <a href="/protos" class="text-blue-400 underline hover:text-blue-300">Proto Files</a> registry and associate it with this connection.
                    </div>
                  </div>
                </Show>

                {/* Success state */}
                <Show when={!isInspectLoading() && inspectResult()?.parsedProto?.services}>
                  <div class="space-y-4">
                    {/* Search & Stats Bar */}
                    <div class="flex items-center justify-between gap-3">
                      <div class="relative flex-1">
                        <svg class="absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5b5b6e]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                        <input
                          type="text"
                          placeholder="Filter services and methods..."
                          value={inspectFilter()}
                          onInput={(e) => setInspectFilter(e.currentTarget.value)}
                          class="w-full rounded-lg border border-[#2a2a3a] bg-[#111118] py-1.5 pl-8 pr-3 text-xs text-white placeholder-[#5b5b6e] focus:border-purple-500 focus:outline-none"
                        />
                      </div>
                      <div class="flex items-center gap-1.5 shrink-0">
                        <span class="text-[11px] font-bold px-2 py-0.5 rounded bg-purple-500/10 text-purple-300 border border-purple-500/20">
                          {inspectResult().parsedProto.services.length} Service(s)
                        </span>
                        <span class="text-[11px] font-bold px-2 py-0.5 rounded bg-blue-500/10 text-blue-300 border border-blue-500/20">
                          {inspectResult().parsedProto.services.reduce((acc: number, s: any) => acc + (s.methods?.length || 0), 0)} Method(s)
                        </span>
                      </div>
                    </div>

                    {/* Services List */}
                    <div class="space-y-3">
                      <For each={filteredInspectedServices()}>
                        {(service: any) => (
                          <div class="rounded-xl border border-[#2a2a3a] bg-[#111118] overflow-hidden">
                            <div class="px-4 py-2.5 bg-[#161622] border-b border-[#2a2a3a] flex items-center justify-between">
                              <span class="font-mono text-xs font-bold text-purple-300">{service.fullName || service.name}</span>
                              <span class="text-[10px] text-[#8b8b9e]">{service.methods?.length || 0} method(s)</span>
                            </div>
                            <div class="divide-y divide-[#2a2a3a]/40 p-1">
                              <For each={service.methods || []}>
                                {(method: any) => {
                                  const streamKind = getMethodStreamKind(method);
                                  const badge = getMethodStreamBadge(streamKind);
                                  return (
                                    <div class="px-3 py-2 flex items-center justify-between gap-3 text-xs hover:bg-[#1a1a26] transition-colors rounded-lg">
                                      <div class="min-w-0 font-mono text-[11px]">
                                        <span class="text-blue-400 font-semibold">{method.name}</span>
                                        <span class="text-[#6b6b7e]">(</span>
                                        <span class="text-zinc-300">{method.requestType}</span>
                                        <span class="text-[#6b6b7e]">) → </span>
                                        <span class="text-emerald-400/90">{method.responseType}</span>
                                      </div>
                                      <span class={`text-[9px] font-bold px-1.5 py-0.5 rounded border shrink-0 ${badge.bg} ${badge.text} ${badge.border}`}>
                                        {streamKind}
                                      </span>
                                    </div>
                                  );
                                }}
                              </For>
                            </div>
                          </div>
                        )}
                      </For>
                      <Show when={filteredInspectedServices().length === 0}>
                        <div class="py-8 text-center text-xs text-zinc-500">
                          No services or methods matched "{inspectFilter()}".
                        </div>
                      </Show>
                    </div>
                  </div>
                </Show>
              </div>

              {/* Footer */}
              <div class="pt-4 border-t border-[#2a2a3a] flex items-center justify-between">
                <span class="text-[11px] text-[#5b5b6e]">
                  Reflection enables dynamic RPC schema parsing without requiring static .proto files.
                </span>
                <button
                  onClick={closeInspection}
                  class="btn-secondary text-xs px-4 py-1.5"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </Show>

        {/* ---------------- OPENBAO VAULT CONFIGURATION MODAL ---------------- */}
        <Show when={isVaultModalOpen()}>
          <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200">
            <div class="relative w-full max-w-xl rounded-2xl border border-emerald-500/30 bg-[#0d0d14] p-6 shadow-2xl space-y-5">
              <div class="flex items-start justify-between border-b border-[#2a2a3a] pb-4">
                <div class="flex items-center gap-3">
                  <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30 text-lg">
                    🔒
                  </div>
                  <div>
                    <h3 class="text-base font-bold text-white flex items-center gap-2">
                      <span>OpenBao / Vault Secret Storage</span>
                      <span class={`text-[10px] px-2 py-0.5 rounded font-bold border ${
                        vaultStatus()?.connected
                          ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                          : "bg-amber-500/15 text-amber-300 border-amber-500/30"
                      }`}>
                        {vaultStatus()?.connected ? "Connected" : "Not Connected"}
                      </span>
                    </h3>
                    <p class="text-xs text-[#8b8b9e]">
                      Store connection passwords, Bearer tokens, and OAuth secrets in OpenBao KV v2 instead of SurrealDB cleartext
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setIsVaultModalOpen(false)}
                  class="text-[#5b5b6e] hover:text-white transition-colors p-1 rounded-lg hover:bg-[#1e1e2e]"
                >
                  ✕
                </button>
              </div>

              <div class="space-y-4">
                <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div class="md:col-span-2">
                    <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">OpenBao Server URL</label>
                    <input
                      type="text"
                      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-xs font-mono text-white focus:border-emerald-500 focus:outline-none"
                      value={vaultUrl()}
                      onInput={(e) => setVaultUrl(e.currentTarget.value)}
                      placeholder="http://127.0.0.1:8200"
                    />
                  </div>
                  <div>
                    <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">KV v2 Mount Path</label>
                    <input
                      type="text"
                      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-xs font-mono text-white focus:border-emerald-500 focus:outline-none"
                      value={vaultMount()}
                      onInput={(e) => setVaultMount(e.currentTarget.value)}
                      placeholder="secret"
                    />
                  </div>
                </div>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">OpenBao / Vault Token</label>
                    <input
                      type="password"
                      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-xs font-mono text-white focus:border-emerald-500 focus:outline-none"
                      value={vaultToken()}
                      onInput={(e) => setVaultToken(e.currentTarget.value)}
                      placeholder="s.xxxxxx or root token"
                    />
                    <p class="mt-1 text-[10px] text-[#6b6b7e]">
                      Also reads <code class="font-mono">OPENBAO_TOKEN</code> / <code class="font-mono">VAULT_TOKEN</code> or <code class="font-mono">~/.bao-token</code> automatically.
                    </p>
                  </div>
                  <div>
                    <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Namespace (Optional)</label>
                    <input
                      type="text"
                      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-xs font-mono text-white focus:border-emerald-500 focus:outline-none"
                      value={vaultNamespace()}
                      onInput={(e) => setVaultNamespace(e.currentTarget.value)}
                      placeholder="Optional enterprise namespace"
                    />
                  </div>
                </div>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-3 items-center">
                  <div>
                    <label class="mb-1 block text-xs font-medium text-[#8b8b9e]">Trusted CA Certificate (Optional)</label>
                    <select
                      class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
                      value={vaultCaId()}
                      onChange={(e) => setVaultCaId(e.currentTarget.value)}
                    >
                      <option value="">System Default Root CAs</option>
                      <For each={cas() || []}>
                        {(c: any) => <option value={c.id}>{c.name}</option>}
                      </For>
                    </select>
                  </div>
                  <div class="flex items-center gap-2 pt-4">
                    <input
                      type="checkbox"
                      id="vaultAcceptInvalidCert"
                      checked={vaultAcceptInvalidCert()}
                      onChange={(e) => setVaultAcceptInvalidCert(e.currentTarget.checked)}
                      class="h-4 w-4 rounded border-[#2a2a3a] bg-[#1e1e2e] text-emerald-500"
                    />
                    <label for="vaultAcceptInvalidCert" class="text-xs text-amber-300 cursor-pointer">
                      Accept Self-Signed / Dev TLS Certificates
                    </label>
                  </div>
                </div>

                {/* One-Click Migration Box */}
                <div class="p-3.5 rounded-xl bg-[#111118] border border-[#2a2a3a] flex items-center justify-between gap-3">
                  <div>
                    <div class="text-xs font-bold text-white">Migrate Existing Cleartext Passwords to OpenBao</div>
                    <p class="text-[11px] text-[#8b8b9e]">
                      Moves all plaintext passwords/tokens from SurrealDB connections into OpenBao KV v2 and replaces them with <code class="font-mono text-emerald-300">bao:...</code> references.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={migrateAllSecretsToVault}
                    disabled={isMigratingVault() || !vaultStatus()?.connected}
                    class="shrink-0 px-3 py-2 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-xs font-bold transition-all disabled:opacity-40"
                  >
                    {isMigratingVault() ? "Migrating..." : "🔒 Migrate All to OpenBao"}
                  </button>
                </div>

                <Show when={vaultModalFeedback()}>
                  <div class={`p-3 rounded-xl border text-xs ${
                    vaultModalFeedback()?.ok
                      ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                      : "bg-red-500/10 border-red-500/30 text-red-300"
                  }`}>
                    {vaultModalFeedback()?.message}
                  </div>
                </Show>
              </div>

              <div class="pt-4 border-t border-[#2a2a3a] flex items-center justify-between">
                <button
                  type="button"
                  onClick={testVaultSettings}
                  disabled={isTestingVault()}
                  class="btn-secondary text-xs"
                >
                  {isTestingVault() ? "Testing..." : "Test OpenBao Connection"}
                </button>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsVaultModalOpen(false)}
                    class="btn-secondary text-xs"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={saveVaultSettings}
                    disabled={isSavingVault()}
                    class="btn-primary bg-emerald-600 hover:bg-emerald-500 text-white text-xs"
                  >
                    {isSavingVault() ? "Saving..." : "Save OpenBao Settings"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </Show>

        {/* ---------------- ENVELOPE ENCRYPTION & KEY ROTATION MODAL ---------------- */}
        <Show when={isEncryptionModalOpen()}>
          <div class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200">
            <div class="relative w-full max-w-xl rounded-2xl border border-cyan-500/30 bg-[#0d0d14] p-6 shadow-2xl space-y-5">
              <div class="flex items-start justify-between border-b border-[#2a2a3a] pb-4">
                <div class="flex items-center gap-3">
                  <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-500/30 text-lg">
                    🔐
                  </div>
                  <div>
                    <h3 class="text-base font-bold text-white flex items-center gap-2">
                      <span>DB Envelope Encryption & Key Rotation</span>
                      <span class={`text-[10px] px-2 py-0.5 rounded font-bold border ${
                        encryptionStatus()?.configured
                          ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/30"
                          : "bg-amber-500/15 text-amber-300 border-amber-500/30"
                      }`}>
                        {encryptionStatus()?.configured
                          ? `Active: ${encryptionStatus()?.activeKeyVersion}`
                          : "Unconfigured"}
                      </span>
                    </h3>
                    <p class="text-xs text-[#8b8b9e]">
                      AES-256-GCM envelope encryption with per-record DEKs, unique 96-bit IVs, and <code class="font-mono">key_version</code> rotation
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setIsEncryptionModalOpen(false)}
                  class="text-[#5b5b6e] hover:text-white transition-colors p-1 rounded-lg hover:bg-[#1e1e2e]"
                >
                  ✕
                </button>
              </div>

              <div class="space-y-4">
                <Show when={!encryptionStatus()?.configured}>
                  <div class="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 space-y-2">
                    <div class="font-bold">Master Key Not Configured</div>
                    <p class="text-[11px] text-amber-300/90">
                      {encryptionStatus()?.error ||
                        "Generate a 256-bit key and set ENCRYPTION_MASTER_KEY_V1 + ENCRYPTION_ACTIVE_KEY_VERSION in your environment or Varlock secrets."}
                    </p>
                    <pre class="p-2 rounded bg-black/50 font-mono text-[10px] text-cyan-300 overflow-x-auto">bun run keys:generate</pre>
                  </div>
                </Show>

                <Show when={encryptionStatus()?.configured}>
                  <div class="p-3.5 rounded-xl bg-[#111118] border border-[#2a2a3a] space-y-2 text-xs">
                    <div class="flex items-center justify-between">
                      <span class="text-[#8b8b9e]">Loaded Master Key Versions:</span>
                      <div class="flex flex-wrap gap-1.5">
                        <For each={encryptionStatus()?.availableVersions || []}>
                          {(ver: string) => (
                            <span
                              class={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border ${
                                ver === encryptionStatus()?.activeKeyVersion
                                  ? "bg-cyan-500/20 text-cyan-200 border-cyan-500/40"
                                  : "bg-[#1e1e2e] text-[#8b8b9e] border-[#2a2a3a]"
                              }`}
                            >
                              {ver}{ver === encryptionStatus()?.activeKeyVersion ? " (active)" : ""}
                            </span>
                          )}
                        </For>
                      </div>
                    </div>
                  </div>
                </Show>

                <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
                  <div class="p-3 rounded-xl bg-[#111118] border border-[#2a2a3a]">
                    <div class="text-lg font-extrabold text-cyan-300">
                      {encryptionStatus()?.stats?.encryptedActiveCount ?? 0}
                    </div>
                    <div class="text-[10px] text-[#8b8b9e]">Active ({encryptionStatus()?.activeKeyVersion || "—"})</div>
                  </div>
                  <div class="p-3 rounded-xl bg-[#111118] border border-[#2a2a3a]">
                    <div class="text-lg font-extrabold text-amber-300">
                      {encryptionStatus()?.stats?.outdatedKeyCount ?? 0}
                    </div>
                    <div class="text-[10px] text-[#8b8b9e]">Outdated Version</div>
                  </div>
                  <div class="p-3 rounded-xl bg-[#111118] border border-[#2a2a3a]">
                    <div class="text-lg font-extrabold text-red-300">
                      {encryptionStatus()?.stats?.legacyCleartextCount ?? 0}
                    </div>
                    <div class="text-[10px] text-[#8b8b9e]">Legacy Cleartext</div>
                  </div>
                  <div class="p-3 rounded-xl bg-[#111118] border border-[#2a2a3a]">
                    <div class="text-lg font-extrabold text-emerald-300">
                      {encryptionStatus()?.stats?.openbaoCount ?? 0}
                    </div>
                    <div class="text-[10px] text-[#8b8b9e]">OpenBao Safe</div>
                  </div>
                </div>

                <Show when={encryptionStatus()?.stats?.vaultConfigNeedsRotation}>
                  <div class="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200">
                    OpenBao server token in <code class="font-mono">vault_config:main</code> will also be upgraded to <code class="font-mono">{encryptionStatus()?.activeKeyVersion}</code> when rotating.
                  </div>
                </Show>

                <Show when={encryptionStatus()?.configured && encryptionStatus()?.isAdmin}>
                  <div class="p-4 rounded-xl bg-[#111118] border border-[#2a2a3a] space-y-3">
                    <div class="text-xs font-bold text-white">Rotate Keys / Migrate Legacy Records</div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => setRotationMode("rewrap")}
                        class={`p-2.5 rounded-lg border text-left text-xs transition-all ${
                          rotationMode() === "rewrap"
                            ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-200"
                            : "border-[#2a2a3a] bg-[#161622] text-[#8b8b9e] hover:text-white"
                        }`}
                      >
                        <div class="font-bold">Re-wrap DEKs (Fast)</div>
                        <div class="text-[10px] opacity-80">New IV + wraps DEKs with active KEK</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setRotationMode("reencrypt")}
                        class={`p-2.5 rounded-lg border text-left text-xs transition-all ${
                          rotationMode() === "reencrypt"
                            ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-200"
                            : "border-[#2a2a3a] bg-[#161622] text-[#8b8b9e] hover:text-white"
                        }`}
                      >
                        <div class="font-bold">Full Re-encrypt</div>
                        <div class="text-[10px] opacity-80">Fresh 32B DEK + new IV per secret</div>
                      </button>
                    </div>

                    <div class="flex flex-wrap items-center gap-4 text-xs text-[#c8c8d8]">
                      <label class="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={rotateIncludeCleartext()}
                          onChange={(e) => setRotateIncludeCleartext(e.currentTarget.checked)}
                          class="h-4 w-4 rounded border-[#2a2a3a] bg-[#1e1e2e] text-cyan-500"
                        />
                        <span>Also encrypt legacy cleartext records</span>
                      </label>
                      <label class="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={rotateDryRun()}
                          onChange={(e) => setRotateDryRun(e.currentTarget.checked)}
                          class="h-4 w-4 rounded border-[#2a2a3a] bg-[#1e1e2e] text-cyan-500"
                        />
                        <span>Dry run (preview only)</span>
                      </label>
                    </div>
                  </div>
                </Show>

                <Show when={encryptionStatus()?.configured && !encryptionStatus()?.isAdmin}>
                  <div class="p-3 rounded-xl bg-[#111118] border border-[#2a2a3a] text-xs text-[#8b8b9e]">
                    Batch key rotation requires the <strong class="text-white">Admin</strong> role (or CLI <code class="font-mono text-cyan-300">bun run keys:rotate</code>).
                  </div>
                </Show>

                <Show when={rotationFeedback()}>
                  <div class={`p-3 rounded-xl border text-xs ${
                    rotationFeedback()?.ok
                      ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
                      : "bg-red-500/10 border-red-500/30 text-red-300"
                  }`}>
                    {rotationFeedback()?.message}
                  </div>
                </Show>
              </div>

              <div class="pt-4 border-t border-[#2a2a3a] flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => refetchEncryption()}
                  class="btn-secondary text-xs"
                >
                  Refresh Status
                </button>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsEncryptionModalOpen(false)}
                    class="btn-secondary text-xs"
                  >
                    Close
                  </button>
                  <Show when={encryptionStatus()?.configured && encryptionStatus()?.isAdmin}>
                    <button
                      type="button"
                      onClick={runKeyRotation}
                      disabled={isRotatingKeys()}
                      class="btn-primary bg-cyan-600 hover:bg-cyan-500 text-white text-xs disabled:opacity-40"
                    >
                      {isRotatingKeys()
                        ? "Rotating..."
                        : rotateDryRun()
                          ? "Preview Rotation (Dry Run)"
                          : `🔄 Rotate to ${encryptionStatus()?.activeKeyVersion || "Active Key"}`}
                    </button>
                  </Show>
                </div>
              </div>
            </div>
          </div>
        </Show>
      </div>
    </main>
  );
}
