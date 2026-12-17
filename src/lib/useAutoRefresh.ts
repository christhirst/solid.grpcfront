/**
 * Zero-impact, visibility- and ETag-aware background auto-refresh hook for SolidJS list views.
 * Client-safe (zero server/Node imports).
 */

import { onCleanup, onMount } from "solid-js";
import { isServer } from "solid-js/web";
import {
  LIST_SYNC_CHANNEL_NAME,
  createConditionalJsonFetcher,
  notifyListChanged,
  type ConditionalFetchResult,
  type ConditionalJsonFetcher,
  type ListSyncChannel,
} from "./conditionalFetch";

export {
  createConditionalJsonFetcher,
  notifyListChanged,
  type ConditionalFetchResult,
  type ConditionalJsonFetcher,
  type ListSyncChannel,
};

export interface UseAutoRefreshOptions {
  /** Async background tick. Throwing triggers exponential backoff. */
  onTick: () => Promise<void>;
  /** Base polling interval in ms (default: 30_000). */
  intervalMs?: number;
  /** Minimum elapsed ms before a tab-focus visibility change triggers an immediate check (default: 5_000). */
  minVisibilityGapMs?: number;
  /** Maximum backoff interval on consecutive errors (default: 300_000 = 5m). */
  maxBackoffMs?: number;
  /** Optional reactive getter returning true while polling should pause (e.g. during deletes/clones). */
  paused?: () => boolean;
  /** Optional BroadcastChannel topic(s) to listen for instant cross-tab sync. */
  broadcastChannelKey?: ListSyncChannel | ListSyncChannel[];
}

/**
 * Schedules zero-impact periodic background refreshes that:
 * - Completely pause while the browser tab is hidden or offline
 * - Never overlap in-flight requests
 * - Back off exponentially on errors and reset on success
 * - Run one debounced conditional check when returning to the tab or receiving a cross-tab signal
 */
export function useAutoRefresh(options: UseAutoRefreshOptions): void {
  const baseInterval = Math.max(5_000, options.intervalMs ?? 30_000);
  const minGap = Math.max(1_000, options.minVisibilityGapMs ?? 5_000);
  const maxBackoff = Math.max(baseInterval, options.maxBackoffMs ?? 300_000);

  onMount(() => {
    if (isServer) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let disposed = false;
    let consecutiveErrors = 0;
    let lastAttemptAt = Date.now();
    let bc: BroadcastChannel | null = null;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const currentDelay = () => {
      if (consecutiveErrors <= 0) return baseInterval;
      return Math.min(maxBackoff, baseInterval * Math.pow(2, consecutiveErrors));
    };

    const scheduleNext = () => {
      clearTimer();
      if (disposed) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      timer = setTimeout(() => {
        void runTick(false);
      }, currentDelay());
    };

    const runTick = async (immediate: boolean) => {
      if (disposed || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        scheduleNext();
        return;
      }
      if (options.paused?.()) {
        scheduleNext();
        return;
      }
      if (immediate && Date.now() - lastAttemptAt < minGap) {
        scheduleNext();
        return;
      }

      inFlight = true;
      lastAttemptAt = Date.now();
      try {
        await options.onTick();
        consecutiveErrors = 0;
      } catch {
        consecutiveErrors = Math.min(consecutiveErrors + 1, 6);
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void runTick(true);
      } else {
        clearTimer();
      }
    };

    const handleOnline = () => {
      void runTick(false);
    };

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("online", handleOnline);

    if (options.broadcastChannelKey && typeof BroadcastChannel !== "undefined") {
      const subscribedChannels = Array.isArray(options.broadcastChannelKey)
        ? new Set(options.broadcastChannelKey)
        : new Set([options.broadcastChannelKey]);
      try {
        bc = new BroadcastChannel(LIST_SYNC_CHANNEL_NAME);
        bc.onmessage = (ev) => {
          if (ev?.data?.channel && subscribedChannels.has(ev.data.channel)) {
            void runTick(false);
          }
        };
      } catch {
        bc = null;
      }
    }

    scheduleNext();

    onCleanup(() => {
      disposed = true;
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("online", handleOnline);
      try {
        bc?.close();
      } catch {}
    });
  });
}
