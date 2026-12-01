// Shared UI kit. Every feature uses these instead of re-styling controls.
import { CaretDown, Check } from "@phosphor-icons/react";
import {
  useEffect, useLayoutEffect, useRef, useState,
  type ButtonHTMLAttributes, type CSSProperties, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import "./ui.css";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
export { cx };

type BtnVariant = "primary" | "secondary" | "ghost" | "danger" | "tint";
export function Button({
  variant = "secondary", size, block, icon, kbd, className, children, ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: BtnVariant; size?: "lg" | "xl"; block?: boolean; icon?: ReactNode; kbd?: string;
}) {
  return (
    <button {...rest} className={cx("ui-btn", `ui-btn--${variant}`, size && `ui-btn--${size}`, block && "ui-btn--block", className)}>
      {icon}
      {children}
      {kbd && <span className="ui-kbd">{kbd}</span>}
    </button>
  );
}

export function IconButton({ active, className, children, ref, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean; ref?: React.Ref<HTMLButtonElement> }) {
  return <button ref={ref} {...rest} className={cx("ui-icon-btn", active && "ui-icon-btn--active", className)}>{children}</button>;
}

/** Colored calendar checkbox (design: filled square w/ white check, or outlined when off). */
export function ColorCheckbox({ checked, color, onChange, title }: { checked: boolean; color: string; onChange?: (v: boolean) => void; title?: string }) {
  return (
    <button
      type="button" role="checkbox" aria-checked={checked} title={title}
      className={cx("ui-check", !checked && "ui-check--off")}
      style={checked ? { background: color } : { border: `1.5px solid ${color}` }}
      onClick={(e) => { e.stopPropagation(); onChange?.(!checked); }}
    >
      {checked && <Check size={11} weight="bold" />}
    </button>
  );
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={cx("ui-toggle", on && "ui-toggle--on")} onClick={() => onChange(!on)} />;
}

export function Segmented<T extends string>({ options, value, onChange, accent }: {
  options: { value: T; label: ReactNode }[]; value: T; onChange: (v: T) => void; accent?: boolean;
}) {
  return (
    <div className={cx("ui-seg", accent && "ui-seg--accent")} role="tablist">
      {options.map((o) => (
        <button key={o.value} role="tab" aria-selected={o.value === value} className={cx("ui-seg__item", o.value === value && "ui-seg__item--on")} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Account avatar chip: picture if available, else initial on the account color. */
export function Avatar({ name, color, src, size = 18, ring }: { name: string; color: string; src?: string | null; size?: number; ring?: string }) {
  const [broken, setBroken] = useState(false);
  const initial = (name.trim()[0] ?? "?").toUpperCase();
  const style: CSSProperties = { width: size, height: size, background: color, fontSize: Math.round(size * 0.5), boxShadow: ring ? `0 0 0 2px ${ring}` : undefined };
  return (
    <span className="ui-avatar" style={style}>
      {src && !broken ? <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} /> : initial}
    </span>
  );
}

export const Kbd = ({ children }: { children: ReactNode }) => <span className="ui-kbd">{children}</span>;
export const Spinner = ({ size = 14 }: { size?: number }) => <span className="ui-spinner" style={{ width: size, height: size }} />;
export const Badge = ({ children, style }: { children: ReactNode; style?: CSSProperties }) => <span className="ui-badge" style={style}>{children}</span>;
export const SectionLabel = ({ children, style }: { children: ReactNode; style?: CSSProperties }) => <div className="ui-section-label" style={style}>{children}</div>;

export function TrafficLights() {
  // Real traffic lights are drawn by macOS (titleBarStyle Overlay); this placeholder only renders
  // outside Tauri (browser preview) so the layout matches the design.
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (inTauri) return <div style={{ width: 52, height: 12 }} />;
  return (
    <div className="traffic">
      <span style={{ background: "var(--traffic-red)" }} />
      <span style={{ background: "var(--traffic-yellow)" }} />
      <span style={{ background: "var(--traffic-green)" }} />
    </div>
  );
}

/** Close on outside click / Escape. */
export function useDismiss(ref: React.RefObject<HTMLElement | null>, onClose: () => void, enabled = true, ignore?: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!enabled) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || ignore?.current?.contains(t)) return;
      // Menus are portaled to <body>: a click inside a Menu opened FROM this layer isn't "outside".
      const inMenu = (t as Element).closest?.(".ui-menu");
      if (inMenu && inMenu !== ref.current) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    const id = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey);
    return () => { clearTimeout(id); document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [ref, onClose, enabled, ignore]);
}

export type Anchor = { x: number; y: number; w: number; h: number };
export const rectToAnchor = (r: DOMRect): Anchor => ({ x: r.left, y: r.top, w: r.width, h: r.height });

/**
 * Floating layer positioned next to an anchor rect, flipped/clamped to stay on screen.
 * placement "right" = to the right of the anchor (falls back to left); "below" = under it (falls back above).
 */
export function Floating({ anchor, placement = "below", gap = 6, className = "ui-popover", style, children, onClose, ignoreRef }: {
  anchor: Anchor; placement?: "below" | "right"; gap?: number; className?: string; style?: CSSProperties;
  children: ReactNode; onClose?: () => void; ignoreRef?: React.RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
    const { width, height } = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight, m = 8;
    let left: number, top: number;
    if (placement === "right") {
      left = anchor.x + anchor.w + gap;
      if (left + width > vw - m) left = anchor.x - gap - width;
      top = anchor.y + anchor.h / 2 - height / 2;
    } else {
      left = anchor.x;
      top = anchor.y + anchor.h + gap;
      if (top + height > vh - m) top = anchor.y - gap - height;
    }
    left = Math.max(m, Math.min(left, vw - width - m));
    top = Math.max(m, Math.min(top, vh - height - m));
    setPos((p) => (p && p.left === left && p.top === top ? p : { left, top }));
    };
    place();
    // Re-place when the layer grows/shrinks (e.g. "More options") or the window resizes.
    const ro = new ResizeObserver(place);
    ro.observe(el);
    window.addEventListener("resize", place);
    return () => { ro.disconnect(); window.removeEventListener("resize", place); };
  }, [anchor.x, anchor.y, anchor.w, anchor.h, placement, gap]);
  useDismiss(ref, () => onClose?.(), !!onClose, ignoreRef);
  return createPortal(
    <div ref={ref} className={className} style={{ ...style, left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}>
      {children}
    </div>,
    document.body,
  );
}

export interface MenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  hint?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onSelect?: () => void;
}
export type MenuEntry = MenuItem | { section: ReactNode; key: string } | { separator: true; key: string };

export function Menu({ anchor, entries, onClose, width }: { anchor: Anchor; entries: MenuEntry[]; onClose: () => void; width?: number }) {
  return (
    <Floating anchor={anchor} className="ui-menu" style={{ width }} onClose={onClose}>
      {entries.map((e) => {
        if ("separator" in e) return <div key={e.key} className="ui-menu__sep" />;
        if ("section" in e) return <div key={e.key} className="ui-menu__section">{e.section}</div>;
        return (
          <button key={e.key} disabled={e.disabled} className={cx("ui-menu__item", e.selected && "ui-menu__item--selected", e.danger && "ui-menu__item--danger")}
            onClick={() => { e.onSelect?.(); onClose(); }}>
            {e.icon}
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.label}</span>
            {e.hint}
            {e.selected && <Check size={14} weight="bold" color="var(--accent)" />}
          </button>
        );
      })}
    </Floating>
  );
}

/** Button that opens a Menu (select-like). */
export function SelectButton({ children, entries, width, style, className }: { children: ReactNode; entries: MenuEntry[]; width?: number; style?: CSSProperties; className?: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button ref={ref} type="button" className={cx("ui-select", className)} style={style} onClick={() => setOpen((v) => !v)}>
        {children}
        <CaretDown size={12} className="ui-select__caret" />
      </button>
      {open && ref.current && <Menu anchor={rectToAnchor(ref.current.getBoundingClientRect())} entries={entries} width={width} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Centered modal sheet over a scrim. */
export function Sheet({ width = 560, children, onClose, style }: { width?: number; children: ReactNode; onClose?: () => void; style?: CSSProperties }) {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="ui-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="ui-sheet" style={{ width, ...style }} role="dialog" aria-modal="true">{children}</div>
    </div>,
    document.body,
  );
}
