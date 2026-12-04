import type { FlowchartModel } from "pele/lazy";

const isHorizontal = (direction: string | undefined) => direction === "LR" || direction === "RL";

/**
 * Subgraphs listed in each other (A in B and B in A), in order, or undefined.
 * Pele accepts them, but every walk of the nesting (the converter's and the
 * one below) would never end.
 */
export function findSubgraphCycle(model: FlowchartModel): string[] | undefined {
  const subgraphs = new Map(model.subgraphs.map((subgraph) => [subgraph.id, subgraph]));
  const done = new Set<string>();
  const path: string[] = [];
  const visit = (id: string): string[] | undefined => {
    if (path.includes(id)) {
      return path.slice(path.indexOf(id));
    }
    if (done.has(id)) {
      return undefined;
    }
    path.push(id);
    for (const member of subgraphs.get(id)!.nodes) {
      const cycle = subgraphs.has(member) ? visit(member) : undefined;
      if (cycle) {
        return cycle;
      }
    }
    path.pop();
    done.add(id);
    return undefined;
  };
  for (const id of subgraphs.keys()) {
    const cycle = visit(id);
    if (cycle) {
      return cycle;
    }
  }
  return undefined;
}

/**
 * A subgraph's `direction` across its parent's flow (`direction TB` in a
 * `flowchart LR`) stacks its ranks across that flow, so the members of one
 * rank line up along it, side by side: an edge from outside the subgraph to
 * one of them runs through the others (e.g. four unconnected apps with
 * `direction TB` become a row, and every app's edge to the libraries next to
 * them crosses the apps after it). Such a direction is dropped, and the
 * subgraph takes its parent's, as Mermaid does for every subgraph linked to
 * the outside. It's kept when the members linked outside have their ranks to
 * themselves, e.g. a chain of steps, which then reads across as asked.
 */
export function dropCrossFlowSubgraphDirections(model: FlowchartModel) {
  const subgraphs = new Map(model.subgraphs.map((subgraph) => [subgraph.id, subgraph]));
  const parentOf = new Map<string, string>();
  for (const subgraph of model.subgraphs) {
    for (const member of subgraph.nodes) {
      parentOf.set(member, subgraph.id);
    }
  }

  const directionOf = (subgraphId: string | undefined): string => {
    for (let id = subgraphId; id !== undefined; id = parentOf.get(id)) {
      const direction = subgraphs.get(id)?.dir;
      if (direction) {
        return direction;
      }
    }
    return model.direction ?? "TB";
  };
  const depthOf = (subgraphId: string) => {
    let depth = 0;
    for (let id = parentOf.get(subgraphId); id !== undefined; id = parentOf.get(id)) {
      depth++;
    }
    return depth;
  };
  // the subgraph's member (a node, or a subgraph in it) that holds `id`
  const memberOf = (id: string, subgraphId: string) => {
    for (let member = id, parent = parentOf.get(id); parent !== undefined; ) {
      if (parent === subgraphId) {
        return member;
      }
      member = parent;
      parent = parentOf.get(parent);
    }
    return undefined;
  };

  // outer subgraphs first: a dropped direction changes the parent's of those in it
  const ordered = [...model.subgraphs].sort((a, b) => depthOf(a.id) - depthOf(b.id));
  for (const subgraph of ordered) {
    if (
      !subgraph.dir ||
      isHorizontal(subgraph.dir) === isHorizontal(directionOf(parentOf.get(subgraph.id)))
    ) {
      continue;
    }

    const linkedOutside = new Set<string>();
    const edges: [string, string][] = [];
    for (const edge of model.edges) {
      const start = memberOf(edge.start, subgraph.id);
      const end = memberOf(edge.end, subgraph.id);
      if (start !== undefined && end !== undefined) {
        if (start !== end) {
          edges.push([start, end]);
        }
      } else if (start !== undefined || end !== undefined) {
        linkedOutside.add((start ?? end)!);
      }
    }
    if (!linkedOutside.size) {
      continue;
    }

    const ranks = rankMembers(subgraph.nodes, edges);
    const sizes = new Map<number, number>();
    for (const rank of ranks.values()) {
      sizes.set(rank, (sizes.get(rank) ?? 0) + 1);
    }
    if ([...linkedOutside].some((member) => sizes.get(ranks.get(member)!)! > 1)) {
      subgraph.dir = undefined;
    }
  }
}

/**
 * Each member's rank along the subgraph's direction: its longest path from a
 * member nothing inside points at, with the edges that close a cycle left out.
 */
function rankMembers(members: string[], edges: [string, string][]) {
  const next = new Map(members.map((member) => [member, [] as string[]]));
  const pointedAt = new Set<string>();
  for (const [start, end] of edges) {
    next.get(start)?.push(end);
    pointedAt.add(end);
  }

  // depth first from the sources: an edge back to an open member closes a cycle
  const state = new Map<string, "open" | "done">();
  const forward = new Map(members.map((member) => [member, [] as string[]]));
  const finished: string[] = [];
  const visit = (member: string) => {
    state.set(member, "open");
    for (const other of next.get(member) ?? []) {
      if (state.get(other) === "open") {
        continue;
      }
      forward.get(member)!.push(other);
      if (!state.has(other)) {
        visit(other);
      }
    }
    state.set(member, "done");
    finished.push(member);
  };
  for (const member of [
    ...members.filter((member) => !pointedAt.has(member)),
    ...members.filter((member) => pointedAt.has(member)),
  ]) {
    if (!state.has(member)) {
      visit(member);
    }
  }

  const ranks = new Map(members.map((member) => [member, 0]));
  for (const member of finished.reverse()) {
    for (const other of forward.get(member)!) {
      ranks.set(other, Math.max(ranks.get(other)!, ranks.get(member)! + 1));
    }
  }
  return ranks;
}
