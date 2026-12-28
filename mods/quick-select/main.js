import { View, div, svg } from "gpui-kit";
import { appHome, checking, closeOverlay, exec, focused, home, panes, props, run, settings, shared, spaces, terminalRows, theme } from "herdr";

// Shared with the OCR helper (NSRegularExpression), so keep to syntax both engines read the same way.
const PATTERNS = [
  ["url", String.raw`\b(?:https?|ftp|file|ssh|git)://[^\s<>"'\x60]+`],
  ["email", String.raw`\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b`],
  ["uuid", String.raw`\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b`],
  ["path", String.raw`(?:~|\.{1,2}|[\w.@+-]+)?(?:/[\w.@~+-]+)+/?(?::\d+(?::\d+)?)?`],
  ["ticket", String.raw`\b[A-Z][A-Z0-9]+-\d+\b`],
  ["code", String.raw`\b[A-Z0-9]{4}-[A-Z0-9]{4}\b`],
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
  for (const [kind, src] of PATTERNS) {
    for (const m of line.matchAll(new RegExp(src, "g"))) {
      const text = trim(kind, m[0]);
      const a = m.index, b = a + text.length;
      if (text.length < 2 || out.some((t) => a < t.b && t.a < b)) continue;
      out.push({ text, a, b });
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

const slack = (s) => Math.max(1, Math.floor(s.length * 0.2));

// Fewest differing characters between needle and any same-length window of hay (OCR in monospace substitutes, rarely shifts).
function within(hay, needle) {
  if (hay.includes(needle)) return 0;
  let best = Infinity;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let d = 0;
    for (let j = 0; j < needle.length && d < best; j++) if (hay[i + j] !== needle[j]) d++;
    best = Math.min(best, d);
  }
  return best;
}

// Tokens on visible terminal rows, joined across soft wraps; a wrapped one is only ever seen by OCR in pieces.
function terminalTokens() {
  const tab = focused()?.tab;
  const out = new Map();
  for (const p of panes()) {
    if (!p.terminal || p.tab !== tab) continue;
    const head = terminalRows(p.terminal, 0, 0);
    if (!head) continue;
    const from = p.scroll ? p.scroll.offset : Math.max(0, head.total - 128);
    const count = Math.min(128, p.scroll ? p.scroll.len : head.total - from);
    let line = "", breaks = [];
    const flush = () => {
      for (const t of tokens(line)) {
        const wrapped = breaks.some((k) => t.a < k && k < t.b);
        if (!out.has(t.text) || wrapped) out.set(t.text, wrapped);
      }
      line = ""; breaks = [];
    };
    for (const r of terminalRows(p.terminal, from, count)?.rows ?? []) {
      line += r.cells.map((c) => c.text || " ").join("");
      if (r.wrapped) breaks.push(line.length); else flush();
    }
    flush();
  }
  return [...out].map(([text, wrapped]) => ({ text, wrapped }));
}

// Folders and branches Herdr knows, for fixing small sidebar text OCR misreads or a header cut off with an ellipsis.
function known() {
  const out = [];
  const add = (v) => {
    if (typeof v !== "string" || !v) return;
    out.push(v);
    const short = v.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
    if (short !== v) out.push(short);
  };
  const chats = shared("herdr-chat:chats") ?? {};
  const mine = chats[focused()?.pane ?? ""];
  for (const c of [mine, ...Object.values(chats)]) if (c) { add(c.cwd); add(c.folder); add(c.branch); }
  for (const p of panes()) { add(p.cwd); add(p.branch); }
  for (const sp of spaces()) { add(sp.folder); add(sp.branch); }
  return [...new Set(out)];
}

function complete(m, names) {
  const want = m.text.length;
  for (const n of names) {
    if (n.length <= want) continue;
    let d = 0;
    for (let i = 0; i < want && d <= slack(m.text); i++) if (n[i] !== m.text[i]) d++;
    if (d <= slack(m.text)) return n;
  }
  return null;
}

// Finds the transcript records a chat is showing, reading from the end: clusters of records holding runs of plain
// words OCR read (markdown changes how code and bold look, not the words between); the first cluster with three
// different runs wins, so a later message quoting one line doesn't. Runs on the chat's machine.
const VISIBLE = String.raw`
import glob, os, sys

sid, needles = sys.argv[1], [n.encode() for n in sys.argv[2].split("\n") if n]
found = glob.glob(os.path.expanduser("~/.claude/projects/*/%s.jsonl" % sid))
if not found or not needles:
    sys.exit(0)
GAP, NEED = 30, min(3, len(needles))
f = open(found[0], "rb")
pos = f.seek(0, 2)
records, rest = [], b""
best, cur = None, None


def close(c):
    global best
    if c and (best is None or len(c["seen"]) > len(best["seen"])):
        best = c
    return c is not None and len(c["seen"]) >= NEED


# Newest first; only message text is drawn in a chat, so tool output is skipped before any search.
done = False
while pos > 0 and not done:
    step = min(1 << 20, pos)
    pos -= step
    f.seek(pos)
    parts = (f.read(step) + rest).split(b"\n")
    rest = parts.pop(0) if pos > 0 else b""
    if pos == 0:
        parts.insert(0, rest)
        rest = b""
    for rec in reversed(parts):
        i = len(records)
        records.append(rec)
        if cur and i - cur["last"] > GAP:
            if close(cur):
                done = True
                break
            cur = None
        if b'"type":"text"' not in rec and b'"content":"' not in rec:
            continue
        got = {k for k, n in enumerate(needles) if n in rec}
        if not got:
            continue
        if cur is None:
            cur = {"first": i, "last": i, "seen": set()}
        cur["last"] = i
        cur["seen"] |= got
if not done:
    close(cur)
if best is None:
    sys.exit(0)
lo, hi = max(0, best["first"] - 2), min(len(records) - 1, best["last"] + 2)
sys.stdout.buffer.write(b"\n".join(reversed(records[lo:hi + 1])))
`;

function needles(lines) {
  const out = new Set();
  for (const l of lines) {
    for (const run of l.text.split(/[^A-Za-z ]+/)) {
      const r = run.trim().replace(/\s+/g, " ");
      if (r.length >= 20 && r.split(" ").length >= 4) out.add(r);
    }
  }
  return [...out].slice(0, 300);
}

// A chat's text isn't readable from another mod, so the messages a shown chat has on screen come from its transcript.
async function chatTokens(lines) {
  const tab = focused()?.tab;
  const chats = shared("herdr-chat:chats") ?? {};
  const shown = panes().filter((p) => p.mod === "herdr-chat" && p.tab === tab).map((p) => chats[p.pane]).filter((c) => c?.session && (c.backend ?? "claude") === "claude");
  const find = needles(lines).join("\n");
  if (!shown.length || !find) return [];
  const reads = shown.map((c) => exec("python3", ["-c", VISIBLE, c.session, find], { on: c.machine ?? null, timeout: 3000 }).catch(() => null));
  const out = new Set();
  const add = (text) => { for (const t of tokens(text)) if (t.text.length >= 8) out.add(t.text); };
  for (const r of await Promise.all(reads)) {
    for (const line of (r?.stdout ?? "").split("\n")) {
      // Tool calls and their output show collapsed in a chat; only message text is on screen.
      if (!line.includes('"type":"text"') && !line.includes('"role":"user","content":"')) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const content = entry?.message?.content;
      if (typeof content === "string") add(content);
      else if (Array.isArray(content)) for (const b of content) if (b?.type === "text" && typeof b.text === "string") add(b.text);
    }
  }
  return [...out];
}

// Where needle sits in hay (the window with fewest differing characters), or -1 past the slack.
function locate(hay, needle) {
  const at = hay.indexOf(needle);
  if (at >= 0) return at;
  let best = -1, bestD = slack(needle) + 1;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let d = 0;
    for (let j = 0; j < needle.length && d < bestD; j++) if (hay[i + j] !== needle[j]) d++;
    if (d < bestD) { best = i; bestD = d; }
  }
  return best;
}

const below = (a, b) => Math.abs(b.y - (a.y + a.h * 1.6)) < a.h * 1.1;

// A token only stretches an OCR piece when the screen shows it wrapping: the piece's line runs into the token's next
// characters on the line below, or picks up from the line above. Returns how many characters differ there, or Infinity.
function continues(m, token, lines) {
  const cx = m.x + m.w / 2, cy = m.y + m.h / 2;
  const line = lines.find((l) => cx >= l.x && cx <= l.x + l.w && cy >= l.y && cy <= l.y + l.h);
  const at = line?.text.indexOf(m.text) ?? -1;
  if (at < 0) return Infinity;
  let best = Infinity;
  const compare = (hay, needle) => {
    const d = within(hay, needle);
    if (d <= slack(needle)) best = Math.min(best, d);
  };
  const tail = line.text.slice(at).trimEnd();
  const t = locate(token, tail);
  const rest = t >= 0 ? token.slice(t + tail.length) : "";
  if (rest) {
    for (const l of lines) {
      const next = l.text.trim();
      const after = rest.slice(0, next.length);
      if (after && below(line, l)) compare(next.slice(0, after.length + 2), after);
    }
  }
  const head = (line.text.slice(0, at + m.text.length) + /^\S*/.exec(line.text.slice(at + m.text.length))[0]).trimStart();
  const h = locate(token, head);
  if (h > 0) {
    const before = token.slice(Math.max(0, h - 16), h);
    for (const l of lines) if (below(l, line)) compare(l.text.trim().slice(-(before.length + 2)), before);
  }
  return best;
}

// OCR misreads monospace now and then (l/1, O/0) and sees a wrapped URL as separate lines; terminal and chat text are the truth.
function correct(matches, lines, chat) {
  const toks = terminalTokens();
  const exact = new Set([...toks.map((t) => t.text), ...chat]);
  const used = new Set();
  let names = null;
  for (const m of matches) {
    if (exact.has(m.text)) continue;
    let best = null, bestD = slack(m.text) + 1;
    for (const t of [...toks, ...chat.map((text) => ({ text, chat: true }))]) {
      const longer = t.text.length - m.text.length;
      if (Math.abs(longer) <= slack(m.text)) {
        const d = distance(m.text, t.text);
        if (d < bestD) { best = t; bestD = d; }
      } else if (longer > 0 && (t.wrapped || t.chat)) {
        if (locate(t.text, m.text) < 0) continue;
        const d = within(t.text, m.text) + continues(m, t.text, lines);
        if (d < bestD) { best = { ...t, wrapped: true }; bestD = d; }
      }
    }
    if (best) {
      m.text = best.text;
      m.wrapped = best.wrapped;
      if (best.wrapped) used.add(best.text);
      continue;
    }
    names ??= known();
    const near = names.filter((n) => Math.abs(n.length - m.text.length) <= slack(m.text)).map((n) => [n, distance(m.text, n)]).sort((a, b) => a[1] - b[1])[0];
    if (near && near[1] <= slack(m.text)) m.text = near[0];
    else if (m.cut) m.text = complete(m, names) ?? m.text;
  }
  return [...used];
}

// Rows of a wrapped token that matched nothing on their own (the tail of a URL) still get its box.
function fragments(hints, lines, wrapped) {
  const out = [];
  // OCR boxes of neighbouring rows can touch, so only a real vertical overlap counts.
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w
    && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > Math.min(a.h, b.h) * 0.3;
  for (const l of [...lines].sort((a, b) => a.y - b.y)) {
    const s = l.text.trim();
    // The last row of a wrapped URL in a chat can go on with words; the URL is its first one.
    const seg = s.split(/\s+/)[0];
    if (seg.length < 6) continue;
    const owner = wrapped.find((w) => within(w, seg) <= slack(seg) && [...hints, ...out].some((h) => h.text === w && (below(h, l) || below(l, h))));
    if (!owner || hints.some((h) => overlaps(h, l))) continue;
    const label = hints.find((h) => h.text === owner).label;
    out.push({ text: owner, x: l.x, y: l.y, w: l.w * (seg.length / s.length), h: l.h, label, fragment: true });
  }
  return out;
}

// The opposite hue of the shown space's machine color, so hints never blend into that machine's chrome.
function highlight(t) {
  const machine = spaces().find((x) => x.active)?.machine ?? "local";
  const hex = (shared("machine.colors") ?? {})[machine] ?? t.accent;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 180 + 360) % 360;
  const sat = 0.85, light = 0.62;
  const c = (1 - Math.abs(2 * light - 1)) * sat, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = light - c / 2;
  const [R, G, B] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  const out = [R, G, B].map((v) => Math.round((v + m) * 255));
  const ink = 0.2126 * out[0] + 0.7152 * out[1] + 0.0722 * out[2] > 140 ? "#141414" : "#ffffff";
  return { color: `#${out.map((v) => v.toString(16).padStart(2, "0")).join("")}`, ink };
}

function labels(n) {
  if (n <= ALPHABET.length) return [...ALPHABET.slice(0, n)];
  const out = [];
  for (const a of ALPHABET) for (const b of ALPHABET) out.push(a + b);
  return out.slice(0, n);
}

// Asks the warm OCR server, else builds the helper if main.swift changed, starts a server and reads directly.
const OCR = String.raw`
dir=$1 src=$2 req=$3 shot=$4
mkdir -p "$dir" && herdr-app shot "$shot" >/dev/null || { echo "window shot failed" >&2; exit 3; }
v=$(stat -f %m "$src" 2>/dev/null || stat -c %Y "$src")
bin="$dir/ocr-$v" sock="$dir/ocr-$v.sock"
ask() { [ -S "$sock" ] && out=$(printf '%s\n' "$req" | nc -U "$sock" 2>/dev/null) && [ -n "$out" ] && case $out in '{"error"'*) false;; *) printf '%s' "$out";; esac; }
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
exec "$bin" --request "$req"
`;

// Asking the running Chrome is instant; `open -na` boots a second Chrome (~2.5 s) just to hand the URL over.
const INCOGNITO = `on run argv
tell application "Google Chrome"
set w to make new window with properties {mode:"incognito"}
set URL of active tab of w to item 1 of argv
activate
end tell
end run`;

async function incognito(url) {
  const r = await exec("osascript", ["-e", INCOGNITO, url], { timeout: 5000 }).catch(() => null);
  if (r?.code !== 0) exec("open", ["-na", "Google Chrome", "--args", "--incognito", url]);
}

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
      if (this.state !== "ready") cx.timer.after(this.state === "empty" ? 900 : 5000, () => this.dismiss());
    });
  }

  async read(cx) {
    const dir = `${home()}/.cache/herdr-quick-select`;
    const shot = `${dir}/shot.png`;
    cx.timer.after(1500, () => { if (this.state === "shooting") { this.slow = true; cx.notify(); } });
    const req = JSON.stringify({ image: shot, patterns: PATTERNS, lines: true });
    const t0 = Date.now();
    const r = await exec("env", [`HERDR_APP_HOME=${appHome()}`, "sh", "-c", OCR, "_", dir, `${appHome()}/mods/quick-select/ocr/main.swift`, req, shot], { timeout: 180000 });
    if (r.code !== 0) throw new Error(`ocr: ${r.stderr.trim().split("\n").pop()}`);
    const out = JSON.parse(r.stdout);
    if (out.error) throw new Error(`ocr: ${out.error}`);
    const scale = this.size ? out.width / this.size.width : 2;
    const px = (b) => ({ x: b.x / scale, y: b.y / scale, w: b.w / scale, h: b.h / scale });
    const matches = out.matches.map((m) => ({ text: m.text, kind: m.kind, cut: m.cut, ...px(m) }));
    const lines = (out.lines ?? []).map((l) => ({ text: l.text, ...px(l) }));
    const t1 = Date.now();
    const wrapped = correct(matches, lines, await chatTokens(lines).catch(() => []));
    const t2 = Date.now();
    exec("sh", ["-c", 'printf "%s ocr=%s chat=%s\\n" "$(date +%FT%T)" "$1" "$2" >> "$3"', "_", String(t1 - t0), String(t2 - t1), `${dir}/timing.log`]);
    matches.sort((a, b) => b.y - a.y || a.x - b.x);
    const byText = new Map();
    for (const m of matches) if (!byText.has(m.text)) byText.set(m.text, byText.size);
    const names = labels(byText.size);
    const hints = matches.map((m) => ({ ...m, label: names[byText.get(m.text)] }));
    // A wrapped token's label goes on its first row only.
    for (const h of hints) h.fragment = Boolean(h.wrapped && hints.some((o) => o !== h && o.wrapped && o.text === h.text && o.y < h.y && below(o, h)));
    this.hints = [...hints, ...fragments(hints, lines, wrapped)];
  }

  dismiss() {
    if (this.closed) return;
    this.closed = true;
    closeOverlay(props().overlay);
  }

  // Shift pastes into the focused terminal; Option opens a URL in a Chrome incognito window.
  pick(hint, mode, cx) {
    cx.write_to_clipboard(hint.text);
    this.dismiss();
    if (mode === "paste") cx.timer.after(60, () => run("terminal.paste"));
    if (mode === "incognito" && /^https?:\/\//.test(hint.text)) incognito(hint.text);
  }

  key(e, cx) {
    cx.stop_propagation();
    if (e.keystroke === "escape") return this.dismiss();
    if (this.state !== "ready") return;
    if (e.keystroke === "backspace") { this.typed = this.typed.slice(0, -1); return cx.notify(); }
    // Option turns letters into symbols (å, ß), so read the key printed on the keycap, not the character typed.
    const k = (e.key ?? "").toLowerCase();
    if (k.length !== 1 || !ALPHABET.includes(k)) return;
    const mode = e.modifiers?.alt ? "incognito" : e.modifiers?.shift ? "paste" : "copy";
    if (!this.typed || mode !== "copy") this.mode = mode;
    const typed = this.typed + k;
    const hit = this.hints.find((h) => h.label === typed);
    if (hit) return this.pick(hit, this.mode, cx);
    this.typed = this.hints.some((h) => h.label.startsWith(typed)) ? typed : "";
    cx.notify();
  }

  bar(t, ...items) {
    return div().absolute().bottom(28).left(0).right(0).flex().justify_center()
      .child(div().flex().items_center().gap(10).px(14).py(7).rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_lg()
        .text_size(12.5).text_color(t.muted).children(items));
  }

  render() {
    const t = theme();
    const mono = settings().font_family ?? "JetBrains Mono";
    const root = div().id("quick-select").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size) => { this.size = size; })
      .on_mouse_down("left", () => this.dismiss())
      .size_full().relative();
    if (this.state === "shooting") {
      return this.slow ? root.child(this.bar(t, svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900),
        div().text_color(t.foreground).child("Loading text recognition, the first run after an update takes up to a minute"))) : root;
    }
    if (this.state !== "ready") {
      return root.child(this.bar(t, div().text_color(this.state === "error" ? t.blocked : t.foreground)
        .child(this.state === "empty" ? "Nothing to select here" : `Quick select failed: ${this.error}`)));
    }
    const width = this.size?.width ?? 0;
    const hl = this.hl ??= highlight(t);
    for (const h of this.hints) {
      if (!h.label.startsWith(this.typed)) continue;
      root.child(div().absolute().left(h.x - 2).top(h.y - 1).w(h.w + 4).h(h.h + 2).rounded(3)
        .bg(`${hl.color}33`).border_1().border_color(`${hl.color}cc`));
      if (h.fragment) continue;
      const size = Math.max(11, Math.min(16, h.h * 0.85));
      const chip = div().absolute().top(h.y - 2).h(h.h + 4).px(4).rounded(4).flex().items_center()
        .bg(hl.color).text_color(hl.ink).text_size(size).font_weight(800).font_family(mono)
        .child(this.typed
          ? div().flex().child(div().text_color(`${hl.ink}80`).child(this.typed)).child(h.label.slice(this.typed.length))
          : h.label);
      root.child(h.x > 24 ? chip.right(width - h.x + 4) : chip.left(h.x - 4));
    }
    return root;
  }
}
