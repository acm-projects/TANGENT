"use client";

import { useEffect } from "react";
import {
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type AnimationPlaybackControlsWithThen,
  type MotionValue,
  type Transition,
} from "motion/react";
import { spring } from "@/ui/library/tokens/motion";
import type { GentAvatarState } from "./avatarState";

/* Gent himself: two lenses joined by a line, two nodes connecting, drawn in currentColor (--avatar-ink).
 *
 * One rig for every state. The right lens sits at (cx, cy) and is the pivot; the left lens hangs off it at distance
 * d along angle phi (pi/2 lays it flat to the left, 0 hangs it straight down, pi stands it on top). rs and ls scale
 * the lenses (0 is gone), lo fades the left lens and the line, spin turns the whole pair about the centre, and the
 * clock hands show while waiting. A state is a pose of the rig, sprung into, then a script played from it. */

type GentAvatarProps = { state: GentAvatarState; size?: number; className?: string };

const KEYS = ["cx", "cy", "phi", "d", "rs", "ls", "lo", "spin", "hands", "minute"] as const;
type Key = (typeof KEYS)[number];
type Rig = Record<Key, MotionValue<number>>;
type Pose = Partial<Record<Key, number>>;

const PI = Math.PI;
const R = 6.5; // lens radius; with its 3-wide stroke the outer edge is 8, so lenses touch at d = 16
const REST = { cx: 44, cy: 32, phi: PI / 2, d: 24, rs: 1, ls: 1, lo: 1, hands: 0 };
/** How far a lens's outer edge is from its centre at scale s (the stroke thins as it shrinks to a dot). */
const edge = (s: number) => Math.max(s, 0) * R + 1.5 * Math.min(Math.max(s, 0), 1);

// ease-out leaving a hit and ease-in arriving at one, with equal slopes where they meet: the lens that lands
// stops dead and the other leaves at its speed, as in an elastic collision of equal masses
const OUT = [0.33, 1, 0.68, 1] as const;
const IN = [0.32, 0, 0.67, 0] as const;
const SWAY = [0.37, 0, 0.63, 1] as const;
const BOUNCY: Transition = { type: "spring", visualDuration: 0.5, bounce: 0.45 };
const SNAP: Transition = { type: "spring", visualDuration: 0.35, bounce: 0.4 };
// anticipation: before a lens launches it swells, gathering energy, and lets it go as it flies
const CHARGE = 1.2;
const WIND: Transition = { duration: 0.18, ease: "easeIn" };
const RELEASE: Transition = { duration: 0.35, ease: OUT };
const STEP: Transition = { type: "spring", visualDuration: 0.55, bounce: 0.3 };

/** A script step: a pause in ms, or values to animate together (each with its own transition; a function is
 * relative to where the value is now). */
type Value = number | number[] | ((now: number) => number);
type Step = number | Array<[Key, Value, Transition]>;
type Script = { pose?: Pose; steps: Step[]; repeat?: boolean };

const SCRIPTS: Record<GentAvatarState, Script> = {
  idle: { steps: [] },
  // the lenses knock each other back and forth on the line, a spring: at each touch the lens about to go swells
  // with the energy it's taking in, then R runs out and back while L waits, then L does. 1.3 s round:
  // R charges 0-.15 s, flies .15-.4, returns .4-.65; L charges .65-.8, flies .8-1.05, returns 1.05-1.3
  thinking: {
    pose: { cx: 40, d: 16 },
    steps: [[
      ["cx", [40, 40, 50.5, 40, 40], { duration: 1.3, times: [0, 0.115, 0.308, 0.5, 1], ease: ["linear", OUT, IN, "linear"], repeat: Infinity }],
      ["d", [16, 16, 26.5, 16, 16, 26.5, 16], { duration: 1.3, times: [0, 0.115, 0.308, 0.5, 0.615, 0.808, 1], ease: ["linear", OUT, IN, "linear", OUT, IN], repeat: Infinity }],
      ["rs", [1, CHARGE, 1, 1], { duration: 1.3, times: [0, 0.115, 0.308, 1], ease: ["easeIn", OUT, "linear"], repeat: Infinity }],
      ["ls", [1, 1, CHARGE, 1, 1], { duration: 1.3, times: [0, 0.5, 0.615, 0.808, 1], ease: ["linear", "easeIn", OUT, "linear"], repeat: Infinity }],
    ]],
  },
  // a grandfather clock: the right lens is the face, the left the pendulum, one swing a second, the minute hand
  // ticking at each end of it
  waiting: {
    pose: { cx: 32, cy: 19, phi: -0.4, d: 28, hands: 1 },
    steps: [[
      ["phi", [-0.4, 0.4], { duration: 1, ease: SWAY, repeat: Infinity, repeatType: "reverse" }],
      ["minute", [0, 2 * PI], { duration: 12, ease: (t) => Math.floor(t * 12) / 12, repeat: Infinity }],
    ]],
  },
  // a magnifying glass: the left lens grows into the glass, the line is its handle, and it sweeps
  searching: {
    pose: { cx: 46, cy: 46, phi: 0.75 * PI, d: 25, rs: 0, ls: 1.3 },
    steps: [[
      ["phi", [0.75 * PI, 0.62 * PI, 0.88 * PI, 0.75 * PI], { duration: 1.8, ease: "easeInOut", repeat: Infinity }],
      ["d", [25, 22, 25], { duration: 0.9, ease: "easeInOut", repeat: Infinity }],
    ]],
  },
  // an hourglass: the lenses stack and the pair turns over, half a turn at a time, overshooting
  asking: {
    pose: { cx: 32, cy: 24, phi: 0, d: 16 },
    steps: [
      [["rs", CHARGE, WIND], ["ls", CHARGE, WIND]],
      [["spin", (now) => now + PI, BOUNCY], ["rs", 1, RELEASE], ["ls", 1, RELEASE]],
      550,
    ],
    repeat: true,
  },
  // rm in reverse: the right lens swells, then the line shoots out of it and the lens grows from a dot on the end
  branch: {
    pose: REST,
    steps: [
      [["ls", 0, { duration: 0 }], ["d", 8, { duration: 0 }], ["lo", 1, { duration: 0 }]],
      [["rs", CHARGE, WIND]],
      [["d", 24, BOUNCY], ["ls", 1, BOUNCY], ["rs", 1, RELEASE]],
      700,
      [["lo", 0, { duration: 0.2 }]],
      150,
    ],
    repeat: true,
  },
  // they roll together, fuse and swell for a beat, and spring apart with it
  merge: {
    pose: REST,
    steps: [
      [["d", 0, { duration: 0.45, ease: IN }], ["cx", 32, { duration: 0.45, ease: IN }]],
      [["rs", 1.25, { duration: 0.3, ease: "easeIn" }], ["ls", 1.25, { duration: 0.3, ease: "easeIn" }]],
      [["d", 24, BOUNCY], ["cx", 44, BOUNCY], ["rs", 1, RELEASE], ["ls", 1, RELEASE]],
      600,
    ],
    repeat: true,
  },
  // one lens shrinks to nothing and the line snaps back; it fades back in (growing would be branch)
  rm: {
    pose: REST,
    steps: [
      [["ls", 0, { duration: 0.25, ease: "easeIn" }], ["d", 8, { ...SNAP, delay: 0.1 }]],
      500,
      [["lo", 0, { duration: 0 }], ["ls", 1, { duration: 0 }], ["d", 24, { duration: 0 }]],
      [["lo", 1, { duration: 0.45 }]],
      600,
    ],
    repeat: true,
  },
  // a cartwheel step: one lens swells, swings over the top of the other, and back
  cd: {
    pose: { cx: 32, cy: 38, phi: PI / 2, d: 18 },
    steps: [
      [["ls", CHARGE, WIND]],
      [["phi", 1.5 * PI, STEP], ["ls", 1, RELEASE]],
      400,
      [["ls", CHARGE, WIND]],
      [["phi", PI / 2, STEP], ["ls", 1, RELEASE]],
      400,
    ],
    repeat: true,
  },
  // once: a dot pops into the pair and the line overshoots
  arriving: {
    steps: [
      [["rs", 0, { duration: 0 }], ["ls", 0, { duration: 0 }], ["d", 0, { duration: 0 }], ["cx", 32, { duration: 0 }], ["cy", 32, { duration: 0 }], ["phi", PI / 2, { duration: 0 }], ["hands", 0, { duration: 0 }], ["lo", 1, { duration: 0 }]],
      [["rs", 1, SNAP], ["ls", 1, SNAP], ["d", 24, BOUNCY], ["cx", 44, BOUNCY]],
    ],
  },
  // once: the pair pulls into one dot and goes
  leaving: {
    steps: [
      [["d", 0, { duration: 0.25, ease: IN }], ["cx", 32, { duration: 0.25, ease: IN }], ["cy", 32, { duration: 0.25, ease: IN }], ["hands", 0, { duration: 0.15 }]],
      [["rs", 0.35, { duration: 0.12 }], ["ls", 0, { duration: 0.12 }]],
      [["rs", 0, { duration: 0.2, ease: "easeIn" }]],
    ],
  },
  // once: a nod
  success: {
    pose: REST,
    steps: [[["cy", [32, 37, 32, 35, 32], { duration: 0.9, ease: "easeInOut" }]]],
  },
  // once: a small shake, then a slump, held
  failure: {
    pose: REST,
    steps: [
      [["cx", [44, 41.5, 46.5, 42.5, 45, 44], { duration: 0.5 }]],
      [["cy", 35, spring.enter], ["phi", PI / 2 - 0.3, spring.enter], ["d", 22, spring.enter]],
    ],
  },
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function GentAvatar({ state, size, className }: GentAvatarProps) {
  const still = useReducedMotion();
  const rig: Rig = {
    cx: useMotionValue(REST.cx),
    cy: useMotionValue(REST.cy),
    phi: useMotionValue(REST.phi),
    d: useMotionValue(REST.d),
    rs: useMotionValue(1),
    ls: useMotionValue(1),
    lo: useMotionValue(1),
    spin: useMotionValue(0),
    hands: useMotionValue(0),
    minute: useMotionValue(0),
  };

  // the drawing, from the rig: points along the pendulum, then the whole pair turned by spin about the centre
  const at = (k: number) => {
    const s = rig.spin.get(), p = rig.phi.get();
    const x = rig.cx.get() - k * Math.sin(p) - 32, y = rig.cy.get() + k * Math.cos(p) - 32;
    return [32 + x * Math.cos(s) - y * Math.sin(s), 32 + x * Math.sin(s) + y * Math.cos(s)] as const;
  };
  const hand = (len: number, a: number) => {
    const s = rig.spin.get(), x = rig.cx.get() - 32 + len * Math.sin(a), y = rig.cy.get() - 32 - len * Math.cos(a);
    return [32 + x * Math.cos(s) - y * Math.sin(s), 32 + x * Math.sin(s) + y * Math.cos(s)] as const;
  };
  const lineFrom = () => edge(rig.rs.get());
  const lineTo = () => Math.max(lineFrom(), rig.d.get() - edge(rig.ls.get()));
  const right = { x: useTransform(() => at(0)[0]), y: useTransform(() => at(0)[1]) };
  const left = { x: useTransform(() => at(rig.d.get())[0]), y: useTransform(() => at(rig.d.get())[1]) };
  const from = { x: useTransform(() => at(lineFrom())[0]), y: useTransform(() => at(lineFrom())[1]) };
  const to = { x: useTransform(() => at(lineTo())[0]), y: useTransform(() => at(lineTo())[1]) };
  const lineShown = useTransform(() => (lineTo() - lineFrom() > 0.2 ? rig.lo.get() : 0));
  const rR = useTransform(() => R * Math.max(rig.rs.get(), 0)); // a spring overshooting 0 would go negative
  const rW = useTransform(() => 3 * Math.min(Math.max(rig.rs.get(), 0), 1));
  const lR = useTransform(() => R * Math.max(rig.ls.get(), 0));
  const lW = useTransform(() => 3 * Math.min(Math.max(rig.ls.get(), 0), 1));
  const minuteTip = { x: useTransform(() => hand(4.4, rig.minute.get())[0]), y: useTransform(() => hand(4.4, rig.minute.get())[1]) };
  const hourTip = { x: useTransform(() => hand(3, (2 * PI) / 3)[0]), y: useTransform(() => hand(3, (2 * PI) / 3)[1]) };

  useEffect(() => {
    const script = SCRIPTS[state];
    let live: AnimationPlaybackControlsWithThen[] = [];
    let stopped = false;
    const go = (vals: Array<[Key, Value, Transition]>) =>
      (live = vals.map(([k, v, t]) => animate(rig[k], (typeof v === "function" ? v(rig[k].get()) : v) as never, still ? { duration: 0 } : t)));
    // spring into the pose (arriving and leaving start from wherever they are); spin settles on the nearest whole
    // turn, so the pair never unwinds the long way round
    const turn = Math.round(rig.spin.get() / (2 * PI)) * 2 * PI;
    const pose = script.pose || !script.steps.length ? { ...REST, ...script.pose, spin: turn } : null;
    void (async () => {
      if (pose) {
        await Promise.all(go((Object.entries(pose) as [Key, number][]).map(([k, v]) => [k, v, spring.pin])));
        if (stopped) return;
        rig.spin.jump(0);
      }
      if (still) return; // reduced motion: hold the pose, so waiting still reads as a clock
      do {
        for (const step of script.steps) {
          if (stopped) return;
          if (typeof step === "number") await wait(step);
          else await Promise.all(go(step));
        }
      } while (script.repeat && !stopped);
    })();
    return () => {
      stopped = true;
      live.forEach((a) => a.stop());
    };
    // the rig's motion values are stable for the component's life
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, still]);

  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={["gent-avatar", className].filter(Boolean).join(" ")}
      data-state={state}
      aria-hidden
    >
      <g fill="none" stroke="currentColor" strokeLinecap="round">
        <motion.line x1={from.x} y1={from.y} x2={to.x} y2={to.y} strokeWidth={2.5} style={{ opacity: lineShown }} />
        <motion.circle cx={right.x} cy={right.y} r={rR} strokeWidth={rW} />
        <motion.circle cx={left.x} cy={left.y} r={lR} strokeWidth={lW} style={{ opacity: rig.lo }} />
        <motion.g style={{ opacity: rig.hands }} strokeWidth={1.6}>
          <motion.line x1={right.x} y1={right.y} x2={hourTip.x} y2={hourTip.y} />
          <motion.line x1={right.x} y1={right.y} x2={minuteTip.x} y2={minuteTip.y} />
        </motion.g>
      </g>
    </svg>
  );
}
