// Color palettes for the app chrome. A palette is a full set of chrome colors for ONE mode (light or dark);
// the user picks one light palette and one dark palette (Settings → Appearance). The store applies the
// palette of the resolved theme as CSS variables on <html>, overriding src/styles/tokens.css.

export type PaletteMode = "light" | "dark";

/** Colors every palette defines (all "#rrggbb"). Each maps to the CSS variable of the same name in kebab-case. */
export interface PaletteColors {
  accent: string;          // primary buttons, today badge, selection, links
  accentHover: string;     // accent on hover (slightly darker in light, lighter in dark)
  accentTint: string;      // selected tab / chip background, current-week band in mini calendar
  accentWash: string;      // very faint accent wash (today column, hover rows)
  onAccent: string;        // text/icons on an accent fill (must reach 4.5:1 against accent)

  textPrimary: string;     // titles, main text
  textBody: string;        // body copy
  textSecondary: string;   // secondary labels
  textMuted: string;       // hints, hour labels (≥ 3:1 against surface)
  textFaint: string;       // disabled, placeholder decoration

  surface: string;         // main window / time grid background
  sidebar: string;         // left sidebar
  surfaceSubtle: string;   // search field, chips
  surfaceSunken: string;   // segmented control track
  surfaceRaised: string;   // popovers, sheets, selected segment
  surfaceHover: string;    // hover on chrome
  surfaceWeekend: string;  // weekend columns (barely different from surface)
  todayCol: string;        // today's column in the time grid
  currentWeek: string;     // current week row highlight

  border: string;          // hairlines between panes
  borderSidebar: string;   // sidebar edge
  borderStrong: string;    // stronger separators
  borderControl: string;   // input / button outlines
  gridLine: string;        // hour lines in the grid (faintest line)
}

/** Optional colors; when omitted they come from the mode's defaults (Calenvyx green palette values). */
export interface PaletteExtras {
  now?: string;            // the "now" line
  danger?: string;
  dangerTint?: string;
  warning?: string;
  warningTint?: string;
  warningText?: string;
  success?: string;
  successTint?: string;
}

export interface Palette {
  /** Stable slug stored in settings (a-z, 0-9, "-"). Never rename once shipped. */
  id: string;
  /** Display name, 1–2 words. Original names only (no names of existing products/themes). */
  name: string;
  /** Short mood line shown in the picker tooltip, e.g. "Cool blues on crisp white". */
  description: string;
  mode: PaletteMode;
  colors: PaletteColors & PaletteExtras;
}
