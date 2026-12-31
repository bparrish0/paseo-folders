import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { DefaultsSchema } from "./contracts";

/** Shared by every client of this host. */
export const hostSettings = defineSettings({
  id: "folders",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Where folders are created. `~` is the daemon user's home. */
    root: z.string().default("~/Paseo"),
    /**
     * Off: Folders adds only per-folder instructions. On: Folders delivers the shared instructions
     * too, to every session on the host.
     */
    deliverShared: z.boolean().default(false),
    /**
     * Providers that ignore injected instructions; they get a generated file in the folder instead.
     * Claude, Codex, OpenCode, Pi and Antigravity all take injected instructions (checked on 0.19.3).
     */
    fileProviders: z.array(z.string()).default([]),
    /** The agent quick chats start with. Null: the agent used most recently on this host. */
    quickChat: DefaultsSchema.nullable().default(null),
  }),
});

/** Stays on this device. */
export const deviceSettings = defineSettings({
  id: "view",
  scope: "device",
  version: 1,
  schema: z.object({
    collapsed: z.array(z.string()).default([]),
    showArchived: z.boolean().default(false),
    unfiledCollapsed: z.boolean().default(false),
    /** Show only the folders and chats that are waiting on you. */
    needsMe: z.boolean().default(false),
    /** Show the conversations of the last seven days instead of the tree. */
    recent: z.boolean().default(false),
    pinned: z.boolean().default(false),
  }),
});
