"""Project -> tree -> fork -> prompt flow against the real DB. Only Google and the LLM are faked.
Skipped without DATABASE_URL + JWT_SECRET_KEY (CI has no database). Cleans up its user afterwards."""
import asyncio
import os
import uuid
from urllib.parse import parse_qs, urlparse

import pytest
from dotenv import load_dotenv

load_dotenv()
if not (os.getenv("DATABASE_URL") and os.getenv("JWT_SECRET_KEY")):
    pytest.skip("needs DATABASE_URL and JWT_SECRET_KEY (a real database)", allow_module_level=True)

from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app import database
from app.database import DATABASE_URL, _local
from app.main import app
from app.routers import auth_router, nodes_router

EMAIL = f"tangent-tree-test-{uuid.uuid4().hex[:8]}@example.com"


@pytest.fixture(autouse=True)
def google(monkeypatch):
    async def exchange(code, verifier, *a):
        return {"id_token": "fake"}

    async def verify(_):
        return {"email": EMAIL, "sub": "g-" + EMAIL, "name": "Tree Test", "picture": None}

    monkeypatch.setattr(auth_router, "exchange_google_code_for_tokens", exchange)
    monkeypatch.setattr(auth_router, "verify_google_id_token", verify)


@pytest.fixture(autouse=True)
def fresh_pool(monkeypatch):
    """The app's pooled connections belong to the event loop of whichever test used them first;
    TestClient makes a new loop per test, so give this one unpooled sessions."""
    engine = create_async_engine(DATABASE_URL, poolclass=NullPool,
                                 connect_args={"statement_cache_size": 0, **({} if _local else {"ssl": "require"})})
    sessions = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False, autoflush=False)
    monkeypatch.setattr(database, "AsyncSessionLocal", sessions)
    monkeypatch.setattr(nodes_router, "AsyncSessionLocal", sessions)


@pytest.fixture(autouse=True)
def cleanup():
    yield

    async def run():
        eng = create_async_engine(DATABASE_URL, poolclass=NullPool,
                                  connect_args={"statement_cache_size": 0, **({} if _local else {"ssl": "require"})})
        async with eng.begin() as c:
            uid = (await c.execute(text("select id from users where email=:e"), {"e": EMAIL})).scalar()
            if uid:  # workspaces -> projects -> trees/nodes cascade
                await c.execute(text("delete from sessions where user_id=:u"), {"u": uid})
                await c.execute(text("delete from workspaces where owner_id=:u"), {"u": uid})
                await c.execute(text("delete from users where id=:u"), {"u": uid})
        await eng.dispose()

    asyncio.run(run())


def sign_up(c):
    state = parse_qs(urlparse(c.get("/auth/login/google", follow_redirects=False).headers["location"]).query)["state"][0]
    r = c.get("/auth/callback/google", params={"state": state, "code": "x"}, follow_redirects=False)
    auth = {"Authorization": "Bearer " + parse_qs(urlparse(r.headers["location"]).query)["access_token"][0]}
    assert c.post("/auth/onboarding", json={"workspace_name": "Tree WS"}, headers=auth).status_code == 201
    return auth


def test_tree_fork_and_prompt(monkeypatch):
    async def fake_llm(messages, model, **_):
        seen.append(messages)
        yield {"text": "pong"}

    seen = []
    monkeypatch.setattr(nodes_router, "stream_openrouter", fake_llm)

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        project = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                         headers=auth).json()
        pid = project["id"]

        # first visit creates the tree with one empty root; the second returns the same one
        t = c.get(f"/projects/{pid}/tree", headers=auth).json()
        assert len(t["nodes"]) == 1 and t["tree"]["root_node_id"] == t["nodes"][0]["id"]
        assert c.get(f"/projects/{pid}/tree", headers=auth).json()["tree"]["id"] == t["tree"]["id"]
        root = t["tree"]["root_node_id"]
        assert c.get(f"/nodes/{root}", headers=auth).json()["chats"] == []

        # forks get 1, 2, ...; a node with children refuses prompts
        a = c.post(f"/nodes/{root}/fork", headers=auth).json()
        b = c.post(f"/nodes/{root}/fork", headers=auth).json()
        assert (a["fork_index"], b["fork_index"]) == (1, 2) and a["parent_id"] == root
        assert len(c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"]) == 3
        assert c.post(f"/nodes/{root}/messages", json={"content": "x"}, headers=auth).status_code == 409

        # a leaf takes a prompt, the reply streams, and both messages are saved
        r = c.post(f"/nodes/{a['id']}/messages", json={"content": "ping"}, headers=auth)
        assert "event: token" in r.text and "event: done" in r.text
        node = c.get(f"/nodes/{a['id']}", headers=auth).json()
        assert [(m["role"], m["content"], m["seq"]) for m in node["chats"]] == [("user", "ping", 0), ("assistant", "pong", 1)]
        assert node["title"] == "pong"  # named by the naming model, which the fake provider answers too
        assert node["model"] == nodes_router.DEFAULT_MODEL_ID
        assert node["tokens"] == 0
        tree_node = next(n for n in c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"] if n["id"] == a["id"])
        assert tree_node["model"] == node["model"]
        assert tree_node["tokens"] == node["tokens"]

        # deleting a branch takes its children with it; the root can't be deleted
        a2 = c.post(f"/nodes/{a['id']}/fork", headers=auth).json()
        assert c.delete(f"/nodes/{a['id']}", headers=auth).status_code == 204
        assert c.get(f"/nodes/{a2['id']}", headers=auth).status_code == 404
        assert len(c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"]) == 2
        assert c.delete(f"/nodes/{root}", headers=auth).status_code == 409

        # unauthenticated callers get nothing
        assert c.get(f"/nodes/{a['id']}").status_code in (401, 403)


def test_simultaneous_first_visits_make_one_tree():
    from concurrent.futures import ThreadPoolExecutor

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]

        with ThreadPoolExecutor(4) as pool:
            trees = list(pool.map(lambda _: c.get(f"/projects/{pid}/tree", headers=auth).json(), range(4)))

        assert len({t["tree"]["id"] for t in trees}) == 1 and all(len(t["nodes"]) == 1 for t in trees)


def test_simultaneous_forks_get_distinct_indexes():
    from concurrent.futures import ThreadPoolExecutor

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]
        root = c.get(f"/projects/{pid}/tree", headers=auth).json()["tree"]["root_node_id"]

        # 3 racers, 3 attempts each: a loser can lose at most twice, so every request must succeed
        with ThreadPoolExecutor(3) as pool:
            rs = list(pool.map(lambda _: c.post(f"/nodes/{root}/fork", headers=auth), range(3)))

        assert [r.status_code for r in rs] == [200, 200, 200]
        assert sorted(r.json()["fork_index"] for r in rs) == [1, 2, 3]


def test_split_moves_the_rest_and_the_branches_down(monkeypatch):
    replies = iter(["one", "two", "three"])

    async def fake_llm(messages, model, **_):
        yield {"text": next(replies)}

    monkeypatch.setattr(nodes_router, "stream_openrouter", fake_llm)

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]
        t = c.get(f"/projects/{pid}/tree", headers=auth).json()
        root = t["tree"]["root_node_id"]
        for q in ("q1", "q2", "q3"):
            c.post(f"/nodes/{root}/messages", json={"content": q}, headers=auth)
        child = c.post(f"/nodes/{root}/fork", headers=auth).json()

        # only after a reply, and only with something after it
        assert c.post(f"/nodes/{root}/split", json={"after_seq": 0}, headers=auth).status_code == 400
        assert c.post(f"/nodes/{root}/split", json={"after_seq": 5}, headers=auth).status_code == 400

        r = c.post(f"/nodes/{root}/split", json={"after_seq": 1, "tangent": True}, headers=auth)
        assert r.status_code == 200
        out = r.json()
        head, tail, tangent = out["head"], out["tail"], out["tangent"]
        assert tail["parent_id"] == root and tangent["parent_id"] == root
        assert tangent["fork_index"] > tail["fork_index"] and tail["title"] == "q2"

        chats = lambda nid: [(m["role"], m["content"], m["seq"]) for m in c.get(f"/nodes/{nid}", headers=auth).json()["chats"]]
        assert chats(root) == [("user", "q1", 0), ("assistant", "one", 1)]
        assert chats(tail["id"]) == [("user", "q2", 0), ("assistant", "two", 1), ("user", "q3", 2), ("assistant", "three", 3)]
        assert chats(tangent["id"]) == []

        # the branch the node had now hangs off the moved-down rest
        nodes = {n["id"]: n for n in c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"]}
        assert nodes[child["id"]]["parent_id"] == tail["id"]
        assert head["id"] == root


def test_join_undoes_a_split_and_merge_reads_back(monkeypatch):
    replies = iter(["one", "two", "three", "four", "five"])
    seen = []

    async def fake_llm(messages, model, **_):
        seen.append(messages)
        yield {"text": next(replies)}

    monkeypatch.setattr(nodes_router, "stream_openrouter", fake_llm)

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]
        t = c.get(f"/projects/{pid}/tree", headers=auth).json()
        root = t["tree"]["root_node_id"]
        for q in ("q1", "q2"):
            c.post(f"/nodes/{root}/messages", json={"content": q}, headers=auth)
        chats = lambda nid: [m["content"] for m in c.get(f"/nodes/{nid}", headers=auth).json()["chats"]]

        # split, then join: back to one node with every message, the branch below moved up with it
        tail = c.post(f"/nodes/{root}/split", json={"after_seq": 1}, headers=auth).json()["tail"]
        below = c.post(f"/nodes/{tail['id']}/fork", headers=auth).json()
        assert c.post(f"/nodes/{root}/join", headers=auth).status_code == 200
        assert chats(root) == ["q1", "one", "q2", "two"]
        nodes = {n["id"]: n for n in c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"]}
        assert tail["id"] not in nodes and nodes[below["id"]]["parent_id"] == root

        # a node with two branches can't take one back in
        other = c.post(f"/nodes/{root}/fork", headers=auth).json()
        assert c.post(f"/nodes/{root}/join", headers=auth).status_code == 409

        # Two leaves merge into an empty card under the first source. The model gets each history once.
        c.post(f"/nodes/{below['id']}/messages", json={"content": "a?"}, headers=auth)
        c.post(f"/nodes/{other['id']}/messages", json={"content": "b?"}, headers=auth)
        merged = c.post("/nodes/merge", json={"source_leaf_ids": [below["id"], other["id"]]}, headers=auth).json()
        assert merged["parent_id"] == below["id"]
        assert merged["merge_source_ids"] == [below["id"], other["id"]]
        assert chats(merged["id"]) == []
        c.post(f"/nodes/{merged['id']}/messages", json={"content": "merge prompt"}, headers=auth)
        prompt = "\n".join(message["content"] for message in seen[-1])
        assert prompt.count("User: a?") == 1 and prompt.count("Assistant: three") == 1
        assert prompt.count("User: b?") == 1 and prompt.count("Assistant: four") == 1
        nodes = {n["id"]: n for n in c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"]}
        assert nodes[merged["id"]]["merge_source_ids"] == [below["id"], other["id"]]


def test_merge_sources_follow_a_split_and_a_join(monkeypatch):
    """The Linear Algebra case: m merges (a, b); m2 merges (c, m); then m is split and later joined back.
    m2's source must follow the conversation's end: the tail after the split, m again after the join."""
    replies = iter(f"r{i}" for i in range(20))
    seen = []

    async def fake_llm(messages, model, **_):
        seen.append(messages)
        yield {"text": next(replies)}

    monkeypatch.setattr(nodes_router, "stream_openrouter", fake_llm)

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]
        t = c.get(f"/projects/{pid}/tree", headers=auth).json()
        root = t["tree"]["root_node_id"]
        ask = lambda nid, q: c.post(f"/nodes/{nid}/messages", json={"content": q}, headers=auth)
        fork = lambda nid: c.post(f"/nodes/{nid}/fork", headers=auth).json()["id"]
        sources = lambda nid: sorted({n["id"]: n for n in c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"]}[nid]["merge_source_ids"])

        a, b = fork(root), fork(root)
        ask(a, "qa"), ask(b, "qb")
        m = c.post("/nodes/merge", json={"source_leaf_ids": [a, b]}, headers=auth).json()["id"]
        ask(m, "q1"), ask(m, "q2")
        cc = fork(b)
        ask(cc, "qc")
        m2 = c.post("/nodes/merge", json={"source_leaf_ids": [m, cc]}, headers=auth).json()["id"]
        assert c.get(f"/nodes/{a}", headers=auth).json()["chats"][0]["content"] == "qa"
        assert c.post(f"/nodes/{m2}/messages", json={"content": "q3"}, headers=auth).status_code == 200
        context = "\n".join(message["content"] for message in seen[-1])
        assert context.count("User: qa") == 1 and context.count("qb") == 1
        assert context.count("r1") == 1
        assert context.count("User: qc") == 1 and context.count("User: q1") == 1 and context.count("User: q2") == 1

        # m now has only its own messages, so the split index is 1. Its first-parent merge moves to the tail.
        split = c.post(f"/nodes/{m}/split", json={"after_seq": 1}, headers=auth).json()
        tail = split["tail"]["id"]
        assert sources(m2) == sorted([cc, tail])
        nodes = {n["id"]: n for n in c.get(f"/trees/{t['tree']['id']}", headers=auth).json()["nodes"]}
        assert nodes[m2]["parent_id"] == tail
        assert sources(m) == sorted([a, b])  # still a merge itself

        # joined back: m2 points at m again, and nothing was lost to the tail's delete
        assert c.post(f"/nodes/{m}/join", headers=auth).status_code == 200
        assert sources(m2) == sorted([cc, m])
        assert sources(m) == sorted([a, b])


def test_merge_sources_are_locked_and_delete_with_their_merge_descendants(monkeypatch):
    async def fake_llm(messages, model):
        yield {"text": "answer"}

    monkeypatch.setattr(nodes_router, "stream_openrouter", fake_llm)

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]
        tree = c.get(f"/projects/{pid}/tree", headers=auth).json()
        root = tree["tree"]["root_node_id"]
        a = c.post(f"/nodes/{root}/fork", headers=auth).json()["id"]
        b = c.post(f"/nodes/{root}/fork", headers=auth).json()["id"]
        merged = c.post("/nodes/merge", json={"source_leaf_ids": [a, b]}, headers=auth).json()
        merge_id = merged["id"]
        tail = c.post(f"/nodes/{merge_id}/fork", headers=auth).json()["id"]

        assert c.post(f"/nodes/{a}/messages", json={"content": "locked"}, headers=auth).status_code == 409
        assert c.post("/nodes/merge", json={"source_leaf_ids": [a, b]}, headers=auth).status_code == 409
        assert c.post(f"/nodes/{a}/join", headers=auth).status_code == 409
        assert c.delete(f"/nodes/{b}", headers=auth).status_code == 204
        assert c.get(f"/nodes/{merge_id}", headers=auth).status_code == 404
        assert c.get(f"/nodes/{tail}", headers=auth).status_code == 404
        assert c.get(f"/nodes/{a}", headers=auth).status_code == 200


def test_reset_from_the_root_leaves_one_blank_card(monkeypatch):
    async def fake_llm(messages, model, **_):
        yield {"text": "answer"}

    monkeypatch.setattr(nodes_router, "stream_openrouter", fake_llm)

    with TestClient(app) as c:
        auth = sign_up(c)
        me = c.get("/auth/me", headers=auth).json()
        pid = c.post("/projects/", json={"project_name": "P", "workspace_id": _workspace_id(me["id"])},
                     headers=auth).json()["id"]
        root = c.get(f"/projects/{pid}/tree", headers=auth).json()["tree"]["root_node_id"]
        c.post(f"/nodes/{root}/messages", json={"content": "first"}, headers=auth)
        a = c.post(f"/nodes/{root}/fork", headers=auth).json()["id"]
        b = c.post(f"/nodes/{root}/fork", headers=auth).json()["id"]
        c.post(f"/nodes/{a}/fork", headers=auth)
        c.post("/nodes/merge", json={"source_leaf_ids": [a, b]}, headers=auth)

        assert c.post(f"/nodes/{a}/reset", headers=auth).status_code == 409  # only the root resets
        r = c.post(f"/nodes/{root}/reset", headers=auth)
        assert r.status_code == 200 and r.json()["id"] == root and r.json()["fork"] is None
        assert r.json()["title"] is None and r.json()["tokens"] == 0
        tree = c.get(f"/projects/{pid}/tree", headers=auth).json()
        assert [n["id"] for n in tree["nodes"]] == [root] and tree["tree"]["root_node_id"] == root
        assert c.get(f"/nodes/{root}", headers=auth).json()["chats"] == []
        assert c.post(f"/nodes/{root}/messages", json={"content": "again"}, headers=auth).status_code == 200


def _workspace_id(user_id):
    """The API doesn't expose workspace ids, so read it straight from the table."""
    async def run():
        eng = create_async_engine(DATABASE_URL, poolclass=NullPool,
                                  connect_args={"statement_cache_size": 0, **({} if _local else {"ssl": "require"})})
        async with eng.connect() as c:
            wid = (await c.execute(text("select id from workspaces where owner_id=:u"), {"u": user_id})).scalar()
        await eng.dispose()
        return str(wid)

    return asyncio.run(run())


def test_sources_list_uploads_and_read_papers_and_open_them():
    import hashlib

    import httpx
    import pymupdf

    from app.papers import s2, service

    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), "Submission rules: everything is due at 11:59 PM.")
    pdf = doc.tobytes()
    s2_ref = f"tangent-tree-test-{uuid.uuid4().hex[:8]}"

    async def read_s2_paper(project_id):
        """What the agent does: open a Semantic Scholar paper while chatting in this project."""
        async with database.AsyncSessionLocal() as db:
            row = await service._upsert_s2(db, {
                "source_id": s2_ref, "title": "A Read Paper", "authors": [], "year": 2024, "abstract": None,
                "doi": "10.1/x", "arxiv_id": None, "pdf_url": None,
            })
            await db.commit()
        await service.search_paper_evidence(f"p{row['id']}", "rules", wait_seconds=0, project_id=uuid.UUID(project_id))
        return row["id"]

    async def set_chats(node_id, chats):
        import json

        async with database.AsyncSessionLocal() as db:
            await db.execute(text("UPDATE nodes SET chats = CAST(:c AS jsonb) WHERE id = :n"),
                             {"c": json.dumps(chats), "n": node_id})
            await db.commit()

    async def cleanup():
        async with database.AsyncSessionLocal() as db:
            await db.execute(text("DELETE FROM papers WHERE source_id LIKE :s"), {"s": s2_ref + "%"})
            await db.execute(text("""DELETE FROM paper_files f WHERE sha256 = :h
                                     AND NOT EXISTS (SELECT 1 FROM papers p WHERE p.pdf_sha256 = f.sha256)"""),
                             {"h": hashlib.sha256(pdf).hexdigest()})
            await db.commit()

    try:
        with TestClient(app) as c:
            auth = sign_up(c)
            me = c.get("/auth/me", headers=auth).json()
            pid = c.post("/projects/", json={"project_name": "S", "workspace_id": _workspace_id(me["id"])},
                         headers=auth).json()["id"]

            up = c.post(f"/projects/{pid}/sources", files={"file": ("rules.pdf", pdf, "application/pdf")}, headers=auth)
            assert up.status_code == 201
            assert up.json()["origin"] == "upload" and up.json()["url"] is None

            opened = c.get(f"/projects/{pid}/sources/{up.json()['id']}/file", headers=auth)
            assert opened.status_code == 200 and opened.content == pdf
            assert opened.headers["content-type"] == "application/pdf"
            assert opened.headers["content-disposition"].startswith("inline")

            assert c.get(f"/projects/{pid}/sources", headers=auth).json()[0]["use_count"] == 0
            root = c.get(f"/projects/{pid}/tree", headers=auth).json()["tree"]["root_node_id"]
            msg = lambda role, text_, seq: {"role": role, "content": text_, "seq": seq, "branch_source": None,
                                           "created_at": "2026-01-01T00:00:00Z"}
            up_id = up.json()["id"]
            chats = [msg("user", f"what does {up_id} say? p9", 0),  # the user's own text never counts
                     msg("assistant", f"Per [{up_id}:c0] and [{up_id}:c1], due at 11:59.", 1),  # one reply, two cites
                     msg("assistant", f"As the document ({up_id}) says.", 2),  # a plain mention counts too
                     msg("assistant", f"Unrelated: p{up_id[1:]}0 and xp{up_id[1:]}.", 3)]  # other ids don't
            asyncio.run(set_chats(root, chats))
            assert c.get(f"/projects/{pid}/sources", headers=auth).json()[0]["use_count"] == 2

            s2_id = asyncio.run(read_s2_paper(pid))
            # reading a paper does not list it; a reply that cites it does
            assert [s["id"] for s in c.get(f"/projects/{pid}/sources", headers=auth).json()] == [up_id]
            asyncio.run(set_chats(root, chats + [msg("assistant", f"See [p{s2_id}:c0].", 4)]))
            listed = c.get(f"/projects/{pid}/sources", headers=auth).json()
            assert [(s["id"], s["origin"]) for s in listed] == [(up_id, "upload"), (f"p{s2_id}", "s2")]
            assert listed[1]["url"] == "https://doi.org/10.1/x" and listed[1]["kind"] == "link"
            # only uploads have bytes to serve
            assert c.get(f"/projects/{pid}/sources/p{s2_id}/file", headers=auth).status_code == 404

            # a search: the readable paper is preferred when only one fits. Results are not listed as sources
            # until a reply refers to them
            topic = f"zyzzogeton{uuid.uuid4().hex[:6]}"
            hits = lambda: httpx.Response(200, json={"data": [
                {"paperId": s2_ref + "-abs", "title": f"{topic} abstract only", "authors": [], "year": 2024,
                 "abstract": "a", "externalIds": {}, "openAccessPdf": None},
                {"paperId": s2_ref + "-open", "title": f"{topic} open access", "authors": [], "year": 2024,
                 "abstract": "b", "externalIds": {}, "openAccessPdf": {"url": "https://x.test/o.pdf"}}]})
            s2.transport = httpx.MockTransport(lambda request: hits())
            one = asyncio.run(service.search_papers(topic, limit=1, project_id=uuid.UUID(pid)))
            assert [r["title"] for r in one["results"]] == [f"{topic} open access"]
            names = lambda: [x["name"] for x in c.get(f"/projects/{pid}/sources", headers=auth).json()]
            both = asyncio.run(service.search_papers(topic, limit=2, project_id=uuid.UUID(pid)))
            assert {r["title"] for r in both["results"]} == {f"{topic} abstract only", f"{topic} open access"}
            assert not {f"{topic} abstract only", f"{topic} open access"} & set(names())
            abs_id = next(r["paper_id"] for r in both["results"] if r["title"] == f"{topic} abstract only")
            asyncio.run(set_chats(root, chats + [msg("assistant", f"See [p{s2_id}:c0] and {abs_id}.", 4)]))
            by_name = {x["name"]: x for x in c.get(f"/projects/{pid}/sources", headers=auth).json()}
            assert by_name[f"{topic} abstract only"]["status"] == "unavailable"
            assert f"{topic} open access" not in by_name
    finally:
        s2.transport = None
        asyncio.run(cleanup())
