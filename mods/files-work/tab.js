import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { focused, machines, nextCommand, notify, openOverlay, panes, pickFiles, run, setShared, shared, spaces, theme, window } from "herdr";
import { Preview } from "./preview.js";
import { PdfFind } from "./find.js";
import { strip } from "./layer.js";

// What herdr-chat calls this computer (~/.config/herdr-chat/machine, else its host name).
const localName = () => shared("herdr-chat.machine") ?? "local";

// What another chat runs to read a doc; herdr-chat turns the pasted line into a pill.
const READER = "herdr-ref";
export function docRef(path, machine, line) {
  const m = machine ?? localName(), name = path.split("/").pop().replace(/["\\]/g, "\\$&");
  const where = path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
  return `Herdr doc "${name}" (${m} · ${where}${line ? `, line ${line}` : ""}). Read it with: ${READER} doc ${m}:${path.replace(/[% ]/g, encodeURIComponent)}${line ? `:${line}` : ""}`;
}

const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const claimed = (globalThis[Symbol.for("files-work.panes")] ??= new Set());
const same = (a, b) => a.path === b.path && (a.on ?? null) === (b.on ?? null);

// Other mods open a file in a viewer by appending { path, machine, line, pane, at, id } to the shared "files-work:open";
// with { layer, chat, highlight } it also shows a docmark layer's highlights (chat's only, when given) and goes to `highlight`.
// a live viewer keeps its tabs under "files-work:files:<pane>", and the last one focused is "files-work:last".
const QUEUE = "files-work:open";
// herdr-chat takes { pane, kind: "quote" | "reveal", … } for its pane off "herdr-chat:docs" (herdr-chat mod/docmark.js).
const DOCS = "herdr-chat:docs";

// Sends a file to the viewer focused last; false when none is open.
export function openInViewer(file) {
  const pane = shared("files-work:last");
  if (!pane || !panes().some((x) => x.pane === pane) || !shared(`files-work:files:${pane}`)) return false;
  const queue = (shared(QUEUE) ?? []).filter((q) => Date.now() - (q.at ?? 0) < 60000);
  setShared(QUEUE, [...queue, { ...file, pane, at: Date.now(), id: Math.random().toString(36).slice(2) }]);
  return true;
}

export class FileTab {
  constructor(p, cx) {
    this.cx = cx;
    this.handle = cx.focus_handle();
    this.files = [];
    this.at = 0;
    this.done = new Set();
    this.add({ path: p.path, on: p.machine ?? null, line: p.line ?? null, layer: p.layer, chat: p.chat, highlight: p.highlight });
    // A mod pane isn't told its id; a new tab is focused, so the focused unclaimed files-work pane is this one.
    cx.timer.every(300, (cx) => {
      if (Date.now() < (this.claimUntil ?? 0)) this.claim();
      const cur = this.current();
      if (cur?.preview.pending || cur?.preview.layer?.pending) cx.notify();
      // Focusing the editor scrolls the selected line into view.
      if (cur?.preview.jump && cur.preview.code) { cur.preview.jump = false; cur.preview.code.focus(); }
      if (Date.now() - (this.polled ?? 0) > 1500) {
        this.polled = Date.now();
        for (const x of this.files) x.preview.layer?.poll(cx);
        if (cur && window()?.active !== false) this.refresh(cur, cx);
      }
      this.takePicked(cx);
      if (this.pane && panes().some((x) => x.pane === this.pane)) return this.take(cx);
      const f = panes().find((x) => x.focused && x.mod === "files-work" && !claimed.has(x.pane)) ?? this.reloaded();
      if (!f) return;
      claimed.add((this.pane = f.pane));
      // A reload starts from props; the tabs it had are kept under its pane.
      const kept = shared(`files-work:files:${f.pane}`);
      if (kept?.files?.length) {
        for (const k of kept.files) this.add(k, false);
        this.at = Math.min(kept.at ?? 0, this.files.length - 1);
        cx.notify();
      }
      this.saved();
    });
    cx.spawn(async () => {
      for (;;) {
        const c = await nextCommand();
        // Herdr sends "focus" for pane.go before it hands over the keyboard, so the claim is repeated for a moment.
        if (c === "focus" && this.pane) { this.claimUntil = Date.now() + 1000; this.claim(); continue; }
        if (!this.pane || focused()?.pane !== this.pane) continue;
        if (c === "nvim") this.nvim();
        else if (c === "find") this.find();
        else if (c === "next-ref" || c === "prev-ref") this.step(c === "next-ref" ? 1 : -1, this.cx);
        else if (c === "quote-ref") this.quoteHighlight(this.current()?.preview, this.cx);
        else if (c === "show-ref") this.revealHighlight(this.current()?.preview);
      }
    });
  }

  claim() {
    if (this.current()?.preview.kind === "text" || this.handle.is_focused()) return;
    if (panes().find((x) => x.pane === this.pane)?.tab === focused()?.tab) this.handle.focus();
  }

  current() {
    return this.files[this.at] ?? null;
  }

  find() {
    const p = this.current()?.preview;
    if (p?.kind !== "pdf") return;
    p.finder ??= new PdfFind(p, this.cx);
    p.finder.show(this.cx);
  }

  // Focusing a pane shows its tab, so only panes in the tab on screen take focus.
  focusIfShown(pane) {
    const tab = panes().find((x) => x.pane === pane)?.tab;
    if (tab && tab === focused()?.tab) run("pane.focus", { pane });
  }

  // After a reload, a viewer that isn't focused can still know its pane: the one unclaimed viewer whose kept tabs hold the file it started with.
  reloaded() {
    const first = this.files[0];
    if (!first) return null;
    const mine = panes().filter((x) => x.mod === "files-work" && !claimed.has(x.pane) && (shared(`files-work:files:${x.pane}`)?.files ?? []).some((k) => same(k, first)));
    return mine.length === 1 ? mine[0] : null;
  }

  // Opens `f`, or goes to its tab when it's already open.
  add(f, show = true) {
    const file = { path: f.path, on: f.on ?? null, line: f.line ?? null, layer: f.layer ?? null, chat: f.chat ?? null };
    const mark = file.layer ? { layer: file.layer, chat: file.chat, highlight: f.highlight ?? null } : null;
    const i = this.files.findIndex((x) => same(x, file));
    if (i >= 0) {
      if (file.line && file.line !== this.files[i].line) {
        this.files[i].preview.release();
        this.files[i] = { ...file, preview: new Preview(file.path, file.on, this.cx, file.line, mark ?? this.files[i].preview.layerProps?.()) };
      } else if (mark) {
        if (show) this.at = i;
        try {
          this.files[i].preview.mark(mark, this.cx);
          Object.assign(this.files[i], { layer: file.layer, chat: file.chat });
        } catch (e) {
          notify({ title: "Couldn't show the highlights", body: String(e?.message ?? e), level: "error" });
        }
      }
      if (show) this.at = i;
      return this.wire(this.files[i].preview, f.anchor);
    }
    this.files.push({ ...file, preview: new Preview(file.path, file.on, this.cx, file.line, mark) });
    if (show) this.at = this.files.length - 1;
    this.wire(this.files.at(-1).preview, f.anchor);
  }

  // The shown file reloads when it changes on disk. Text reloads in place; images and PDFs get a fresh preview,
  // as image() caches by path, and a PDF goes back to where it was scrolled.
  async refresh(f, cx, force = false) {
    if (this.checking) return;
    this.checking = true;
    try {
      const p = f.preview;
      if (!(await p.changed()) && !force || p !== f.preview) return;
      if (p.kind === "text" || p.kind === "other") {
        p.kind = "text";
        await p.loadText().catch((e) => { p.error = String(e?.message ?? e); });
        return cx.notify();
      }
      const next = new Preview(f.path, f.on, this.cx, f.line, p.layerProps?.());
      next.zoom = p.zoom;
      next.mtime = p.mtime;
      if (p.kind === "pdf" && p.scroll) next.pending = { y: p.scroll.offset().y + p.scroll.viewport_size().height / 3, tries: 40 };
      this.wire(next);
      f.preview = next;
      p.release();
      cx.notify();
    } finally {
      this.checking = false;
    }
  }

  // A link in a Markdown preview opens its file as another tab here.
  wire(preview, anchor) {
    preview.onOpen = (f) => { this.add(f); this.saved(); this.cx.notify(); };
    if (anchor) preview.anchor = anchor;
  }

  take(cx) {
    if (focused()?.pane === this.pane && shared("files-work:last") !== this.pane) setShared("files-work:last", this.pane);
    const mine = (shared(QUEUE) ?? []).filter((q) => q.pane === this.pane && !this.done.has(q.id));
    if (!mine.length) return;
    for (const q of mine) {
      this.done.add(q.id);
      this.add({ path: q.path, on: q.machine ?? null, line: q.line ?? null, layer: q.layer, chat: q.chat, highlight: q.highlight, anchor: q.anchor });
    }
    setShared(QUEUE, (shared(QUEUE) ?? []).filter((q) => !this.done.has(q.id) && Date.now() - (q.at ?? 0) < 60000));
    this.saved();
    if (mine.some((q) => q.focus !== false)) this.focusIfShown(this.pane);
    cx.notify();
  }

  saved() {
    if (!this.pane) return;
    setShared(`files-work:files:${this.pane}`, { files: this.files.map(({ path, on, line, layer, chat }) => ({ path, on, line, layer, chat })), at: this.at });
    const name = this.current()?.path.split("/").pop();
    if (name && panes().find((x) => x.pane === this.pane)?.name !== name) run("pane.rename", { pane: this.pane, name });
  }

  // The chat a layer's highlights came from, else a chat in this tab.
  chatPane(p) {
    const all = panes(), chats = shared("herdr-chat:chats") ?? {}, info = (x) => x.mod === "herdr-chat" && chats[x.pane];
    const want = p?.layer?.chat;
    const mine = want && all.find((x) => info(x)?.key === want);
    if (mine) return mine.pane;
    const tab = this.me()?.tab;
    return all.find((x) => x.tab === tab && info(x))?.pane ?? null;
  }

  toChat(msg, p) {
    const pane = this.chatPane(p);
    if (!pane) return null;
    const queue = (shared(DOCS) ?? []).filter((q) => Date.now() - (q.at ?? 0) < 60000);
    setShared(DOCS, [...queue, { ...msg, pane, at: Date.now(), id: Math.random().toString(36).slice(2) }]);
    return pane;
  }

  quote(text, where, cx) {
    const f = this.current();
    this.sel = null;
    const pane = this.toChat({ kind: "quote", text, path: f.path, machine: f.on, ...where }, f.preview);
    if (pane) this.focusIfShown(pane);
    else notify({ title: "No chat to quote into", body: "Open a Claude chat in this tab first.", level: "info" });
    cx.notify();
  }

  // Like a chat reply: a settled selection shows a bar; it outlives the selection briefly so it can be pressed.
  selected(p, sel, cx) {
    if (sel?.position) {
      const line = sel.start != null && p.text !== undefined ? p.text.slice(0, sel.start).split("\n").length : null;
      this.sel = { text: sel.text, line, x: sel.position.x - (this.origin?.x ?? 0), y: sel.position.y - (this.origin?.y ?? 0) };
    } else if (this.sel && !this.sel.pressed) {
      const s = this.sel;
      return cx.timer.after(350, (cx) => { if (this.sel === s && !s.pressed) { this.sel = null; cx.notify(); } });
    } else return;
    cx.notify();
  }

  selectionBar(t) {
    const s = this.sel;
    const left = Math.max(8, Math.min(s.x - 60, (this.width ?? 400) - 160));
    return h_flex().id("doc-selection-bar").absolute().left(left).top(s.y + 10).p(3).gap(2).rounded(8).border_1().border_color(t.border).bg(t.surface).shadow_lg()
      .on_mouse_down("left", (_e, cx) => { s.pressed = true; cx.stop_propagation(); })
      .on_mouse_down_out((_e, cx) => { if (this.sel === s && s.pressed) { this.sel = null; cx.notify(); } })
      .when(Boolean(this.chatPane(this.current()?.preview)), (el) => el.child(this.barButton("doc-sel-quote", "Quote in chat", "Quote this in the chat's next message, with a reply of its own", t,
        (cx) => this.quote(s.text, { line: s.line }, cx))))
      .child(this.barButton("doc-sel-ref", "Copy reference", "Copy a reference to this spot that a chat can read; it pastes as a pill", t, (cx) => this.copyRef(s.line, cx)));
  }

  barButton(id, label, tip, t, fn) {
    return div().id(id).px(9).py(4).rounded(6).cursor_pointer().text_size(12).text_color(t.foreground)
      .hover((st) => st.bg(t.hover)).tooltip(tip).on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }).child(label);
  }

  copyRef(line, cx) {
    const f = this.current();
    this.sel = null;
    this.menu = null;
    if (f) cx.write_to_clipboard(docRef(f.path, f.on, line));
    notify({ title: "Reference copied", body: f ? `${f.path.split("/").pop()}${line ? `:${line}` : ""}` : "", level: "success" });
    cx.notify();
  }

  // Right-click anywhere in the doc: a reference to it, at the selection's line when there is one.
  docMenu(t) {
    const m = this.menu;
    const left = Math.max(8, Math.min(m.x, (this.width ?? 400) - 150));
    return h_flex().id("doc-menu").absolute().left(left).top(m.y).p(3).rounded(8).border_1().border_color(t.border).bg(t.surface).shadow_lg()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => { if (this.menu === m) { this.menu = null; cx.notify(); } })
      .child(this.barButton("doc-menu-ref", "Copy reference", "Copy a reference to this doc that a chat can read; it pastes as a pill", t, (cx) => this.copyRef(m.line, cx)));
  }

  quoteHighlight(p, cx) {
    const h = p?.layer?.current();
    if (!h) return;
    const line = h.start != null && p.text !== undefined ? p.text.slice(0, h.start).split("\n").length : null;
    this.quote(h.quote, h.page ? { page: h.page } : { line }, cx);
  }

  revealHighlight(p) {
    const h = p?.layer?.current();
    if (h) this.toChat({ kind: "reveal", highlight: h.id }, p);
  }

  step(d, cx) {
    this.current()?.preview.layer?.step(d);
    cx.notify();
  }

  select(i, cx) {
    this.at = i;
    this.saved();
    cx.notify();
  }

  closeFile(i, cx) {
    const [gone] = this.files.splice(i, 1);
    gone.preview.release();
    if (!this.files.length) {
      if (this.pane) setShared(`files-work:files:${this.pane}`, null);
      return void run("pane.close", { pane: this.pane });
    }
    if (this.at > i || this.at === this.files.length) this.at -= 1;
    this.saved();
    cx.notify();
  }

  // + asks which machine when there's more than this one; another machine's files come from folder-picker's browser.
  plus(cx) {
    const others = machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name);
    if (!others.length) return this.pick(cx);
    this.choosing = !this.choosing;
    cx.notify();
  }

  pickOn(machine, cx) {
    this.choosing = false;
    if (!machine) return this.pick(cx);
    const cur = this.current();
    const folder = cur && cur.on === machine ? cur.path.slice(0, cur.path.lastIndexOf("/")) : null;
    this.picking = { id: `files-work:${Math.random().toString(36).slice(2)}`, at: Date.now() };
    openOverlay({ mod: "folder-picker", kind: "dialog", width: 540, height: 500, props: { view: "browse", files: true, id: this.picking.id, machine, folder } });
    cx.notify();
  }

  takePicked(cx) {
    const r = shared("folder-picker.result");
    if (!this.picking || r?.id !== this.picking.id || !r.file) return;
    this.picking = null;
    this.add({ path: r.file, on: r.machine ?? null });
    this.saved();
    cx.notify();
  }

  async pick(cx) {
    const paths = await pickFiles({ multiple: true }).catch((e) => (notify({ title: "Couldn't open the file picker", body: String(e?.message ?? e), level: "error" }), null));
    if (!paths?.length) return;
    for (const path of paths) this.add({ path, on: null });
    this.saved();
    cx.notify();
  }

  me() {
    return panes().find((x) => x.pane === (this.pane ?? focused()?.pane) && x.mod === "files-work") ?? null;
  }

  nvim() {
    const me = this.me(), f = this.current();
    if (!me || !f) return;
    const space = spaces().find((s) => s.tabs.some((t) => t.id === me.tab));
    const there = space?.machine ?? null;
    let argv;
    if (there === f.on) argv = ["sh", "-c", 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; cd "$1" 2>/dev/null; shift; exec "${EDITOR:-nvim}" "$@"', "sh", f.path.replace(/\/[^/]*$/, "") || "/", ...(f.line ? [`+${f.line}`] : []), f.path];
    else if (f.on && !there) argv = ["ssh", "-t", f.on, `cd ${quote(f.path.replace(/\/[^/]*$/, "") || "/")} 2>/dev/null; exec "\${EDITOR:-nvim}" ${f.line ? `+${f.line} ` : ""}${quote(f.path)}`];
    else return notify({ title: "Can't open nvim here", body: `This tab is on ${there}, the file on ${f.on ?? "this computer"}`, level: "error" });
    // With other files open, nvim goes beside the viewer and only this file leaves it.
    if (this.files.length > 1) {
      run("pane.split", { pane: me.pane, direction: "right", argv });
      return this.closeFile(this.at, this.cx);
    }
    const mine = panes().filter((x) => x.tab === me.tab);
    if (mine.length === 1) {
      run("pane.split", { pane: me.pane, direction: "right", argv });
      run("pane.close", { pane: me.pane });
      return;
    }
    // Splitting this pane and closing it would leave nvim a quarter of the space; split a neighbour instead.
    const at = mine.findIndex((x) => x.pane === me.pane), source = (mine[at - 1] ?? mine[at + 1]).pane;
    run("pane.close", { pane: me.pane });
    run("pane.focus", { pane: source });
    run("pane.split", { pane: source, direction: "right", argv });
  }

  tabs(t) {
    const names = this.files.map((f) => f.path.split("/").pop());
    return h_flex().id("file-tabs").h(34).flex_none().px(6).gap(2).items_center().border_b(1).border_color(t.border).bg(t.chrome)
      .children(this.files.map((f, i) => {
        const on = i === this.at;
        const label = names.filter((n) => n === names[i]).length > 1 ? f.path.split("/").slice(-2).join("/") : names[i];
        return h_flex().id(`file-tab-${i}`).min_w(0).h(26).max_w(220).pl(10).pr(4).gap(4).items_center().rounded(6).cursor_pointer()
          .text_size(12.5).text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.background).border_1().border_color(t.border))
          .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .tooltip(`${f.on ? `${f.on}:` : ""}${f.path}`)
          .on_click((_e, cx) => this.select(i, cx))
          .child(div().min_w(0).truncate().child(label))
          .child(div().id(`file-tab-close-${i}`).flex_none().size(18).flex().items_center().justify_center().rounded(4).text_size(13).text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); this.closeFile(i, cx); })
            .child("×"));
      }))
      .child(div().id("file-tab-add").flex_none().size(24).ml(2).flex().items_center().justify_center().rounded(6).cursor_pointer()
        .text_size(15).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open files")
        .on_click((_e, cx) => this.plus(cx)).child("+"))
      .when(Boolean(this.choosing), (el) => el.children([null, ...machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name)].map((m) =>
        div().id(`file-tab-on-${m ?? "local"}`).flex_none().h(24).px(8).ml(2).flex().items_center().rounded(6).border_1().border_color(t.border).cursor_pointer()
          .text_size(12).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.pickOn(m, cx)).child(m ?? "This computer"))));
  }

  render() {
    const t = theme(), f = this.current();
    if (!f) return div().size_full().bg(t.background);
    const p = f.preview;
    p.onPick ??= (id) => this.toChat({ kind: "reveal", highlight: id }, p);
    p.onSelect ??= (sel, cx) => this.selected(p, sel, cx);
    const name = f.path.split("/").pop(), dir = f.path.slice(0, -name.length - 1);
    const button = (id, label, tip, click) => h_flex().id(id).flex_none().h(24).px(8).items_center().rounded(6).border_1().border_color(t.border)
      .cursor_pointer().text_size(12).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(click).child(label);
    return v_flex().id("file-tab").track_focus(this.handle).relative()
      // Herdr doesn't focus a mod pane on click, and its keys.json section follows the focused pane.
      .on_mouse_down("left", () => {
        if (this.pane && focused()?.pane !== this.pane) run("pane.focus", { pane: this.pane });
        if (p.kind !== "text") this.handle.focus();
      }).size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_mouse_down("right", (e, cx) => {
        const o = this.origin ?? { x: 0, y: 0 };
        this.menu = { x: e.position.x - o.x, y: e.position.y - o.y, line: this.sel?.line ?? null };
        cx.notify();
      })
      .on_mouse_move((e) => { this.origin = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y }; })
      .on_size_change((size) => { this.width = size.width; })
      .child(this.tabs(t))
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/files-work/file.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_none().font_semibold().child(f.line ? `${name}:${f.line}` : name))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(`${f.on ? `${f.on}:` : ""}${dir}`))
        .when(p.kind === "pdf" && Boolean(p.pages?.length), (el) => el
          .child(button("zoom-out", "−", "Zoom out", (_e, cx) => { p.zoom = Math.max(0.25, p.zoom / 1.25); cx.notify(); }))
          .child(div().w(40).text_center().text_size(12).text_color(t.dim).child(`${Math.round(p.zoom * 100)}%`))
          .child(button("zoom-in", "+", "Zoom in", (_e, cx) => { p.zoom = Math.min(6, p.zoom * 1.25); cx.notify(); })))
        .when(Boolean(p.layer?.list.length), (el) => el
          .child(button("ref-prev", "‹", "Previous highlight", (_e, cx) => this.step(-1, cx)))
          .child(div().flex_none().text_size(12).text_color(t.dim).child(`${p.layer.at + 1}/${p.layer.list.length}`))
          .child(button("ref-next", "›", "Next highlight", (_e, cx) => this.step(1, cx)))
          .child(button("ref-order", p.layer.order === "doc" ? "Doc order" : "Answer order",
            p.layer.order === "doc" ? "Next goes down the document; click to follow the order the answer cited them" : "Next follows the order the answer cited them; click to go down the document",
            (_e, cx) => { p.layer.toggleOrder(); cx.notify(); })))
        .when(p.markdown && Boolean(p.code), (el) => el.child(button("source", p.rendered ? "Source" : "Reader",
          p.rendered ? "Show the Markdown source" : "Show it rendered", (_e, cx) => { p.rendered = !p.rendered; cx.notify(); })))
        .child(button("reload", "Reload", "Read the file again (it also reloads by itself when it changes)", (_e, cx) => this.refresh(f, cx, true)))
        .child(button("outside", "Open", "Open in its default app", () => p.openOutside().catch((e) => notify({ title: "Couldn't open the file", body: String(e?.message ?? e), level: "error" }))))
        .child(button("nvim", "nvim", this.files.length > 1 ? "Open this file in nvim beside the viewer" : "Replace this tab with nvim", () => this.nvim())))
      .when(Boolean(p.layer?.current()), (el) => {
        const h = p.layer.current(), chat = Boolean(this.chatPane(p));
        const act = (id, label, tip, fn) => button(id, label, tip, (_e, cx) => { cx.stop_propagation(); fn(cx); });
        return el.child(strip(p.layer, t, (_e, cx) => { p.layer.jump = true; this.revealHighlight(p); cx.notify(); }, chat ? [
          act("ref-quote", "Quote", "Quote this passage in the chat's next message", (cx) => this.quoteHighlight(p, cx)),
          act("ref-chat", "Show in chat", "Scroll the chat to the reply that made this highlight", () => this.revealHighlight(p)),
        ] : []));
      })
      .child(p.body(t))
      .when(Boolean(this.sel), (el) => el.child(this.selectionBar(t)))
      .when(Boolean(this.menu), (el) => el.child(this.docMenu(t)));
  }

  close() {
    claimed.delete(this.pane);
    for (const f of this.files) f.preview.release();
  }
}
