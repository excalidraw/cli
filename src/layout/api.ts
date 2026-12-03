// What dist/mermaid.js takes and returns. Kept free of imports: the CLI's Node code, which
// TypeScript checks with other settings, reads these types too.

export interface MermaidDiagramOptions {
  /** Text size, in px. Default: 20. */
  fontSize?: number;
  /** Draw flowchart edges and state transitions as elbow arrows. Default: true. */
  elbow?: boolean;
  /** "excalidraw" keeps the hand-drawn look; "clean" draws smooth strokes, straight arrows and Nunito text. */
  style?: "excalidraw" | "clean";
  /** "auto" colors nodes by meaning; "none" keeps Mermaid's own colors. */
  colors?: "auto" | "none";
  /** Flowcharts: gap between nodes of a rank, in px. */
  nodeSpacing?: number;
  /** Flowcharts: gap between ranks, in px. */
  rankSpacing?: number;
  /** A title drawn above the diagram; defaults to the definition's own title. */
  title?: string;
}

export type MermaidDiagramResult =
  | {
      type: string;
      editable: boolean;
      elements: unknown[];
      files: Record<string, { id: string; mimeType: string; dataURL: string; created: number }>;
    }
  | { error: string };
