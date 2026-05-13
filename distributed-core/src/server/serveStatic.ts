/**
 * Static-file HTTP handler. Returned function plugs into a
 * `http.createServer` callback alongside other route handlers — returns
 * `true` when the request was served (or rejected with 403/404), `false`
 * when the path didn't resolve under `staticDir` so the caller can fall
 * through to other handlers.
 *
 * Path safety: requests outside `staticDir` after `path.join` resolution
 * are rejected with 403. Directories resolve to their `index.html` (404
 * if missing).
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as url from 'node:url';

const DEFAULT_MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const DEFAULT_MAX_AGE_SECONDS = 31_536_000; // 1 year

export interface ServeStaticOptions {
  /** Absolute path to the directory whose contents will be served. */
  staticDir: string;
  /**
   * MIME map merged on top of the defaults (which cover html/js/css/
   * json/svg/png/ico/woff2). Pass overrides for additional extensions.
   */
  mimeOverrides?: Record<string, string>;
  /**
   * `Cache-Control: max-age` for non-HTML responses, in seconds.
   * Default 31_536_000 (1 year, immutable). HTML always sends `no-cache`.
   */
  maxAgeSeconds?: number;
}

export type StaticHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => boolean;

/**
 * Build a static-file handler bound to `staticDir`.
 *
 * @returns a function that returns `true` when the request was answered
 *          (200, 403, or implicit 404 via response.end), `false` when the
 *          requested path resolved outside the dir or didn't match a file
 *          (lets the caller try the next handler).
 */
export function serveStatic(opts: ServeStaticOptions): StaticHandler {
  const staticDir = path.resolve(opts.staticDir);
  const mime = { ...DEFAULT_MIME, ...(opts.mimeOverrides ?? {}) };
  const maxAge = opts.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;

  return (req, res) => {
    const parsed = url.parse(req.url ?? '/');
    let filePath = path.join(staticDir, parsed.pathname ?? '/');

    if (filePath.endsWith(path.sep)) filePath = path.join(filePath, 'index.html');

    if (!filePath.startsWith(staticDir)) {
      res.writeHead(403);
      res.end();
      return true;
    }

    if (!fs.existsSync(filePath)) return false;

    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      if (!fs.existsSync(filePath)) return false;
    }

    const ext = path.extname(filePath);
    const contentType = mime[ext] ?? 'application/octet-stream';
    const cacheControl = ext === '.html'
      ? 'no-cache'
      : `public, max-age=${maxAge}, immutable`;

    const content = fs.readFileSync(filePath);
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cacheControl });
    res.end(content);
    return true;
  };
}
