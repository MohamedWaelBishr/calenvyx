// Palette registry + applying a palette as CSS variables. See ./types.ts.
import { setEventSurface } from "../colors";
import { DARK_PALETTES } from "./dark";
import { LIGHT_PALETTES } from "./light";
import type { Palette, PaletteColors, PaletteExtras, PaletteMode } from "./types";

export type { Palette, PaletteColors, PaletteExtras, PaletteMode } from "./types";
export { DARK_PALETTES, LIGHT_PALETTES };

export const DEFAULT_PALETTE_ID = "calenvyx";

export function palettesFor(mode: PaletteMode): Palette[] {
  return mode === "light" ? LIGHT_PALETTES : DARK_PALETTES;
}

/** The palette with this id for the mode, or the mode's default when unknown. */
export function findPalette(mode: PaletteMode, id: string | null | undefined): Palette {
  const list = palettesFor(mode);
  return list.find((p) => p.id === id) ?? list.find((p) => p.id === DEFAULT_PALETTE_ID) ?? list[0];
}

const STATUS_DEFAULTS: Record<PaletteMode, Required<PaletteExtras>> = {
  light: {
    now: "#e5484d", danger: "#e5484d", dangerTint: "#fdecec",
    warning: "#e39b0e", warningTint: "#fef3e2", warningText: "#8a5a00",
    success: "#22a04b", successTint: "#dff5e5",
  },
  dark: {
    now: "#f2555a", danger: "#f2555a", dangerTint: "#3a1f22",
    warning: "#f0b23a", warningTint: "#3a2f17", warningText: "#f6d58e",
    success: "#3cc46a", successTint: "#1a3323",
  },
};

const kebab = (k: string) => "--" + k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

function rgb(hex: string): string {
  const h = hex.replace("#", "");
  const v = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6);
  return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16)).join(", ");
}

/** Every CSS variable a palette sets, as { "--accent": "#…", … } (colors + derived alphas/shadows). */
export function paletteVars(p: Palette): Record<string, string> {
  const c: PaletteColors & Required<PaletteExtras> = { ...STATUS_DEFAULTS[p.mode], ...p.colors };
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(c)) vars[kebab(k)] = v;
  const a = rgb(c.accent);
  vars["--accent-a22"] = `rgba(${a}, 0.22)`;
  vars["--accent-a25"] = `rgba(${a}, 0.25)`;
  vars["--accent-a45"] = `rgba(${a}, 0.45)`;
  vars["--danger-a45"] = `rgba(${rgb(c.danger)}, 0.45)`;
  vars["--text-muted-a35"] = `rgba(${rgb(c.textMuted)}, 0.35)`;
  vars["--accent-shadow"] = p.mode === "light"
    ? `0 1px 2px rgba(${a}, 0.3), 0 4px 12px rgba(${a}, 0.18)`
    : `0 1px 2px rgba(0, 0, 0, 0.4), 0 4px 12px rgba(${a}, 0.22)`;
  return vars;
}

let applied: string[] = [];

/** Applies the palette to <html> (inline CSS variables + data-palette). Clears the previous palette first. */
export function applyPalette(p: Palette): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  for (const k of applied) root.style.removeProperty(k);
  const vars = paletteVars(p);
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  applied = Object.keys(vars);
  root.dataset.palette = p.id;
  setEventSurface(p.mode, p.colors.surface);
}

/** The appearance settings remembered for the next launch (mirrors Settings.theme/lightPalette/darkPalette). */
export interface AppearancePrefs {
  theme: "system" | "light" | "dark";
  lightPalette: string;
  darkPalette: string;
}

const LAST_KEY = "calenvyx.appearance";
const LEGACY_KEY = "calenvyx.lastPalette"; // { mode, id } — the resolved palette of an earlier build

/** Stores the appearance settings so the next launch can paint the right palette before settings load. */
export function rememberAppearance(a: AppearancePrefs): void {
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify({ theme: a.theme, lightPalette: a.lightPalette, darkPalette: a.darkPalette }));
    localStorage.removeItem(LEGACY_KEY);
  } catch { /* storage unavailable */ }
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/**
 * Boot: applies the theme + palette from the last run before settings load, so the window doesn't flash.
 * "System" is resolved against the Mac's current mode (it may have changed since the last run); with
 * nothing remembered it's the system mode with the default palette. The store re-applies on init.
 */
export function restoreLastPalette(): void {
  if (typeof document === "undefined") return;
  let prefs: Partial<AppearancePrefs> = {};
  try {
    const raw = localStorage.getItem(LAST_KEY);
    const legacy = raw ? null : localStorage.getItem(LEGACY_KEY);
    const v: unknown = JSON.parse(raw ?? legacy ?? "null");
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (raw) prefs = { theme: o.theme as AppearancePrefs["theme"], lightPalette: str(o.lightPalette), darkPalette: str(o.darkPalette) };
      else if (o.mode === "light" || o.mode === "dark") prefs = { theme: o.mode, [o.mode === "light" ? "lightPalette" : "darkPalette"]: str(o.id) };
    }
  } catch { /* unreadable → defaults */ }
  let mode: PaletteMode;
  if (prefs.theme === "light" || prefs.theme === "dark") mode = prefs.theme;
  else {
    try { mode = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"; } catch { mode = "light"; }
  }
  document.documentElement.dataset.theme = mode;
  applyPalette(findPalette(mode, mode === "light" ? prefs.lightPalette : prefs.darkPalette));
}
