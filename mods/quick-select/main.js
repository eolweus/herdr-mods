import { View, div } from "gpui-kit";
import { appHome, checking, closeOverlay, exec, focused, home, panes, props, run, settings, terminalRows, theme } from "herdr";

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

export default class QuickSelect extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(100, () => this.handle.focus());
    this.state = "reading";
    this.hints = [];
    this.typed = "";
    this.size = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        await this.read();
        this.state = this.hints.length ? "ready" : "empty";
      } catch (e) {
        this.state = "error";
        this.error = String(e?.message ?? e);
      }
      cx.notify();
      if (this.state !== "ready") cx.timer.after(this.state === "empty" ? 700 : 4000, () => this.dismiss());
    });
  }

  async read() {
    const dir = `${home()}/.cache/herdr-quick-select`;
    const src = `${appHome()}/mods/quick-select/ocr/main.swift`;
    const bin = `${dir}/ocr`;
    const shot = `${dir}/shot.png`;
    const built = await exec("sh", ["-c", `mkdir -p "$1" && { [ "$3" -nt "$2" ] || swiftc -O "$2" -o "$3"; }`, "_", dir, src, bin], { timeout: 120000 });
    if (built.code !== 0) throw new Error(`swiftc: ${built.stderr.trim()}`);
    const s = await exec("env", [`HERDR_APP_HOME=${appHome()}`, "herdr-app", "shot", shot]);
    if (s.code !== 0) throw new Error(`shot: ${s.stderr.trim() || s.stdout.trim()}`);
    const r = await exec(bin, [shot, "--patterns", JSON.stringify(PATTERNS)], { timeout: 90000 });
    if (r.code !== 0) throw new Error(`ocr: ${r.stderr.trim()}`);
    const out = JSON.parse(r.stdout);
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

  render() {
    const t = theme();
    const root = div().id("quick-select").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size) => { this.size = size; })
      .on_mouse_down("left", () => this.dismiss())
      .size_full().relative();
    if (this.state === "reading") return root;
    root.bg("#00000033");
    if (this.state !== "ready") {
      const msg = this.state === "empty" ? "Nothing to select" : `Quick select failed: ${this.error}`;
      return root.child(div().absolute().bottom(24).left(24).px(12).py(6).rounded(6).bg(t.popover).border_1().border_color(t.border)
        .text_size(13).text_color(this.state === "error" ? t.blocked : t.foreground).child(msg));
    }
    for (const h of this.hints) {
      const live = h.label.startsWith(this.typed);
      root.child(div().absolute().left(h.x - 2).top(h.y - 1).w(h.w + 4).h(h.h + 2).rounded(3)
        .bg(live ? `${t.accent.slice(0, 7)}33` : "#00000000").border_1().border_color(live ? `${t.accent.slice(0, 7)}aa` : "#00000000"));
      if (!live) continue;
      const size = Math.max(11, Math.min(16, h.h * 0.85));
      root.child(div().absolute().left(h.x - 4).top(h.y - 2).h(h.h + 4).px(4).rounded(4).flex().items_center()
        .bg(t.accent).text_color(t.accent_foreground).text_size(size).font_weight(800).font_family(settings().font_family ?? "JetBrains Mono")
        .child(this.typed ? div().flex().child(div().text_color(`${t.accent_foreground.slice(0, 7)}80`).child(this.typed)).child(h.label.slice(this.typed.length)) : h.label));
    }
    return root;
  }
}
