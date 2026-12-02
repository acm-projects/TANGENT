import { api, forkedProjectIdOf } from "@/api";
import type { ForkInfo } from "@/api";
import type { NodeMeta, NodeTag } from "@/api/types";
import { useDebateStore } from "@/store/debateStore";
import { COMPACTING_TAG } from "./toFlow";
import { selectIsLeaf, useTreeStore } from "@/store/treeStore";

/* The map's per-node actions, shared with the chat's "branch" button.
 * Both throw on failure; the caller decides where the error shows. */

/** The write landed in the user's new copy of a shared project: go there and open `nodeId` (the copy's id). */
export function switchToFork(fork: ForkInfo, nodeId: string | null, notice?: string) {
  useTreeStore.getState().requestSwitch({ slug: fork.workspace_slug, projectId: fork.project_id, nodeId }, notice);
}

/** The user already has a copy and the ids they sent belong to the original: send them to it, don't retry. */
export async function redirectToCopy(copyId: string) {
  const { workspace_slug } = await api.projects.get(copyId);
  useTreeStore.getState().requestSwitch({ slug: workspace_slug, projectId: copyId, nodeId: null }, "You already have your own copy.");
}

/** Read the tree again after the server added cards (Gent's work, a question an AI asked): the map takes the new
 * structure and keeps the selection, cached chats and replies still streaming. */
let refreshes = 0;

export async function refreshTree(projectId: string) {
  const mine = ++refreshes;
  const { tree, nodes } = await api.trees.forProject(projectId);
  if (mine !== refreshes) return; // a newer re-read was sent meanwhile: an older answer must not undo it
  const store = useTreeStore.getState();
  if (store.project?.id !== projectId || !tree.root_node_id) return; // the user moved on meanwhile
  store.refreshStructure(tree.root_node_id, nodes);
}

/** Answer a question card. The branch the answer opens (or opened before) joins the map and is selected; the card
 * is re-read so its list of answers shows the new branch. Resolves to that branch and, when a card's model asked, the
 * prompt that continues its research there (null when a fork moved the user into their copy). */
export async function answerQuestion(nodeId: string, answer: string | string[]) {
  const res = await api.nodes.answer(nodeId, answer);
  if (res.fork) {
    switchToFork(res.fork, res.node.id);
    return null;
  }
  // the new branch (the chain's next question card, or where the research goes on) and the card's answer links
  const projectId = useTreeStore.getState().project?.id;
  if (projectId) await refreshTree(projectId).catch(() => {});
  if (!useTreeStore.getState().nodesById[res.node.id]) useTreeStore.getState().addNode(res.node);
  useTreeStore.getState().setActive(res.node.id);
  return { nodeId: res.node.id, continuePrompt: res.continue_prompt };
}

/** A node's chats: from the store, or the first time this visit from the server, which the store then keeps. */
export async function loadChats(nodeId: string) {
  const cached = useTreeStore.getState().chatsByNode[nodeId];
  if (cached) return cached;
  const { chats } = await api.nodes.get(nodeId);
  // the chat panel may have loaded them meanwhile (and a send started): keep what it has
  if (!useTreeStore.getState().chatsByNode[nodeId]) useTreeStore.getState().setChats(nodeId, chats);
  return useTreeStore.getState().chatsByNode[nodeId] ?? chats;
}

const PENDING = "pending:";

/** A fork the server hasn't confirmed yet: it can't be sent to or forked until it has a real id.
 * Deleting it is queued instead (deleteNode). */
export const isPending = (nodeId: string | null) => Boolean(nodeId?.startsWith(PENDING));
// a compact card still being written (toFlow marches its string until the summary lands)
const COMPACTING = `${PENDING}${COMPACTING_TAG}`;

/** Placeholders deleted before the server answered: each waits for the real node (or null if none was made). */
const queuedDeletes = new Map<string, (node: NodeMeta | null) => void>();

/** Real ids that replaced a pending fork. Their card is already on the map, so it doesn't pin in again. */
export const confirmedForks = new Set<string>();

/** Start a tangent: a new child of `nodeId`, selected and ready to prompt.
 * Optimistic: a placeholder child appears at once and is swapped for the server's node when it
 * answers, or removed (selection restored) if the fork fails. */
export async function forkNode(nodeId: string) {
  const store = useTreeStore.getState();
  const parent = store.nodesById[nodeId];
  const previous = store.activeNodeId;
  const tempId = PENDING + crypto.randomUUID();
  if (parent) {
    const siblings = store.childrenByParent[nodeId] ?? [];
    const forkIndex = Math.max(-1, ...siblings.map((id) => store.nodesById[id]?.fork_index ?? 0)) + 1;
    store.addNode({
      ...parent,
      id: tempId,
      parent_id: nodeId,
      fork_index: forkIndex,
      node_type: null,
      title: null,
      summary: null,
      created_at: new Date().toISOString(),
      attachment_kinds: [],
      // a new card, not a copy: the parent may be a merge, and its tokens are its own
      merge_source_ids: [],
      tokens: 0,
    });
    store.setChats(tempId, []);
    store.setActive(tempId);
    store.requestCompose();
  }
  const drop = () => {
    const s = useTreeStore.getState();
    const wasActive = s.activeNodeId === tempId;
    s.removeNode(tempId);
    if (wasActive) s.setActive(previous);
  };

  // the placeholder was deleted meanwhile: hand the outcome to that delete instead of showing it
  const takeQueued = () => {
    const waiting = queuedDeletes.get(tempId);
    queuedDeletes.delete(tempId);
    return waiting;
  };

  let res;
  try {
    res = await api.nodes.fork(nodeId);
  } catch (e) {
    const waiting = takeQueued();
    drop();
    if (waiting) return waiting(null); // nothing was made, so nothing to delete
    const copyId = forkedProjectIdOf(e);
    if (copyId) return redirectToCopy(copyId);
    throw e;
  }
  const { fork, ...child } = res;
  // The new node already lives in the copy; the switch loads that tree and opens it.
  if (fork) {
    takeQueued()?.(null); // shortcut: a fork that landed in a copy stays there; the switch shows it
    drop();
    return switchToFork(fork, child.id);
  }
  const waiting = takeQueued();
  if (waiting) return waiting(child);
  const s = useTreeStore.getState();
  if (!parent) {
    // the parent isn't in the store, so there was no placeholder: just add the node
    s.addNode(child);
    s.setChats(child.id, []);
    s.setActive(child.id);
    return;
  }
  // replaceNode ignores a placeholder that's gone (the tree reloaded, or the parent was deleted meanwhile)
  confirmedForks.add(child.id);
  s.replaceNode(tempId, child);
}

/** Branch from a reply mid-way through a node: the node is cut after it (the rest, and every branch the
 * node had, move down into a new child) and a new tangent starts beside that child, selected.
 * Optimistic like forkNode: placeholders for both appear at once and are swapped for the server's nodes,
 * or the cut is undone if the server refuses. */
export async function splitNode(nodeId: string, afterIndex: number) {
  const store = useTreeStore.getState();
  const node = store.nodesById[nodeId];
  const chats = store.chatsByNode[nodeId];
  if (!node || !chats) return;
  const before = { nodesById: store.nodesById, childrenByParent: store.childrenByParent, activeNodeId: store.activeNodeId };
  const siblings = store.childrenByParent[nodeId] ?? [];
  const nextIndex = Math.max(0, ...siblings.map((id) => store.nodesById[id]?.fork_index ?? 0)) + 1;
  const question = chats.slice(afterIndex + 1).find((m) => m.role === "user")?.content;
  const placeholder = (forkIndex: number, title: string | null): NodeMeta => ({
    ...node,
    id: PENDING + crypto.randomUUID(),
    parent_id: nodeId,
    fork_index: forkIndex,
    title,
    summary: null,
    created_at: new Date().toISOString(),
    attachment_kinds: [],
    // a new card, not a copy: the node it was cut from may be a merge, and its tokens stay with it
    merge_source_ids: [],
    tokens: 0,
  });
  const tail = placeholder(nextIndex, question?.slice(0, 40) ?? null);
  const tangent = { ...placeholder(nextIndex + 1, null), node_type: null };
  store.splitNode(nodeId, afterIndex, tail, tangent);
  store.setActive(tangent.id);
  store.requestCompose();

  // a placeholder deleted meanwhile hands its real node (or null: none was made) to that delete
  const settle = (tempId: string, real: NodeMeta | null) => {
    const waiting = queuedDeletes.get(tempId);
    queuedDeletes.delete(tempId);
    if (waiting) waiting(real);
    return Boolean(waiting);
  };
  // shortcut: rollback restores the map as it was before the cut, so a structure change made elsewhere
  // during the request is lost with it; fine for one round trip, revisit if splits get slow
  const undo = () =>
    useTreeStore.setState((s) => {
      const chatsByNode = { ...s.chatsByNode, [nodeId]: chats };
      delete chatsByNode[tail.id];
      delete chatsByNode[tangent.id];
      const lost = s.activeNodeId === tail.id || s.activeNodeId === tangent.id;
      return { ...before, chatsByNode, activeNodeId: lost ? before.activeNodeId : s.activeNodeId };
    });

  let res;
  try {
    res = await api.nodes.split(nodeId, afterIndex, true);
  } catch (e) {
    settle(tail.id, null);
    settle(tangent.id, null);
    undo();
    const copyId = forkedProjectIdOf(e);
    if (copyId) return redirectToCopy(copyId);
    throw e;
  }
  if (res.fork) {
    // shortcut: like forkNode, a split that landed in a copy stays there; the switch shows it
    settle(tail.id, null);
    settle(tangent.id, null);
    undo();
    return switchToFork(res.fork, res.tangent?.id ?? res.tail.id);
  }
  const s = useTreeStore.getState();
  for (const [temp, real] of [[tail, res.tail], [tangent, res.tangent]] as const) {
    if (!real || settle(temp.id, real)) continue;
    confirmedForks.add(real.id);
    s.replaceNode(temp.id, real);
  }
}

/** Merge two cards. A card and its only branch, in a straight line, become one card: the deeper one's
 * messages are appended to the shallower (a split undone). Two cards at the ends of separate branches join
 * into a new card carrying both (mergeBranches). Optimistic either way: the map changes at once and goes
 * back if the server refuses. Anything else throws a message saying why it can't merge. */
export async function mergeNodes(a: string, b: string) {
  const store = useTreeStore.getState();
  const [na, nb] = [store.nodesById[a], store.nodesById[b]];
  if (!na || !nb || a === b) return;
  const [parent, child] = nb.parent_id === a ? [na, nb] : na.parent_id === b ? [nb, na] : [null, null];
  if (!parent || !child) return mergeBranches(a, b);
  if (child.merge_source_ids?.length) throw new Error("A merge can't be folded into one of its sources.");
  if (Object.values(store.nodesById).some((node) => node.merge_source_ids?.includes(parent.id))) {
    throw new Error("A card that feeds a merge can't take its child back in.");
  }
  if ((store.childrenByParent[parent.id] ?? []).length > 1) {
    throw new Error("Other tangents grow from that card, so it can't take this one back in.");
  }
  if (isPending(a) || isPending(b)) throw new Error("That card is still being made. Try again in a moment.");
  if (parent.id in store.streaming || child.id in store.streaming) throw new Error("Wait for the reply to finish first.");

  await Promise.all([loadChats(parent.id), loadChats(child.id)]);
  const now = useTreeStore.getState();
  const before = {
    nodesById: now.nodesById,
    childrenByParent: now.childrenByParent,
    chatsByNode: now.chatsByNode,
    activeNodeId: now.activeNodeId,
  };
  now.joinChild(parent.id);
  if (useTreeStore.getState().activeNodeId !== parent.id) useTreeStore.getState().setActive(parent.id);
  useTreeStore.getState().requestCompose();

  let res;
  try {
    res = await api.nodes.join(parent.id);
  } catch (e) {
    // shortcut: like splitNode's, the rollback restores the map as it was, dropping any other change meanwhile
    useTreeStore.setState(before);
    const copyId = forkedProjectIdOf(e);
    if (copyId) return redirectToCopy(copyId);
    throw e;
  }
  const { fork, ...joined } = res;
  if (fork) {
    useTreeStore.setState(before);
    return switchToFork(fork, joined.id);
  }
  useTreeStore.getState().updateNode(joined);
}

/** Two leaves become a new two-parent card (POST /nodes/merge). */
async function mergeBranches(a: string, b: string) {
  const store = useTreeStore.getState();
  if (!selectIsLeaf(store, a) || !selectIsLeaf(store, b)) {
    throw new Error("Only cards at the ends of their tangents can be merged.");
  }
  if (a === b) throw new Error("Pick two different cards to merge.");
  if (isPending(a) || isPending(b)) throw new Error("That card is still being made. Try again in a moment.");
  if (a in store.streaming || b in store.streaming) throw new Error("Wait for the reply to finish first.");
  const siblings = store.childrenByParent[a] ?? [];
  const temp: NodeMeta = {
    ...store.nodesById[a]!,
    id: PENDING + crypto.randomUUID(),
    parent_id: a,
    fork_index: Math.max(0, ...siblings.map((id) => store.nodesById[id]?.fork_index ?? 0)) + 1,
    title: null,
    summary: null,
    created_at: new Date().toISOString(),
    attachment_kinds: [],
    tokens: 0,
    merge_source_ids: [a, b],
  };
  const previous = store.activeNodeId;
  store.addNode(temp);
  store.setChats(temp.id, []);
  store.setActive(temp.id);
  store.requestCompose();

  const queued = () => {
    const waiting = queuedDeletes.get(temp.id);
    queuedDeletes.delete(temp.id);
    return waiting;
  };
  const drop = () => {
    const s = useTreeStore.getState();
    const wasActive = s.activeNodeId === temp.id;
    s.removeNode(temp.id);
    if (wasActive) s.setActive(previous);
  };

  let res;
  try {
    res = await api.nodes.merge([a, b]);
  } catch (e) {
    queued()?.(null);
    drop();
    const copyId = forkedProjectIdOf(e);
    if (copyId) return redirectToCopy(copyId);
    throw e;
  }
  const { fork, ...merged } = res;
  if (fork) {
    queued()?.(null);
    drop();
    return switchToFork(fork, merged.id);
  }
  const real = merged;
  const waiting = queued();
  if (waiting) return waiting(real);
  confirmedForks.add(real.id);
  useTreeStore.getState().replaceNode(temp.id, real);
}

/** Start the project over from its root card: every other card goes and the root is blank again. Optimistic: the
 * map is cleared at once and put back exactly as it was if the server refuses. A sharee's reset lands in their new
 * copy, so go there. */
export async function resetProject(rootId: string) {
  const before = useTreeStore.getState();
  const root = before.nodesById[rootId];
  if (!root) return;
  const saved = {
    rootId: before.rootId, nodesById: before.nodesById, childrenByParent: before.childrenByParent,
    activeNodeId: before.activeNodeId, chatsByNode: before.chatsByNode, unread: before.unread,
  };
  const blank = { ...root, title: null, summary: null, tokens: 0, model: null };
  useTreeStore.setState({
    nodesById: { [rootId]: blank }, childrenByParent: {}, activeNodeId: rootId, chatsByNode: { [rootId]: [] }, unread: {},
  });
  try {
    const { fork, ...meta } = await api.nodes.reset(rootId);
    if (fork) return switchToFork(fork, meta.id);
    useTreeStore.getState().updateNode(meta);
  } catch (e) {
    useTreeStore.setState(saved);
    throw e;
  }
}

/** Delete a node and everything branching from it. Optimistic: the branch goes at once and is put
 * back (with its chats, and the selection if it was inside) if the server refuses.
 * A placeholder fork goes at once too; its delete is sent as soon as the server confirms the real node. */
export async function deleteNode(nodeId: string) {
  const store = useTreeStore.getState();
  const gone = new Set([nodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of gone) {
      for (const child of store.childrenByParent[id] ?? []) {
        if (!gone.has(child)) {
          gone.add(child);
          changed = true;
        }
      }
    }
    for (const node of Object.values(store.nodesById)) {
      if (!gone.has(node.id) && node.merge_source_ids?.some((source) => gone.has(source))) {
        gone.add(node.id);
        changed = true;
      }
    }
  }
  const ids = [...gone];
  const nodes = ids.flatMap((id) => store.nodesById[id] ?? []);
  const chats = ids.flatMap((id) => (store.chatsByNode[id] ? [[id, store.chatsByNode[id]] as const] : []));
  let previous = store.activeNodeId;
  store.removeNode(nodeId);
  if (isPending(nodeId)) {
    const real = await new Promise<NodeMeta | null>((res) => queuedDeletes.set(nodeId, res));
    if (!real) return;
    // a placeholder has no children: restoring means putting the real node back where it was
    nodes.splice(0, 1, real);
    if (chats.length) chats.splice(0, 1, [real.id, chats[0]![1]]);
    ids.splice(0, 1, real.id);
    if (previous === nodeId) previous = real.id;
    nodeId = real.id;
  }
  try {
    await api.nodes.delete(nodeId);
    // A deleted card may have been a debate branch (the API doesn't say so on a node, and a delete can take a
    // whole subtree), whose direction is free again on the verdict card. Any open card re-reads once the server has deleted it.
    useDebateStore.getState().refreshBranches();
  } catch (e) {
    const now = () => useTreeStore.getState(); // each add changes the state, so read it fresh
    const remaining = new Map(nodes.map((node) => [node.id, node]));
    while (remaining.size) {
      const ready = [...remaining.values()].filter((node) => {
        const parents = [...(node.parent_id ? [node.parent_id] : []), ...(node.merge_source_ids ?? [])];
        return parents.every((parent) => !remaining.has(parent));
      });
      if (!ready.length) throw new Error("Could not restore the deleted tangent because its parent graph is cyclic.");
      for (const n of ready) {
        if (n.parent_id && now().nodesById[n.parent_id] && !now().nodesById[n.id]) now().addNode(n);
        remaining.delete(n.id);
      }
    }
    for (const [id, c] of chats) if (now().nodesById[id]) now().setChats(id, c);
    // removeNode moved a selection inside the branch to its parent; put it back unless the user has moved on
    const parent = nodes[0]?.parent_id ?? null;
    if (previous && ids.includes(previous) && now().activeNodeId === parent) now().setActive(previous);
    throw e;
  }
}

/** The map after a compact: the server's new compact card joins it (re-read with the rest of the tree). */
async function withCompactCard(compact: NodeMeta) {
  const projectId = useTreeStore.getState().project?.id;
  if (projectId) await refreshTree(projectId).catch(() => {});
  if (!useTreeStore.getState().nodesById[compact.id]) useTreeStore.getState().addNode(compact);
}

/** Compact a card: its model summarises the thread down to it into a new compact card under it, which is selected,
 * so the conversation goes on from the summary. Not optimistic: the summary is the model's to write. */
export async function compactNode(nodeId: string) {
  // the card goes on the board at once, its string marching while the model writes the summary
  const store = useTreeStore.getState();
  const parent = store.nodesById[nodeId];
  const tempId = COMPACTING + crypto.randomUUID();
  if (parent) {
    const siblings = store.childrenByParent[nodeId] ?? [];
    store.addNode({
      ...parent,
      id: tempId,
      parent_id: nodeId,
      fork_index: Math.max(-1, ...siblings.map((id) => store.nodesById[id]?.fork_index ?? 0)) + 1,
      node_type: "compact",
      title: "Compacting…",
      summary: null,
      created_at: new Date().toISOString(),
      attachment_kinds: [],
      merge_source_ids: [],
      tokens: 0,
      tag: null,
    });
  }
  let res;
  try {
    res = await api.nodes.compact(nodeId);
  } catch (e) {
    useTreeStore.getState().removeNode(tempId);
    throw e;
  }
  if (res.fork) {
    useTreeStore.getState().removeNode(tempId);
    return switchToFork(res.fork, res.node.id);
  }
  // the real card takes the placeholder's place (it already pinned in), then the tree is re-read
  confirmedForks.add(res.node.id);
  useTreeStore.getState().replaceNode(tempId, res.node);
  // the placeholder's empty thread came across with it: read the real card's, which holds the summary
  const fresh = await api.nodes.get(res.node.id).catch(() => null);
  if (fresh) useTreeStore.getState().setChats(res.node.id, fresh.chats);
  await withCompactCard(res.node);
  useTreeStore.getState().setActive(res.node.id);
}

/** Pin a coloured tag on a card, or take it off (null). At once (optimistic, put back on failure). */
export async function tagNode(nodeId: string, tag: NodeTag | null) {
  const before = useTreeStore.getState().nodesById[nodeId];
  if (!before) return;
  useTreeStore.getState().updateNode({ ...before, tag });
  try {
    const res = await (tag ? api.nodes.tag(nodeId, tag) : api.nodes.untag(nodeId));
    if (res.fork) return switchToFork(res.fork, res.node.id);
    useTreeStore.getState().updateNode(res.node);
  } catch (e) {
    if (useTreeStore.getState().nodesById[nodeId]) useTreeStore.getState().updateNode(before);
    throw e;
  }
}

/** Put the picked card back on the board (the sheet slides away with it), with keyboard focus going to that card
 * rather than falling to the page, since the sheet it was in turns inert. */
export function putCardBack() {
  const id = useTreeStore.getState().activeNodeId;
  useTreeStore.getState().setActive(null);
  if (!id) return;
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"] .mindmap-node`)?.focus({ preventScroll: true }));
}
