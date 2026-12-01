// Guest chips input: Enter / comma / Tab adds (validated), Backspace on empty removes the last chip.
import { X } from "@phosphor-icons/react";
import { useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { cx } from "../../components/ui";
import { initials, isEmail, personColor } from "../inspector/format";

export function GuestsInput({ value, onChange, autoFocus }: { value: string[]; onChange: (v: string[]) => void; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const add = (raw: string): boolean => {
    const parts = raw.split(/[,;\s]+/).map((s) => s.trim().replace(/^<|>$/g, "")).filter(Boolean);
    if (!parts.length) return true;
    const bad = parts.filter((p) => !isEmail(p));
    const good = parts.filter((p) => isEmail(p));
    const next = [...value];
    for (const g of good) if (!next.some((v) => v.toLowerCase() === g.toLowerCase())) next.push(g);
    if (next.length !== value.length) onChange(next);
    if (bad.length) {
      setError(`“${bad[0]}” isn't a valid email address`);
      setText(bad.join(", "));
      return false;
    }
    setError(null);
    setText("");
    return true;
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { if (text.trim()) add(text); return; } // composer saves
    if (e.key === "Enter" || e.key === "," || e.key === ";" || (e.key === "Tab" && text.trim())) {
      if (e.key === "Enter" && !text.trim()) return; // let Enter bubble (⌘↵ handled by the composer)
      e.preventDefault();
      e.stopPropagation();
      add(text);
    } else if (e.key === "Backspace" && !text && value.length) {
      e.preventDefault();
      onChange(value.slice(0, -1));
      setError(null);
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const t = e.clipboardData.getData("text");
    if (/[,;\s]/.test(t.trim())) { e.preventDefault(); add(text + t); }
  };

  return (
    <div className="cmp-guests">
      <div className={cx("cmp-guests__box", error && "cmp-guests__box--error")}>
        {value.map((g) => (
          <span key={g} className="cmp-chip" title={g}>
            <span className="cmp-chip__av" style={{ background: personColor(g) }}>{initials({ name: null, email: g })}</span>
            <span className="cmp-chip__txt">{g}</span>
            <button type="button" className="cmp-chip__x" aria-label={`Remove ${g}`} onClick={() => onChange(value.filter((v) => v !== g))}><X size={10} weight="bold" /></button>
          </span>
        ))}
        <input
          className="cmp-guests__input"
          value={text}
          autoFocus={autoFocus}
          placeholder={value.length ? "" : "Add guests by email"}
          onChange={(e) => { setText(e.target.value); if (error) setError(null); }}
          onKeyDown={onKey}
          onPaste={onPaste}
          onBlur={() => { if (text.trim()) add(text); }}
          spellCheck={false}
          autoComplete="off"
          aria-label="Add guests"
        />
      </div>
      {error && <div className="cmp-guests__err">{error}</div>}
    </div>
  );
}
