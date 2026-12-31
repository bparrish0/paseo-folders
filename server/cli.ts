import { execCommand } from "@getpaseo/plugin/server";

function cliArgs(args: string[]): [string, string[]] {
  const cli = process.env.PASEO_CLI || "paseo";
  const home = process.env.PASEO_HOME;
  return [cli, [...args, ...(home ? ["--home", home] : [])]];
}

/**
 * Runs Paseo's own command line against this daemon. Used only for what the plugin SDK cannot do:
 * deleting a session for good, renaming one, and seeing the chats the SDK hides (see agents.ts).
 */
export async function runPaseo(args: string[]): Promise<void> {
  const [cli, all] = cliArgs(args);
  await execCommand(cli, all, { timeout: 60_000 });
}

export async function runPaseoJson<T>(args: string[], timeout = 20_000): Promise<T> {
  const [cli, all] = cliArgs([...args, "--json"]);
  const { stdout } = await execCommand(cli, all, { timeout });
  return JSON.parse(stdout) as T;
}
