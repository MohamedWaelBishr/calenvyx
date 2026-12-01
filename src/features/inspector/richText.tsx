// Google event descriptions may contain HTML. We never inject it: tags are converted to plain text
// (block tags → newlines, <a> → link segments) and bare http(s) URLs are autolinked.
import { Fragment, type ReactNode } from "react";

export interface Segment { text: string; href?: string }

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™",
  euro: "€", pound: "£", yen: "¥", cent: "¢", deg: "°", times: "×", divide: "÷", laquo: "«", raquo: "»",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED[code.toLowerCase()] ?? m;
  });
}

const safeHref = (h: string) => (/^(https?:|mailto:)/i.test(h.trim()) ? h.trim() : undefined);

/** HTML-ish description → segments (text and links). Exported for tests / reuse. */
export function descriptionToSegments(raw: string): Segment[] {
  let html = raw.replace(/\r\n?/g, "\n");
  const looksHtml = /<\/?[a-z][^>]*>/i.test(html);
  if (looksHtml) {
    html = html
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\n/g, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|ul|ol|blockquote|tr)>/gi, "\n")
      .replace(/<(p|div|h[1-6]|blockquote|tr)(\s[^>]*)?>/gi, "\n")
      .replace(/<li(\s[^>]*)?>/gi, "\n• ")
      .replace(/<\/li>/gi, "");
  }
  // split out anchors before stripping the rest
  const out: Segment[] = [];
  const re = /<a\s[^>]*?href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  const pushText = (t: string) => { if (t) out.push(...autolink(decodeEntities(t.replace(/<[^>]*>/g, "")))); };
  if (looksHtml) {
    while ((m = re.exec(html))) {
      pushText(html.slice(last, m.index));
      const href = safeHref(decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
      const label = decodeEntities(m[5].replace(/<[^>]*>/g, "")).trim();
      if (href) out.push({ text: label || href, href });
      else if (label) out.push({ text: label });
      last = re.lastIndex;
    }
    pushText(html.slice(last));
  } else {
    out.push(...autolink(decodeEntities(html)));
  }
  // normalize whitespace: collapse 3+ newlines, trim spaces around newlines, trim ends
  const merged: Segment[] = [];
  for (const s of out) {
    const prev = merged[merged.length - 1];
    if (!s.href && prev && !prev.href) prev.text += s.text;
    else merged.push({ ...s });
  }
  for (const s of merged) if (!s.href) s.text = s.text.replace(/[ \t ]*\n[ \t ]*/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ");
  if (merged[0] && !merged[0].href) merged[0].text = merged[0].text.replace(/^\s+/, "");
  const lastSeg = merged[merged.length - 1];
  if (lastSeg && !lastSeg.href) lastSeg.text = lastSeg.text.replace(/\s+$/, "");
  return merged.filter((s) => s.text.length > 0);
}

function autolink(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /\bhttps?:\/\/[^\s<>"']+/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let url = m[0];
    // trailing punctuation is almost never part of the URL
    for (;;) {
      const last = url[url.length - 1];
      if (".,;:!?]'\"".includes(last)) { url = url.slice(0, -1); continue; }
      // keep ")" only while it balances a "(" inside the URL (e.g. wiki links)
      if (last === ")" && (url.match(/\)/g)?.length ?? 0) > (url.match(/\(/g)?.length ?? 0)) { url = url.slice(0, -1); continue; }
      break;
    }
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: url, href: url });
    last = m.index + url.length;
    re.lastIndex = last;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export function RichDescription({ text, onOpen, className }: { text: string; onOpen: (url: string) => void; className?: string }) {
  const segs = descriptionToSegments(text);
  const nodes: ReactNode[] = segs.map((s, i) =>
    s.href ? (
      <a key={i} href={s.href} className="insp-link" onClick={(e) => { e.preventDefault(); onOpen(s.href!); }} title={s.href}>
        {s.text}
      </a>
    ) : (
      <Fragment key={i}>{s.text}</Fragment>
    ),
  );
  return <div className={className}>{nodes}</div>;
}
