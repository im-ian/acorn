import { describe, expect, it, vi } from "vitest";
import type { PointerSensorProps } from "@dnd-kit/core";
import { HeldPointerSensor } from "./heldPointerSensor";

function press() {
  const target = document.createElement("div");
  document.body.append(target);
  const props = {
    active: "row",
    activeNode: { current: target },
    event: new MouseEvent("pointerdown", { clientX: 0, clientY: 0 }),
    context: { current: {} },
    options: { activationConstraint: { distance: 5 } },
    onStart: vi.fn(),
    onMove: vi.fn(),
    onEnd: vi.fn(),
    onCancel: vi.fn(),
    onAbort: vi.fn(),
    onPending: vi.fn(),
  };
  Object.defineProperty(props.event, "target", { value: target });
  new HeldPointerSensor(props as unknown as PointerSensorProps);
  return props;
}

function move(buttons: number) {
  document.dispatchEvent(
    new MouseEvent("pointermove", { clientX: 20, clientY: 0, buttons }),
  );
}

describe("HeldPointerSensor", () => {
  it("cancels instead of dragging when the press lost its pointerup", () => {
    const props = press();
    move(0);
    expect(props.onStart).not.toHaveBeenCalled();
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it("still drags while the button is held", () => {
    const props = press();
    move(1);
    expect(props.onStart).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new MouseEvent("pointerup"));
    expect(props.onEnd).toHaveBeenCalledTimes(1);
    expect(props.onCancel).not.toHaveBeenCalled();
  });
});
