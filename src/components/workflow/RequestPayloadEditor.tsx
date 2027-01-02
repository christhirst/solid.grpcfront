import { createEffect, createSignal, For, on, Show } from "solid-js";
import { AlertCircle, Braces, Check, ChevronDown, ChevronRight, Undo2, Wand2 } from "lucide-solid";
import {
  magicFormatPayload,
  syncPayloadWithSchema,
  type GrpcRequestSchemaInfo,
} from "~/lib/payloadFormatter";

export interface RequestPayloadEditorProps {
  stepId: string;
  label: string;
  value: string;
  onChange: (next: string) => void;
  hint?: string;
  placeholder?: string;
  textareaClass?: string;
  canGenerate: boolean;
  generateTitle: string;
  generateLabel?: string;
  onGenerate: () => { payload: string; sourceLabel?: string } | null;
}

/**
 * Collapsible gRPC Request Schema reference card — folded by default so it does
 * not crowd the payload editor.
 */
export function GrpcRequestSchemaCard(props: { stepId: string; info: GrpcRequestSchemaInfo }) {
  const [expanded, setExpanded] = createSignal(false);

  createEffect(
    on(
      () => props.stepId,
      () => {
        setExpanded(false);
      }
    )
  );

  return (
    <div class="rounded-xl border border-[#2a2a3a] bg-[#12121d] px-3 py-2.5 space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded()}
          class="flex items-center gap-1.5 text-[11px] font-semibold text-[#b4b4c8] hover:text-white transition-colors"
        >
          <Show
            when={expanded()}
            fallback={<ChevronRight size={12} class="shrink-0 text-purple-400" aria-hidden="true" />}
          >
            <ChevronDown size={12} class="shrink-0 text-purple-400" aria-hidden="true" />
          </Show>
          <span>Request Schema:</span>
          <code class="font-mono text-[10px] text-purple-300">{props.info.requestType}</code>
          <span class="text-[10px] text-[#6e6e85] font-normal">
            ({props.info.fields.length} {props.info.fields.length === 1 ? "field" : "fields"})
          </span>
        </button>
      </div>
      <Show when={expanded() && props.info.fields.length > 0}>
        <div class="flex flex-wrap gap-1.5 pt-1 border-t border-[#2a2a3a]/60">
          <For each={props.info.fields}>
            {(f) => (
              <div class="inline-flex flex-wrap items-center gap-1 rounded-md border border-[#2a2a3a] bg-[#181826] px-2 py-1 text-[10px] font-mono">
                <span class="text-emerald-300 font-semibold">{f.name}</span>
                <span class="text-[#6e6e85]">:</span>
                <span class={f.nestedFields ? "text-amber-300" : f.enumValues ? "text-cyan-300" : "text-blue-300"}>
                  {f.typeLabel}
                </span>
                <Show when={f.nestedFields && f.nestedFields.length > 0}>
                  <span class="text-[#9a9ab0]">
                    {"{ "}
                    {f.nestedFields!.slice(0, 6).join(", ")}
                    {f.nestedFields!.length > 6 ? ", ..." : ""}
                    {" }"}
                  </span>
                </Show>
                <Show when={f.enumValues && f.enumValues.length > 0}>
                  <span class="text-cyan-200/80">
                    ({f.enumValues!.filter((v) => !v.endsWith("_UNSPECIFIED")).join(" | ") || f.enumValues!.join(" | ")})
                  </span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/**
 * Bruno-style request payload editor with explicit `Generate` (from schema/template),
 * `Magic Format` (JSON/template prettifier & repair), and one-click `Undo`.
 * Never overwrites user input automatically.
 */
export function RequestPayloadEditor(props: RequestPayloadEditorProps) {
  const [previousValue, setPreviousValue] = createSignal<string | null>(null);
  const [feedback, setFeedback] = createSignal<string | null>(null);
  const [formatError, setFormatError] = createSignal<string | null>(null);

  createEffect(
    on(
      () => props.stepId,
      () => {
        setPreviousValue(null);
        setFeedback(null);
        setFormatError(null);
      }
    )
  );

  const handleGenerate = () => {
    const res = props.onGenerate();
    if (!res) return;
    const current = props.value ?? "";
    const synced = syncPayloadWithSchema(current, res.payload);
    if (synced.changed) {
      if (current.trim().length > 0) {
        setPreviousValue(current);
      }
      props.onChange(synced.payload);
    }
    setFormatError(null);
    if (synced.mode === "generated") {
      setFeedback(res.sourceLabel ? `Generated from ${res.sourceLabel}` : "Schema generated");
    } else if (synced.added.length === 0 && synced.removed.length === 0) {
      setFeedback(
        synced.changed
          ? "Formatted (already matches schema)"
          : res.sourceLabel
            ? `Already up to date with ${res.sourceLabel}`
            : "Already up to date"
      );
    } else {
      const parts: string[] = [];
      if (synced.added.length > 0) parts.push(`+${synced.added.length} added`);
      if (synced.removed.length > 0) parts.push(`-${synced.removed.length} removed`);
      setFeedback(
        res.sourceLabel
          ? `Synced with ${res.sourceLabel} (${parts.join(", ")})`
          : `Synced (${parts.join(", ")})`
      );
    }
  };

  const handleMagicFormat = () => {
    const current = props.value ?? "";
    const res = magicFormatPayload(current);
    if (!res.ok) {
      setFeedback(null);
      setFormatError(res.error);
      return;
    }
    if (res.formatted !== current) {
      setPreviousValue(current);
      props.onChange(res.formatted);
    }
    setFormatError(null);
    setFeedback(res.repaired ? "Repaired & formatted" : "Formatted");
  };

  const handleUndo = () => {
    const prev = previousValue();
    if (prev === null) return;
    props.onChange(prev);
    setPreviousValue(null);
    setFeedback(null);
    setFormatError(null);
  };

  return (
    <div class="space-y-1.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <label class="text-xs font-semibold text-zinc-400 shrink-0">{props.label}</label>
          <Show when={props.hint}>
            <span class="hidden sm:inline text-[11px] text-blue-400 font-mono truncate">
              {props.hint}
            </span>
          </Show>
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          <Show when={previousValue() !== null}>
            <button
              type="button"
              onClick={handleUndo}
              title="Undo last Generate or Magic Format"
              class="inline-flex items-center gap-1 rounded-md border border-zinc-700/80 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:border-zinc-500 hover:bg-zinc-800 hover:text-white"
            >
              <Undo2 size={12} class="shrink-0" aria-hidden="true" />
              <span>Undo</span>
            </button>
          </Show>

          <button
            type="button"
            disabled={!props.canGenerate}
            onClick={handleGenerate}
            title={props.generateTitle}
            class="inline-flex items-center gap-1 rounded-md border border-purple-500/35 bg-purple-600/20 px-2 py-1 text-[11px] font-semibold text-purple-200 transition-colors hover:bg-purple-600/35 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Braces size={12} class="shrink-0" aria-hidden="true" />
            <span>{props.generateLabel || "Generate"}</span>
          </button>

          <button
            type="button"
            onClick={handleMagicFormat}
            title="Format & repair JSON payload (preserves {{ variables }})"
            class="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-600/15 px-2 py-1 text-[11px] font-semibold text-emerald-200 transition-colors hover:bg-emerald-600/30"
          >
            <Wand2 size={12} class="shrink-0" aria-hidden="true" />
            <span>Magic Format</span>
          </button>
        </div>
      </div>

      <textarea
        spellcheck={false}
        placeholder={props.placeholder}
        class={`${props.textareaClass || "h-32"} w-full resize-y font-mono text-sm rounded-lg border border-white/[0.08] bg-[#101018] p-3 text-emerald-300 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/50`}
        value={props.value ?? ""}
        onInput={(e) => {
          setFormatError(null);
          setFeedback(null);
          props.onChange(e.currentTarget.value);
        }}
      />

      <Show when={formatError()}>
        <div class="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-300">
          <AlertCircle size={12} class="shrink-0 mt-0.5" aria-hidden="true" />
          <span class="break-words">{formatError()}</span>
        </div>
      </Show>

      <Show when={!formatError() && feedback()}>
        <div class="flex items-center gap-1.5 text-[11px] text-emerald-400">
          <Check size={12} class="shrink-0" aria-hidden="true" />
          <span>{feedback()}</span>
        </div>
      </Show>
    </div>
  );
}

export default RequestPayloadEditor;
