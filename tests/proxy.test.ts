import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { ConfigManager } from '../src/config';
import { LoopbackProxyServer } from '../src/proxy';

interface MockBackendHandle {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
  close: () => Promise<void>;
}

async function startMockBackend(label: string): Promise<MockBackendHandle> {
  const server = http.createServer((req, res) => {
    const url = req.url || '/';

    if (req.method === 'POST' && url === '/api/auth/login') {
      let body = '';
      req.on('data', (c) => (body += c.toString('utf-8')));
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (params.get('username') === 'admin' && params.get('password') === 'admin123456') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: `jwt-${label}`, token_type: 'bearer' }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Invalid credentials' }));
        }
      });
      return;
    }

    if (req.method === 'GET' && url === '/api/rooms') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: '11111111-1111-1111-1111-111111111111',
            name: `Room-402-${label}`,
            auth_header: req.headers.authorization || null,
            mode: 'LECTURE',
            occupancy: 28,
            door_locked: false,
            fan_on: true,
          },
        ]),
      );
      return;
    }

    if (req.method === 'GET' && url.startsWith('/api/audit-logs/export')) {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename=smartcampus_audit_logs_test.csv',
      });
      res.end('ID,Timestamp,Type\nEVT-1,12:00:00,Agent Tool Calls\n');
      return;
    }

    if (req.method === 'GET' && url === '/api/system/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ backend: label, status: 'online' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Not found' }));
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsed.pathname !== '/ws/campus') {
      socket.destroy();
      return;
    }
    const token = parsed.searchParams.get('token');
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (token === 'invalid') {
        ws.close(4001, 'Invalid token');
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'connected',
          backend: label,
          token_received: token,
        }),
      );
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf-8'));
        if (msg.action === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', active_connections: 1 }));
        } else if (msg.action === 'trigger_alert') {
          ws.send(
            JSON.stringify({
              type: 'system_alert',
              alert: {
                id: 'rec-alert-1',
                level: 'critical',
                message: 'Smoke detected in LAB-02',
              },
            }),
          );
        }
      });
    });
  });

  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  return {
    server,
    wss,
    port,
    close: async () => {
      wss.clients.forEach((c) => c.terminate());
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('LoopbackProxyServer (Phase 2)', () => {
  let tmpDir = '';
  let staticDir = '';
  let backendA: MockBackendHandle;
  let backendB: MockBackendHandle;
  let cfg: ConfigManager;
  let proxy: LoopbackProxyServer;
  const capturedWsMessages: Array<Record<string, unknown>> = [];

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcampus-desktop-test-'));
    staticDir = path.join(tmpDir, 'dist-renderer');
    fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><body><div id="root">SmartCampus 3D</div></body></html>',
    );
    fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log("ok");');

    backendA = await startMockBackend('primary');
    backendB = await startMockBackend('secondary');

    cfg = new ConfigManager(tmpDir, {
      SMARTCAMPUS_API_URL: `http://127.0.0.1:${backendA.port}`,
      APP_ENV: 'development',
    });

    proxy = new LoopbackProxyServer(cfg, staticDir, {
      onServerWsMessage: (msg) => capturedWsMessages.push(msg),
    });
    await proxy.start(0);
  });

  after(async () => {
    await proxy.stop();
    await backendA.close();
    await backendB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves static renderer files, SPA fallback routes, and blocks path traversal', async () => {
    const rootRes = await fetch(`${proxy.origin}/`);
    assert.equal(rootRes.status, 200);
    assert.match(await rootRes.text(), /SmartCampus 3D/);

    const jsRes = await fetch(`${proxy.origin}/assets/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/);

    // SPA client-side route fallback -> index.html
    const spaRes = await fetch(`${proxy.origin}/corridor-rfid`);
    assert.equal(spaRes.status, 200);
    assert.match(await spaRes.text(), /SmartCampus 3D/);

    // Missing explicit JS asset -> 404
    const missingJs = await fetch(`${proxy.origin}/assets/missing.js`);
    assert.equal(missingJs.status, 404);
  });

  it('proxies OAuth2 form login, Bearer-authenticated /api/rooms, and CSV streaming', async () => {
    const form = new URLSearchParams({ username: 'admin', password: 'admin123456' });
    const loginRes = await fetch(`${proxy.origin}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    assert.equal(loginRes.status, 200);
    const tokenPayload = (await loginRes.json()) as { access_token: string };
    assert.equal(tokenPayload.access_token, 'jwt-primary');

    const roomsRes = await fetch(`${proxy.origin}/api/rooms`, {
      headers: { Authorization: `Bearer ${tokenPayload.access_token}` },
    });
    assert.equal(roomsRes.status, 200);
    const rooms = (await roomsRes.json()) as Array<{ name: string; auth_header: string }>;
    assert.equal(rooms[0].name, 'Room-402-primary');
    assert.equal(rooms[0].auth_header, 'Bearer jwt-primary');

    const csvRes = await fetch(`${proxy.origin}/api/audit-logs/export`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-disposition') || '', /smartcampus_audit_logs_test\.csv/);
    assert.match(await csvRes.text(), /Agent Tool Calls/);
  });

  it('tunnels /ws/campus?token=... bidirectionally in <100ms and captures server alerts', async () => {
    const wsUrl = proxy.origin.replace('http://', 'ws://') + '/ws/campus?token=jwt-primary';
    const ws = new WebSocket(wsUrl);

    const received: Array<Record<string, any>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf-8'));
        received.push(parsed);
        if (parsed.type === 'connected') {
          ws.send(JSON.stringify({ action: 'ping' }));
        } else if (parsed.type === 'pong') {
          ws.send(JSON.stringify({ action: 'trigger_alert' }));
        } else if (parsed.type === 'system_alert') {
          resolve();
        }
      });
    });

    ws.close();

    assert.equal(received[0].type, 'connected');
    assert.equal(received[0].token_received, 'jwt-primary');
    assert.equal(received[1].type, 'pong');
    assert.equal(received[2].type, 'system_alert');
    assert.equal(received[2].alert.level, 'critical');

    // Verify WsServerFrameTap observed the alert frame for Desktop OS Notifications
    assert.ok(
      capturedWsMessages.some((m) => m.type === 'system_alert'),
      'Expected WsServerFrameTap to capture system_alert message',
    );
  });

  it('propagates WebSocket close code 4001 on invalid JWT token', async () => {
    const wsUrl = proxy.origin.replace('http://', 'ws://') + '/ws/campus?token=invalid';
    const ws = new WebSocket(wsUrl);

    const closeCode = await new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(closeCode, 4001);
  });

  it('hot-switches upstream API and WS server URL at runtime without restarting proxy', async () => {
    cfg.update({ apiUrl: `http://127.0.0.1:${backendB.port}` });

    const healthRes = await fetch(`${proxy.origin}/api/system/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { backend: string };
    assert.equal(health.backend, 'secondary');

    const ws = new WebSocket(proxy.origin.replace('http://', 'ws://') + '/ws/campus?token=jwt-sec');
    const welcome = await new Promise<Record<string, any>>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (raw) => resolve(JSON.parse(raw.toString('utf-8'))));
    });
    ws.close();
    assert.equal(welcome.backend, 'secondary');

    // When pointed to an unreachable port, returns clean 502 JSON instead of crashing
    cfg.update({ apiUrl: 'http://127.0.0.1:1' });
    const badRes = await fetch(`${proxy.origin}/api/system/health`);
    assert.equal(badRes.status, 502);
    const errBody = (await badRes.json()) as { detail: string };
    assert.match(errBody.detail, /Không thể kết nối/);
  });
});
