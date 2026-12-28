// Handoffs running in each machine's herdr-chat engine, and the pane or handoff that sent each.

import { appHome, exec, home, machines, notify, panes, readTextFile, setShared, shared, spaces, writeTextFile } from "herdr";

export const HANDOFF = "#a970ff";
// One-off handoffs are purple, reviews pink, orchestrated ones teal, and standalone ones (the person's own) neutral.
const KIND_COLORS = { review: "#e255a1", orchestrated: "#22a99a", standalone: "#8c929c" };
export const kindColor = (h) => KIND_COLORS[h?.kind] ?? HANDOFF;
const PORT = 7777;
// A machine that stops answering keeps its last list this long, so a blip doesn't drop rows.
const KEEP_MS = 30000;
// A Done click shows as closing until the engine says so; the close reaches it within seconds.
const ASKED_MS = 60000;

// herdr-chat names a tab after its first line, cut to 40 characters.
const tabTitle = (s) => { const n = (s ?? "").split("\n")[0].trim(); return n.length > 40 ? `${n.slice(0, 39)}…` : n; };

const doIt = async (cmd, args) => {
  const r = await exec("/bin/zsh", ["-lc", 'exec herdr-app do "$1" "$2"', "zsh", cmd, JSON.stringify(args)]);
  try { return JSON.parse(r.stdout || "{}"); } catch { return { error: (r.stderr || r.stdout || "").trim() }; }
};
const idOf = (h) => `${h.machine ?? ""}/${h.key}`;

// Herdr's fetch costs up to a second of CPU per request, which made this 2 s poll most of Herdr's idle CPU;
// curl doesn't. Its config file keeps the token out of process listings.
async function curlConfig(machine, token) {
  const dir = `${appHome()}/data/spaces-tree/curl`;
  await exec("mkdir", ["-p", "-m", "700", dir]);
  const path = `${dir}/${machine ?? "local"}.conf`;
  const text = `header = "authorization: Bearer ${token}"\n`;
  const old = await readTextFile(path).catch(() => null);
  if (old !== text) await writeTextFile(path, text, old);
  return path;
}

async function curlGet(end, path) {
  const r = await exec("curl", ["-s", "-m", "5", "-K", end.conf, "-w", "\n%{http_code}", `${end.url}${path}`]);
  if (r.code !== 0) throw new Error(`curl ${r.code}`);
  const at = r.stdout.lastIndexOf("\n");
  return { status: Number(r.stdout.slice(at + 1)), body: r.stdout.slice(0, at) };
}
// Which tab shows each handoff, recorded when the tab is opened: "<machine>/<key>" -> { tab, at }.
const TABS = "handoffs.tabs";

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
    const token = r.stdout.trim();
    const end = { url, token, conf: await curlConfig(machine, token) };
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
        const res = await curlGet(end, "/api/handoffs");
        if (res.status === 401) this.ends.delete(machine);
        if (res.status !== 200) return;
        const { handoffs } = JSON.parse(res.body);
        this.byMachine.set(machine, { list: handoffs.map((h) => ({ ...h, machine })), at: Date.now() });
      } catch {
        const was = this.byMachine.get(machine);
        if (was && Date.now() - was.at > KEEP_MS) this.byMachine.delete(machine);
      }
    }));
    const list = this.list();
    this.alert(list);
    await this.reconcileTabs(list).catch(() => null);
    for (const [id, at] of this.asked) if (Date.now() - at > ASKED_MS) this.asked.delete(id);
    const ps = panes();
    const json = JSON.stringify(list.map((h) => {
      const { key, machine, id, title, name, member, status, result, from, cwd, kind, report } = h;
      const up = this.parent({ from }, ps);
      const fromMachine = this.machineOf(String(from ?? "").split("/")[0]);
      return { key, machine, id, title, name, member: member ?? null, status, result, from, cwd, kind: kind ?? "once", report: report ?? null, state: this.state(h), label: this.label(machine), fromMachine, fromLabel: this.label(fromMachine), parent: up?.pane ?? null, parentKey: up?.handoff?.key ?? null };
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
      const key = where.slice(5);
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

  tabs() {
    return shared(TABS) ?? {};
  }

  setTab(h, tab) {
    const map = { ...this.tabs() };
    if (tab) map[idOf(h)] = { tab, at: Date.now() };
    else delete map[idOf(h)];
    setShared(TABS, map);
  }

  // Where a handoff's tab goes: the space it was sent to, else the sender's space; null gives it a space of its own.
  spaceFor(h, from, ps = panes()) {
    const sp = spaces();
    if (h.space && h.space !== "new") {
      const s = sp.find((x) => x.id === h.space || x.id.endsWith(`/${h.space}`));
      if (s && (s.machine ?? null) === (h.machine ?? null)) return s.id;
    }
    if (h.kind === "standalone") return null;
    const up = this.parent(h, ps);
    const pane = from ?? up?.pane ?? (up?.handoff ? this.paneOf(up.handoff, ps) : null);
    const tab = pane && ps.find((p) => p.pane === pane)?.tab;
    return (tab && sp.find((s) => (s.tabs ?? []).some((x) => x.id === tab))?.id) ?? null;
  }

  // The one way a handoff's tab is opened, so the tab it lands in is known without waiting for the chat to be focused.
  async openTab(h, space, focus) {
    const props = { key: h.key, machine: h.machine, cwd: h.cwd };
    const name = tabTitle(h.title || h.name || h.id) || undefined;
    let spare = null;
    if (!space) {
      const made = await doIt("space.new", { name: h.title || h.name || h.id, folder: h.cwd ?? undefined, machine: h.machine ?? "", focus });
      if (!made.space) return notify({ title: "Couldn't make a space for the handoff", body: String(made.error ?? "").slice(0, 300), level: "error" });
      space = made.space;
      spare = made.tab;
    }
    const made = await doIt("tab.new", { space, mod: "herdr-chat", props, name, focus });
    if (spare) await doIt("tab.close", { id: spare, confirmed: true });
    if (!made.tab) return notify({ title: "Couldn't open the handoff's tab", body: String(made.error ?? "").slice(0, 300), level: "error" });
    this.setTab(h, made.tab);
  }

  // Checked on every poll, so a close missed during a reload still lands: a closed handoff's tab opened before it closed is closed.
  async reconcileTabs(list, ps = panes()) {
    const map = { ...this.tabs() };
    const sp = spaces();
    const tabIds = new Set(sp.flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
    const shownMachines = new Set(sp.map((s) => s.machine ?? null));
    let changed = false;
    for (const [id, e] of Object.entries(map)) {
      const machine = e.tab.includes("/") ? e.tab.split("/")[0] : null;
      // A machine that's offline hides its spaces for a while; its tabs aren't gone.
      if (!tabIds.has(e.tab) && shownMachines.has(machine)) { delete map[id]; changed = true; }
    }
    for (const h of list) {
      const e = map[idOf(h)];
      if (this.state(h) === "closed") {
        if (e && h.closed && e.at < Date.parse(h.closed)) {
          await doIt("tab.close", { id: e.tab, confirmed: true });
          delete map[idOf(h)];
          changed = true;
        }
        continue;
      }
      if (e) continue;
      // Tabs opened before this map existed, or from history, are adopted once their chat is found.
      const pane = this.guessPane(h, ps);
      const tab = pane && ps.find((p) => p.pane === pane)?.tab;
      if (tab) { map[idOf(h)] = { tab, at: Date.now() }; changed = true; }
    }
    if (changed) setShared(TABS, map);
  }

  // Its recorded tab says which handoff a chat shows; a chat opened some other way says once it has been focused.
  // Every handoff asks about every pane several times a render; doing that work each time made renders time out.
  keyOf(p) {
    const now = Date.now();
    if (!this.keys || now - this.keysAt > 200) { this.keys = new Map(); this.keysAt = now; this.keysFrom = null; }
    const at = `${p.pane}|${p.tab}`;
    if (!this.keys.has(at)) this.keys.set(at, this.findKey(p));
    return this.keys.get(at);
  }

  // shared() copies the whole map on each call (herdr-chat:chats is tens of KB), so one copy serves every pane until the cache resets.
  findKey(p) {
    this.keysFrom ??= { tabs: Object.entries(this.tabs()), chats: shared("herdr-chat:chats") ?? {} };
    const recorded = this.keysFrom.tabs.find(([, e]) => e.tab === p.tab)?.[0];
    if (recorded && p.mod === "herdr-chat") return recorded.slice(recorded.indexOf("/") + 1);
    return this.keysFrom.chats[p.pane]?.key ?? null;
  }

  // The open chat pane showing a handoff, if any: its recorded tab's chat.
  paneOf(h, ps = panes()) {
    const e = this.tabs()[idOf(h)];
    if (e) return ps.find((x) => x.mod === "herdr-chat" && x.tab === e.tab)?.pane ?? null;
    return this.guessPane(h, ps);
  }

  guessPane(h, ps = panes()) {
    return ps.find((x) => x.mod === "herdr-chat" && this.keyOf(x) === h.key)?.pane ?? null;
  }

  alert(list) {
    const next = {};
    for (const h of list) {
      const id = `${h.machine ?? ""}/${h.key}`;
      next[id] = h.status;
      if (h.status === "blocked" && this.primed && this.status[id] !== "blocked") {
        notify({ title: `Handoff on ${this.label(h.machine)} needs you`, body: h.name ?? h.title ?? h.id, level: "warning" });
      }
    }
    this.status = next;
    this.primed = true;
  }
}
