// Sidebar "CALENDARS" section: accounts (collapsible) with their calendars, visibility checkboxes and a per-calendar menu.
import { CaretDown, Check, DotsThree, Eye, GearSix, Plus, WarningCircle } from "@phosphor-icons/react";
import { useRef, useState, type RefObject } from "react";
import { Avatar, ColorCheckbox, Floating, IconButton, Spinner, cx, rectToAnchor, type Anchor } from "../../components/ui";
import { CALENDAR_SWATCHES } from "../../lib/colors";
import type { Account, Calendar } from "../../lib/types";
import { useApp } from "../../store/app";
import { avatarName } from "./accountLabel";

export function CalendarList() {
  const accounts = useApp((s) => s.accounts);
  const calendars = useApp((s) => s.calendars);
  const startConnect = useApp((s) => s.startConnect);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) => setCollapsed((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });

  return (
    <section className="cl">
      <div className="cl__head">
        <span className="cl__label">Calendars</span>
        <IconButton className="cl__add" title="Add Google account" aria-label="Add Google account" onClick={() => void startConnect()}><Plus size={13} /></IconButton>
      </div>
      {accounts.map((a) => (
        <AccountGroup key={a.id} account={a} calendars={calendars.filter((c) => c.accountId === a.id)}
          collapsed={collapsed.has(a.id)} onToggle={() => toggle(a.id)} />
      ))}
    </section>
  );
}

function AccountGroup({ account, calendars, collapsed, onToggle }: { account: Account; calendars: Calendar[]; collapsed: boolean; onToggle: () => void }) {
  const startConnect = useApp((s) => s.startConnect);
  const status = account.status;
  return (
    <div className={cx("cl-acct", collapsed && "cl-acct--collapsed")}>
      <button className="cl-acct__head" onClick={onToggle} aria-expanded={!collapsed} title={account.name ? `${account.name} · ${account.email}` : account.email}>
        <Avatar name={avatarName(account)} color={account.color} src={account.pictureUrl} size={18} />
        <span className="cl-acct__email">{account.email}</span>
        {status === "syncing" && <Spinner size={11} />}
        {status === "error" && <span className="cl-acct__err" title={account.lastError ?? "Sync failed"}><WarningCircle size={13} weight="fill" /></span>}
        <CaretDown size={11} className="cl-acct__caret" />
      </button>
      {status === "needs_reauth" && (
        <div className="cl-acct__reauth">
          <WarningCircle size={13} weight="fill" />
          <span>Access expired</span>
          <button className="cl-link" onClick={() => void startConnect(account.id)}>Reconnect</button>
        </div>
      )}
      {!collapsed && calendars.map((c) => <CalendarRow key={c.id} cal={c} />)}
      {!collapsed && !calendars.length && <div className="cl-empty">No calendars</div>}
    </div>
  );
}

function CalendarRow({ cal }: { cal: Calendar }) {
  const toggleCalendarVisible = useApp((s) => s.toggleCalendarVisible);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <>
    <div className={cx("cl-cal", !cal.visible && "cl-cal--off", menu && "cl-cal--menu")} onClick={() => void toggleCalendarVisible(cal.id)} title={cal.description ?? cal.name}>
      <ColorCheckbox checked={cal.visible} color={cal.color} onChange={() => void toggleCalendarVisible(cal.id)} title={cal.visible ? "Hide calendar" : "Show calendar"} />
      <span className="cl-cal__name">{cal.name}</span>
      <button
        ref={btn}
        className="cl-cal__more"
        aria-label={`Options for ${cal.name}`}
        onClick={(e) => { e.stopPropagation(); setMenu(menu ? null : rectToAnchor(e.currentTarget.getBoundingClientRect())); }}
      >
        <DotsThree size={16} weight="bold" />
      </button>
    </div>
    {menu && <CalendarMenu cal={cal} anchor={menu} onClose={() => setMenu(null)} ignoreRef={btn} />}
    </>
  );
}

function CalendarMenu({ cal, anchor, onClose, ignoreRef }: { cal: Calendar; anchor: Anchor; onClose: () => void; ignoreRef: RefObject<HTMLButtonElement | null> }) {
  const calendars = useApp((s) => s.calendars);
  const updateCalendar = useApp((s) => s.updateCalendar);
  const openSettings = useApp((s) => s.openSettings);
  const displayOnly = async () => {
    onClose();
    await Promise.all(calendars.filter((c) => c.visible !== (c.id === cal.id)).map((c) => updateCalendar(c.id, { visible: c.id === cal.id })));
  };
  const current = cal.color.toLowerCase();
  return (
    <Floating anchor={anchor} className="ui-menu cl-menu" style={{ width: 216 }} onClose={onClose} ignoreRef={ignoreRef}>
      <div>
        <div className="ui-menu__section cl-menu__title">{cal.name}</div>
        <button className="ui-menu__item" onClick={() => void displayOnly()}>
          <Eye size={15} /> <span>Display this only</span>
        </button>
        <div className="ui-menu__sep" />
        <div className="ui-menu__section">Color</div>
        <div className="cl-swatches">
          {CALENDAR_SWATCHES.map((sw) => {
            const on = sw.toLowerCase() === current;
            return (
              <button key={sw} className={cx("cl-swatch", on && "cl-swatch--on")} style={{ background: sw }} aria-label={`Color ${sw}`} aria-pressed={on}
                onClick={() => { void updateCalendar(cal.id, { color: sw }); onClose(); }}>
                {on && <Check size={11} weight="bold" />}
              </button>
            );
          })}
        </div>
        <div className="ui-menu__sep" />
        <button className="ui-menu__item" onClick={() => { onClose(); openSettings("calendars", cal.accountId); }}>
          <GearSix size={15} /> <span>Settings…</span>
        </button>
      </div>
    </Floating>
  );
}
