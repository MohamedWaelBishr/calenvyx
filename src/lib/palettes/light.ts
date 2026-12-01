// Light-mode palettes. The first one ("calenvyx") is the original design (Exports/screens, tokens.css).
import type { Palette } from "./types";

export const LIGHT_PALETTES: Palette[] = [
  {
    id: "calenvyx", name: "Calenvyx", description: "The original: evergreen accent on soft neutral greys", mode: "light",
    colors: {
      accent: "#0b8f6a", accentHover: "#0a7f5e", accentTint: "#e4efea", accentWash: "#f7fbf9", onAccent: "#ffffff",
      textPrimary: "#1c211e", textBody: "#2b302c", textSecondary: "#5c6259", textMuted: "#8a8f87", textFaint: "#b3b8af",
      surface: "#ffffff", sidebar: "#f3f4f1", surfaceSubtle: "#f1f3ef", surfaceSunken: "#eef0ec", surfaceRaised: "#ffffff",
      surfaceHover: "#e9ebe6", surfaceWeekend: "#fafbf9", todayCol: "#f7fbf9", currentWeek: "#e4efea",
      border: "#e4e6e1", borderSidebar: "#e2e4df", borderStrong: "#dadde1", borderControl: "#daddd6", gridLine: "#eef0ec",
    },
  },
  {
    id: "harbor", name: "Harbor", description: "Cobalt blue on crisp white with cool slate greys", mode: "light",
    colors: {
      accent: "#2c5fd8", accentHover: "#2755c0", accentTint: "#e2e8f6", accentWash: "#f8f9fe", onAccent: "#ffffff",
      textPrimary: "#161b24", textBody: "#232831", textSecondary: "#535a65", textMuted: "#7f8794", textFaint: "#b5b9c1",
      surface: "#ffffff", sidebar: "#f2f3f5", surfaceSubtle: "#eff1f3", surfaceSunken: "#eceef1", surfaceRaised: "#ffffff",
      surfaceHover: "#e6e8ec", surfaceWeekend: "#fafafb", todayCol: "#f8f9fe", currentWeek: "#e2e8f6",
      border: "#e0e3e8", borderSidebar: "#dee1e6", borderStrong: "#d6dae0", borderControl: "#d4d9df", gridLine: "#edeff2",
    },
  },
  {
    id: "lavender", name: "Lavender", description: "Soft violet on lilac-tinted whites", mode: "light",
    colors: {
      accent: "#6a4fd8", accentHover: "#5e46c0", accentTint: "#e7e3f6", accentWash: "#f8f6fe", onAccent: "#ffffff",
      textPrimary: "#1d1a2b", textBody: "#2a2739", textSecondary: "#5c586f", textMuted: "#8a85a0", textFaint: "#bab7c8",
      surface: "#fdfcff", sidebar: "#f2f0f7", surfaceSubtle: "#f0eef6", surfaceSunken: "#edebf4", surfaceRaised: "#fdfcff",
      surfaceHover: "#e8e6f0", surfaceWeekend: "#f9f7fc", todayCol: "#f8f6fe", currentWeek: "#e7e3f6",
      border: "#e4e1ed", borderSidebar: "#e2dfeb", borderStrong: "#dbd7e7", borderControl: "#dad6e6", gridLine: "#eeecf4",
    },
  },
  {
    id: "blossom", name: "Blossom", description: "Rose pink on blush-warm whites", mode: "light",
    colors: {
      accent: "#cf356c", accentHover: "#b82f60", accentTint: "#f5e1e8", accentWash: "#fdf6f8", onAccent: "#ffffff",
      textPrimary: "#24181c", textBody: "#322529", textSecondary: "#66575b", textMuted: "#958589", textFaint: "#c2b7ba",
      surface: "#fffdfd", sidebar: "#f6f1f2", surfaceSubtle: "#f5eff0", surfaceSunken: "#f2eced", surfaceRaised: "#fffdfd",
      surfaceHover: "#eee6e8", surfaceWeekend: "#fcf8f9", todayCol: "#fdf6f8", currentWeek: "#f5e1e8",
      border: "#ebe2e4", borderSidebar: "#e9dfe2", borderStrong: "#e4d8db", borderControl: "#e3d7da", gridLine: "#f3edee",
    },
  },
  {
    id: "parchment", name: "Parchment", description: "Burnt amber ink on warm cream paper", mode: "light",
    colors: {
      accent: "#a85f00", accentHover: "#965500", accentTint: "#efe3d2", accentWash: "#faf5ea", onAccent: "#ffffff",
      textPrimary: "#272117", textBody: "#332d22", textSecondary: "#62594b", textMuted: "#8c8170", textFaint: "#bbb4a7",
      surface: "#fdfaf3", sidebar: "#f4f0e6", surfaceSubtle: "#f2ede3", surfaceSunken: "#f0ebe0", surfaceRaised: "#fffdf8",
      surfaceHover: "#ece6da", surfaceWeekend: "#faf6ee", todayCol: "#faf5ea", currentWeek: "#efe3d2",
      border: "#e8e2d5", borderSidebar: "#e6e0d2", borderStrong: "#e1d9ca", borderControl: "#e0d8c9", gridLine: "#f1ece1",
      dangerTint: "#fbe8e2", warningTint: "#faeed5", warningText: "#7d4f00", successTint: "#deeddb",
    },
  },
  {
    id: "clay", name: "Clay", description: "Terracotta on sunbaked sand", mode: "light",
    colors: {
      accent: "#b8492a", accentHover: "#a44125", accentTint: "#f2e2db", accentWash: "#fdf5f1", onAccent: "#ffffff",
      textPrimary: "#2a1d18", textBody: "#362923", textSecondary: "#66554d", textMuted: "#917e74", textFaint: "#bfb3ab",
      surface: "#fffbf8", sidebar: "#f6f0eb", surfaceSubtle: "#f5ede9", surfaceSunken: "#f2ebe6", surfaceRaised: "#fffefc",
      surfaceHover: "#eee6e0", surfaceWeekend: "#fcf6f3", todayCol: "#fdf5f1", currentWeek: "#f2e2db",
      border: "#ebe1db", borderSidebar: "#e9dfd9", borderStrong: "#e4d8d1", borderControl: "#e3d7d0", gridLine: "#f3ece7",
      dangerTint: "#fce9e7", warningTint: "#fbefda", warningText: "#8a5a00", successTint: "#e0eee0",
    },
  },
  {
    id: "moss", name: "Moss", description: "Olive green on soft sage paper", mode: "light",
    colors: {
      accent: "#4f7a23", accentHover: "#466d1f", accentTint: "#e3e9db", accentWash: "#f6f8f2", onAccent: "#ffffff",
      textPrimary: "#1b2015", textBody: "#272d20", textSecondary: "#575d4c", textMuted: "#828973", textFaint: "#b5baab",
      surface: "#fcfdf9", sidebar: "#f1f3ec", surfaceSubtle: "#eef1e9", surfaceSunken: "#ebeee5", surfaceRaised: "#fcfdf9",
      surfaceHover: "#e6e9df", surfaceWeekend: "#f7f9f4", todayCol: "#f6f8f2", currentWeek: "#e3e9db",
      border: "#e2e5da", borderSidebar: "#e0e3d7", borderStrong: "#d9ddcf", borderControl: "#d8dcce", gridLine: "#edefe7",
      dangerTint: "#faebe8", warningTint: "#f9f0da", warningText: "#8a5a00", successTint: "#ddf0e1",
    },
  },
  {
    id: "lagoon", name: "Lagoon", description: "Deep sea teal on cool aqua-greys", mode: "light",
    colors: {
      accent: "#0a7c88", accentHover: "#096e79", accentTint: "#dbeaec", accentWash: "#f4f9fa", onAccent: "#ffffff",
      textPrimary: "#142224", textBody: "#212f30", textSecondary: "#515f60", textMuted: "#7d8b8c", textFaint: "#b2bbbc",
      surface: "#fcfefe", sidebar: "#eff4f4", surfaceSubtle: "#ecf2f2", surfaceSunken: "#e9f0f0", surfaceRaised: "#fcfefe",
      surfaceHover: "#e3ebeb", surfaceWeekend: "#f7fafa", todayCol: "#f4f9fa", currentWeek: "#dbeaec",
      border: "#dee7e7", borderSidebar: "#dce5e6", borderStrong: "#d4dfe0", borderControl: "#d2dedf", gridLine: "#eaf1f1",
    },
  },
  {
    id: "graphite", name: "Graphite", description: "Monochrome ink on pure neutral greys", mode: "light",
    colors: {
      accent: "#26272b", accentHover: "#3a3b40", accentTint: "#e9e9eb", accentWash: "#f8f8f8", onAccent: "#ffffff",
      textPrimary: "#18181a", textBody: "#252527", textSecondary: "#575758", textMuted: "#858585", textFaint: "#b8b8b8",
      surface: "#ffffff", sidebar: "#f3f3f3", surfaceSubtle: "#f0f0f0", surfaceSunken: "#ededed", surfaceRaised: "#ffffff",
      surfaceHover: "#e8e8e8", surfaceWeekend: "#fafafa", todayCol: "#f8f8f8", currentWeek: "#e9e9eb",
      border: "#e3e3e3", borderSidebar: "#e1e1e1", borderStrong: "#d9d9d9", borderControl: "#d8d8d8", gridLine: "#efefef",
    },
  },
  {
    id: "frost", name: "Frost", description: "Steel blue on chilly blue-grey", mode: "light",
    colors: {
      accent: "#3a6d9c", accentHover: "#34618b", accentTint: "#dee6ec", accentWash: "#f2f6f9", onAccent: "#ffffff",
      textPrimary: "#1a222c", textBody: "#262e39", textSecondary: "#535d69", textMuted: "#7d8896", textFaint: "#b1b8c1",
      surface: "#f9fbfc", sidebar: "#ebeff3", surfaceSubtle: "#e8edf1", surfaceSunken: "#e5eaee", surfaceRaised: "#ffffff",
      surfaceHover: "#dee4ea", surfaceWeekend: "#f3f6f8", todayCol: "#f2f6f9", currentWeek: "#dee6ec",
      border: "#dde3e9", borderSidebar: "#dbe1e8", borderStrong: "#d3dbe3", borderControl: "#d2dae2", gridLine: "#e9edf1",
      dangerTint: "#f7e9eb", warningTint: "#f6efdd", warningText: "#8a5a00", successTint: "#dbeee3",
    },
  },
  {
    id: "cherry", name: "Cherry", description: "Bold cherry red on clean warm white", mode: "light",
    colors: {
      accent: "#c8283a", accentHover: "#b22434", accentTint: "#f4e1e3", accentWash: "#fdf7f8", onAccent: "#ffffff",
      textPrimary: "#201818", textBody: "#2d2525", textSecondary: "#5e5757", textMuted: "#8b8584", textFaint: "#bcb8b8",
      surface: "#ffffff", sidebar: "#f3f3f3", surfaceSubtle: "#f1f0f0", surfaceSunken: "#eeeded", surfaceRaised: "#ffffff",
      surfaceHover: "#e9e8e8", surfaceWeekend: "#fafafa", todayCol: "#fdf7f8", currentWeek: "#f4e1e3",
      border: "#e4e3e3", borderSidebar: "#e2e1e0", borderStrong: "#dbd9d9", borderControl: "#dad8d8", gridLine: "#efefee",
    },
  },
  {
    id: "plum", name: "Plum", description: "Berry plum on dusky mauve neutrals", mode: "light",
    colors: {
      accent: "#8a2f7c", accentHover: "#7b2a6e", accentTint: "#ecdfea", accentWash: "#faf5f9", onAccent: "#ffffff",
      textPrimary: "#231824", textBody: "#302531", textSecondary: "#625563", textMuted: "#8f8290", textFaint: "#beb5be",
      surface: "#fefcfe", sidebar: "#f4f0f4", surfaceSubtle: "#f2edf2", surfaceSunken: "#f0eaf0", surfaceRaised: "#fefcfe",
      surfaceHover: "#ebe5ec", surfaceWeekend: "#faf7fa", todayCol: "#faf5f9", currentWeek: "#ecdfea",
      border: "#e7e0e8", borderSidebar: "#e6dee6", borderStrong: "#e0d6e0", borderControl: "#dfd5df", gridLine: "#f1ecf1",
    },
  },
  {
    id: "sunbeam", name: "Sunbeam", description: "Solar gold on bright white with sandy greys", mode: "light",
    colors: {
      accent: "#ad8200", accentHover: "#bb8d00", accentTint: "#fbf3da", accentWash: "#fefcf4", onAccent: "#231a00",
      textPrimary: "#24200f", textBody: "#302c1b", textSecondary: "#5d594a", textMuted: "#878274", textFaint: "#b9b7ae",
      surface: "#ffffff", sidebar: "#f5f4f2", surfaceSubtle: "#f3f2ef", surfaceSunken: "#f0efec", surfaceRaised: "#ffffff",
      surfaceHover: "#eceae6", surfaceWeekend: "#fbfbfa", todayCol: "#fefcf4", currentWeek: "#fbf3da",
      border: "#e8e6e0", borderSidebar: "#e6e4de", borderStrong: "#e0ded6", borderControl: "#dfdcd4", gridLine: "#f1f0ed",
      dangerTint: "#fceded", warningTint: "#fbf2e0", warningText: "#7d4f00", successTint: "#e0f2e6",
    },
  },
];
