// Dark-mode palettes. The first one ("calenvyx") is the original design (Screens/08, tokens.css).
import type { Palette } from "./types";

export const DARK_PALETTES: Palette[] = [
  {
    id: "calenvyx", name: "Calenvyx", description: "The original: bright evergreen on charcoal", mode: "dark",
    colors: {
      accent: "#1db386", accentHover: "#22c493", accentTint: "#1f2b26", accentWash: "#18221e", onAccent: "#ffffff",
      textPrimary: "#eceeea", textBody: "#d3d6d0", textSecondary: "#a2a79e", textMuted: "#70766e", textFaint: "#4e534c",
      surface: "#161818", sidebar: "#1d201f", surfaceSubtle: "#252928", surfaceSunken: "#252928", surfaceRaised: "#232726",
      surfaceHover: "#2a2e2c", surfaceWeekend: "#181b1a", todayCol: "#18221e", currentWeek: "#1f2b26",
      border: "#2a2e2c", borderSidebar: "#2a2e2c", borderStrong: "#343937", borderControl: "#343937", gridLine: "#232725",
    },
  },
  {
    id: "midnight", name: "Midnight", description: "Deep navy night with a clear azure accent", mode: "dark",
    colors: {
      accent: "#5c9dff", accentHover: "#67abff", accentTint: "#172840", accentWash: "#111e31", onAccent: "#0a1628",
      textPrimary: "#e9eef5", textBody: "#cfd5df", textSecondary: "#9ea6b2", textMuted: "#6c7581", textFaint: "#4b525d",
      surface: "#0e1725", sidebar: "#151f2e", surfaceSubtle: "#1d2838", surfaceSunken: "#1d2838", surfaceRaised: "#1b2636",
      surfaceHover: "#222d3d", surfaceWeekend: "#111a28", todayCol: "#111e31", currentWeek: "#172840",
      border: "#232d3c", borderSidebar: "#232d3c", borderStrong: "#2d3848", borderControl: "#2d3848", gridLine: "#1c2634",
      dangerTint: "#32212d", warningTint: "#302e28", successTint: "#15312f",
    },
  },
  {
    id: "pewter", name: "Pewter", description: "Pure neutral graphite, monochrome silver accent", mode: "dark",
    colors: {
      accent: "#d9dce1", accentHover: "#eceef1", accentTint: "#292a2b", accentWash: "#1f2021", onAccent: "#1b1c1e",
      textPrimary: "#ededee", textBody: "#d4d5d6", textSecondary: "#a4a5a7", textMuted: "#737475", textFaint: "#505153",
      surface: "#19191a", sidebar: "#202122", surfaceSubtle: "#292a2b", surfaceSunken: "#292a2b", surfaceRaised: "#272829",
      surfaceHover: "#2e2f30", surfaceWeekend: "#1c1c1d", todayCol: "#1f2021", currentWeek: "#292a2b",
      border: "#2e2f30", borderSidebar: "#2e2f30", borderStrong: "#393a3b", borderControl: "#393a3b", gridLine: "#272829",
    },
  },
  {
    id: "obsidian", name: "Obsidian", description: "True black for OLED, electric indigo accent", mode: "dark",
    colors: {
      accent: "#8088ff", accentHover: "#8d96ff", accentTint: "#141624", accentWash: "#090a13", onAccent: "#121428",
      textPrimary: "#ededf0", textBody: "#d4d4d8", textSecondary: "#a4a5aa", textMuted: "#737379", textFaint: "#505155",
      surface: "#000000", sidebar: "#0c0c0f", surfaceSubtle: "#19191d", surfaceSunken: "#16171a", surfaceRaised: "#16171a",
      surfaceHover: "#202024", surfaceWeekend: "#040405", todayCol: "#090a13", currentWeek: "#141624",
      border: "#1d1e21", borderSidebar: "#16171a", borderStrong: "#2b2b2e", borderControl: "#2b2b2e", gridLine: "#101013",
    },
  },
  {
    id: "nebula", name: "Nebula", description: "Cosmic violet dusk with a lavender glow", mode: "dark",
    colors: {
      accent: "#a98bff", accentHover: "#b798ff", accentTint: "#28233e", accentWash: "#1e1a30", onAccent: "#171226",
      textPrimary: "#edecf5", textBody: "#d4d3df", textSecondary: "#a4a3b3", textMuted: "#737281", textFaint: "#514f5d",
      surface: "#171524", sidebar: "#1e1c2d", surfaceSubtle: "#272537", surfaceSunken: "#272537", surfaceRaised: "#252335",
      surfaceHover: "#2c2a3c", surfaceWeekend: "#1a1727", todayCol: "#1e1a30", currentWeek: "#28233e",
      border: "#2c2a3b", borderSidebar: "#2c2a3b", borderStrong: "#373547", borderControl: "#373547", gridLine: "#252333",
      dangerTint: "#3a1f2d", warningTint: "#382d27", successTint: "#1d2f2f",
    },
  },
  {
    id: "ember", name: "Ember", description: "Glowing amber over warm brown-black", mode: "dark",
    colors: {
      accent: "#f4aa3c", accentHover: "#ffb846", accentTint: "#302214", accentWash: "#231910", onAccent: "#211301",
      textPrimary: "#f2ece6", textBody: "#dbd4cb", textSecondary: "#ada498", textMuted: "#7b7266", textFaint: "#585045",
      surface: "#191410", sidebar: "#211b17", surfaceSubtle: "#2a241f", surfaceSunken: "#2a241f", surfaceRaised: "#28211d",
      surfaceHover: "#2f2824", surfaceWeekend: "#1c1612", todayCol: "#231910", currentWeek: "#302214",
      border: "#2f2924", borderSidebar: "#2f2924", borderStrong: "#3a332f", borderControl: "#3a332f", gridLine: "#28221e",
      dangerTint: "#3c1e1c", warningTint: "#392c16", successTint: "#1e2e1e",
    },
  },
  {
    id: "mocha", name: "Mocha", description: "Roasted coffee browns with a cinnamon accent", mode: "dark",
    colors: {
      accent: "#e48c5e", accentHover: "#f69968", accentTint: "#3e291e", accentWash: "#302118", onAccent: "#241005",
      textPrimary: "#f3ece5", textBody: "#ddd3ca", textSecondary: "#afa397", textMuted: "#7e7166", textFaint: "#5a4f44",
      surface: "#251c16", sidebar: "#2d241e", surfaceSubtle: "#372d26", surfaceSunken: "#372d26", surfaceRaised: "#342a24",
      surfaceHover: "#3c322b", surfaceWeekend: "#281f19", todayCol: "#302118", currentWeek: "#3e291e",
      border: "#3c322c", borderSidebar: "#3c322c", borderStrong: "#473d36", borderControl: "#473d36", gridLine: "#342b25",
      dangerTint: "#462521", warningTint: "#43321b", successTint: "#283523",
    },
  },
  {
    id: "abyss", name: "Abyss", description: "Deep-sea teal, calm and luminous", mode: "dark",
    colors: {
      accent: "#2fc6b2", accentHover: "#3ad6c0", accentTint: "#062c2c", accentWash: "#052122", onAccent: "#001c17",
      textPrimary: "#e6eff1", textBody: "#cad8d9", textSecondary: "#97a9ab", textMuted: "#66787a", textFaint: "#455556",
      surface: "#09191b", sidebar: "#102123", surfaceSubtle: "#182a2c", surfaceSunken: "#182a2c", surfaceRaised: "#16282a",
      surfaceHover: "#1d2f31", surfaceWeekend: "#0c1c1e", todayCol: "#052122", currentWeek: "#062c2c",
      border: "#1d2f31", borderSidebar: "#1d2f31", borderStrong: "#28393c", borderControl: "#28393c", gridLine: "#172729",
      dangerTint: "#2e2325", warningTint: "#2c3020", successTint: "#113327",
    },
  },
  {
    id: "fern", name: "Fern", description: "Forest night greens with fresh moss", mode: "dark",
    colors: {
      accent: "#9fd05a", accentHover: "#acdf65", accentTint: "#1e2c1a", accentWash: "#162114", onAccent: "#111905",
      textPrimary: "#ebefe8", textBody: "#d2d7ce", textSecondary: "#a1a79c", textMuted: "#70766b", textFaint: "#4e5349",
      surface: "#111a13", sidebar: "#18211a", surfaceSubtle: "#212a23", surfaceSunken: "#212a23", surfaceRaised: "#1f2820",
      surfaceHover: "#262f27", surfaceWeekend: "#141c16", todayCol: "#162114", currentWeek: "#1e2c1a",
      border: "#262f28", borderSidebar: "#262f28", borderStrong: "#303a32", borderControl: "#303a32", gridLine: "#1f2821",
      dangerTint: "#35231e", warningTint: "#323119", successTint: "#173420",
    },
  },
  {
    id: "rosewood", name: "Rosewood", description: "Dark berry wood with a rose accent", mode: "dark",
    colors: {
      accent: "#f37aa4", accentHover: "#ff86b2", accentTint: "#391e28", accentWash: "#2b161e", onAccent: "#240e15",
      textPrimary: "#f4eaec", textBody: "#ded1d3", textSecondary: "#b1a0a2", textMuted: "#806f71", textFaint: "#5c4d4f",
      surface: "#201318", sidebar: "#291a1f", surfaceSubtle: "#322228", surfaceSunken: "#322228", surfaceRaised: "#302026",
      surfaceHover: "#38272d", surfaceWeekend: "#23151a", todayCol: "#2b161e", currentWeek: "#391e28",
      border: "#37272d", borderSidebar: "#37272d", borderStrong: "#423238", borderControl: "#423238", gridLine: "#2f2126",
      dangerTint: "#421e23", warningTint: "#3f2b1d", successTint: "#242e24",
    },
  },
  {
    id: "steel", name: "Steel", description: "Cool blue-grey metal with a crisp cyan", mode: "dark",
    colors: {
      accent: "#4cc0e8", accentHover: "#56cff9", accentTint: "#1d323c", accentWash: "#18272e", onAccent: "#001a23",
      textPrimary: "#e8eef2", textBody: "#ced6db", textSecondary: "#9da7ad", textMuted: "#6b767c", textFaint: "#4a5358",
      surface: "#191f23", sidebar: "#20272b", surfaceSubtle: "#293035", surfaceSunken: "#293035", surfaceRaised: "#272e33",
      surfaceHover: "#2e353a", surfaceWeekend: "#1c2226", todayCol: "#18272e", currentWeek: "#1d323c",
      border: "#2e353a", borderSidebar: "#2e353a", borderStrong: "#394045", borderControl: "#394045", gridLine: "#272e32",
    },
  },
  {
    id: "aurora", name: "Aurora", description: "Polar night blue lit by mint green", mode: "dark",
    colors: {
      accent: "#55dfa9", accentHover: "#60efb6", accentTint: "#11242b", accentWash: "#0c1922", onAccent: "#021c11",
      textPrimary: "#e8eff1", textBody: "#cdd7d9", textSecondary: "#9ba8ab", textMuted: "#6a777a", textFaint: "#485456",
      surface: "#0c111d", sidebar: "#131825", surfaceSubtle: "#1b212f", surfaceSunken: "#1b212f", surfaceRaised: "#191f2d",
      surfaceHover: "#202634", surfaceWeekend: "#0f1320", todayCol: "#0c1922", currentWeek: "#11242b",
      border: "#202634", borderSidebar: "#202634", borderStrong: "#2a303e", borderControl: "#2a303e", gridLine: "#1a1f2c",
      dangerTint: "#311c27", warningTint: "#2e2921", successTint: "#132c29",
    },
  },
  {
    id: "mulberry", name: "Mulberry", description: "Ripe mulberry shadows with an orchid accent", mode: "dark",
    colors: {
      accent: "#da83ec", accentHover: "#ea90fd", accentTint: "#321f34", accentWash: "#261728", onAccent: "#1e1021",
      textPrimary: "#f1ebf1", textBody: "#dad2da", textSecondary: "#aca1ac", textMuted: "#7b707b", textFaint: "#574e57",
      surface: "#1d131e", sidebar: "#251a26", surfaceSubtle: "#2f232f", surfaceSunken: "#2f232f", surfaceRaised: "#2d212d",
      surfaceHover: "#342835", surfaceWeekend: "#201621", todayCol: "#261728", currentWeek: "#321f34",
      border: "#342834", borderSidebar: "#342834", borderStrong: "#3f323f", borderControl: "#3f323f", gridLine: "#2c212d",
      dangerTint: "#3f1e28", warningTint: "#3d2b22", successTint: "#222e29",
    },
  },
  {
    id: "citrine", name: "Citrine", description: "Lemon gold glowing on cool slate graphite", mode: "dark",
    colors: {
      accent: "#e8d44a", accentHover: "#f8e354", accentTint: "#262923", accentWash: "#1b1e1e", onAccent: "#1a1601",
      textPrimary: "#eaeef2", textBody: "#d1d5db", textSecondary: "#a0a6ad", textMuted: "#6f747c", textFaint: "#4d5258",
      surface: "#14171d", sidebar: "#1b1f25", surfaceSubtle: "#23282e", surfaceSunken: "#23282e", surfaceRaised: "#21262c",
      surfaceHover: "#282d33", surfaceWeekend: "#161a1f", todayCol: "#1b1e1e", currentWeek: "#262923",
      border: "#282d33", borderSidebar: "#282d33", borderStrong: "#33383e", borderControl: "#33383e", gridLine: "#22262b",
      dangerTint: "#382127", warningTint: "#352e21", successTint: "#1a3129",
    },
  },
];
