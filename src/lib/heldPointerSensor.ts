import { PointerSensor, type PointerSensorProps } from "@dnd-kit/core";

/**
 * PointerSensor that drops a press once the button is no longer held.
 *
 * The click that focuses an inactive macOS window can lose its pointerup, and
 * stock dnd-kit keeps the press pending, so the next plain mouse move past the
 * activation distance starts a drag nobody asked for. A pointermove with no
 * buttons down proves the press already ended, so it cancels through
 * PointerSensor's own pointercancel path.
 */
export class HeldPointerSensor extends PointerSensor {
  constructor(props: PointerSensorProps) {
    const doc = (props.event.target as Node | null)?.ownerDocument ?? document;
    const onMove = (event: PointerEvent) => {
      if (event.buttons !== 0) return;
      detach();
      doc.dispatchEvent(new Event("pointercancel"));
    };
    const detach = () => doc.removeEventListener("pointermove", onMove, true);
    // Capture runs before dnd-kit's bubble listener on the same document.
    doc.addEventListener("pointermove", onMove, true);
    super({
      ...props,
      onEnd: () => {
        detach();
        props.onEnd();
      },
      onCancel: () => {
        detach();
        props.onCancel();
      },
    });
  }
}
