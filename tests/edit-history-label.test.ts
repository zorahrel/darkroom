import { describe, expect, test } from "bun:test";
import { piecesLabel, stepTitle } from "../client/src/pages/edit/historyLabel.ts";

describe("a history row says what changed before the piece", () => {
  test("a curve point: the change first, the piece apart", () => {
    expect(stepTitle("curva di «volo → attacco»: punto a 2× · fine nella sorgente 17,04 s"))
      .toEqual({ what: "curva: punto a 2× · fine nella sorgente 17,04 s", piece: "volo → attacco" });
  });

  test("a preset keeps its own name, only the piece moves out", () => {
    expect(stepTitle("curva «Eroe» su «volo» · il pezzo dura 16,25 s"))
      .toEqual({ what: "curva «Eroe» · il pezzo dura 16,25 s", piece: "volo" });
  });

  test("effects and fields", () => {
    expect(stepTitle("eliminato Flash da «volo»")).toEqual({ what: "eliminato Flash", piece: "volo" });
    expect(stepTitle("velocità 2× su «volo»")).toEqual({ what: "velocità 2×", piece: "volo" });
    expect(stepTitle("aggiunto un punto alla curva di «volo»")).toEqual({ what: "aggiunto un punto alla curva", piece: "volo" });
  });

  test("a label without a piece stays whole", () => {
    expect(stepTitle("tagliato alla testina")).toEqual({ what: "tagliato alla testina", piece: null });
    expect(stepTitle("piano cambiato da un agente")).toEqual({ what: "piano cambiato da un agente", piece: null });
  });

  test("one piece, many pieces", () => {
    expect(piecesLabel(1)).toBe("1 pezzo");
    expect(piecesLabel(3)).toBe("3 pezzi");
  });
});
