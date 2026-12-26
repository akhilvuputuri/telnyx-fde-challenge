import * as http from 'node:http';
import { randomUUID } from 'node:crypto';

const startedAt = Date.now();

function log(level: 'info' | 'error', event: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...fields,
    })
  );
}

const server = http.createServer(async (req: http.IncomingMessage, res: http.ServerResponse) => {
  const requestId = randomUUID();
  const t0 = Date.now();
  const path = req.url?.split('?')[0] ?? '/';

  if (req.method === 'GET' && (req.url === '/health' || req.url?.startsWith('/health/'))) {
    res.writeHead(200);
    res.end();
    log('info', 'request', {
      request_id: requestId,
      method: req.method,
      path,
      status: 200,
      duration_ms: Date.now() - t0,
      uptime_ms: Date.now() - startedAt,
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, request_id: requestId }));
  log('info', 'request', {
    request_id: requestId,
    method: req.method,
    path,
    status: 200,
    duration_ms: Date.now() - t0,
    uptime_ms: Date.now() - startedAt,
  });
});

const port = process.env.PORT || 8080;
server.listen(port, () => {
  log('info', 'server_start', { port });
});
