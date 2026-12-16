// The Instagram Reel (1080 x 1920, 13 s, no sound: add music in Instagram): the
// website's mountain, a route that climbs it past firsts, and the summit is
// yours. `npm run reel`, then open http://localhost:4400 (English) or
// http://localhost:4400/?lang=nl in a browser: the page makes the video and it
// is saved as marketing/instagram/reel-<lang>.mp4. ?cover makes the
// cover picture (reel-cover-<lang>.png), ?t=5 shows one moment only.
// Only reachable from this computer.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const PORT = 4400;
const file = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));

const FILES = {
  '/': ['scripts/reel/reel.html', 'text/html'],
  '/mp4.mjs': ['scripts/reel/mp4.mjs', 'text/javascript'],
  '/font/barlow.woff2': ['node_modules/@fontsource/barlow-condensed/files/barlow-condensed-latin-700-normal.woff2', 'font/woff2'],
  '/font/plex.woff2': ['node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2', 'font/woff2'],
};
const SAVES = Object.fromEntries(
  ['reel-en.mp4', 'reel-nl.mp4', 'reel-cover-en.png', 'reel-cover-nl.png'].map((name) => [`/save/${name}`, name]),
);

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const save = SAVES[pathname];
  if (req.method === 'POST' && save && req.headers.origin === `http://localhost:${PORT}`) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    mkdirSync(file('marketing/instagram'), { recursive: true });
    writeFileSync(file(`marketing/instagram/${save}`), body);
    console.log(`marketing/instagram/${save}  ${(body.length / 1e6).toFixed(1)} MB`);
    res.writeHead(204).end();
    return;
  }
  const found = FILES[pathname];
  if (req.method !== 'GET' || !found) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': found[1], 'cache-control': 'no-store' }).end(readFileSync(file(found[0])));
}).listen(PORT, 'localhost', () => console.log(`Open http://localhost:${PORT} (English) or http://localhost:${PORT}/?lang=nl (Dutch)`));
