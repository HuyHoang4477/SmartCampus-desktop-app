import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { URL } from 'node:url';
import type { Duplex } from 'node:stream';
import type { ConfigManager } from './config';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.csv': 'text/csv; charset=utf-8',
};

export interface ProxyHooks {
  /**
   * Optional interceptor before forwarding /api/* requests.
   * Return true if the hook already wrote a response and blocked forwarding.
   */
  beforeApiRequest?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
  /**
   * Optional observer called whenever a JSON text frame arrives from Backend /ws/campus.
   */
  onServerWsMessage?: (payload: Record<string, unknown>) => void;
}

/**
 * Lightweight RFC 6455 unmasked server-to-client text frame parser.
 * Because we strip Sec-WebSocket-Extensions on upgrade, upstream FastAPI sends plain unmasked UTF-8 frames.
 */
class WsServerFrameTap {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly onJsonMessage: (msg: Record<string, unknown>) => void) {}

  public push(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const firstByte = this.buffer[0];
      const secondByte = this.buffer[1];
      const opcode = firstByte & 0x0f;
      const isMasked = (secondByte & 0x80) !== 0;
      let payloadLength = secondByte & 0x7f;
      let offset = 2;

      if (payloadLength === 126) {
        if (this.buffer.length < 4) return;
        payloadLength = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(16 * 1024 * 1024)) {
          this.buffer = Buffer.alloc(0);
          return;
        }
        payloadLength = Number(bigLen);
        offset = 10;
      }

      if (isMasked) {
        offset += 4;
      }

      const totalFrameLen = offset + payloadLength;
      if (this.buffer.length < totalFrameLen) {
        return;
      }

      if (opcode === 0x01 && !isMasked) {
        const payloadBuf = this.buffer.subarray(offset, totalFrameLen);
        try {
          const parsed = JSON.parse(payloadBuf.toString('utf-8'));
          if (parsed && typeof parsed === 'object') {
            this.onJsonMessage(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore fragmented or non-JSON text frames
        }
      }

      this.buffer = this.buffer.subarray(totalFrameLen);
    }
  }
}

export class LoopbackProxyServer {
  private server: http.Server | null = null;
  private activeSockets = new Set<Duplex>();
  private boundPort = 0;

  constructor(
    private readonly configManager: ConfigManager,
    private readonly staticDir: string,
    private readonly hooks: ProxyHooks = {},
  ) {}

  public get origin(): string {
    if (!this.boundPort) {
      throw new Error('LoopbackProxyServer has not been started yet');
    }
    return `http://127.0.0.1:${this.boundPort}`;
  }

  public get port(): number {
    return this.boundPort;
  }

  public async start(preferredPort = 0): Promise<string> {
    if (this.server && this.boundPort > 0) {
      return this.origin;
    }

    const srv = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });

    srv.on('connection', (socket) => {
      this.activeSockets.add(socket);
      socket.on('close', () => this.activeSockets.delete(socket));
    });

    srv.on('upgrade', (req, socket, head) => {
      this.handleWebSocketUpgrade(req, socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(preferredPort, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
          this.server = srv;
          resolve();
        } else {
          reject(new Error('Failed to bind loopback proxy server'));
        }
      });
    });

    return this.origin;
  }

  public async stop(): Promise<void> {
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();

    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;

    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const rawUrl = req.url || '/';
    if (rawUrl.startsWith('/api/') || rawUrl === '/api' || rawUrl === '/auth/login') {
      this.forwardApiRequest(req, res);
      return;
    }

    this.serveStaticAsset(rawUrl, req.method || 'GET', res);
  }

  private forwardApiRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.hooks.beforeApiRequest && this.hooks.beforeApiRequest(req, res)) {
      return;
    }

    let upstreamBase: URL;
    try {
      upstreamBase = new URL(this.configManager.get().apiUrl);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ detail: `Invalid SMARTCAMPUS_API_URL: ${String(err)}` }));
      return;
    }

    const targetPath =
      upstreamBase.pathname.replace(/\/+$/, '') + (req.url || '/');
    const isHttps = upstreamBase.protocol === 'https:';
    const transport = isHttps ? https : http;
    const port = upstreamBase.port ? Number(upstreamBase.port) : isHttps ? 443 : 80;

    const outgoingHeaders: http.OutgoingHttpHeaders = { ...req.headers };
    outgoingHeaders.host = upstreamBase.host;
    outgoingHeaders['x-forwarded-host'] = req.headers.host || `127.0.0.1:${this.boundPort}`;
    outgoingHeaders['x-forwarded-proto'] = 'http';

    const proxyReq = transport.request(
      {
        protocol: upstreamBase.protocol,
        hostname: upstreamBase.hostname,
        port,
        method: req.method || 'GET',
        path: targetPath,
        headers: outgoingHeaders,
        timeout: 30000,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('Upstream request timed out'));
    });

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            detail: `Không thể kết nối tới SmartCampus Backend (${upstreamBase.origin}): ${err.message}`,
          }),
        );
      } else {
        res.destroy();
      }
    });

    req.pipe(proxyReq);
  }

  private handleWebSocketUpgrade(
    req: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): void {
    const rawUrl = req.url || '/';
    if (!rawUrl.startsWith('/ws/') && rawUrl !== '/ws') {
      clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    let wsBase: URL;
    try {
      wsBase = new URL(this.configManager.get().wsUrl);
    } catch {
      clientSocket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const isSecure = wsBase.protocol === 'wss:';
    const port = wsBase.port ? Number(wsBase.port) : isSecure ? 443 : 80;
    const targetPath = wsBase.pathname.replace(/\/+$/, '') + rawUrl;

    const connectUpstream = (): net.Socket => {
      if (isSecure) {
        return tls.connect({
          host: wsBase.hostname,
          port,
          servername: wsBase.hostname,
        });
      }
      return net.connect({ host: wsBase.hostname, port });
    };

    const upstreamSocket = connectUpstream();
    this.activeSockets.add(clientSocket);
    this.activeSockets.add(upstreamSocket);

    const cleanup = () => {
      this.activeSockets.delete(clientSocket);
      this.activeSockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.on('error', () => {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } catch {
          // ignore write error
        }
      }
      cleanup();
    });

    clientSocket.on('error', cleanup);
    upstreamSocket.on('close', cleanup);
    clientSocket.on('close', cleanup);

    upstreamSocket.once('connect', () => {
      const headerLines: string[] = [`GET ${targetPath} HTTP/1.1`, `Host: ${wsBase.host}`];

      for (const [key, val] of Object.entries(req.headers)) {
        if (val === undefined) continue;
        const lower = key.toLowerCase();
        // Skip host & permessage-deflate so frames remain plain UTF-8 for optional alert inspection
        if (lower === 'host' || lower === 'sec-websocket-extensions') continue;
        if (Array.isArray(val)) {
          for (const item of val) {
            headerLines.push(`${key}: ${item}`);
          }
        } else {
          headerLines.push(`${key}: ${val}`);
        }
      }
      headerLines.push('', '');

      upstreamSocket.write(headerLines.join('\r\n'));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }

      if (this.hooks.onServerWsMessage) {
        let handshakeDone = false;
        let headerBuf = Buffer.alloc(0);
        const tap = new WsServerFrameTap(this.hooks.onServerWsMessage);

        upstreamSocket.on('data', (chunk: Buffer) => {
          if (!handshakeDone) {
            headerBuf = Buffer.concat([headerBuf, chunk]);
            const sepIdx = headerBuf.indexOf('\r\n\r\n');
            if (sepIdx !== -1) {
              handshakeDone = true;
              const remaining = headerBuf.subarray(sepIdx + 4);
              headerBuf = Buffer.alloc(0);
              if (remaining.length > 0) {
                tap.push(remaining);
              }
            }
          } else {
            tap.push(chunk);
          }
        });
      }

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
  }

  private serveStaticAsset(
    rawUrl: string,
    method: string,
    res: http.ServerResponse,
  ): void {
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let decodedPathname = '/';
    try {
      const parsed = new URL(rawUrl, 'http://127.0.0.1');
      decodedPathname = decodeURIComponent(parsed.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const resolvedRoot = path.resolve(this.staticDir);
    const relativeTarget = decodedPathname.replace(/^\/+/, '');
    const candidatePath = path.resolve(resolvedRoot, relativeTarget || 'index.html');

    // Strict path traversal protection
    const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    if (candidatePath !== resolvedRoot && !candidatePath.startsWith(rootWithSep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let fileToServe = candidatePath;
    if (!fs.existsSync(fileToServe) || fs.statSync(fileToServe).isDirectory()) {
      // If requesting a missing asset with an explicit file extension (e.g. .js/.css), return 404;
      // otherwise SPA fallback to index.html
      const ext = path.extname(decodedPathname);
      if (ext && ext !== '.html') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      fileToServe = path.join(resolvedRoot, 'index.html');
    }

    if (!fs.existsSync(fileToServe)) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Renderer bundle not found. Run npm run build:renderer first.');
      return;
    }

    const ext = path.extname(fileToServe).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const stat = fs.statSync(fileToServe);

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });

    if (method === 'HEAD') {
      res.end();
      return;
    }

    fs.createReadStream(fileToServe).pipe(res);
  }
}
