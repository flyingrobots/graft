/**
 * Convert a `file:` URL (string or `URL`) to a path that Node's `fs` accepts,
 * without importing `node:url` (this module is part of the browser bundle).
 *
 * - POSIX: `file:///a/b` becomes `/a/b`.
 * - Windows drive: `file:///C:/a/b` becomes `C:/a/b`.
 * - UNC: `file://host/share/a` becomes `//host/share/a`; `localhost` is local.
 *
 * Anything that is not a `file:` URL is returned unchanged.
 */
export function fileUrlToPath(value: string | URL): string {
  const href = typeof value === "string" ? value : value.href;
  if (!href.startsWith("file:")) {
    return href;
  }
  const url = new URL(href);
  const pathname = decodeURIComponent(url.pathname);
  if (url.host !== "" && url.host !== "localhost") {
    return `//${url.host}${pathname}`;
  }
  return /^\/[A-Za-z]:/.test(pathname) ? pathname.slice(1) : pathname;
}
