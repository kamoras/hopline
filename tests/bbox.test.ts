import { describe, expect, it } from "vitest";
describe("fitToQuestion", () => {
  it("keeps a view the server can answer", async () => {
    const { fitToQuestion } = await import("@/lib/bbox");
    expect(fitToQuestion([-75, 40, -73, 41], 40)).toEqual([-75, 40, -73, 41]);
  });

  it("clamps a zoomed-out view to the world and shrinks it about its centre", async () => {
    const { fitToQuestion, parseBbox, formatBbox } = await import("@/lib/bbox");
    const box = fitToQuestion([-250, -95, 140, 95], 40);
    expect(box[2] - box[0]).toBeLessThanOrEqual(40);
    expect(box[3] - box[1]).toBeLessThanOrEqual(40);
    expect(parseBbox(formatBbox(box), 40)).toBeDefined();
    const edge = fitToQuestion([100, 60, 400, 120], 40);
    expect(parseBbox(formatBbox(edge), 40)).toBeDefined();
  });
});
