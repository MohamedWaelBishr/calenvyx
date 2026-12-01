// Settings → Appearance: light/dark mode + one chrome palette per mode (src/lib/palettes).
import { ArrowCounterClockwise, Check, Moon, Sun } from "@phosphor-icons/react";
import { useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Button, SectionLabel, Segmented } from "../../components/ui";
import { DARK_PALETTES, DEFAULT_PALETTE_ID, LIGHT_PALETTES, paletteVars, type Palette, type PaletteMode } from "../../lib/palettes";
import type { Theme } from "../../lib/types";
import { useApp } from "../../store/app";
import { Row } from "./shared";

// Event colors used in every miniature (calendar swatches: blue, violet, rose, teal).
const MINI_EVENTS = ["#3B6FE0", "#7C4DEB", "#E5486B", "#14A38B"];

export function AppearanceTab() {
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const [order] = useState<PaletteMode[]>(() => (useApp.getState().resolvedTheme === "dark" ? ["dark", "light"] : ["light", "dark"]));
  const isDefault = settings.lightPalette === DEFAULT_PALETTE_ID && settings.darkPalette === DEFAULT_PALETTE_ID;

  return (
    <div className="st-page st-page--appearance">
      <div className="st-form">
        <Row label="Mode" hint="System follows your Mac’s light/dark setting.">
          <Segmented<Theme>
            options={[{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }]}
            value={settings.theme} onChange={(theme) => void updateSettings({ theme })}
          />
        </Row>
      </div>

      {/* The mode on screen when the tab opens comes first (kept stable while the tab is open). */}
      {order.map((m) => <PaletteSection key={m} mode={m} />)}

      <div className="ap-foot">
        <span>Palettes recolor Calenvyx’s windows. Calendar colors stay as you set them.</span>
        <Button variant="ghost" className="ap-reset" icon={<ArrowCounterClockwise size={13} />} disabled={isDefault}
          onClick={() => void updateSettings({ lightPalette: DEFAULT_PALETTE_ID, darkPalette: DEFAULT_PALETTE_ID })}>
          Reset to default palettes
        </Button>
      </div>
    </div>
  );
}

function PaletteSection({ mode }: { mode: PaletteMode }) {
  const theme = useApp((s) => s.settings.theme);
  const selectedId = useApp((s) => (mode === "light" ? s.settings.lightPalette : s.settings.darkPalette));
  const showing = useApp((s) => s.resolvedTheme === mode);
  const updateSettings = useApp((s) => s.updateSettings);
  const gridRef = useRef<HTMLDivElement>(null);
  const list = mode === "light" ? LIGHT_PALETTES : DARK_PALETTES;
  const selected = list.find((p) => p.id === selectedId) ?? list.find((p) => p.id === DEFAULT_PALETTE_ID) ?? list[0];
  const word = mode === "light" ? "Light" : "Dark";

  const pick = (id: string) => {
    if (id === selectedId) return;
    void updateSettings(mode === "light" ? { lightPalette: id } : { darkPalette: id });
  };

  // Radio-group keyboard model: arrows move (and select) within the grid — left/right wrap around,
  // up/down move by a row and stop at the edges; Home/End jump.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const grid = gridRef.current;
    if (!grid || e.metaKey || e.ctrlKey || e.altKey) return;
    const cards = [...grid.querySelectorAll<HTMLButtonElement>(".ap-card")];
    const i = cards.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const n = cards.length;
    const cols = Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length);
    let next: number;
    if (e.key === "ArrowRight") next = (i + 1) % n;
    else if (e.key === "ArrowLeft") next = (i - 1 + n) % n;
    else if (e.key === "ArrowDown") next = i + cols < n ? i + cols : i;
    else if (e.key === "ArrowUp") next = i - cols >= 0 ? i - cols : i;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    else return;
    e.preventDefault();
    if (next === i) return;
    cards[next].focus();
    pick(list[next].id);
  };

  let status: string;
  if (showing) status = theme === "system" ? `Showing now — your Mac is in ${mode} mode` : "Showing now";
  else if (theme === "system") status = `Used when your Mac switches to ${mode} mode`;
  else status = `Used when Calenvyx is in ${mode} mode`;

  return (
    <section className="st-sec ap-sec">
      <div className="ap-sec__head">
        <SectionLabel>{word} palette</SectionLabel>
        <span className={`ap-status${showing ? " ap-status--on" : ""}`}>
          {showing ? <i /> : mode === "light" ? <Sun size={12} /> : <Moon size={12} />}
          {status}
        </span>
        {!showing && (
          <button type="button" className="ap-switch" onClick={() => void updateSettings({ theme: mode })}
            title={`Switch Calenvyx to ${mode} mode to see “${selected.name}”`}>
            Switch to {word}
          </button>
        )}
      </div>
      <div ref={gridRef} className="ap-grid" role="radiogroup" aria-label={`${word} mode palette`} onKeyDown={onKeyDown}>
        {list.map((p) => (
          <PaletteCard key={p.id} palette={p} on={p.id === selected.id} onPick={() => pick(p.id)} />
        ))}
      </div>
    </section>
  );
}

function PaletteCard({ palette: p, on, onPick }: { palette: Palette; on: boolean; onPick: () => void }) {
  return (
    <button
      type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1}
      className={`ap-card${on ? " ap-card--on" : ""}`} title={p.description} onClick={onPick}
    >
      <MiniApp palette={p} />
      <span className="ap-card__meta">
        <span className="ap-card__name">{p.name}</span>
        {p.id === DEFAULT_PALETTE_ID && <span className="ap-card__tag">Default</span>}
        {on && <span className="ap-card__check" aria-hidden><Check size={10} weight="bold" /></span>}
      </span>
    </button>
  );
}

/** A miniature of the week view painted with the palette's own variables (scoped to this element). */
function MiniApp({ palette: p }: { palette: Palette }) {
  const style = paletteVars(p) as CSSProperties;
  const ev = (c: string) => ({ "--c": c }) as CSSProperties;
  return (
    <span className={`ap-mini ap-mini--${p.mode}`} style={style} aria-hidden>
      <span className="ap-mini__side">
        <span className="ap-mini__new" />
        <span className="ap-mini__cal"><i style={{ background: MINI_EVENTS[0] }} /><b /></span>
        <span className="ap-mini__cal"><i style={{ background: MINI_EVENTS[1] }} /><b /></span>
        <span className="ap-mini__cal"><i style={{ background: MINI_EVENTS[3] }} /><b /></span>
      </span>
      <span className="ap-mini__main">
        <span className="ap-mini__bar">
          <span className="ap-mini__today" />
          <span className="ap-mini__title" />
          <span className="ap-mini__seg"><i /></span>
        </span>
        <span className="ap-mini__grid">
          <span className="ap-mini__col" />
          <span className="ap-mini__col" />
          <span className="ap-mini__col ap-mini__col--today"><span className="ap-mini__dot" /></span>
          <span className="ap-mini__col" />
          <span className="ap-mini__col ap-mini__col--weekend" />
          <span className="ap-mini__ev" style={{ ...ev(MINI_EVENTS[0]), left: "1%", top: "30%", height: "22%" }} />
          <span className="ap-mini__ev" style={{ ...ev(MINI_EVENTS[1]), left: "41%", top: "22%", height: "18%" }} />
          <span className="ap-mini__ev" style={{ ...ev(MINI_EVENTS[2]), left: "61%", top: "56%", height: "26%" }} />
          <span className="ap-mini__ev" style={{ ...ev(MINI_EVENTS[3]), left: "21%", top: "64%", height: "20%" }} />
          <span className="ap-mini__now" />
        </span>
      </span>
    </span>
  );
}
