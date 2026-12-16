// The shipped status bar, but agents are counted per computer and chat panes count too.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, keys, machines, panes, run, shared, spaces, theme, window } from "herdr";

const where = (address) => (address.includes("/") ? address.split("/")[0] : null);

// Herdr's agents plus herdr-chat panes, which Herdr can't see; a chat runs on its engine's machine.
function everyAgent() {
  const info = shared("herdr-chat:chats") ?? {}, panesInfo = shared("herdr-chat:panes") ?? {};
  const chats = panes().filter((p) => p.mod === "herdr-chat").map((p) => ({
    machine: info[p.pane]?.machine ?? null,
    status: panesInfo[p.pane]?.status ?? "idle",
  }));
  return [...agents().map((a) => ({ machine: where(a.address), status: a.status })), ...chats];
}

export default class StatusWork extends View {
  hint() {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  render() {
    const t = theme();
    const space = spaces().find((s) => s.active);
    const list = everyAgent();
    const needs = list.filter((a) => a.status === "blocked" || a.status === "done").length;
    const colors = shared("machine.colors") ?? {};
    const names = [null, ...machines().map((m) => m.name).filter(Boolean)];
    const counts = names.map((m) => ({ m, n: list.filter((a) => a.machine === m).length })).filter((c) => c.n > 0 || c.m === null);
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    const count = ({ m, n }) => h_flex().gap(6).items_center()
      .when((space?.machine ?? null) === m, (el) => el.text_color(t.foreground))
      .child(div().size(6).rounded(3).bg(colors[m ?? "local"] ?? t.dim))
      .child(`${n} ${n === 1 ? "agent" : "agents"} ${m ? `on ${m}` : "here"}`);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), (el) => el.child(label("branch", space.branch)))
      .children(counts.map(count))
      .when(needs > 0, (el) => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)))
      .child(div().flex_1())
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint()));
  }
}
