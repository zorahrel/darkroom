// Il QR della scansione del volto come immagine, fuori da Darkroom: crea una
// sessione (token che scade al massimo in 24 ore) e scrive il PNG.
//
//   bun run scripts/face_scan_qr.ts <progetto> <file.png>
import QRCode from "qrcode";

const [project = "profilo", out = `${process.env.HOME}/.topics/media/qr-scansione-volto.png`] = process.argv.slice(2);
const BASE = process.env.DARKROOM_URL ?? "http://127.0.0.1:3535";

const res = await fetch(`${BASE}/api/scan/session?project=${encodeURIComponent(project)}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
});
const s = (await res.json()) as { url?: string; expires_at?: number; error?: string; how?: string };
if (!res.ok || !s.url) {
  console.error(`sessione non creata: ${s.error ?? res.status}${s.how ? ` — ${s.how}` : ""}`);
  process.exit(1);
}
await QRCode.toFile(out, s.url, { width: 900, margin: 3, errorCorrectionLevel: "M" });
console.log(s.url);
console.log(`vale fino a ${new Date(s.expires_at!).toLocaleString("it-IT")}`);
console.log(out);
