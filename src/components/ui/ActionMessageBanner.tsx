import { Show, splitProps, JSX } from "solid-js";
import { AlertTriangle, Check, X } from "lucide-solid";

export interface ActionMessage {
  type: "success" | "error";
  text: string;
}

export interface ActionMessageBannerProps extends JSX.HTMLAttributes<HTMLDivElement> {
  message: ActionMessage | null;
  onClose?: () => void;
}

export function ActionMessageBanner(props: ActionMessageBannerProps) {
  const [local, rest] = splitProps(props, ["message", "onClose", "class"]);

  return (
    <Show when={local.message}>
      {(msg) => (
        <div
          role="status"
          class={`p-3.5 rounded-xl border flex items-center justify-between text-xs font-semibold transition-all duration-200 animate-in fade-in slide-in-from-top-1 ${
            msg().type === "error"
              ? "bg-red-500/10 border-red-500/30 text-red-300"
              : "bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
          } ${local.class || "mb-6"}`}
          {...rest}
        >
          <span class="flex items-center gap-1.5">
            <Show
              when={msg().type === "error"}
              fallback={<Check size={14} class="shrink-0" aria-hidden="true" />}
            >
              <AlertTriangle size={14} class="shrink-0" aria-hidden="true" />
            </Show>
            <span>{msg().text}</span>
          </span>
          <button
            type="button"
            onClick={() => local.onClose?.()}
            class="inline-flex items-center justify-center opacity-70 hover:opacity-100 ml-3 transition-opacity cursor-pointer p-0.5"
            title="Dismiss message"
            aria-label="Dismiss message"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}
    </Show>
  );
}
