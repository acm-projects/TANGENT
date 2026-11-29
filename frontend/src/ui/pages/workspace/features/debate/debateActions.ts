import { api, apiClient, apiErrorStatus, DebateGoneError, forkedProjectIdOf, getAccessToken, streamDebate } from "@/api";
import type { DebateModels } from "@/api/types";
import { IN_COURT, isTerminal, useDebateStore } from "@/store/debateStore";
import { useTreeStore } from "@/store/treeStore";
import { redirectToCopy, switchToFork } from "../mindmap/nodeActions";

/* Debate mode's side effects: starting one, following its stream, steering it, and landing what it makes
 * on the map. The picture itself is rebuilt from events by store/debateStore.ts. All throw on failure;
 * the caller shows the message. */

/* The debate runs on the server for minutes and outlives the tab, but there is no endpoint listing a
 * user's debates, so the id is remembered per project to pick it up again after a reload. */
const key = (projectId: string) => `tangent:debate:${projectId}`;
function remember(projectId: string, debateId: string | null) {
  try {
    if (debateId) localStorage.setItem(key(projectId), debateId);
    else localStorage.removeItem(key(projectId));
  } catch {
    // storage blocked: the debate still runs, it just can't be resumed after a reload
  }
}
function remembered(projectId: string) {
  try {
    return localStorage.getItem(key(projectId));
  } catch {
    return null;
  }
}

let models: Promise<DebateModels> | null = null;
/** The debaters the server allows, fetched once. */
export function debateModels() {
  models ??= api.debates.models().catch((e: unknown) => {
    models = null;
    throw e;
  });
  return models;
}

/** The stream being followed; opening another debate (or leaving the project) stops it. */
let following: AbortController | null = null;
/** Bumped on leaving, so a resume still waiting on the server doesn't start following afterwards. */
let generation = 0;

/** Show `debateId` and follow its events until it ends (`quiet`: as the button on the board). */
function follow(debateId: string, quiet = false) {
  following?.abort();
  const controller = new AbortController();
  following = controller;
  const store = useDebateStore.getState();
  store.open(debateId, quiet);
  void streamDebate({
    baseURL: "/api",
    debateId,
    lastEventId: () => useDebateStore.getState().view?.lastEventId ?? null,
    getAccessToken,
    refresh: apiClient.refresh,
    signal: controller.signal,
    onEvent: (event) => {
      if (useDebateStore.getState().view?.id !== debateId) return;
      const before = useDebateStore.getState().view?.nodeId ?? null;
      useDebateStore.getState().dispatch({ type: "event", event });
      const nodeId = useDebateStore.getState().view?.nodeId ?? null;
      // the card is made when the debate starts: it goes on the map as soon as we know it. The verdict lands on a
      // card of the worker's own, which takes the start card's place (the server takes that one off too)
      if (event.name === "completed" || (event.name === "done" && nodeId !== before)) {
        void landNode(nodeId, true).then(() => swapCard(before, nodeId));
      }
      else if (event.name === "state") void landNode(nodeId);
      else if (event.name === "done") dropCard(nodeId, (event.data as { status?: string }).status);
    },
  }).catch((e: unknown) => {
    if (controller.signal.aborted) return;
    if (e instanceof DebateGoneError) useDebateStore.getState().close();
  });
}

/** Stop following and hide the debate (it keeps running on the server). */
export function leaveDebate() {
  generation++;
  following?.abort();
  following = null;
  useDebateStore.getState().close();
}

/** Put a node the debate made onto the map, if this project's tree is the one loaded. `fresh`: read it again even if
 * it's there (the verdict has filled in the card made at the start). */
const landing = new Set<string>();
async function landNode(nodeId: string | null, fresh = false) {
  if (!nodeId || landing.has(nodeId) || (!fresh && useTreeStore.getState().nodesById[nodeId])) return;
  landing.add(nodeId);
  try {
    const { chats, ...meta } = await api.nodes.get(nodeId);
    const s = useTreeStore.getState();
    if (s.nodesById[nodeId]) s.updateNode(meta);
    else if (meta.parent_id && s.nodesById[meta.parent_id]) s.addNode(meta);
    else return;
    s.setChats(nodeId, chats);
  } catch {
    // the card is gone (deleted, or dropped with a cancelled debate) or unreachable: nothing to put on the map
  } finally {
    landing.delete(nodeId);
  }
}

/** The verdict's card has landed: the start card, still in court, comes off the board, and a pick on it moves over. */
function swapCard(start: string | null, verdict: string | null) {
  if (!start || !verdict || start === verdict) return;
  const s = useTreeStore.getState();
  if (s.nodesById[start]?.status !== IN_COURT) return;
  const picked = s.activeNodeId === start;
  s.removeNode(start);
  if (picked && useTreeStore.getState().nodesById[verdict]) useTreeStore.getState().setActive(verdict);
}

/** Ended without a verdict (ended by the user, or failed): the server took its card off the board, so take it off
 * here too. Only a card still marked in court: a finished one keeps its verdict. */
function dropCard(nodeId: string | null, status: string | undefined) {
  if (!nodeId || (status !== "cancelled" && status !== "failed")) return;
  const s = useTreeStore.getState();
  if (s.nodesById[nodeId]?.status === IN_COURT) s.removeNode(nodeId);
}

/** Start a debate from `nodeId`. A sharee's start runs in their new copy of the project, so go there; the
 * debate is picked up again from storage once it has loaded. */
export async function startDebate(projectId: string, nodeId: string, topic: string, chosen: string[], rounds: number) {
  let res;
  try {
    res = await api.debates.start(projectId, nodeId, topic, chosen, rounds);
  } catch (e) {
    const copyId = forkedProjectIdOf(e);
    if (copyId) return redirectToCopy(copyId);
    throw e;
  }
  if (res.fork) {
    remember(res.fork.project_id, res.id);
    return switchToFork(res.fork, res.fork.node_id ?? nodeId);
  }
  remember(projectId, res.id);
  follow(res.id);
}

/** Whether `debateId` is the one this project picks up on load (the last one started here). */
export const isProjectDebate = (projectId: string, debateId: string) => remembered(projectId) === debateId;

/** On opening a project: pick up the debate last started in it. A finished one is read from its state alone
 * (its events are purged minutes after it ends); a running one is followed again from the start. `quiet`
 * picks it up as the button on the board rather than opening the courtroom. */
export async function resumeDebate(projectId: string, quiet = false) {
  const id = remembered(projectId);
  if (!id) return leaveDebate();
  const asked = generation;
  let info;
  try {
    info = await api.debates.get(id);
  } catch (e) {
    if (apiErrorStatus(e) === 404) remember(projectId, null);
    return;
  }
  if (asked !== generation) return;
  if (!isTerminal(info.status)) return follow(id, quiet);
  following?.abort();
  const store = useDebateStore.getState();
  store.open(id, quiet);
  store.dispatch({ type: "event", event: { name: "done", data: info } });
}

/** The courtroom behind a debate card, in session or done. Its hearing replays if the server still has the events
 * (they're purged minutes after it ends); after that the court reads it from the stored transcript (Debate.tsx). `quiet` (picking the card
 * on the map) only puts it on the board's court button, and leaves a live debate's button alone; otherwise
 * it walks straight in. Opening a past debate stops following a live one; stepping back out picks the
 * live one up again (Debate.tsx). Throws 404 for a card with no debate behind it (one made before
 * results were kept). */
export async function openDebateNode(nodeId: string, quiet = false) {
  const debate_id = await api.debates.debateOf(nodeId);
  const store = useDebateStore.getState();
  if (store.view?.id === debate_id) {
    if (!quiet) store.setMinimised(false);
    return;
  }
  if (quiet && store.view && !store.view.ended) return;
  generation++; // a resume still on its way must not take the floor from this one
  follow(debate_id, quiet);
}

/** Dismiss a finished debate: it isn't offered again on reload. */
export function dismissDebate(projectId: string) {
  remember(projectId, null);
  leaveDebate();
}

export async function answerQuestions(debateId: string, answers: Record<string, string | string[]>, skip: boolean) {
  await api.debates.answer(debateId, answers, skip);
  // the stream confirms with answer_received; hide the card now rather than after the next poll
  useDebateStore.getState().dispatch({ type: "event", event: { name: "answer_received", data: { payload: {}, at: "" } } });
}

/** Stop (the judge decides now) or pick a side (the user decides). The server acts after its current call
 * finishes, up to ~20 s, so the panel says it's wrapping up straight away. */
export async function steerDebate(debateId: string, action: "stop" | "pick_side", side?: "for" | "against") {
  await api.debates.control(debateId, action, side);
  useDebateStore.getState().dispatch({ type: "wrapUp" });
}

/** Throw the debate away: no node is made. A 409 means it already ended, which is as good. */
export async function cancelDebate(debateId: string) {
  await api.debates.cancel(debateId).catch((e: unknown) => {
    if (apiErrorStatus(e) !== 409) throw e;
  });
}

/** Turn chosen branches into nodes. They hang under the DEBATE node (`parent_node_id`), so the map reads
 * origin -> debate -> branches and each question sits beneath the debate it came out of. landNode places each one
 * by the parent_id the server gives it, so there is nothing to assume here. */
export async function createBranches(debateNodeId: string, ids: string[]) {
  const res = await api.debates.createBranches(debateNodeId, ids);
  await Promise.all(res.created.filter((c) => c.created).map((c) => landNode(c.node_id)));
  return res.branches;
}
