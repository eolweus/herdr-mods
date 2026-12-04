# Files

Herdr's Files panel, with previews of images and PDFs as well as text, on any machine. Files on another machine are copied over to preview them.

Double-click a file, or press ↗ on its preview, to open it in a tab. The tab's **nvim** button replaces it with the file in nvim, on the machine the file is on, and **Open** opens it in its default app. Bind `files-work.nvim` in keys.json to do the same from the keyboard.

PDFs need poppler (`pdftoppm`) on this computer. Without it, macOS shows only the first page.

To use it, set the layout's files block to `"mod": "files-work"` (the workbench layout already does).

## Highlights from docmark

A file opened with a `layer` (a [docmark](~/projects/docmark) layer file, usually by herdr-chat's **Open companion view** or a `docmark:` cite link) shows an agent's highlights: painted in rendered Markdown, boxed on PDF pages, and selected in other text. The header gets ‹ › to step through them, in document order or the order the answer cited them, and the note of the current one sits under it. The layer is reread every 1.5 s, so new highlights appear as the agent makes them. Bind `files-work.next-ref` and `files-work.prev-ref` in keys.json to step from the keyboard.

It talks to a Claude chat like a reply does: select text in rendered Markdown and **Quote in chat** puts it in the chat's next message with a reply box of its own and where it came from (`path:line`, or the page). The highlight strip's **Quote** does the same for the current highlight, and **Show in chat** (or clicking a box, note or the strip) scrolls the chat to the reply that made it. The chat is the one the highlights came from, else the one in this tab. `files-work.quote-ref` and `files-work.show-ref` do these from the keyboard.
