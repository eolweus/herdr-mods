import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, exec, layout, machines, run, shared, theme } from "herdr";

// Written by ~/.claude/statusline-command.sh each time a Claude Code status line renders.
const CLAUDE = "$HOME/.cache/claude-usage.json";
// Written by the herdr-chat engine from `agy -p /usage` every few minutes.
const GEMINI = "$HOME/.cache/gemini-usage.json";
const WINDOWS = [["five_hour", "5h"], ["seven_day", "Week"]];
const GEMINI_WINDOWS = { "5h": "5h", weekly: "Week" };
const ENGINE = `-H "Authorization: Bearer $(cat ~/.config/herdr-chat/token 2>/dev/null)" http://127.0.0.1:\${HERDR_CHAT_PORT:-7777}`;
const PENDING = `curl -sf -m 4 ${ENGINE}/api/pending`;
const HELD_MS = 5000;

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

async function readJson(path) {
  try {
    const r = await exec("sh", ["-c", `cat "${path}"`], { timeout: 5000 });
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

export default class Usage extends View {
  init(_props, cx) {
    this.claude = null;
    this.gemini = null;
    if (checking()) return;
    const read = (cx) => cx.spawn(async (cx) => {
      this.claude = (await readJson(CLAUDE)) ?? this.claude;
      this.gemini = (await readJson(GEMINI)) ?? this.gemini;
      cx.notify();
    });
    read(cx);
    cx.timer.every(30000, read);
    // Handoffs held for approval on any machine take this spot until answered.
    this.held = [];
    this.busy = new Set();
    const poll = (cx) => cx.spawn(async (cx) => {
      const names = [null, ...machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name)];
      const found = await Promise.all(names.map(async (on) => {
        try {
          const r = await exec("sh", ["-c", PENDING], { ...(on ? { on } : {}), timeout: 8000 });
          return (JSON.parse(r.stdout).held ?? []).map((h) => ({ ...h, machine: on }));
        } catch { return []; }
      }));
      this.held = found.flat().filter((h) => !this.busy.has(h.id)).sort((a, b) => String(a.created).localeCompare(String(b.created)));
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
        await exec("sh", ["-c", `curl -sf -m 10 -X POST -H 'Content-Type: application/json' --data '${body}' ${ENGINE}/api/board/approve`], { ...(h.machine ? { on: h.machine } : {}), timeout: 15000 });
      } catch {}
      cx.timer.after(HELD_MS * 2, () => this.busy.delete(h.id));
      cx.notify();
    });
  }

  // The local engine calls itself "mac"; machine colors call this computer "local".
  color(machine, t) {
    const c = shared("machine.colors") ?? {};
    return c[machine] ?? (machine === "mac" ? c.local : null) ?? t.accent;
  }

  heldStack(t) {
    const n = this.held.length;
    this.at = Math.min(this.at ?? 0, n - 1);
    const h = this.held[this.at];
    const from = String(h.from ?? "").split("/")[0] || "?";
    const title = h.title || String(h.body ?? "").split("\n").find((l) => l.trim()) || "Handoff";
    const why = String(h.state?.held ?? "waiting for you").replace(/^handoffs to \S+ wait for your approval$/, "needs your approval");
    const ago = (() => {
      const s = Math.max(0, (Date.now() - Date.parse(h.created)) / 1000);
      return Number.isFinite(s) ? (s < 60 ? "just now" : `${left(s)} ago`) : "";
    })();
    const depth = Math.min(n - 1, 2);
    const step = (d) => (_e, cx) => { this.at = (this.at + d + n) % n; cx.notify(); };
    const arrow = (id, glyph, d) => div().id(id).size(18).flex().items_center().justify_center().rounded(4).cursor_pointer()
      .text_size(12).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(step(d)).child(glyph);
    const btn = (id, label, kind, fn) => div().id(id).h(26).px(10).flex().items_center().justify_center().rounded(6).cursor_pointer().text_size(12)
      .when(kind === "primary", (el) => el.flex_1().bg(t.solid).text_color(t.solid_foreground).font_semibold())
      .when(kind === "danger", (el) => el.flex_1().bg(t.raised).text_color(t.blocked).border_1().border_color(t.border))
      .when(kind === "quiet", (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
      .when(kind !== "quiet", (el) => el.hover((s) => s.opacity(0.85))).on_click(fn).child(label);
    const front = v_flex().w_full().gap(7).p(10).rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_md()
      .child(h_flex().gap(7).items_center()
        .child(div().size(18).flex_none().rounded(9).bg(this.color(from, t)).flex().items_center().justify_center()
          .text_size(10).font_semibold().text_color(t.solid_foreground).child(from[0].toUpperCase()))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(`${from} → ${h.machine ?? "mac"}${ago ? ` · ${ago}` : ""}`))
        .when(n > 1, (el) => el.child(h_flex().flex_none().items_center().gap(1)
          .child(arrow("held-prev", "‹", -1))
          .child(div().text_size(11).text_color(t.foreground).font_semibold().child(`${this.at + 1} of ${n}`))
          .child(arrow("held-next", "›", 1)))))
      .child(v_flex().gap(2)
        .child(div().truncate().text_size(13).font_semibold().text_color(t.foreground).child(title))
        .child(h_flex().gap(5).items_center().min_w(0)
          .child(div().size(6).flex_none().rounded(3).bg(t.blocked))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(why))))
      .child(h_flex().gap(6).items_center()
        .child(btn(`held-ok-${h.id}`, "Approve", "primary", (_e, cx) => this.decide(h, true, cx)))
        .child(btn(`held-no-${h.id}`, "Reject", "danger", (_e, cx) => this.decide(h, false, cx)))
        .child(btn(`held-see-${h.id}`, "Details", "quiet", () => run("layout.select", { stack: "work-stack", child: "needs-view" }))));
    const peeks = Array.from({ length: depth }, (_, i) => depth - i).map((d) => div().absolute().left(d * 7).right(d * 7).top(d * 5).bottom(depth * 5 - d * 5 - 0)
      .rounded(10).bg(t.popover).border_1().border_color(t.border).opacity(1 - d * 0.25));
    return v_flex().w_full().relative().pb(depth * 5).children([...peeks, front]);
  }

  sections(now) {
    const out = [];
    const claude = WINDOWS.flatMap(([key, label]) => {
      const w = this.claude?.rate_limits?.[key];
      return w ? [row(label, w.used_percentage, w.resets_at, now)] : [];
    });
    if (claude.length) out.push({ title: "Claude usage", at: this.claude.at, rows: claude });
    // Antigravity groups models under shared limits; a group nobody has used has no reset time.
    const groups = (this.gemini?.groups ?? []).filter((g) => g.windows?.some((w) => w.resets_at || w.used_percentage));
    const gemini = groups.flatMap((g) => g.windows.map((w) => row(
      `${groups.length > 1 ? `${g.name.replace(/ models$/i, "")} · ` : ""}${GEMINI_WINDOWS[w.window] ?? w.window}`, w.used_percentage, w.resets_at, now)));
    if (gemini.length) out.push({ title: "Antigravity usage", at: this.gemini.at, rows: gemini });
    return out;
  }

  render() {
    const t = theme();
    const narrow = (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
    const now = Date.now() / 1000;
    const sections = this.sections(now);
    if (this.held?.length && !narrow) return v_flex().size_full().bg(t.chrome).justify_end().px(10).pb(10).child(this.heldStack(t));
    if (this.held?.length) {
      return v_flex().size_full().bg(t.chrome).items_center().justify_end().pb(8)
        .child(div().id("held-narrow").size(22).rounded(11).bg(t.blocked).flex().items_center().justify_center().cursor_pointer()
          .text_size(11).font_semibold().text_color(t.solid_foreground).on_click(() => run("layout.select", { stack: "work-stack", child: "needs-view" }))
          .child(String(this.held.length)));
    }
    if (!sections.length) return div().size_full().bg(t.chrome);
    const color = (p) => (p >= 90 ? t.blocked : p >= 70 ? t.working : t.accent);
    if (narrow) {
      return v_flex().size_full().bg(t.chrome).items_center().justify_end().pb(6).gap(2)
        .children(sections.flatMap((s) => s.rows).map((r) => div().text_size(10.5).font_semibold().text_color(color(r.pct)).child(`${Math.round(r.pct)}%`)));
    }
    return v_flex().size_full().bg(t.chrome).justify_end().px(16).pb(10).gap(12)
      .children(sections.map((s) => {
        const stale = s.at && now - s.at > 6 * 3600;
        return v_flex().gap(7)
          .child(h_flex().justify_between().text_size(11).text_color(t.dim)
            .child(s.title)
            .when(Boolean(stale), (el) => el.child(`as of ${left(now - s.at)} ago`)))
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
