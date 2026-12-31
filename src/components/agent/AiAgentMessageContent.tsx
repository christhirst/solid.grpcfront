import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { Check, Copy } from "lucide-solid";
import { AiAgentChartCard } from "~/components/agent/AiAgentChartCard";
import { parseAiChartSpec } from "~/lib/aiAgentChart";
import { isSafeHref, parseInlineTokens, type InlineToken } from "~/lib/aiAgentLinks";

export { isSafeHref, parseInlineTokens, type InlineToken };

type Segment =
  | { kind: "code"; lang: string; content: string }
  | { kind: "text"; content: string };

function parseSegments(raw: string): Segment[] {
  const text = raw || "";
  const segments: Segment[] = [];
  const regex = /```([a-zA-Z0-9_-]*)\r?\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const before = text.slice(lastIndex, match.index);
      if (before) segments.push({ kind: "text", content: before });
    }
    segments.push({
      kind: "code",
      lang: match[1] || "",
      content: match[2].replace(/\n$/, ""),
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    const rest = text.slice(lastIndex);
    if (rest) segments.push({ kind: "text", content: rest });
  }

  return segments;
}

function CodeBlock(props: { lang: string; content: string }) {
  const [copied, setCopied] = createSignal(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(props.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <div class="my-2 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/90">
      <div class="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/70 px-3 py-1">
        <span class="font-mono text-[10px] uppercase tracking-wider text-zinc-400">
          {props.lang || "text"}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
          aria-label="Copy code block"
        >
          <Show when={copied()} fallback={<Copy size={11} aria-hidden="true" />}>
            <Check size={11} class="text-emerald-400" aria-hidden="true" />
          </Show>
          <span>{copied() ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre class="overflow-x-auto p-3 text-xs leading-relaxed text-zinc-200 font-mono">
        <code>{props.content}</code>
      </pre>
    </div>
  );
}

/**
 * XSS-safe message content renderer supporting fenced code blocks, inline code,
 * and preserved line breaks without raw HTML injection.
 */
export function AiAgentMessageContent(props: {
  content: string;
  canSaveToDashboard?: boolean;
}) {
  const segments = createMemo(() => parseSegments(props.content));

  return (
    <div class="space-y-1.5 break-words text-sm leading-relaxed">
      <For each={segments()}>
        {(seg) => (
          <Show
            when={seg.kind === "code"}
            fallback={
              <div class="whitespace-pre-wrap">
                <For each={parseInlineTokens(seg.content)}>
                  {(tok) => (
                    <Switch fallback={<span>{tok.kind === "text" ? tok.content : ""}</span>}>
                      <Match when={tok.kind === "code"}>
                        <code class="rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[12px] text-purple-200">
                          {tok.kind === "code" ? tok.content : ""}
                        </code>
                      </Match>
                      <Match when={tok.kind === "link"}>
                        {(() => {
                          const linkTok = tok as Extract<InlineToken, { kind: "link" }>;
                          return (
                            <a
                              href={linkTok.href}
                              rel={linkTok.external ? "noopener noreferrer" : "external"}
                              target={linkTok.external ? "_blank" : undefined}
                              class="font-medium text-purple-300 underline decoration-purple-400/50 underline-offset-2 hover:text-purple-200 hover:decoration-purple-300 transition-colors"
                            >
                              {linkTok.label}
                            </a>
                          );
                        })()}
                      </Match>
                    </Switch>
                  )}
                </For>
              </div>
            }
          >
            {(() => {
              const lang = seg.kind === "code" ? seg.lang.trim().toLowerCase() : "";
              const chartSpec =
                lang === "solidflow-chart" || lang === "echarts"
                  ? parseAiChartSpec(
                      seg.content,
                      lang === "echarts" ? "echarts" : "solidflow"
                    )
                  : null;
              return (
                <Show
                  when={chartSpec}
                  fallback={
                    <CodeBlock
                      lang={seg.kind === "code" ? seg.lang : ""}
                      content={seg.content}
                    />
                  }
                >
                  {(spec) => (
                    <AiAgentChartCard
                      spec={spec()}
                      canSaveToDashboard={props.canSaveToDashboard}
                    />
                  )}
                </Show>
              );
            })()}
          </Show>
        )}
      </For>
    </div>
  );
}
