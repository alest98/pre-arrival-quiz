// Serves the two house-rules files locally, so the app can be tried before they are published.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const PORT = 4000;
const FILES = ['house-rules-harbor-lofts.md', 'house-rules-pine-court.md'];

createServer((request, response) => {
  const file = FILES.find((name) => request.url === `/${name}`);
  if (!file) return void response.writeHead(404).end();
  const body = readFileSync(join(import.meta.dirname, '..', 'docs', file));
  response.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' }).end(body);
}).listen(PORT, '127.0.0.1', () => {
  for (const file of FILES) console.log(`http://127.0.0.1:${PORT}/${file}`);
});
