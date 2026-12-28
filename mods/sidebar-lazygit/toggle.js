import { View, div } from "gpui-kit";
import { checking, closeOverlay, focused, layout, machines, notify, panes, props, run, setShared, shared, spaces, terminals, window } from "herdr";

// Shared by every sidebar-* mod as a hard link: mods can't import outside their own folder.

// At or below this window width (the tab bar measures it), opening a sidebar with `compact` makes room for it.
const COMPACT_WIDTH = 1720;

function find(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) {
    const hit = find(c, id);
    if (hit) return hit;
  }
  return null;
}

// Narrows the left sidebar to its rail like workspace-chrome's button, and hides the right panel.
function makeRoom() {
  if ((shared("window.width") ?? Infinity) > COMPACT_WIDTH) return;
  const root = layout(), width = find(root, "sidebar")?.size?.px, panel = find(root, "panel");
  const made = { sidebar: width >= 160 ? width : null, panel: Boolean(panel && !panel.hidden) };
  if (made.sidebar) {
    setShared("sidebar.width", width);
    setShared("sidebar.collapsed", true);
    run("layout.resize", { id: "sidebar", px: window()?.platform === "macos" ? 76 : 44 });
  }
  if (made.panel) run("layout.hide", { id: "panel" });
  setShared("sidebar.room", made.sidebar || made.panel ? made : null);
}

// Puts back only what makeRoom collapsed, and only if it's still collapsed.
function giveBack() {
  const made = shared("sidebar.room");
  if (!made) return;
  setShared("sidebar.room", null);
  const root = layout();
  if (made.sidebar && (find(root, "sidebar")?.size?.px ?? Infinity) < 160) {
    setShared("sidebar.collapsed", false);
    run("layout.resize", { id: "sidebar", px: made.sidebar });
  }
  if (made.panel && find(root, "panel")?.hidden) run("layout.show", { id: "panel" });
}

const localId = (id) => id?.replace(/^[^/]+\//, "");

// A chat pane has no shell to inherit a folder from, so it publishes its own.
function paneCwd(p) {
  if (!p) return null;
  if (p.mod !== "herdr-chat") return p.cwd ?? null;
  const c = shared("herdr-chat:panes")?.[p.pane];
  return c?.cwd ?? c?.folder ?? null;
}

const tabMachine = (tab) => (tab?.includes("/") ? tab.split("/")[0] : null);

// A chat can run on another machine than its tab, as handoffs do.
function paneMachine(p) {
  const chat = shared("herdr-chat:chats")?.[p?.pane];
  if (!chat || !("machine" in chat)) return tabMachine(p?.tab);
  return machines().some((m) => m.name === chat.machine) ? chat.machine : null;
}

const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;

// Parking drops a terminal's herdr.tab label, so parked sidebars are remembered here.
const parkedKey = (kind, tab) => `sidebar.${kind}.${localId(tab)}`;

function sidebarTerminal(kind, tab) {
  const parked = shared(parkedKey(kind, tab));
  return terminals().find((t) => t.state === "live"
    && t.argv?.[0] === "env" && t.argv?.[1] === `HERDR_SIDEBAR=${kind}`
    && (t.labels?.["herdr.tab"] === localId(tab) || t.address === parked));
}

// Without `park`, hiding the sidebar ends it, for programs that shouldn't keep running unseen (lazygit fetches every minute).
export function sidebarMod(kind, argv, { compact = false, park = true } = {}) {
  return class Sidebar extends View {
    init(_props, cx) {
      if (checking()) return;
      const done = () => closeOverlay(props().overlay);
      const f = focused();
      if (!f?.tab) return done();
      const term = sidebarTerminal(kind, f.tab);
      const pane = term && panes().find((p) => p.terminal === term.address);

      if (pane?.focused) {
        if (park) {
          run("terminal.park", { terminal: term.address });
          setShared(parkedKey(kind, f.tab), term.address);
        } else run("terminal.kill", { terminal: term.address });
        if (compact) giveBack();
        return done();
      }
      if (pane) {
        run("pane.focus", { pane: pane.pane });
        return done();
      }
      const tabPanes = panes().filter((p) => p.tab === f.tab);
      const source = tabPanes.find((p) => p.focused && paneCwd(p)) ?? tabPanes.find(paneCwd);
      const folder = paneCwd(source);
      const machine = source ? paneMachine(source) : tabMachine(f.tab);
      const away = machine !== tabMachine(f.tab);
      if (away && !machine && !(term && park)) {
        // A pane in a remote tab can't run on this Mac, so it opens in the Mac space listed under this one.
        const space = spaces().find((s) => s.id === f.space);
        setShared("space.companion.request", { remote: space.id, name: space.name, argv: ["/bin/zsh", "-lc", 'cd "$1" 2>/dev/null; shift; exec "$@"', "zsh", folder, ...argv] });
        run("spaces-tree.companion");
        return done();
      }
      if (compact) makeRoom();
      // Split off the tab's last pane so the sidebar lands on the right edge.
      const last = tabPanes.at(-1);
      setShared(parkedKey(kind, f.tab), null);
      if (term && !park) run("terminal.kill", { terminal: term.address });
      if (term && park) {
        if (last && !last.focused) run("pane.focus", { pane: last.pane });
        run("terminal.keep", { terminal: term.address, place: "right" });
      } else {
        const command = away && machine
          ? ["ssh", "-t", machine, `cd ${quote(folder)} 2>/dev/null; exec $SHELL -lc ${quote(argv.map(quote).join(" "))}`]
          : argv;
        if (last && !last.focused) run("pane.focus", { pane: last.pane });
        run("terminal.open", { argv: ["env", `HERDR_SIDEBAR=${kind}`, ...command], place: "right", ...(folder && !away && { folder }) });
      }

      let tries = 0;
      const focusWhenShown = (cx) => {
        const t = sidebarTerminal(kind, f.tab);
        const p = t && panes().find((p) => p.terminal === t.address);
        if (p) {
          if (!p.focused) run("pane.focus", { pane: p.pane });
          return done();
        }
        if (++tries > 40) {
          notify({ title: `${kind} sidebar didn't open`, level: "error" });
          return done();
        }
        cx.timer.after(50, focusWhenShown);
      };
      cx.timer.after(0, focusWhenShown);
    }

    render() {
      return div();
    }
  };
}
