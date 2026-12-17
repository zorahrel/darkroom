/**
 * A short video of the editor flow on "drago" for review: play, a cut with B and its undo,
 * scrub to the drop (white flash), export with its progress. edit.json is restored byte for
 * byte and the render it starts is taken off the clip list once it ends.
 */
import { expect, test } from "playwright/test";
import { backupPlan, diskRevision, canvasLuma, cleanupRenders, DROP, filmstripsLoaded, openEditor, ours, pieceAt, renderJobs, restorePlan, scrubTo } from "./drago";

test.use({ video: { mode: "on", size: { width: 1440, height: 900 } }, viewport: { width: 1440, height: 900 } });

test.describe.serial("editor di montaggio, drago: video del flusso", () => {
  let tmp: string;

  test.beforeAll(() => { tmp = backupPlan(); });
  test.afterAll(async () => {
    test.setTimeout(12 * 60_000); // waits for the render it started, to take it off the list
    await cleanupRenders();
    if (tmp) restorePlan(tmp, true);
  });

  test("flusso: play, taglio e annulla, scrub sul drop, esporta", async ({ page }) => {
    test.setTimeout(5 * 60_000);
    const fps = 24;
    // Seconds since the test began at every phase: the recording also holds the page load
    // and the wait for the render to start, which the review cut drops.
    const t0 = Date.now();
    const marks: Record<string, number> = {};
    const mark = (k: string) => { marks[k] = Number(((Date.now() - t0) / 1000).toFixed(2)); };
    await openEditor(page);
    await filmstripsLoaded(page);
    mark("opened");
    // The project is live: the cut and its undo save the plan this page loaded, so they
    // must not run over a newer one someone else wrote in the meantime.
    const loaded = diskRevision();
    await page.keyboard.press("Home");
    await page.keyboard.press(" ");
    await page.waitForTimeout(3000);
    await page.keyboard.press(" ");

    await page.getByTestId(`piece-${await pieceAt(13.25)}`).click();
    await scrubTo(page, 13.25, fps);
    const pieces = await page.locator('[data-testid^="piece-"]').count();
    expect(diskRevision(), "edit.json cambiato da qualcun altro: niente taglio sopra il suo lavoro").toBe(loaded);
    await page.keyboard.press("b");
    await expect(page.locator('[data-testid^="piece-"]')).toHaveCount(pieces + 1, { timeout: 15_000 });
    await page.waitForTimeout(700);
    await page.keyboard.press("Meta+z");
    await expect(page.locator('[data-testid^="piece-"]')).toHaveCount(pieces, { timeout: 15_000 });
    await expect(page.getByTestId("save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });

    await scrubTo(page, DROP, fps);
    await expect.poll(async () => (await canvasLuma(page)).mean, { timeout: 15_000 }).toBeGreaterThan(200);
    await page.waitForTimeout(800);
    mark("drop");

    const known = new Set((await renderJobs()).map((j) => j.id));
    mark("export");
    await page.getByTestId("export").click({ timeout: 15_000 });
    await expect(page.getByTestId("export-state")).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await renderJobs()).filter((j) => !known.has(j.id)).length).toBeGreaterThan(0);
    ours.add(Math.min(...(await renderJobs()).filter((j) => !known.has(j.id)).map((j) => j.id)));
    await expect(page.getByTestId("export-state")).toContainText(/[1-9]\d*\/\d+/, { timeout: 60_000 });
    mark("progress");
    await page.waitForTimeout(2500);
    mark("end");
    console.log("MARKS", JSON.stringify(marks));
  });
});
