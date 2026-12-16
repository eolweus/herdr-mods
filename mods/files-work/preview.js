import { div, image } from "gpui-kit";
import { v_flex, Editor, EditorState, ScrollHandle, TextView } from "gpui-base";
import { appHome, exec, notify, readTextFile, settings, theme, window } from "herdr";
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { Layer, linkify, markdownBody, parseDocLink, pdfMarks, pdfY, splitBlocks } from "./layer.js";

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "svg", "ico"]);
const MARKDOWN = new Set(["md", "markdown"]);
const MAX = 100 * 1024 * 1024;
const slug = (s) => s.toLowerCase().replace(/[*_`~\[\]()]/g, "").trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");
function resolvePath(dir, rel) {
  const out = dir.split("/");
  for (const part of rel.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/") || "/";
}
// Herdr started from the Dock doesn't have Homebrew on its PATH.
const PATH = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; ';
const CACHE = "data/files-work/cache";
let made = 0;

export const extOf = (path) => {
  const name = path.split("/").pop();
  return name.includes(".") ? name.split(".").pop().toLowerCase() : "";
};

export function pruneCache() {
  exec("find", [`${appHome()}/${CACHE}`, "-mindepth", "1", "-maxdepth", "1", "-mtime", "+0", "-exec", "rm", "-rf", "{}", "+"]).catch(() => {});
}

export class Preview {
  constructor(path, on, cx, line = null, mark = null) {
    this.path = path;
    this.line = line;
    this.on = on ?? null;
    const ext = extOf(path);
    this.kind = IMAGE.has(ext) ? "image" : ext === "pdf" ? "pdf" : "text";
    // image() takes paths under appHome(), so even local images are copied there.
    this.rel = `${CACHE}/${Date.now().toString(36)}-${made++}`;
    this.dir = `${appHome()}/${this.rel}`;
    this.zoom = 1;
    this.markdown = MARKDOWN.has(ext);
    this.rendered = this.markdown && !line;
    this.width = 0;
    this.scroll = ScrollHandle.new();
    if (mark?.layer) this.mark(mark, cx);
    cx.spawn(async (cx) => {
      try {
        if (this.kind === "text") await this.loadText();
        else if (this.kind === "image") this.image = await this.cached();
        else await this.renderPdf(await this.local(), cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      if (!this.released) cx.notify();
    });
  }

  blocks() {
    if (this.blocksFor !== this.text) { this.blockList = splitBlocks(this.text); this.blocksFor = this.text; }
    return this.blockList;
  }

  // Web links go to the browser, #anchors scroll here, other files open beside as viewer tabs through onOpen.
  link(url, cx) {
    if (/^(https?|mailto):/i.test(url)) return cx.open_url(url);
    const doc = parseDocLink(url);
    if (doc) return this.onOpen?.(doc);
    if (url.startsWith("herdr-wiki:")) return void cx.spawn(async () => this.openWiki(url.slice(11)));
    const raw = url.replace(/^file:\/\//, ""), hash = raw.indexOf("#");
    const target = decodeURIComponent(hash >= 0 ? raw.slice(0, hash) : raw), anchor = hash >= 0 ? decodeURIComponent(raw.slice(hash + 1)) : null;
    const dir = this.path.slice(0, this.path.lastIndexOf("/"));
    // TextView may hand a relative link back rooted at "/"; real absolute paths start at a known top folder.
    const absolute = /^\/(Users|home|tmp|private|opt|var|etc|Volumes|mnt|srv|root)\//.test(target);
    const path = !target ? this.path : absolute ? target : resolvePath(dir, target.replace(/^\//, ""));
    if (path === this.path) { if (anchor) { this.anchor = anchor; cx.notify(); } return; }
    this.onOpen?.({ path, on: this.on, anchor });
  }

  // Like Obsidian: beside this file first, else anywhere in the vault (the folder above with .obsidian, or this file's folder).
  async openWiki(ref) {
    const hash = ref.indexOf("#");
    const name = decodeURIComponent(hash >= 0 ? ref.slice(0, hash) : ref), anchor = hash >= 0 ? decodeURIComponent(ref.slice(hash + 1)) : null;
    const dir = this.path.slice(0, this.path.lastIndexOf("/"));
    const script = 'dir=$1 name=$2; for f in "$dir/$name.md" "$dir/$name"; do [ -f "$f" ] && { echo "$f"; exit; }; done; '
      + 'root=$dir; while [ "$root" != / ] && [ ! -d "$root/.obsidian" ]; do root=$(dirname "$root"); done; [ "$root" = / ] && root=$dir; '
      + 'find "$root" -name ".*" -prune -o -type f \\( -path "*/$name.md" -o -path "*/$name" \\) -print 2>/dev/null | head -1';
    const r = await exec("sh", ["-c", script, "sh", dir, name], { on: this.on }).catch(() => null);
    const path = r?.stdout.trim();
    if (path) this.onOpen?.({ path, on: this.on, anchor });
    else notify({ title: "Note not found", body: `No ${name}.md in this file's vault`, level: "info" });
  }

  // Scrolls to `this.anchor`'s heading once the text is in; `child` maps a block to its child in the scroll area.
  seek(child) {
    // Repeated over a few frames, as a request made mid-layout is dropped.
    if (this.seeking && --this.seeking.tries >= 0) this.scroll.scroll_to_item(this.seeking.child);
    else this.seeking = null;
    if (!this.anchor || this.text === undefined) return;
    const want = slug(this.anchor);
    const i = this.blocks().findIndex((b) => { const m = /^#{1,6}\s+(.*)$/m.exec(this.text.slice(b.start, b.end)); return m && slug(m[1]) === want; });
    if (i >= 0 && child(i) == null) return;
    this.anchor = null;
    if (i >= 0) this.seeking = { child: child(i), tries: 4 };
  }

  // Shows a docmark layer's highlights; `focus` is the highlight to go to.
  mark({ layer, chat = null, highlight = null }, cx) {
    if (this.layer?.file !== layer || this.layer.chat !== chat) {
      this.layer = new Layer(layer, chat, this.on, highlight);
      this.layer.poll(cx);
      if (this.markdown) this.rendered = true;
    } else if (highlight) this.layer.select(highlight);
  }

  layerProps() {
    return this.layer ? { layer: this.layer.file, chat: this.layer.chat } : null;
  }

  // A highlight picked in the page (a box or a note); the tab shows it in the chat too.
  select(id, cx) {
    this.layer?.select(id);
    this.onPick?.(id, cx);
    cx.notify();
  }

  // A settled text selection in rendered Markdown, as source offsets into the file.
  selected(sel, base, cx) {
    this.onSelect?.(sel?.text ? { text: sel.text, start: sel.range ? base + sel.range.start : null, position: sel.position ?? null } : null, cx);
  }

  release() {
    this.released = true;
    this.scroll?.release();
    this.scroll = null;
    this.code?.release();
    this.code = null;
    exec("rm", ["-rf", this.dir]).catch(() => {});
  }

  // Whether the file's modified time moved since the last look; the first look only records it.
  async changed() {
    const r = await exec("sh", ["-c", 'stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"', "sh", this.path], { on: this.on }).catch(() => null);
    const m = r?.code === 0 ? r.stdout.trim() : null;
    if (!m || m === this.mtime) return false;
    const first = this.mtime === undefined;
    this.mtime = m;
    return !first;
  }

  async loadText() {
    let text;
    try { text = await readTextFile(this.path, { on: this.on }); }
    catch { this.kind = "other"; return; }
    if (text === null) throw new Error("This file is no longer there");
    if (text.includes("\0")) { this.kind = "other"; return; }
    if (this.markdown) this.text = text;
    this.code?.release();
    const t = theme(), ext = extOf(this.path) || "txt";
    this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
      value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
    if (this.line > 1) {
      const lines = text.split("\n").slice(0, this.line);
      const start = lines.slice(0, -1).join("\n").length + 1;
      this.code.set_selected_range({ start, end: start + (lines[lines.length - 1]?.length ?? 0) });
      this.jump = true;
    }
  }

  async cached() {
    const name = this.path.split("/").pop();
    if (this.on) await this.local();
    else {
      await exec("mkdir", ["-p", this.dir]);
      const r = await exec("cp", [this.path, `${this.dir}/${name}`]);
      if (r.code !== 0) throw new Error(r.stderr || "Couldn't read the file");
    }
    return `${this.rel}/${name}`;
  }

  // Images and PDFs are drawn here, so a file on another machine is copied over first.
  async local() {
    if (!this.on) return this.path;
    if (this.copy) return this.copy;
    this.copying = true;
    const r = await exec("sh", ["-c", `test -r "$1" || exit 3; [ "$(wc -c < "$1")" -le ${MAX} ] || exit 4; base64 < "$1"`, "sh", this.path], { on: this.on, timeout: 120000 });
    if (r.code === 3) throw new Error("This file is no longer there");
    if (r.code === 4) throw new Error("Too large to copy here (over 100 MB)");
    if (r.code !== 0) throw new Error(r.stderr || "Couldn't copy the file");
    const file = `${this.dir}/${this.path.split("/").pop()}`;
    await exec("mkdir", ["-p", this.dir]);
    await fs.writeFile(file, Buffer.from(r.stdout, "base64"));
    this.copying = false;
    return (this.copy = file);
  }

  // The first pages come first, so a long PDF shows something while the rest renders.
  async renderPdf(file, cx) {
    const out = `${this.dir}/pages`;
    const script = PATH + `mkdir -p "$2" || exit 1
if command -v pdftoppm >/dev/null; then
  pdfinfo -f 1 -l 300 "$1" 2>/dev/null | sed -n 's/^Page *[0-9]* size: *\\([0-9.]*\\) x \\([0-9.]*\\).*/\\1 \\2/p'
  echo --
  pdftoppm -r 130 -png -f "$3" -l "$4" "$1" "$2/p" || exit 2
elif command -v sips >/dev/null; then
  echo one; echo --
  sips -s format png "$1" --out "$2/p-1.png" >/dev/null || exit 2
else exit 5; fi
ls "$2"`;
    let sizes = [];
    for (const [from, to] of [[1, 2], [3, 300]]) {
      const r = await exec("sh", ["-c", script, "sh", file, out, String(from), String(to)], { timeout: 180000 });
      if (r.code === 5) throw new Error("Install poppler (pdftoppm) to preview PDFs");
      if (r.code !== 0 && from === 1) throw new Error(r.stderr || "Couldn't render this PDF");
      const [head, list = ""] = r.stdout.split("--\n");
      if (head.trim() === "one") this.onePage = true;
      else if (from === 1) sizes = head.trim().split("\n").map((l) => l.split(" ").map(Number));
      this.pages = list.trim().split("\n").filter((n) => n.endsWith(".png")).map((n, i) => ({
        path: `${this.rel}/pages/${n}`,
        aspect: sizes[i]?.[0] ? sizes[i][1] / sizes[i][0] : 1.294,
      }));
      if (this.released || this.onePage || (sizes.length && sizes.length <= 2)) return;
      cx.notify();
    }
    if (sizes.length > 300) this.truncated = true;
  }

  async openOutside() {
    const file = await this.local();
    await exec(window()?.platform === "macos" ? "open" : "xdg-open", [file]);
  }

  body(t) {
    const note = (text) => div().p(12).text_size(12).text_color(t.dim).child(text);
    if (this.error) return note(this.error);
    if (this.kind === "text") {
      if (!this.code) return note("Loading file…");
      if (this.rendered && this.text !== undefined && this.layer?.list.length) {
        this.seek((i) => this.layer.childOf?.[i]);
        return markdownBody(`md:${this.path}`, this.text, this.layer, t, this.scroll, (id, cx) => this.select(id, cx), (sel, base, cx) => this.selected(sel, base, cx), (url, cx) => this.link(url, cx));
      }
      const cur = this.layer?.current();
      if (this.layer?.jump && cur?.start != null && !this.rendered) {
        this.layer.jump = false;
        this.code.set_selected_range({ start: cur.start, end: cur.end });
        this.jump = true;
      }
      // One view per block, so a #heading link can scroll to its block.
      if (this.rendered && this.text !== undefined) {
        this.seek((i) => i);
        return v_flex().id("markdown").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).items_center().px(24).py(20)
          .children(this.blocks().map((b, i) => div().w_full().max_w(760).pb(12).child(TextView.markdown(`md:${this.path}:${i}:${b.start}`, linkify(this.text.slice(b.start, b.end)))
            .selectable(true).text_size(14).w_full().on_selection_change((sel, cx) => this.selected(sel, b.start, cx)).on_link_click((url, cx) => this.link(url, cx)))));
      }
      const font = settings();
      return Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0);
    }
    if (this.kind === "other") return note("No preview for this kind of file");
    if (this.copying) return note(`Copying from ${this.on}…`);
    if (this.kind === "image") return this.image ? div().flex_1().min_h(0).p(12).child(image(this.image).size_full()) : note("Loading image…");
    if (!this.pages?.length) return note("Rendering PDF…");
    const w = Math.max(120, Math.min((this.width || 520) - 28, 900) * this.zoom);
    // A both-axis scroll area doesn't take the wheel, so zoomed-in pages scroll sideways in an inner area.
    const wide = w > (this.width || 520) - 28;
    const marker = this.pdfJump(w);
    const pages = v_flex().flex_none().when(!wide, (el) => el.w_full()).p(14).gap(10).items_center()
      .children(this.pages.map((p, i) => div().relative().w(w).h(w * p.aspect).flex_none()
        .child(image(p.path).size_full())
        .children(pdfMarks(this.layer, i + 1, w, w * p.aspect, t, (id, cx) => this.select(id, cx)))
        .children(this.finder?.marks(i + 1, w, w * p.aspect, t) ?? [])))
      .when(Boolean(this.onePage), (el) => el.child(note("Only the first page: install poppler (pdftoppm) for the rest")))
      .when(Boolean(this.truncated), (el) => el.child(note("Showing the first 300 pages")));
    const area = v_flex().id("pdf-pages").flex_1().min_h(0).bg(t.hover).relative().track_scroll(this.scroll).overflow_y_scrollbar()
      .on_size_change((size, cx) => {
        if (Math.abs(size.height - (this.viewH ?? 0)) > 2) { this.viewH = size.height; cx.notify(); }
        if (Math.abs(size.width - this.width) > 2) { this.width = size.width; cx.notify(); }
      })
      .child(wide ? div().id("pdf-wide").w_full().flex_none().overflow_x_scrollbar().child(pages) : pages)
      .when(marker !== null, (el) => el.child(div().absolute().left(0).top(marker).w(1).h(1)));
    if (!this.finder?.open) return area;
    const total = this.pages.reduce((sum, p) => sum + w * p.aspect + 10, 18);
    const pos = (r) => (pdfY(this.pages, w, { rects: [r] }) ?? 0) / total;
    return v_flex().flex_1().min_h(0).child(this.finder.bar(t))
      .child(div().flex_1().min_h(0).relative().flex().flex_col().child(area).children(this.finder.ticks(pos, this.viewH, t)));
  }

  // Scrolls a box on a page (fractions of the page, as search hits and highlights have) into view.
  revealRect(r) {
    if (!this.pages?.length || r.page > this.pages.length) return;
    const w = Math.max(120, Math.min((this.width || 520) - 28, 900) * this.zoom);
    let y = 14;
    for (let i = 0; i < r.page - 1; i++) y += w * this.pages[i].aspect + 10;
    this.pending = { y: y + r.y * w * this.pages[r.page - 1].aspect, tries: 12 };
  }

  // A plain scroll area can't be set to an offset, so a 1px child is placed where revealing it
  // (with the least scrolling) leaves the highlight a third of the way down.
  // A request made while the tab is hidden or still laying out gets lost, so it's repeated (the tab's
  // timer re-renders while `pending`) until the area is where it should be.
  pdfJump(w) {
    const cur = this.layer?.current();
    if (this.layer?.jump && cur?.rects) {
      const y = pdfY(this.pages, w, cur);
      if (y === null) return this.marker ?? null;
      this.layer.jump = false;
      this.pending = { y, tries: 12 };
    }
    if (!this.pending) return this.marker ?? null;
    const view = this.scroll.viewport_size().height, now = this.scroll.offset().y;
    const max = Math.max(0, this.scroll.content_size().height - view);
    const top = Math.min(max, Math.max(0, this.pending.y - view / 3));
    if ((view && Math.abs(now - top) < 4) || --this.pending.tries < 0) { this.pending = null; return this.marker ?? null; }
    this.marker = top > now ? top + (view || 600) - 1 : top;
    this.scroll.scroll_to_item(1);
    return this.marker;
  }
}
