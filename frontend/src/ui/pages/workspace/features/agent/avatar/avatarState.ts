import type { GentState } from "@/store/gentStore";
import type { Phase } from "../travel/traveller";

/* What Gent is doing, as one word for his avatar (GentAvatar.tsx) to act out. Each has its own animation. */

export type GentAvatarState =
  | "idle" // nothing to do
  | "arriving" // landing on a card (no animation: he holds his rest pose)
  | "leaving" // taking off (likewise)
  | "thinking" // think(), a reasoning turn, and for now reading, writing and his notes
  | "searching" // search, search_sources
  | "asking" // ask, bulk_ask: a node is researching for him
  | "waiting" // wait(), ask_user: answers still coming
  | "merge"
  | "cd" // likewise
  | "success" // the run ended well (plays once)
  | "failure"; // the run ended in an error (plays once)

// reading (cat, ls, tree, selected, sources, get_todo), writing (compact, tag, todo_*, add_source) and his notes have
// no animation of their own yet: they think
const BY_TOOL: Record<string, GentAvatarState> = {
  think: "thinking",
  reopen: "thinking",
  answer_question: "thinking",
  search: "searching",
  search_sources: "searching",
  ask: "asking",
  bulk_ask: "asking",
  wait: "waiting",
  ask_user: "waiting",
  branch: "idle", // branching and deleting happen at once: no animation of their own
  merge: "merge",
  rm: "idle",
  cd: "cd",
};

export function avatarState(gent: Pick<GentState, "busy" | "turns">, phase: Phase): GentAvatarState {
  if (phase === "leaving") return "leaving";
  if (phase === "arriving") return "arriving";
  if (!gent.busy) return "idle";
  const turn = gent.turns[gent.turns.length - 1];
  const step = turn?.role === "gent" ? turn.steps[turn.steps.length - 1] : undefined;
  if (step?.kind === "tool" && step.ok === undefined) return BY_TOOL[step.name] ?? "thinking";
  return "thinking";
}
