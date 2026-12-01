// Nested overlays (Menus/date pickers) are portaled to <body>, so a parent Floating's outside-click /
// Escape handling would close the parent too. While a nested overlay is open, the parent ignores
// its dismiss request (the click/Escape only closes the nested one — macOS menu behaviour).
const NESTED = ".ui-menu, .cmp-pop";

export function nestedOverlayOpen(): boolean {
  return typeof document !== "undefined" && !!document.querySelector(NESTED);
}

/** Wraps a dismiss callback so it is ignored while a nested overlay is open. */
export const guardDismiss = (fn: () => void) => () => {
  if (!nestedOverlayOpen()) fn();
};
