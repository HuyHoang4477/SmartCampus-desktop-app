import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const desktopDir = path.resolve(import.meta.dirname, '..');
const assetsDir = path.join(desktopDir, 'assets');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function buildSmartCampusPng(size = 256) {
  // Raw scanlines: each row has 1 filter byte (0) + size * 4 RGBA bytes
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(size * stride, 0);
  const pad = Math.round(size * 0.08);
  const radius = Math.round(size * 0.18);

  const insideRoundedRect = (x, y) => {
    if (x < pad || x >= size - pad || y < pad || y >= size - pad) return false;
    const left = pad + radius;
    const right = size - pad - radius - 1;
    const top = pad + radius;
    const bottom = size - pad - radius - 1;
    const dx = x < left ? left - x : x > right ? x - right : 0;
    const dy = y < top ? top - y : y > bottom ? y - bottom : 0;
    return dx * dx + dy * dy <= radius * radius;
  };

  for (let y = 0; y < size; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // Filter type 0 (None)
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      if (!insideRoundedRect(x, y)) continue;

      const nx = x / size;
      const ny = y / size;

      // Stylized 3D campus towers glyph in crisp white + cyan accent on Royal Blue gradient
      const inLeftTower = nx >= 0.25 && nx <= 0.37 && ny >= 0.34 && ny <= 0.74;
      const inCenterTower = nx >= 0.43 && nx <= 0.57 && ny >= 0.22 && ny <= 0.74;
      const inRightTower = nx >= 0.63 && nx <= 0.75 && ny >= 0.38 && ny <= 0.74;
      const inBase = nx >= 0.20 && nx <= 0.80 && ny >= 0.74 && ny <= 0.80;
      const inSignalDot =
        (nx - 0.5) * (nx - 0.5) + (ny - 0.15) * (ny - 0.15) <= 0.032 * 0.032;

      if (inSignalDot) {
        raw[px] = 55;
        raw[px + 1] = 191;
        raw[px + 2] = 138;
        raw[px + 3] = 255;
      } else if (inLeftTower || inCenterTower || inRightTower || inBase) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        // Deep Navy -> Royal Blue vertical gradient
        const t = (y - pad) / (size - pad * 2);
        raw[px] = Math.round(22 + 22 * (1 - t));
        raw[px + 1] = Math.round(58 + 64 * (1 - t));
        raw[px + 2] = Math.round(148 + 88 * (1 - t));
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type 1 = ICO
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry[0] = 0; // 0 means 256px width
  entry[1] = 0; // 0 means 256px height
  entry[2] = 0; // palette
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // 32 bpp
  entry.writeUInt32LE(pngBuf.length, 8); // size of PNG payload
  entry.writeUInt32LE(6 + 16, 12); // offset

  return Buffer.concat([header, entry, pngBuf]);
}

fs.mkdirSync(assetsDir, { recursive: true });
const png = buildSmartCampusPng(256);
const ico = wrapPngAsIco(png);

fs.writeFileSync(path.join(assetsDir, 'icon.png'), png);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);
console.log('[generate-icon] Generated assets/icon.png and assets/icon.ico');
