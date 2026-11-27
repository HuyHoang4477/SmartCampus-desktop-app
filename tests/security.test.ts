import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ConfigManager } from '../src/config';
import { sanitizeCsvFilename } from '../src/downloads';
import { LoopbackProxyServer } from '../src/proxy';
import {
  AlertDeduplicator,
  type CipherBackend,
  createProductionApiGuard,
  SecureSessionVault,
} from '../src/security';

class MockDpapiCipher implements CipherBackend {
  public available = true;

  public isEncryptionAvailable(): boolean {
    return this.available;
  }

  public encryptString(plainText: string): Buffer {
    // Simple XOR transform simulating OS DPAPI binary blob (not readable as plaintext)
    const src = Buffer.from(plainText, 'utf-8');
    const out = Buffer.alloc(src.length);
    for (let i = 0; i < src.length; i++) {
      out[i] = src[i] ^ 0xa5;
    }
    return out;
  }

  public decryptString(encrypted: Buffer): string {
    const out = Buffer.alloc(encrypted.length);
    for (let i = 0; i < encrypted.length; i++) {
      out[i] = encrypted[i] ^ 0xa5;
    }
    return out.toString('utf-8');
  }
}

describe('Security Vault, Production Guard, CSV Sanitizer & Alert Deduplicator (Phase 3)', () => {
  let tmpDir = '';
  let mockUpstream: http.Server;
  let upstreamPort = 0;
  let cfg: ConfigManager;
  let proxy: LoopbackProxyServer;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcampus-sec-test-'));
    const staticDir = path.join(tmpDir, 'dist-renderer');
    fs.mkdirSync(staticDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<html><body>OK</body></html>');

    mockUpstream = http.createServer((req, res) => {
      if (req.url === '/api/auth/rootadmin') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Root admin created' }));
        return;
      }
      if (req.url === '/api/auth/login') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'real-operator-jwt', token_type: 'bearer' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    upstreamPort = await new Promise<number>((resolve) => {
      mockUpstream.listen(0, '127.0.0.1', () => {
        const addr = mockUpstream.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    cfg = new ConfigManager(tmpDir, {
      SMARTCAMPUS_API_URL: `http://127.0.0.1:${upstreamPort}`,
      APP_ENV: 'production',
    });

    proxy = new LoopbackProxyServer(cfg, staticDir, {
      beforeApiRequest: createProductionApiGuard(cfg),
    });
    await proxy.start(0);
  });

  after(async () => {
    await proxy.stop();
    await new Promise<void>((r) => mockUpstream.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('encrypts JWT and user profile on disk via DPAPI backend and wipes cleanly on logout', () => {
    const vaultDir = path.join(tmpDir, 'vault-dpapi');
    const dpapi = new MockDpapiCipher();
    const vault = new SecureSessionVault(vaultDir, dpapi);

    const sampleJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload';
    const sampleUser = JSON.stringify({ id: 'u-1', username: 'admin', role: 'admin' });
    vault.saveSession(sampleJwt, sampleUser);

    const rawBin = fs.readFileSync(path.join(vaultDir, 'secure-session.bin'));
    assert.equal(rawBin[0], 0x01, 'Should use primary DPAPI mode byte 0x01');
    assert.equal(
      rawBin.toString('utf-8').includes(sampleJwt),
      false,
      'Plaintext JWT must never appear on disk',
    );

    const loaded = vault.loadSession();
    assert.ok(loaded);
    assert.equal(loaded.token, sampleJwt);
    assert.equal(loaded.userJson, sampleUser);

    vault.clearSession();
    assert.equal(vault.loadSession(), null);
    assert.equal(fs.existsSync(path.join(vaultDir, 'secure-session.bin')), false);
  });

  it('falls back to AES-256-GCM encrypted storage when OS keyring is unavailable', () => {
    const vaultDir = path.join(tmpDir, 'vault-fallback');
    const unavailableDpapi = new MockDpapiCipher();
    unavailableDpapi.available = false;

    const vault = new SecureSessionVault(vaultDir, unavailableDpapi);
    vault.saveSession('fallback-jwt-token', '{"username":"lecturer01"}');

    const rawBin = fs.readFileSync(path.join(vaultDir, 'secure-session.bin'));
    assert.equal(rawBin[0], 0x02, 'Should mark fallback AES-256-GCM mode 0x02');
    assert.equal(rawBin.toString('utf-8').includes('fallback-jwt-token'), false);

    const restored = vault.loadSession();
    assert.equal(restored?.token, 'fallback-jwt-token');
  });

  it('blocks /api/auth/rootadmin and auto-demo login in production while allowing manual login', async () => {
    // 1. /api/auth/rootadmin must be blocked with 403 in production
    const rootAdminRes = await fetch(`${proxy.origin}/api/auth/rootadmin`, {
      method: 'POST',
    });
    assert.equal(rootAdminRes.status, 403);

    // 2. Startup auto-demo login (tagged by preload when LoginModal is closed) must be rejected with 401
    const autoDemoRes = await fetch(`${proxy.origin}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-smartcampus-auto-demo': '1',
      },
      body: 'username=admin&password=admin123456',
    });
    assert.equal(autoDemoRes.status, 401);

    // 3. Real operator manual login (without auto-demo header) succeeds normally
    const manualLoginRes = await fetch(`${proxy.origin}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'username=admin&password=admin123456',
    });
    assert.equal(manualLoginRes.status, 200);
    const body = (await manualLoginRes.json()) as { access_token: string };
    assert.equal(body.access_token, 'real-operator-jwt');

    // 4. Switching back to development allows /api/auth/rootadmin for local demo convenience
    cfg.update({ appEnv: 'development' });
    const devRootRes = await fetch(`${proxy.origin}/api/auth/rootadmin`, {
      method: 'POST',
    });
    assert.equal(devRootRes.status, 200);
  });

  it('sanitizes CSV export filenames against traversal and illegal Windows characters', () => {
    const fixedDate = new Date('2026-11-27T10:00:00.000Z');
    assert.equal(sanitizeCsvFilename('', fixedDate), 'smartcampus_audit_logs_2026-11-27.csv');
    assert.equal(
      sanitizeCsvFilename('../../etc/passwd', fixedDate),
      'passwd.csv',
    );
    assert.equal(
      sanitizeCsvFilename('audit:report*2026?.csv', fixedDate),
      'audit_report_2026_.csv',
    );
  });

  it('extracts and deduplicates EMERGENCY FSM and system_alert notifications', () => {
    const dedup = new AlertDeduplicator(5000);

    const emergencyMsg = {
      type: 'room_mode_changed',
      room_id: '11111111-1111-1111-1111-111111111111',
      mode: 'EMERGENCY',
    };
    const first = dedup.evaluate(emergencyMsg, 1000);
    assert.ok(first);
    assert.equal(first.severity, 'critical');
    assert.match(first.title, /EMERGENCY/);

    // Duplicate within 5s cooldown -> suppressed
    const duplicate = dedup.evaluate(emergencyMsg, 3500);
    assert.equal(duplicate, null);

    // After 5s cooldown -> allowed again
    const afterCooldown = dedup.evaluate(emergencyMsg, 6500);
    assert.ok(afterCooldown);

    // Normal LECTURE transition -> does not spam OS notifications
    assert.equal(
      dedup.evaluate({ type: 'room_mode_changed', room_id: 'r1', mode: 'LECTURE' }, 7000),
      null,
    );
  });
});
