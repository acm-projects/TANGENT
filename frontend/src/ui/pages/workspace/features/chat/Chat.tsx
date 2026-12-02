"use client";

import { Activity, type CSSProperties, Fragment, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useChatLayout } from "@/store/chatLayout";
import { useTreeStore } from "@/store/treeStore";
import { useUploadsStore, withUploads } from "@/store/uploadsStore";
import { Button, Frame, Icon, Loading, Panel, Text } from "@/ui/library";
import { UNTITLED, UNTITLED_MERGE } from "../mindmap/toFlow";
import { useSearchHighlight } from "./searchHighlight";
import { MergeChoices, MergeStack, mergeKey } from "./components/MergeStack";
import { VerdictCard } from "../debate/components/VerdictCard";
import { EnterCourtButton } from "../debate/components/EnterCourtButton";
import { selectCardInCourt } from "@/store/debateStore";
import { BranchDivider } from "./components/BranchDivider";
import { MessageBubble, replyText } from "./components/MessageBubble";
import { MessageField } from "./components/MessageField";
import { QuestionRecord } from "./components/QuestionRecord";
import { QuestionPrompt } from "../mindmap/components/QuestionPrompt";
import { type HistoryItem, useChat, useThread } from "./useChat";
import { prefetchMarkdown } from "./markdown";
import "./Chat.css";

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/* The chat panel (Figma "Chat", 24:531, and "Chat History", 160:7205).
 *
 * Two layouts, both owned here:
 *   docked     the default: floats over the right half of the map; its left
 *              edge drags to resize (pointer, or arrow keys when focused).
 *   expanded   full screen (the top-left button)
 * It is never closed, only collapsed (the header's last button) to a tab on the board's right edge, which opens it
 * again; picking a card opens it too. With no card picked it says how to start. Esc or a click on the board puts the
 * card back (the sheet stays, saying how to pick another).
 *
 * Only the history scrolls (.chat-scroll); the error, token usage and the
 * message box sit fixed below it, the box a ruled line on the sheet.
 */


/** Narrowest the docked sheet drags to, and how far an arrow key moves it (px). */
const MIN_WIDTH = 360;
/** The toolbar column a dragged sheet leaves clear, px: Chat.css --toolbar-room (5rem + space-2) at the 16px root. */
const TOOLBAR_ROOM = 88;
const KEY_STEP = 32;
type ChatProps = { className?: string };

/** A debate card's way back to court is only wanted while its part of the thread is what you're reading: once that
 * part's end has scrolled up past the top 40% of the sheet (you're on the cards below it), its bar rises away. Set
 * on the bar itself on scroll and on resize, so the list doesn't re-render as you scroll. */
function useCourtBarsAway(scroller: HTMLElement | null) {
  useEffect(() => {
    if (!scroller) return;
    const update = () => {
      const line = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.4;
      for (const bar of scroller.querySelectorAll<HTMLElement>(".chat-court-bar")) {
        const part = bar.nextElementSibling;
        bar.toggleAttribute("data-away", !!part && part.getBoundingClientRect().bottom < line);
      }
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    const sizes = new ResizeObserver(update);
    if (scroller.firstElementChild) sizes.observe(scroller.firstElementChild);
    return () => {
      scroller.removeEventListener("scroll", update);
      sizes.disconnect();
    };
  }, [scroller]);
}

type HistoryListProps = {
  items: HistoryItem[];
  activeNodeId: string | null;
  /** a reply is arriving on the picked card (a boolean, not the text: the list mustn't re-render per token) */
  streaming: boolean;
  canRetry: boolean;
  branch: (nodeId: string, seq: number) => void;
  retry: () => Promise<void>;
  edit: (nodeId: string, seq: number, content: string) => Promise<boolean>;
};

/** The card whose part of the thread is under the pointer, for the map to hold up (chatLayout.reading). A part starts
 * at its [data-section] (a branch divider, or the top of a list for its first card): the last start above the pointer
 * is the one it's in. Read again on scroll, since the words move under a still pointer. */
function useReadingCard(scroller: HTMLElement | null, activeNodeId: string | null) {
  useEffect(() => {
    if (!scroller || !activeNodeId) return;
    const { setReading } = useChatLayout.getState();
    let y: number | null = null;
    const update = () => {
      const list = scroller.querySelector<HTMLElement>(`.chat-history[data-card="${CSS.escape(activeNodeId)}"]`);
      if (y === null || !list) return setReading(null);
      let at = list.dataset.section ?? null;
      for (const start of list.querySelectorAll<HTMLElement>("[data-section]")) {
        if (start.getBoundingClientRect().top <= y) at = start.dataset.section ?? at;
      }
      setReading(at);
    };
    const move = (e: PointerEvent) => {
      y = e.clientY;
      update();
    };
    const leave = () => {
      y = null;
      setReading(null);
    };
    scroller.addEventListener("pointermove", move, { passive: true });
    scroller.addEventListener("pointerleave", leave);
    scroller.addEventListener("scroll", update, { passive: true });
    return () => {
      scroller.removeEventListener("pointermove", move);
      scroller.removeEventListener("pointerleave", leave);
      scroller.removeEventListener("scroll", update);
      setReading(null);
    };
  }, [scroller, activeNodeId]);
}

/** where a list's first card's part begins: the list itself marks it (it has no divider above it) */
function sectionStart(items: HistoryItem[]): string | undefined {
  const first = items[0];
  return first?.kind === "node" ? first.node.id : undefined;
}

/** sent on the scroller to let go of the bottom (searchHighlight.ts, jumping to a hit) */
export const UNPIN = "chat-unpin";

/** messages of the picked card mounted at once: about what fits in view at the bottom */
const EAGER = 4;

/** A message mounted only once it comes within a screen of view (and kept mounted after): a long thread opens without
 * building every message above the fold. Until then its plain text stands in, faded, at about its height, so the
 * scrollbar is near right and a quick scroll still shows words. An open search mounts them all, so its marks reach
 * every message. */
function Lazy({ eager, text, children }: { eager: boolean; text: string; children: ReactNode }) {
  const searching = useTreeStore((s) => Boolean(s.search?.query.trim()));
  const [near, setNear] = useState(eager);
  if ((eager || searching) && !near) setNear(true);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const seen = new IntersectionObserver(([entry]) => entry?.isIntersecting && setNear(true), {
      root: el.closest(".chat-scroll"),
      rootMargin: "100% 0px",
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [near]);
  if (near) return children;
  return (
    <li ref={ref} className="message message-lazy">
      <p className="message-markdown-pending">{text}</p>
    </li>
  );
}

function HistoryList({ items, activeNodeId, streaming, canRetry, branch, retry, edit }: HistoryListProps) {
  const activeInCourt = useTreeStore(selectCardInCourt(activeNodeId));
  const uploads = useUploadsStore((s) => s.byNode);
  return (
    <>
      {items.map((item, i) => {
        if (item.kind === "merge") {
          return (
            <MergeStack
              key={mergeKey(item)}
              merge={item}
              render={(inner) => (
                <HistoryList items={inner} activeNodeId={activeNodeId} streaming={streaming} canRetry={canRetry} branch={branch} retry={retry} edit={edit} />
              )}
            />
          );
        }

        const isActive = item.node.id === activeNodeId;
        const section = (
          <>
            {/* the selected debate card's verdict, above its chat (not on cards further up the thread) */}
            {item.node.node_type === "debate" && isActive && (
              <Frame as="li">
                {activeInCourt ? (
                  <Text hierarchy="tertiary" size="s" className="chat-hint" content="Court is in session. The verdict lands here." />
                ) : (
                  <VerdictCard nodeId={item.node.id} />
                )}
              </Frame>
            )}
            {/* a question card: what was asked, and the answer that led on down this thread */}
            {item.node.node_type === "question" && item.node.question && (
              // opened, it's answered here (each answer opens a branch); further up the thread, a record of it
              isActive ? (
                <Frame as="li" className="chat-question">
                  <Panel stock="slip" elevation="floating" className="chat-question-slip">
                    <QuestionPrompt node={item.node} />
                  </Panel>
                </Frame>
              ) : (
                <QuestionRecord node={item.node} next={nextNodeId(items, i)} />
              )
            )}
            {item.messages === undefined && (
              <Frame as="li">
                <Loading />
              </Frame>
            )}
            {item.messages && withUploads(item.messages, uploads[item.node.id] ?? []).map((message, j, all) => (
              // the picked card's last few messages (at the bottom, in view) mount at once; the rest when scrolled near
              <Lazy key={`${item.node.id}-${message.seq}-${message.role}`} eager={isActive && j >= all.length - EAGER} text={message.content}>
                <MessageBubble
                  message={message}
                  nodeId={item.node.id}
                  projectId={item.node.project_id}
                  // a node can't be cut while its reply is still arriving
                  onBranch={streaming && isActive ? undefined : branch}
                  // only the newest reply on the card being written on can be asked again
                  onRetry={canRetry && isActive && j === all.length - 1 ? retry : undefined}
                  // any question but the case's very first can be reworded onto a new branch (not mid-reply)
                  onEdit={!streaming && (item.node.parent_id || j > 0) ? edit : undefined}
                  // the picked card's newest reply is saved, parsed, among the last few cards opened
                  keepFor={isActive && j === all.length - 1 && message.role === "assistant" ? item.node.id : undefined}
                />
              </Lazy>
            ))}
          </>
        );
        return (
          <Fragment key={item.node.id}>
            {i > 0 && (
              <Frame as="li" data-section={item.node.id}>
                <BranchDivider exhibit={item.exhibit} title={item.node.title} />
              </Frame>
            )}
            {item.node.node_type === "debate" ? (
              // a debate card's part of the thread, held together so its way back to court sticks to the top of the
              // sheet while you read it, and lets go where the next card's part begins
              <Frame as="li" gap="0" className="chat-debate-section">
                <EnterCourtButton nodeId={item.node.id} className="chat-court-bar" />
                <Frame as="ol" gap="2" className="chat-debate-thread">
                  {section}
                </Frame>
              </Frame>
            ) : (
              section
            )}
          </Fragment>
        );
      })}
    </>
  );
}

export function Chat({ className }: ChatProps) {
  const chat = useChat();
  const { layout, setLayout, collapsed, setCollapsed } = useChatLayout();
  // a question card answered on the map continues its research through this chat's send
  const continueIn = useRef(chat.continueIn);
  useEffect(() => {
    continueIn.current = chat.continueIn;
  });
  useEffect(() => useChatLayout.setState({ continueIn: (nodeId, prompt) => continueIn.current(nodeId, prompt) }), []);

  // "Show earlier" above a compact card's summary, for the card it was pressed on (picking another folds them again)
  const [earlierFor, setEarlierFor] = useState<string | null>(null);
  const recent = useRecentCards(chat.activeNodeId);

  // null until the user drags: the CSS default width applies.
  const [width, setWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const sheetRef = useRef<HTMLElement>(null);

  // The sheet sits on the right, so its width is how far the left edge is from its right edge.
  // The widest it may go: the toolbar column stays visible, as in full screen.
  const maxWidth = () => window.innerWidth - TOOLBAR_ROOM;
  const resizeTo = (px: number) => setWidth(Math.round(Math.min(Math.max(px, MIN_WIDTH), maxWidth())));
  // the handle's current value and range, for assistive tech: measured, since the default width is CSS
  const [measured, setMeasured] = useState<{ now: number; max: number } | null>(null);
  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setMeasured({ now: Math.round(el.offsetWidth), max: Math.round(maxWidth()) }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const currentWidth = () => sheetRef.current?.getBoundingClientRect().width ?? MIN_WIDTH;
  // the cards above the picked one on its thread, for the breadcrumb
  const path = chat.history.flatMap((item) => (item.kind === "node" && item.node.id !== chat.activeNodeId ? [item.node.title ?? untitled(item.node)] : []));
  const classes = ["chat", className].filter(Boolean).join(" ");

  // Keep the newest message in view as history loads and tokens stream in.
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeNode = chat.activeNode;
  const loaded = chat.loadedMessageCount;
  // Pinned to the bottom once per card (and on going full screen, and when a reply starts), before the first paint;
  // from then on the observer below follows the thread as it grows (ancestors' histories loading, messages mounting
  // and formatting, a reply's tokens) for as long as the reader stays at the bottom.
  // (and once more when the history appears, since the observer watches the list, which replaces the empty state)
  const scrollKey = `${layout}:${chat.activeNodeId}:${chat.streaming !== null}:${chat.history.length > 0}`;
  // which page of each merge's stack is in front
  const [fronts, setFronts] = useState<Record<string, number>>({});
  const choices = useMemo(
    () => ({ front: (key: string) => fronts[key] ?? 0, choose: (key: string, lane: number) => setFronts((f) => ({ ...f, [key]: lane })) }),
    [fronts],
  );
  // an open search marks its words in the thread too, and brings the picked card's first one into view
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  useSearchHighlight(scroller, chat.activeNodeId, `${chat.activeNodeId}:${loaded}:${JSON.stringify(fronts)}`);
  useCourtBarsAway(scroller);
  useReadingCard(scroller, chat.activeNodeId);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    // Messages settle to their real height after this (placeholders mounting, replies formatting, maths and fonts
    // loading), so stay pinned to the bottom as the list grows, until the reader scrolls up. Only the reader unpins
    // it, by wheel, touch, keys, the scrollbar or a search jump: reading "above the bottom" off a scroll event let
    // go too, since the event for the pin's own jump arrives after the messages above have grown.
    let pinned = true;
    const unpin = () => (pinned = false);
    const onWheel = (e: Event) => (e as WheelEvent).deltaY < 0 && unpin();
    const onKey = (e: Event) => ["ArrowUp", "PageUp", "Home"].includes((e as KeyboardEvent).key) && unpin();
    const onPointer = (e: Event) => e.target === el && unpin(); // on the scroller itself: its scrollbar
    // back at the bottom, it pins again
    const onScroll = () => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 8) pinned = true;
    };
    // the picked card's list (the other recent cards' are in the scroller too, hidden)
    const list = el.querySelector(`:scope > [data-card="${CSS.escape(chat.activeNodeId ?? "")}"]`) ?? el.firstElementChild;
    const grow = new ResizeObserver(() => {
      if (pinned) el.scrollTop = el.scrollHeight;
    });
    if (list) grow.observe(list);
    const listeners: [string, (e: Event) => void][] = [
      ["scroll", onScroll],
      ["wheel", onWheel],
      ["touchmove", unpin],
      ["keydown", onKey],
      ["pointerdown", onPointer],
      [UNPIN, unpin],
    ];
    for (const [type, fn] of listeners) el.addEventListener(type, fn, { passive: true });
    return () => {
      grow.disconnect();
      for (const [type, fn] of listeners) el.removeEventListener(type, fn);
    };
  }, [scrollKey, chat.activeNodeId]);

  // Leaving the card leaves full screen too (Esc, ×): a full-screen sheet with nothing on it would be a dead end.
  useEffect(() => {
    if (!activeNode && layout === "expanded") setLayout("docked");
  }, [activeNode, layout, setLayout]);

  // picking a card opens a collapsed sheet: you asked to read it
  const activeId = chat.activeNodeId;
  useEffect(() => {
    if (activeId) setCollapsed(false);
  }, [activeId, setCollapsed]);
  const collapse = () => {
    setLayout("docked");
    setCollapsed(true);
  };

  return (
    <Panel
      as="aside"
      ref={sheetRef}
      className={classes}
      data-layout={layout}
      data-collapsed={collapsed || undefined}
      data-resizing={resizing || undefined}
      style={layout === "docked" && width ? ({ "--chat-width": `${width}px` } as CSSProperties) : undefined}
      aria-label="Chat"
      material="paper"
      edge="torn"
      elevation="floating"
    >
      {/* collapsed: a tab on the board's edge that opens the sheet again (the sheet stays mounted, so a draft survives) */}
      {collapsed && (
        <button type="button" className="chat-tab" aria-label="Open the chat" title="Open the chat" onClick={() => setCollapsed(false)}>
          <Icon icon="chevron_left" size="m" />
          <Text as="span" face="stamp" size="xxs" className="chat-tab-label" content={activeNode ? `Case notes · ${chat.activeExhibit}` : "Case notes"} />
        </button>
      )}
      {layout === "docked" && !collapsed && (
        <Frame
          gap="0"
          className="chat-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize chat"
          aria-valuemin={MIN_WIDTH}
          aria-valuenow={measured?.now}
          aria-valuemax={measured?.max}
          tabIndex={0}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setResizing(true);
          }}
          onPointerMove={(e) => {
            const right = sheetRef.current?.getBoundingClientRect().right;
            if (resizing && right !== undefined) resizeTo(right - e.clientX);
          }}
          onPointerUp={() => setResizing(false)}
          onPointerCancel={() => setResizing(false)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") resizeTo(currentWidth() + KEY_STEP);
            if (e.key === "ArrowRight") resizeTo(currentWidth() - KEY_STEP);
          }}
        />
      )}
      <MergeChoices value={choices}>
      <Frame gap="2" className="chat-inner" inert={collapsed}>
        <Frame as="header" direction="row" justify="between" align="center" className="chat-head">
          <Button
            hierarchy="tertiary"
            size="l"
            label={layout === "expanded" ? "Exit full screen" : "Full screen"}
            icon={layout === "expanded" ? "fullscreen_exit" : "fullscreen"}
            showIcon
            showLabel={false}
            disabled={!activeNode}
            onClick={() => setLayout(layout === "expanded" ? "docked" : "expanded")}
            className="chat-fold-button"
          />
          {!activeNode && <Text as="span" face="stamp" size="xxs" className="chat-title-kicker" content="Case notes" />}
          {activeNode && (
            // keyed, so picking another card swaps the heading in
            <Text
              key={activeNode.id}
              as="span"
              face="stamp"
              size="xxs"
              className="chat-title-kicker"
              content={`Case notes · ${(activeNode.merge_source_ids?.length ?? 0) > 0 ? "Merge" : "Card"} ${chat.activeExhibit}`}
            />
          )}
          {/* Fold the sheet to its tab on the board's edge; the card stays picked */}
          <Button
            hierarchy="tertiary"
            size="l"
            label="Collapse chat"
            icon="chevron_right"
            showIcon
            showLabel={false}
            onClick={collapse}
          />
        </Frame>

        {activeNode && (
          <Frame key={activeNode.id} gap="1" className="chat-title">
            <Text as="h2" size="xl" hierarchy="primary" className="chat-title-name" content={activeNode.title ?? untitled(activeNode)} />
            {path.length > 0 && <Text as="span" size="s" hierarchy="tertiary" face="heading" className="chat-path" content={`In: ${path.join(" › ")}`} />}
          </Frame>
        )}

        <Frame
          ref={(el: HTMLDivElement | null) => {
            scrollRef.current = el;
            setScroller(el);
          }}
          gap="0"
          className="chat-scroll"
        >

          {!activeNode && (
            // no card picked: how to start
            <Frame justify="center" align="center" gap="3" className="chat-empty chat-start">
              <Icon icon="touch_app" size="xl" className="chat-start-icon" />
              <Text as="h2" face="heading" size="l" hierarchy="primary" content="Pick a card" />
            </Frame>
          )}
          {/* the picked card's thread, and the other recent cards' threads prerendered out of sight: switching to one
              shows it at once */}
          {recent.map((id) => (
            <RecentThread
              key={id}
              nodeId={id}
              active={id === chat.activeNodeId}
              chat={chat}
              showEarlier={earlierFor === id}
              setEarlierFor={setEarlierFor}
            />
          ))}
        </Frame>

        {chat.error && <Text role="alert" size="s" className="chat-error" content={chat.error} />}

        {/* how full the model's context is: a hairline over the field, numbers on hover */}
        {activeNode && chat.contextLength !== null && (
          <ContextBar used={chat.usage?.total_tokens ?? chat.branchTokens} of={chat.contextLength} />
        )}

        <MessageField
          blocker={chat.blocker}
          branching={chat.branchesOnSend}
          onStop={chat.stop}
          models={chat.models}
          selectedModel={chat.selectedModel}
          modelLocked={chat.modelLocked}
          modelsLoading={chat.modelsLoading}
          onModelChange={chat.setSelectedModel}
          onSend={chat.send}
          about={activeNode?.title}
          // hidden, not unmounted, with no card picked: a half-written draft survives deselecting
          className={chat.blocker === "no-selection" ? "chat-field chat-field-idle" : "chat-field"}
        />
      </Frame>
      </MergeChoices>
    </Panel>
  );
}

/* ── the recent cards, prerendered ───────────────────────────────────────────────────────────── */

const RECENT = 4;

/** The last RECENT cards visited, the picked one first; kept in the browser per case, so after a reload they're
 * prerendered again from the first pick. Only cards still on the board. */
function useRecentCards(active: string | null): string[] {
  const projectId = useTreeStore((s) => s.project?.id ?? "");
  const nodesById = useTreeStore((s) => s.nodesById);
  const key = `tangent.recent-cards:${projectId}`;
  const [recent, setRecent] = useState<string[]>([]);
  if (active && recent[0] !== active) {
    // the first pick picks up the list saved last time (read here, not on mount: the server has no storage)
    let before = recent;
    if (!recent.length) {
      try {
        before = JSON.parse(localStorage.getItem(key) ?? "[]") as string[];
      } catch {
        before = [];
      }
    }
    setRecent([active, ...before.filter((id) => id !== active)].slice(0, RECENT));
  }
  useEffect(() => {
    if (!projectId || !recent.length) return;
    try {
      localStorage.setItem(key, JSON.stringify(recent));
    } catch {
      // storage full or blocked: the list lasts this visit
    }
  }, [key, projectId, recent]);
  return recent.filter((id) => id in nodesById);
}

type ChatState = ReturnType<typeof useChat>;

/** One recent card's thread. Its history and its fetches live out here, outside the Activity, so they happen while
 * it's hidden (a hidden Activity runs no effects); so does parsing its newest replies ahead, behind what's on screen. */
function RecentThread({ nodeId, active, chat, showEarlier, setEarlierFor }: {
  nodeId: string;
  active: boolean;
  chat: ChatState;
  showEarlier: boolean;
  setEarlierFor: (id: string | null) => void;
}) {
  const { history, foldedCount } = useThread(nodeId);
  const own = history.findLast((item) => item.kind === "node" && item.node.id === nodeId);
  const newest = own?.kind === "node" ? own.messages : undefined;
  const ahead = (newest ?? []).slice(-EAGER).filter((m) => m.role === "assistant" && !m.compact).map(replyText).join("\u0000");
  useEffect(() => {
    if (ahead) prefetchMarkdown(ahead.split("\u0000"));
  }, [ahead]);
  const folded = showEarlier ? 0 : foldedCount;
  const streaming = active && chat.streaming !== null;
  return (
    <Activity mode={active ? "visible" : "hidden"}>
      {history.length === 0 ? (
        // a card with nothing on it yet: say so quietly, and point at the field below
        <Frame justify="center" align="center" gap="1" className="chat-empty" data-card={nodeId}>
          <Text hierarchy="tertiary" content="Nothing here yet." />
        </Frame>
      ) : (
        <Frame as="ol" gap="2" className="chat-history" data-card={nodeId} data-section={sectionStart(folded ? history.slice(folded) : history)} aria-live="polite" aria-busy={streaming} aria-label="Conversation">
          {foldedCount > 0 && (
            <Frame as="li" align="center" className="chat-earlier">
              {folded > 0 ? (
                <Button
                  hierarchy="tertiary"
                  size="s"
                  icon="unfold_more"
                  showIcon
                  label={`Show earlier · ${folded} card${folded === 1 ? "" : "s"}`}
                  onClick={() => setEarlierFor(nodeId)}
                />
              ) : (
                <Button
                  hierarchy="tertiary"
                  size="s"
                  icon="unfold_less"
                  showIcon
                  label={`Hide earlier · ${foldedCount} card${foldedCount === 1 ? "" : "s"}`}
                  onClick={() => setEarlierFor(null)}
                />
              )}
            </Frame>
          )}
          <HistoryList
            items={folded ? history.slice(folded) : history}
            activeNodeId={nodeId}
            streaming={streaming}
            canRetry={active && chat.canRetry}
            branch={chat.branch}
            retry={chat.retry}
            edit={chat.edit}
          />
          {streaming && (
            <MessageBubble
              streaming
              message={{
                role: "assistant",
                content: chat.streaming!,
                seq: -1,
                created_at: "",
                tools: chat.streamWork?.tools,
                reasoning: chat.streamWork?.reasoning,
              }}
            />
          )}
        </Frame>
      )}
    </Activity>
  );
}

/** The card right after `i` in the thread, if the next item is a card (not a merge). */
function nextNodeId(items: HistoryItem[], i: number): string | undefined {
  const n = items[i + 1];
  return n?.kind === "node" ? n.node.id : undefined;
}

/** A card with no title yet goes by the name the map gives it (toFlow), so the sheet and the board agree. */
const untitled = (node: { merge_source_ids?: string[] }) => ((node.merge_source_ids?.length ?? 0) > 0 ? UNTITLED_MERGE : UNTITLED);

/** How full the model's context is for this thread: a hairline that stays out of the way, red once it's past 75%.
 * The numbers are its tooltip and its meter value for assistive tech. */
function ContextBar({ used, of }: { used: number; of: number }) {
  const share = Math.min(1, used / of);
  const text = `Context ${Math.round(share * 100)}% used · ${compact.format(used)} of ${compact.format(of)} tokens`;
  return (
    <Frame
      gap="0"
      className="chat-context"
      role="meter"
      aria-label="Context used"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share * 100)}
      aria-valuetext={text}
      title={text}
      data-filling={share >= 0.75 || undefined}
      style={{ "--context-fill": `${share * 100}%` } as CSSProperties}
    />
  );
}
