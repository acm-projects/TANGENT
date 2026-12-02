/* A fake backend for exploring the UI without running the real one (MOCK=1 npm run dev).
 * Answers the routes the app calls from in-memory data; writes change that data until the
 * dev server restarts. Anything not handled answers 501 with a detail the UI shows.
 * shortcut: dev-only stand-in, not a contract; delete once the retheme is done. */

import type {
  Account, AvailableModel, ChatMessage, NodeMeta, ProjectSummary, Source, WorkspaceSummary,
} from "@/api/types";

const now = () => new Date().toISOString();
let seq = 100;
const newId = (prefix: string) => `${prefix}-${++seq}`;

const account: Account = {
  id: "u-1", email: "detective@example.com", name: "Sam Reyes", auth_provider: "google",
  avatar_url: null, onboarding_completed: true,
};

const workspaces: WorkspaceSummary[] = [
  { workspace_id: "w-1", workspace_name: "Case Files", workspace_slug: "case-files" },
];

const projects: ProjectSummary[] = [
  project("p-1", "Drought and the Bronze Age collapse"),
  project("p-2", "Why do cats purr?"),
  project("p-3", "Sourdough starter science"),
  project("p-4", "What killed Tutankhamun?"),
  project("p-5", "Who built Göbekli Tepe?"),
];

function project(id: string, name: string): ProjectSummary {
  return {
    id, project_name: name, role: "owner", created_at: "2026-11-01T12:00:00Z",
    workspace_id: "w-1", workspace_slug: "case-files", forked_from_project_id: null, forked_project_id: null,
  };
}

const models: AvailableModel[] = [
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", description: "Fast and thorough.", supports_images: true, context_length: 200000 },
  { id: "claude-opus-5-5", name: "Opus 5.5", description: "The deepest reasoning.", supports_images: true, context_length: 200000 },
];

type MockNode = NodeMeta & { chats: ChatMessage[] };
const nodes = new Map<string, MockNode>();
const trees = new Map<string, { id: string; project_id: string; root_node_id: string | null; created_at: string }>();

function node(id: string, projectId: string, parent: string | null, fork: number, title: string | null, chats: [string, string][] = []): MockNode {
  const n: MockNode = {
    id, tree_id: `t-${projectId}`, project_id: projectId, parent_id: parent, fork_index: fork,
    node_type: chats.length ? "chat" : null, status: "active", title, summary: null,
    model: "claude-sonnet-5-5", tokens: chats.length * 1800, created_by_id: "u-1", created_at: now(),
    chats: chats.flatMap(([q, a], i) => [
      { role: "user" as const, content: q, seq: i * 2, created_at: now() },
      { role: "assistant" as const, content: a, seq: i * 2 + 1, created_at: now() },
    ]),
  };
  nodes.set(id, n);
  return n;
}

function seedTree(projectId: string, rootTitle: string | null) {
  trees.set(`t-${projectId}`, { id: `t-${projectId}`, project_id: projectId, root_node_id: `${projectId}-root`, created_at: now() });
  return node(`${projectId}-root`, projectId, null, 0, rootTitle);
}

seedTree("p-1", "Did drought end the Bronze Age?").chats.push(
  { role: "user", content: "Did a drought cause the Late Bronze Age collapse around 1200 BCE?", seq: 0, created_at: now() },
  { role: "assistant", content: "Drought is one of the strongest leads, but probably not the only cause. Pollen cores from the Sea of Galilee and the Dead Sea show a sharp drop in tree pollen around 1250–1100 BCE, which points to a long dry spell. Around the same time, trade networks broke down, several cities burned, and texts mention famine.\n\nMost researchers now describe a 'perfect storm': drought, earthquakes, the Sea Peoples' raids and fragile palace economies, each making the others worse.", seq: 1, created_at: now() },
);
node("n-2", "p-1", "p-1-root", 0, "Drought records", [["What climate records cover 1200 BCE?", "Three kinds: pollen cores (lake and sea sediments), speleothems (cave formations) and oxygen isotopes in lake beds. The pollen record is the most cited."]]);
node("n-3", "p-1", "n-2", 0, "Pollen cores, Sea of Galilee", [["Tell me about the Sea of Galilee pollen core.", "Langgut et al. (2013) drilled a core under the lake and dated it with radiocarbon. Oak, pine and olive pollen falls steeply from about 1250 BCE, a sign of drier conditions lasting roughly 150 years."]]);
node("n-4", "p-1", "n-2", 1, "Cave records in Soreq", []);
// a debate card: its chat carries the "Enter the courtroom" bar (its verdict isn't mocked, so the card says so)
Object.assign(node("n-5", "p-1", "p-1-root", 1, "The Sea Peoples", [
  ["Who were the Sea Peoples?", "A confederation of seafaring raiders named in Egyptian records, most famously Ramesses III's inscriptions at Medinet Habu. Their origins are still debated."],
  ["Were they the main cause of the collapse?", "Probably not on their own. The raids look more like a symptom: displaced people moving as harvests failed and trade broke down, which is why most researchers fold them into a 'perfect storm' rather than blame them alone."],
  ["What would settle it?", "Firm dates for the destruction layers against the drought record. If the raids come after the drought set in, they read as a consequence; before it, as a cause."],
]), { node_type: "debate" });
node("n-6", "p-1", "n-5", 0, "Medinet Habu inscriptions", []);
node("n-7", "p-1", "p-1-root", 2, "Earthquake storm theory", []);
// a question a card asked the user: its look on the map (a ruled index card)
Object.assign(node("n-8", "p-1", "n-7", 0, "Which region should we test first?", []), {
  node_type: "question",
  question: {
    prompt: "Which region should we test first?", type: "single", about: "intent", recommended: "The Levant",
    options: [{ label: "The Levant" }, { label: "Anatolia" }, { label: "The Aegean" }],
    trail: [], asker: { by: "node", model: "claude-sonnet-5-5" }, chain: "n-8", answers: [],
  },
});
seedTree("p-2", "Why do cats purr?");
seedTree("p-3", null);

// a cold case: nothing new since August, with a merge and a tag on it
const august = (day: number) => `2026-08-${String(day).padStart(2, "0")}T10:00:00Z`;
const aged = (n: MockNode, at: string) => ((n.created_at = at), n);
aged(seedTree("p-4", "What killed Tutankhamun?"), august(2));
aged(node("t-1", "p-4", "p-4-root", 0, "The chariot accident", [["Was it a chariot crash?", "A 2005 CT scan found a badly broken left leg that may not have healed."]]), august(3));
aged(node("t-2", "p-4", "p-4-root", 1, "Malaria and bone disease", []), august(3));
aged(node("t-3", "p-4", "t-2", 0, "The 2010 DNA study", []), august(4)).tag = { color: "ochre", shape: "flag" };
aged(node("t-4", "p-4", "t-1", 0, "Injury plus infection"), august(6)).merge_source_ids = ["t-1", "t-3"];

// an older case, a few branches deep
aged(seedTree("p-5", "Who built Göbekli Tepe?"), "2026-11-10T10:00:00Z");
for (const [id, parent, fork, title] of [["g-1", "p-5-root", 0, "Hunter-gatherers"], ["g-2", "p-5-root", 1, "An early farming village"], ["g-3", "g-1", 0, "Dating the enclosures"]] as const) {
  aged(node(id, "p-5", parent, fork, title), "2026-11-12T10:00:00Z");
}

const sources: Source[] = [
  { id: "p12", name: "Langgut et al. 2013, Climate and the Late Bronze Collapse", kind: "pdf", origin: "upload", scope: "global", node_id: null, url: null, thumbnail_url: null, use_count: 2, status: "ready" },
  // uploaded with n-3's first question: clipped to its card, and shown on that message
  { id: "p14", name: "Langgut 2013 - Sea of Galilee pollen core.pdf", kind: "pdf", origin: "upload", scope: "node", node_id: "n-3", url: null, thumbnail_url: null, use_count: 1, status: "ready", created_at: "2000-01-01T00:00:00Z" },
  { id: "p13", name: "Cline, 1177 B.C.: The Year Civilization Collapsed", kind: "link", origin: "s2", scope: "global", node_id: null, url: "https://example.com", thumbnail_url: null, use_count: 0, status: "on_demand" },
];

// ---- responses ----

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (status: number, detail: string) => json({ detail }, status);
const meta = ({ chats: _chats, ...m }: MockNode): NodeMeta => m;
const treeOf = (projectId: string) => {
  const tree = trees.get(`t-${projectId}`);
  if (!tree) return null;
  return { tree, nodes: [...nodes.values()].filter((n) => n.project_id === projectId).map(meta) };
};
const subtree = (id: string): string[] =>
  [id, ...[...nodes.values()].filter((n) => n.parent_id === id).flatMap((c) => subtree(c.id))];
const nextFork = (parent: string) =>
  Math.max(-1, ...[...nodes.values()].filter((n) => n.parent_id === parent).map((n) => n.fork_index)) + 1;

/** An SSE reply that plays `frames` with a small delay between each, like a model streaming. */
/** An event stream: each frame, then a pause (the frame's own third element, or `delayMs`) before the next. */
function sse(frames: ([string, unknown] | [string, unknown, number])[], delayMs = 40): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const [event, data, pause] of frames) {
        controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        await new Promise((r) => setTimeout(r, pause ?? delayMs));
      }
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

const words = (text: string) => text.match(/\S+\s*/g) ?? [];
const fakeAnswer = (q: string) =>
  `This is the mock backend answering, so nothing here is researched. You asked: "${q.slice(0, 120)}". ` +
  "In the real app the card's model would answer here, with sources where it found them. " +
  "This reply streams in word by word so the ink drying and the composer's Stop state can be checked.";

export async function mock(request: Request, path: string[]): Promise<Response> {
  const method = request.method;
  const body = method === "GET" || method === "HEAD" ? {} : await request.json().catch(() => ({}));
  const [a, b, c, d] = path;
  const route = `${method} /${path.join("/")}`;

  // auth
  if (route === "POST /auth/refresh") return json({ access_token: "mock-token" });
  if (route === "GET /auth/me") return json(account);
  if (route === "PATCH /auth/me") return json(Object.assign(account, body));
  if (route === "POST /auth/logout") return json({});
  if (route === "POST /auth/onboarding") return json({ message: "ok", redirect: "/case-files/dashboard" });

  // workspaces
  if (route === "GET /workspaces") return json(workspaces);
  if (route === "POST /workspaces") {
    const name = String(body.workspace_name ?? "Workspace");
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    workspaces.push({ workspace_id: newId("w"), workspace_name: name, workspace_slug: slug });
    return json({ message: "ok", workspace_name: name, workspace_slug: slug });
  }

  // models
  if (route === "GET /models") return json(models);

  // projects
  if (route === "GET /projects") return json(projects);
  if (route === "POST /projects") {
    const p = project(newId("p"), String(body.project_name ?? "Untitled case"));
    projects.push(p);
    seedTree(p.id, null);
    return json(p);
  }
  if (a === "projects" && b) {
    const p = projects.find((x) => x.id === b);
    if (!p) return fail(404, "No such case.");
    if (!c && method === "GET") return json({ ...p, tree_count: 1 });
    if (!c && method === "PATCH") return json(Object.assign(p, { project_name: body.project_name }));
    if (!c && method === "DELETE") return projects.splice(projects.indexOf(p), 1), json({});
    if (c === "tag-labels" && method === "PUT") return json(Object.assign(p, { tag_labels: { ...p.tag_labels, ...body.labels } }));
    if (c === "tree") return json(treeOf(b));
    if (c === "sources" && method === "GET") return json(sources);
    if (c === "search") {
      const q = new URL(request.url).searchParams.get("q")?.toLowerCase() ?? "";
      const results = [...nodes.values()]
        .filter((n) => n.project_id === b)
        .flatMap((n) => {
          // the title, else the first message that has the words, as the snippet
          if ((n.title ?? "").toLowerCase().includes(q)) return [{ address: null, id: n.id, title: n.title ?? "", snippet: n.title ?? "" }];
          const hit = n.chats.find((m) => m.content.toLowerCase().includes(q));
          if (!hit) return [];
          const at = hit.content.toLowerCase().indexOf(q);
          // cut like the backend's excerpt: an ellipsis wherever the text runs on
          const from = Math.max(0, at - 40);
          const snippet = (from ? "…" : "") + hit.content.slice(from, at + 80) + (at + 80 < hit.content.length ? "…" : "");
          return [{ address: null, id: n.id, title: n.title ?? "", snippet }];
        });
      return json({ results });
    }
    if (c === "gent") {
      if (!d && method === "GET") return sse([["thread", { events: [], notes: [], live: false }]], 0);
      if (!d && method === "POST") {
        const reply = "I'm the mock backend, so I can't research anything. In the real app I'd open leads on the board here.";
        // he acts out every move he has, each at a card picked at random, so every avatar animation can be seen:
        // out to the card, the move held a while (its tool running), then on to the next; he nods when he's done
        const cards = [...nodes.values()].filter((n) => n.project_id === b && n.parent_id);
        const ref = (n: MockNode) => ({ address: null, id: n.id, title: n.title ?? "" });
        const MOVES: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
          ["think", {}, "Thought it over", { depth: "quick" }],
          ["search", { query: "drought" }, "Searched the case", {}],
          ["ask", { question: "What does this card show?" }, "Asked the card", {}],
          ["wait", { for: "answer" }, "The answer came in", {}],
          ["merge", {}, "Merged two cards", {}],
        ];
        const trip: [string, unknown, number][] = MOVES.flatMap(([name, args, brief, result], i) => {
          const card = cards[Math.floor(Math.random() * cards.length)];
          const hop: [string, unknown, number][] = card
            ? [
                ["tool", { turn: 1, id: `cd-${i}`, name: "cd", args: { to: card.title } }, 600],
                ["cwd", ref(card), 600],
                ["result", { turn: 1, id: `cd-${i}`, name: "cd", ok: true, brief: `Moved to ${card.title}`, result: {} }, 200],
              ]
            : [];
          return [
            ...hop,
            ["tool", { turn: 1, id: `${name}-${i}`, name, args }, 2600],
            ["result", { turn: 1, id: `${name}-${i}`, name, ok: true, brief, result }, 200],
          ];
        });
        // a task that mentions "fail" ends in an error instead, so his failure animation can be seen too
        const task = JSON.stringify((body.messages as unknown[] | undefined)?.at(-1) ?? "").toLowerCase();
        const ending: [string, unknown, number][] = task.includes("fail")
          ? [["error", { message: "The mock backend failed on purpose." }, 40]]
          : [
              ["reply", { turn: 1, text: reply }, 400],
              ["done", { cwd: `${b}-root`, notes: body.notes ?? [], stopped: false }, 40],
            ];
        return sse([
          ["cwd", { address: null, id: `${b}-root`, title: "" }],
          ["note", { turn: 1, text: "Reading the board." }, 800],
          ...trip,
          ...ending,
        ], 1600);
      }
      if (d === "notes") return json({ notes: body.notes ?? [] });
      return json({});
    }
  }

  // trees
  if (a === "trees" && b && method === "GET") {
    const t = trees.get(b);
    return t ? json(treeOf(t.project_id)) : fail(404, "No such tree.");
  }

  // nodes
  if (route === "POST /nodes/merge") {
    // the merge card goes under the two leaves' nearest shared ancestor, carrying both as its sources
    const [x, y] = (body.source_leaf_ids as string[]).map((id) => nodes.get(id)!);
    const up = (n: MockNode | undefined): string[] => (n ? [n.id, ...up(n.parent_id ? nodes.get(n.parent_id) : undefined)] : []);
    const ys = new Set(up(y));
    const lca = up(x).find((id) => ys.has(id))!;
    const m = node(newId("n"), x!.project_id, lca, nextFork(lca), "Merged tangents");
    m.merge_source_ids = [x!.id, y!.id];
    return json({ ...meta(m), fork: null });
  }
  // before the per-node routes, which would take "live" for a card id
  if (route === "GET /nodes/live") return json({ node_ids: [] });
  if (a === "nodes" && b) {
    const n = nodes.get(b);
    if (!n) return fail(404, "No such card.");
    if (!c && method === "GET") return json(n);
    if (!c && method === "DELETE") {
      if (!n.parent_id) return fail(409, "The case itself can't be deleted.");
      subtree(b).forEach((id) => nodes.delete(id));
      return json({});
    }
    if (c === "messages" && d === "stop") return json({});
    if (c === "messages") {
      const q = String(body.content ?? "");
      const answer = fakeAnswer(q);
      const at = n.chats.length;
      n.chats.push({ role: "user", content: q, seq: at, created_at: now() }, { role: "assistant", content: answer, seq: at + 1, created_at: now() });
      n.title ??= q.slice(0, 48);
      n.node_type ??= "chat";
      n.tokens += 900;
      return sse([
        ["tool", { name: "search_papers", brief: "Looked for papers (mock)", ok: true }],
        ...words(answer).map((text): [string, unknown] => ["token", { text }]),
        ["done", { model: n.model, content: answer, usage: { prompt_tokens: 600, completion_tokens: 300, total_tokens: 900 } }],
      ]);
    }
    if (c === "compact") {
      await new Promise((r) => setTimeout(r, 3500)); // the model writing the summary
      const child = node(newId("n"), n.project_id, b, nextFork(b), `Summary: ${n.title ?? "this thread"}`);
      child.node_type = "compact";
      child.chats = [{ role: "assistant", content: "The thread so far, pressed into one record (mock).", seq: 0, created_at: now(), compact: true, compacted_from: 2 }];
      return json({ node: meta(child), fork: null });
    }
    if (c === "fork") {
      const child = node(newId("n"), n.project_id, b, nextFork(b), null);
      return json({ ...meta(child), fork: null });
    }
    if (c === "split") {
      // cut after message `after_seq`: the rest (and every child) moves into a new tail child; a tangent beside it
      const after = Number(body.after_seq);
      const tail = node(newId("n"), n.project_id, b, nextFork(b), null);
      [...nodes.values()].filter((x) => x.parent_id === b && x.id !== tail.id).forEach((x) => (x.parent_id = tail.id));
      tail.chats = n.chats.slice(after + 1).map((m, i) => ({ ...m, seq: i }));
      tail.title = tail.chats.find((m) => m.role === "user")?.content.slice(0, 48) ?? null;
      tail.node_type = "chat";
      n.chats = n.chats.slice(0, after + 1);
      const tangent = body.tangent ? node(newId("n"), n.project_id, b, nextFork(b), null) : null;
      return json({ head: meta(n), tail: meta(tail), tangent: tangent && meta(tangent), fork: null });
    }
    if (c === "reset") {
      subtree(b).slice(1).forEach((id) => nodes.delete(id));
      n.chats = [];
      return json({ ...meta(n), fork: null });
    }
    if (c === "tag" && method === "PUT") return (n.tag = body), json({ node: meta(n), fork: null });
    if (c === "tag" && method === "DELETE") return (n.tag = null), json({ node: meta(n), fork: null });
  }

  // shares and debates: enough for their panels to open
  if (a === "shares" && d === "shares") return json({ shares: [] });
  if (a === "shares" && d === "share") return json({ message: "Invite sent (mock: nothing was emailed)." });
  if (a === "shares" && b && !c && method === "GET") return json({ project_name: projects[0].project_name, inviter_name: "Alex Kim", email: account.email });
  if (route === "GET /debates/models") return json({ models: models.map((m) => ({ id: m.id, label: m.name })), default: models[0].id, rounds: { default: 3, max: 5 } });

  return fail(501, `The mock backend doesn't handle ${route}.`);
}
