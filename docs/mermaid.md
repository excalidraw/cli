# Mermaid diagrams

`mermaid` converts a [Mermaid](https://mermaid.js.org) definition into editable Excalidraw shapes and arrows and saves it as a scene or renders it. It lays diagrams out as the [Excalidraw+ MCP](https://plus.excalidraw.com/docs/mcp) does: [Pele](https://pele.run) places the shapes, then the arrows are re-routed and the nodes colored. It runs locally with the same browser as `render`, no API key needed. The browser is needed for scenes too: it measures the text so shapes fit their labels.

```bash
excalidraw mermaid flow.mmd --out flow.excalidraw
excalidraw mermaid flow.mmd --out flow.svg --style clean --title "Checkout"
echo "graph LR; A-->B" | excalidraw mermaid - --out - > flow.excalidraw

# Put the result in your workspace
excalidraw mermaid flow.mmd --out flow.excalidraw
excalidraw scenes create --name "Flow" --collection-id <collectionId> --file flow.excalidraw
```

- The format follows the `--out` extension (`.excalidraw`, `.json`, `.png`, `.svg`) or `--format`. Other extensions get an Excalidraw scene. With `--out -`, stdout carries only the scene JSON, PNG bytes or SVG markup.
- Flowcharts (including `swimlane-beta`), sequence, class, ER and state diagrams, mind maps, Gantt charts, quadrant charts and timelines become editable elements. Other types, such as pie charts, become one image in Excalidraw's colors, with the title as text above it.
- A syntax error fails the command with the line and column to fix.
- Labels use the same fonts as `render`, including the CJK font download; see [CJK fonts](rendering.md#cjk-fonts).
- The image options of `render`, such as `--scale` and `--theme`, apply to PNG and SVG output.

## Layout

- Flowchart edges and state transitions are elbow arrows, bound to both shapes, so they stay orthogonal when a shape is moved. Before they're bound, the routes are tidied: needless bends are dropped, edges that share a side of a shape get their own ports, parallel and overlapping runs are spread apart, and edges between the same two nodes in opposite directions don't draw over each other. Subgraph titles move out of the arrows' way. `--no-elbow` draws straight or curved arrows instead.
- Nodes are colored by meaning, unless they have their own `style` or `classDef`: decisions amber, databases green, start and end violet, the rest by subgraph. Built-in classes need no `classDef`: `A:::database`, or `class A,B service`. They are `service`, `database`, `queue`, `client`, `external`, `pending`, `warning`, `danger`, `error`, `success`, `decision`, `terminal`, `highlight` and `muted`, plus `note`, which draws a flowchart node as a sticky note. `--colors none` keeps Mermaid's own colors.
- Mind maps are laid out on both sides of their root, a color per branch.
- `--style clean` draws smooth strokes, straight instead of curved arrows, and Nunito text, instead of the hand-drawn look.
- `--title` draws a title above the diagram. Without it, the definition's own title (`title:` in its front matter) is drawn.
- `--node-spacing` and `--rank-spacing` set a flowchart's gaps between nodes of a rank (default 60) and between ranks (default 72), in pixels. Raise `--rank-spacing` for long edge labels.
- `--font-size` sets the text size (default 20).
- Nodes and edges are placed in the order they're declared: when two edges cross, swapping their lines, or the order of the nodes they lead to, usually untangles them.

The scene stores the definition and options on the diagram as the Excalidraw+ MCP does, so after you upload it, the MCP's `get_diagram` reads it back and `create_mermaid_diagram` with `replaceDiagramId` redraws it in place.
