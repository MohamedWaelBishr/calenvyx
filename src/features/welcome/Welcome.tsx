// OWNER: onboarding agent. Shown when there are no accounts (design 01-welcome).
import { ArrowsClockwise, CalendarBlank, Desktop, LockSimple, Palette, Question, Warning } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { Floating, Spinner, TrafficLights, rectToAnchor, type Anchor } from "../../components/ui";
import { eventPalette } from "../../lib/colors";
import { useApp } from "../../store/app";
import { AppIcon, GoogleG } from "./brand";
import "./Welcome.css";

export function Welcome() {
  const status = useApp((s) => s.status);
  const connectStep = useApp((s) => s.connect.step);
  const startConnect = useApp((s) => s.startConnect);
  const enableDemo = useApp((s) => s.enableDemo);
  const [demoLoading, setDemoLoading] = useState(false);
  const noCreds = status !== null && !status.hasCredentials;
  const step = connectStep === "choose" ? 2 : 1;

  return (
    <div className="wl">
      <BrandPanel />
      <div className="wl-right">
        <div className="wl-right__top" data-tauri-drag-region>
          <HelpButton />
        </div>

        <div className="wl-signin">
          <AppIcon size={64} radius={16} iconSize={34} shadow />
          <h1 className="wl-signin__title">Welcome to Calenvyx</h1>
          <p className="wl-signin__sub">Sign in to bring your calendars together. You can add more Google accounts any time.</p>

          {noCreds && (
            <div className="wl-warn" role="alert">
              <Warning size={16} weight="fill" className="wl-warn__icon" />
              <div>
                <div className="wl-warn__title">Google sign-in isn’t configured yet</div>
                <div className="wl-warn__text">
                  Add <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> to <code>.env</code> in the project folder and restart Calenvyx.
                </div>
              </div>
            </div>
          )}

          <button
            type="button"
            className="wl-google"
            disabled={noCreds || connectStep !== "idle"}
            onClick={() => void startConnect()}
            title={noCreds ? "Google sign-in isn’t configured yet" : undefined}
          >
            {connectStep === "waiting" ? <Spinner size={16} /> : <GoogleG size={18} />}
            <span>Sign in with Google</span>
          </button>

          <div className="wl-or"><span /> or <span /></div>

          <button
            type="button"
            className="wl-demo"
            disabled={demoLoading}
            onClick={async () => { setDemoLoading(true); try { await enableDemo(); } finally { setDemoLoading(false); } }}
          >
            {demoLoading ? <Spinner size={14} /> : <CalendarBlank size={15} />}
            Explore with demo data
          </button>

          <div className="wl-rule" />

          <Steps current={step} />

          <div className="wl-privacy">
            <span className="wl-privacy__icon"><LockSimple size={14} weight="bold" /></span>
            <p>Calenvyx asks only for calendar access. Your tokens stay in your macOS Keychain — never on our servers.</p>
          </div>
        </div>

        <div className="wl-foot">
          <span>No Calenvyx servers — your calendars go straight from <b>Google</b> to <b>this Mac</b>.</span>
        </div>
      </div>
    </div>
  );
}

function Steps({ current }: { current: number }) {
  const labels = ["Sign in with Google", "Choose calendars", "You’re set"];
  return (
    <ol className="wl-steps" aria-label="Setup steps">
      {labels.map((l, i) => {
        const n = i + 1;
        const state = n < current ? "done" : n === current ? "on" : "off";
        return (
          <li key={l} className={`wl-step wl-step--${state}`} aria-current={n === current ? "step" : undefined}>
            <span className="wl-step__dot">{n}</span>
            <span className="wl-step__label">{l}</span>
          </li>
        );
      })}
    </ol>
  );
}

function HelpButton() {
  const ref = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  return (
    <>
      <button ref={ref} type="button" className="wl-help" onClick={() => setAnchor(anchor ? null : rectToAnchor(ref.current!.getBoundingClientRect()))}>
        <Question size={15} /> Help
      </button>
      {anchor && (
        <Floating anchor={{ ...anchor, x: anchor.x - 220 }} onClose={() => setAnchor(null)} ignoreRef={ref} className="ui-popover wl-help-pop">
          <div className="wl-help-pop__title">How connecting works</div>
          <ol>
            <li>Calenvyx opens Google’s sign-in page in your default browser.</li>
            <li>Pick an account and allow calendar access.</li>
            <li>Come back here and choose which calendars to show.</li>
          </ol>
          <p>Repeat with “Add Google account” to merge work, personal and side-project calendars into one view.</p>
        </Floating>
      )}
    </>
  );
}

// ---------------------------------------------------------------- brand panel + merge illustration

const C = { work: "#3B6FE0", team: "#7C4DEB", personal: "#E39B0E", family: "#E5486B", gym: "#14A38B", studio: "#EF6A2E" } as const;
type CalKey = keyof typeof C;

function BrandPanel() {
  return (
    <div className="wl-brand" data-tauri-drag-region>
      <div className="wl-brand__blob wl-brand__blob--a" />
      <div className="wl-brand__blob wl-brand__blob--b" />
      <div className="wl-brand__traffic"><TrafficLights /></div>
      <div className="wl-brand__logo">
        <AppIcon size={26} radius={7} iconSize={16} />
        <span>Calenvyx</span>
      </div>
      <MergeIllustration />
      <div className="wl-brand__copy">
        <h2>All your Google calendars.<br /><em>One view.</em></h2>
        <p>Connect every Google account you use — work, personal, side projects — and see them together, color-coded.</p>
      </div>
      <div className="wl-brand__feats">
        <Feat icon={<Palette size={12} weight="bold" />}>Color-coded per calendar</Feat>
        <Feat icon={<ArrowsClockwise size={12} weight="bold" />}>Two-way sync</Feat>
        <Feat icon={<Desktop size={12} weight="bold" />}>Native on macOS</Feat>
      </div>
    </div>
  );
}

const Feat = ({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) => (
  <div className="wl-feat"><span className="wl-feat__icon">{icon}</span>{children}</div>
);

function MergeIllustration() {
  const dark = useApp((s) => s.resolvedTheme === "dark");
  useApp((s) => s.paletteKey); // re-render on palette change (event tints follow the palette surface)
  return (
    <div className="wl-illus" aria-hidden="true">
      <AccountCard top={14} color={C.work} letter="N" email="sam@northwind.co" label="Work" dark={dark}
        rows={[["work", "Q4 roadmap review", "Mon 10 AM"], ["work", "1:1 with Jordan", "Tue 12:30 PM"], ["team", "Sprint planning", "Tue 2 PM"]]} />
      <AccountCard top={160} color={C.personal} letter="G" email="sam.rivera@gmail.com" label="Personal" dark={dark}
        rows={[["personal", "Dentist", "Tue 2:30 PM"], ["gym", "Leg day", "Tue 6 PM"], ["family", "Family dinner", "Thu 7 PM"]]} />
      <AccountCard top={306} color={C.studio} letter="S" email="sam@studio.dev" label="Side project" dark={dark}
        rows={[["studio", "Design critique", "Tue 11 AM"], ["studio", "Workshop", "Wed 10:30 AM"]]} />
      <WeekCard dark={dark} />
      <Connectors />
    </div>
  );
}

function AccountCard({ top, color, letter, email, label, rows, dark }: {
  top: number; color: string; letter: string; email: string; label: string; rows: [CalKey, string, string][]; dark: boolean;
}) {
  return (
    <div className="wl-acard" style={{ top }}>
      <div className="wl-acard__head">
        <span className="wl-acard__who">
          <span className="wl-acard__avatar" style={{ background: color }}>{letter}</span>
          {email}
        </span>
        <span className="wl-acard__label">{label}</span>
      </div>
      <div className="wl-acard__rows">
        {rows.map(([cal, title, time]) => {
          const p = eventPalette(C[cal], dark);
          return (
            <div key={title} className="wl-acard__row" style={{ background: p.bg, color: p.text, boxShadow: `inset 3px 0 0 ${p.bar}` }}>
              <span className="wl-acard__title">{title}</span>
              <span className="wl-acard__time">{time}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const H0 = 8.5, HH = 30, COLW = 66, GUTW = 30;
const MEVS: [number, number, number, CalKey, string, number?][] = [
  [0, 9, 9.5, "team", "Standup"], [0, 10, 11, "work", "Q4 roadmap"], [0, 13, 14, "family", "Lunch w/ Dad"], [0, 15, 16.5, "work", "Client sync"],
  [1, 9, 9.5, "team", "Standup"], [1, 11, 12, "studio", "Design critique"], [1, 12.5, 13.5, "work", "1:1 Jordan"],
  [1, 14, 15, "team", "Sprint"], [1, 14.5, 15.5, "personal", "Dentist", 12],
  [2, 9, 9.5, "team", "Standup"], [2, 10.5, 12, "studio", "Workshop"], [2, 16, 17, "work", "Interview"],
  [3, 9, 9.5, "team", "Standup"], [3, 13, 15, "work", "Offsite planning"],
  [4, 9, 9.5, "team", "Standup"], [4, 11, 12, "team", "Demo day"], [4, 16, 17, "work", "Happy hour"],
];

function WeekCard({ dark }: { dark: boolean }) {
  const days: [string, number][] = [["MON", 30], ["TUE", 1], ["WED", 2], ["THU", 3], ["FRI", 4]];
  const nowTop = Math.round((10 + 40 / 60 - H0) * HH);
  return (
    <div className="wl-week">
      <div className="wl-week__head">
        <div className="wl-week__title">
          <AppIcon size={22} radius={6} iconSize={13} />
          <div>
            <div className="wl-week__name">This week</div>
            <div className="wl-week__meta">Mon – Fri · Nov 30 – Dec 4 · 7 calendars</div>
          </div>
        </div>
        <div className="wl-week__avatars">
          {[[C.work, "N"], [C.personal, "G"], [C.studio, "S"]].map(([c, l]) => <span key={l} style={{ background: c }}>{l}</span>)}
        </div>
      </div>
      <div className="wl-week__rule" />
      <div className="wl-week__days">
        <span style={{ width: GUTW }} />
        {days.map(([d, n], i) => (
          <div key={d} className={`wl-week__day${i === 1 ? " wl-week__day--today" : ""}`}>
            <span>{d}</span><b>{n}</b>
          </div>
        ))}
      </div>
      <div className="wl-week__allday">
        <div style={{ left: GUTW + 3 * COLW + 2, width: 2 * COLW - 4, background: C.studio }}>RustConf 2026 · Portland</div>
      </div>
      <div className="wl-week__grid">
        <div className="wl-week__todaycol" style={{ left: GUTW + COLW, width: COLW }} />
        {Array.from({ length: 9 }, (_, i) => 9 + i).map((h) => (
          <div key={h}>
            <div className="wl-week__hline" style={{ top: Math.round((h - H0) * HH) }} />
            <div className="wl-week__hlabel" style={{ top: Math.round((h - H0) * HH) - 6 }}>{h % 12 || 12}{h < 12 ? "a" : "p"}</div>
          </div>
        ))}
        {Array.from({ length: 5 }, (_, i) => <div key={i} className="wl-week__vline" style={{ left: GUTW + i * COLW }} />)}
        {MEVS.map(([d, s, e, cal, title, inset = 0]) => {
          const p = eventPalette(C[cal], dark);
          const top = Math.floor((s - H0) * HH) + 1;
          const h = Math.floor((e - s) * HH) - 2;
          const w = COLW - 4 - inset;
          return (
            <div key={`${d}-${title}`} className={`wl-mev${inset ? " wl-mev--inset" : ""}`}
              style={{ left: GUTW + d * COLW + 2 + inset, top, width: w, height: h, background: p.bg, color: p.text, boxShadow: `inset 3px 0 0 ${p.bar}${inset ? ", 0 0 0 1.5px var(--surface-raised)" : ""}` }}>
              <span className={h < 26 ? "wl-mev__t wl-mev__t--short" : "wl-mev__t"}>{title}</span>
            </div>
          );
        })}
        <div className="wl-week__nowdot" style={{ left: GUTW + COLW - 3, top: nowTop - 3 }} />
        <div className="wl-week__nowline" style={{ left: GUTW + COLW, top: nowTop, width: COLW }} />
      </div>
    </div>
  );
}

function Connectors() {
  const MX = 300, CW = 212;
  const cy = [66, 212, 350], ty = [140, 220, 300];
  const cols = [C.work, C.personal, C.studio];
  return (
    <svg className="wl-illus__svg" width={MX + 4} height={440} viewBox={`0 0 ${MX + 4} 440`}>
      {cy.map((a, i) => {
        const b = ty[i], x1 = CW + 6, x2 = MX - 1;
        return (
          <g key={i}>
            <path d={`M${x1} ${a} C ${x1 + 44} ${a}, ${x2 - 44} ${b}, ${x2} ${b}`} stroke={cols[i]} strokeWidth={1.5} strokeDasharray="4 4" fill="none" strokeLinecap="round" opacity={0.75} />
            <circle cx={x1} cy={a} r={3.5} fill={cols[i]} />
            <circle cx={x2} cy={b} r={3.5} fill={cols[i]} />
          </g>
        );
      })}
    </svg>
  );
}
