// Handoffs running in each machine's herdr-chat engine, and the pane or handoff that sent each.

import { appHome, exec, home, machines, notify, panes, readTextFile, setShared, shared, spaces } from "herdr";

export const HANDOFF = "#a970ff";
// One-off handoffs are purple, orchestrated ones teal, and standalone ones (the person's own) neutral.
const KIND_COLORS = { orchestrated: "#22a99a", standalone: "#8c929c" };
export const kindColor = (h) => KIND_COLORS[h?.kind] ?? HANDOFF;
const PORT = 7777;
// A machine that stops answering keeps its last list this long, so a blip doesn't drop rows.
const KEEP_MS = 30000;
// A Done click shows as closing until the engine says so; the close reaches it within seconds.
const ASKED_MS = 60000;

// herdr-chat names a tab after its first line, cut to 40 characters.
const tabTitle = (s) => { const n = (s ?? "").split("\n")[0].trim(); return n.length > 40 ? `${n.slice(0, 39)}…` : n; };

// A standalone handoff is the person's own work, so its chat gets a space of its own.
export async function openInOwnSpace(h, props) {
  const doIt = (cmd, args) => exec("/bin/zsh", ["-lc", 'exec herdr-app do "$1" "$2"', "zsh", cmd, JSON.stringify(args)]);
  const r = await doIt("space.new", { name: h.title || h.name || h.id, folder: h.cwd ?? undefined, machine: h.machine ?? "", focus: true });
  const made = JSON.parse(r.stdout || "{}");
  if (!made.space) return notify({ title: "Couldn't make a space for the handoff", body: (r.stderr || r.stdout || "").trim().slice(0, 300), level: "error" });
  await doIt("tab.new", { space: made.space, mod: "herdr-chat", props, focus: true });
  await doIt("tab.close", { id: made.tab, confirmed: true });
}

export class Handoffs {
  constructor() {
    this.byMachine = new Map(); // machine (null: here) -> { list, at }
    this.ends = new Map();
    this.status = {};
    this.local = null;
    this.asked = new Map();
  }

  // An engine from before `state` only says when it closed.
  state(h) {
    const state = h.state ?? (h.closed ? "closed" : "open");
    return state === "open" && Date.now() - (this.asked.get(h.id) ?? 0) < ASKED_MS ? "closing" : state;
  }

  closing(h) {
    return this.state(h) === "closing";
  }

  // The engine of the machine that sent it signs the close; the handoff's machine closes it once its turn ends.
  async markDone(h) {
    this.asked.set(h.id, Date.now());
    try {
      const end = await this.endpoint(this.machineOf(String(h.from ?? "").split("/")[0]));
      const res = await fetch(`${end.url}/api/handoffs/close`, { method: "POST", headers: { authorization: `Bearer ${end.token}`, "content-type": "application/json" }, body: JSON.stringify({ id: h.id }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    } catch (e) {
      this.asked.delete(h.id);
      notify({ title: "Couldn't close the handoff", body: String(e?.message ?? e).slice(0, 300), level: "error" });
    }
  }

  async endpoint(machine) {
    if (this.ends.has(machine)) return this.ends.get(machine);
    let url = `http://127.0.0.1:${PORT}`;
    if (machine) {
      const map = JSON.parse((await readTextFile(`${appHome()}/data/herdr-chat/machines.json`).catch(() => null)) ?? "{}");
      if (map[machine]) url = map[machine].replace(/^ws/, "http").replace(/\/+$/, "");
      else {
        const r = await exec("ssh", ["-G", machine]);
        url = `http://${r.stdout.match(/^hostname (\S+)/m)?.[1] ?? machine}:${PORT}`;
      }
    }
    const r = await exec("sh", ["-c", "cat ~/.config/herdr-chat/token"], { on: machine });
    if (r.code !== 0) return null;
    const end = { url, token: r.stdout.trim() };
    this.ends.set(machine, end);
    return end;
  }

  async poll() {
    this.local ??= shared("herdr-chat.machine") ?? ((await readTextFile(`${home()}/.config/herdr-chat/machine`).catch(() => null))?.trim() || null);
    const names = [null, ...machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name)];
    await Promise.all(names.map(async (machine) => {
      try {
        const end = await this.endpoint(machine);
        if (!end) return;
        const res = await fetch(`${end.url}/api/handoffs`, { headers: { authorization: `Bearer ${end.token}` } });
        if (res.status === 401) this.ends.delete(machine);
        if (!res.ok) return;
        const { handoffs } = await res.json();
        this.byMachine.set(machine, { list: handoffs.map((h) => ({ ...h, machine })), at: Date.now() });
      } catch {
        const was = this.byMachine.get(machine);
        if (was && Date.now() - was.at > KEEP_MS) this.byMachine.delete(machine);
      }
    }));
    const list = this.list();
    for (const pane of this.alert(list)) await exec("/bin/zsh", ["-lc", 'exec herdr-app do pane.close "$1"', "zsh", JSON.stringify({ pane })]).catch(() => null);
    for (const [id, at] of this.asked) if (Date.now() - at > ASKED_MS) this.asked.delete(id);
    const ps = panes();
    const json = JSON.stringify(list.map((h) => {
      const { key, machine, id, title, name, status, result, from, cwd, kind, report } = h;
      const up = this.parent({ from }, ps);
      const fromMachine = this.machineOf(String(from ?? "").split("/")[0]);
      return { key, machine, id, title, name, status, result, from, cwd, kind: kind ?? "once", report: report ?? null, state: this.state(h), label: this.label(machine), fromMachine, fromLabel: this.label(fromMachine), parent: up?.pane ?? null, parentKey: up?.handoff?.key ?? null };
    }));
    if (json !== this.shared) { this.shared = json; setShared("handoffs", JSON.parse(json)); }
    return list;
  }

  list() {
    return [...this.byMachine.values()].flatMap((m) => m.list);
  }

  // Handoffs name machines by their own name, Herdr by null for this one.
  machineOf(name) {
    return name === this.local ? null : name;
  }

  label(machine) {
    return machine ?? this.local ?? "local";
  }

  // What sent a handoff: { pane } for one open here, { handoff } for another handoff, else null.
  parent(h, ps = panes()) {
    const at = String(h.from ?? "").indexOf("/");
    if (at < 0) return null;
    const machine = this.machineOf(h.from.slice(0, at));
    const where = h.from.slice(at + 1);
    if (where.startsWith("chat:")) {
      const key = where.slice(5).replace(/^board:/, "handoff:");
      const up = this.list().find((x) => x.key === key && x.machine === machine);
      if (up) return { handoff: up };
      const p = ps.find((x) => x.mod === "herdr-chat" && this.keyOf(x) === key);
      return p ? { pane: p.pane } : null;
    }
    if (where.startsWith("term:")) {
      const id = where.slice(5);
      const p = ps.find((x) => x.terminal && (x.terminal === id || x.terminal === `${machine}/${id}`));
      return p ? { pane: p.pane } : null;
    }
    const p = ps.find((x) => x.pane === where || x.pane === `${machine}/${where}`);
    return p ? { pane: p.pane } : null;
  }

  // A chat not focused since launch doesn't know its pane id, so publishes no key; its tab still has the handoff's title.
  // Every handoff asks about every pane several times a render; doing that work each time made renders time out.
  keyOf(p) {
    const now = Date.now();
    if (!this.keys || now - this.keysAt > 200) { this.keys = new Map(); this.keysAt = now; }
    const at = `${p.pane}|${p.tab}`;
    if (!this.keys.has(at)) this.keys.set(at, this.findKey(p));
    return this.keys.get(at);
  }

  findKey(p) {
    // A chat open since before herdr-chat renamed board:<id> keys to handoff:<id> may still publish the old one.
    const key = shared(`herdr-chat:info:${p.pane}`)?.key?.replace(/^board:/, "handoff:");
    if (key || p.mod !== "herdr-chat") return key ?? null;
    const name = spaces().flatMap((s) => s.tabs ?? []).find((t) => t.id === p.tab)?.name;
    return (name && this.list().find((h) => h.title && tabTitle(h.title) === name)?.key) ?? null;
  }

  // The open chat pane showing a handoff, if any.
  paneOf(h, ps = panes()) {
    return ps.find((x) => x.mod === "herdr-chat" && this.keyOf(x) === h.key)?.pane ?? null;
  }

  alert(list) {
    const next = {}, was = this.was ?? {}, ended = [];
    this.was = {};
    for (const h of list) {
      const id = `${h.machine ?? ""}/${h.key}`;
      next[id] = h.status;
      // A handoff closed anywhere takes its tab with it; a chat opened in the background can't close its own pane.
      this.was[id] = this.state(h);
      const pane = this.primed && was[id] && was[id] !== "closed" && this.was[id] === "closed" ? this.paneOf(h) : null;
      if (pane) ended.push(pane);
      if (h.status === "blocked" && this.primed && this.status[id] !== "blocked") {
        notify({ title: `Handoff on ${this.label(h.machine)} needs you`, body: h.name ?? h.title ?? h.id, level: "warning" });
      }
    }
    this.status = next;
    this.primed = true;
    return ended;
  }
}
