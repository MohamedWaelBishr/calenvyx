# Calenvyx — design spec (shared by every screen)

Calenvyx is a native macOS calendar app (to be built in Rust) inspired by Google Calendar. Its core idea:
the user signs in with one or more Google accounts (OAuth in the system browser), grants calendar access,
and sees calendars from ALL connected accounts merged in one view, color-coded per calendar.

## Reference screen (already built — match it exactly)
- Canvas `Screens/02 Week View` in this Brilliant project (repo root) (element named "Week View").
- Rendered PNG of it: `Exports/screens/02-week-view.png`.

## Tokens (light)
- Font: Inter everywhere. Title 20/700 (-0.3 ls). Body 12.5–13/500. Captions 11–11.5. Section labels 11/700 UPPERCASE, ls 0.8, #8A8F87.
- Brand accent "envy green": #0B8F6A (primary buttons, today marker, selection). Accent tint: #E4EFEA, #F7FBF9.
- Text: primary #1C211E, body #2B302C, secondary #5C6259, muted #8A8F87, faint #B3B8AF.
- Surfaces: window #FFFFFF, sidebar #F3F4F1, subtle fill #F1F3EF / #EEF0EC, borders #E4E6E1 / #E2E4DF / #DADDD6, grid lines #EEF0EC.
- "Now" / destructive red: #E5484D.
- Radii: window 12, buttons/inputs 7–9, events 6, chips 5, avatars full.
- Shadows: subtle two-layer; popovers/sheets: 0 1px 3px rgba(0,0,0,.08), 0 12px 32px rgba(0,0,0,.14).
- macOS window: 1440×900, rounded 12, traffic lights (#FF5F57 #FEBC2E #28C840, 12px, gap 8) top-left of the sidebar.

## Calendar colors (bg tint, bar/solid, text)
- work  "Northwind"      #E7EEFD #3B6FE0 #1E3A8A   (account sam@northwind.co, avatar "N" #3B6FE0)
- team  "Team standups"  #EFE9FD #7C4DEB #4C1D95   (sam@northwind.co)
- holiday "US Holidays"  #DFF5E5 #22A04B #14532D   (sam@northwind.co, hidden/unchecked)
- personal "Personal"    #FDF1D8 #E39B0E #713F04   (account sam.rivera@gmail.com, avatar "G" #E39B0E)
- family "Family"        #FCE6EB #E5486B #881337   (sam.rivera@gmail.com)
- gym "Fitness"          #DCF4EE #14A38B #115E59   (sam.rivera@gmail.com)
- studio "Studio"        #FFE9DE #EF6A2E #7C2D12   (account sam@studio.dev, avatar "S" #EF6A2E)
Event block = tinted bg + 3px solid left bar + dark text title (600) + time (opacity .72).

## Sample data context
Today is Tue Dec 1 2026, now 10:40 AM, timezone GMT-8. Week = Sun Nov 29 – Sat Dec 5.
Known events (reuse for consistency): Daily standup 9:00–9:30 Mon–Fri (team); Q4 roadmap review Mon 10–11 (work);
Design critique Tue 11–12 (studio); 1:1 with Jordan Tue 12:30–1:30 (work); Sprint planning Tue 2–3 (team);
Dentist Tue 2:30–3:30 (personal); Leg day Tue 6–7 PM (gym); Workshop: Calendar API Wed 10:30–12 (studio);
Offsite planning Thu 1–3 (work); Family dinner Thu 7–8 PM (family); Demo day Fri 11–12 (team);
Farmers market Sat 9–10:30 (family); All-day: Maya's birthday Sun 29 (personal); RustConf 2026 · Portland Thu–Fri (studio).

## How to build (Brilliant MCP) — HARD-WON RULES
1. `mcp__brilliant__init` with `project: "<path to this repo>"` and an agentName; pass the returned sessionId on every edit/read/export.
2. Write a Python generator into a scratch dir of your own
   that emits ONE ```html fence whose first row is `file("Screens/<NN Name>")`, then call `mcp__brilliant__edit` with `textFile` = that file and `response_mode: "compact"`.
   Give the root element an `id` and `data-id` (its name). Root: 1440×900, border-radius 12, overflow hidden, font-family Inter.
3. NEVER use `border-left`/`border-right` single-side borders on a box with content — the converter wraps it into a broken layout. Draw bars as explicit child divs (see ev() in week.py). Single-side `border-bottom` on a plain row is OK.
4. NEVER use `margin-left:auto`/`margin-top:auto` inside a flex row/column of a *vertical* stack to push things — it becomes a fill spacer that can balloon. Use `justify-content:space-between` with grouped children instead. (A margin-top:auto spacer as the direct child of a fixed-height column is OK.)
5. Absolute positioning inside a `position:relative` fixed-size container works well for grids/overlays.
6. Icons: `<i data-icon="phosphor-name" style="width:Npx;height:Npx;color:#hex"></i>` (kebab-case Phosphor names, e.g. calendar-dots, google-logo, check, caret-down, x, map-pin, video-camera, users, bell, arrows-clockwise, gear-six, sign-out, trash, link, lock-simple, shield-check, globe, clock, text-align-left, repeat).
7. After creating, ALWAYS `mcp__brilliant__export` (format png, scale 1) the root and LOOK at it. Fix clipping, overlaps, collapsed frames, misalignment. For a fix, prefer regenerating: one edit call with a ```bl fence `delete(#yourroot)` followed by the new ```html fence. Iterate until it is pixel-clean (max ~4 rounds).
8. Do not touch any other canvas. Never edit .bl files with file tools.
