import { createMemo, createSignal, For, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { AlertTriangle, ArrowRight, Check, FlaskConical, Hourglass, KeyRound, Link2, RefreshCw, X, Zap } from "lucide-solid";
import {
  buildWebhookCurlExample,
  buildWebhookUrls,
  normalizeWebhookWorkflowId,
  type WebhookAuthMode,
  type WebhookExecutionMode,
  type WebhookHttpMethod,
  type WorkflowWebhookConfig,
} from "~/lib/workflowWebhooks";
import type { WorkflowDownstreamVariable } from "~/lib/workflowVariableChecker";

export interface WebhookConfigPanelProps {
  workflowId: string;
  isNew: boolean;
  config: WorkflowWebhookConfig;
  downstreamVars: WorkflowDownstreamVariable[];
  onChange: (next: WorkflowWebhookConfig) => void;
  onSaveWorkflow: () => Promise<string | null>;
  onClose: () => void;
}

export default function WebhookConfigPanel(props: WebhookConfigPanelProps) {
  const [freshToken, setFreshToken] = createSignal<string | null>(null);
  const [tokenBusy, setTokenBusy] = createSignal(false);
  const [tokenError, setTokenError] = createSignal<string | null>(null);
  const [copiedKey, setCopiedKey] = createSignal<string | null>(null);
  const [curlMode, setCurlMode] = createSignal<WebhookExecutionMode>(
    props.config.mode || "async"
  );
  const [testMode, setTestMode] = createSignal<WebhookExecutionMode>("sync");
  const [testTokenInput, setTestTokenInput] = createSignal("");
  const [testPayloadText, setTestPayloadText] = createSignal("");
  const [isTesting, setIsTesting] = createSignal(false);
  const [testResult, setTestResult] = createSignal<{
    status: number;
    ok: boolean;
    body: any;
    latencyMs: number;
  } | null>(null);

  const origin = () => (!isServer ? window.location.origin : "");
  const cleanId = () => normalizeWebhookWorkflowId(props.workflowId);
  const urls = createMemo(() => buildWebhookUrls(origin(), cleanId()));

  const sampleInputs = createMemo<Record<string, unknown>>(() => {
    const out: Record<string, unknown> = {};
    for (const v of props.downstreamVars || []) {
      if (v.hasDefaultValue && v.defaultValue !== undefined) {
        out[v.name] = v.defaultValue;
      } else if (v.type === "number") {
        out[v.name] = 1;
      } else if (v.type === "boolean") {
        out[v.name] = true;
      } else if (v.type === "list") {
        out[v.name] = ["item1"];
      } else {
        out[v.name] = `example_${v.name}`;
      }
    }
    return out;
  });

  const effectiveTestPayload = () =>
    testPayloadText() !== ""
      ? testPayloadText()
      : JSON.stringify(sampleInputs(), null, 2);

  const curlSnippet = createMemo(() =>
    buildWebhookCurlExample({
      origin: origin() || "https://your-host",
      workflowId: cleanId() || "<workflow-id>",
      config: props.config,
      sampleInputs: sampleInputs(),
      tokenPlaceholder: freshToken() || "<YOUR_WEBHOOK_TOKEN>",
      modeOverride: curlMode(),
    })
  );

  const copyText = (key: string, text: string) => {
    if (isServer || !navigator?.clipboard?.writeText) return;
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const patchConfig = (patch: Partial<WorkflowWebhookConfig>) => {
    props.onChange({
      ...props.config,
      ...patch,
    });
  };

  const toggleAllowedMethod = (method: WebhookHttpMethod) => {
    const current: WebhookHttpMethod[] =
      Array.isArray(props.config.allowedMethods) && props.config.allowedMethods.length > 0
        ? [...props.config.allowedMethods]
        : ["POST"];
    const exists = current.includes(method);
    const next = exists ? current.filter((m) => m !== method) : [...current, method];
    patchConfig({ allowedMethods: next.length > 0 ? next : ["POST"] });
  };

  const updateMapping = (varName: string, expr: string) => {
    const next = { ...(props.config.inputMapping || {}) };
    if (expr.trim()) {
      next[varName] = expr;
    } else {
      delete next[varName];
    }
    patchConfig({ inputMapping: next });
  };

  const generateOrRotateToken = async () => {
    if (props.isNew) return;
    setTokenBusy(true);
    setTokenError(null);
    try {
      const res = await fetch(`/api/workflows/${cleanId()}/webhook-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          enable: true,
          webhook: props.config,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setTokenError(json.error || `Failed (${res.status})`);
        return;
      }
      if (json.data?.token) {
        setFreshToken(json.data.token);
        setTestTokenInput(json.data.token);
      }
      if (json.data?.webhook) {
        props.onChange(json.data.webhook);
      }
    } catch (e: any) {
      setTokenError(e?.message || "Failed to generate token");
    } finally {
      setTokenBusy(false);
    }
  };

  const revokeToken = async () => {
    if (props.isNew) return;
    if (!confirm("Revoke this webhook secret token? Existing callers using it will get 401 Unauthorized.")) {
      return;
    }
    setTokenBusy(true);
    setTokenError(null);
    try {
      const res = await fetch(`/api/workflows/${cleanId()}/webhook-token`, {
        method: "DELETE",
        credentials: "include",
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setTokenError(json.error || `Failed (${res.status})`);
        return;
      }
      setFreshToken(null);
      setTestTokenInput("");
      if (json.data?.webhook) {
        props.onChange(json.data.webhook);
      }
    } catch (e: any) {
      setTokenError(e?.message || "Failed to revoke token");
    } finally {
      setTokenBusy(false);
    }
  };

  const sendTestWebhook = async () => {
    if (props.isNew) return;
    setIsTesting(true);
    setTestResult(null);
    setTokenError(null);
    const startMs = Date.now();
    try {
      // Save latest webhook config (enabled/authMode/inputMapping/timeout) first
      await props.onSaveWorkflow();

      const targetUrl = testMode() === "sync" ? urls().syncUrl : urls().asyncUrl;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      const authMode = props.config.authMode || "bearer_token";
      const tokenVal = (testTokenInput() || freshToken() || "").trim();

      if (authMode === "bearer_token" && tokenVal) {
        if (props.config.secretHeader?.trim()) {
          headers[props.config.secretHeader.trim()] = tokenVal;
        } else {
          headers["Authorization"] = `Bearer ${tokenVal}`;
        }
      } else if (authMode === "hmac_sha256" && tokenVal && !isServer && crypto?.subtle) {
        const enc = new TextEncoder();
        const key = await crypto.subtle.importKey(
          "raw",
          enc.encode(tokenVal),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"]
        );
        const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(effectiveTestPayload()));
        const hex = Array.from(new Uint8Array(sigBuf))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const hdrName = props.config.secretHeader?.trim() || "X-Webhook-Signature-256";
        headers[hdrName] = `sha256=${hex}`;
      }

      const res = await fetch(targetUrl, {
        method: "POST",
        headers,
        body: effectiveTestPayload(),
      });
      const text = await res.text();
      let parsed: any = text;
      try {
        parsed = JSON.parse(text);
      } catch {}
      setTestResult({
        status: res.status,
        ok: res.ok,
        body: parsed,
        latencyMs: Date.now() - startMs,
      });
    } catch (e: any) {
      setTestResult({
        status: 0,
        ok: false,
        body: { error: e?.message || String(e) },
        latencyMs: Date.now() - startMs,
      });
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <div class="mb-6 rounded-xl border border-emerald-500/30 bg-[#10131c]/95 p-5 space-y-4 shadow-xl backdrop-blur-sm">
      {/* Header */}
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[#2a2a3a] pb-3.5">
        <div class="flex items-center gap-3">
          <span class="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300">
            <Link2 size={18} class="shrink-0" aria-hidden="true" />
          </span>
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="text-sm font-bold text-white uppercase tracking-wider">
                Webhook Trigger
              </h3>
              <span
                class={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border ${
                  props.config.enabled
                    ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                    : "bg-zinc-800 text-zinc-400 border-zinc-700"
                }`}
              >
                {props.config.enabled ? "● Active" : "Disabled"}
              </span>
              <Show when={(props.config.triggerCount || 0) > 0}>
                <span class="text-[10px] text-[#8b8b9e] font-mono">
                  {props.config.triggerCount} call{props.config.triggerCount === 1 ? "" : "s"}
                </span>
              </Show>
            </div>
            <p class="text-[11px] text-[#8b8b9e] mt-0.5">
              Execute this workflow via HTTP POST/PUT/GET instead of (or alongside) a Dashboard. JSON body keys automatically populate workflow variables.
            </p>
          </div>
        </div>

        <div class="flex items-center gap-3">
          <label class="inline-flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={Boolean(props.config.enabled)}
              disabled={props.isNew}
              onChange={(e) => patchConfig({ enabled: e.currentTarget.checked })}
              class="h-4 w-4 rounded border-[#2a2a3a] bg-[#0a0a0f] text-emerald-500 focus:ring-emerald-500"
            />
            <span class="text-xs font-semibold text-white">Enable Webhook</span>
          </label>
          <button
            type="button"
            onClick={props.onClose}
            class="inline-flex items-center gap-1 text-[#8b8b9e] hover:text-white text-xs px-2 py-1 rounded-lg border border-[#2a2a3a] hover:bg-[#1e1e2e] transition-colors"
          >
            <X size={12} class="shrink-0" aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>
      </div>

      <Show
        when={!props.isNew}
        fallback={
          <div class="rounded-lg border border-amber-500/30 bg-amber-950/20 p-4 flex flex-wrap items-center justify-between gap-3">
            <div class="text-xs text-amber-200">
              Save this workflow first to assign a permanent webhook URL and generate a secret token.
            </div>
            <button
              type="button"
              onClick={() => props.onSaveWorkflow()}
              class="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-600 hover:bg-amber-500 text-white transition-colors"
            >
              Save Workflow Now
            </button>
          </div>
        }
      >
        {/* Endpoint URLs */}
        <div class="space-y-2">
          <div class="text-[11px] font-bold uppercase tracking-wider text-emerald-300">
            Webhook Endpoints
          </div>
          <div class="grid grid-cols-1 gap-2">
            <For
              each={[
                { key: "default", label: "Default", hint: `Uses configured mode (${props.config.mode || "async"})`, url: urls().defaultUrl },
                { key: "async", label: "Async", hint: "Returns 202 + runId immediately", url: urls().asyncUrl },
                { key: "sync", label: "Sync", hint: "Waits for workflow output (200 OK)", url: urls().syncUrl },
              ]}
            >
              {(row) => (
                <div class="flex flex-wrap sm:flex-nowrap items-center gap-2 rounded-lg border border-[#2a2a3a] bg-[#0a0a10] px-3 py-2">
                  <span class="w-14 shrink-0 text-[10px] font-bold uppercase text-emerald-300">
                    {row.label}
                  </span>
                  <code class="flex-1 min-w-0 truncate text-xs font-mono text-slate-200" title={row.url}>
                    {row.url}
                  </code>
                  <span class="hidden md:inline text-[10px] text-[#6b7280] shrink-0">
                    {row.hint}
                  </span>
                  <button
                    type="button"
                    onClick={() => copyText(row.key, row.url)}
                    class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-[#181826] hover:bg-emerald-500/20 text-slate-200 border border-[#2a2a3a] shrink-0 transition-colors"
                  >
                    <Show when={copiedKey() === row.key} fallback="Copy">
                      <Check size={10} class="shrink-0" aria-hidden="true" />
                      <span>Copied</span>
                    </Show>
                  </button>
                </div>
              )}
            </For>
          </div>
        </div>

        {/* Mode, Methods & Auth Settings */}
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
          {/* Execution Mode & Methods */}
          <div class="rounded-lg border border-[#2a2a3a] bg-[#0b0b12] p-3.5 space-y-3">
            <div class="text-[11px] font-bold uppercase tracking-wider text-sky-300">
              Execution &amp; HTTP Methods
            </div>
            <div>
              <label class="mb-1 block text-[11px] font-semibold text-[#9ca3af]">
                Default Mode (for base URL)
              </label>
              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    patchConfig({ mode: "async" });
                    setCurlMode("async");
                  }}
                  class={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                    (props.config.mode || "async") === "async"
                      ? "bg-sky-500/20 border-sky-400 text-sky-200"
                      : "bg-[#141420] border-[#2a2a3a] text-[#8b8b9e] hover:text-white"
                  }`}
                >
                  <Zap size={12} class="shrink-0" aria-hidden="true" />
                  <span>Async (Run ID)</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    patchConfig({ mode: "sync" });
                    setCurlMode("sync");
                  }}
                  class={`inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                    props.config.mode === "sync"
                      ? "bg-emerald-500/20 border-emerald-400 text-emerald-200"
                      : "bg-[#141420] border-[#2a2a3a] text-[#8b8b9e] hover:text-white"
                  }`}
                >
                  <Hourglass size={12} class="shrink-0" aria-hidden="true" />
                  <span>Sync (Wait Output)</span>
                </button>
              </div>
            </div>

            <div class="flex items-center justify-between gap-2">
              <label class="text-[11px] font-semibold text-[#9ca3af]">
                Sync Timeout (seconds):
              </label>
              <input
                type="number"
                min="1"
                max="120"
                class="w-24 rounded border border-[#2a2a3a] bg-[#141420] px-2 py-1 text-xs font-mono text-white focus:border-emerald-400 outline-none"
                value={Math.round((props.config.syncTimeoutMs || 30_000) / 1000)}
                onInput={(e) => {
                  const sec = Math.min(120, Math.max(1, Number(e.currentTarget.value) || 30));
                  patchConfig({ syncTimeoutMs: sec * 1000 });
                }}
              />
            </div>

            <div>
              <label class="mb-1 block text-[11px] font-semibold text-[#9ca3af]">
                Allowed HTTP Methods
              </label>
              <div class="flex flex-wrap gap-2">
                <For each={["POST", "PUT", "GET"] as WebhookHttpMethod[]}>
                  {(m) => {
                    const checked = () =>
                      (props.config.allowedMethods || ["POST"]).includes(m);
                    return (
                      <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[#2a2a3a] bg-[#141420] text-xs font-mono text-slate-200 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={checked()}
                          onChange={() => toggleAllowedMethod(m)}
                          class="rounded border-[#2a2a3a] bg-[#0a0a0f] text-emerald-500"
                        />
                        <span>{m}</span>
                      </label>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>

          {/* Authentication & Secret Token */}
          <div class="rounded-lg border border-[#2a2a3a] bg-[#0b0b12] p-3.5 space-y-3">
            <div class="text-[11px] font-bold uppercase tracking-wider text-amber-300">
              Authentication &amp; Secret
            </div>

            <div>
              <label class="mb-1 block text-[11px] font-semibold text-[#9ca3af]">
                Auth Mode
              </label>
              <select
                class="w-full rounded-lg border border-[#2a2a3a] bg-[#141420] px-2.5 py-1.5 text-xs text-white focus:border-amber-400 outline-none"
                value={props.config.authMode || "bearer_token"}
                onChange={(e) =>
                  patchConfig({ authMode: e.currentTarget.value as WebhookAuthMode })
                }
              >
                <option value="bearer_token">Bearer / Header Token (Recommended)</option>
                <option value="hmac_sha256">HMAC-SHA256 Signature (GitHub / Stripe style)</option>
                <option value="none">Public (No Auth)</option>
              </select>
            </div>

            <Show when={(props.config.authMode || "bearer_token") === "none"}>
              <div class="rounded-lg border border-amber-500/40 bg-amber-950/30 px-2.5 py-2 text-[11px] text-amber-200 flex items-start gap-1.5">
                <AlertTriangle size={13} class="shrink-0 mt-0.5" aria-hidden="true" />
                <span>Public mode allows anyone with this URL to trigger the workflow without a token.</span>
              </div>
            </Show>

            <Show when={(props.config.authMode || "bearer_token") !== "none"}>
              <div class="space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <Show
                    when={props.config.hasToken || props.config.tokenPrefix}
                    fallback={
                      <span class="text-[11px] text-amber-300">
                        No secret token generated yet.
                      </span>
                    }
                  >
                    <div class="text-[11px] text-emerald-300 font-mono">
                      Active: <span class="text-white">{props.config.tokenPrefix || "sf_wh_••••"}</span>
                    </div>
                  </Show>
                  <div class="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={tokenBusy()}
                      onClick={generateOrRotateToken}
                      class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-600/25 hover:bg-amber-600/40 text-amber-200 border border-amber-500/40 transition-colors disabled:opacity-50"
                    >
                      <Show when={!tokenBusy()} fallback={<span>Working...</span>}>
                        <Show
                          when={props.config.hasToken}
                          fallback={
                            <>
                              <KeyRound size={11} class="shrink-0" aria-hidden="true" />
                              <span>Generate Secret</span>
                            </>
                          }
                        >
                          <RefreshCw size={11} class="shrink-0" aria-hidden="true" />
                          <span>Rotate Secret</span>
                        </Show>
                      </Show>
                    </button>
                    <Show when={props.config.hasToken}>
                      <button
                        type="button"
                        disabled={tokenBusy()}
                        onClick={revokeToken}
                        class="px-2 py-1 rounded-lg text-[11px] font-semibold bg-red-500/15 hover:bg-red-500/30 text-red-300 border border-red-500/35 transition-colors disabled:opacity-50"
                      >
                        Revoke
                      </button>
                    </Show>
                  </div>
                </div>

                {/* One-time plaintext token display */}
                <Show when={freshToken()}>
                  {(tok) => (
                    <div class="rounded-lg border border-emerald-500/50 bg-emerald-950/35 p-2.5 space-y-1.5">
                      <div class="flex items-center justify-between gap-2">
                        <span class="inline-flex items-center gap-1 text-[10px] font-bold uppercase text-emerald-300">
                          <Check size={11} class="shrink-0" aria-hidden="true" />
                          <span>Copy now — shown only once</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => copyText("fresh_token", tok())}
                          class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-600 hover:bg-emerald-500 text-white"
                        >
                          <Show when={copiedKey() === "fresh_token"} fallback="Copy Token">
                            <Check size={10} class="shrink-0" aria-hidden="true" />
                            <span>Copied!</span>
                          </Show>
                        </button>
                      </div>
                      <code class="block break-all font-mono text-[11px] text-emerald-100 bg-[#070a0d] p-1.5 rounded border border-emerald-500/30">
                        {tok()}
                      </code>
                    </div>
                  )}
                </Show>

                <Show when={tokenError()}>
                  <div class="text-[11px] text-red-300 bg-red-950/30 border border-red-500/35 rounded px-2.5 py-1.5">
                    {tokenError()}
                  </div>
                </Show>

                <div>
                  <label class="mb-1 block text-[10px] font-semibold text-[#8b8b9e]">
                    Custom Header Name (optional)
                  </label>
                  <input
                    type="text"
                    class="w-full rounded border border-[#2a2a3a] bg-[#141420] px-2.5 py-1 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-amber-400 outline-none"
                    placeholder={
                      props.config.authMode === "hmac_sha256"
                        ? "Default: X-Webhook-Signature-256"
                        : "Default: Authorization: Bearer / X-Webhook-Token"
                    }
                    value={props.config.secretHeader || ""}
                    onInput={(e) => patchConfig({ secretHeader: e.currentTarget.value })}
                  />
                </div>
              </div>
            </Show>
          </div>
        </div>

        {/* Input Mapping for Workflow Variables */}
        <Show when={(props.downstreamVars || []).length > 0}>
          <div class="rounded-lg border border-[#2a2a3a] bg-[#0b0b12] p-3.5 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="inline-flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-indigo-300">
                <span>Payload</span>
                <ArrowRight size={11} class="shrink-0" aria-hidden="true" />
                <span>Workflow Variable Mapping</span>
              </div>
              <span class="text-[10px] text-[#8b8b9e]">
                Leave blank to read top-level JSON key directly (e.g. <code class="text-indigo-200">{`{"space": "..."}`}</code>)
              </span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <For each={props.downstreamVars}>
                {(v) => (
                  <div class="flex items-center gap-2 rounded-lg border border-indigo-500/25 bg-[#12121d] px-2.5 py-1.5">
                    <span class="font-mono text-xs font-bold text-indigo-200 shrink-0">
                      {`{{ ${v.name} }}`}
                    </span>
                    <span class="text-[#6b7280] text-xs">←</span>
                    <input
                      type="text"
                      class="flex-1 min-w-0 bg-[#0a0a10] border border-[#2a2a3a] rounded px-2 py-0.5 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-indigo-400 outline-none"
                      placeholder={`body.${v.name}`}
                      value={props.config.inputMapping?.[v.name] || ""}
                      onInput={(e) => updateMapping(v.name, e.currentTarget.value)}
                    />
                  </div>
                )}
              </For>
            </div>
            <div class="text-[10px] text-[#6b7280]">
              Raw webhook data is also accessible directly in step templates via{" "}
              <code class="text-slate-300">{`{{ webhook.body.* }}`}</code>,{" "}
              <code class="text-slate-300">{`{{ webhook.headers.* }}`}</code>, and{" "}
              <code class="text-slate-300">{`{{ webhook.query.* }}`}</code>.
            </div>
          </div>
        </Show>

        {/* Sample curl & Built-in Test Runner */}
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Live curl snippet */}
          <div class="rounded-lg border border-[#2a2a3a] bg-[#0b0b12] p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-bold uppercase tracking-wider text-slate-300">
                Sample cURL
              </span>
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setCurlMode("async")}
                  class={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                    curlMode() === "async"
                      ? "bg-sky-500/20 text-sky-200 border border-sky-400/40"
                      : "text-[#8b8b9e] hover:text-white"
                  }`}
                >
                  Async
                </button>
                <button
                  type="button"
                  onClick={() => setCurlMode("sync")}
                  class={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                    curlMode() === "sync"
                      ? "bg-emerald-500/20 text-emerald-200 border border-emerald-400/40"
                      : "text-[#8b8b9e] hover:text-white"
                  }`}
                >
                  Sync
                </button>
                <button
                  type="button"
                  onClick={() => copyText("curl", curlSnippet())}
                  class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-[#181826] hover:bg-purple-500/25 text-slate-200 border border-[#2a2a3a]"
                >
                  <Show when={copiedKey() === "curl"} fallback="Copy cURL">
                    <Check size={10} class="shrink-0" aria-hidden="true" />
                    <span>Copied</span>
                  </Show>
                </button>
              </div>
            </div>
            <pre class="overflow-x-auto rounded-lg bg-[#07070c] border border-[#222232] p-2.5 text-[11px] font-mono text-emerald-200 custom-scrollbar whitespace-pre-wrap break-all">
              {curlSnippet()}
            </pre>
          </div>

          {/* Live Test Webhook */}
          <div class="rounded-lg border border-[#2a2a3a] bg-[#0b0b12] p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-purple-300">
                <FlaskConical size={12} class="shrink-0" aria-hidden="true" />
                <span>Test Webhook</span>
              </span>
              <div class="flex items-center gap-1.5">
                <select
                  class="rounded border border-[#2a2a3a] bg-[#141420] px-2 py-0.5 text-[10px] text-white outline-none"
                  value={testMode()}
                  onChange={(e) => setTestMode(e.currentTarget.value as WebhookExecutionMode)}
                >
                  <option value="sync">Sync (/sync)</option>
                  <option value="async">Async (/async)</option>
                </select>
                <button
                  type="button"
                  disabled={isTesting() || !props.config.enabled}
                  onClick={sendTestWebhook}
                  title={
                    !props.config.enabled
                      ? "Enable the webhook first to test it"
                      : "Save settings and send a live HTTP POST to this webhook"
                  }
                  class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-purple-600 hover:bg-purple-500 text-white disabled:opacity-40 transition-colors"
                >
                  {isTesting() ? "Sending..." : "Send Test"}
                </button>
              </div>
            </div>

            <Show when={(props.config.authMode || "bearer_token") !== "none"}>
              <input
                type="password"
                class="w-full rounded border border-[#2a2a3a] bg-[#141420] px-2.5 py-1 text-xs font-mono text-white placeholder-[#5b5b6e] focus:border-purple-400 outline-none"
                placeholder="Paste webhook secret token for test call..."
                value={testTokenInput()}
                onInput={(e) => setTestTokenInput(e.currentTarget.value)}
              />
            </Show>

            <textarea
              rows={3}
              class="w-full rounded-lg border border-[#2a2a3a] bg-[#07070c] p-2 text-xs font-mono text-slate-200 focus:border-purple-400 outline-none"
              value={effectiveTestPayload()}
              onInput={(e) => setTestPayloadText(e.currentTarget.value)}
            />

            <Show when={testResult()}>
              {(res) => (
                <div
                  class={`rounded-lg border p-2 text-[11px] font-mono ${
                    res().ok
                      ? "border-emerald-500/40 bg-emerald-950/25 text-emerald-200"
                      : "border-red-500/40 bg-red-950/25 text-red-200"
                  }`}
                >
                  <div class="flex items-center justify-between mb-1 font-sans text-[10px] font-bold">
                    <span>HTTP {res().status || "ERR"}</span>
                    <span>{res().latencyMs}ms</span>
                  </div>
                  <pre class="max-h-28 overflow-auto whitespace-pre-wrap break-all custom-scrollbar">
                    {typeof res().body === "string"
                      ? res().body
                      : JSON.stringify(res().body, null, 2)}
                  </pre>
                </div>
              )}
            </Show>
          </div>
        </div>
      </Show>
    </div>
  );
}
