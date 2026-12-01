// Derives the event palette (tinted bg, solid bar, readable text) from a calendar's base color,
// for light and dark themes. Known design colors map to the exact hand-tuned values from the spec.
const KNOWN: Record<string, { bg: string; bar: string; text: string; dbg: string; dtext: string }> = {
  "#3b6fe0": { bg: "#E7EEFD", bar: "#3B6FE0", text: "#1E3A8A", dbg: "#1F2A44", dtext: "#A9C1FF" },
  "#7c4deb": { bg: "#EFE9FD", bar: "#7C4DEB", text: "#4C1D95", dbg: "#2A2342", dtext: "#C9B5FF" },
  "#22a04b": { bg: "#DFF5E5", bar: "#22A04B", text: "#14532D", dbg: "#1A3323", dtext: "#9BE3B0" },
  "#e39b0e": { bg: "#FDF1D8", bar: "#E39B0E", text: "#713F04", dbg: "#3A2F17", dtext: "#F6D58E" },
  "#e5486b": { bg: "#FCE6EB", bar: "#E5486B", text: "#881337", dbg: "#3A1F27", dtext: "#F7AFC0" },
  "#14a38b": { bg: "#DCF4EE", bar: "#14A38B", text: "#115E59", dbg: "#173530", dtext: "#8FE3D2" },
  "#ef6a2e": { bg: "#FFE9DE", bar: "#EF6A2E", text: "#7C2D12", dbg: "#3B2519", dtext: "#FFC1A2" },
};

/** The swatches offered in color pickers (design palette first, then extras). */
export const CALENDAR_SWATCHES = [
  "#3B6FE0", "#7C4DEB", "#E39B0E", "#E5486B", "#14A38B", "#EF6A2E", "#22A04B",
  "#0EA5E9", "#D946EF", "#64748B", "#A16207", "#DC2626",
];

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const v = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.padEnd(6, "0").slice(0, 6);
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}
const toHex = (r: number, g: number, b: number) =>
  "#" + [r, g, b].map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, "0")).join("");
const mix = (a: string, b: string, t: number) => {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  return toHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
};

export interface EventPalette { bg: string; bar: string; text: string }

// Background the event tints are mixed against: the active chrome palette's surface (set by applyPalette).
// The hand-tuned KNOWN values are only used on the default surfaces they were tuned for.
const DEFAULT_SURFACE = { light: "#ffffff", dark: "#161818" } as const;
const eventSurface: { light: string; dark: string } = { ...DEFAULT_SURFACE };
export function setEventSurface(mode: "light" | "dark", surface: string): void {
  eventSurface[mode] = surface.toLowerCase();
}

export function eventPalette(color: string, dark: boolean): EventPalette {
  const base = dark ? eventSurface.dark : eventSurface.light;
  const k = base === (dark ? DEFAULT_SURFACE.dark : DEFAULT_SURFACE.light) ? KNOWN[color.toLowerCase()] : undefined;
  if (k) return dark ? { bg: k.dbg, bar: k.bar, text: k.dtext } : { bg: k.bg, bar: k.bar, text: k.text };
  return dark
    ? { bg: mix(base, color, 0.2), bar: color, text: mix(color, "#FFFFFF", 0.55) }
    : { bg: mix(base, color, 0.13), bar: color, text: mix(color, "#000000", 0.55) };
}
