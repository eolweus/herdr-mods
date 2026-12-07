import { div } from "gpui-kit";
import { h_flex, Input, InputState } from "gpui-base";
import { exec } from "herdr";

const PATH = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; ';
const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// Cmd-F in a PDF: words and their boxes come from pdftotext -bbox, as the pages themselves are images.
export class PdfFind {
  constructor(preview, cx) {
    this.p = preview;
    this.open = false;
    this.hits = [];
    this.at = 0;
    this.query = "";
    this.input = InputState.new({ placeholder: "Find in PDF" });
    this.input.on("change", (_e, cx) => this.search(cx));
    this.input.on("submit", (e, cx) => this.step(e?.secondary ? -1 : 1, cx));
    this.cx = cx;
  }

  show(cx) {
    this.open = true;
    this.input.focus();
    cx.timer.after(50, () => this.input.focus());
    this.load(cx);
    cx.notify();
  }

  close(cx) {
    this.open = false;
    this.hits = [];
    cx.notify();
  }

  load(cx) {
    if (this.pages || this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const file = await this.p.local();
        const r = await exec("sh", ["-c", PATH + 'pdftotext -bbox -l 300 "$1" -', "sh", file], { timeout: 120000 });
        if (r.code !== 0) throw new Error(r.stderr || "pdftotext failed");
        this.pages = r.stdout.split("<page ").slice(1).map((chunk) => {
          const w = Number(/width="([\d.]+)"/.exec(chunk)?.[1]) || 1, h = Number(/height="([\d.]+)"/.exec(chunk)?.[1]) || 1;
          const words = [...chunk.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g)]
            .map((m) => ({ x0: Number(m[1]) / w, y0: Number(m[2]) / h, x1: Number(m[3]) / w, y1: Number(m[4]) / h, text: unescape(m[5]) }));
          let text = "";
          for (const word of words) { word.start = text.length; text += word.text; word.end = text.length; text += " "; }
          return { words, text: text.toLowerCase() };
        });
      } catch (e) {
        this.error = String(e?.message ?? e).includes("not found") ? "Install poppler (pdftotext) to search PDFs" : String(e?.message ?? e);
      }
      this.loading = false;
      this.search(cx);
    });
  }

  // Only word boxes are known, so a partial match is cut out by its share of the word's letters.
  search(cx) {
    this.query = this.input.value().trim().toLowerCase().replace(/\s+/g, " ");
    this.hits = [];
    this.at = 0;
    if (this.query && this.pages) this.pages.forEach((pg, i) => {
      for (let from = pg.text.indexOf(this.query); from >= 0; from = pg.text.indexOf(this.query, from + 1)) {
        const to = from + this.query.length, rects = [];
        for (const wd of pg.words.filter((wd) => wd.end > from && wd.start < to)) {
          const n = wd.end - wd.start, per = (wd.x1 - wd.x0) / n;
          const x0 = wd.x0 + per * Math.max(0, from - wd.start), x1 = wd.x1 - per * Math.max(0, wd.end - to);
          const last = rects.at(-1);
          if (last && Math.abs(last.y - wd.y0) < 0.004) last.w = x1 - last.x;
          else rects.push({ page: i + 1, x: x0, y: wd.y0, w: x1 - x0, h: wd.y1 - wd.y0 });
        }
        this.hits.push({ page: i + 1, rects });
      }
    });
    this.reveal();
    cx.notify();
  }

  step(d, cx) {
    if (!this.hits.length) return;
    this.at = (this.at + d + this.hits.length) % this.hits.length;
    this.reveal();
    cx.notify();
  }

  reveal() {
    const hit = this.hits[this.at];
    if (hit) this.p.revealRect(hit.rects[0]);
  }

  marks(page, w, h, t) {
    if (!this.open) return [];
    return this.hits.flatMap((hit, n) => hit.page !== page ? [] : hit.rects.map((r, i) =>
      div().absolute().left(r.x * w - 1).top(r.y * h - 1).w(r.w * w + 2).h(r.h * h + 2).rounded(2)
        .bg(n === this.at ? "#ff9f0a88" : "#ffd60a55").when(n === this.at, (el) => el.border_1().border_color("#ff9f0a"))));
  }

  // Each hit's place in the whole document, as a tick on the scrollbar.
  ticks(pos, viewH, t) {
    if (!this.open || !viewH) return [];
    return this.hits.map((hit, n) => {
      const y = Math.min(viewH - 3, Math.max(0, pos(hit.rects[0]) * viewH));
      return div().id(`find-tick-${n}`).absolute().right(1).top(y).w(8).h(3).rounded(1).cursor_pointer()
        .bg(n === this.at ? "#ff9f0a" : "#ffd60acc")
        .on_click((_e, cx) => { this.at = n; this.reveal(); cx.notify(); });
    });
  }

  bar(t) {
    const count = this.error ? this.error : this.loading ? "Reading…" : !this.query ? "" : this.hits.length ? `${this.at + 1} of ${this.hits.length}` : "No match";
    const button = (id, label, tip, click) => div().id(id).flex_none().size(24).flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(click).child(label);
    return h_flex().id("pdf-find").h(38).flex_none().px(10).gap(8).items_center().border_b(1).border_color(t.border).bg(t.background)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.close(cx); } })
      .child(Input.new(this.input).flex_1().h(28).px(8).rounded(6).border_1().border_color(t.input).text_size(13))
      .child(div().flex_none().min_w(64).text_size(12).text_color(this.error ? t.blocked : t.dim).child(count))
      .child(button("find-prev", "↑", "Previous (Shift-Enter)", (_e, cx) => this.step(-1, cx)))
      .child(button("find-next", "↓", "Next (Enter)", (_e, cx) => this.step(1, cx)))
      .child(button("find-close", "✕", "Close (Esc)", (_e, cx) => this.close(cx)));
  }
}
