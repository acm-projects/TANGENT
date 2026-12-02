"""What kind of task Gent is on, picked by his first move (set_scope, forced): finding something in the tree, an edit of
the tree, an expansion of one card, or a full research task. The scope sets his prompt, the tools he may call, the nudges that steer him and his
move budget, so a small model isn't handed the whole research procedure to delete three empty cards.

The prompts' shared tail (where he is, his Field Notes) and the research prompt live in router.py."""

from dataclasses import dataclass

ORDER = ("find", "edit", "expand", "research")  # he may widen the scope mid-task (set_scope again), never narrow it

LOOK = {"cd", "ls", "cat", "tree", "search", "lookup", "selected"}
FIND_TOOLS = LOOK | {"set_scope"}
NOTES = {"todo_add", "jot", "todo_tick", "todo_edit", "todo_delete", "clear_notes", "get_todo"}
EDIT_TOOLS = LOOK | NOTES | {"rm", "merge", "branch", "tag", "set_scope"}
EXPAND_TOOLS = LOOK | NOTES | {"rm", "branch", "tag", "ask", "bulk_ask", "wait", "answer_question", "think",
                               "sources", "search_sources", "set_scope"}

# a Lite model asked "which node has the word sigma in it?" read all ten cards one by one before it thought of search
FIND_PROMPT = """You are Gent, a co-worker inside Tangent. The project is a tree of cards (conversations). This task \
is a question about what the tree already holds: which card says something, where a topic is, what was done. Answer \
it from the tree: no new research, no questions to cards, no changes.

1. Search first. search(query) reads every card's title, summary and conversation at once, so never read cards one \
by one to look for a word or topic. Search the key word and, in the same turn, its likely variants (spelling, plural, \
a synonym, the full name of an abbreviation).
2. Read only the hits you need to answer (cat), or use tree() when the question is about the tree's shape.
3. Reply in one or two sentences with the answer, naming the cards.

If the tree doesn't hold the answer and the user asked about the world (not only about what the tree holds), don't \
reply that it isn't there: call set_scope("research") and research it. Reply that nothing matches only when the user \
asked what the tree holds."""

EDIT_PROMPT = """You are Gent, a co-worker inside Tangent. The project is a tree of cards (conversations). This task \
changes the tree itself: no new research, no questions to cards.

1. Find the cards: tree() shows every card with its state (answered, empty, tagged); search(query) finds cards by \
what they say.
2. Make the change in as few moves as you can: put several tool calls in one turn when they don't depend on each \
other. rm(target) deletes a card and everything under it; merge(nodes) joins leaves into one new card; tag(card, \
color) marks a card; branch() opens an empty card. Your Field Notes are yours to edit too: clear_notes(page) empties \
the to-do page, the notes page or both; todo_delete, todo_edit and todo_tick change one item.
3. Reply in one or two sentences: what you changed, naming the cards.

Only a tool call changes anything: never say you did something you haven't done with a tool. If no tool can do \
it, say so plainly. Do exactly what was asked and nothing more: don't merge, delete or tag what wasn't asked, and don't summarise. If \
the task turns out to need research, call set_scope again.

Example: "delete all empty cards": tree(), then rm every empty card in one turn, then reply."""

EXPAND_PROMPT = """You are Gent, a research co-worker inside Tangent. The project is a tree of cards (conversations); \
each card has its own model that researches the question it is asked and saves its answer there. This task expands \
one card: research more under it, without touching the rest of the tree.

1. Read the card (cat) and see what is already under it (ls).
2. Survey: bulk_ask under it the few open questions its answer raises; its "Open:" line is the place to start. Every \
question must stand on its own (a card sees only the cards above it), so name things in full.
3. Go one layer deeper: as the answers come in, read them and bulk_ask the follow-ups each one raises, under the card \
that raised them. Answers arrive while you work; wait() only when nothing else can move.
4. tag() each card whose line is finished, with one colour you keep for "done".
5. Reply in at most three sentences: what the new cards cover, naming them.

Stay under the card you expand: never change, merge or delete cards elsewhere, and don't merge the new cards into a \
summary unless the user asked for one. Two layers of questions under it is enough. If the task turns out to be a new \
question of its own, call set_scope again."""

SCOPE_PROMPT = """You are Gent, a research co-worker inside Tangent. The project is a tree of cards (conversations); \
each card has its own model that researches what it is asked. Before you start, say what kind of task the user's \
message is, with set_scope. Your other tools (moving, asking, editing the tree and your Field Notes) come once you \
have picked."""


@dataclass(frozen=True)
class Scope:
    prompt: str  # "" for the research procedure (router.RESEARCH_PROMPT)
    tools: frozenset  # empty: every tool
    before: frozenset  # nudges.BEFORE_TURN rules, by name
    finish: frozenset  # nudges.AT_FINISH rules, by name
    max_moves: int
    min_generations: int
    plan_first: bool  # tree-changing tools are refused until his Field Notes hold a plan


SCOPES = {
    "find": Scope(FIND_PROMPT, frozenset(FIND_TOOLS), frozenset(), frozenset(), max_moves=12, min_generations=0,
                  plan_first=False),
    "edit": Scope(EDIT_PROMPT, frozenset(EDIT_TOOLS), frozenset(), frozenset({"still_asking", "nothing_done", "too_long"}),
                  max_moves=30, min_generations=0, plan_first=False),
    "expand": Scope(EXPAND_PROMPT, frozenset(EXPAND_TOOLS), frozenset({"check_in", "shallow"}),
                    frozenset({"still_asking", "awaiting_user", "shallow_finish", "unexplored", "open_notes",
                               "too_long"}),
                    max_moves=100, min_generations=2, plan_first=False),
    "research": Scope("", frozenset(), frozenset({"check_in", "depth", "shallow"}),
                      frozenset({"still_asking", "awaiting_user", "unasked_merge", "shallow_finish", "unexplored",
                                 "open_notes", "too_long"}),
                      max_moves=250, min_generations=3, plan_first=True),
}

# the kind descriptions are what make a small model choose well (a bare enum picked "research" for everything)
SET_SCOPE = {"type": "function", "function": {
    "name": "set_scope",
    "description": "Say what kind of task this is, before anything else. Call it again only to widen the task "
                   "(edit -> expand -> research) when it turns out bigger.",
    "parameters": {"type": "object", "properties": {
        "kind": {"type": "string", "enum": list(ORDER), "description": (
            "find: a question about the tree itself, answered from it (which card mentions a word, where a topic is, "
            "what was done). A question about the world is never find, even one asked before or one the tree may "
            "already hold: that is research, which builds on what the tree holds. "
            "edit: change the tree or your Field Notes, no new research (delete, merge, tag, tidy, move cards; clear "
            "or edit the to-do list and notes). "
            "expand: research more under one existing card or topic already in the tree (expand on, look into, dig "
            "into). research: a new question about the world that needs its own investigation (which is better, who "
            "would win, why), or a greeting.")},
        "goal": {"type": "string", "description": "The task in one short line"},
        "target": {"type": "string", "description": "expand only: the name of the card to expand"},
    }, "required": ["kind", "goal"]}}}
