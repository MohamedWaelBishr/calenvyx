// Left sidebar (264px): window controls row, brand, New event, mini month, calendars, add-account card.
import { CalendarDots, Flask, GoogleLogo, Plus, SidebarSimple, X } from "@phosphor-icons/react";
import { Button, IconButton, TrafficLights } from "../../components/ui";
import { useApp } from "../../store/app";
import { CalendarList } from "./CalendarList";
import { MiniMonth } from "./MiniMonth";
import "./Sidebar.css";

export function Sidebar() {
  const demo = useApp((s) => s.demo);
  const { toggleSidebar, openComposer, startConnect, disableDemo } = useApp.getState();
  return (
    <aside className="sb">
      <div className="sb__top" data-tauri-drag-region>
        <TrafficLights />
        <IconButton className="sb__toggle" title="Hide sidebar" aria-label="Hide sidebar" onClick={toggleSidebar}><SidebarSimple size={16} /></IconButton>
      </div>
      <div className="sb__brand" data-tauri-drag-region>
        <span className="sb__logo"><CalendarDots size={16} weight="regular" /></span>
        <span className="sb__name">Calenvyx</span>
      </div>
      <Button variant="primary" size="lg" block className="sb__new" icon={<Plus size={15} weight="bold" />} kbd="⌘N" onClick={() => openComposer({})}>
        New event
      </Button>
      <div className="sb__scroll">
        <MiniMonth />
        <div className="sb__divider" />
        <CalendarList />
      </div>
      <div className="sb__foot">
        {demo && (
          <div className="sb-demo">
            <Flask size={13} weight="fill" />
            <span className="sb-demo__text">
              Demo data · <button className="cl-link" onClick={() => void disableDemo()} title="Exit demo mode and sign in with Google">Connect your Google account</button>
            </span>
            <button className="sb-demo__exit" onClick={() => void disableDemo()} title="Exit demo mode" aria-label="Exit demo mode"><X size={11} weight="bold" /></button>
          </div>
        )}
        <button className="sb-add" onClick={() => void startConnect()}>
          <span className="sb-add__g"><GoogleLogo size={13} weight="bold" /></span>
          <span className="sb-add__text">
            <span className="sb-add__title">Add Google account</span>
            <span className="sb-add__sub">Connect another calendar</span>
          </span>
        </button>
      </div>
    </aside>
  );
}
