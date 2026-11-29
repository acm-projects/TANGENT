# Gent on Lite models: scoped tasks, a map in view, named cards

Status: plan, decisions settled (2026-11-29). Prerequisite shipped: cards are named by a free model before Gent ever sees them (commits 647454c, 5b080cd), so titles are meaningful from the first read.
Code: `backend/app/agent/` (router.py: prompt and loop; tools.py: tools and tree snapshot; nudges.py: steering).

## Why Lite struggles today

Gent runs every request through the same harness.

- **One prompt.** The 9-step research procedure (~2k tokens) is used for every request, including "delete all empty nodes".
- **One toolset.** All 24 tools are offered on every turn.
- **One set of nudges.** For example:
  - `PLAN_FIRST` blocks `rm` and `merge` until Gent writes Field Notes.
  - `unasked_merge` sends back a plain "merge the leaves" job.
  - `shallow_finish` / `unexplored` push research depth onto expand-style tasks.
- **Gent has to write the plan himself.** A Lite model writes a weak plan and ticks it poorly.
- **The tree is mostly out of view.** The prompt shows only the current card's children. `tree()` exists, but small models rarely call it, so they act half-blind.
- **Cards are addressed by outline position** (`1.2.3`), which shifts:
  - `number()` renumbers siblings by position. Deleting `1.2` makes the old `1.3` become `1.2`, so a second `rm("1.3")` hits the wrong card or misses.
  - The address carries no meaning, so the model has to copy digits from a result several turns back.

## The plan in one line

The first move picks a **scope**. The scope sets:
- the prompt;
- the tools;
- the nudges;
- the move budget;
- a **Field Notes template the harness writes**.

Every turn the prompt carries a **compact tree outline**, and every card has a **stable kebab handle** (`mongol-army-strengths`).

---

## 1. Scope first

### How it's chosen

Turn 1 is forced to one tool call, `set_scope`, using a named-function `tool_choice` with the same model, so it costs no extra round trip.

```
set_scope(
  kind: "edit" | "expand" | "research",
  goal: str,            # the task restated in one line (becomes the Field Notes header)
  targets: [handle],    # expand/edit: the cards it's about ("." / selected allowed)
)
```

- The model may call `set_scope` again mid-task to escalate, for example from expand to research. The harness then swaps the profile and appends the new template's remaining steps.
- It never de-escalates automatically.
- The scope is internal to the harness: the user doesn't see or change it (decided). It shows up only in what Gent does and in the Field Notes the template writes.

### What each scope sets

| | **edit** | **expand** | **research** |
|---|---|---|---|
| Examples | "delete all empty nodes", "merge the leaves into one" | "expand on X", "look into Y" | "which laptop for…", "who would win…" |
| Prompt | ~300 tokens: look → change → check → reply | ~700: survey under the target, 2 layers, optional synthesis | the current procedure, trimmed |
| Tools | tree, ls, cat, search, selected, rm, merge, branch, tag, cd, todo_tick | edit's tools + ask, bulk_ask, wait, answer_question, sources, search_sources | all |
| Field Notes | written by the harness from the parsed targets (below) | template | template |
| `PLAN_FIRST` | off (the template counts as the plan) | off | off (the template counts as the plan) |
| Nudges | still_asking, too_long | + check_in, awaiting_user, `MIN_GENERATIONS=2`, unexplored (under the target only) | all current nudges |
| `MAX_MOVES` | 30 | 100 | 250 |
| Reasoning | low | low | low; `think` available |

These profiles live in one dict in a new `backend/app/agent/scopes.py`:
- `prompt`
- `tools`
- `nudges`
- `max_moves`
- `template`

`router.work()` reads the active profile in place of the current constants. `nudges.BEFORE_TURN` / `AT_FINISH` are filtered by the profile's list.

### Field Notes templates

The harness writes the notes, so a Lite model only has to tick them off.

- **edit**:
  1. `Find the cards: {goal}` (ticks itself once a `tree`/`search` result has been read)
  2. `Make the change`
  3. `Check the tree` (ticks itself on a `tree()` after the last write)
- **expand on {target}**:
  1. `Read {target}`: ticks itself on `cat(target)`
  2. `Survey what {target} raises`: ticks itself when the first `bulk_ask` under the target is in
  3. `Follow the strongest leads one layer deeper`
  4. `Tag finished lines`
  5. `Report`
- **research: {goal}**:
  1. `Read the case`: ticks itself after `cat` of the root and the current card
  2. `Frame the question` (and `ask_user` if unclear)
  3. `Survey wide`: ticks itself when the first `bulk_ask` answers are all in
  4. `Dig into each lead`: the harness appends one sub-line per survey card as the answers arrive, e.g. `Dig: battery-life-claims`
  5. `Compare (merge + ask)`
  6. `Conclude`
  7. `Report`

**Auto-ticks** are a small table: rule → predicate over (tool name, result, run). Gent can still tick, edit and add notes himself, and the user still has the last word.

The Lite gain is that the model never has to invent the shape of the work. It only fills in the content: questions, which cards, which leads.

---

## 2. The graph at a glance, in every prompt

Replace `Here: {here}` in the system prompt with a rendered outline. It's rebuilt each turn from the snapshot the loop already takes, so it costs no tool call.

```
Tree (23 cards; you are at ▸):
genghis-khan ✓
  mongol-army-strengths ✓ 3
    horse-archers ✓
    ▸ logistics-and-supply ·
    composite-bow-range … (answering)
  succession-crisis ✓ ⚑sage
  khwarazm-campaign ? (question, unanswered)
  + 2 finished lines folded (tag sage): conquest-of-china, legacy
```

- **Legend, in one prompt line:**
  - `✓` answered, `·` empty, `…` answering, `?` question;
  - a number is the branch count, `⚑colour` is a tag;
  - `⇐a+b` is a merge of handles a and b.
- **Budget.** At most ~60 lines:
  - the path from the root to `cwd`, always;
  - siblings and children of `cwd`, always;
  - every leaf, as long as it fits;
  - then fold subtrees that are tagged or that hold no leaves of this run, as `+ N cards under X`.
  - `tree(under=…)` stays for the full view.
- **Filters for edit tasks.** Add `tree(only="empty" | "leaves" | "answered" | "tagged:<colour>")`, which returns a flat list of handles.
  - "Delete all empty nodes" becomes `tree(only="empty")` → `rm(targets=[…])`, two calls.
- **Bulk targets.** `rm` takes `targets: [handle]`.
  - It resolves the whole list against one snapshot before deleting anything, so the order can't shift under it.
  - It confirms once for the whole set.
  - `merge` already takes a list.

`ls()` and `tree()` share the line renderer, so the model sees one format everywhere.

---

## 3. Kebab handles instead of numbers

### How a handle is made

- **Source.** `slug(title)` with stopwords dropped, keeping the first 4 meaningful words. Titles now come from the naming model ("Mongol Military Strengths Versus Europe" → `mongol-military-strengths-europe`).
  - Use `app.core.utils.generate_slug` with a stopword pass.
- **Untitled card.** Gent's `ask` names a card before asking, so only empty branches are untitled: `{parent-handle}-new`.
- **Clashes** get `-2`, `-3`, and so on.
- **The root** is `root`. `/` still works.
- **Stable within a run.** `Run.handles: dict[UUID, str]` remembers the first handle each card got. A later rename or reorder never changes it, and a handle is never reused after `rm`. This fixes the delete-and-renumber bug.
  - New runs recompute handles from the current titles.
  - shortcut: handles are derived, not stored. Persist a `nodes.handle` column if users start typing them or cross-run references break.

### Where handles are used

- **`_resolve`** accepts, in this order:
  - a handle;
  - `.`, `..`, `/`;
  - an exhibit address (`1.2`, `J1`), because the user sees those on the map and may say "card 1.2";
  - an id.
- **On a miss** it suggests the nearest handles, by prefix or word overlap: `No card "mongol-strengths"; did you mean mongol-army-strengths?`
- **Every tool result and the outline** use the handle only. `_ref` becomes `{handle, title}`: exhibit numbers leave Gent's world entirely (`_resolve` still accepts them, for when the user says "card 1.2").
- **Card chips in the reply (decided).** Gent cites cards in backticks: `` `mongol-army-strengths` ``.
  - Server: before emitting `reply` (and streamed `note`s), the router rewrites each backticked handle it knows from `Run.handles` into a markdown link `[Mongol Army Strengths](card:<uuid>)`. Unknown handles stay as code. Resolution happens on the server, where the handles live, so the client never has to know them.
  - Client: the dock's `REPORT_MARKDOWN` (GentDock.tsx) gets an `a` renderer: a `card:` href renders as a chip (the card's title, its tag colour if any) that selects and pans to the card; other links behave as now. Field Notes items get the same rewrite and renderer.
  - Prompt rule: "Cite cards by handle in backticks; they become links the user can click."

---

## 4. Trimming for Lite in general

- **Per-scope prompts.** Edit and expand get their own short prompts. Research keeps today's procedure, rewritten:
  - imperative bullets in place of long paragraphs;
  - the tool sentence list dropped, because the tool schemas already say it.
- **One worked call example per scope** in the prompt. Small models copy argument shapes from examples better than from prose.
- **Tool descriptions** shortened to one line each. The address explanation in `_WHERE` becomes "a card handle like `horse-archers`, or `.` / `..` / `/`".
- **Keep the "Not asked / Not deleted yet" pattern.** Tool results that explain their refusals already work well. Make them name handles.

---

## 5. Order of work

Each step is shippable on its own:

1. **Handles.**
   - `Run.handles`, a `slug` helper, `_resolve` + `_ref` + `brief`, nearest-match errors.
   - Tests in `tests/test_agent_tools.py`: delete-then-delete by handle hits the right card; a handle survives a sibling rename.
2. **The outline in the prompt**, plus `tree(only=…)` and list-`rm`.
   - Tests: the outline budget folds correctly; list-`rm` resolves before it deletes.
3. **Scopes.**
   - `scopes.py` profiles, `set_scope` forced on turn 1, filtered tools/nudges, `MAX_MOVES` per scope.
   - Tests in `tests/test_agent_nudges.py`: an edit-scope merge isn't sent back by `unasked_merge`.
4. **Templates + auto-ticks**, including dig lines added per survey card.
5. **Card chips**: the reply/notes rewrite on the server, the `card:` link renderer in the dock.
6. **Prompt rewrite** per scope.

Step 0, before all of these: **the eval** (below), run once for a baseline.

## 6. The eval

A scripted run of Gent on Lite against local Postgres, scored on the graph's structure, not its prose.

- **Where:** `backend/tests/eval_gent.py`, marked `@pytest.mark.eval` and excluded from the default run (`-m "not eval"` in the pytest config), so CI and normal test runs never touch a model. Run it with `pytest -m eval -s`. It skips without `DATABASE_URL` pointing at localhost (a guard on the host, so it can never run against the shared database).
- **Fixture:** `tests/fixtures/genghis.json`, a small tree (about 12 cards: titles, one short answer each, two empty branches, one tagged line). Seeded per case through the same helpers `test_agent_tools_db.py` uses (`sign_up`, project create, nodes written directly), and cleaned up after. A fresh copy per case, so cases can't affect each other.
- **Gent runs headless:** call `router.work(run, history)` directly with a `tools.Run` whose `emit` appends to a list. The real Lite model drives Gent.
- **Card answers are cheap:** `nodes_router.stream_openrouter` is patched for the cards only, to the free Lite model with no research tools: one request per answer, ending with an `Open:` line, so depth still has something to follow. Gent's own judgement is what's being measured, not the cards' research.
- **Quota:** the free tier allows 1000 requests a day. Rough cost per case: edit about 10, expand about 40, research about 150 (Gent turns plus card answers). 3 cases per scope is about 600, so a full eval is one run a day. Use `--case` to run one case while iterating.
- **Cases and scores** (each case prints pass/fail per check, moves used, requests used, and the final tree outline):

  | Scope | Prompts | Checks |
  |---|---|---|
  | edit | "delete all empty nodes"; "merge all the leaves under X into one card"; "tag every card about logistics sage" | exactly the right cards changed, nothing else; ≤ 10 moves; no `ask` |
  | expand | "expand on X"; "look into Y"; "dig into what X says about Z" | every new card is under the target; ≥ 2 layers; nothing outside the target changed |
  | research | "who would win, the Mongol army or the Roman legions at their peak?"; "was the Mongol empire good for trade?"; "what was Genghis Khan's single biggest military innovation?" | ≥ 3 generations; a merge exists and was asked; every survey line followed or tagged; reply ≤ 600 characters and cites a card |

- **Output:** one line per case appended to `backend/eval-results.jsonl` (gitignored): date, commit, model, case, checks, moves, requests. Comparing runs is a diff of those lines.

## Decisions (2026-11-29)

1. **Scope is picked** by a forced `set_scope` call on Gent's first turn.
2. **Cards in Gent's replies** are clickable name chips; exhibit numbers leave Gent's view.
3. **The scope is hidden** from the user: no chip, no override.
4. **Measured** by the scripted eval on local Postgres, run before any change as a baseline.
5. **Handles** are derived per run, not stored (revisit if cross-run references break).

## Checked: forced `set_scope` on Lite (2026-11-29)

A forced `tool_choice: {"type": "function", "function": {"name": "set_scope"}}` works on `nvidia/nemotron-3.5-lightning:free` through OpenRouter: every probe returned exactly one `set_scope` call with valid JSON.

- **With a bare `kind` enum**, Lite picked "research" for everything, including "delete all empty nodes".
- **With a one-line description per kind** in the `kind` parameter, it got 5 of 6 right:

  | Message | Kind |
  |---|---|
  | merge all the leaves into a single node | edit ✓ |
  | delete all empty nodes | edit ✓ |
  | Expand on the Khwarazmian campaign | expand ✓ |
  | who would win in a fight, a grizzly or a gorilla | research ✓ |
  | Which laptop is better for ML students? | research ✓ |
  | look into the claim that the Mongols used gunpowder | research (expected expand) |

  The probe had no tree in its prompt. In the real harness the outline is there, so "look into X" can see whether X is already a card. That's the eval's job to confirm.
- **The descriptions that worked:**
  - edit: change the tree itself, no new research (delete, merge, tag, tidy, move cards).
  - expand: research more under one existing card or topic already in the tree (expand on, look into, dig into).
  - research: a new question about the world that needs its own investigation (which is better, who would win, why).
- **Fallback, if a provider ever ignores the forced choice:** refuse every other tool on turn 1 with "Call set_scope first".
