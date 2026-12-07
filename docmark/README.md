# docmark

An MCP server that lets an agent highlight passages in Markdown, text and PDF files while it reads them with you. The Herdr app's Files viewer (files-work) shows the highlights in a companion view, and herdr-chat turns the agent's `docmark:` cite links into jumps to them.

It lives in [herdr-mods](../README.md) but isn't a mod: Claude runs it, on whatever machine the chat runs on. Install it there with:

```
cd ~/herdr-plugins/herdr-mods/docmark && bun install
claude mcp add -s user docmark -- "$(command -v bun)" ~/herdr-plugins/herdr-mods/docmark/src/server.ts
```

Use absolute paths in `claude mcp add`: a chat engine started by launchd or systemd may not have `bun` or `~` on its PATH.

Tools: `highlight`, `list_highlights`, `clear_highlights`. Quotes are matched on letters and digits only, so markup, punctuation, whitespace and line-break hyphens don't matter; wording does. A quote with a few words changed in the middle is placed and marked approximate; anything else comes back as an error with the nearest text, so the agent can quote again.

PDFs need poppler's `pdftotext`. Highlights land on word boxes from `pdftotext -bbox-layout`, stored as fractions of the page.

## Layers

One JSON file per document in `~/.local/state/docmark/<sha1(path)[:16]>.json`:

```json
{ "v": 1, "path": "/abs/doc.md", "type": "markdown | text | pdf", "highlights": [
  { "id": "h_…", "n": 1, "chat": "…", "session": "…", "call": "c_…", "at": 0,
    "quote": "…", "note": "…", "kind": "…", "approx": false,
    "start": 0, "end": 0,
    "page": 3, "rects": [{ "page": 3, "x": 0.1, "y": 0.2, "w": 0.5, "h": 0.02 }] } ] }
```

- `start`/`end`: UTF-16 offsets into the file (Markdown source, markup included), for text and Markdown.
- `page`/`rects`: for PDFs, 1-based page and fractions of the page's width and height.
- `chat` is `HERDR_CHAT_KEY` in a herdr-chat session, otherwise the Claude session id. `n` counts per chat and document.
- The file is replaced whole on every write, so a viewer can poll it.
