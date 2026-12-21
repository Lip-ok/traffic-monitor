import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const payload = Buffer.alloc(8192, 0x61);
export const compressedBytes = gzipSync(Buffer.alloc(18_000, 0x61)).length;
const page = `<!doctype html><meta charset="utf-8"><title>Traffic Monitor test</title>
<link rel="icon" href="data:,"><h1>Проверка Traffic Monitor</h1>
<button id="sized">GET 8192 B</button> <button id="upload">POST 4096 B</button>
<button id="stream">Chunked 8192 B</button> <button id="cache">Кеш</button>
<button id="gzip">Gzip</button> <button id="redirect">Редирект</button>
<output id="result"></output>
<script>
  const routes = { sized: '/sized', upload: '/upload', stream: '/stream', cache: '/cache',
    gzip: '/gzip', redirect: '/redirect' };
  document.addEventListener('click', async event => {
    const id = event.target.id;
    if (!routes[id]) return;
    try {
      const request = id === 'upload' ? { method: 'POST', body: new Uint8Array(4096) } : {};
      const response = await fetch(routes[id], request);
      document.querySelector('output').textContent = ' Статус ' + response.status +
        ', тело после декодирования: ' + (await response.arrayBuffer()).byteLength + ' B';
    } catch (error) {
      document.querySelector('output').textContent = error.message;
    }
  });
</script>`;

export async function fixture(port = 0) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const send = (data, headers = {}) => response.writeHead(200, {
      'Cache-Control': 'no-store', 'Content-Length': data.length, ...headers
    }).end(data);
    if (url.pathname === '/sized') return send(payload, { 'Content-Type': 'image/png' });
    if (url.pathname === '/cache') {
      return send(payload, { 'Cache-Control': 'public, max-age=600', 'Content-Type': 'application/octet-stream' });
    }
    if (url.pathname === '/validate') {
      if (request.headers['if-none-match'] === '"fixture"') {
        return response.writeHead(304, { ETag: '"fixture"', 'Content-Length': payload.length }).end();
      }
      return send(payload, { ETag: '"fixture"', 'Cache-Control': 'no-cache' });
    }
    if (url.pathname === '/stream') {
      response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      response.write(payload.subarray(0, 4096));
      setTimeout(() => response.end(payload.subarray(4096)), 25);
      return;
    }
    if (url.pathname === '/gzip') {
      return send(gzipSync(Buffer.alloc(18_000, 0x61)), { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' });
    }
    if (url.pathname === '/upload') {
      let received = 0;
      request.on('data', chunk => { received += chunk.length; });
      request.on('end', () => {
        response.writeHead(received === 4096 ? 204 : 400, { 'Cache-Control': 'no-store' }).end();
      });
      return;
    }
    if (url.pathname === '/cors') {
      const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-Traffic-Test' };
      if (request.method === 'OPTIONS') return response.writeHead(204, headers).end();
      return send(payload, headers);
    }
    if (url.pathname === '/redirect' || url.pathname === '/cross') {
      const target = url.pathname === '/cross' ? `http://localhost:${server.address().port}/` : '/sized';
      return response.writeHead(302, { Location: target, 'Cache-Control': 'no-store', 'Content-Length': 0 }).end();
    }
    if (url.pathname === '/abort') {
      response.writeHead(200, { 'Content-Length': 80_000, 'Cache-Control': 'no-store' });
      response.write(payload, () => response.destroy());
      return;
    }
    return send(Buffer.from(page), { 'Content-Type': 'text/html; charset=utf-8' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, close: () => new Promise(resolve => server.close(resolve)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { origin } = await fixture(Number(process.env.PORT ?? 8787));
  console.log(`Откройте ${origin}/`);
}
