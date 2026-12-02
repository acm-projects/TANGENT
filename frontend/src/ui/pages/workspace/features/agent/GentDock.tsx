"use client";

import { AnimatePresence, animate, motion, type AnimationPlaybackControls } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { api } from "@/api";
import type { AvailableModel } from "@/api/types";
import { Button, Frame, Icon, InkPanel, Input, Loading, Panel, Text } from "@/ui/library";
import { spring } from "@/ui/library/tokens/motion";
import { reducedMotion } from "@/ui/library/primitives/Ink/ink";
import { readModel, readShowNudges, useGentStore, writeModel, type GentStep, type GentTurn } from "@/store/gentStore";
import { HOME, useGentStation } from "@/store/gentStations";
import { selectExhibits, useTreeStore } from "@/store/treeStore";
import { MessageBubble } from "../chat/components/MessageBubble";
import { ModelSelect } from "../chat/components/ModelSelect";
import { ToolRow, toolIcon } from "../chat/components/ToolRow";
import { GentAsk } from "./GentAsk";
import { GentAvatar } from "./avatar/GentAvatar";
import { avatarState } from "./avatar/avatarState";
import { clearThread, openThread, stopTask, talkToGent } from "./gentActions";
import { cardAt, doing, numbered, statusLine, stepIcon } from "./status";
import { usePresence } from "./travel/traveller";
import "./GentDock.css";

/* Gent's dock, at the bottom of the board between the toolbar and the chat: ONE container that morphs, never
 * remounting, so what you've typed and your focus survive every change.
 *   circle  at rest: just Gent in his socket, half under the board's bottom edge; pointing at him lifts him a little
 *   pill    clicked or focused, holding text, or while he works (his status is the field's placeholder)
 *   chat    click the pill or press ↑ in an empty field: the conversation unrolls upward above the pill row,
 *           which stays as the composer; a slim header carries the model, clear and collapse.
 *           Esc, a click outside or collapse close it.
 * His blue ink while he's home in his socket; paper, like the rest of the app, while he's out working in the tree
 * (the socket is an empty ring) until he comes back to answer. Each state looks different, not just reads different:
 *   idle      the circle, Gent in his socket, the ink barely moving
 *   working   the pill: what he's doing now in his own type, each move springing in (no icons: his avatar will act it out)
 *   waiting   his questions pop up out of the pill (GentAsk)
 *   finished  done: back to his circle (he nods); stopped or couldn't finish: said on the pill, as plain text,
 *             until you open the chat */

type Mode = "circle" | "pill" | "chat";

export function GentDock() {
  const project = useTreeStore((s) => s.project);
  const { turns, busy, model, asking } = useGentStore(useShallow((s) => ({ turns: s.turns, busy: s.busy, model: s.model, asking: s.asking !== null })));
  // his status names cards by the map's numbers, as the user sees them, not by his own names for them
  const handles = useGentStore((s) => s.handles);
  const exhibits = useTreeStore(useShallow((s) => selectExhibits(s)));
  const status = numbered(useGentStore(statusLine), handles, exhibits);
  const phase = usePresence((s) => s.phase);
  const home = usePresence((s) => s.at === HOME && s.phase !== "away");
  const state = useGentStore((s) => avatarState(s, phase));
  const [chatOpen, setChatOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState("");
  const [models, setModels] = useState<AvailableModel[]>([]);
  const [error, setError] = useState<string | null>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const socket = useGentStation<HTMLSpanElement>(HOME);
  // how his last task ended (his avatar acts it out); a stop or a failure is also said on the pill until the chat is
  // opened or he starts again, while a finished task needs no word
  const outcome = useOutcome(busy, status, chatOpen);
  const said = outcome?.kind === "done" ? null : outcome;
  // At rest he waits half under the board's edge (GentDock.css); pointing lifts him a little, and only a click (or
  // keyboard focus) brings the pill up to type in. His work, questions and a stop or failure bring it up on their own.
  const mode: Mode = chatOpen ? "chat" : focused || text || busy || asking || said ? "pill" : "circle";
  const gripShown = hovered && mode !== "circle"; // only while the mouse is on the dock (focus alone leaves it hidden)
  const panelRef = useRef<HTMLElement>(null);
  // the pill shows his status (or how it ended) in place of the field until you go to type
  const showing = mode === "pill" && !focused && !text ? (busy ? "status" : said ? "ended" : null) : null;
  // the bar's buttons are there only while the dock is hovered or focused: at rest the pill shrinks to Gent and his status
  const controls = hovered || focused;
  useSpringWidth(panelRef, `${mode}:${status}:${controls}:${showing}`, mode === "circle");
  // the dock leans toward a pointer that comes near it while it's unexpanded (circle or pill, idle or working) and Gent
  // is in it; the open chat, and the dock while he's out on the board, hold still. (Switching it off on a state change
  // sprang the dock back from under the pointer mid-click: typing or sending changed his state.)
  const near = useMagnet(panelRef, home && mode !== "chat");

  // the project's thread with Gent, from the server (and him, live, if he's mid-task)
  const projectId = project?.id;
  useEffect(() => {
    if (projectId && useGentStore.getState().projectId !== projectId) void openThread(projectId);
  }, [projectId]);
  useEffect(() => useGentStore.setState({ showNudges: readShowNudges(), model: readModel() }), []);
  useEffect(() => {
    let cancelled = false;
    api.chats
      .models()
      .then((available) => {
        if (cancelled) return;
        setModels(available);
        const saved = useGentStore.getState().model;
        if (!available.some((m) => m.id === saved) && available[0]) writeModel(available[0].id);
      })
      .catch(() => !cancelled && setError("Could not load models."));
    return () => {
      cancelled = true;
    };
  }, []);

  // his questions pop up out of the pill: the chat folds away so it doesn't cover them
  const [wasAsking, setWasAsking] = useState(asking);
  if (wasAsking !== asking) {
    setWasAsking(asking);
    if (asking) setChatOpen(false);
  }

  // the open chat closes with Esc or a click anywhere outside it
  useEffect(() => {
    if (!chatOpen) return;
    // the model list is portalled to <body>: a pick or an Escape in it is the list's, not a reason to close the chat
    const inList = (e: Event) => (e.target as Element | null)?.closest?.(".picker-list");
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && !inList(e) && setChatOpen(false);
    const onDown = (e: globalThis.PointerEvent) => !dockRef.current?.contains(e.target as Node) && !inList(e) && setChatOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [chatOpen]);

  function submit() {
    if (!text.trim() || !model) return;
    setError(null);
    talkToGent(text, model).catch((e: Error) => setError(e.message));
    setText("");
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowUp" && !text && !chatOpen) {
      e.preventDefault();
      setChatOpen(true);
    } else if (e.key === "Escape") {
      if (chatOpen) setChatOpen(false);
      else fieldRef.current?.blur();
    } else if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  }

  // clicking the pill itself (not its field or buttons) opens the chat; on a touch screen a tap does what hover does
  function onClick(e: MouseEvent) {
    if ((e.target as Element).closest("input, button, select, textarea, a, summary, .gent-dock-top")) return;
    if (mode === "circle") return void fieldRef.current?.focus();
    if (mode === "pill") setChatOpen(true);
  }

  return (
    <div ref={dockRef} className="gent-dock-slot">
      <GentAsk />
      <InkPanel
        as="section"
        ref={panelRef}
        inked={home}
        calm={mode === "chat"}
        radius={mode === "chat" ? 14 : 20}
        seed={5}
        tab={{ width: 64, height: 16, radius: 7, fillet: 5, shown: gripShown }}
        className="gent-dock"
        data-mode={mode}
        data-state={asking ? "waiting" : busy ? "working" : outcome ? outcome.kind : "idle"}
        aria-label="Gent"
        onPointerEnter={(e: PointerEvent) => e.pointerType === "mouse" && setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(e: FocusEvent) => !e.currentTarget.contains(e.relatedTarget as Node) && setFocused(false)}
        onClick={onClick}
      >
        {/* the grip on the dock's top edge, one shape with it: in his ink the dock's own outline grows the tab (the
            tab prop above); on paper the tab is drawn here. Click it to open or close the chat. Always mounted, so
            leaving the dock sinks it back (the dock turns back into the circle at once) */}
        <div className="gent-grip-tab" data-inked={home} data-shown={gripShown || undefined}>
          <span className="gent-grip-paper" aria-hidden />
          <button
            type="button"
            className="gent-grip"
            tabIndex={gripShown ? 0 : -1}
            aria-label={chatOpen ? "Close Gent's conversation" : "Open Gent's conversation"}
            onClick={() => setChatOpen(!chatOpen)}
          >
            <Icon icon={chatOpen ? "keyboard_arrow_down" : "keyboard_arrow_up"} size="s" />
          </button>
        </div>
        {/* the chat's top: unrolls upward above the pill row (Q3); hidden and out of the tab order otherwise */}
        <div className="gent-dock-top" inert={!chatOpen}>
          <div className="gent-dock-top-inner">
            <Frame as="header" direction="row" gap="1" align="center" className="gent-chat-head">
              <Text as="span" size="xxs" className="gent-status" content={error ?? status} title={error ?? status} />
              {/* the model and the two actions wrap together, under the title, when the chat is narrow */}
              <Frame direction="row" gap="2" align="center" className="gent-chat-tools">
                <ModelSelect
                  aria-label="Gent's model"
                  className="gent-model"
                  listClassName="gent-model-list"
                  align="end"
                  models={models}
                  value={model}
                  onChange={writeModel}
                  loading={models.length === 0}
                  disabled={busy}
                />
                <Button hierarchy="tertiary" size="s" label="Clear conversation" icon="delete_sweep" showIcon showLabel={false} onClick={() => clearThread().catch((e: Error) => setError(e.message))} disabled={busy || turns.length === 0} />
              </Frame>
            </Frame>
            <Conversation turns={turns} busy={busy} open={chatOpen} />
          </div>
        </div>

        {/* the pill row: the composer in every size (only the socket shows in the circle) */}
        <div className="gent-dock-bar">
          <span ref={socket} className="gent-socket" data-home={home || undefined} data-phase={phase}>
            <GentAvatar state={!busy && outcome?.kind === "done" ? "success" : !busy && outcome?.kind === "error" ? "failure" : state} near={near} size={30} />
          </span>
          <span role="status" className="gent-live">{busy ? status : (said?.label ?? "")}</span>
          {showing === "status" && <NowLine status={status} />}
          {showing === "ended" && said && <NowLine status={said.label} />}
          <Input
            ref={fieldRef}
            aria-label={busy ? `Gent: ${status}. Tell him something while he works` : "Give Gent a task"}
            placeholder={error ?? (busy ? "Tell Gent something…" : "Ask Gent to look into…")}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            className="gent-field"
            data-busy={busy || undefined}
            data-tucked={showing ? true : undefined}
          />
          {controls && (
          <Frame direction="row" gap="0" align="center" className="gent-dock-actions">
            {/* one button, as in the card composer: while he works and nothing is typed, it stops him (keyed, so the
                swap stamps the new one in) */}
            {busy && !text.trim() ? (
              <Button key="stop" hierarchy="primary" label="Stop Gent" icon="stop" showIcon showLabel={false} onClick={() => void stopTask()} className="message-field-send gent-send" data-stop />
            ) : (
              <Button key="send" hierarchy="primary" label={busy ? "Tell Gent" : "Send to Gent"} icon="arrow_upward" showIcon showLabel={false} disabled={!text.trim() || !model} onClick={submit} className="message-field-send gent-send" />
            )}
          </Frame>
          )}
        </div>
      </InkPanel>
    </div>
  );
}

type Outcome = { kind: "done" | "stopped" | "error"; label: string };

/** How his last task ended, from the moment it ends until the chat is opened or a new task starts. */
function useOutcome(busy: boolean, status: string, chatOpen: boolean): Outcome | null {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // adjusted during render when the inputs change (no effect), in the same order the effects ran
  const [prev, setPrev] = useState({ busy, status, chatOpen });
  if (prev.busy !== busy || prev.status !== status || prev.chatOpen !== chatOpen) {
    setPrev({ busy, status, chatOpen });
    if (prev.busy !== busy || prev.status !== status) {
      if (prev.busy && !busy)
        setOutcome(status === "Stopped" ? { kind: "stopped", label: "Stopped" } : status === "Done" ? { kind: "done", label: "Report in" } : { kind: "error", label: status });
      if (busy) setOutcome(null);
    }
    if (prev.chatOpen !== chatOpen && chatOpen) setOutcome(null);
  }
  return outcome;
}

/** While he works: what he's doing now, in his own type, each move springing up into place
 * as the last one leaves. */
function NowLine({ status }: { status: string }) {
  return (
    // a long line ("Waiting on 1.1, 1.3, 1.4 and 1 more…") ends in an ellipsis; the whole of it is in the title
    <span className="gent-now" title={status} aria-hidden>
      <span className="gent-now-window">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={status}
            className="gent-now-line"
            initial={{ opacity: 0, y: "90%", rotate: -2 }}
            animate={{ opacity: 1, y: 0, rotate: 0, transition: spring.pin }}
            exit={{ opacity: 0, y: "-90%", transition: spring.lift }}
          >
            <span className="gent-now-text">{status}</span>
          </motion.span>
        </AnimatePresence>
      </span>
    </span>
  );
}

/** Spring the element's width from where it is to its natural width whenever `key` changes (its size mode, or
 * the status that sizes the pill): CSS can't animate to fit-content everywhere. Between changes the width is
 * left to CSS, so typing hugs at once. */
/** Magnetic pull: while `on`, a mouse within MAGNET_RANGE px of the element's edge tugs it toward the pointer (up to
 * MAGNET_PULL px), harder the closer it gets; it springs back when the pointer goes. Written as CSS custom properties
 * (--magnet-x/-y, read by GentDock.css), so React doesn't re-render per pointer move. Mice only; none with reduced motion. */
const MAGNET_RANGE = 120;
const MAGNET_PULL = 14;
const MAGNET_STRETCH = 0.12; // at most 12% longer along the pull

/** Returns whether the pointer is within the magnet's range (his lenses draw together to look at it). */
function useMagnet(ref: React.RefObject<HTMLElement | null>, on: boolean) {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || !on || reducedMotion() || !matchMedia("(pointer: fine)").matches) return;
    let frame = 0;
    let last: { x: number; y: number } | null = null;
    let looking = false;
    const look = (v: boolean) => v !== looking && setNear((looking = v));
    const apply = () => {
      frame = 0;
      if (!last) return;
      const r = el.getBoundingClientRect();
      // how far outside the box the pointer is (0 inside), and its offset from the centre
      const out = Math.hypot(Math.max(r.left - last.x, 0, last.x - r.right), Math.max(r.top - last.y, 0, last.y - r.bottom));
      const k = Math.max(0, 1 - out / MAGNET_RANGE);
      const dx = (last.x - (r.left + r.width / 2)) / (r.width / 2 + MAGNET_RANGE);
      const dy = (last.y - (r.top + r.height / 2)) / (r.height / 2 + MAGNET_RANGE);
      el.style.setProperty("--magnet-x", `${(dx * k * MAGNET_PULL).toFixed(1)}px`);
      el.style.setProperty("--magnet-y", `${(dy * k * MAGNET_PULL).toFixed(1)}px`);
      el.style.setProperty("--magnet-tilt", `${(dx * k * 12).toFixed(1)}deg`);
      // a slight stretch along the pull, as if the dock were drawn out toward the pointer
      el.style.setProperty("--magnet-sx", (1 + Math.abs(dx) * k * MAGNET_STRETCH).toFixed(3));
      // the dock is short, so its vertical pull needs a harder stretch to show
      el.style.setProperty("--magnet-sy", (1 + Math.min(1, Math.abs(dy) * 3) * k * MAGNET_STRETCH * 2).toFixed(3));
      // pinned at the side away from the pointer, so only the near side reaches; kept on leave so it springs back from there
      el.style.setProperty("--magnet-ox", `${(50 - Math.max(-1, Math.min(1, dx * 3)) * 50).toFixed(0)}%`);
      el.style.setProperty("--magnet-oy", `${(50 - Math.max(-1, Math.min(1, dy * 3)) * 50).toFixed(0)}%`);
      el.toggleAttribute("data-magnet", k > 0);
      look(k > 0);
    };
    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      last = { x: e.clientX, y: e.clientY };
      frame ||= requestAnimationFrame(apply);
    };
    const leave = () => {
      last = null;
      el.style.removeProperty("--magnet-x");
      el.style.removeProperty("--magnet-y");
      el.style.removeProperty("--magnet-tilt");
      el.style.removeProperty("--magnet-sx");
      el.style.removeProperty("--magnet-sy");
      el.removeAttribute("data-magnet");
      look(false);
    };
    window.addEventListener("pointermove", move, { passive: true });
    document.documentElement.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
      leave();
    };
  }, [ref, on]);
  return near;
}

/** `settle`: the same spring with no overshoot (back into the circle, which would otherwise dip narrower than Gent and
 * swell back, breaking the illusion of one shape) */
function useSpringWidth(ref: React.RefObject<HTMLElement | null>, key: string, settle = false) {
  const rest = useRef<number | null>(null);
  const running = useRef<AnimationPlaybackControls | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      if (!running.current) rest.current = el.offsetWidth;
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [ref]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = running.current ? el.offsetWidth : rest.current; // mid-spring: carry on from where it is
    running.current?.stop();
    running.current = null;
    el.style.width = "";
    const to = el.offsetWidth;
    rest.current = to;
    if (from === null || Math.abs(from - to) < 1 || reducedMotion()) return;
    el.style.width = `${from}px`;
    const spin = animate(el, { width: `${to}px` }, settle ? { ...spring.pin, bounce: 0 } : spring.pin);
    running.current = spin;
    void spin.then(() => {
      if (running.current !== spin) return;
      running.current = null;
      el.style.width = "";
    });
  }, [ref, key, settle]);
}

function Conversation({ turns, busy, open }: { turns: GentTurn[]; busy: boolean; open: boolean }) {
  const listRef = useRef<HTMLOListElement>(null);
  // follow new moves only while you're at the bottom: scrolled up to read, you stay where you are
  const stuck = useRef(true);
  const last = turns[turns.length - 1];
  const progress = last?.role === "gent" ? last.steps.length + (last.reply ? 1 : 0) : 0;
  useEffect(() => {
    if (stuck.current) listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [turns.length, progress]);
  useEffect(() => {
    if (!open) return;
    stuck.current = true;
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [open]);
  const onScroll = () => {
    const el = listRef.current;
    if (el) stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  return (
    <ol ref={listRef} className="gent-chat-history chat-history" aria-live="polite" aria-label="Conversation with Gent" onScroll={onScroll}>
      {turns.length === 0 && (
        <li className="gent-hint">
          <Text size="s" content="Give me a research task. I'll plan, follow tangents, and report back." />
        </li>
      )}
      {turns.map((t, i) =>
        t.role === "user" ? (
          <MessageBubble key={i} message={{ role: "user", content: t.text, seq: i, created_at: "" }} />
        ) : (
          <GentTurnRows key={i} turn={t} index={i} live={busy && i === turns.length - 1} />
        ),
      )}
    </ol>
  );
}

function GentTurnRows({ turn, index, live }: { turn: Extract<GentTurn, { role: "gent" }>; index: number; live: boolean }) {
  const showNudges = useGentStore((s) => s.showNudges);
  const steps = turn.steps.filter((step) => step.kind !== "nudge" || showNudges);
  const moves = steps.filter((step) => step.kind !== "note").length;
  return (
    <>
      {/* One flat log, his notes heading the moves they led to. While he works it's in view (the latest moves); once
       * he's done it folds into one line between your task and his answer: the answer is what you came for. */}
      {steps.length > 0 &&
        (live ? (
          <RunLog steps={steps} recent />
        ) : (
          <li className="gent-work">
            <details className="gent-work-box">
              <summary>
                <span className="gent-work-title">How I got there</span>
                <span className="gent-work-count">{`${moves} ${moves === 1 ? "move" : "moves"}`}</span>
                <Icon icon="expand_more" size="xs" className="gent-work-chevron" />
              </summary>
              <RunLog steps={steps} />
            </details>
          </li>
        ))}
      {turn.reply && <MessageBubble message={{ role: "assistant", content: turn.reply, seq: index, created_at: "" }} markdown={REPORT_MARKDOWN} />}
      {/* how the run ended, with the why beside it */}
      {turn.stopped && (
        <li className="gent-end">
          <span className="gent-end-label">Stopped</span>
        </li>
      )}
      {turn.error && (
        <li className="gent-end">
          <span className="gent-end-label">Couldn&apos;t finish</span>
          <Text role="alert" size="xs" className="gent-error" content={turn.error} />
        </li>
      )}
      {/* the pending row above says what he is doing; this says he is still at it, in the board's words */}
      {live && !turn.reply && <li><Loading label="On the case…" /></li>}
    </>
  );
}

/** A run's log, flat: each of his notes as a heading in his type, the moves after it hung off his margin.
 * `recent`: only the latest rows, the rest one click away (a run can reach hundreds of moves). */
function RunLog({ steps, recent = false }: { steps: GentStep[]; recent?: boolean }) {
  const [all, setAll] = useState(false);
  const hidden = recent && !all ? Math.max(0, steps.length - RECENT_MOVES) : 0;
  return (
    <>
      {hidden > 0 && (
        <Button hierarchy="tertiary" size="s" label={`Show ${hidden} earlier`} onClick={() => setAll(true)} className="gent-log-more" />
      )}
      <ol className="gent-log" aria-label="What Gent did">
        {steps.slice(hidden).map((step, i) =>
          step.kind === "note" ? (
            <li key={`note-${hidden + i}`} className="gent-log-note" title={step.text}>
              {step.text}
            </li>
          ) : (
            <Step key={step.kind === "tool" ? step.id : `${step.kind}-${hidden + i}`} step={step} />
          ),
        )}
      </ol>
    </>
  );
}

const RECENT_MOVES = 12;

/** A card in a row's words, by its exhibit number (1.2, 1.1.3, J1) or the name Gent gave it (horse-archer-tactics),
 * set apart, so a long log can be scanned for the cards. Name-shaped words that name no card stay plain. */
function marked(label: string): ReactNode {
  const handles = useGentStore.getState().handles;
  const parts = label.split(/(\bJ\d+\b|\b\d+(?:\.\d+)+\b|\b[a-z0-9]+(?:-[a-z0-9]+)*\b)/);
  if (parts.length === 1) return label;
  return parts.map((part, i) => (i % 2 && (EXHIBIT.test(part) || part in handles) ? <CardLink key={i} address={part} /> : part));
}

/** A card as a link to it on the map, in his blue: by exhibit number, or by Gent's name for it (shown as the card's
 * title); one with no card stays plain. */
function CardLink({ address }: { address: string }) {
  const handle = useGentStore((s) => s.handles[address]);
  const id = useTreeStore((s) => (handle ? (s.nodesById[handle] ? handle : undefined) : cardAt(selectExhibits(s), address)));
  const title = useTreeStore((s) => (handle ? s.nodesById[handle]?.title : undefined));
  if (!id) return <b className="gent-addr">{address}</b>;
  return (
    <button
      type="button"
      className="gent-addr gent-card-link"
      title={`Open ${address}`}
      onClick={(e) => {
        e.preventDefault(); // inside a row's summary: open the card, not the row
        e.stopPropagation();
        useTreeStore.getState().setActive(id);
      }}
    >
      {title ?? address}
    </button>
  );
}

const EXHIBIT = /^(J\d+|\d+(\.\d+)+)$/;

/** His report: a card's address in bold, or the name he gave it in backticks, is a link to it, like his log's. */
const REPORT_MARKDOWN = {
  strong: ({ children }: { children?: ReactNode }) =>
    typeof children === "string" && EXHIBIT.test(children) ? <CardLink address={children} /> : <strong>{children}</strong>,
  code: ({ children }: { children?: ReactNode }) =>
    typeof children === "string" && children in useGentStore.getState().handles ? <CardLink address={children} /> : <code>{children}</code>,
};

const THINK_LABEL = { quick: "Quickly thought", deep: "Thought deeply" } as const;

/** What each nudge (app/agent/nudges.py) did, in the work log's words. */
const NUDGE_LABEL: Record<string, string> = {
  check_in: "Reminded to update his Field Notes",
  depth: "Told how deep the research has gone",
  still_asking: "Told answers are still coming",
  open_notes: "Told tasks are still open",
  too_long: "Told his reply was too long",
  same_card: "Reminded that follow-ups belong in tangents",
  crowded: "Told a card has too many tangents",
  back_up: "Told to dig deeper, not split the question again",
};

/** One row of the work log, with its tool's icon; opening it shows the note in full, the reasoning, or the
 * tool's input and output. */
function Step({ step }: { step: GentStep }) {
  const exhibits = useTreeStore(useShallow((s) => selectExhibits(s)));
  const here = useGentStore((s) => s.cwd?.address ?? "the case");
  let label: string;
  let body: ReactNode;
  // a card's answer is what he sent for: it arrives as a scrap of the card's paper, its first lines in view
  if (step.kind === "answer" && !step.error && step.preview) return <AnswerSlip address={step.address} text={step.preview} />;
  if (step.kind === "question") return <QuestionRow step={step} asker={exhibits[step.id]} branch={exhibits[step.branch]} />;
  const pending = step.kind === "tool" && step.ok === undefined && !step.unfinished;
  const failed = (step.kind === "tool" && step.ok === false) || (step.kind === "answer" && Boolean(step.error));
  if (step.kind === "nudge") {
    label = NUDGE_LABEL[step.name] ?? "Nudged";
    body = <Text size="xs" className="tool-row-body" content={step.text} />;
  } else if (step.kind === "answer") {
    label = step.error ? `${step.address} couldn't answer` : `${step.address} answered`;
    body = <Text size="xs" className="tool-row-body" content={step.error ?? step.preview ?? ""} />;
  } else if (step.kind === "note") {
    label = step.text;
    body = <Text size="xs" className="tool-row-body" content={step.text} />;
  } else if (step.name === "think") {
    label = THINK_LABEL[step.depth ?? "quick"];
    body = <Text size="xs" className="tool-row-body" content={step.reasoning || (pending ? "Thinking…" : "Reasoning hidden by this model.")} />;
  } else {
    // running, the row says what he's doing in the pill's words, lower-case like the brief it becomes; cut off by
    // the run ending, it says so, without the "…"
    const now = doing(step.name, step.args ?? {}, here).replace(/^./, (c) => c.toLowerCase());
    label = pending ? now : step.unfinished ? `didn't finish: ${now.replace(/…$/, "")}` : (step.brief ?? step.name);
    body = step.steps ? (
      <ol className="tool-row-substeps" aria-label={`What ${step.name} did`}>
        {step.steps.map((sub, i) => (
          <li key={i} data-failed={sub.ok ? undefined : true}>
            <Icon icon={toolIcon(sub.name)} size="xs" /> {sub.brief}
          </li>
        ))}
      </ol>
    ) : (
      <pre>{JSON.stringify({ [step.name]: step.args, result: step.result }, null, 2)}</pre>
    );
  }
  return (
    <ToolRow
      icon={stepIcon(step)}
      label={marked(label)}
      kind={step.kind === "tool" && step.unfinished ? "unfinished" : step.kind === "tool" && step.name === "think" ? "think" : step.kind}
      failed={failed}
      pending={pending}
    >
      {body}
    </ToolRow>
  );
}

/** A card's answer in his log: the card's paper, who sent it, and its first two lines; opening it shows the rest. */
function AnswerSlip({ address, text }: { address: string; text: string }) {
  return (
    <Panel as="li" stock="card" edge="torn" elevation="floating" className="gent-answer">
      <details>
        <summary>
          <span className="gent-answer-from">
            <CardLink address={address} /> answered
          </span>
          <span className="gent-answer-text">{text}</span>
        </summary>
      </details>
    </Panel>
  );
}

/** A question card answered, in his log: the question in view, and the pick as whose choice it was (yours on your
 * paper with your red margin, his in his ink), then the branch it opened. */
function QuestionRow({ step, asker, branch }: { step: Extract<GentStep, { kind: "question" }>; asker?: string; branch?: string }) {
  const answer = Array.isArray(step.answer) ? step.answer.join(", ") : step.answer;
  return (
    <li className="gent-qa" data-by={step.by}>
      <p className="gent-qa-q">
        {asker ? <CardLink address={asker} /> : "A card"} asked: {step.question}
      </p>
      <p className="gent-qa-a">
        {step.by === "gent" ? "Gent picked" : "You picked"} <span className="gent-qa-pick">{answer}</span> → {branch ? <CardLink address={branch} /> : "a new tangent"}
      </p>
    </li>
  );
}
