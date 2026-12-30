import { expect, test } from "bun:test";
import { estimateRenewal } from "../server/higgsfield.ts";

const t = (action: string, credits: number, display_name: string, created_at: string) => ({ action, credits, display_name, created_at });

test("il rinnovo parte dall'ultimo accredito del piano, non dai bonus ne' dagli azzeramenti", () => {
  const r = estimateRenewal([
    t("grant", 50, "Discord Connection Bonus", "2026-12-17T21:49:05Z"),
    t("deduct", -1200, "Subscription Credits Reset", "2026-11-29T17:49:56Z"),
    t("grant", 1200, "Subscription Credits", "2026-11-24T20:01:28Z"),
    t("grant", 1200, "Subscription Credits", "2026-11-29T17:49:56Z"),
  ]);
  expect(new Date(r!.next).toISOString()).toBe("2026-12-29T17:49:56.000Z");
  expect(r!.credits).toBe(1200);
});

test("senza accrediti del piano non si inventa una data", () => {
  expect(estimateRenewal([t("grant", 50, "Discord Connection Bonus", "2026-12-17T21:49:05Z")])).toBeNull();
});
