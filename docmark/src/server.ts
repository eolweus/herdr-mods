import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { clear, highlight, list } from "./docmark.ts";

const server = new McpServer({ name: "docmark", version: "0.1.0" });

const reply = async (f: () => unknown) => {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await f()) }] };
  } catch (e) {
    return { content: [{ type: "text" as const, text: String((e as Error)?.message ?? e) }], isError: true };
  }
};

server.registerTool("highlight", {
  title: "Highlight passages in a document",
  description: `Highlights passages of a Markdown, text or PDF file so the person can see them in a companion view beside the chat, with your notes. Use it when you summarise, explain or answer questions about a document the person is reading: highlight the passages your answer rests on, then cite them in your reply.

- quote: copy the passage word for word from the document (one sentence to a short paragraph). Matching ignores case, punctuation, whitespace and Markdown markup, but not wording. Never paraphrase.
- note: one short line on why it matters, shown beside the highlight. kind: an optional label such as "claim", "evidence", "caveat", "definition".
- Send every passage for one answer in one call, in the order your answer discusses them.
- The result gives each highlight a cite link such as [3](docmark:h_ab12cd34). Put these in your reply where you rely on the passage; the person clicks them to jump there.
- A passage with "error" wasn't placed. "nearest" shows the closest text: quote that exactly and call again. "occurrences" > 1 means the quote appears several times; the first was used unless you pass occurrence.
- Highlights stay on the document for this chat. replace: true removes this chat's earlier highlights on it first.`,
  inputSchema: {
    path: z.string().describe("Absolute path of the document (~ allowed)."),
    highlights: z.array(z.object({
      quote: z.string(),
      note: z.string().optional(),
      kind: z.string().optional(),
      occurrence: z.number().int().min(1).optional(),
    })).min(1),
    replace: z.boolean().optional(),
  },
}, ({ path, highlights, replace }) => reply(() => highlight(path, highlights, { replace })));

server.registerTool("list_highlights", {
  title: "List this chat's highlights in a document",
  description: "Lists the highlights this chat has made in a document, with their cite links.",
  inputSchema: { path: z.string() },
  annotations: { readOnlyHint: true },
}, ({ path }) => reply(() => list(path)));

server.registerTool("clear_highlights", {
  title: "Remove highlights from a document",
  description: "Removes this chat's highlights from a document: the given ids, or all of them.",
  inputSchema: { path: z.string(), ids: z.array(z.string()).optional() },
  annotations: { destructiveHint: true },
}, ({ path, ids }) => reply(() => clear(path, ids)));

await server.connect(new StdioServerTransport());
