/**
 * Serves a client build (default `dist/` of this checkout) and proxies the backend
 * routes to the real server, so the e2e drives THIS branch's UI against the live data
 * without touching the backend or the main checkout's build.
 *
 *   bun run tests/e2e/serve.ts [--dir dist] [--port 4517] [--backend http://127.0.0.1:3535]
 */
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : d;
};
const dir = resolve(arg("--dir", "dist"));
const port = Number(arg("--port", "4517"));
const backend = arg("--backend", "http://127.0.0.1:3535");
const PROXY = ["/api", "/raw", "/gen", "/orphan", "/thumb", "/graded", "/orig", "/previews"];

Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (PROXY.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) {
      const target = backend + url.pathname + url.search;
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("accept-encoding");
      const res = await fetch(target, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
        redirect: "manual",
      });
      // fetch already decoded the body: passing content-encoding on would make the
      // browser decode it twice and fail.
      const out = new Headers(res.headers);
      out.delete("content-encoding");
      out.delete("content-length");
      return new Response(res.body, { status: res.status, headers: out });
    }
    const file = join(dir, decodeURIComponent(url.pathname));
    if (file.startsWith(dir) && existsSync(file) && statSync(file).isFile()) return new Response(Bun.file(file));
    return new Response(Bun.file(join(dir, "index.html")), { headers: { "content-type": "text/html" } });
  },
});
console.log(`serving ${dir} on http://127.0.0.1:${port} (api -> ${backend})`);
