import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';

async function runElectronSmokeTest(): Promise<void> {
  const desktopRoot = path.resolve(__dirname, '../..');
  const baseTmp = path.join(desktopRoot, '.tmp-smoke');
  fs.mkdirSync(baseTmp, { recursive: true });
  const userDataTmp = fs.mkdtempSync(path.join(baseTmp, 'run-'));

  const mockServer = http.createServer((req, res) => {
    const url = req.url || '/';
    res.setHeader('Content-Type', 'application/json');

    if (url === '/api/auth/rootadmin' && req.method === 'POST') {
      res.writeHead(200);
      res.end(JSON.stringify({ message: 'ok' }));
      return;
    }
    if (url === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200);
      res.end(JSON.stringify({ access_token: 'smoke-jwt', token_type: 'bearer' }));
      return;
    }
    if (url === '/api/auth/me') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          id: '00000000-0000-0000-0000-000000000001',
          username: 'admin',
          email: 'admin@smartcampus.local',
          full_name: 'Smoke Admin',
          role: 'admin',
          is_active: true,
          is_locked: false,
        }),
      );
      return;
    }
    if (url.startsWith('/api/recommendations/hitl/status')) {
      res.writeHead(200);
      res.end(JSON.stringify({ hitl_enabled: true }));
      return;
    }
    if (url.startsWith('/api/rooms')) {
      res.writeHead(200);
      res.end(
        JSON.stringify([
          {
            id: '11111111-1111-1111-1111-111111111111',
            name: 'Phong 402',
            building: 'A',
            floor: 4,
            capacity: 40,
            mode: 'LECTURE',
            temperature: 26.4,
            humidity: 58.0,
            co2: 610,
            occupancy: 25,
            door_locked: false,
            fan_on: true,
          },
        ]),
      );
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify([]));
  });

  const wss = new WebSocketServer({ noServer: true });
  mockServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'connected', user: 'admin', role: 'admin' }));
    });
  });

  const mockPort = await new Promise<number>((resolve) => {
    mockServer.listen(0, '127.0.0.1', () => {
      const addr = mockServer.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electronBinary = require('electron') as string;
    const entryMain = path.join(desktopRoot, 'dist-electron', 'src', 'main.js');

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        electronBinary,
        [
          entryMain,
          '--smoke-test',
          `--user-data-dir=${userDataTmp}`,
          `--smartcampus-userdata=${userDataTmp}`,
        ],
        {
          cwd: desktopRoot,
          env: {
            ...process.env,
            SMARTCAMPUS_API_URL: `http://127.0.0.1:${mockPort}`,
            SMARTCAMPUS_WS_URL: `ws://127.0.0.1:${mockPort}`,
            APP_ENV: 'development',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      child.stdout.on('data', (d) => stdoutChunks.push(d.toString('utf-8')));
      child.stderr.on('data', (d) => stderrChunks.push(d.toString('utf-8')));
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });

    const fullOut = stdoutChunks.join('\n');
    const jsonLine = fullOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('{"smoke":"ok"'));

    assert.equal(
      exitCode,
      0,
      `Electron exited with ${exitCode}. Stderr: ${stderrChunks.join('')}`,
    );
    assert.ok(jsonLine, `Expected smoke JSON output, got stdout: ${fullOut}`);
    const parsed = JSON.parse(jsonLine) as {
      smoke: string;
      entryUrl: string;
      renderedChars: number;
    };
    assert.equal(parsed.smoke, 'ok');
    assert.match(parsed.entryUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(
      parsed.renderedChars > 100,
      `Expected React #root to render >100 chars, got ${parsed.renderedChars}`,
    );

    console.log(
      `[E2E Smoke PASS] Electron booted ${parsed.entryUrl} and rendered ${parsed.renderedChars} chars of React 19 Digital Twin UI.`,
    );
  } finally {
    wss.clients.forEach((c) => c.terminate());
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => mockServer.close(() => r()));
    fs.rmSync(userDataTmp, { recursive: true, force: true });
  }
}

void runElectronSmokeTest().catch((err) => {
  console.error('[E2E Smoke FAIL]', err);
  process.exit(1);
});
