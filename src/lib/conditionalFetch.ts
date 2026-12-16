/**
 * Framework-agnostic conditional HTTP ETag/304 JSON fetcher and cross-tab sync helper.
 * Client-safe (zero server/Node or SolidJS runtime imports).
 */

const LIST_SYNC_CHANNEL_NAME = "solidflow-list-sync";

export type ListSyncChannel = "workflows" | "dashboards";

export type ConditionalFetchResult<T> =
  | { changed: false; status: 304 }
  | { changed: true; status: number; data: T; etag?: string };

export interface ConditionalJsonFetcher<T> {
  fetchIfChanged: (
    url: string,
    opts?: { force?: boolean; fetchImpl?: typeof fetch }
  ) => Promise<ConditionalFetchResult<T>>;
  seedEtag: (url: string, etag: string | null | undefined) => void;
  clearEtag: (url?: string) => void;
  getEtag: (url: string) => string | undefined;
}

/**
 * Tracks weak/strong HTTP `ETag` values per URL and sends `If-None-Match` headers so
 * unchanged background polls receive `304 Not Modified` (0-byte response, 0 state writes).
 */
export function createConditionalJsonFetcher<T>(
  extractData: (json: any, res: Response) => T
): ConditionalJsonFetcher<T> {
  const etags = new Map<string, string>();

  return {
    seedEtag(url: string, etag: string | null | undefined) {
      if (etag && etag.trim()) {
        etags.set(url, etag.trim());
      }
    },
    clearEtag(url?: string) {
      if (url) etags.delete(url);
      else etags.clear();
    },
    getEtag(url: string) {
      return etags.get(url);
    },
    async fetchIfChanged(url: string, opts?: { force?: boolean; fetchImpl?: typeof fetch }) {
      const doFetch = opts?.fetchImpl || fetch;
      const headers: Record<string, string> = {};
      const existing = opts?.force ? undefined : etags.get(url);
      if (existing) {
        headers["If-None-Match"] = existing;
      }

      const res = await doFetch(url, {
        headers,
        cache: "no-cache",
      });

      const nextEtag = res.headers.get("etag");
      if (nextEtag) {
        etags.set(url, nextEtag);
      }

      if (res.status === 304) {
        return { changed: false, status: 304 };
      }

      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }

      return {
        changed: true,
        status: res.status,
        data: extractData(json, res),
        etag: nextEtag || undefined,
      };
    },
  };
}

/**
 * Notifies other open SolidFlow tabs in the same browser that a workflow or dashboard list
 * changed, triggering an immediate conditional refresh without waiting for the next poll tick.
 */
export function notifyListChanged(channel: ListSyncChannel): void {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return;
  try {
    const bc = new BroadcastChannel(LIST_SYNC_CHANNEL_NAME);
    bc.postMessage({ channel, ts: Date.now() });
    bc.close();
  } catch {
    // Ignore environments that restrict BroadcastChannel
  }
}

export { LIST_SYNC_CHANNEL_NAME };
