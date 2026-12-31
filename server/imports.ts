import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where agents keep the instructions they load for every session. */
const PLACES: readonly { label: string; path: () => string }[] = [
  { label: "Claude Code", path: () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "CLAUDE.md") },
  { label: "Codex", path: () => join(process.env.CODEX_HOME || join(homedir(), ".codex"), "AGENTS.md") },
  { label: "OpenCode", path: () => join(homedir(), ".config", "opencode", "AGENTS.md") },
  { label: "Shared AGENTS.md", path: () => join(homedir(), ".config", "agents", "AGENTS.md") },
];

/** The ones that exist and say something. */
export async function importable(): Promise<{ label: string; path: string }[]> {
  const found: { label: string; path: string }[] = [];
  for (const place of PLACES) {
    const path = place.path();
    if ((await stat(path).catch(() => null))?.size) found.push({ label: place.label, path });
  }
  return found;
}

/** Reads one of the files above, and no other. */
export async function readImport(path: string): Promise<string> {
  if (!PLACES.some((place) => place.path() === path)) throw new Error("That file is not one Folders can copy from.");
  return readFile(path, "utf8");
}
