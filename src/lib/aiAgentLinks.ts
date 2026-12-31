/**
 * Pure, client- and server-safe URL sanitization and inline markdown link/code
 * tokenization for SolidFlow AI Helper messages and extracted dashboard/chart links.
 * Must NOT import Solid components or server-only modules.
 */

export type InlineToken =
  | { kind: "code"; content: string }
  | { kind: "link"; label: string; href: string; external: boolean }
  | { kind: "text"; content: string };

/**
 * Validates that a rendered link href uses only safe single-slash relative `/...` paths
 * (rejecting `//...`, `/\...`, backslashes, and whitespace/control chars) or `http(s)://` URLs.
 * Rejects `javascript:`, `data:`, `vbscript:`, protocol-relative, and backslash open-redirect payloads.
 */
export function isSafeHref(rawHref: unknown): string | null {
  if (typeof rawHref !== "string") return null;
  const trimmed = rawHref.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.includes("\\")) return null;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function pushTextToken(tokens: InlineToken[], text: string): void {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === "text") {
    last.content += text;
  } else {
    tokens.push({ kind: "text", content: text });
  }
}

/**
 * XSS-safe inline tokenizer supporting inline code, markdown links `[label](url)`,
 * and bare internal SolidFlow paths (`/dashboards/...`, `/workflows/...`, `/p/...`).
 */
export function parseInlineTokens(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const regex =
    /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s\n]+)\)|(^|[\s(\[{"'<*])(\/(?:dashboards|workflows|p)\/[^\s`<>\]"']+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      pushTextToken(tokens, line.slice(lastIndex, match.index));
    }

    if (match[1] !== undefined) {
      tokens.push({ kind: "code", content: match[1] });
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const safeHref = isSafeHref(match[3]);
      if (safeHref) {
        tokens.push({
          kind: "link",
          label: match[2],
          href: safeHref,
          external: !safeHref.startsWith("/"),
        });
      } else {
        pushTextToken(tokens, match[0]);
      }
    } else if (match[5] !== undefined) {
      const prefix = match[4] || "";
      const rawPath = match[5];
      const trailingMatch = /[.,;:!?)\]}*]+$/.exec(rawPath);
      const trailing = trailingMatch ? trailingMatch[0] : "";
      const cleanPath = trailing ? rawPath.slice(0, -trailing.length) : rawPath;
      const safePath =
        /^\/(?:dashboards|workflows|p)\/\S+/.test(cleanPath) ? isSafeHref(cleanPath) : null;

      pushTextToken(tokens, prefix);
      if (safePath) {
        tokens.push({
          kind: "link",
          label: safePath,
          href: safePath,
          external: false,
        });
        pushTextToken(tokens, trailing);
      } else {
        pushTextToken(tokens, rawPath);
      }
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < line.length) {
    pushTextToken(tokens, line.slice(lastIndex));
  }
  return tokens;
}
