/**
 * Serve the dashboard SPA from assets embedded in `assets.gen.ts`. Workers
 * have no runtime filesystem, so the dashboard build stores each asset in a
 * generated TypeScript module. The handler does not authenticate dashboard
 * HTML. Protect the mount with application middleware or Cloudflare Access.
 * API routes still enforce `RUNMILL_API_KEY`.
 */
import { DASHBOARD_ASSETS } from "./assets.gen";

export interface EmbeddedAsset {
  contentType: string;
  /** Text assets set `text`. Binary assets set `base64`. */
  text?: string;
  base64?: string;
}

function body(asset: EmbeddedAsset): BodyInit {
  if (asset.text !== undefined) return asset.text;
  const raw = atob(asset.base64 ?? "");
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/**
 * Resolve a GET under the mount path (already stripped of basePath) to an
 * asset response, or undefined for /api paths. Unknown paths fall back to
 * `index.html` because paths such as `/runs/:id` are client routes.
 */
export function serveDashboard(rest: string, basePath: string): Response | undefined {
  if (rest === "/api" || rest.startsWith("/api/")) return undefined;
  const path = rest.replace(/^\/+/, "");
  const asset = path !== "" ? DASHBOARD_ASSETS[path] : undefined;
  if (asset && path !== "index.html") {
    return new Response(body(asset), {
      headers: {
        "Content-Type": asset.contentType,
        // Files under assets/ have content-derived names and are immutable for a build.
        "Cache-Control": path.startsWith("assets/") ? "public, max-age=3600" : "no-cache",
      },
    });
  }
  const index = DASHBOARD_ASSETS["index.html"];
  if (!index?.text) return new Response("dashboard assets missing", { status: 500 });
  // The SPA uses this tag for its router base and API base URL.
  const html = index.text.replace(/<head>/i, `<head><base href="${basePath}/">`);
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
  });
}
