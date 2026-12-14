import { describe, expect, it } from "vitest";
import {
  getTerminalLimbo,
  isTerminalParked,
  setTerminalSlotParked,
  shouldFitTerminal,
  terminalElementHasLayoutBox,
} from "./terminalLimbo";

describe("isTerminalParked", () => {
  it("is true for a terminal container parked in limbo", () => {
    const slot = document.createElement("div");
    const container = document.createElement("div");
    slot.appendChild(container);
    getTerminalLimbo().appendChild(slot);
    expect(isTerminalParked(container)).toBe(true);
  });

  it("is false once the slot moves into a pane body", () => {
    const pane = document.createElement("div");
    document.body.appendChild(pane);
    const slot = document.createElement("div");
    const container = document.createElement("div");
    slot.appendChild(container);
    getTerminalLimbo().appendChild(slot);
    pane.appendChild(slot);
    expect(isTerminalParked(container)).toBe(false);
    expect(isTerminalParked(null)).toBe(false);
  });

  it("follows a slot parked inside its pane body", () => {
    const pane = document.createElement("div");
    document.body.appendChild(pane);
    const slot = document.createElement("div");
    const container = document.createElement("div");
    slot.appendChild(container);
    pane.appendChild(slot);

    setTerminalSlotParked(slot, true);
    expect(isTerminalParked(container)).toBe(true);
    expect(slot.style.visibility).toBe("hidden");
    expect(slot.style.transform).not.toBe("");

    setTerminalSlotParked(slot, false);
    expect(isTerminalParked(container)).toBe(false);
    expect(slot.style.visibility).toBe("");
    expect(slot.style.transform).toBe("");
    pane.remove();
  });

  it("takes the keyboard away from a terminal it hides", () => {
    const pane = document.createElement("div");
    document.body.appendChild(pane);
    const slot = document.createElement("div");
    const textarea = document.createElement("textarea");
    slot.appendChild(textarea);
    pane.appendChild(slot);
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);

    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    setTerminalSlotParked(slot, true);
    expect(document.activeElement).not.toBe(textarea);

    // Focus that lives outside the slot is none of its business.
    elsewhere.focus();
    setTerminalSlotParked(slot, true);
    expect(document.activeElement).toBe(elsewhere);
    pane.remove();
    elsewhere.remove();
  });
});

describe("shouldFitTerminal", () => {
  it("fits a visible box, including after the terminal has been on screen", () => {
    expect(
      shouldFitTerminal({
        parked: false,
        hasLayoutBox: true,
        fittedOnScreen: false,
      }),
    ).toBe(true);
    expect(
      shouldFitTerminal({
        parked: false,
        hasLayoutBox: true,
        fittedOnScreen: true,
      }),
    ).toBe(true);
  });

  it("measures limbo once, before any on-screen fit", () => {
    expect(
      shouldFitTerminal({
        parked: true,
        hasLayoutBox: true,
        fittedOnScreen: false,
      }),
    ).toBe(true);
    expect(
      shouldFitTerminal({
        parked: true,
        hasLayoutBox: true,
        fittedOnScreen: true,
      }),
    ).toBe(false);
  });

  it("never fits a container with no layout box", () => {
    expect(
      shouldFitTerminal({
        parked: false,
        hasLayoutBox: false,
        fittedOnScreen: false,
      }),
    ).toBe(false);
    expect(
      shouldFitTerminal({
        parked: false,
        hasLayoutBox: false,
        fittedOnScreen: true,
      }),
    ).toBe(false);
  });
});

describe("terminalElementHasLayoutBox", () => {
  it("rejects a missing element and a zero rect", () => {
    expect(terminalElementHasLayoutBox(null)).toBe(false);
    const hidden = document.createElement("div");
    hidden.getClientRects = () =>
      ({
        length: 1,
        item: () =>
          ({
            width: 0,
            height: 0,
          }) as DOMRect,
      }) as unknown as DOMRectList;
    expect(terminalElementHasLayoutBox(hidden)).toBe(false);
  });

  it("accepts a rect with area", () => {
    const visible = document.createElement("div");
    visible.getClientRects = () =>
      ({
        length: 1,
        item: () =>
          ({
            width: 640,
            height: 400,
          }) as DOMRect,
      }) as unknown as DOMRectList;
    expect(terminalElementHasLayoutBox(visible)).toBe(true);
  });
});
