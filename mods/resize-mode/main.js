import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, focused, layout, props, run, setShared, theme } from "herdr";

const DIRS = { h: "left", left: "left", j: "down", down: "down", k: "up", up: "up", l: "right", right: "right" };
const STEP = 40;
const BIG = 160;
const MARK = { width: 3, color: "#ff9f0a" };

// The shown tab block's pane frame, where the focus outline is set.
function frame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  for (const c of node.children ?? []) {
    const f = frame(c);
    if (f) return f;
  }
  return null;
}

function setOutline(focus) {
  const tree = layout();
  const f = frame(tree);
  if (!f) return undefined;
  const old = f.focus;
  f.focus = focus;
  try { run("layout.set", { layout: tree }); } catch { return undefined; }
  return old ?? null;
}

export default class ResizeMode extends View {
  init(_props, cx) {
    this.pane = focused()?.pane ?? null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(100, () => this.handle.focus());
    if (!this.pane) return;
    setShared("resize-mode.pane", this.pane);
    this.oldFocus = setOutline(MARK);
  }

  restore() {
    if (this.restored) return;
    this.restored = true;
    setShared("resize-mode.pane", null);
    if (this.oldFocus !== undefined) setOutline(this.oldFocus);
  }

  async close() { this.restore(); }

  key(e, cx) {
    const k = e.keystroke.replace(/^shift-/, "");
    const big = e.keystroke.startsWith("shift-");
    const dir = DIRS[k.toLowerCase()];
    if (dir && this.pane) run("pane.resize", { direction: dir, pane: this.pane, px: big ? BIG : STEP });
    else if (["escape", "enter", "q"].includes(k)) { this.restore(); closeOverlay(props().overlay); }
    else return;
    cx.stop_propagation();
  }

  render() {
    const t = theme();
    const key = (s) => div().px(7).py(1).rounded(5).bg(t.raised).border_1().border_color(t.border).text_size(13).text_color(t.foreground).child(s);
    return v_flex().id("resize-mode").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().p(16).gap(12).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(div().size(10).rounded(5).bg(MARK.color))
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child(this.pane ? "Resizing the outlined pane" : "No pane is focused")))
      .child(h_flex().gap(6).items_center().text_size(13).text_color(t.dim)
        .child(key("h")).child(key("j")).child(key("k")).child(key("l")).child("move border")
        .child(div().w(6)).child(key("⇧")).child("bigger")
        .child(div().w(6)).child(key("esc")).child("done"));
  }
}
