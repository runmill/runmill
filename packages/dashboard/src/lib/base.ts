/**
 * Mount-path detection: the runmill handler injects `<base href=".../">`
 * when serving index.html, so the SPA works from any basePath. In `vite dev`
 * there is no base tag and everything resolves from "/".
 */
export function baseHref(): string {
  const base = document.querySelector("base")?.href;
  return base ?? `${window.location.origin}/`;
}

/** Absolute mount URL without a trailing slash. For example, https://host/admin/runmill. */
export function baseUrl(): string {
  return baseHref().replace(/\/+$/, "");
}

/** Router basename. Returns "/admin/runmill" for a mounted dashboard or "" at root. */
export function basePathname(): string {
  return new URL(baseHref()).pathname.replace(/\/+$/, "");
}
