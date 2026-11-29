"use client";

import { useLayoutEffect, useRef } from "react";
import { useReducedMotion } from "motion/react";
import {
  useRive,
  useViewModel,
  useViewModelInstance,
  useViewModelInstanceColor,
  useViewModelInstanceEnum,
} from "@rive-app/react-canvas";
import type { GentAvatarState } from "./avatarState";

/* Gent himself: two lenses joined by a line, two nodes connecting. Drawn and animated in Rive
 * (frontend/rive/gent, built to public/rive/gent.riv); its state machine reads `state` (avatarState.ts's words,
 * the enum keys) and draws in `ink`, which comes from the CSS colour here so the dock and the perch can differ. */

type GentAvatarProps = { state: GentAvatarState; size?: number; className?: string };

const RIVE = { src: "/rive/gent.riv", stateMachines: "Gent", autoplay: true, autoBind: false };

export function GentAvatar({ state, size, className }: GentAvatarProps) {
  const still = useReducedMotion();
  const box = useRef<HTMLSpanElement>(null);
  const { rive, canvas, RiveComponent } = useRive(RIVE);
  const vm = useViewModelInstance(useViewModel(rive, { name: "Gent" }), { useDefault: true, rive });
  const { setValue: setState } = useViewModelInstanceEnum("state", vm);
  const { setValue: setInk } = useViewModelInstanceColor("ink", vm);

  // Rive sizes its drawing surface from the canvas's on-screen rect, which is 0 while the perch pops in from
  // scale 0, and it doesn't look again as the scale grows. So size it from the unscaled box each time he shows.
  useLayoutEffect(() => {
    if (!rive || !canvas) return;
    const fit = () => {
      if (!canvas.offsetWidth) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = canvas.offsetWidth * dpr;
      canvas.height = canvas.offsetHeight * dpr;
      rive.resizeToCanvas();
    };
    // after Rive's own observer, which can write 0 in the same frame
    const seen = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setTimeout(fit));
    seen.observe(canvas);
    return () => seen.disconnect();
  }, [rive, canvas]);

  useLayoutEffect(() => {
    if (!vm) return;
    setState(still ? "idle" : state);
    // the ink is the box's CSS colour (--avatar-ink), read again on each change in case the theme moved
    const rgb = box.current ? getComputedStyle(box.current).color.match(/\d+(\.\d+)?/g)?.map(Number) : undefined;
    if (rgb) setInk(((255 << 24) | (rgb[0]! << 16) | (rgb[1]! << 8) | rgb[2]!) >>> 0);
  }, [vm, state, still, setState, setInk]);

  return (
    <span
      ref={box}
      className={["gent-avatar", className].filter(Boolean).join(" ")}
      data-state={state}
      style={size ? { width: size, height: size } : undefined} // unsized, the CSS sizes it (the perch)
      aria-hidden
    >
      <RiveComponent />
    </span>
  );
}
