export type ThemeMode = "dark" | "light";

export const THEME_STORAGE_KEY = "solidflow-theme";
export const THEME_CHANGE_EVENT = "solidflow:theme-change";

export interface ChartThemeColors {
  text: string;
  axis: string;
  grid: string;
  canvas: string;
  cutout: string;
  tooltip: string;
  tooltipText: string;
  tooltipBorder: string;
  /** Opaque background color suitable for standalone SVG exports in dark or light mode. */
  exportBackground?: string;
}

export const DARK_CHART_THEME_COLORS: Readonly<Required<ChartThemeColors>> = {
  text: "#c8c8d8",
  axis: "#8b8b9e",
  grid: "#2a2a3e",
  canvas: "#101015",
  cutout: "#0a0a0f",
  tooltip: "rgba(10, 10, 15, 0.96)",
  tooltipText: "#e8e8ed",
  tooltipBorder: "#2a2a3a",
  exportBackground: "#101015",
};

export const LIGHT_CHART_THEME_COLORS: Readonly<Required<ChartThemeColors>> = {
  text: "#334155",
  axis: "#475569",
  grid: "rgba(100, 116, 139, 0.2)",
  canvas: "rgba(255, 255, 255, 0.4)",
  cutout: "#f8fafc",
  tooltip: "rgba(255, 255, 255, 0.97)",
  tooltipText: "#172033",
  tooltipBorder: "rgba(100, 116, 139, 0.35)",
  exportBackground: "#f8fafc",
};

export interface TimelineThemeColors {
  tick: string;
  hint: string;
  panel: string;
  border: string;
  text: string;
  muted: string;
}

export function resolveTheme(value: string | null | undefined): ThemeMode {
  return value === "light" ? "light" : "dark";
}

export function getActiveTheme(): ThemeMode {
  if (typeof document === "undefined") return "dark";
  return resolveTheme(document.documentElement.dataset.theme);
}

export function readStoredTheme(): ThemeMode {
  if (typeof localStorage === "undefined") return "dark";
  try {
    return resolveTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "dark";
  }
}

export function applyTheme(theme: ThemeMode, persist = true) {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }

  if (persist && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // The active page still switches theme when storage is unavailable.
    }
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
  }
}

/**
 * Detects transparent or partially translucent CSS color strings, including
 * `rgba()`/`hsla()`, 4- and 8-digit hex colors (e.g. `#fff6`, `#ffffff66` as
 * emitted by LightningCSS/Tailwind v4), and CSS Color 4 slash-alpha syntax.
 */
export function isTranslucentColor(color: string): boolean {
  const normalized = (color || "").trim().toLowerCase();
  if (!normalized || normalized === "transparent" || normalized === "none") return true;

  // 4-digit hex (#rgba): opaque only when alpha nibble is 'f'
  if (/^#[0-9a-f]{4}$/.test(normalized)) {
    return normalized[4] !== "f";
  }

  // 8-digit hex (#rrggbbaa): opaque only when alpha byte is 'ff'
  if (/^#[0-9a-f]{8}$/.test(normalized)) {
    return normalized.slice(7) !== "ff";
  }

  // CSS Color 4 slash-alpha syntax: e.g. rgb(255 255 255 / 0.4), oklch(1 0 0 / 40%)
  const slashMatch = normalized.match(/\/\s*(\d*\.\d+|\d+)(%?)\s*\)$/);
  if (slashMatch) {
    const val = parseFloat(slashMatch[1]);
    if (!Number.isFinite(val)) return true;
    const alpha = slashMatch[2] === "%" ? val / 100 : val;
    return alpha < 1;
  }

  // Legacy rgba(r, g, b, a) / hsla(h, s, l, a)
  const legacyMatch = normalized.match(/^(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*(\d*\.\d+|\d+)(%?)\s*\)$/);
  if (legacyMatch) {
    const val = parseFloat(legacyMatch[1]);
    if (!Number.isFinite(val)) return true;
    const alpha = legacyMatch[2] === "%" ? val / 100 : val;
    return alpha < 1;
  }

  if (normalized.startsWith("rgba(") || normalized.startsWith("hsla(")) return true;
  return false;
}

export function getChartThemeColors(mode?: ThemeMode): ChartThemeColors {
  const activeMode = getActiveTheme();
  const targetMode = mode ?? activeMode;
  const defaults = targetMode === "light" ? LIGHT_CHART_THEME_COLORS : DARK_CHART_THEME_COLORS;

  if (typeof document === "undefined" || (mode && mode !== activeMode)) {
    return { ...defaults };
  }

  const styles = getComputedStyle(document.documentElement);
  const canvas = styles.getPropertyValue("--theme-chart-canvas").trim() || defaults.canvas;
  const cutout = styles.getPropertyValue("--theme-chart-cutout").trim() || defaults.cutout;
  const exportBackground = isTranslucentColor(canvas)
    ? (isTranslucentColor(cutout) ? defaults.exportBackground : cutout)
    : canvas;

  return {
    text: styles.getPropertyValue("--theme-chart-text").trim() || defaults.text,
    axis: styles.getPropertyValue("--theme-chart-axis").trim() || defaults.axis,
    grid: styles.getPropertyValue("--theme-chart-grid").trim() || defaults.grid,
    canvas,
    cutout,
    tooltip: styles.getPropertyValue("--theme-chart-tooltip").trim() || defaults.tooltip,
    tooltipText: styles.getPropertyValue("--theme-chart-tooltip-text").trim() || defaults.tooltipText,
    tooltipBorder: styles.getPropertyValue("--theme-chart-tooltip-border").trim() || defaults.tooltipBorder,
    exportBackground,
  };
}

export function getTimelineThemeColors(): TimelineThemeColors {
  const defaults: TimelineThemeColors = {
    tick: "#2d3356",
    hint: "#4a5273",
    panel: "#1a1e35",
    border: "#2d3356",
    text: "#e2e8f0",
    muted: "#8892b0",
  };

  if (typeof document === "undefined") return defaults;

  const styles = getComputedStyle(document.documentElement);
  return {
    tick: styles.getPropertyValue("--theme-timeline-tick").trim() || defaults.tick,
    hint: styles.getPropertyValue("--theme-timeline-hint").trim() || defaults.hint,
    panel: styles.getPropertyValue("--theme-timeline-panel").trim() || defaults.panel,
    border: styles.getPropertyValue("--theme-timeline-border").trim() || defaults.border,
    text: styles.getPropertyValue("--theme-timeline-text").trim() || defaults.text,
    muted: styles.getPropertyValue("--theme-timeline-muted").trim() || defaults.muted,
  };
}

export function subscribeToThemeChanges(callback: () => void) {
  if (typeof window === "undefined") return () => {};
  let lastTheme = getActiveTheme();

  const onEvent = () => {
    lastTheme = getActiveTheme();
    callback();
  };
  window.addEventListener(THEME_CHANGE_EVENT, onEvent);

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
    observer = new MutationObserver(() => {
      const nextTheme = getActiveTheme();
      if (nextTheme !== lastTheme) {
        lastTheme = nextTheme;
        callback();
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  return () => {
    window.removeEventListener(THEME_CHANGE_EVENT, onEvent);
    observer?.disconnect();
  };
}
