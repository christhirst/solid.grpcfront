import { describe, expect, test } from "bun:test";
import { computeCardMenuPosition } from "./cardMenuPosition";

describe("computeCardMenuPosition", () => {
  test("right-aligns below trigger when viewport has room below", () => {
    const pos = computeCardMenuPosition(
      { top: 120, bottom: 152, left: 600, right: 632 },
      { width: 1280, height: 800 }
    );

    expect(pos.openUp).toBe(false);
    expect(pos.left).toBe(632 - 288);
    expect(pos.top).toBe(158);
    expect(pos.bottom).toBeUndefined();
  });

  test("clamps left edge to margin on narrow or left-edge viewports", () => {
    const leftEdge = computeCardMenuPosition(
      { top: 100, bottom: 132, left: 16, right: 48 },
      { width: 1280, height: 800 }
    );
    expect(leftEdge.left).toBe(8);

    const rightEdge = computeCardMenuPosition(
      { top: 100, bottom: 132, left: 1245, right: 1277 },
      { width: 1280, height: 800 }
    );
    expect(rightEdge.left).toBe(1280 - 288 - 8);
  });

  test("flips upward using bottom positioning near the bottom of viewport", () => {
    const pos = computeCardMenuPosition(
      { top: 680, bottom: 712, left: 900, right: 932 },
      { width: 1280, height: 800 }
    );

    expect(pos.openUp).toBe(true);
    expect(pos.bottom).toBe(800 - 680 + 6);
    expect(pos.top).toBeUndefined();
    expect(pos.left).toBe(932 - 288);
  });
});
