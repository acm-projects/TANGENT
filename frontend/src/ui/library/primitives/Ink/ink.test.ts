import { describe, expect, it } from "vitest";
import { inkSeconds, perimeter, setInkPace } from "./ink";

describe("a tab in the outline", () => {
  const tab = (height: number) => ({ width: 64, height, full: 12, radius: 7, fillet: 5 });
  // t (where the edge's noise is read) of the outline's point nearest the bottom middle
  const bottomT = (height: number) => {
    const pts = perimeter(300, 40, 20, 0.5, tab(height));
    return pts.reduce((a, b) => (Math.hypot(b.x - 150, b.y - 40) < Math.hypot(a.x - 150, a.y - 40) ? b : a)).t;
  };

  it("rises from the top edge, joining it on both sides", () => {
    const pts = perimeter(300, 40, 20, 0.5, tab(12));
    expect(Math.min(...pts.map((p) => p.y))).toBeCloseTo(-12, 1);
    const top = pts.filter((p) => p.y < -11.9);
    expect(Math.min(...top.map((p) => p.x))).toBeGreaterThan(118); // its top is the tab's width less the corners
    expect(Math.max(...top.map((p) => p.x))).toBeLessThan(182);
    // no gaps: neighbouring points stay close all the way round
    pts.forEach((p, i) => expect(Math.hypot(p.x - pts[(i + 1) % pts.length]!.x, p.y - pts[(i + 1) % pts.length]!.y)).toBeLessThan(1));
  });

  it("keeps the rest of the edge's noise still while it grows", () => {
    expect(bottomT(0)).toBeCloseTo(bottomT(12), 2);
    expect(bottomT(5)).toBeCloseTo(bottomT(12), 2);
  });
});

describe("the ink's clock", () => {
  it("runs slowly at rest and speeds up (eased) while Gent works", () => {
    const step = (from: number, to: number) => {
      for (let t = from; t <= to; t += 50) inkSeconds(t);
      return inkSeconds(to);
    };
    const start = step(0, 0);
    expect(step(0, 1000) - start).toBeCloseTo(0.15, 2); // a second at rest
    expect(inkSeconds(1000 + 60_000) - inkSeconds(1000)).toBeLessThan(0.05); // a long pause doesn't jump
    setInkPace(1);
    const eased = step(61_000, 64_000);
    expect(step(64_000, 65_000) - eased).toBeGreaterThan(0.95); // full speed once eased in
  });
});
