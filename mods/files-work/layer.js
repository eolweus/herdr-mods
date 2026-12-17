import { div } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { readTextFile, shared } from "herdr";

// What herdr-chat calls this computer (~/.config/herdr-chat/machine, else its host name).
const localName = () => shared("herdr-chat.machine") ?? "local";

// A docmark layer: highlights an agent made in this file, kept in a JSON file the docmark MCP server
// rewrites whole (see docmark/README.md in this repo). Read from the file's machine; the viewer's tab polls it.
const PALETTE = ["ansi3", "ansi4", "ansi2", "ansi5", "ansi6", "ansi1"];
const FOLD = { ø: "o", æ: "ae", œ: "oe", ß: "ss", đ: "d", ł: "l", þ: "th", ð: "d" };
const sig = (s) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[øæœßđłþð]/g, (c) => FOLD[c]).replace(/[^\p{L}\p{N}]/gu, "");
const LIST = /^ {0,3}([-*+]|\d+[.)])\s/;

export const tint = (t, h, alpha) => {
  const c = t[PALETTE[h.color % PALETTE.length]] ?? t.accent;
  return /^#[0-9a-f]{6}$/i.test(c ?? "") ? `${c}${alpha}` : "#e5c07b66";
};

// Top-level Markdown blocks, so each can be its own TextView that a scroll handle can reveal.
// Lists stay whole and fenced code is never split.
export function splitBlocks(md) {
  const out = [];
  let pos = 0, start = null, end = 0, blank = false, list = false, fence = null;
  for (const line of md.split("\n")) {
    const at = pos;
    pos += line.length + 1;
    if (fence) {
      if (line.trim().startsWith(fence) && /^\s*([`~])\1{2,}\s*$/.test(line)) fence = null;
      end = at + line.length;
      continue;
    }
    if (!line.trim()) { blank = true; continue; }
    if (start === null) { start = at; list = LIST.test(line); }
    else if (blank && !/^\s/.test(line) && !(list && LIST.test(line))) {
      out.push({ start, end });
      start = at;
      list = LIST.test(line);
    }
    blank = false;
    end = at + line.length;
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (f) fence = f[1];
  }
  if (start !== null) out.push({ start, end });
  return out;
}

export class Layer {
  constructor(file, chat, machine, focus) {
    this.file = file;
    this.chat = chat ?? null;
    this.machine = machine ?? null;
    this.focus = focus ?? null;
    this.order = "doc";
    this.list = [];
    this.at = 0;
    this.raw = null;
  }

  async poll(cx) {
    if (this.reading) return;
    this.reading = true;
    try {
      const raw = await readTextFile(this.file, { on: this.machine }).catch(() => null);
      if (raw && raw !== this.raw) {
        this.raw = raw;
        this.take(JSON.parse(raw));
        cx.notify();
      }
    } catch {
    } finally {
      this.reading = false;
    }
  }

  take(layer) {
    const keep = this.current()?.id;
    const calls = [];
    this.type = layer.type;
    this.list = (layer.highlights ?? []).filter((h) => !this.chat || h.chat === this.chat).map((h) => {
      if (!calls.includes(h.call)) calls.push(h.call);
      return { ...h, color: calls.indexOf(h.call) };
    });
    this.sort();
    const want = this.focus ?? keep;
    this.focus = null;
    const i = want ? this.list.findIndex((h) => h.id === want) : -1;
    this.at = i >= 0 ? i : Math.min(this.at, Math.max(0, this.list.length - 1));
    this.jump = Boolean(want && i >= 0) || this.jump;
  }

  sort() {
    const pos = (h) => (h.page ? h.page * 10 + (h.rects?.[0]?.y ?? 0) : h.start ?? 0);
    this.list.sort(this.order === "doc" ? (a, b) => pos(a) - pos(b) : (a, b) => a.at - b.at || a.n - b.n);
  }

  toggleOrder() {
    const id = this.current()?.id;
    this.order = this.order === "doc" ? "answer" : "doc";
    this.sort();
    this.at = Math.max(0, this.list.findIndex((h) => h.id === id));
  }

  current() {
    return this.list[this.at] ?? null;
  }

  select(id) {
    const i = this.list.findIndex((h) => h.id === id);
    if (i < 0) return (this.focus = id), false;
    this.at = i;
    this.jump = true;
    return true;
  }

  step(d) {
    if (!this.list.length) return;
    this.at = (this.at + d + this.list.length) % this.list.length;
    this.jump = true;
  }

  // Offsets are from when the highlight was made; if the file changed since, look for the quote again.
  check(text) {
    if (this.checked === text + this.raw) return;
    this.checked = text + this.raw;
    for (const h of this.list) {
      if (h.start == null) continue;
      const q = sig(h.quote);
      h.stale = false;
      if (sig(text.slice(h.start, h.end)).includes(q.slice(0, 12))) continue;
      const at = text.indexOf(h.quote.trim());
      if (at >= 0) { h.start = at; h.end = at + h.quote.trim().length; }
      else h.stale = true;
    }
  }
}

// The current highlight's number, label and note, under the viewer's header.
export function strip(layer, t, onClick, actions = []) {
  const h = layer.current();
  if (!h) return null;
  const quote = h.quote.replace(/\s+/g, " ").trim();
  return h_flex().id("docmark-strip").flex_none().px(12).py(7).gap(8).items_start().border_b(1).border_color(t.border).bg(t.chrome)
    .cursor_pointer().on_click(onClick)
    .child(badge(h, t, true))
    .child(v_flex().flex_1().min_w(0).gap(2)
      .child(h_flex().gap(6).items_center().text_size(12.5)
        .when(Boolean(h.kind), (el) => el.child(div().flex_none().text_size(11).px(5).rounded(4).bg(tint(t, h, "33")).text_color(t.foreground).child(h.kind)))
        .child(div().flex_1().min_w(0).text_color(t.foreground).child(h.note ?? "")))
      .child(div().text_size(11.5).text_color(t.dim).truncate().child(`“${quote.length > 160 ? quote.slice(0, 159) + "…" : quote}”${h.approx ? " · placed approximately" : ""}${h.stale ? " · no longer in the file" : ""}`)))
    .child(h_flex().flex_none().gap(4).children(actions));
}

export function badge(h, t, on) {
  return div().flex_none().min_w(18).h(18).px(4).flex().items_center().justify_center().rounded(9).text_size(10.5).font_semibold()
    .bg(tint(t, h, on ? "ff" : "99")).text_color(t.background).child(String(h.n));
}

// A pasted doc reference (tab.js docRef) reads as a link by the file's name; offsets shift, so only where nothing is highlighted.
const DOC_REF = /Herdr doc "((?:[^"\\]|\\.)*)" \(([^)]*)\)(?:\. Read it with: \S*herdr-ref doc (\S+)|, read with \S*herdr-ref ([\w.-]+)\/doc:(\S+))/g;
const linkDocRefs = (md) => md.replace(DOC_REF, (_m, name, where, old, machine, path) => docLink(name, where, old ?? `${machine}:${path}`));
const docLink = (name, where, target) =>
  `[${name.replace(/\\(.)/g, "$1").replace(/[[\]]/g, "\\$&")}](herdr-doc:${encodeURIComponent(target)} "${where.replace(/"/g, "'")}")`;

// Obsidian's [[note]], [[note#heading]] and [[note|label]], found by name when clicked (preview.js wikiTarget).
const WIKI = /(?<!!)\[\[([^\[\]|#\n]+)(#[^\[\]|\n]*)?(?:\|([^\[\]\n]+))?\]\]/g;
const linkWiki = (md) => md.replace(WIKI, (_m, name, heading, label) =>
  `[${(label ?? name).replace(/[[\]]/g, "\\$&")}](herdr-wiki:${encodeURIComponent(name.trim())}${heading ? `#${encodeURIComponent(heading.slice(1))}` : ""})`);

// Doc references and wikilinks as Markdown links, for a block with nothing highlighted.
export const linkify = (md) => linkWiki(linkDocRefs(md));

export function parseDocLink(url) {
  if (!url.startsWith("herdr-doc:")) return null;
  const m = decodeURIComponent(url.slice(10)).match(/^([^:]+):(.*?)(?::(\d+))?$/);
  return m && { path: decodeURIComponent(m[2]), on: [localName(), "local"].includes(m[1]) ? null : m[1], line: m[3] ? Number(m[3]) : null };
}

// Rendered Markdown as one TextView per block, with highlights painted and notes after the block they end in.
export function markdownBody(id, text, layer, t, scroll, select, onSelect, onLink = null) {
  layer.check(text);
  const blocks = (layer.blocksFor === text ? layer.blocks : (layer.blocks = splitBlocks(text), layer.blocksFor = text, layer.blocks));
  const cur = layer.current();
  const live = layer.list.filter((h) => h.start != null && !h.stale);
  const children = [];
  layer.childOf = {};
  blocks.forEach((b, i) => {
    const mine = live.filter((h) => h.start < b.end && h.end > b.start);
    layer.childOf[i] = children.length;
    for (const h of mine) if (h.start >= b.start) h.block = i;
    const view = mine.reduce((el, h) => el.highlight_range(Math.max(h.start, b.start) - b.start, Math.min(h.end, b.end) - b.start, tint(t, h, h === cur ? "88" : "3a")),
      TextView.markdown(`${id}:${i}:${b.start}`, mine.length ? text.slice(b.start, b.end) : linkify(text.slice(b.start, b.end))).selectable(true).text_size(14).w_full()
        .on_selection_change((sel, cx) => onSelect(sel, b.start, cx)).map((el) => (onLink ? el.on_link_click(onLink) : el)));
    children.push(div().w_full().max_w(760).pb(12).child(view));
    const notes = mine.filter((h) => h.end <= b.end && h.note);
    if (notes.length) children.push(v_flex().w_full().max_w(760).pb(12).gap(4).children(notes.map((h) =>
      h_flex().id(`note-${h.id}`).gap(8).items_start().px(10).py(5).rounded(6).cursor_pointer().text_size(12)
        .bg(t.chrome).border_l_2().border_color(tint(t, h, h === cur ? "ff" : "88")).text_color(h === cur ? t.foreground : t.muted)
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => select(h.id, cx))
        .child(badge(h, t, h === cur)).child(div().flex_1().min_w(0).child(h.note)))));
  });
  if (layer.jump && cur?.block != null) {
    layer.jump = false;
    layer.pending = { child: layer.childOf[cur.block], tries: 4 };
  }
  // Repeated over a few frames, as a request made while hidden or mid-layout is dropped.
  if (layer.pending && --layer.pending.tries >= 0) scroll.scroll_to_item(layer.pending.child);
  else layer.pending = null;
  return v_flex().id("markdown").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(scroll).items_center().px(24).py(20).children(children);
}

// Boxes over a PDF page image, as fractions of the page.
export function pdfMarks(layer, page, w, h, t, select) {
  const cur = layer?.current();
  return (layer?.list ?? []).flatMap((hl) => (hl.rects ?? []).filter((r) => r.page === page).map((r, i) =>
    div().id(`mark-${hl.id}-${i}`).absolute().left(r.x * w - 2).top(r.y * h - 1.5).w(r.w * w + 4).h(r.h * h + 3).rounded(2).cursor_pointer()
      .bg(tint(t, hl, hl === cur ? "55" : "30")).when(hl === cur, (el) => el.border_1().border_color(tint(t, hl, "ff")))
      .tooltip(hl.note ?? hl.quote).on_click((_e, cx) => select(hl.id, cx))));
}

// Where a PDF highlight sits in the scroll area, from the page sizes the viewer draws.
export function pdfY(pages, w, hl, pad = 14, gap = 10) {
  const r = hl.rects?.[0];
  if (!r || r.page > pages.length) return null;
  let y = pad;
  for (let i = 0; i < r.page - 1; i++) y += w * pages[i].aspect + gap;
  return y + r.y * w * pages[r.page - 1].aspect;
}
