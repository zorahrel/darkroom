/**
 * E2E del giro di immagini nel visore 3D (profilo-pulito, 3d-panohead-giro): fermi sulla stessa vista per 300 ms,
 * a schermo deve esserci l'immagine piena (768 px), non la bassa (192 px). Prima della correzione restava la bassa
 * dopo ogni trascinamento: lo stato "pronta" si azzerava dopo il load delle immagini gia' in cache.
 */
import { expect, test } from "playwright/test";
import { API } from "./drago";

const URL = `${API}/p/profilo-pulito/model3d?model=panohead-giro`;

async function shownFull(page: import("playwright/test").Page) {
  return page.evaluate(() => {
    const full = document.querySelector<HTMLImageElement>('[data-testid="model3d-grid-full"]');
    const view = document.querySelector('[data-testid="model3d-image-grid"]')?.getAttribute("data-view") ?? "";
    if (!full) return { ok: false, why: "nessuna immagine piena montata", view };
    const op = Number(getComputedStyle(full).opacity);
    return { ok: full.complete && full.naturalWidth === 768 && op === 1 && full.src.includes(`/${view}.webp`), why: `complete=${full.complete} w=${full.naturalWidth} opacity=${op} src=${full.src.split("/").pop()}`, view };
  });
}

test("fermo 300 ms sulla stessa vista: immagine piena, dopo ogni trascinamento", async ({ page }) => {
  await page.goto(URL);
  const box = page.getByTestId("model3d-image-grid");
  await expect(box).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("model3d-status")).toHaveAttribute("data-ready", "1", { timeout: 30_000 });
  const r = (await box.boundingBox())!;
  let x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  await page.mouse.move(x, y);
  for (const dx of [-30, -30, 60, 60, -30]) {
    await page.mouse.down();
    for (let k = 0; k < 6; k++) { x += dx / 6; await page.mouse.move(x, y); }
    await page.mouse.up();
    await page.waitForTimeout(300);
    const s = await shownFull(page);
    expect(s.ok, `${s.view}: ${s.why}`).toBe(true);
  }
  // anche fermi a meta' trascinamento, senza rilasciare
  await page.mouse.down();
  for (let k = 0; k < 6; k++) { x -= 5; await page.mouse.move(x, y); }
  await page.waitForTimeout(300);
  const s = await shownFull(page);
  await page.mouse.up();
  expect(s.ok, `${s.view}: ${s.why}`).toBe(true);
});
