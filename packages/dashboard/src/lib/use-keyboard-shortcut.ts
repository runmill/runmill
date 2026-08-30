/**
 * Window level keyboard shortcuts that stay out of the way.
 *
 * A shortcut never fires while the user is typing (input, textarea, select,
 * or a contenteditable region) and never while a Radix overlay owns the
 * keyboard, because a dialog, side sheet, select, or dropdown menu has its own
 * key handling. The command palette is the exception: it toggles with
 * `whileOverlayOpen` so the same chord closes it again.
 */
import { useEffect, useRef } from "react";

/** True while focus sits somewhere that swallows plain keystrokes. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    target.isContentEditable
  );
}

/**
 * True while a Radix overlay is mounted. Dialogs and side sheets carry a
 * dialog role; selects, dropdowns, and tooltips render inside the popper
 * wrapper Radix appends to the body.
 */
export function overlayIsOpen(): boolean {
  return (
    document.querySelector(
      "[role='dialog'], [role='alertdialog'], [data-radix-popper-content-wrapper]"
    ) !== null
  );
}

interface Chord {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

/** Parses "mod+k", "shift+r", or a bare "1" into the parts an event carries. */
function parseChord(combo: string): Chord {
  const parts = combo.toLowerCase().split("+");
  const key = parts[parts.length - 1] ?? "";
  return {
    key,
    mod: parts.includes("mod"),
    shift: parts.includes("shift"),
    alt: parts.includes("alt"),
  };
}

function matches(chord: Chord, e: KeyboardEvent): boolean {
  const mod = e.metaKey || e.ctrlKey;
  return (
    e.key.toLowerCase() === chord.key &&
    mod === chord.mod &&
    e.shiftKey === chord.shift &&
    e.altKey === chord.alt
  );
}

export interface KeyboardShortcutOptions {
  /** Set false to unbind without changing where the hook is called. */
  enabled?: boolean;
  /** Fire even while a dialog, sheet, or menu is open. Off by default. */
  whileOverlayOpen?: boolean;
  /** Fire even while the user is typing. Off by default. */
  whileTyping?: boolean;
}

/**
 * Binds one or more chords to a handler for as long as the component is
 * mounted. The handler is read from a ref, so a fresh closure each render does
 * not resubscribe the listener.
 */
export function useKeyboardShortcut(
  combos: string | string[],
  handler: (event: KeyboardEvent) => void,
  options: KeyboardShortcutOptions = {}
): void {
  const { enabled = true, whileOverlayOpen = false, whileTyping = false } = options;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const list = Array.isArray(combos) ? combos.join(" ") : combos;

  useEffect(() => {
    if (!enabled) return;
    const chords = list.split(" ").filter(Boolean).map(parseChord);
    const onKey = (e: KeyboardEvent) => {
      if (!chords.some((chord) => matches(chord, e))) return;
      if (!whileTyping && isTypingTarget(e.target)) return;
      if (!whileOverlayOpen && overlayIsOpen()) return;
      handlerRef.current(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [list, enabled, whileOverlayOpen, whileTyping]);
}
