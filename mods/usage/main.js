import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, closeOverlay, exec, layout, machines, openOverlay, props, run, shared, theme } from "herdr";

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
      this.loaded = true;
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

  info(h) {
    const from = String(h.from ?? "").split("/")[0] || "?";
    const lines = String(h.body ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    const title = h.title || lines.shift() || "Handoff";
    const secs = (Date.now() - Date.parse(h.created)) / 1000;
    const ago = !Number.isFinite(secs) ? "" : secs < 60 ? "now" : `${left(secs)} ago`;
    const why = String(h.state?.held ?? "").replace(/^handoffs to \S+ wait for your approval$/, "") || null;
    return { from, title, preview: lines.join(" "), ago, why };
  }

  // One notification. `quiet` draws it as a card further back in the stack: same size, no content.
  card(h, t, open, more = 0) {
    const { from, title, preview, ago, why } = this.info(h);
    const btn = (id, label, primary, fn) => div().id(id).flex_1().h(28).flex().items_center().justify_center().rounded(8).cursor_pointer()
      .text_size(12).font_semibold().bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).on_click((e, cx) => { cx.stop_propagation(); fn(e, cx); }).child(label);
    return v_flex().id(`held-${h.id}`).w_full().gap(6).px(11).py(10).rounded(14).bg(t.popover).border_1().border_color(t.border).shadow_lg()
      .child(h_flex().gap(6).items_center()
        .child(div().size(16).flex_none().rounded(5).bg(this.color(from, t)).flex().items_center().justify_center()
          .text_size(9).font_semibold().text_color(t.solid_foreground).child(from[0].toUpperCase()))
        .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(`HANDOFF · ${from.toUpperCase()}`))
        .child(div().flex_none().text_size(10).text_color(t.dim).child(ago))
        .when(more > 0, (el) => el.child(div().flex_none().px(6).rounded(8).bg(t.blocked).text_size(10).font_semibold().text_color(t.solid_foreground).child(`+${more}`))))
      .child(v_flex().gap(1)
        .child(div().truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
        .when(Boolean(preview), (el) => el.child(div().truncate().text_size(11.5).text_color(t.muted).child(preview)))
        .when(Boolean(why), (el) => el.child(div().truncate().text_size(11).text_color(t.blocked).child(why))))
      .when(open, (el) => el.child(h_flex().gap(6).pt(2)
        .child(btn(`held-no-${h.id}`, "Reject", false, (_e, cx) => this.decide(h, false, cx)))
        .child(btn(`held-ok-${h.id}`, "Approve", true, (_e, cx) => this.decide(h, true, cx)))))
      .on_click(() => {
        if (this.held.length > 1 && !props()?.held) return this.fanOut();
        this.details();
      });
  }

  details() {
    if (props()?.overlay) closeOverlay(props().overlay);
    run("layout.select", { stack: "work-stack", child: "needs-view" });
  }

  // The sidebar spot is too short for more than one card, so the stack opens as a popup where it was clicked.
  fanOut() {
    const n = this.held.length;
    openOverlay({ mod: "usage", props: { held: true }, kind: "popup", frame: "none", width: 320, height: Math.min(44 + n * 142, 600) });
  }

  heldList(t) {
    if (!this.held.length && this.loaded) { closeOverlay(props().overlay); return div(); }
    return v_flex().size_full().p(10).gap(8).rounded(16).bg(t.chrome).border_1().border_color(t.border).shadow_lg()
      .child(h_flex().justify_between().items_center().px(2)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`${this.held.length} handoff${this.held.length === 1 ? "" : "s"} waiting`))
        .child(div().id("held-close").px(8).py(2).rounded(10).bg(t.raised).cursor_pointer().text_size(11).text_color(t.muted)
          .hover((s) => s.text_color(t.foreground)).on_click(() => closeOverlay(props().overlay)).child("Close")))
      .child(v_flex().id("held-list").flex_1().min_h(0).gap(8).overflow_y_scrollbar().children(this.held.map((h) => this.card(h, t, true))));
  }

  heldStack(t) {
    const n = this.held.length;
    // Like stacked notifications: the newest in front, older ones peeking out below, narrower and fainter.
    const depth = Math.min(n - 1, 2), peek = 7;
    const behind = Array.from({ length: depth }, (_, i) => depth - i).map((d) => div().absolute().left(d * 9).right(d * 9).top(d * peek * 3).bottom((depth - d) * peek)
      .rounded(14).bg(t.popover).border_1().border_color(t.border).opacity(1 - d * 0.3).shadow_md());
    return v_flex().w_full().relative().pb(depth * peek).children([...behind, this.card(this.held[n - 1], t, true, n - 1)]);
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
    if (props()?.held) return this.heldList(t);
    const sections = this.sections(now);
    if (this.held?.length && !narrow) return v_flex().size_full().bg(t.chrome).justify_end().px(10).pt(8).pb(10).child(this.heldStack(t));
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
