import {
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  useInternalNode,
  useOptionsStore,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type InternalNode,
} from "@xyflow/react";
import { X } from "lucide-react";
import { cn } from "../lib/cn";

export type GraphFlowEdgeData = {
  removable: boolean;
  removeLabel: string;
  label: string | null;
  state: "idle" | "active" | "traversed" | "failed";
};

export type GraphFlowEdge = Edge<GraphFlowEdgeData, "graphFlow">;

// React Flow 13 paints every edge as its own SVG and lifts a selected edge
// above the label portal. This is `getElevatedEdgeZIndex` from @xyflow/system:
// the same z-index, later in the tree, keeps the disconnect button clickable
// without covering nodes that sit above the edge.
function edgeLabelZIndex(
  selected: boolean | undefined,
  elevateEdgesOnSelect: boolean,
  zIndexMode: string,
  sourceNode: InternalNode | undefined,
  targetNode: InternalNode | undefined,
): number {
  if (zIndexMode === "manual") return 0;
  const elevated = elevateEdgesOnSelect && selected ? 1000 : 0;
  const nodeZ = (node: InternalNode | undefined) =>
    node && (node.parentId || (elevateEdgesOnSelect && node.selected))
      ? node.internals.z
      : 0;
  return elevated + Math.max(nodeZ(sourceNode), nodeZ(targetNode));
}

export function GraphFlowEdgeComponent({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  style,
  selected,
  data,
}: EdgeProps<GraphFlowEdge>) {
  const { deleteElements } = useReactFlow();
  const elevateEdgesOnSelect = useOptionsStore((s) => s.elevateEdgesOnSelect);
  const zIndexMode = useOptionsStore((s) => s.zIndexMode);
  const sourceNode = useInternalNode(source);
  const targetNode = useInternalNode(target);
  const labelZ = edgeLabelZIndex(
    selected,
    elevateEdgesOnSelect,
    zIndexMode,
    sourceNode,
    targetNode,
  );
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 12,
  });

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={style}
        interactionWidth={32}
      />
      {data?.label || (selected && data?.removable) ? (
        <EdgeLabelRenderer>
          <div
            className="pointer-events-none absolute flex items-center gap-1"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              zIndex: labelZ,
            }}
          >
            {data.label ? (
              <span className="rounded-full border border-border bg-bg-elevated/95 px-2 py-0.5 text-[9px] font-medium text-fg-muted shadow-sm">
                {data.label}
              </span>
            ) : null}
            {selected && data.removable ? (
              <button
                type="button"
                aria-label={data.removeLabel}
                className={cn(
                  "nodrag nopan pointer-events-auto grid size-6 place-items-center rounded-full",
                  "border border-danger/45 bg-bg-elevated text-danger shadow-lg",
                  "transition hover:border-danger hover:bg-danger/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/35",
                )}
                onClick={() => void deleteElements({ edges: [{ id }] })}
              >
                <X size={12} />
              </button>
            ) : null}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}
