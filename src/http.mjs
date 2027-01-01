import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { createUsage } from './usage.mjs';

const root = new URL('../', import.meta.url);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function createDashboard(providers, { session, version = '1.0.0', store } = {}) {
  const usage = createUsage(providers, undefined, undefined, store);
  const files = new Set(['/index.html', '/ui/app.mjs', '/ui/dashboard.css', '/ui/model.mjs',
    '/ui/table.mjs', '/ui/reorder.mjs', '/ui/preferences.mjs',
    '/icons/tilemeter.svg', '/icons/tilemeter-on-dark.svg', '/icons/tilemeter-on-light.svg']);
  for (const { icon } of usage.providers) {
    if (icon) files.add('/icons/' + icon);
  }

  async function handle(req, res) {
    const send = (status, data, type = 'text/plain') => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'",
      });
      res.end(data);
    };
    const json = data => send(200, JSON.stringify(data), 'application/json; charset=utf-8');
    const port = server.address()?.port;
    const { host, origin } = req.headers;
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(host)
        || (origin && origin !== 'http://' + host) || req.headers['sec-fetch-site'] === 'cross-site') {
      return send(403, 'Forbidden');
    }
    if (!['HEAD', 'GET'].includes(req.method)) return send(405, 'Method not allowed');
    let url;
    try {
      url = new URL(req.url, 'http://' + host);
    } catch {
      return send(400, 'Invalid request');
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (path === '/api/health') return json({ app: 'tilemeter', version });
    if (files.has(path)) {
      const file = await readFile(new URL(path.slice(1), root)).catch(() => null);
      return file ? send(200, file, types[extname(path)]) : send(404, 'Not found');
    }
    if (session && req.headers['x-tilemeter-session'] !== session) return send(403, 'Forbidden');
    if (path === '/api/providers') return json(url.searchParams.has('all') ? usage.providers : await usage.installed());
    const fresh = url.searchParams.get('refresh') === '1';
    const single = path.match(/^\/api\/usage\/([a-z][a-z0-9-]*)$/);
    if (single && usage.has(single[1])) return json(await usage.load(single[1], fresh));
    if (path === '/api/usage') {
      const results = await Promise.all((await usage.installed()).map(({ id }) => usage.load(id, fresh)));
      return json({ fetchedAt: new Date().toISOString(), providers: results });
    }
    send(404, 'Not found');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end('Usage is unavailable.');
    });
  });
  server.once('close', () => usage.dispose());
  return server;
}
