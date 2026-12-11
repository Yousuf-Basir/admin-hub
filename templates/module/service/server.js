import http from 'node:http';
import * as fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';

const expected = Buffer.from(fs.readFileSync(process.env.TOKEN_FILE, 'utf8').trim());
const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };

http.createServer((req, res) => {
  const given = Buffer.from(String(req.headers['x-module-token'] ?? ''));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(res, 401, { error: 'Not authorised' });
  if (req.method === 'GET' && req.url === '/api/hello') return send(res, 200, { message: `Hello, ${req.headers['x-grafana-user'] ?? 'admin'}` });
  return send(res, 404, { error: 'Not found' });
}).listen(Number(process.env.PORT ?? 3050), process.env.HOST ?? '127.0.0.1');
