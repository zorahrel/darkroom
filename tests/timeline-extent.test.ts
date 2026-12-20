import { describe, expect, test } from "bun:test";
import {
  DRAG_LEAD, END_MARGIN, START_LEFT, fitPps, followScroll, maxScrollLeft, timelineContentWidth, videoGaps,
} from "../client/src/pages/edit/logic.ts";
import { move, planDuration, type EditPlan } from "../shared/editPlan.ts";

const plan = (): EditPlan => ({
  version: 1, revision: 0, fps: 24, width: 1080, height: 1920,
  tracks: [
    { id: "v1", kind: "video", items: [
      { id: "a", source: "m.mp4", in: 0, out: 3, start: 0, speed: 1, effects: {} },
      { id: "b", source: "m.mp4", in: 3, out: 6, start: 3, speed: 1, effects: {} },
    ] },
    { id: "a1", kind: "audio", items: [] },
  ],
  markers: [],
});

describe("how far the timeline scrolls", () => {
  const pps = 100;
  const viewport = 400;

  test("at rest it ends with the plan, plus 24 px", () => {
    const w = timelineContentWidth(planDuration(plan()), pps);
    expect(w).toBe(6 * pps + END_MARGIN);
    // Scrolled to the end, the plan's last frame sits 24 px before the right edge.
    const sl = maxScrollLeft(w, viewport);
    expect(START_LEFT + 6 * pps - sl).toBe(viewport - END_MARGIN);
  });

  test("dragging a piece inside the plan does not grow it", () => {
    expect(timelineContentWidth(6, pps, 5.5)).toBe(6 * pps + END_MARGIN);
    expect(timelineContentWidth(6, pps, 6)).toBe(6 * pps + END_MARGIN);
  });

  test("dragging past the end grows it with the piece", () => {
    const w1 = timelineContentWidth(6, pps, 7);
    const w2 = timelineContentWidth(6, pps, 9);
    expect(w1).toBe(7 * pps + DRAG_LEAD);
    expect(w2).toBe(9 * pps + DRAG_LEAD);
    expect(maxScrollLeft(w2, viewport)).toBeGreaterThan(maxScrollLeft(w1, viewport));
  });

  test("after the drop it ends with the NEW plan, and the hole left behind is black", () => {
    const moved = move(plan(), "b", 4.5);
    const end = planDuration(moved);
    expect(end).toBe(7.5);
    expect(timelineContentWidth(end, pps)).toBe(7.5 * pps + END_MARGIN);
    expect(videoGaps(moved)).toEqual([{ start: 3, end: 4.5 }]);
    // Moved back: no hole, the timeline ends where it ended.
    const back = move(moved, "b", 3);
    expect(videoGaps(back)).toEqual([]);
    expect(timelineContentWidth(planDuration(back), pps)).toBe(6 * pps + END_MARGIN);
  });

  test("a plan shorter than the window does not scroll at all", () => {
    expect(maxScrollLeft(timelineContentWidth(2, pps), viewport)).toBe(0);
  });

  test("fit puts the end of the plan 24 px before the right edge", () => {
    const width = 1000;
    const p = fitPps(16.25, width);
    expect(START_LEFT + 16.25 * p).toBeCloseTo(width - END_MARGIN, 6);
  });

  test("gaps: the head, holes between pieces, the tail of a shorter video track", () => {
    const p = plan();
    p.tracks[0]!.items[0] = { ...p.tracks[0]!.items[0]!, start: 1, out: 2 }; // a covers 1..3 s: black from 0
    p.tracks[1]!.items.push({ id: "s", source: "m.wav", in: 0, out: 8, start: 0, speed: 1, effects: {} });
    expect(videoGaps(p)).toEqual([{ start: 0, end: 1 }, { start: 6, end: 8 }]);
  });
});

describe("the playhead follow while playing (followScroll)", () => {
  // Attilio's plan of 18/12 on the default fit zoom: 16.25 s, a 1386 px timeline window.
  const viewport = 1386;
  const rightEdge = viewport - 58 - 40;
  const end = 16.25;
  const pps = fitPps(end, viewport);
  const content = timelineContentWidth(end, pps);

  test("never asks past the end the view can reach", () => {
    const max = maxScrollLeft(content, viewport);
    for (let f = 0; f <= end * 24; f++) {
      const to = followScroll(f / 24, pps, 0, viewport, rightEdge, content);
      if (to !== null) expect(to).toBeLessThanOrEqual(max);
    }
  });

  test("a fixed point: the view it asks for is the one it keeps, to the last frame", () => {
    // Played frame by frame from 0, applying every answer as the timeline does: once the
    // answer is applied the same instant must not move it again (else the "shrunk area"
    // clamp and the follow pull the scroll back and forth, React error #185).
    for (const z of [pps, pps * 3, pps * 12]) {
      const c = timelineContentWidth(end, z);
      let sl = 0;
      for (let f = 0; f <= end * 24; f++) {
        const t = f / 24;
        const to = followScroll(t, z, sl, viewport, rightEdge, c);
        if (to !== null) sl = to;
        expect(followScroll(t, z, sl, viewport, rightEdge, c)).toBeNull();
        expect(sl).toBeLessThanOrEqual(maxScrollLeft(c, viewport));
      }
    }
  });

  test("still follows when there is room: the playhead past the right edge moves the view", () => {
    const z = pps * 6;
    const c = timelineContentWidth(end, z);
    const t = (rightEdge + 50) / z;
    const to = followScroll(t, z, 0, viewport, rightEdge, c);
    expect(to).not.toBeNull();
    expect(to!).toBeGreaterThan(0);
  });
});
