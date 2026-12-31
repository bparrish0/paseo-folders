import { Platform } from "react-native";

/**
 * The only browser code in the plugin. Paseo has no right-click hook for plugins, so on the web and
 * the desktop app the sidebar listens for the browser's own event. Elsewhere these do nothing; a
 * long press opens the same menus there.
 */

interface DomEvent {
  clientX: number;
  clientY: number;
  key?: string;
  preventDefault(): void;
  stopPropagation(): void;
}

interface DomTarget {
  addEventListener(type: string, listener: (event: DomEvent) => void): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void): void;
}

function isTarget(value: unknown): value is DomTarget {
  return !!value && typeof (value as DomTarget).addEventListener === "function";
}

/** Calls `onMenu` with the pointer's window position when `node` is right-clicked. */
export function listenRightClick(node: unknown, onMenu: (x: number, y: number) => void): () => void {
  if (Platform.OS !== "web" || !isTarget(node)) return () => undefined;
  const listener = (event: DomEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onMenu(event.clientX, event.clientY);
  };
  node.addEventListener("contextmenu", listener);
  return () => node.removeEventListener("contextmenu", listener);
}

/** Calls `onEscape` when Escape is pressed anywhere. */
export function listenEscape(onEscape: () => void): () => void {
  const root = (globalThis as { document?: unknown }).document;
  if (Platform.OS !== "web" || !isTarget(root)) return () => undefined;
  const listener = (event: DomEvent) => {
    if (event.key === "Escape") onEscape();
  };
  root.addEventListener("keydown", listener);
  return () => root.removeEventListener("keydown", listener);
}
