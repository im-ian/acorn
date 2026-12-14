import { afterEach, describe, expect, it } from "vitest";
import { findFocusTarget } from "./focus";

const FOCUSABLE = "textarea, button";

function terminalSlot(parked: boolean): HTMLElement {
  const slot = document.createElement("div");
  slot.dataset.acornTerminalSlot = parked ? "background" : "shown";
  if (parked) slot.dataset.acornTerminalParked = "true";
  const textarea = document.createElement("textarea");
  textarea.className = "xterm-helper-textarea";
  slot.appendChild(textarea);
  return slot;
}

describe("findFocusTarget", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("prefers the shown terminal over a background tab parked before it", () => {
    const pane = document.createElement("div");
    const parked = terminalSlot(true);
    const shown = terminalSlot(false);
    pane.append(document.createElement("button"), parked, shown);
    document.body.appendChild(pane);

    expect(findFocusTarget(pane, FOCUSABLE)).toBe(shown.firstElementChild);
  });

  it("falls back to the first focusable outside parked terminals", () => {
    const pane = document.createElement("div");
    const button = document.createElement("button");
    pane.append(terminalSlot(true), button);
    document.body.appendChild(pane);

    expect(findFocusTarget(pane, FOCUSABLE)).toBe(button);
  });

  it("returns null for a missing root or nothing focusable", () => {
    expect(findFocusTarget(null, FOCUSABLE)).toBeNull();
    const pane = document.createElement("div");
    pane.appendChild(terminalSlot(true));
    expect(findFocusTarget(pane, FOCUSABLE)).toBeNull();
  });
});
