import type { Edge, Node as FlowNode } from "@xyflow/react";
import type { AttachmentKind, NodeMeta, NodeTag } from "@/api/types";
import type { TreeState } from "@/store/treeStore";
import { selectExhibits, selectThread } from "@/store/treeStore";
import { caseLayout } from "@/store/layout";

/** The id tag of a compact card still being written (nodeActions.compactNode): its string marches until it lands. */
export const COMPACTING_TAG = "compact:";
const compacting = (id: string) => id.startsWith(`pending:${COMPACTING_TAG}`);

/**
 * The ReactFlow adapter: tree structure in, React Flow nodes and edges out.
 * (Listed as a blocking open item in DEVELOPMENT.md §6.)
 *
 * It reads ONLY the store's structure slice. A streamed chat token touches the
 * content slice, so it never reaches here and never re-renders the map
 * (ARCHITECTURE.md §7.2). Pure, so it is unit-tested without React.
 */

/** How a node is drawn. Figma "Node" variants: Default / Path / Selected (Hover is CSS). */
export type MindMapNodeState = "default" | "path" | "selected";

export interface MindMapNodeData extends Record<string, unknown> {
  title: string;
  /** how it's drawn: "selected" is the card held up, the picked one or, while the reader points into the chat, the
   * card whose part of the thread is under the pointer */
  state: MindMapNodeState;
  /** the picked card itself (the chat's), whichever card is held up */
  active: boolean;
  tags: AttachmentKind[];
  /** Draw the incoming-edge dot on top (every node but the root). */
  hasParent: boolean;
  /** Draw the outgoing-edge dot underneath (every node but a leaf). */
  hasChildren: boolean;
  /** Its place in the case, outline-numbered like exhibits: "1", "1.2", "1.2.1". */
  exhibit: string;
  /** The parent exhibit labels for a joint exhibit. */
  subtitle: string | null;
  /** This card is a parent of a merge (draw the outgoing dot). */
  feedsMerge: boolean;
  tokens: number;
  /** A debate's verdict card (node_type "debate"). */
  debate: boolean;
  /** A question an AI asked the user (node_type "question"). */
  question: boolean;
  /** A compact card (node_type "compact"): a thread's summary, where the context starts afresh. */
  compact: boolean;
  /** Its coloured tag, if it has one. */
  tag: NodeTag | null;
}

export type MindMapFlowNode = FlowNode<MindMapNodeData, "tangent">;

export type StructureSlice = Pick<TreeState, "rootId" | "nodesById" | "childrenByParent" | "activeNodeId"> & {
  /** the card whose part of the chat the pointer is over (chatLayout.reading) */
  reading?: string | null;
};

/** Shown for a node the summarizer hasn't titled yet (a fresh fork). */
export const UNTITLED = "New tangent";
/** ...and for a merged node, until the same happens. */
export const UNTITLED_MERGE = "Merged tangents";

export function toFlow(s: StructureSlice): { nodes: MindMapFlowNode[]; edges: Edge[] } {
  const { positions, merges } = caseLayout(s);
  const feeding = new Set([...merges.values()].flat());
  // The selected node and its ancestors are "on the path" -- the history the
  // chat panel shows. Everything else is dimmed.
  // (through a merged node, both branches it merged: selectThread)
  const path = s.activeNodeId ? selectThread(s, s.activeNodeId) : new Set<string>();

  // the card held up: the one being read in the chat, if it's on the thread, else the picked one
  const held = s.reading && path.has(s.reading) ? s.reading : s.activeNodeId;
  const stateOf = (id: string): MindMapNodeState => (id === held ? "selected" : path.has(id) ? "path" : "default");

  const exhibits = selectExhibits(s);

  const nodes: MindMapFlowNode[] = [];
  const edges: Edge[] = [];

  // in reading order, row by row and left to right: the board's cards are its Tab order (and a screen reader's)
  const placed = Object.entries(positions).sort(([, a], [, b]) => a.y - b.y || a.x - b.x);
  for (const [id, position] of placed) {
    const meta: NodeMeta | undefined = s.nodesById[id];
    if (!meta) continue;
    nodes.push({
      id,
      type: "tangent",
      position,
      data: {
        title: meta.title ?? (merges.has(id) ? UNTITLED_MERGE : UNTITLED),
        state: stateOf(id),
        active: id === s.activeNodeId,
        tags: meta.attachment_kinds ?? [],
        hasParent: meta.parent_id !== null,
        hasChildren: (s.childrenByParent[id]?.length ?? 0) > 0 || feeding.has(id),
        exhibit: exhibits[id],
        subtitle: merges.has(id) ? merges.get(id)!.map((source) => exhibits[source]).filter(Boolean).join(" + ") : null,
        feedsMerge: feeding.has(id),
        tokens: meta.tokens,
        debate: meta.node_type === "debate",
        question: meta.node_type === "question",
        compact: meta.node_type === "compact",
        tag: meta.tag ?? null,
      },
    });
    const sources = merges.get(id);
    if (sources) {
      // a merged card's strings come from both its sources, not from where they parted; red while it's on the path
      for (const source of sources) {
        edges.push({
          id: `${source}->${id}`,
          source,
          target: id,
          type: "string",
          className: path.has(id) ? "mindmap-edge mindmap-edge-merge mindmap-edge-path" : "mindmap-edge mindmap-edge-merge",
        });
      }
    } else if (meta.parent_id && positions[meta.parent_id]) {
      // An edge is on the path when both its ends are.
      const onPath = path.has(id) && path.has(meta.parent_id);
      edges.push({
        id: `${meta.parent_id}->${id}`,
        source: meta.parent_id,
        target: id,
        type: "string",
        className: onPath ? "mindmap-edge mindmap-edge-path" : "mindmap-edge",
        ...(compacting(id) && { data: { working: true } }),
      });
    }
  }

  // SVG paints in document order: path edges last, so red always crosses over grey.
  const onPath = (e: Edge) => Number(e.className?.includes("mindmap-edge-path") ?? false);
  edges.sort((a, b) => onPath(a) - onPath(b));
  return { nodes, edges };
}

/** Last time's objects, kept where nothing about them changed: React Flow skips a node whose object is the one it had,
 * and the memoised cards skip a render. Picking a card rebuilds every node's data (toFlow), but only the cards whose
 * state moved (onto or off the path) really change. `kept` is updated to `next` in place. */
export function keepUnchanged<T extends { id: string }>(next: T[], kept: Map<string, T>, same: (a: T, b: T) => boolean): T[] {
  const out = next.map((item) => {
    const old = kept.get(item.id);
    return old && same(old, item) ? old : item;
  });
  kept.clear();
  for (const item of out) kept.set(item.id, item);
  return out;
}

const sameValue = (a: unknown, b: unknown) =>
  Object.is(a, b) || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

const shallowSame = (a: object | undefined, b: object | undefined) => {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};

export const sameNode = (a: MindMapFlowNode, b: MindMapFlowNode) =>
  a.type === b.type && a.position.x === b.position.x && a.position.y === b.position.y && shallowSame(a.data, b.data);

export const sameEdge = (a: Edge, b: Edge) =>
  a.source === b.source && a.target === b.target && a.type === b.type && a.className === b.className && shallowSame(a.data, b.data);
