import { Platform } from "react-native";

/**
 * The only browser code in the plugin: Escape closes an open menu on the web and in the Electron
 * app. Elsewhere this does nothing, including Paseo GPUI, which reports itself as "web" but has no
 * document. Right-clicks need nothing from here, see `useRowMenu` in sidebar.tsx.
 */

interface DomEvent {
  key?: string;
}

interface DomTarget {
  addEventListener(type: string, listener: (event: DomEvent) => void): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void): void;
}

function isTarget(value: unknown): value is DomTarget {
  return !!value && typeof (value as DomTarget).addEventListener === "function";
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
