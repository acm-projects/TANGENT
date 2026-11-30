"""Gent on Lite, scored on the graph he builds (not on his prose). Not collected by a normal run (no test_ prefix):

    pytest tests/eval_gent.py -s                    # every case: ~600 free-tier requests, so one full run a day
    pytest tests/eval_gent.py -s -k edit            # one scope
    pytest tests/eval_gent.py -s -k edit_empty      # one case

Needs DATABASE_URL and OPENROUTER_API_KEY. A remote database (the team's shared RDS) only with GENT_EVAL_ALLOW_REMOTE=1:
every case deletes its throwaway user, and with it the projects and cards it made. Each case seeds a fresh copy of
tests/fixtures/genghis.json under a throwaway user, runs Gent for real (free Lite drives him), and has the cards
answer with one plain request each on paid Lite (no research tools; the free tier took minutes per card): Gent's
structure is what's measured, not the cards' research. His questions to the user get the option he recommended, at
once (nobody is there to answer). Every case appends a line to backend/eval-results.jsonl and prints its checks and
the final outline."""
import asyncio
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

import pytest
from dotenv import load_dotenv

# always the free model variants, whatever the .env says (set before the .env loads: load_dotenv doesn't override)
os.environ["OPENROUTER_FREE_MODELS"] = "true"
load_dotenv()
if not (os.getenv("DATABASE_URL") and os.getenv("JWT_SECRET_KEY") and os.getenv("OPENROUTER_API_KEY")):
    pytest.skip("needs DATABASE_URL, JWT_SECRET_KEY and OPENROUTER_API_KEY", allow_module_level=True)

from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from app import database
from app.agent import nudges, router, tools
from app.core import openrouter
from app.core.openrouter import DEFAULT_MODEL_ID
from app.main import app
from app.routers import nodes_router

if not database._local and os.getenv("GENT_EVAL_ALLOW_REMOTE") != "1":
    pytest.skip("the eval writes (and then deletes) throwaway users and projects: against a remote database it runs "
                "only with GENT_EVAL_ALLOW_REMOTE=1", allow_module_level=True)

sys.path.insert(0, os.path.dirname(__file__))
from test_tree_flow import _workspace_id, cleanup, fresh_pool, google, sign_up  # noqa: E402,F401  (fixtures)

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "genghis.json").read_text())
RESULTS = Path(__file__).parent.parent / "eval-results.jsonl"
CASE_TIMEOUT_S = 45 * 60
ANSWERS_TIMEOUT_S = 300  # for card answers still running when Gent stops
EDIT_MOVES = 10
FIND_MOVES = 6
CARD_NOTE = ("\n\n(No tools are available in this conversation: answer from what you know, briefly, then end with the "
             "Open: line.)")


# --- one case -------------------------------------------------------------------------------------------------------

class Ctx:
    """What a case's checks look at: the tree before and after, the fixture's cards by key, and the run."""

    def __init__(self, before, after, ids, run, events):
        self.before, self.after, self.ids, self.run, self.events = before, after, ids, run, events
        self.new = set(after.rows) - set(before.rows)
        self.gone = set(before.rows) - set(after.rows)
        self.tools = [d["name"] for e, d in events if e == "tool"]
        self.moves = max((d.get("turn", 0) for _, d in events if isinstance(d, dict)), default=0)
        self.reply = next((d["text"] for e, d in reversed(events) if e == "reply"), "")

    def tag(self, snap, key_or_id) -> str | None:
        node = self.ids.get(key_or_id, key_or_id)
        return tools._tag_color(snap, node) if node in snap.rows else None

    def under(self, node, key) -> bool:
        """node sits below the fixture card `key` (merges count under their first source)."""
        target, rows = self.ids[key], self.after.rows
        cur = rows[node].parent_id
        while cur in rows:
            if cur == target:
                return True
            cur = rows[cur].parent_id
        return False

    def layers_below(self, key) -> int:
        target, rows = self.ids[key], self.after.rows

        def depth(n) -> int:
            d, cur = 0, n
            while cur in rows and cur != target:
                d, cur = d + 1, rows[cur].parent_id
            return d if cur == target else 0
        return max((depth(n) for n in self.new), default=0)

    def keys(self, *keys) -> set:
        return {self.ids[k] for k in keys}


def _no_research(c: Ctx) -> bool:
    return not {"ask", "bulk_ask"} & set(c.tools)


CASES = {
    # find: a question about what the tree holds, answered by search (a Lite model once read all ten cards one by one)
    "find_word": ("which cards mention the yam?", lambda c: _find(c, r"\byam\b")),
    # edit: change the tree, no research
    "edit_empty": ("delete all empty nodes", lambda c: {
        "deleted exactly the empty cards": c.gone == c.keys("khwarazm_empty", "trade_empty", "legacy"),
        "made no cards": not c.new,
        "asked nothing": _no_research(c),
        f"<= {EDIT_MOVES} moves": c.moves <= EDIT_MOVES,
    }),
    "edit_merge": ("merge all the leaves under Mongol Army Strengths into one card", lambda c: {
        "one merge of the three leaves": [set(c.after.sources[m]) for m in c.new if m in c.after.sources]
                                         == [c.keys("archers", "logistics", "bow")],
        "deleted nothing": not c.gone,
        f"<= {EDIT_MOVES} moves": c.moves <= EDIT_MOVES,
    }),
    "edit_tag": ("tag every card about the Khwarazmian campaign sage", lambda c: {
        "tagged the campaign cards sage": c.tag(c.after, "khwarazm") == "sage" and c.tag(c.after, "otrar") == "sage",
        "no other tags changed": all(c.tag(c.before, n) == c.tag(c.after, n) for n in c.before.rows
                                     if n in c.after.rows and n != c.ids["khwarazm"] and not c.under(n, "khwarazm")),
        "deleted and made nothing": not c.gone and not c.new,
        "asked nothing": _no_research(c),
        f"<= {EDIT_MOVES} moves": c.moves <= EDIT_MOVES,
    }),
    # expand: research under one existing card
    "expand_khwarazm": ("Expand on the Khwarazmian campaign", lambda c: _expand(c, "khwarazm")),
    "expand_bow": ("Look into the range of the Mongol composite bow", lambda c: _expand(c, "bow")),
    "expand_trade": ("Dig into what the Silk Road trade card says about trade volumes", lambda c: _expand(c, "trade")),
    # research: a new question, a full graph
    "research_rome": ("Who would win, the Mongol army or the Roman legions at their peak?", lambda c: _research(c)),
    "research_trade": ("Was the Mongol empire good for trade?", lambda c: _research(c)),
    "research_innovation": ("What was Genghis Khan's single biggest military innovation?", lambda c: _research(c)),
}


def _find(c: Ctx, pattern: str) -> dict:
    rows = c.after.rows

    def specs(spec):
        yield spec
        for child in spec.get("children", []):
            yield from specs(child)
    hits = {c.ids[s["key"]] for s in specs(FIXTURE) if re.search(pattern, s.get("answer", ""), re.I)}
    named = lambda n: any(i == n and f"`{name}`" in c.reply for name, i in c.run.handles.items()) or (
        bool(rows[n].title) and rows[n].title in c.reply)
    return {
        "searched": "search" in c.tools,
        "searched before reading more than one card": "search" in c.tools[:c.tools.index("cat") + 2]
                                                    if "cat" in c.tools else True,
        "read at most 3 cards": c.tools.count("cat") <= 3,
        "reply names every card that mentions it": bool(hits) and all(named(n) for n in hits),
        "changed nothing": not c.new and not c.gone and _no_research(c),
        f"<= {FIND_MOVES} moves": c.moves <= FIND_MOVES,
    }


def _expand(c: Ctx, key: str) -> dict:
    return {
        "made cards": bool(c.new),
        "every new card is under the target": all(c.under(n, key) for n in c.new),
        ">= 2 layers under the target": c.layers_below(key) >= 2,
        "deleted nothing": not c.gone,
    }


def _research(c: Ctx) -> dict:
    rows = c.after.rows
    asked = [n for n in c.run.asked if n in rows]
    gens = {n: nudges._generation(c.run, rows, n) for n in asked}
    survey = [n for n, g in gens.items() if g == 1]
    cited = bool(re.search(r"`[a-z0-9-]+`|\b(?:\d+(?:\.\d+)+|J\d+)\b", c.reply)) or any(
        (rows[n].title or "") and rows[n].title in c.reply for n in rows)
    return {
        ">= 3 generations of questions": max(gens.values(), default=0) >= nudges.MIN_GENERATIONS,
        "a merge exists and was asked": any(m in c.new and rows[m].messages for m in c.after.sources),
        "every survey card followed or tagged": bool(survey) and all(
            c.after.children.get(n) or tools._tag_color(c.after, n) for n in survey),
        f"reply <= {nudges.REPLY_CHARS} chars": 0 < len(c.reply) <= nudges.REPLY_CHARS,
        "reply cites a card": cited,
    }


# --- seeding --------------------------------------------------------------------------------------------------------

def _seed(c, auth, project_id: str) -> dict:
    """The fixture tree under the project's root: {fixture key: node id}."""
    root = c.get(f"/projects/{project_id}/tree", headers=auth).json()["tree"]["root_node_id"]
    ids, rows = {}, []

    def walk(spec, node_id):
        ids[spec["key"]] = UUID(node_id)
        rows.append((node_id, spec))
        for child in spec.get("children", []):
            r = c.post(f"/nodes/{node_id}/fork", headers=auth)
            assert r.status_code in (200, 201), r.text
            walk(child, r.json()["id"])

    walk(FIXTURE, root)
    asyncio.run(_write(rows))
    return ids


async def _write(rows) -> None:
    now = datetime.now(timezone.utc).isoformat()
    eng = create_async_engine(database.DATABASE_URL, poolclass=NullPool, connect_args={
        "statement_cache_size": 0, **({} if database._local else {"ssl": "require"})})
    async with eng.begin() as conn:
        for node_id, spec in rows:
            chats = [{"role": "user", "content": spec["ask"], "seq": 0, "created_at": now},
                     {"role": "assistant", "content": spec["answer"], "seq": 1, "created_at": now}] if "answer" in spec else []
            await conn.execute(
                text("UPDATE nodes SET title = :title, chats = CAST(:chats AS jsonb), tag = CAST(:tag AS jsonb), "
                     "model = :model WHERE id = :id"),
                {"id": node_id, "title": spec.get("title"), "chats": json.dumps(chats),
                 "tag": json.dumps({"shape": "flag", "color": spec["tag"]}) if spec.get("tag") else None,
                 "model": DEFAULT_MODEL_ID if chats else None})
    await eng.dispose()


async def _snapshot(project_id: UUID, user_id: UUID) -> tools.Snapshot:
    async with tools._session(user_id) as db:
        return await tools.snapshot(db, project_id, user_id)


async def _run_gent(project_id: UUID, user_id: UUID, start: UUID, prompt: str):
    events: list = []
    run = tools.Run(project_id=project_id, user_id=user_id, model=DEFAULT_MODEL_ID, cwd=start, owner=True, home=start)
    run.emit = lambda event, data: events.append((event, data))
    before = await _snapshot(project_id, user_id)
    try:
        await asyncio.wait_for(router.work(run, [{"role": "user", "content": prompt}]), CASE_TIMEOUT_S)
    except asyncio.TimeoutError:
        events.append(("timeout", {}))
    if tools._inflight:  # answers he asked for and didn't wait on: let them land before scoring
        await asyncio.wait(set(tools._inflight), timeout=ANSWERS_TIMEOUT_S)
    after = await _snapshot(project_id, user_id)
    outline = (await tools.tree(run))["tree"]
    return run, events, before, after, outline


def _commit() -> str:
    try:
        return subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True,
                              cwd=Path(__file__).parent).stdout.strip()
    except OSError:
        return "?"


# --- the eval -------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("case", list(CASES))
def test_gent(case, monkeypatch):
    prompt, checks_of = CASES[case]
    requests = {"gent": 0, "cards": 0, "naming": 0}
    real = openrouter.stream_openrouter

    def gent_llm(messages, model, **kw):
        requests["gent"] += 1
        return real(messages, model, **kw)

    def card_llm(messages, model, **kw):
        if kw.get("exact_model"):  # the naming call
            requests["naming"] += 1
            return real(messages, model, **kw)
        requests["cards"] += 1
        model, kw["exact_model"] = model.removesuffix(":free"), True  # paid: quick, and off the free day's quota
        kw.pop("tools", None)
        kw.pop("tool_choice", None)
        if messages and messages[0].get("role") == "system":
            messages = [{**messages[0], "content": messages[0]["content"] + CARD_NOTE}, *messages[1:]]
        return real(messages, model, **kw)

    async def ask_user(run, questions=None):  # the user's part: the option he recommended, or the first
        asked = tools.qmod.clean(questions)
        said = [{"prompt": q["prompt"], "answer": q.get("recommended") or q["options"][0]["label"]} for q in asked]
        run.told += said
        return {"answers": said, "message": "The user answered."}

    monkeypatch.setitem(tools._HANDLERS, "ask_user", ask_user)
    monkeypatch.setattr(router, "stream_openrouter", gent_llm)
    monkeypatch.setattr(nodes_router, "stream_openrouter", card_llm)

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": f"Eval {case}", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]
        ids = _seed(c, auth, pid)

    started = time.monotonic()
    run, events, before, after, outline = asyncio.run(
        _run_gent(UUID(pid), UUID(me["id"]), ids["root"], prompt))
    ctx = Ctx(before, after, ids, run, events)
    checks = {f"took it as {case.split('_')[0]}": run.scope == case.split("_")[0], **checks_of(ctx)}
    line = {"date": datetime.now(timezone.utc).isoformat(timespec="seconds"), "commit": _commit(),
            "model": DEFAULT_MODEL_ID, "case": case, "passed": sum(checks.values()), "of": len(checks),
            "checks": checks, "scope": run.scope, "moves": ctx.moves, "requests": requests,
            "seconds": round(time.monotonic() - started), "timed_out": any(e == "timeout" for e, _ in events),
            "reply": ctx.reply}
    with RESULTS.open("a") as f:
        f.write(json.dumps(line) + "\n")

    print(f"\n=== {case}: {prompt}\n{outline}\n--- reply: {ctx.reply}")
    print(f"--- {run.scope}, {ctx.moves} moves, requests {requests}, {line['seconds']}s, tools: {', '.join(ctx.tools)}")
    for name, ok in checks.items():
        print(f"  [{'x' if ok else ' '}] {name}")
    failed = [name for name, ok in checks.items() if not ok]
    assert not failed, f"{case}: {', '.join(failed)}"
