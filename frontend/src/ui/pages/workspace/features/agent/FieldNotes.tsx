"use client";

import { useState, useSyncExternalStore } from "react";
import type { GentNote } from "@/api/types";
import { Button, Frame, Input, Panel, Text, TextArea } from "@/ui/library";
import { useGentStore } from "@/store/gentStore";
import { editNotes } from "./gentActions";
import { flushNotes, noteKey, useNoteChange } from "./notesQueue";
import { NOTES, useGentStation } from "@/store/gentStations";
import { reducedMotion } from "@/ui/library/primitives/Ink/ink";
import "./FieldNotes.css";

/* Field Notes: a small paper notebook on the board's bottom right, with two pages: the case's to-do list, and notes
 * (criteria, hunches, what a colour means) that are never ticked. It's the user's tool (tick, reword, strike, add);
 * Gent plans and jots in it too, and visits it when he writes in it, the pad turning to the page he writes on. Folded,
 * it tucks down past the board's edge with its heading showing (FieldNotes.css), and Gent visits that. Items are
 * unnumbered here; Gent knows them by stable ids (n1, n2…) the user never sees. */

type Page = "todo" | "note";
const pageOf = (n: GentNote): Page => (n.page === "note" ? "note" : "todo");

const OPEN_KEY = "tangent:field-notes:open";
const RINGS = 13;

/** The user's own choice, if they've made one: null until they open or fold the notes themselves. */
function readOpen(): boolean | null {
  try {
    const v = localStorage.getItem(OPEN_KEY);
    return v === null ? null : v !== "0";
  } catch {
    return null;
  }
}

// read after hydration; `mem` keeps a toggle alive when storage is blocked (undefined: not read yet)
let mem: boolean | null | undefined;
const subs = new Set<() => void>();
const subscribe = (fn: () => void) => (subs.add(fn), () => void subs.delete(fn));
const getOpen = () => (mem === undefined ? (mem = readOpen()) : mem);
const toggle = (next: boolean) => {
  mem = next;
  subs.forEach((fn) => fn());
  try {
    localStorage.setItem(OPEN_KEY, next ? "1" : "0");
  } catch {
    // storage blocked: it stays as it is until the page reloads
  }
};

export function FieldNotes({ className }: { className?: string }) {
  // what Gent has written in so far: his changes arrive one at a time as he writes them (notesQueue.ts)
  const notes = useGentStore((s) => s.shownNotes);
  // Until the user decides, the pad is out only when there's something on it: an empty notebook is just its tile.
  const chosen = useSyncExternalStore(subscribe, getOpen, () => null);
  const open = chosen ?? notes.length > 0;
  const station = useGentStation<HTMLElement>(NOTES);
  const todo = notes.filter((n) => pageOf(n) === "todo");
  const jots = notes.filter((n) => pageOf(n) === "note");
  const left = todo.filter((n) => !n.done).length;

  // The to-do list is the top sheet: turning to the notes, it lifts up over the rings; turning back, it comes down
  // over them. While it comes down the notes stay under it, so the sheet lands on them before the list shows.
  const [page, setPage] = useState<Page>("todo");
  const [flip, setFlip] = useState<{ dir: "up" | "down"; n: number } | null>(null);
  const turnTo = (next: Page) => {
    if (next === page) return;
    setFlip(reducedMotion() ? null : { dir: next === "note" ? "up" : "down", n: (flip?.n ?? 0) + 1 });
    setPage(next);
  };
  const under: Page = flip ? "note" : page;
  // Gent writing on the other page turns the pad to it (once per item he starts on: the user may turn back)
  const change = useNoteChange((s) => s.change);
  const writing = change && notes.find((n) => noteKey(n) === change.key);
  const writingOn = writing ? pageOf(writing) : null;
  const [followed, setFollowed] = useState<string | null>(null);
  if (writing && change.key !== followed) {
    setFollowed(change.key);
    if (writingOn !== page) turnTo(writingOn!);
  }

  return (
    <div className={["field-notes", className].filter(Boolean).join(" ")}>
      {/* One notebook, never swapped for a button: folded, it slides down past the board's bottom edge with only its
          rings and heading showing; pointing at it lifts it a little, and a click brings the whole pad up. */}
      <Panel
        as="section"
        material="paper"
        stock="paper"
        ref={station}
        elevation="floating"
        className="field-notes-book"
        aria-label="Field Notes"
        data-tucked={!open || undefined}
        onClick={open ? undefined : () => toggle(true)}
      >
        {/* a reporter's pad: spiral rings through punched holes along the top */}
        <span className="field-notes-spiral" aria-hidden>
          {Array.from({ length: RINGS }, (_, i) => (
            <span key={i} />
          ))}
        </span>
        <Frame as="header" direction="row" justify="between" align="center" className="field-notes-head">
          <Text as="h2" size="s" content="Field Notes" />
          {/* the two pages, as tabs; each says how much is on it */}
          <Frame direction="row" gap="1" align="center" className="field-notes-pages">
            {(["todo", "note"] as const).map((p) => (
              <button
                key={p}
                type="button"
                className="field-notes-tab"
                aria-pressed={page === p}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!open) toggle(true);
                  turnTo(p);
                }}
              >
                {p === "todo" ? "To do" : "Notes"}
                {/* to do: how many are open; notes: how many there are */}
                <span className="field-notes-count" aria-label={p === "todo" ? `${left} open` : `${jots.length} notes`}>
                  {(p === "todo" ? left : jots.length) || ""}
                </span>
              </button>
            ))}
          </Frame>
          <Button
            hierarchy="tertiary"
            size="s"
            label={open ? "Fold the Field Notes" : "Open the Field Notes"}
            icon={open ? "keyboard_arrow_down" : "keyboard_arrow_up"}
            showIcon
            showLabel={false}
            aria-expanded={open}
            onClick={(e) => {
              e.stopPropagation();
              toggle(!open);
            }}
            className="field-notes-fold"
          />
        </Frame>
        {/* out of reach while folded: only the heading's button is */}
        <div className="field-notes-body" inert={!open}>
          <NoteList key={under} notes={notes} page={under} />
          {flip && (
            <div
              key={flip.n}
              className="field-notes-sheet"
              data-dir={flip.dir}
              aria-hidden
              inert
              onAnimationEnd={(e) => e.target === e.currentTarget && !e.pseudoElement && setFlip(null)}
            >
              <NoteList notes={notes} page="todo" />
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
}

/** One page of the pad. `notes` is the whole pad: an edit goes on all of it. */
function NoteList({ notes: all, page }: { notes: GentNote[]; page: Page }) {
  const [draft, setDraft] = useState("");
  const notes = all.filter((n) => pageOf(n) === page);
  const tasks = page === "todo";
  const current = tasks ? notes.find((n) => !n.done) : undefined;
  const change = useNoteChange((s) => s.change);
  // the user's edit goes on everything Gent has written, shown or still queued
  const update = (note: GentNote, edit: Partial<GentNote> | null) => {
    const all = flushNotes();
    const same = (n: GentNote) => noteKey(n) === noteKey(note);
    void editNotes(edit === null ? all.filter((n) => !same(n)) : all.map((n) => (same(n) ? { ...n, ...edit } : n)));
  };

  function add() {
    const item = draft.trim();
    if (!item) return;
    void editNotes([...flushNotes(), { id: null, text: item.slice(0, 300), done: false, by: "user", ...(tasks ? {} : { page: "note" as const }) }]);
    setDraft("");
  }

  return (
    // the page under the heading: its margin line runs through the list and the add line alike
    <div className="field-notes-page" data-page={page}>
      <ul className="field-notes-list" aria-label={tasks ? "To do" : "Notes"}>
        {notes.length === 0 && (
          <li className="field-notes-empty">
            <Text
              size="xs"
              hierarchy="tertiary"
              content={tasks ? "Nothing to do yet. Add a step or give Gent a task." : "No notes yet. Gent jots criteria and hunches here; add your own."}
            />
          </li>
        )}
        {notes.map((note, i) => (
          <li
            key={note.id ?? `new-${i}`}
            className="field-note"
            data-done={note.done || undefined}
            data-current={note === current || undefined}
            data-by={note.by}
            // the change Gent is writing in right now, in his blue ink (FieldNotes.css)
            data-gent-writes={change?.key === noteKey(note) ? change.kind : undefined}
          >
            {/* the margin: a pointer at the item being worked on */}
            <span className="field-note-margin" aria-hidden>
              {note === current ? "☞" : ""}
            </span>
            {tasks && <label className="field-note-box">
              <input
                type="checkbox"
                className="field-notes-sr"
                checked={note.done}
                aria-label={note.done ? `Reopen: ${note.text}` : `Done: ${note.text}`}
                onChange={() => update(note, { done: !note.done })}
              />
              {/* an inked tick in a drawn box */}
              <svg viewBox="0 0 16 16" aria-hidden>
                <path className="field-note-square" d="M2.2 2.6 13.6 2.1 14 13.7 2.5 13.9Z" />
                <path className="field-note-tick" pathLength={1} d="M3.4 8.2 6.5 12 15.2 1.2" />
              </svg>
            </label>}
            <NoteText note={note} onSave={(value) => update(note, { text: value })} />
            {note === current && <span className="field-notes-sr">(now)</span>}
            <Button hierarchy="tertiary" size="s" label={`Strike: ${note.text}`} icon="close" showIcon showLabel={false} onClick={() => update(note, null)} />
          </li>
        ))}
      </ul>
      <Frame direction="row" gap="1" align="center" className="field-notes-add field-note">
        <span className="field-note-margin" aria-hidden />
        <Input
          aria-label={tasks ? "Add to the to-do list" : "Add a note"}
          placeholder={tasks ? "Add a step…" : "Add a note…"}
          value={draft}
          maxLength={300}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
        />
        <Button hierarchy="tertiary" size="s" label={tasks ? "Add to the to-do list" : "Add a note"} icon="add" showIcon showLabel={false} disabled={!draft.trim()} onClick={add} />
      </Frame>
    </div>
  );
}

/** An item's text; click to reword it, Enter or leaving the field saves, Escape cancels. */
function NoteText({ note, onSave }: { note: GentNote; onSave(value: string): void }) {
  const [editing, setEditing] = useState<string | null>(null);
  if (editing === null) {
    return (
      <button type="button" className="field-note-text" onClick={() => setEditing(note.text)} aria-label={`Reword: ${note.text}`}>
        {/* inline, so a strike-through is drawn on each line the item wraps onto */}
        <span className="field-note-ink">{note.text}</span>
      </button>
    );
  }
  const save = () => {
    const value = editing.trim();
    setEditing(null);
    if (value && value !== note.text) onSave(value.slice(0, 300));
  };
  // a TextArea, so a long item wraps onto the ruled lines as it does when shown, not scrolls sideways
  return (
    <TextArea
      autoFocus
      aria-label="Reword this item"
      value={editing}
      maxLength={300}
      onChange={(e) => setEditing(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") {
          e.preventDefault();
          save();
        } else if (e.key === "Escape") setEditing(null);
      }}
      className="field-note-input"
    />
  );
}
