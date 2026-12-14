import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcornRain } from "./AcornRain";

// Longest fall plus its delay, then the same tail AcornRain waits before
// dropping a batch. Fake timers also track the renderer, so the suite
// counts these cleanup handles instead of every pending timer.
const RAIN_CLEANUP_MS = (8.5 + 3.5) * 1000 + 200;

describe("AcornRain resource lifecycle", () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    vi.useFakeTimers();
    (
      globalThis as typeof globalThis & {
        IS_REACT_ACT_ENVIRONMENT?: boolean;
      }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: false })),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps only three active rain batches during repeated triggers", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const setSpy = vi.spyOn(window, "setTimeout");
    const clearSpy = vi.spyOn(window, "clearTimeout");
    act(() => root?.render(<AcornRain />));
    setSpy.mockClear();
    clearSpy.mockClear();

    act(() => {
      for (let i = 0; i < 5; i += 1) {
        window.dispatchEvent(new Event("acorn:shake-tree"));
      }
    });

    const scheduled = setSpy.mock.calls.filter(
      (call) => call[1] === RAIN_CLEANUP_MS,
    );
    expect(scheduled).toHaveLength(5);
    expect(clearSpy).toHaveBeenCalledTimes(2);
  });

  it("uses unique React keys for batches triggered in the same millisecond", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    act(() => root?.render(<AcornRain />));

    act(() => {
      window.dispatchEvent(new Event("acorn:shake-tree"));
      window.dispatchEvent(new Event("acorn:shake-tree"));
    });

    expect(consoleError.mock.calls.flat().join(" ")).not.toContain("same key");
  });

  it("clears batch cleanup timers when the host unmounts", () => {
    const setSpy = vi.spyOn(window, "setTimeout");
    const clearSpy = vi.spyOn(window, "clearTimeout");
    act(() => root?.render(<AcornRain />));
    setSpy.mockClear();
    clearSpy.mockClear();
    act(() => window.dispatchEvent(new Event("acorn:shake-tree")));
    const rainTimer = setSpy.mock.calls.findIndex(
      (call) => call[1] === RAIN_CLEANUP_MS,
    );
    expect(rainTimer).toBeGreaterThanOrEqual(0);

    act(() => root?.unmount());
    root = null;

    expect(clearSpy).toHaveBeenCalledWith(setSpy.mock.results[rainTimer]?.value);
  });
});
