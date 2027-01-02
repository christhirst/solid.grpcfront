import { createEffect, createSignal, on, Show } from "solid-js";
import { AlertCircle, Braces, Check, Undo2, Wand2 } from "lucide-solid";
import { magicFormatPayload } from "~/lib/payloadFormatter";

export interface RequestPayloadEditorProps {
  stepId: string;
  label: string;
  value: string;
  onChange: (next: string) => void;
  hint?: string;
  placeholder?: string;
  canGenerate: boolean;
  generateTitle: string;
  generateLabel?: string;
  onGenerate: () => { payload: string; sourceLabel?: string } | null;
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
    if (current.trim().length > 0 && current !== res.payload) {
      setPreviousValue(current);
    }
    props.onChange(res.payload);
    setFormatError(null);
    setFeedback(res.sourceLabel ? `Generated from ${res.sourceLabel}` : "Schema generated");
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
        class="h-32 w-full resize-y font-mono text-sm rounded-lg border border-white/[0.08] bg-[#101018] p-3 text-emerald-300 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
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
