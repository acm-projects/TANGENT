"use client";

import { useEffect, useRef } from "react";
import { InkSurface, onInkFrame, reducedMotion } from "./ink";
import "./InkLayer.css";

/* Gent's living ink as a layer: a canvas under its parent's content, drawn by the ink engine (ink.ts).
 * Panel renders it for material="ink"; InkPanel renders it too. The ink only moves while the host is on screen. */

type InkLayerProps = {
  seed: number;
  calm: boolean;
  /** corner radius in px; left out, it is read from the host's computed border radius */
  radius?: number;
  /** false: no ink (the canvas fades out; InkPanel's `inked`) */
  inked?: boolean;
  /** a tab of the same ink rising from the middle of the top edge, part of one outline; it grows in when shown */
  tab?: InkTabSpec;
};

/** `height` when shown; it rises on the house spring (--motion-spring) and sinks with gravity (--motion-base) */
export type InkTabSpec = { width: number; height: number; radius: number; fillet: number; shown: boolean };

// the house spring's shape (tokens/motion.css --ease-spring) near enough: a fast start and a small overshoot
const rise = (s: number) => 1 - Math.exp(-6 * s) * Math.cos(5 * s) * (1 - s) ** 0.5;
const sink = (s: number) => s * s; // ease-in, like the tab's own fall

export function InkLayer({ seed, calm, radius, inked = true, tab }: InkLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tabHeight = useRef(tab?.shown ? tab.height : 0);
  const reshape = useRef<(() => void) | null>(null);
  const shape = tab && { width: tab.width, full: tab.height, radius: tab.radius, fillet: tab.fillet };
  const shapeKey = shape && `${shape.width}:${shape.full}:${shape.radius}:${shape.fillet}`;

  // the tab grows in or sinks back, its outline rebuilt (cheap, the shape only) every frame until it settles
  useEffect(() => {
    if (!tab) return;
    const from = tabHeight.current, to = tab.shown ? tab.height : 0;
    if (from === to) return;
    const token = getComputedStyle(document.documentElement).getPropertyValue(tab.shown ? "--motion-spring" : "--motion-base").trim();
    const ms = (parseFloat(token) || 0) * (token.endsWith("ms") ? 1 : 1000); // the build minifies 600ms to .6s
    const t0 = performance.now();
    let raf = 0;
    const step = () => {
      const s = ms ? Math.min(1, (performance.now() - t0) / ms) : 1;
      tabHeight.current = from + (to - from) * (tab.shown ? rise(s) : sink(s));
      reshape.current?.();
      if (s < 1) raf = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(raf);
  }, [tab?.shown, tab?.height]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const canvas = canvasRef.current, host = canvas?.parentElement;
    if (!canvas || !host || !inked) return;
    const surface = new InkSurface(canvas, "fill", seed);
    let stop: (() => void) | null = null;
    surface.mottle = calm ? 0.45 : 1;
    const radiusNow = () => radius ?? (parseFloat(getComputedStyle(host).borderTopLeftRadius) || 0);
    const tabNow = () => shape && { ...shape, height: tabHeight.current };
    // On mount and while the host is resizing (the dock morphing) the ink is built as its solid shape only, which is
    // cheap; the full edge with its fibres (tens of ms) is built once the size has held still and the browser is
    // idle, and fades in. Building it at once made every new ink surface (a spill as Gent lands) drop frames.
    let settle = 0;
    let idle = 0;
    const full = () => {
      idle = 0;
      surface.build(host.offsetWidth, host.offsetHeight, radiusNow(), 1, false, tabNow());
      surface.render(performance.now());
    };
    const rebuild = () => {
      const t0 = performance.now();
      surface.build(host.offsetWidth, host.offsetHeight, radiusNow(), 1, true, tabNow());
      surface.render(t0);
      performance.measure("ink:resize-frame", { start: t0 }); // devtools / harness: what a morph frame costs
      clearTimeout(settle);
      if (idle) cancelIdle(idle);
      settle = window.setTimeout(() => (idle = whenIdle(full)), 140);
    };
    reshape.current = rebuild;
    const resize = new ResizeObserver(rebuild);
    resize.observe(host);
    const seen = new IntersectionObserver(([entry]) => {
      stop?.();
      stop = entry?.isIntersecting && !reducedMotion() ? onInkFrame((ms) => surface.render(ms)) : null;
    }, { rootMargin: "60px" });
    seen.observe(host);
    return () => {
      reshape.current = null;
      clearTimeout(settle);
      if (idle) cancelIdle(idle);
      resize.disconnect();
      seen.disconnect();
      stop?.();
    };
  }, [radius, seed, inked, calm, shapeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return <canvas ref={canvasRef} data-ui="ink-layer" aria-hidden />;
}

/** Run `fn` when the browser is idle (at the latest after 400ms); Safari has no requestIdleCallback. */
const hasIdle = () => typeof requestIdleCallback === "function";
export const whenIdle = (fn: () => void): number => (hasIdle() ? requestIdleCallback(fn, { timeout: 400 }) : window.setTimeout(fn, 60));
export const cancelIdle = (id: number) => (hasIdle() ? cancelIdleCallback(id) : clearTimeout(id));
