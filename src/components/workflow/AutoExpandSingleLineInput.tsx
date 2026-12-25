import { createEffect, onCleanup, onMount } from "solid-js";
import { isServer } from "solid-js/web";
import { stripLineBreaks } from "~/lib/workflowVariableChecker";

export interface AutoExpandSingleLineInputProps {
  value: string;
  placeholder?: string;
  class?: string;
  maxHeightPx?: number;
  onInput: (value: string) => void;
}

export default function AutoExpandSingleLineInput(props: AutoExpandSingleLineInputProps) {
  let textareaRef: HTMLTextAreaElement | undefined;
  let rafId: number | undefined;
  let resizeObserver: ResizeObserver | undefined;

  const resize = (el?: HTMLTextAreaElement) => {
    if (isServer || !el) return;
    const maxH = props.maxHeightPx ?? 240;
    el.style.height = "auto";
    if (el.scrollHeight > maxH) {
      el.style.height = `${maxH}px`;
      el.style.overflowY = "auto";
    } else {
      el.style.height = `${el.scrollHeight}px`;
      el.style.overflowY = "hidden";
    }
  };

  onMount(() => {
    if (isServer || !textareaRef) return;
    resize(textareaRef);
    rafId = requestAnimationFrame(() => resize(textareaRef));
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => resize(textareaRef));
      resizeObserver.observe(textareaRef);
    }
  });

  onCleanup(() => {
    if (!isServer && rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    resizeObserver?.disconnect();
    resizeObserver = undefined;
  });

  createEffect(() => {
    // Track reactive value updates so height adjusts when value changes externally
    void props.value;
    resize(textareaRef);
  });

  return (
    <textarea
      ref={(el) => {
        textareaRef = el;
      }}
      rows={1}
      wrap="soft"
      class={`${props.class || ""} resize-none break-words min-w-0`}
      placeholder={props.placeholder}
      value={stripLineBreaks(props.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
        }
      }}
      onInput={(e) => {
        const el = e.currentTarget;
        const raw = el.value;
        const sanitized = stripLineBreaks(raw);
        if (sanitized !== raw) {
          const selStart = el.selectionStart ?? raw.length;
          const nextPos = stripLineBreaks(raw.slice(0, selStart)).length;
          el.value = sanitized;
          try {
            el.setSelectionRange(nextPos, nextPos);
          } catch {
            // Ignore selection range errors on browsers/inputs that disallow it
          }
        }
        props.onInput(sanitized);
        resize(el);
      }}
    />
  );
}
