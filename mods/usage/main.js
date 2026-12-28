import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Popover } from "gpui-base";
import * as fs from "fs/promises";
import { appHome, checking, exec, layout, machines, panes, readTextFile, run, shared, spaces, theme, watchFolder } from "herdr";

// What herdr-chat calls this computer (~/.config/herdr-chat/machine, else its host name).
const localName = () => shared("herdr-chat.machine") ?? "local";

// Written by ~/.claude/statusline-command.sh each time a Claude Code status line renders.
const CLAUDE = "$HOME/.cache/claude-usage.json";
// Written by the herdr-chat engine from `agy -p /usage` every few minutes.
const GEMINI = "$HOME/.cache/gemini-usage.json";
const WINDOWS = [["five_hour", "5h"], ["seven_day", "Week"]];
const GEMINI_WINDOWS = { "5h": "5h", weekly: "Week" };
// Codex logs its limits into each session; the newest session that has them wins.
const CODEX = `find "$HOME/.codex/sessions" -name 'rollout-*.jsonl' -mtime -35 -exec ls -t {} + 2>/dev/null | head -8 | while read -r f; do l=$(grep -F '"rate_limits":{"' "$f" | tail -1); [ -n "$l" ] && { printf '%s' "$l"; break; }; done`;
const SHOW = ["claude", "codex", "antigravity"];
const ENGINE = `-H "Authorization: Bearer $(cat ~/.config/herdr-chat/token 2>/dev/null)" http://127.0.0.1:\${HERDR_CHAT_PORT:-7777}`;
const PENDING = `curl -sf -m 4 ${ENGINE}/api/pending`;
const HELD_MS = 5000;
const CARD = 146, PEEK = 7, PAD = 10, GAP = 8, HEAD = 36, WIDE = 320, MAX_SHOWN = 4;
const MOTION = { duration: 260, easing: "ease-out" };

function own(node) {
  if (node?.content?.mod === "usage") return node;
  for (const c of node?.children ?? []) {
    const hit = own(c);
    if (hit) return hit;
  }
  return null;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) {
    const hit = find(c, id);
    if (hit) return hit;
  }
  return null;
}

const left = (secs) => {
  const d = Math.floor(secs / 86400), h = Math.floor((secs % 86400) / 3600), m = Math.max(1, Math.floor((secs % 3600) / 60));
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};

// Past its reset a window starts over, even if nothing has written the cache since.
function row(label, used, resets, now) {
  const reset = resets && resets <= now;
  const pct = reset ? 0 : Math.max(0, Math.min(100, used ?? 0));
  return { label, pct, until: reset || !resets ? null : resets - now };
}

// A handoff's chat titles itself after its prompt, which opens with the handoff's id.
const named = (s) => { const n = String(s ?? "").split("\n")[0].trim(); return n && !/^(re: )?Handoff \d{8}T\d{6}-\w+/.test(n) ? n : null; };

// "munin/chat:<key>" to the chat's title, from the sidebar's handoffs and herdr-chat's open chats.
function chatNames() {
  const handoffs = shared("handoffs") ?? [], chats = shared("herdr-chat:chats") ?? {};
  const tabs = new Map(spaces().flatMap((s) => s.tabs ?? []).map((x) => [x.id, x]));
  const tabOf = new Map(panes().map((p) => [p.pane, tabs.get(p.tab)]));
  const here = (m) => (!m || m === localName() ? null : m);
  return (addr) => {
    const [, machine, key] = /^([^/]+)\/chat:(.+)$/.exec(addr ?? "") ?? [];
    if (!key) return null;
    const same = (x) => x?.key === key && here(x.machine) === here(machine);
    const sent = named(handoffs.find(same)?.title);
    if (sent) return sent;
    const open = Object.entries(chats).filter(([, c]) => same(c)).sort(([a], [b]) => tabOf.has(b) - tabOf.has(a));
    for (const [pane, c] of open) {
      const tab = tabOf.get(pane);
      const name = named(c.handoffTitle) ?? named(tab?.named ? tab.name : null) ?? named(c.title);
      if (name) return name;
    }
    return null;
  };
}

async function readJson(path) {
  try {
    const r = await exec("sh", ["-c", `cat "${path}"`], { timeout: 5000 });
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

async function readCodex() {
  try {
    const r = await exec("sh", ["-c", CODEX], { timeout: 10000 });
    const e = JSON.parse(r.stdout);
    const at = Date.parse(e.timestamp) / 1000;
    const windows = ["primary", "secondary"].map((k) => e.payload?.rate_limits?.[k]).filter(Boolean)
      .map((w) => ({ minutes: w.window_minutes, used: w.used_percent, resets: w.resets_at ?? (w.resets_in_seconds != null ? at + w.resets_in_seconds : null) }));
    return windows.length ? { at, windows } : null;
  } catch {
    return null;
  }
}

const span = (min) => ({ 300: "5h", 10080: "Week", 43200: "Month" })[min] ?? (min % 1440 ? `${Math.round(min / 60)}h` : `${min / 1440}d`);

// Defaults come from mod.json's "settings"; mod-settings/usage.json overrides them.
async function readSettings() {
  const out = {};
  try {
    for (const s of JSON.parse(await readTextFile(`${appHome()}/mods/usage/mod.json`)).settings ?? []) out[s.key] = s.default;
  } catch {}
  try { Object.assign(out, JSON.parse(await readTextFile(`${appHome()}/mod-settings/usage.json`))); } catch {}
  out.loaded = true;
  return out;
}

export default class Usage extends View {
  init(_props, cx) {
    this.claude = null;
    this.gemini = null;
    this.codex = null;
    this.settings = { show: SHOW };
    if (checking()) return;
    const read = (cx) => cx.spawn(async (cx) => {
      const [settings, claude, gemini, codex] = await Promise.all([readSettings(), readJson(CLAUDE), readJson(GEMINI), readCodex()]);
      this.claude = claude ?? this.claude;
      this.gemini = gemini ?? this.gemini;
      this.codex = codex ?? this.codex;
      this.settings = settings;
      cx.notify();
    });
    read(cx);
    cx.timer.every(30000, read);
    cx.spawn(async (cx) => {
      const dir = `${appHome()}/mod-settings`;
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      for (;;) {
        // The 30s read still picks settings up if the watch can't run.
        try { await watchFolder(dir); } catch { return; }
        this.settings = await readSettings();
        cx.notify();
      }
    });
    // Handoffs held for approval on any machine take this spot until answered.
    this.held = [];
    this.busy = new Set();
    this.pop = 0;
    const poll = (cx) => cx.spawn(async (cx) => {
      const names = [null, ...machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name)];
      const found = await Promise.all(names.map(async (on) => {
        try {
          const r = await exec("sh", ["-c", PENDING], { ...(on ? { on } : {}), timeout: 8000 });
          return (JSON.parse(r.stdout).held ?? []).map((h) => ({ ...h, machine: on }));
        } catch { return []; }
      }));
      this.loaded = true;
      this.held = found.flat().filter((h) => !this.busy.has(h.id)).sort((a, b) => String(a.created).localeCompare(String(b.created)));
      if (this.held.length) {
        const nameOf = chatNames();
        for (const h of this.held) { h.sender = nameOf(h.from); h.receiver = nameOf(h.to); }
      }
      if (this.held.length < 2 && this.pop) this.pop = 0;
      cx.notify();
    });
    poll(cx);
    cx.timer.every(HELD_MS, poll);
  }

  decide(h, approve, cx) {
    if (!/^[\w-]{6,64}$/.test(h.id)) return;
    this.busy.add(h.id);
    this.held = this.held.filter((x) => x.id !== h.id);
    cx.notify();
    const body = JSON.stringify({ id: h.id, approve });
    cx.spawn(async (cx) => {
      try {
        await exec("sh", ["-c", `curl -sf -m 10 -X POST -H 'Content-Type: application/json' --data '${body}' ${ENGINE}/api/messages/approve`], { ...(h.machine ? { on: h.machine } : {}), timeout: 15000 });
      } catch {}
      cx.timer.after(HELD_MS * 2, () => this.busy.delete(h.id));
      cx.notify();
    });
  }

  // Engines call this computer by its name; machine colors call it "local".
  color(machine, t) {
    const c = shared("machine.colors") ?? {};
    return c[machine] ?? (machine === localName() ? c.local : null) ?? t.accent;
  }

  info(h) {
    const from = String(h.from ?? "").split("/")[0] || "?";
    const lines = String(h.body ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    const to = String(h.to ?? "").split("/")[0] || "?";
    const sender = h.sender ?? (h.dm ? named(h.title) : null) ?? (h.by ? `@${h.by}` : null);
    // A message is titled after the chat that sent it, a handoff after its task.
    const title = h.dm ? sender ?? `A chat on ${from}` : named(h.title) ?? lines.shift() ?? "Handoff";
    const route = h.dm ? `to ${h.receiver ?? `a chat on ${to}`}` : sender ? `from ${sender}` : `to ${h.receiver ?? to}`;
    const secs = (Date.now() - Date.parse(h.created)) / 1000;
    const ago = !Number.isFinite(secs) ? "" : secs < 60 ? "now" : `${left(secs)} ago`;
    const why = String(h.state?.held ?? "").replace(/^handoffs to \S+ wait for your approval$/, "") || null;
    return { from, title, route, preview: lines.join(" "), ago, why };
  }

  // One notification, a fixed height so the stack and the popover can move it by its corners.
  card(h, t, more = 0) {
    const { from, title, route, preview, ago, why } = this.info(h);
    const btn = (id, label, primary, fn) => div().id(id).flex_1().h(28).flex().items_center().justify_center().rounded(8).cursor_pointer()
      .text_size(12).font_semibold().bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_click((e, cx) => { cx.stop_propagation(); fn(e, cx); }).child(label);
    return v_flex().id(`held-${h.id}`).size_full().justify_between().px(11).py(10).rounded(14).bg(t.popover).border_1().border_color(t.border).shadow_lg().overflow_hidden()
      .child(v_flex().gap(6)
        .child(h_flex().gap(6).items_center()
          .child(div().size(16).flex_none().rounded(5).bg(this.color(from, t)).flex().items_center().justify_center()
            .text_size(9).font_semibold().text_color(t.solid_foreground).child(from[0].toUpperCase()))
          .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(`HANDOFF · ${from.toUpperCase()}`))
          .child(div().flex_none().text_size(10).text_color(t.dim).child(ago))
          .when(more > 0, (el) => el.child(div().id(`held-more-${h.id}`).flex_none().px(6).rounded(8).bg(t.blocked).text_size(10).font_semibold()
            .text_color(t.solid_foreground).opacity(this.pop === 2 ? 0 : 1).transition("opacity", MOTION).child(`+${more}`))))
        .child(v_flex().gap(1)
          .child(div().truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
          .child(div().truncate().text_size(11.5).text_color(t.foreground).child(route))
          .when(Boolean(preview) && !why, (el) => el.child(div().truncate().text_size(11.5).text_color(t.muted).child(preview)))
          .when(Boolean(why), (el) => el.child(div().truncate().text_size(11).text_color(t.blocked).child(why)))))
      .child(h_flex().gap(6)
        .child(btn(`held-no-${h.id}`, "Reject", false, (_e, cx) => this.decide(h, false, cx)))
        .child(btn(`held-ok-${h.id}`, "Approve", true, (_e, cx) => this.decide(h, true, cx))))
      .on_click((_e, cx) => {
        if (this.held.length > 1 && !this.pop) return this.expand(cx);
        this.details(cx);
      });
  }

  details(cx) {
    this.collapse(cx);
    run("layout.select", { stack: "work-stack", child: "needs-view" });
  }

  // Mounted at the stack's own geometry first, so the transitions have somewhere to start from.
  expand(cx) {
    this.pop = 1;
    cx.notify();
    cx.timer.after(16, (cx) => { if (this.pop === 1) { this.pop = 2; cx.notify(); } });
  }

  collapse(cx) {
    if (this.pop !== 2) return;
    this.pop = 1;
    cx.notify();
    cx.timer.after(MOTION.duration, (cx) => { if (this.pop === 1) { this.pop = 0; cx.notify(); } });
  }

  // Where each card sits, collapsed into the stack or fanned out, in the popover's own coordinates.
  geometry(w0) {
    const n = this.held.length, shown = Math.min(n, MAX_SHOWN), depth = Math.min(n - 1, 2);
    const h0 = CARD + depth * PEEK, w1 = Math.max(w0, WIDE), h1 = PAD + HEAD + shown * (CARD + GAP) - GAP + PAD;
    const open = this.pop === 2;
    const box = open ? { w: w1, h: h1 } : { w: w0, h: h0 };
    const cards = Array.from({ length: shown }, (_, k) => {
      if (open) return { left: PAD, top: h1 - PAD - CARD - k * (CARD + GAP), w: w1 - 2 * PAD, h: CARD, fade: 1, show: 1 };
      const d = Math.min(k, depth);
      return { left: d * 9, top: d * PEEK * 3, w: w0 - d * 18, h: CARD - d * PEEK * 2, fade: k > depth ? 0 : 1 - d * 0.3, show: k ? 0 : 1 };
    });
    return { box, cards, shown, n };
  }

  popover(t, w0) {
    const { box, cards, shown, n } = this.geometry(w0);
    const open = this.pop === 2;
    const newest = this.held.slice(-shown).reverse();
    const moved = (el, g) => el.left(g.left).top(g.top).w(g.w).h(g.h)
      .transition("left", MOTION).transition("top", MOTION).transition("width", MOTION).transition("height", MOTION);
    const layers = newest.map((h, k) => moved(div().id(`held-pop-${h.id}`).absolute(), cards[k]).opacity(cards[k].fade).transition("opacity", MOTION)
      .child(k ? div().size_full().relative()
        .child(div().absolute().inset_0().rounded(14).bg(t.popover).border_1().border_color(t.border).shadow_md())
        .child(div().id(`held-pop-in-${h.id}`).size_full().opacity(cards[k].show).transition("opacity", MOTION).child(this.card(h, t)))
        : this.card(h, t, open ? 0 : n - 1)));
    return div().id("held-pop").relative().w(box.w).h(box.h).transition("width", MOTION).transition("height", MOTION)
      .child(div().id("held-pop-bg").absolute().inset_0().rounded(18).bg(t.chrome).border_1().border_color(t.border).shadow_lg()
        .opacity(open ? 1 : 0).transition("opacity", MOTION))
      .child(h_flex().id("held-pop-head").absolute().left(PAD + 2).right(PAD).top(PAD).h(HEAD - 8).justify_between().items_center()
        .opacity(open ? 1 : 0).transition("opacity", MOTION)
        .child(div().text_size(12).font_semibold().text_color(t.foreground)
          .child(`${n} handoff${n === 1 ? "" : "s"} waiting${n > shown ? ` · newest ${shown}` : ""}`))
        .child(div().id("held-close").px(8).py(2).rounded(10).bg(t.raised).cursor_pointer().text_size(11).text_color(t.muted)
          .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.collapse(cx)).child("Close")))
      .children(layers.reverse());
  }

  // Like stacked notifications: the newest in front, older ones peeking out below. Clicked, it grows into a popover over the app.
  heldStack(t, w0) {
    const n = this.held.length, depth = Math.min(n - 1, 2);
    const behind = Array.from({ length: depth }, (_, i) => depth - i).map((d) => div().absolute().left(d * 9).right(d * 9).top(d * PEEK * 3).bottom((depth - d) * PEEK)
      .rounded(14).bg(t.popover).border_1().border_color(t.border).opacity(1 - d * 0.3).shadow_md());
    const stack = div().w_full().h(CARD + depth * PEEK).relative().opacity(this.pop ? 0 : 1)
      .children([...behind, div().absolute().left(0).right(0).top(0).h(CARD).child(this.card(this.held[n - 1], t, n - 1))]);
    return v_flex().w_full()
      .child(stack)
      .child(Popover.new("held-popover").anchor("bottom_left").open(this.pop > 0)
        .on_open_change((open, cx) => { if (!open) this.collapse(cx); })
        .trigger(div().w_full().h(0))
        .when(this.pop > 0, (el) => el.content(this.popover(t, w0))));
  }

  sections(now) {
    const out = [];
    const claude = WINDOWS.flatMap(([key, label]) => {
      const w = this.claude?.rate_limits?.[key];
      return w ? [row(label, w.used_percentage, w.resets_at, now)] : [];
    });
    const show = new Set(Array.isArray(this.settings.show) ? this.settings.show : SHOW);
    if (claude.length && show.has("claude")) out.push({ key: "claude", title: "Claude usage", at: this.claude.at, rows: claude });
    const codex = (this.codex?.windows ?? []).map((w) => row(span(w.minutes), w.used, w.resets, now));
    if (codex.length && show.has("codex")) out.push({ key: "codex", title: "Codex usage", at: this.codex.at, rows: codex });
    // Antigravity groups models under shared limits; a group nobody has used has no reset time.
    const groups = (this.gemini?.groups ?? []).filter((g) => g.windows?.some((w) => w.resets_at || w.used_percentage));
    const gemini = groups.flatMap((g) => g.windows.map((w) => row(
      `${groups.length > 1 ? `${g.name.replace(/ models$/i, "")} · ` : ""}${GEMINI_WINDOWS[w.window] ?? w.window}`, w.used_percentage, w.resets_at, now)));
    if (gemini.length && show.has("antigravity")) out.push({ key: "antigravity", title: "Antigravity usage", at: this.gemini.at, rows: gemini });
    return this.settings.hide_unused === false ? out : out.filter((sec) => sec.rows.some((r) => r.pct > 0));
  }

  // The block grows and shrinks with the sections shown; a held handoff card needs 188.
  fit(sections, narrow, cx) {
    const block = own(layout());
    if (!block?.id || narrow || !this.settings.loaded) return;
    const rows = sections.reduce((n, s) => n + s.rows.length, 0);
    const want = this.held?.length ? 188 : this.settings.compact && sections.length ? 56 : Math.max(40, 26 + sections.length * 64 - 12 + (rows - sections.length) * 31);
    if (block.size?.px === want || this.sized === want) return;
    this.sized = want;
    cx.timer.after(0, () => run("layout.resize", { id: block.id, px: want }));
  }

  // Kept in mod-settings/usage.json with the other settings, so an agent can flip it too.
  setCompact(on, cx) {
    this.settings = { ...this.settings, compact: on };
    cx.notify();
    cx.spawn(async () => {
      const file = `${appHome()}/mod-settings/usage.json`;
      let saved = {};
      try { saved = JSON.parse(await readTextFile(file)) ?? {}; } catch {}
      await fs.mkdir(`${appHome()}/mod-settings`, { recursive: true }).catch(() => {});
      await fs.writeFile(file, JSON.stringify({ ...saved, compact: on }, null, 2) + "\n").catch(() => {});
    });
  }

  // GPUI can't draw arcs, so each ring is a tiny SVG written once per percent and color.
  ring(pct, color, track, cx) {
    const p = Math.round(pct), rel = `data/usage/ring-${p}-${color.slice(1)}-${track.slice(1)}.svg`;
    this.rings ??= new Map();
    if (this.rings.get(rel) === true) return rel;
    if (!this.rings.has(rel)) {
      this.rings.set(rel, false);
      const c = 2 * Math.PI * 15;
      const body = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36"><circle cx="18" cy="18" r="15" fill="none" stroke="${track}" stroke-width="3"/>`
        + (p ? `<circle cx="18" cy="18" r="15" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${(c * p) / 100} ${c}" transform="rotate(-90 18 18)"/>` : "") + "</svg>";
      cx.spawn(async (cx) => {
        await fs.mkdir(`${appHome()}/data/usage`, { recursive: true }).catch(() => {});
        await fs.writeFile(`${appHome()}/${rel}`, body).catch(() => {});
        this.rings.set(rel, true);
        cx.notify();
      });
    }
    return null;
  }

  compact(sections, t, color, cx) {
    const icons = { claude: "icons/claude.svg", codex: "mods/usage/codex.svg", antigravity: "icons/antigravity.svg" };
    return h_flex().id("usage-compact").size_full().bg(t.chrome).items_center().px(16).gap(14).cursor_pointer()
      .tooltip("Show usage details").on_click((_e, cx) => this.setCompact(false, cx))
      .children(sections.map((s) => {
        const pct = Math.max(...s.rows.map((r) => r.pct));
        const ring = this.ring(pct, color(pct), t.border, cx);
        return h_flex().gap(6).items_center()
          .child(div().size(28).relative().flex_none()
            .when(Boolean(ring), (el) => el.child(image(ring).absolute().inset_0().size(28)))
            .child(div().absolute().inset_0().flex().items_center().justify_center()
              .child(svg(icons[s.key]).size(12).text_color(t.muted))))
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(`${Math.round(pct)}%`));
      }))
      .child(div().flex_1())
      .child(svg("mods/usage/expand.svg").size(13).text_color(t.dim));
  }

  render(cx) {
    const t = theme();
    const narrow = (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
    const now = Date.now() / 1000;
    const sections = this.sections(now);
    if (!checking()) this.fit(sections, narrow, cx);
    if (this.held?.length && !narrow) return v_flex().size_full().bg(t.chrome).justify_end().px(10).pt(8).pb(10).child(this.heldStack(t, (find(layout(), "sidebar")?.size?.px ?? 260) - 20));
    if (this.held?.length) {
      return v_flex().size_full().bg(t.chrome).items_center().justify_end().pb(8)
        .child(div().id("held-narrow").size(22).rounded(11).bg(t.blocked).flex().items_center().justify_center().cursor_pointer()
          .text_size(11).font_semibold().text_color(t.solid_foreground).on_click(() => run("layout.select", { stack: "work-stack", child: "needs-view" }))
          .child(String(this.held.length)));
    }
    if (!sections.length) return div().size_full().bg(t.chrome);
    const color = (p) => (p >= 90 ? t.blocked : p >= 70 ? t.working : t.accent);
    if (!narrow && this.settings.compact) return this.compact(sections, t, color, cx);
    if (narrow) {
      return v_flex().size_full().bg(t.chrome).items_center().justify_end().pb(6).gap(2)
        .children(sections.flatMap((s) => s.rows).map((r) => div().text_size(10.5).font_semibold().text_color(color(r.pct)).child(`${Math.round(r.pct)}%`)));
    }
    return v_flex().size_full().bg(t.chrome).justify_end().px(16).pb(10).gap(12)
      .children(sections.map((s, i) => {
        const stale = s.at && now - s.at > 6 * 3600;
        return v_flex().gap(7)
          .child(h_flex().gap(8).items_center().text_size(11).text_color(t.dim)
            .child(div().flex_1().child(s.title))
            .when(Boolean(stale), (el) => el.child(`as of ${left(now - s.at)} ago`))
            .when(i === 0, (el) => el.child(div().id("usage-collapse").p(2).rounded(4).cursor_pointer().tooltip("Minimize")
              .hover((x) => x.bg(t.hover)).on_click((_e, cx) => this.setCompact(true, cx))
              .child(svg("mods/usage/collapse.svg").size(12).text_color(t.dim)))))
          .children(s.rows.map((r) => v_flex().gap(4)
            .child(h_flex().justify_between().items_center().text_size(11.5)
              .child(div().text_color(t.muted).child(r.label))
              .child(h_flex().gap(6)
                .when(r.until != null, (el) => el.child(div().text_color(t.dim).child(`resets in ${left(r.until)}`)))
                .child(div().font_semibold().text_color(t.foreground).child(`${Math.round(r.pct)}%`))))
            .child(div().h(5).w_full().rounded(3).bg(t.border)
              .child(div().h_full().w(`${r.pct}%`).rounded(3).bg(color(r.pct))))));
      }));
  }
}
