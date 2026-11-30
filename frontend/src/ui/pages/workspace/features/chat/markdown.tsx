"use client";

import type { Root } from "hast";
import { toJsxRuntime, type Components as HastComponents } from "hast-util-to-jsx-runtime";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import type { Components } from "react-markdown";
import { markdownTree } from "./markdownTree";

/* Messages' markdown, parsed in a worker. Parsing (gfm, maths, KaTeX) was ~15ms a reply on the main thread, and
 * opening a card parsed every reply on its thread at once: the chat froze for a beat as it loaded. Here the worker
 * parses one message at a time, newest request first, so the replies at the bottom (in view) come in first, and each
 * lands in its own frame. Parsed trees are kept, so going back to a card is instant. Components subscribe to the
 * cache (useSyncExternalStore), so one in a hidden, prerendered card (Chat.tsx) shows its parse when it lands too. */

const KEEP = 400; // parsed messages kept (by text); a long thread is a few dozen
const cache = new Map<string, Root>();
const wanted = new Map<string, number>(); // how many mounted messages wait for each text
const subscribers = new Set<() => void>();
const stack: string[] = []; // waiting texts; the last one in goes first
let inFlight: string | null = null;
let worker: Worker | null | undefined;
let workerReady = false; // it says so once it can take messages (markdown.worker.ts)

/* The newest reply of the last CARDS cards visited, parsed, saved in the browser: going back to one, even after a
 * reload, shows it at once. They seed the cache above on first use. */
const SAVED = "tangent.recent-replies";
const CARDS = 4; // the same cards Chat.tsx keeps prerendered
type Saved = { card: string; text: string; tree: Root }[];
let saved: Saved | null = null;

function loadSaved(): Saved {
  if (saved) return saved;
  try {
    saved = JSON.parse(localStorage.getItem(SAVED) ?? "[]") as Saved;
  } catch {
    saved = []; // no storage (the server, a private window) or unreadable: start empty
  }
  for (const s of saved) cache.set(s.text, s.tree);
  return saved;
}

function save(card: string, text: string, tree: Root) {
  const now = loadSaved();
  if (now[0]?.card === card && now[0].text === text) return;
  saved = [{ card, text, tree }, ...now.filter((s) => s.card !== card)].slice(0, CARDS);
  try {
    localStorage.setItem(SAVED, JSON.stringify(saved));
  } catch {
    // storage full or blocked: this session's cache still has it
  }
}

function store(text: string, tree: Root) {
  cache.set(text, tree);
  if (cache.size > KEEP) cache.delete(cache.keys().next().value!);
}

function keep(text: string, tree: Root) {
  store(text, tree);
  wanted.delete(text);
  subscribers.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  subscribers.add(fn);
  return () => void subscribers.delete(fn);
};

function pump() {
  if (inFlight !== null || !worker || !workerReady) return;
  const text = stack.pop();
  if (text === undefined) return;
  inFlight = text;
  worker.postMessage({ text });
}

/** the worker is gone (or never started): everything still waiting is parsed here, as before */
function fail() {
  if (!worker) return;
  worker.terminate();
  worker = null;
  for (const text of [inFlight, ...stack.reverse()]) if (text !== null && !cache.has(text)) keep(text, markdownTree(text));
  inFlight = null;
  stack.length = 0;
}

/** the worker, made on first use; null where there is none (tests, the server) or it failed to start */
function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = typeof Worker === "undefined" ? null : new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" });
  } catch {
    worker = null;
  }
  if (!worker) return null;
  worker.onmessage = (e: MessageEvent<{ ready?: true; tree?: Root; error?: string }>) => {
    if (e.data.ready) {
      workerReady = true;
      return pump();
    }
    const text = inFlight!;
    inFlight = null;
    // a text the worker couldn't parse is parsed here instead, so it still shows
    keep(text, e.data.tree ?? markdownTree(text));
    pump();
  };
  worker.onerror = fail;
  // one that fails while starting can do so in a promise, which fires no error event: no word in time is a failure too
  setTimeout(() => !workerReady && fail(), 4000);
  return worker;
}

/** ask for `text`'s tree, ahead of anything already waiting. Returns the cancel, which drops the request if nobody
 * else waits for it (a card switched away from, or a streaming reply's text overtaken by the next). */
function request(text: string) {
  wanted.set(text, (wanted.get(text) ?? 0) + 1);
  const at = stack.indexOf(text);
  if (at >= 0) stack.splice(at, 1);
  if (inFlight !== text) stack.push(text);
  pump();
  return () => {
    const left = (wanted.get(text) ?? 1) - 1;
    if (left > 0) return void wanted.set(text, left);
    wanted.delete(text);
    const i = stack.indexOf(text);
    if (i >= 0) stack.splice(i, 1);
  };
}

/** Parse `texts` in the background, behind every message on screen: the recent cards' newest messages, so switching
 * to one shows them formatted at once. */
export function prefetchMarkdown(texts: string[]) {
  if (!getWorker()) return;
  for (const text of texts) if (text && !cache.has(text) && inFlight !== text && !stack.includes(text)) stack.unshift(text);
  pump();
}

/** parsed on the page (no worker): stored without telling subscribers, since this runs while rendering */
function parsedHere(text: string) {
  const tree = markdownTree(text);
  store(text, tree);
  return tree;
}

/** `text`'s tree: from the cache, or parsed here where there's no worker; else null until the worker sends it */
function useMarkdownTree(text: string): Root | null {
  loadSaved();
  const cached = useSyncExternalStore(subscribe, () => cache.get(text) ?? null, () => null);
  const ready = cached ?? (getWorker() ? null : parsedHere(text));
  // the last tree shown, kept on screen while a changed text (a streaming reply) is parsed
  const [shown, setShown] = useState<Root | null>(ready);
  if (ready && ready !== shown) setShown(ready);
  useEffect(() => {
    if (cache.has(text) || !getWorker()) return;
    return request(text);
  }, [text]);
  return ready ?? shown;
}

/** A message's markdown and maths, rendered with `components`. Until its first parse arrives, the plain text stands
 * in, faded, at about its height. `keepFor`: the card whose newest reply this is, to save it among the recent ones. */
export function Markdown({ text, components, keepFor }: { text: string; components?: Components; keepFor?: string }) {
  const tree = useMarkdownTree(text);
  useEffect(() => {
    if (keepFor && tree) save(keepFor, text, tree);
  }, [keepFor, text, tree]);
  const node = useMemo(
    () => tree && toJsxRuntime(tree, { Fragment, jsx, jsxs, components: components as HastComponents, ignoreInvalidStyle: true, passKeys: true, passNode: true }),
    [tree, components],
  );
  return node ?? <p className="message-markdown-pending">{text}</p>;
}
