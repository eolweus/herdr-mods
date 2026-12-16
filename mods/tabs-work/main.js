import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, terminals, machines, run, openOverlay, theme, window, shared, setShared, layout, settings, focused, appHome, readTextFile } from "herdr";

// Where a pane's program runs: a chat on its engine's machine, the launcher's ssh terminals on their host, else the pane's own machine.
// shared() copies the whole chats map on each call, so a loop over panes passes it in.
function paneMachine(p, chats) {
  const info = p.mod === "herdr-chat" && (chats ?? shared("herdr-chat:chats"))?.[p.pane];
  if (info) return info.machine ?? null;
  const t = p.terminal && terminals().find((x) => x.address === p.terminal);
  const host = sshHost(t?.foreground?.argv) ?? sshHost(t?.argv?.slice(t.argv.findIndex((a) => a.startsWith("exec ssh ")) + 1).slice(1));
  if (host && machines().some((m) => m.name === host)) return host;
  return p.pane.includes("/") ? p.pane.split("/")[0] : null;
}

// The host of `ssh [options] host [command]`; the launcher's own wrapper passes it as $1.
function sshHost(argv) {
  if (!argv?.length) return null;
  let i = argv[0] === "ssh" || argv[0]?.endsWith("/ssh") ? 1 : 0;
  if (!i && argv[0]?.startsWith("-")) return null;
  for (; i < argv.length; i++) {
    if (/^-[BbcDEeFIiJLlmOoPpQRSWw]$/.test(argv[i])) i++;
    else if (!argv[i].startsWith("-")) return argv[i].split("@").pop() || null;
  }
  return null;
}

function liveFocusColor(n) {
  if (!n || typeof n !== "object") return undefined;
  if (n.focus && typeof n.focus === "object" && "color" in n.focus) return n.focus.color;
  for (const v of Object.values(n)) {
    const c = liveFocusColor(v);
    if (c !== undefined) return c;
  }
  return undefined;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Terminal agents whose sessions herdr-chat's Context panel can read.
const CONTEXT_APPS = ["claude-code", "codex"];
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgent = (...list) => list.filter(Boolean).reduce((a, b) => ((RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a), null);

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init() {
    this.drag = null; // { from, x, moving, over: { i, after } }
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it. The Context panel
  // instead stays across spaces, shown wherever the tab has a session (see contextAuto).
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? (this.contextAway ? "claude" : null) : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (now !== "claude" && !(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // The focused pane's border takes its machine's color. layout.set saves the layout file,
  // so it's put back to "accent" on uncolored machines and the file only differs while one is shown.
  // Other windows (herdr-peek) share the file, so only the active one writes, and it checks the live color, not its last write.
  async syncBorder(color) {
    const want = color ?? "accent";
    if (!window()?.active || this.borderBusy || (liveFocusColor(layout()) ?? this.border) === want) return;
    this.borderBusy = true;
    try {
      const tree = JSON.parse((await readTextFile(`${appHome()}/layouts/${shared("layout")}.json`)) ?? "null");
      let changed = false;
      const live = layout();
      const walk = (n) => {
        if (Array.isArray(n)) return n.forEach(walk);
        if (!n || typeof n !== "object") return;
        // The file lags the window: without this, the panel and sizes jump back to their saved state.
        const now = typeof n.id === "string" && n.id ? find(live, n.id) : null;
        if (now) for (const k of ["hidden", "active", "size"]) {
          if (now[k] === undefined) delete n[k];
          else n[k] = now[k];
        }
        if (n.focus && typeof n.focus === "object" && "color" in n.focus && n.focus.color !== want) { n.focus.color = want; changed = true; }
        Object.values(n).forEach(walk);
      };
      walk(tree);
      if (tree && changed) run("layout.set", { layout: tree });
      this.border = want;
    } catch {}
    this.borderBusy = false;
  }

  // The Context panel hides in tabs without an agent session and comes back in the next one that has one.
  contextAuto(panel, body, hasSession) {
    if (!panel) return;
    const shown = !panel.hidden;
    if (shown && body?.active === "claude" && !hasSession) {
      this.contextAway = true;
      run("layout.hide", { id: "panel" });
    } else if (this.contextAway && shown && body?.active !== "claude") this.contextAway = false;
    else if (this.contextAway && hasSession && !shown) {
      this.contextAway = false;
      run("layout.select", { stack: "panel-body", child: "claude" });
      run("layout.show", { id: "panel" });
    }
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const ps = panes(), chatPanes = shared("herdr-chat:panes") ?? {};
    const item = (c, i) => {
      const chats = ps.filter(p => p.tab === c.id && p.mod === "herdr-chat");
      const lead = ps.find(p => p.tab === c.id && p.program?.agent) ?? ps.find(p => p.tab === c.id);
      const chat = chats.length ? chatPanes[chats[0].pane] ?? {} : null;
      const program = lead?.program ?? (!chat ? null : chat.backend === "agy" ? { icon: "icons/antigravity.svg", tint: false } : chat.backend === "codex" ? { icon: "icons/codex.svg", tint: false } : ps.find(p => p.program?.key === "claude")?.program ?? { icon: "icons/claude.svg", tint: true });
      c = { ...c, status: urgent(c.status, ...chats.map(p => chatPanes[p.pane]?.status)) };
      const name = label(c, lead);
      const over = this.drag?.moving && this.drag.over?.i === i ? this.drag.over : null;
      return h_flex().id(`tab-${c.id}`).relative().h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .when(this.drag?.moving && this.drag.from === i, el => el.opacity(0.45))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.drag = { from: i, x: e.position.x, moving: false, over: null };
          this.dropped = false;
          if (e.click_count === 2) run("tab.rename", { id: c.id });
        })
        .on_mouse_move((e, cx) => {
          if (!this.drag?.moving) return;
          const next = { i, after: e.local_position.x > e.bounds.width / 2 };
          if (this.drag.over?.i !== next.i || this.drag.over?.after !== next.after) { this.drag.over = next; cx.notify(); }
        })
        .on_mouse_up("left", () => { if (!this.drag?.moving && !this.dropped) run("tab.select", { id: c.id }); })
        .when(Boolean(over), el => el.child(div().absolute().top(4).bottom(4).w(2).rounded(1).bg(t.accent)
          .when(over.after, d => d.right(-3)).when(!over.after, d => d.left(-3))))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(name))
        .when(c.zoomed, el => el.child(svg("mods/pane-work/zoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, [...enabled, "claude"]);
    const tabId = focused()?.tab;
    const hasSession = panes().some(p => p.tab === tabId && p.mod === "herdr-chat") || agents().some(a => a.tab === tabId && CONTEXT_APPS.includes(a.app));
    this.contextAuto(panel, body, hasSession);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    const fp = focused()?.pane && panes().find((p) => p.pane === focused().pane);
    const machine = fp ? paneMachine(fp) : space?.machine ?? null;
    const mc = (shared("machine.colors") ?? {})[machine ?? "local"];
    if (space) this.syncBorder(mc);
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(mc ? 2 : 1).border_color(mc ?? t.border)
      .on_window_mouse_move((e, cx) => {
        const d = this.drag;
        if (!d) return;
        if (!d.moving && Math.abs(e.position.x - d.x) > 4) { d.moving = true; cx.notify(); }
        // Dragged well off the bar: no drop target, so letting go cancels.
        if (d.moving && d.over && (e.local_position.y < -20 || e.local_position.y > e.bounds.height + 20)) { d.over = null; cx.notify(); }
      })
      .on_window_mouse_up("left", (_e, cx) => {
        const d = this.drag;
        this.drag = null;
        this.dropped = Boolean(d?.moving);
        if (d?.moving && d.over) {
          const gap = d.over.i + (d.over.after ? 1 : 0);
          const to = gap > d.from ? gap - 1 : gap;
          if (to !== d.from) run("tab.move", { id: shown[d.from].id, index: to + 1 });
        }
        cx.notify();
      })
      .on_scroll_wheel(e => this.wheel(e))
      // Mods aren't told the window's size; the tab bar spans it, less the sidebar.
      .on_size_change(size => {
        const sb = find(layout(), "sidebar"), width = Math.round(size.width / settings().zoom + (sb?.hidden ? 0 : sb?.size?.px ?? 0));
        if (shared("window.width") !== width) setShared("window.width", width);
      })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .when(hasSession, el => el.child(panelButton("claude", "Context", "mods/herdr-chat/icons/bot.svg")))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-work/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-work/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-work/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
