import { View, div, svg } from "gpui-kit";
import { appHome, checking, closeOverlay, exec, focused, home, notify, panes, props, run, settings, terminalRows, theme } from "herdr";

// Shared with the OCR helper (NSRegularExpression), so keep to syntax both engines read the same way.
const PATTERNS = [
  ["url", String.raw`\b(?:https?|ftp|file|ssh|git)://[^\s<>"'\x60]+`],
  ["email", String.raw`\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b`],
  ["uuid", String.raw`\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b`],
  ["path", String.raw`(?:~|\.{1,2}|[\w.@+-]+)?(?:/[\w.@~+-]+)+/?(?::\d+(?::\d+)?)?`],
  ["ticket", String.raw`\b[A-Z][A-Z0-9]+-\d+\b`],
  ["ip", String.raw`\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b`],
  ["hash", String.raw`\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b`],
  ["color", String.raw`#[0-9a-fA-F]{6}\b`],
  ["number", String.raw`\b\d{4,}\b`],
];
const ALPHABET = "asdfqwerzxcvjklmiuopghtybn";
const TRAILING = /[.,;:!?\]}>'"`]+$/;

function trim(kind, text) {
  if (kind !== "url" && kind !== "path") return text;
  let t = text.replace(TRAILING, "");
  while (t.endsWith(")") && (t.match(/\(/g) ?? []).length < (t.match(/\)/g) ?? []).length) t = t.slice(0, -1).replace(TRAILING, "");
  return t;
}

function tokens(line) {
  const out = [];
  const taken = [];
  for (const [kind, src] of PATTERNS) {
    for (const m of line.matchAll(new RegExp(src, "g"))) {
      const text = trim(kind, m[0]);
      const a = m.index, b = a + text.length;
      if (text.length < 2 || taken.some(([x, y]) => a < y && x < b)) continue;
      taken.push([a, b]);
      out.push(text);
    }
  }
  return out;
}

function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

function visibleTerminalText() {
  const tab = focused()?.tab;
  const lines = [];
  for (const p of panes()) {
    if (!p.terminal || p.tab !== tab) continue;
    const head = terminalRows(p.terminal, 0, 0);
    if (!head) continue;
    const from = p.scroll ? p.scroll.offset : Math.max(0, head.total - 128);
    const count = Math.min(128, p.scroll ? p.scroll.len : head.total - from);
    const rows = terminalRows(p.terminal, from, count)?.rows ?? [];
    let line = "";
    for (const r of rows) {
      line += r.cells.map((c) => c.text || " ").join("");
      if (!r.wrapped) { lines.push(line); line = ""; }
    }
    if (line) lines.push(line);
  }
  return lines;
}

// OCR misreads monospace text now and then (l/1, O/0); a close token in a visible terminal is the real text.
function correct(matches) {
  const exact = [...new Set(visibleTerminalText().flatMap(tokens))];
  for (const m of matches) {
    if (exact.includes(m.text)) continue;
    const limit = Math.max(1, Math.floor(m.text.length * 0.2));
    let best = null, bestD = limit + 1;
    for (const t of exact) {
      if (Math.abs(t.length - m.text.length) > limit) continue;
      const d = distance(m.text, t);
      if (d < bestD) { best = t; bestD = d; }
    }
    if (best) m.text = best;
  }
}

function labels(n) {
  if (n <= ALPHABET.length) return [...ALPHABET.slice(0, n)];
  const out = [];
  for (const a of ALPHABET) for (const b of ALPHABET) out.push(a + b);
  return out.slice(0, n);
}

// Asks the warm OCR server, else builds the helper if main.swift changed, starts a server and reads directly.
const OCR = String.raw`
dir=$1 src=$2 req=$3
v=$(stat -f %m "$src" 2>/dev/null || stat -c %Y "$src")
bin="$dir/ocr-$v" sock="$dir/ocr-$v.sock"
ask() { [ -S "$sock" ] && out=$(printf '%s\n' "$req" | nc -U "$sock" 2>/dev/null) && [ -n "$out" ] && printf '%s' "$out"; }
ask && exit 0
if [ ! -x "$bin" ]; then
  rm -f "$dir"/ocr-*
  swiftc -O "$src" -o "$bin.tmp" >&2 && mv "$bin.tmp" "$bin" || exit 4
fi
if command -v detach >/dev/null 2>&1; then
  detach --name herdr-quick-select-ocr -- "$bin" --serve "$sock" >/dev/null 2>&1
else
  nohup "$bin" --serve "$sock" >/dev/null 2>&1 &
fi
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -S "$sock" ] && break; sleep 0.1; done
ask && exit 0
exec "$bin" --request "$req"
`;

export default class QuickSelect extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(100, () => this.handle.focus());
    this.state = "shooting";
    this.hints = [];
    this.typed = "";
    this.size = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        await this.read(cx);
        this.state = this.hints.length ? "ready" : "empty";
      } catch (e) {
        this.state = "error";
        this.error = String(e?.message ?? e);
      }
      cx.notify();
      if (this.state === "ready") cx.timer.after(16, () => { this.shown = true; cx.notify(); });
      else cx.timer.after(this.state === "empty" ? 900 : 5000, () => this.dismiss());
    });
  }

  async read(cx) {
    const dir = `${home()}/.cache/herdr-quick-select`;
    const shot = `${dir}/shot.png`;
    const s = await exec("sh", ["-c", 'mkdir -p "$1" && exec env HERDR_APP_HOME="$2" herdr-app shot "$3"', "_", dir, appHome(), shot]);
    if (s.code !== 0) throw new Error(`shot: ${s.stderr.trim() || s.stdout.trim()}`);
    this.state = "reading";
    cx.notify();
    cx.timer.after(1500, () => { if (this.state === "reading") { this.slow = true; cx.notify(); } });
    const req = JSON.stringify({ image: shot, patterns: PATTERNS });
    const r = await exec("sh", ["-c", OCR, "_", dir, `${appHome()}/mods/quick-select/ocr/main.swift`, req], { timeout: 180000 });
    if (r.code !== 0) throw new Error(`ocr: ${r.stderr.trim().split("\n").pop()}`);
    const out = JSON.parse(r.stdout);
    if (out.error) throw new Error(`ocr: ${out.error}`);
    const scale = this.size ? out.width / this.size.width : 2;
    const matches = out.matches.map((m) => ({ text: m.text, kind: m.kind, x: m.x / scale, y: m.y / scale, w: m.w / scale, h: m.h / scale }));
    correct(matches);
    matches.sort((a, b) => b.y - a.y || a.x - b.x);
    const byText = new Map();
    for (const m of matches) if (!byText.has(m.text)) byText.set(m.text, byText.size);
    const names = labels(byText.size);
    this.hints = matches.map((m) => ({ ...m, label: names[byText.get(m.text)] }));
  }

  dismiss() {
    if (this.closed) return;
    this.closed = true;
    closeOverlay(props().overlay);
  }

  pick(hint, paste, cx) {
    cx.write_to_clipboard(hint.text);
    this.dismiss();
    if (paste) cx.timer.after(60, () => run("terminal.paste"));
    else notify({ title: "Copied", body: hint.text, level: "success", timeout: 1500 });
  }

  key(e, cx) {
    cx.stop_propagation();
    if (e.keystroke === "escape") return this.dismiss();
    if (this.state !== "ready") return;
    if (e.keystroke === "backspace") { this.typed = this.typed.slice(0, -1); return cx.notify(); }
    const ch = e.key_char;
    if (!ch || ch.length !== 1) return;
    const lower = ch.toLowerCase();
    if (!ALPHABET.includes(lower)) return;
    this.paste = this.typed ? this.paste || ch !== lower : ch !== lower;
    const typed = this.typed + lower;
    const hit = this.hints.find((h) => h.label === typed);
    if (hit) return this.pick(hit, this.paste, cx);
    this.typed = this.hints.some((h) => h.label.startsWith(typed)) ? typed : "";
    cx.notify();
  }

  bar(t, ...items) {
    return div().absolute().bottom(28).left(0).right(0).flex().justify_center()
      .child(div().flex().items_center().gap(10).px(14).py(7).rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_lg()
        .text_size(12.5).text_color(t.muted).children(items));
  }

  kbd(t, s) {
    return div().px(6).py(1).rounded(4).bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.foreground).child(s);
  }

  render() {
    const t = theme();
    const accent = t.accent.slice(0, 7);
    const mono = settings().font_family ?? "JetBrains Mono";
    const root = div().id("quick-select").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size) => { this.size = size; })
      .on_mouse_down("left", () => this.dismiss())
      .size_full().relative();
    if (this.state === "shooting") return root;
    root.bg("#0000004d");
    if (this.state === "reading") {
      return root.child(this.bar(t,
        svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900),
        div().text_color(t.foreground).child(this.slow ? "Loading text recognition, the first run after an update takes up to a minute" : "Reading the window")));
    }
    if (this.state !== "ready") {
      return root.child(this.bar(t, div().text_color(this.state === "error" ? t.blocked : t.foreground)
        .child(this.state === "empty" ? "Nothing to select here" : `Quick select failed: ${this.error}`)));
    }
    const width = this.size?.width ?? 0;
    for (const h of this.hints) {
      if (!h.label.startsWith(this.typed)) continue;
      const fade = (el) => el.opacity(this.shown ? 1 : 0).transition("opacity", { duration: 140, easing: "ease-out" });
      root.child(fade(div().absolute().left(h.x - 3).top(h.y - 2).w(h.w + 6).h(h.h + 4).rounded(4)
        .bg(`${accent}26`).border_1().border_color(`${accent}b3`)));
      const size = Math.max(11, Math.min(15, h.h * 0.8));
      const pill = fade(div().absolute().top(h.y + h.h / 2 - (size + 6) / 2).h(size + 6).px(5).rounded(5).flex().items_center()
        .bg(t.accent).shadow_md().text_color(t.accent_foreground).text_size(size).font_weight(800).font_family(mono)
        .child(this.typed
          ? div().flex().child(div().text_color(`${t.accent_foreground.slice(0, 7)}80`).child(this.typed)).child(h.label.slice(this.typed.length))
          : h.label));
      root.child(h.x > 28 ? pill.right(width - h.x + 6) : pill.left(h.x - 3));
    }
    return root.child(this.bar(t,
      h_row(this.kbd(t, "a–z"), "copy"), h_row(this.kbd(t, "⇧"), "copy and paste"), h_row(this.kbd(t, "esc"), "cancel")));
  }
}

function h_row(...items) {
  return div().flex().items_center().gap(5).children(items);
}
