import { describe, expect, it } from "bun:test";
import {
  DARK_CHART_THEME_COLORS,
  LIGHT_CHART_THEME_COLORS,
  getActiveTheme,
  getChartThemeColors,
  isTranslucentColor,
  resolveTheme,
  subscribeToThemeChanges,
} from "./theme";

describe("resolveTheme", () => {
  it("uses dark mode when there is no saved preference", () => {
    expect(resolveTheme(null)).toBe("dark");
    expect(resolveTheme(undefined)).toBe("dark");
  });

  it("accepts light mode and falls back to dark for invalid preferences", () => {
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("unexpected")).toBe("dark");
  });
});

describe("isTranslucentColor", () => {
  it("detects transparent keywords, 4/8-digit hex alpha, rgba/hsla, and CSS Color 4 slash-alpha", () => {
    expect(isTranslucentColor("")).toBe(true);
    expect(isTranslucentColor("transparent")).toBe(true);
    expect(isTranslucentColor("none")).toBe(true);
    expect(isTranslucentColor("#fff6")).toBe(true);
    expect(isTranslucentColor("#FFFFFF66")).toBe(true);
    expect(isTranslucentColor("rgba(255, 255, 255, 0.4)")).toBe(true);
    expect(isTranslucentColor("rgba(255, 255, 255, .4)")).toBe(true);
    expect(isTranslucentColor("hsla(210, 40%, 98%, 50%)")).toBe(true);
    expect(isTranslucentColor("rgb(255 255 255 / 0.4)")).toBe(true);
    expect(isTranslucentColor("oklch(0.98 0 0 / 40%)")).toBe(true);
  });

  it("treats opaque hex, rgb, and alpha=1/100% colors as non-translucent", () => {
    expect(isTranslucentColor("#101015")).toBe(false);
    expect(isTranslucentColor("#f8fafc")).toBe(false);
    expect(isTranslucentColor("#fff")).toBe(false);
    expect(isTranslucentColor("#ffff")).toBe(false);
    expect(isTranslucentColor("#ffffffff")).toBe(false);
    expect(isTranslucentColor("rgb(248, 250, 252)")).toBe(false);
    expect(isTranslucentColor("rgba(248, 250, 252, 1)")).toBe(false);
    expect(isTranslucentColor("rgb(248 250 252 / 100%)")).toBe(false);
  });
});

describe("getChartThemeColors & theme helpers", () => {
  it("defaults to dark theme when running without a DOM", () => {
    expect(getActiveTheme()).toBe("dark");
    expect(getChartThemeColors()).toEqual({ ...DARK_CHART_THEME_COLORS });
  });

  it("returns distinct, high-contrast dark and light chart palettes with opaque exportBackground", () => {
    const dark = getChartThemeColors("dark");
    const light = getChartThemeColors("light");

    expect(dark).toEqual({ ...DARK_CHART_THEME_COLORS });
    expect(light).toEqual({ ...LIGHT_CHART_THEME_COLORS });

    // Distinct text, axis, grid, tooltip, and export backgrounds
    expect(dark.text).not.toBe(light.text);
    expect(dark.axis).not.toBe(light.axis);
    expect(dark.tooltip).not.toBe(light.tooltip);
    expect(dark.tooltipText).not.toBe(light.tooltipText);

    // Opaque hex backgrounds for standalone SVG export in both modes
    expect(dark.exportBackground).toMatch(/^#[0-9a-f]{6}$/i);
    expect(light.exportBackground).toMatch(/^#[0-9a-f]{6}$/i);
    expect(dark.exportBackground).not.toBe(light.exportBackground);
  });

  it("falls back to opaque cutout for exportBackground when compiled light CSS canvas is 4-digit hex #fff6", () => {
    const origDocument = (globalThis as any).document;
    const origGetComputedStyle = (globalThis as any).getComputedStyle;
    const vars: Record<string, string> = {
      "--theme-chart-text": "#334155",
      "--theme-chart-axis": "#475569",
      "--theme-chart-grid": "#64748b33",
      "--theme-chart-canvas": "#fff6",
      "--theme-chart-cutout": "#f8fafc",
      "--theme-chart-tooltip": "#fffffff7",
      "--theme-chart-tooltip-text": "#172033",
      "--theme-chart-tooltip-border": "#64748b59",
    };

    (globalThis as any).document = {
      documentElement: { dataset: { theme: "light" } },
    };
    (globalThis as any).getComputedStyle = () => ({
      getPropertyValue: (prop: string) => vars[prop] ?? "",
    });

    try {
      const colors = getChartThemeColors();
      expect(colors.canvas).toBe("#fff6");
      expect(colors.cutout).toBe("#f8fafc");
      expect(colors.exportBackground).toBe("#f8fafc");
      expect(isTranslucentColor(colors.exportBackground!)).toBe(false);
    } finally {
      if (origDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDocument;
      if (origGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = origGetComputedStyle;
    }
  });

  it("returns a safe no-op unsubscribe on SSR / non-window runtimes", () => {
    const unsubscribe = subscribeToThemeChanges(() => {});
    expect(typeof unsubscribe).toBe("function");
    expect(() => unsubscribe()).not.toThrow();
  });
});
