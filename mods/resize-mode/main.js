import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, focused, props, run, theme } from "herdr";

const DIRS = { h: "left", left: "left", j: "down", down: "down", k: "up", up: "up", l: "right", right: "right" };
const STEP = 40;
const BIG = 160;

export default class ResizeMode extends View {
  init(_props, cx) {
    this.pane = focused()?.pane ?? null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(100, () => this.handle.focus());
  }

  key(e, cx) {
    const k = e.keystroke.replace(/^shift-/, "");
    const big = e.keystroke.startsWith("shift-") || e.key_char === k.toUpperCase();
    const dir = DIRS[k.toLowerCase()];
    if (dir && this.pane) run("pane.resize", { direction: dir, pane: this.pane, px: big ? BIG : STEP });
    else if (["escape", "enter", "q"].includes(k)) closeOverlay(props().overlay);
    else return;
    cx.stop_propagation();
  }

  render() {
    const t = theme();
    const key = (s) => div().px(5).rounded(4).bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.foreground).child(s);
    return v_flex().id("resize-mode").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().p(12).gap(8).bg(t.background)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child(this.pane ? "Resize pane" : "No pane is focused"))
      .child(h_flex().gap(5).items_center().text_size(11.5).text_color(t.dim)
        .child(key("h")).child(key("j")).child(key("k")).child(key("l")).child("move the border ·")
        .child(key("⇧")).child("bigger ·").child(key("esc")).child("done"));
  }
}
