// The shipped sidebar top row, plus back and forward through the spaces, tabs and pages you've been on.

import { View, div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, focused, layout, nextCommand, run, setShared, shared, spaces, theme, window } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// A page of the work stack (Artifacts, Machines…), or a tab with the pane last focused in it.
function here() {
  const view = find(layout(), "work-stack")?.active ?? "work";
  if (view !== "work") return { view };
  const f = focused();
  return f?.tab ? { view, space: f.space, tab: f.tab, pane: f.pane } : null;
}

const keyOf = (l) => (l.view !== "work" ? l.view : `${l.space}/${l.tab}`);
const exists = (l) => l.view !== "work" || spaces().some((s) => s.id === l.space && s.tabs.some((t) => t.id === l.tab));
const MAX = 100;
// Places passed through on the way somewhere stay out of history; herdr-chat's VIEW_MS is the same.
const DWELL_MS = 2000;

export default class ChromeWork extends View {
  init(_props, cx) {
    this.stack = [];
    this.at = -1;
    this.going = null;
    this.seen = null;
    if (checking()) return;
    cx.timer.every(250, (cx) => this.record(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "back") this.go(-1, cx);
        else if (c === "forward") this.go(1, cx);
      }
    });
  }

  record(cx) {
    const l = here();
    if (!l) return;
    if (this.going) {
      if (keyOf(l) !== this.going.key && Date.now() < this.going.until) return;
      this.going = null;
    }
    const cur = this.stack[this.at];
    if (cur && keyOf(cur) === keyOf(l)) { this.stack[this.at] = l; this.seen = null; return; }
    if (this.seen?.key !== keyOf(l)) this.seen = { key: keyOf(l), at: Date.now() };
    if (Date.now() - this.seen.at < DWELL_MS) return;
    this.seen = null;
    this.stack = [...this.stack.slice(0, this.at + 1), l].slice(-MAX);
    this.at = this.stack.length - 1;
    cx.notify();
  }

  // Back from a place not yet in history returns to the last one that is.
  target(d) {
    const away = this.seen && this.stack[this.at] && exists(this.stack[this.at]);
    if (d < 0 && away) return this.at;
    for (let i = this.at + d; i >= 0 && i < this.stack.length; i += d) if (exists(this.stack[i])) return i;
    return null;
  }

  go(d, cx) {
    const i = this.target(d);
    if (i === null) return;
    const l = this.stack[i];
    this.at = i;
    this.seen = null;
    this.going = { key: keyOf(l), until: Date.now() + 1500 };
    if (l.view !== "work") run("layout.select", { stack: "work-stack", child: l.view });
    else {
      if ((find(layout(), "work-stack")?.active ?? "work") !== "work") run("layout.select", { stack: "work-stack", child: "work" });
      run("space.select", { id: l.space });
      run("tab.select", { id: l.tab });
      if (l.pane) run("pane.focus", { pane: l.pane });
    }
    cx.notify();
  }

  button(id, label, action, enabled = true) {
    const t = theme();
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6)
      .text_color(enabled ? t.muted : t.dim).when(!enabled, (el) => el.opacity(0.45))
      .when(enabled, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(enabled ? action : () => {}).child(label);
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const icon = (name) => svg(`mods/workspace-chrome/${name}.svg`).size(15);
    // The mouse's side buttons: a press outside this row arrives through on_mouse_down_out, which sees the whole window.
    const side = (e, cx) => { if (e.button === "back") this.go(-1, cx); else if (e.button === "forward") this.go(1, cx); };
    return h_flex().id("chrome-work").size_full().bg(t.chrome).pl(collapsed ? 6 : 14).pr(10).gap(4).items_center().text_size(13.5)
      .on_mouse_down("back", side).on_mouse_down("forward", side).on_mouse_down_out(side)
      .when(window()?.platform === "macos" && !window()?.fullscreen && !collapsed, (el) => el.pl(76))
      .when(!collapsed, (el) => el
        .child(this.button("back", icon("chevron-left"), (_e, cx) => this.go(-1, cx), this.target(-1) !== null))
        .child(this.button("forward", icon("chevron-right"), (_e, cx) => this.go(1, cx), this.target(1) !== null))
        .child(h_flex().flex_1().gap(8).pl(4).items_center().child(image("frame/welcome/herdr.png").size(20).rounded(5)).child(div().font_semibold().text_color(t.foreground).child("Herdr")))
        .child(this.button("search", icon("search"), () => run("mod.open", { name: "picker" }))))
      .when(!(collapsed && window()?.platform === "macos"), (el) => el.child(this.button("sidebar-toggle", icon("sidebar"), toggleSidebar)));
  }
}
