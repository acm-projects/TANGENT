"use client";

import { useEffect, useRef, useState } from "react";
import { InkLayer } from "../../primitives/Ink/InkLayer";
import { reducedMotion } from "../../primitives/Ink/ink";
import "./InkSpill.css";

/* Gent's ink spilling over a surface: while `on`, a pool of his living ink (primitives/Ink, unchanged) spreads from
 * `from` until it covers the whole host, its edge wobbling as it runs (a noisy blob: a few sine waves round the
 * rim, drifting as it grows); turned off, it draws back into the same point and is gone. Once it covers the host, the
 * blob's clip comes off and the ink's own bleed shows, as on any ink panel.
 *
 * Put it first inside a host that is position: relative and isolation: isolate, over its paper and under its
 * content (a torn Panel is both). `onCovered` says when the ink is under the text, so the host can switch its text to
 * the pale on-ink colours (`data-inked` on the spill says the same, for CSS). Reduced motion: it simply appears and
 * goes. Decorative. */

type InkSpillProps = {
  on: boolean;
  seed?: number;
  /** where the spill starts, in percent of the host: the point Gent landed on */
  from?: { x: number; y: number };
  onCovered?(covered: boolean): void;
  /** how long spreading and drawing back take, ms (GentPresence passes the outline's own times, so they move together) */
  inMs?: number;
  outMs?: number;
};

// quick: a takeover, not a show
const IN_MS = 420;
const OUT_MS = 280;
const POINTS = 720; // at most: a point every ~5 px of rim, enough for the 8 px flow layer
const SPACING = 5;
// the spill's broad shape: low waves round the rim, [harmonic, share of the radius, drift speed]
const WAVES: [number, number, number][] = [[3, 0.14, 2.3], [5, 0.08, -3.1], [9, 0.04, 4.4], [14, 0.02, -6]];
// then every rim point is pushed sideways as well as out by a flow laid on the paper: [wavelength px, push px, drift
// speed]. Pushing only outward (one radius per angle) can't make a lobe that bulges back over itself, which is what
// read as jagged; a sideways push rounds the bumps into blobs, and finer scales get gentler pushes so they stay soft.
const FLOW: [number, number, number][] = [[140, 22, 1.2], [70, 12, -1.8], [36, 6, 2.6], [8, 2.5, -3.6]];


export function InkSpill({ on, seed = 7, from = { x: 50, y: 0 }, onCovered, inMs = IN_MS, outMs = OUT_MS }: InkSpillProps) {
  const ref = useRef<HTMLSpanElement>(null);
  // mounted while on, and while it draws back
  const [shown, setShown] = useState(on);
  const [covered, setCovered] = useState(false);
  const coveredRef = useRef(false);
  const progress = useRef(0);
  const covering = useRef(onCovered);
  useEffect(() => {
    covering.current = onCovered;
  });

  if (on && !shown) setShown(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // from the animation frame, never inside a state updater (that would set the host's state mid-render)
    const report = (c: boolean) => {
      if (coveredRef.current === c) return;
      coveredRef.current = c;
      setCovered(c);
      covering.current?.(c);
    };
    const target = on ? 1 : 0;
    // the rim's wobble: three waves with phases fixed by the seed
    const rand = (k: number) => ((seed * 9301 + k * 49297) % 233280) / 233280;
    // two crossed directions per scale, one for each axis of the push
    const flow = FLOW.map(([len], k) => {
      const f = (Math.PI * 2) / len;
      const dir = rand(k + 11) * Math.PI * 2;
      return { ux: Math.cos(dir) * f, vx: Math.sin(dir) * f, uy: Math.cos(dir + 1.9) * f, vy: Math.sin(dir + 1.9) * f, ph: rand(k + 21) * Math.PI * 2 };
    });
    const phase = WAVES.map((_, k) => ((seed * 9301 + (k + 1) * 49297) % 233280) / 233280 * Math.PI * 2);
    const start = performance.now();
    const p0 = progress.current;
    // reduced motion: done on the first frame
    const span = reducedMotion() ? 0 : on ? inMs : outMs;
    let frame = 0;
    // the host's own size, read once: a per-frame getBoundingClientRect cost a layout read every frame, and on the
    // zoomed map it gave the scaled size where the clip wants the element's own px
    const [w, h] = [el.offsetWidth, el.offsetHeight];
    // the rim's angles and their sines, worked out once: a frame then only does the noise
    const ring0 = Array.from({ length: POINTS }, (_, i) => {
      const a = (i / POINTS) * Math.PI * 2;
      return { a, cos: Math.cos(a), sin: Math.sin(a) };
    });
    const tick = (now: number) => {
      // a spill turned back halfway takes only the time its remaining distance needs
      const t = span ? Math.min(1, (now - start) / (span * Math.max(0.25, Math.abs(target - p0)))) : 1;
      // ink runs out of the pen quickly, then slows as it soaks to the edges; drawing back, it gathers speed
      const eased = on ? 1 - (1 - t) ** 2.2 : t ** 1.6;
      const p = p0 + (target - p0) * eased;
      progress.current = p;
      const ox = (from.x / 100) * w;
      const oy = (from.y / 100) * h;
      const reach = Math.hypot(Math.max(ox, w - ox), Math.max(oy, h - oy)) * 1.3;
      const r = reach * p;
      const drift = now / 1000;
      const ring = () => {
        const pts: string[] = [];
        // only as many points as the rim's length needs (a small pool early on is a fraction of the work)
        const step = Math.max(1, Math.floor(POINTS / Math.max(24, (Math.PI * 2 * r) / SPACING)));
        for (let i = 0; i < POINTS; i += step) {
          const { a, cos, sin } = ring0[i]!;
          let wobble = 1;
          WAVES.forEach(([k, amp, speed], j) => (wobble += amp * Math.sin(k * a + phase[j]! + drift * speed)));
          const d = r * wobble;
          let x = ox + cos * d;
          let y = oy + sin * d;
          // the sideways-and-out push, grown in with the pool so the first drop is round
          const grow = Math.min(1, r / 120);
          let px = 0;
          let py = 0;
          FLOW.forEach(([, push, speed], j) => {
            const g = flow[j]!;
            px += push * Math.sin(x * g.ux + y * g.vx + g.ph + drift * speed);
            py += push * Math.sin(x * g.uy + y * g.vy - g.ph - drift * speed * 0.9);
          });
          x += px * grow;
          y += py * grow;
          pts.push(`${Math.round(x)}px ${Math.round(y)}px`);
        }
        return pts.join(",");
      };
      el.style.clipPath = `polygon(${ring()})`;
      report(p > 0.55);
      if (t < 1) frame = requestAnimationFrame(tick);
      else if (on) el.style.clipPath = "";
      else setShown(false);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [on, shown, seed, from.x, from.y, inMs, outMs]);

  if (!shown) return null;
  return (
    <span ref={ref} data-ui="ink-spill" data-inked={covered || undefined} aria-hidden style={{ clipPath: "circle(0)" }}>
      <InkLayer seed={seed} calm={false} />
    </span>
  );
}
