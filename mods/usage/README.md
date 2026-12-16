# Usage

Claude, Codex and Antigravity subscription use above the sidebar footer, a bar for each limit window and when it resets.

- Claude: `~/.cache/claude-usage.json`, written by the Claude Code status line.
- Codex: the newest `~/.codex/sessions/**/rollout-*.jsonl` that records rate limits.
- Antigravity: `~/.cache/gemini-usage.json`, written by the herdr-chat engine.

Settings (Plugins page, or `~/.config/herdr-app/mod-settings/usage.json`): `show` lists the ones to show, and `hide_unused` (on by default) leaves one out while every window is at 0%. `compact` is the minimized row of rings, which the button beside the first title switches.

![Usage](screenshot.png)
