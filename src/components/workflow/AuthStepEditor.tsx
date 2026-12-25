import { createMemo, createSignal, For, Show } from "solid-js";
import { ArrowUpRight, Check, Lock, RefreshCw, Zap } from "lucide-solid";
import { isOAuthProvider } from "~/lib/stepCategories";
import { isVaultSecretRef } from "~/lib/vaultRef";

export interface AuthStepEditorProps {
  step: any;
  connections: any[];
  connectionsLoading?: boolean;
  prefetchedTokens: Record<string, { loading: boolean; token?: string; error?: string; latencyMs?: number }>;
  onUpdate: (field: string, value: any) => void;
  onUpdateMany?: (patch: Record<string, any>) => void;
  onPrefetch: (connId: string, force?: boolean) => void;
  onRefreshConnections: () => void;
}

function hasTemplateSyntax(val: unknown): boolean {
  return typeof val === "string" && val.includes("{{");
}

function sanitizeOutputVar(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "");
}

export default function AuthStepEditor(props: AuthStepEditorProps) {
  const [showAdvanced, setShowAdvanced] = createSignal(false);
  const [copiedChip, setCopiedChip] = createSignal<string | null>(null);

  const authConnections = createMemo(() => {
    const all = (props.connections || []).filter((c: any) => isOAuthProvider(c));
    // Standalone Auth connections (type === "oauth") appear first
    return [...all].sort((a: any, b: any) => {
      const aStand = a?.type === "oauth" ? 0 : 1;
      const bStand = b?.type === "oauth" ? 0 : 1;
      if (aStand !== bStand) return aStand - bStand;
      return String(a?.name || "").localeCompare(String(b?.name || ""));
    });
  });

  const selectedConnId = createMemo(() => {
    const explicit = props.step?.authConnectionId ?? props.step?.connectionId;
    if (explicit === "__custom__") return "";
    return explicit || "";
  });

  const selectedConn = createMemo(() => {
    const id = selectedConnId();
    if (!id) return undefined;
    return (props.connections || []).find((c: any) => c.id === id);
  });

  const tokState = createMemo(() => {
    const id = selectedConnId();
    if (!id) return undefined;
    const cleanId = String(id).replace(/^connection:/, "").replace(/[⟨⟩]/g, "").trim();
    return props.prefetchedTokens[cleanId] || props.prefetchedTokens[id];
  });

  const outputVarName = createMemo(() => {
    const raw = typeof props.step?.tokenOutputVar === "string" ? props.step.tokenOutputVar.trim() : "";
    return sanitizeOutputVar(raw) || "auth_token";
  });

  const hasDynamicVars = createMemo(() =>
    [
      props.step?.tokenUrl,
      props.step?.tokenClientId,
      props.step?.tokenClientSecret,
      props.step?.tokenUsername,
      props.step?.tokenPassword,
      props.step?.tokenScope,
      props.step?.tokenBody,
    ].some((v) => hasTemplateSyntax(v))
  );

  const effectiveGrantType = createMemo(
    () => props.step?.tokenGrantType || selectedConn()?.tokenGrantType || "password"
  );

  const copySnippet = (text: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
      setCopiedChip(text);
      setTimeout(() => setCopiedChip((prev) => (prev === text ? null : prev)), 1500);
    }
  };

  return (
    <div class="mb-4 space-y-4">
      {/* Header Banner */}
      <div class="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-100 flex items-start gap-3">
        <Lock size={18} class="shrink-0 text-rose-300 mt-0.5" aria-hidden="true" />
        <div class="space-y-1.5 flex-1 min-w-0">
          <div class="font-bold text-rose-200 flex flex-wrap items-center gap-2">
            <span>Authentication Step (One Login → Many Steps)</span>
            <span class="text-[10px] font-mono px-2 py-0.5 rounded-full bg-rose-500/20 border border-rose-500/35 text-rose-200">
              → {`{{ ${outputVarName()} }}`}
            </span>
          </div>
          <p class="text-[11px] text-rose-100/80">
            Logs in once using a saved <strong>Auth Connection</strong> (plus optional <code class="font-mono text-[10px] text-amber-200">{`{{ variable }}`}</code> overrides from Dashboard end-user forms), extracts the access token, and stores it into a variable for all later steps.
          </p>
        </div>
      </div>

      {/* 1. Saved Auth Connection Picker */}
      <div class="space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <label class="block text-xs font-semibold text-[#8b8b9e] uppercase tracking-wider">
            Auth Connection (Optional Base Config)
          </label>
          <div class="flex items-center gap-2">
            <button
              type="button"
              onClick={() => props.onRefreshConnections()}
              class="px-2 py-0.5 text-[10px] font-semibold rounded bg-[#1e1e2e] hover:bg-[#2a2a3a] text-[#8b8b9e] hover:text-white border border-[#2a2a3a] transition-colors flex items-center gap-1"
              title="Reload connections from server"
            >
              <RefreshCw size={11} class="shrink-0" aria-hidden="true" />
              <span>Refresh</span>
            </button>
            <a
              href="/connections"
              target="_blank"
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 border border-rose-500/30 transition-colors"
            >
              <span>+ New Auth Connection</span>
              <ArrowUpRight size={11} class="shrink-0" aria-hidden="true" />
            </a>
          </div>
        </div>

        <select
          class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2.5 text-sm text-white focus:border-rose-500 focus:outline-none"
          value={selectedConnId() || "__custom__"}
          onChange={(e) => {
            const val = e.currentTarget.value;
            if (val === "__custom__") {
              if (props.onUpdateMany) {
                props.onUpdateMany({ authConnectionId: "__custom__", connectionId: "" });
              } else {
                props.onUpdate("authConnectionId", "__custom__");
                props.onUpdate("connectionId", "");
              }
            } else {
              if (props.onUpdateMany) {
                props.onUpdateMany({ authConnectionId: val, connectionId: val });
              } else {
                props.onUpdate("authConnectionId", val);
                props.onUpdate("connectionId", val);
              }
              const conn = (props.connections || []).find((c: any) => c.id === val);
              if (conn?.oauthVerifiedAt && !hasDynamicVars()) {
                props.onPrefetch(val, false);
              }
            }
          }}
        >
          <option value="__custom__">Custom Inline OAuth (No Saved Connection)</option>
          <For each={authConnections()}>
            {(conn: any) => (
              <option value={conn.id}>
                {conn.name}{" "}
                {conn.type === "oauth" ? "[Auth]" : `[${String(conn.type || "http").toUpperCase()}]`}{" "}
                {conn.oauthVerifiedAt
                  ? "(Verified)"
                  : !conn.tokenUsername && !conn.tokenPassword && conn.tokenGrantType !== "client_credentials"
                    ? "(Template — Empty Creds)"
                    : "(Not tested)"}
              </option>
            )}
          </For>
        </select>

        {/* Inherited Connection Summary Strip */}
        <Show when={selectedConn()}>
          <div class="p-3 rounded-xl bg-black/30 border border-rose-500/20 space-y-2 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-bold text-white">{selectedConn()?.name}</span>
                <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#1e1e2e] border border-[#2a2a3a] text-rose-200">
                  {selectedConn()?.tokenGrantType || "password"}
                </span>
                <Show when={selectedConn()?.tokenClientId}>
                  <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#1e1e2e] border border-[#2a2a3a] text-[#c4c4d4]">
                    client_id: {selectedConn()?.tokenClientId}
                  </span>
                </Show>
                <Show when={selectedConn()?.tokenClientSecret}>
                  <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-emerald-300">
                    client_secret: <Lock size={10} class="shrink-0" aria-hidden="true" /> Saved
                  </span>
                </Show>
                <Show
                  when={selectedConn()?.tokenUsername}
                  fallback={
                    <Show when={effectiveGrantType() === "password"}>
                      <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-200">
                        username: (empty — fill below)
                      </span>
                    </Show>
                  }
                >
                  <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#1e1e2e] border border-[#2a2a3a] text-[#c4c4d4]">
                    user: {selectedConn()?.tokenUsername}
                  </span>
                </Show>
                <Show
                  when={selectedConn()?.tokenPassword}
                  fallback={
                    <Show when={effectiveGrantType() === "password"}>
                      <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-200">
                        password: (empty — fill below)
                      </span>
                    </Show>
                  }
                >
                  <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-emerald-300">
                    password: <Lock size={10} class="shrink-0" aria-hidden="true" /> Saved
                  </span>
                </Show>
              </div>

              <Show when={!hasDynamicVars() && (selectedConn()?.tokenPassword || selectedConn()?.tokenGrantType === "client_credentials")}>
                <button
                  type="button"
                  onClick={() => props.onPrefetch(selectedConn()!.id, true)}
                  disabled={tokState()?.loading}
                  class="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 text-[11px] font-semibold border border-amber-500/30 transition-colors disabled:opacity-40"
                >
                  {tokState()?.loading ? "Fetching..." : "↻ Test Saved Login"}
                </button>
              </Show>
            </div>
            <div class="text-[11px] font-mono text-[#8b8b9e] break-all">
              Endpoint: {selectedConn()?.tokenUrl || selectedConn()?.url || "(not set)"}
            </div>
            <Show when={tokState()?.token}>
              <div class="p-2 rounded bg-black/60 border border-emerald-500/20 font-mono text-[11px] text-emerald-300 break-all">
                <span class="text-[#8b8b9e]">Preview Token:</span> {tokState()!.token!.slice(0, 48)}...
              </div>
            </Show>
            <Show when={tokState()?.error}>
              <div class="p-2 rounded bg-red-950/40 border border-red-500/20 font-mono text-[11px] text-red-300 break-all">
                Error: {tokState()!.error}
              </div>
            </Show>
          </div>
        </Show>
      </div>

      {/* 2. Output Token Variable Binding */}
      <div class="p-3.5 rounded-xl bg-emerald-500/5 border border-emerald-500/25 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <label class="block text-xs font-bold text-emerald-300">
              Extract Access Token Into Variable
            </label>
            <p class="text-[10px] text-[#8b8b9e]">
              Later steps can reuse this login by selecting <strong>Authentication → Auth Step</strong> or pasting the variable below.
            </p>
          </div>
          <div class="flex items-center gap-1.5">
            <span class="text-[11px] font-mono text-[#8b8b9e]">Variable:</span>
            <input
              type="text"
              class="w-44 rounded-lg border border-emerald-500/40 bg-[#12121d] px-2.5 py-1.5 text-xs font-mono font-bold text-emerald-200 focus:border-emerald-400 focus:outline-none"
              value={props.step?.tokenOutputVar ?? "auth_token"}
              onInput={(e) => props.onUpdate("tokenOutputVar", sanitizeOutputVar(e.currentTarget.value))}
              placeholder="auth_token"
            />
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 pt-1 font-mono text-[10px]">
          <For
            each={[
              `{{ ${outputVarName()} }}`,
              `{{ vars.${outputVarName()} }}`,
              `{{ steps.${props.step?.id}.response.access_token }}`,
            ]}
          >
            {(chip) => (
              <button
                type="button"
                onClick={() => copySnippet(chip)}
                class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black/40 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 transition-colors"
                title="Click to copy template variable"
              >
                <Show when={copiedChip() === chip} fallback={chip}>
                  <Check size={10} class="shrink-0" aria-hidden="true" />
                  <span>Copied</span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </div>

      {/* 3. Dynamic Variable Overrides (User / Password / Client / Scope) */}
      <div class="p-3.5 rounded-xl bg-[#11111a] border border-[#2a2a3a] space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-bold text-white">
              Credential Overrides &amp; Dashboard Form Variables
            </div>
            <p class="text-[10px] text-[#8b8b9e]">
              Leave any field blank to inherit from the Auth Connection. Enter <code class="font-mono text-indigo-300">{`{{ variable }}`}</code> to collect credentials from a Dashboard form or Workflow variables.
            </p>
          </div>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                if (props.onUpdateMany) {
                  props.onUpdateMany({
                    tokenGrantType: "password",
                    tokenUsername: "{{ username }}",
                    tokenPassword: "{{ password }}",
                  });
                } else {
                  props.onUpdate("tokenGrantType", "password");
                  props.onUpdate("tokenUsername", "{{ username }}");
                  props.onUpdate("tokenPassword", "{{ password }}");
                }
              }}
              class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/35 text-indigo-200 text-[10px] font-bold transition-colors"
              title="Bind username & password to {{ username }} and {{ password }} for end-user Dashboard login"
            >
              <Zap size={11} class="shrink-0" aria-hidden="true" />
              <span>Bind Dashboard User Login</span>
            </button>
          </div>
        </div>

        {/* Row 1: Grant Type, Auth Scheme, Scope */}
        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Grant Type</label>
            <select
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
              value={props.step?.tokenGrantType || ""}
              onChange={(e) => props.onUpdate("tokenGrantType", e.currentTarget.value || undefined)}
            >
              <option value="">
                Inherit ({selectedConn()?.tokenGrantType || "password"})
              </option>
              <option value="password">password (User Login)</option>
              <option value="client_credentials">client_credentials (Service M2M)</option>
              <option value="custom">custom</option>
            </select>
          </div>

          <div>
            <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Request Auth Scheme</label>
            <select
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-rose-500 focus:outline-none"
              value={props.step?.tokenAuthScheme || ""}
              onChange={(e) => props.onUpdate("tokenAuthScheme", e.currentTarget.value || undefined)}
            >
              <option value="">
                Inherit ({selectedConn()?.tokenAuthScheme || "none"})
              </option>
              <option value="none">None (Client creds in form body)</option>
              <option value="basic">Basic Auth Header (Client ID : Secret)</option>
              <option value="bearer">Static Bearer Token</option>
            </select>
          </div>

          <div>
            <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Scope Override</label>
            <input
              type="text"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
              value={props.step?.tokenScope || ""}
              onInput={(e) => props.onUpdate("tokenScope", e.currentTarget.value)}
              placeholder={selectedConn()?.tokenScope ? `Inherit (${selectedConn()?.tokenScope})` : "openid or {{ scope }}"}
            />
          </div>
        </div>

        {/* Row 2: Username & Password (shown for password / custom grant) */}
        <Show when={effectiveGrantType() !== "client_credentials"}>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <div class="mb-1 flex items-center justify-between">
                <label class="text-[11px] font-medium text-[#8b8b9e]">Username</label>
                <button
                  type="button"
                  onClick={() => props.onUpdate("tokenUsername", "{{ username }}")}
                  class="text-[9px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/15 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/30"
                >
                  + {`{{ username }}`}
                </button>
              </div>
              <input
                type="text"
                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
                value={props.step?.tokenUsername || ""}
                onInput={(e) => props.onUpdate("tokenUsername", e.currentTarget.value)}
                placeholder={
                  selectedConn()?.tokenUsername
                    ? `Inherit (${selectedConn()?.tokenUsername}) or {{ username }}`
                    : "{{ username }}"
                }
              />
            </div>

            <div>
              <div class="mb-1 flex items-center justify-between">
                <label class="text-[11px] font-medium text-[#8b8b9e]">
                  Password <span class="text-[9px] text-indigo-300/80">(masked on Dashboard forms)</span>
                </label>
                <button
                  type="button"
                  onClick={() => props.onUpdate("tokenPassword", "{{ password }}")}
                  class="text-[9px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/15 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/30"
                >
                  + {`{{ password }}`}
                </button>
              </div>
              <input
                type={
                  hasTemplateSyntax(props.step?.tokenPassword) || isVaultSecretRef(props.step?.tokenPassword)
                    ? "text"
                    : "password"
                }
                class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
                value={props.step?.tokenPassword || ""}
                onInput={(e) => props.onUpdate("tokenPassword", e.currentTarget.value)}
                placeholder={
                  selectedConn()?.tokenPassword
                    ? "Inherit (saved) or {{ password }}"
                    : "{{ password }} or bao:..."
                }
              />
            </div>
          </div>
        </Show>

        {/* Row 3: Client ID & Client Secret */}
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <div class="mb-1 flex items-center justify-between">
              <label class="text-[11px] font-medium text-[#8b8b9e]">Client ID Override</label>
              <button
                type="button"
                onClick={() => props.onUpdate("tokenClientId", "{{ client_id }}")}
                class="text-[9px] font-mono px-1.5 py-0.5 rounded bg-[#1e1e2e] hover:bg-[#2a2a3a] text-[#8b8b9e] hover:text-white border border-[#2a2a3a]"
              >
                + {`{{ client_id }}`}
              </button>
            </div>
            <input
              type="text"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
              value={props.step?.tokenClientId || ""}
              onInput={(e) => props.onUpdate("tokenClientId", e.currentTarget.value)}
              placeholder={
                selectedConn()?.tokenClientId
                  ? `Inherit (${selectedConn()?.tokenClientId})`
                  : "Optional client_id or {{ client_id }}"
              }
            />
          </div>

          <div>
            <div class="mb-1 flex items-center justify-between">
              <label class="text-[11px] font-medium text-[#8b8b9e]">Client Secret Override</label>
              <button
                type="button"
                onClick={() => props.onUpdate("tokenClientSecret", "{{ client_secret }}")}
                class="text-[9px] font-mono px-1.5 py-0.5 rounded bg-[#1e1e2e] hover:bg-[#2a2a3a] text-[#8b8b9e] hover:text-white border border-[#2a2a3a]"
              >
                + {`{{ client_secret }}`}
              </button>
            </div>
            <input
              type={
                hasTemplateSyntax(props.step?.tokenClientSecret) || isVaultSecretRef(props.step?.tokenClientSecret)
                  ? "text"
                  : "password"
              }
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
              value={props.step?.tokenClientSecret || ""}
              onInput={(e) => props.onUpdate("tokenClientSecret", e.currentTarget.value)}
              placeholder={
                selectedConn()?.tokenClientSecret
                  ? "Inherit (saved) or {{ client_secret }}"
                  : "Optional secret, {{ client_secret }}, or bao:..."
              }
            />
          </div>
        </div>

        {/* Token Endpoint URL (always visible when Custom, or inside Advanced when a Connection is picked) */}
        <Show when={!selectedConn()}>
          <div>
            <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Endpoint URL *</label>
            <input
              type="text"
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
              value={props.step?.tokenUrl || ""}
              onInput={(e) => props.onUpdate("tokenUrl", e.currentTarget.value)}
              placeholder="https://auth.ux-ti.com/api/realms/master/protocol/openid-connect/token"
            />
          </div>
        </Show>

        {/* Collapsible Advanced Overrides */}
        <div class="pt-1 border-t border-[#2a2a3a]/60">
          <button
            type="button"
            onClick={() => setShowAdvanced(!showAdvanced())}
            class="text-[11px] font-semibold text-[#8b8b9e] hover:text-white flex items-center gap-1.5 transition-colors"
          >
            <span>{showAdvanced() ? "▾" : "▸"}</span>
            <span>Advanced Token Extraction &amp; Endpoint Overrides</span>
          </button>

          <Show when={showAdvanced()}>
            <div class="mt-3 space-y-3">
              <Show when={selectedConn()}>
                <div>
                  <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Token Endpoint URL Override</label>
                  <input
                    type="text"
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
                    value={props.step?.tokenUrl || ""}
                    onInput={(e) => props.onUpdate("tokenUrl", e.currentTarget.value)}
                    placeholder={`Inherit (${selectedConn()?.tokenUrl || selectedConn()?.url || ""})`}
                  />
                </div>
              </Show>

              <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">JSON Token Path</label>
                  <input
                    type="text"
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
                    value={props.step?.tokenPath || ""}
                    onInput={(e) => props.onUpdate("tokenPath", e.currentTarget.value)}
                    placeholder={`Inherit (${selectedConn()?.tokenPath || "access_token"})`}
                  />
                </div>
                <div>
                  <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Header Prefix</label>
                  <input
                    type="text"
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white font-mono focus:border-rose-500 focus:outline-none"
                    value={props.step?.tokenHeaderPrefix ?? ""}
                    onInput={(e) => props.onUpdate("tokenHeaderPrefix", e.currentTarget.value)}
                    placeholder={`Inherit (${selectedConn()?.tokenHeaderPrefix ?? "Bearer "})`}
                  />
                </div>
                <div>
                  <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Payload Encoding</label>
                  <select
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#1e1e2e] p-2 text-xs text-white focus:border-rose-500 focus:outline-none"
                    value={props.step?.tokenContentType || ""}
                    onChange={(e) => props.onUpdate("tokenContentType", e.currentTarget.value || undefined)}
                  >
                    <option value="">Inherit ({selectedConn()?.tokenContentType || "form-urlencoded"})</option>
                    <option value="application/x-www-form-urlencoded">application/x-www-form-urlencoded</option>
                    <option value="application/json">application/json</option>
                  </select>
                </div>
              </div>

              <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Extra / Custom Token Body Override</label>
                  <textarea
                    rows={2}
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-xs font-mono text-amber-300 focus:border-rose-500 focus:outline-none"
                    value={props.step?.tokenBody || ""}
                    onInput={(e) => props.onUpdate("tokenBody", e.currentTarget.value)}
                    placeholder="Leave empty to auto-build from fields above"
                  />
                </div>
                <div>
                  <label class="mb-1 block text-[11px] font-medium text-[#8b8b9e]">Custom Token Headers JSON Override</label>
                  <textarea
                    rows={2}
                    class="w-full rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-xs font-mono text-amber-300 focus:border-rose-500 focus:outline-none"
                    value={props.step?.tokenHeaders || ""}
                    onInput={(e) => props.onUpdate("tokenHeaders", e.currentTarget.value)}
                    placeholder='{"X-Custom-Header": "value"}'
                  />
                </div>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
