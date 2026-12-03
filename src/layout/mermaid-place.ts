import { fontForText } from "./font-coverage";
import { fitSkeletonsInto, getSkeletonBounds } from "./mermaid-layout";

import type {
  DiagramSource,
  MermaidBuild,
  MermaidBuildOptions,
  MermaidSkeleton,
  StoredDiagram,
} from "./mermaid-layout";
import type { PlainMermaidConversion } from "./mermaid-convert";

/** Where a diagram goes in an empty scene. */
export const DIAGRAM_DEFAULT_ORIGIN = 80;
const TITLE_FONT_SIZE = 28;
const TITLE_GAP = 70;
const FRAME_TITLE_FONT_SIZE = 36;
const FRAME_TITLE_SPACE = 64;
const MAX_FRAME_UPSCALE = 1.3;

/** Placement shared by scene writes and the offline layout evals. */
export function placeMermaidSkeletons(
  build: MermaidBuild<PlainMermaidConversion>,
  options: {
    style?: MermaidBuildOptions["style"];
    /** Stored with the diagram, for get_diagram. */
    source?: DiagramSource;
    /** The caller's node id per Mermaid id, stored on each node (create_diagram's semantic ids). */
    nodeIdByMermaidId?: ReadonlyMap<string, string>;
    title?: string;
    diagramId: string;
    origin?: { x: number; y: number };
    /** A slide's safe area: the diagram is fitted into it, under the title. */
    fitArea?: { x: number; y: number; width: number; height: number };
  },
): { skeletons: MermaidSkeleton[]; fitScale: number; origin: { x: number; y: number } } {
  const { diagramId, title, fitArea } = options;
  // Every element carries the diagram id; nodes their (Mermaid or caller) id,
  // and the title and first node the source: one copy survives either's deletion
  const mermaidIdByElementId = new Map(
    [...build.elementIdByMermaidId]
      .filter(([mermaidId]) => !mermaidId.endsWith("__title"))
      .map(([mermaidId, elementId]) => [elementId, mermaidId]),
  );
  // Group title bands sit on their group's top edge, so the diagram's own
  // arrows into the group cross them (the layout check allows that)
  const groupTitleIds = new Set(
    [...build.elementIdByMermaidId]
      .filter(([mermaidId]) => mermaidId.endsWith("__title"))
      .map(([, elementId]) => elementId),
  );
  const firstNodeId = build.skeletons.find(
    (skeleton) =>
      skeleton.id &&
      mermaidIdByElementId.has(skeleton.id) &&
      skeleton.type !== "arrow" &&
      skeleton.type !== "line",
  )?.id;
  const stored: StoredDiagram | undefined = options.source && {
    ...options.source,
    type: build.conversion.type,
    title: title ?? null,
    editable: build.editable,
  };
  const tag = (skeleton: MermaidSkeleton, isAnchor: boolean) => {
    const mermaidId =
      skeleton.id && skeleton.type !== "arrow" && skeleton.type !== "line"
        ? mermaidIdByElementId.get(skeleton.id)
        : undefined;
    const nodeId = mermaidId && (options.nodeIdByMermaidId?.get(mermaidId) ?? mermaidId);

    return {
      ...skeleton,
      customData: {
        ...(skeleton.customData as Record<string, unknown> | undefined),
        mcpDiagramId: diagramId,
        ...(nodeId ? { mcpNodeId: nodeId } : {}),
        ...(skeleton.id && groupTitleIds.has(skeleton.id) ? { mcpGroupTitle: true } : {}),
        ...(isAnchor && stored ? { mcpDiagram: stored } : {}),
      },
    };
  };
  let origin = options.origin ?? { x: DIAGRAM_DEFAULT_ORIGIN, y: DIAGRAM_DEFAULT_ORIGIN };
  let diagramSkeletons: MermaidSkeleton[];
  let fitScale = 1;

  if (fitArea) {
    // Fitted into the slide's safe area, under the title
    const safeArea = fitArea;
    origin = { x: safeArea.x, y: safeArea.y };
    const titleSpace = title ? FRAME_TITLE_SPACE : 0;
    const fitted = fitSkeletonsInto(
      build.skeletons,
      {
        x: safeArea.x,
        y: safeArea.y + titleSpace,
        width: safeArea.width,
        height: safeArea.height - titleSpace,
      },
      MAX_FRAME_UPSCALE,
    );
    diagramSkeletons = fitted.skeletons;
    fitScale = fitted.scale;
  } else {
    const topLeft = getSkeletonBounds(build.skeletons);
    const dx = origin.x - topLeft.x;
    const dy = origin.y + (title ? TITLE_GAP : 0) - topLeft.y;
    diagramSkeletons = build.skeletons.map((skeleton) => ({
      ...skeleton,
      x: (skeleton.x ?? 0) + dx,
      y: (skeleton.y ?? 0) + dy,
    }));
  }

  const placed: MermaidSkeleton[] = [
    ...(title
      ? [
          {
            type: "text",
            x: origin.x,
            y: origin.y,
            text: title,
            fontSize: fitArea ? FRAME_TITLE_FONT_SIZE : TITLE_FONT_SIZE,
            // Lilita One titles, or Nunito in the clean style (or a font that
            // has the title's letters)
            fontFamily: fontForText(options.style === "clean" ? 6 : 7, [title]),
            strokeColor: "#1e1e1e",
          },
        ]
      : []),
    ...diagramSkeletons,
  ].map((skeleton, index) =>
    tag(skeleton, (Boolean(title) && index === 0) || skeleton.id === firstNodeId),
  );

  return { skeletons: placed, fitScale, origin };
}
