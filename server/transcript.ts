import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];

export interface Transcript {
  /** Everything, for the file kept in the fork's folder. */
  full: string;
  /** What is handed to the new session: recent messages whole, long ones shortened, oldest dropped. */
  handoff: string;
  messages: number;
  omitted: number;
}

const PAGE = 400;
const MAX_PAGES = 60;
const HANDOFF_BUDGET = 240_000;
const MESSAGE_CAP = 16_000;
const TOOL_CAP = 240;

interface Line {
  role: "User" | "Assistant" | "Tool";
  text: string;
}

function oneLine(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function toolSummary(item: Record<string, unknown>): string {
  const detail = (item.detail ?? {}) as Record<string, unknown>;
  const name = typeof item.name === "string" ? item.name : "tool";
  const subject =
    detail.command ?? detail.filePath ?? detail.path ?? detail.query ?? detail.url ?? detail.description ?? detail.text ?? detail.input ?? "";
  const status = item.status === "failed" ? " (failed)" : "";
  return `${name}${status}${subject ? `: ${oneLine(subject, TOOL_CAP)}` : ""}`;
}

export interface RawEntry {
  item: Record<string, unknown> & { type: string };
  timestamp: string;
}

/** Every row of a session's timeline, oldest first. */
export async function readEntries(paseo: PaseoApi, agentId: string): Promise<RawEntry[]> {
  const timeline = paseo.agents.ref(agentId).timeline;
  const pages: RawEntry[][] = [];
  let page = await timeline.refetch({ direction: "tail", limit: PAGE, projection: "canonical" });
  for (let count = 0; count < MAX_PAGES; count += 1) {
    pages.unshift(page.entries.map((entry) => ({ item: entry.item as RawEntry["item"], timestamp: String(entry.timestamp ?? "") })));
    if (!page.hasOlder || !page.startCursor || page.entries.length === 0) break;
    page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: PAGE, projection: "canonical" });
  }
  return pages.flat();
}

async function readAll(paseo: PaseoApi, agentId: string): Promise<Line[]> {
  const lines: Line[] = [];
  for (const { item } of await readEntries(paseo, agentId)) {
    if (item.type === "user_message" && typeof item.text === "string") lines.push({ role: "User", text: item.text });
    else if (item.type === "assistant_message" && typeof item.text === "string") lines.push({ role: "Assistant", text: item.text });
    else if (item.type === "tool_call") lines.push({ role: "Tool", text: toolSummary(item) });
  }
  // Streaming can split one reply across consecutive assistant rows.
  const merged: Line[] = [];
  for (const line of lines) {
    const last = merged[merged.length - 1];
    if (last && last.role === "Assistant" && line.role === "Assistant") last.text += line.text;
    else if (last && last.role === "Tool" && line.role === "Tool") last.text += `\n${line.text}`;
    else merged.push({ ...line });
  }
  return merged.filter((line) => line.text.trim());
}

function render(line: Line, cap: number | null): string {
  const label = line.role === "Tool" ? "Tools the assistant used" : line.role;
  let text = line.text.trim();
  if (cap !== null && text.length > cap) {
    const head = Math.floor(cap * 0.7);
    const tail = cap - head;
    text = `${text.slice(0, head)}\n[… ${text.length - cap} characters left out …]\n${text.slice(-tail)}`;
  }
  return `### ${label}\n\n${text}`;
}

export async function buildTranscript(paseo: PaseoApi, agentId: string): Promise<Transcript> {
  const lines = await readAll(paseo, agentId);
  const spoken = lines.filter((line) => line.role !== "Tool").length;
  const full = lines.map((line) => render(line, null)).join("\n\n");

  const kept: string[] = [];
  let used = 0;
  let keptSpoken = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const text = render(lines[index], MESSAGE_CAP);
    if (used + text.length > HANDOFF_BUDGET && kept.length > 0) break;
    used += text.length;
    kept.unshift(text);
    if (lines[index].role !== "Tool") keptSpoken += 1;
  }
  const omitted = spoken - keptSpoken;
  const note = omitted > 0 ? `[The ${omitted} oldest messages are left out here. The whole conversation is in the saved transcript file.]\n\n` : "";
  return { full, handoff: note + kept.join("\n\n"), messages: spoken, omitted };
}
