import { For } from "solid-js";
import { Timer } from "lucide-solid";
import type { WorkflowStep } from "~/lib/stepCategories";

export interface TimerStepEditorProps {
  step: WorkflowStep;
  onUpdate: (field: string, value: any) => void;
}

const TIMER_PRESETS: Array<{ label: string; duration: number; unit: "ms" | "s" | "m" }> = [
  { label: "500ms", duration: 500, unit: "ms" },
  { label: "1s", duration: 1, unit: "s" },
  { label: "3s", duration: 3, unit: "s" },
  { label: "5s", duration: 5, unit: "s" },
  { label: "15s", duration: 15, unit: "s" },
  { label: "30s", duration: 30, unit: "s" },
  { label: "1m", duration: 1, unit: "m" },
];

export default function TimerStepEditor(props: TimerStepEditorProps) {
  const unit = () => props.step.timerUnit || "s";
  const durationDisplay = () =>
    props.step.timerDuration !== undefined && props.step.timerDuration !== ""
      ? String(props.step.timerDuration)
      : "5";
  const passThrough = () => props.step.timerPassThrough !== false;

  return (
    <div class="space-y-4 rounded-xl border border-sky-500/30 bg-sky-950/15 p-4">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-sky-500/20 pb-2.5">
        <div class="flex items-center gap-2">
          <Timer size={16} class="shrink-0 text-sky-300" aria-hidden="true" />
          <div>
            <div class="text-xs font-bold uppercase tracking-wider text-sky-300">
              Timer / Delay Step
            </div>
            <div class="text-[11px] text-[#8b8b9e]">
              Pauses execution between steps before triggering downstream steps (supports variables like <code class="text-sky-200">{`{{ delay_sec }}`}</code>).
            </div>
          </div>
        </div>
        <span class="rounded-full border border-sky-500/35 bg-sky-500/15 px-2.5 py-0.5 text-[10px] font-bold font-mono text-sky-200">
          Wait {durationDisplay()}{unit()}
        </span>
      </div>

      {/* Duration & Unit Controls */}
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div class="sm:col-span-2">
          <label class="mb-1 block text-xs font-semibold text-sky-200">
            Delay Duration
          </label>
          <input
            type="text"
            class="w-full rounded-lg border border-sky-500/30 bg-[#0d0d16] px-3 py-2 text-sm font-mono text-white placeholder-[#5b5b6e] focus:border-sky-400 outline-none"
            placeholder="e.g. 5 or {{ delay_seconds }}"
            value={durationDisplay()}
            onInput={(e) => {
              const raw = e.currentTarget.value;
              const num = Number(raw);
              props.onUpdate(
                "timerDuration",
                raw !== "" && !raw.includes("{{") && Number.isFinite(num) ? num : raw
              );
            }}
          />
        </div>
        <div>
          <label class="mb-1 block text-xs font-semibold text-sky-200">Unit</label>
          <select
            class="w-full rounded-lg border border-sky-500/30 bg-[#0d0d16] px-3 py-2 text-sm text-white focus:border-sky-400 outline-none"
            value={unit()}
            onChange={(e) => props.onUpdate("timerUnit", e.currentTarget.value)}
          >
            <option value="ms">Milliseconds (ms)</option>
            <option value="s">Seconds (s)</option>
            <option value="m">Minutes (m)</option>
          </select>
        </div>
      </div>

      {/* Quick Presets */}
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="text-[10px] font-semibold uppercase tracking-wider text-[#8b8b9e] mr-1">
          Presets:
        </span>
        <For each={TIMER_PRESETS}>
          {(preset) => {
            const isActive = () =>
              String(props.step.timerDuration) === String(preset.duration) &&
              unit() === preset.unit;
            return (
              <button
                type="button"
                onClick={() => {
                  props.onUpdate("timerDuration", preset.duration);
                  props.onUpdate("timerUnit", preset.unit);
                }}
                class={`px-2 py-0.5 rounded-md text-[11px] font-mono border transition-colors ${
                  isActive()
                    ? "bg-sky-500/25 border-sky-400 text-sky-200 font-bold"
                    : "bg-[#141420] border-[#2a2a3a] text-[#9ca3af] hover:text-white hover:border-sky-500/40"
                }`}
              >
                {preset.label}
              </button>
            );
          }}
        </For>
        <span class="ml-auto text-[10px] text-[#6b7280]">Max 10m safety cap</span>
      </div>

      {/* Pass-Through Toggle */}
      <div class="rounded-lg border border-sky-500/20 bg-[#0d0d16] p-3 flex items-start justify-between gap-3">
        <div>
          <div class="text-xs font-semibold text-sky-200">
            Forward upstream step output
          </div>
          <p class="text-[11px] text-[#8b8b9e] mt-0.5">
            When enabled (recommended), this Timer passes the connected upstream response straight through to the next step so inserting a delay does not break downstream transforms or loops.
          </p>
        </div>
        <label class="inline-flex items-center cursor-pointer shrink-0 pt-0.5">
          <input
            type="checkbox"
            checked={passThrough()}
            onChange={(e) => props.onUpdate("timerPassThrough", e.currentTarget.checked)}
            class="h-4 w-4 rounded border-[#2a2a3a] bg-[#0a0a0f] text-sky-500 focus:ring-sky-500"
          />
        </label>
      </div>
    </div>
  );
}
