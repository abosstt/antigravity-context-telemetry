import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = dirname(__dirname);
const EXT_DIR = __dirname;
const DIST_DIR = join(REPO_ROOT, 'dist');

const RUNTIME_ITEMS = ['plugin.json', 'hooks.json', 'hooks', 'assets', 'sidecars', 'README.md', 'LICENSE'];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function blendPixel(rgba, w, h, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= w || y >= h || a <= 0) return;
  const idx = (y * w + x) * 4;
  const sa = a / 255;
  const da = rgba[idx + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  rgba[idx] = clampByte((r * sa + rgba[idx] * da * (1 - sa)) / outA);
  rgba[idx + 1] = clampByte((g * sa + rgba[idx + 1] * da * (1 - sa)) / outA);
  rgba[idx + 2] = clampByte((b * sa + rgba[idx + 2] * da * (1 - sa)) / outA);
  rgba[idx + 3] = clampByte(outA * 255);
}

function drawRoundedRect(rgba, w, h, rx, ry, rw, rh, rad, color) {
  const x0 = Math.max(0, Math.floor(rx));
  const y0 = Math.max(0, Math.floor(ry));
  const x1 = Math.min(w - 1, Math.ceil(rx + rw));
  const y1 = Math.min(h - 1, Math.ceil(ry + rh));
  const [r, g, b, a = 255] = color;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const cx = Math.max(rx + rad, Math.min(rx + rw - rad, px));
      const cy = Math.max(ry + rad, Math.min(ry + rh - rad, py));
      const dist = Math.hypot(px - cx, py - cy) - rad;
      if (dist < 0.7) {
        const cov = Math.max(0, Math.min(1, 0.7 - dist));
        blendPixel(rgba, w, h, x, y, r, g, b, a * cov);
      }
    }
  }
}

function drawSegment(rgba, w, h, x1, y1, x2, y2, thickness, color) {
  const [r, g, b, a = 255] = color;
  const minX = Math.max(0, Math.floor(Math.min(x1, x2) - thickness - 2));
  const maxX = Math.min(w - 1, Math.ceil(Math.max(x1, x2) + thickness + 2));
  const minY = Math.max(0, Math.floor(Math.min(y1, y2) - thickness - 2));
  const maxY = Math.min(h - 1, Math.ceil(Math.max(y1, y2) + thickness + 2));
  const vx = x2 - x1;
  const vy = y2 - y1;
  const vLen2 = vx * vx + vy * vy || 1;
  const half = thickness / 2;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const t = Math.max(0, Math.min(1, ((px - x1) * vx + (py - y1) * vy) / vLen2));
      const dist = Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy)) - half;
      if (dist < 0.8) {
        const cov = Math.max(0, Math.min(1, 0.8 - dist));
        blendPixel(rgba, w, h, x, y, r, g, b, a * cov);
      }
    }
  }
}

function drawArc(rgba, w, h, cx, cy, radius, thickness, startDeg, endDeg, color) {
  const [r, g, b, a = 255] = color;
  const minX = Math.max(0, Math.floor(cx - radius - thickness - 2));
  const maxX = Math.min(w - 1, Math.ceil(cx + radius + thickness + 2));
  const minY = Math.max(0, Math.floor(cy - radius - thickness - 2));
  const maxY = Math.min(h - 1, Math.ceil(cy + radius + thickness + 2));
  const half = thickness / 2;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const dx = (x + 0.5) - cx;
      const dy = (y + 0.5) - cy;
      const distRing = Math.abs(Math.hypot(dx, dy) - radius) - half;
      if (distRing >= 0.8) continue;
      let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (deg < 0) deg += 360;
      const inArc = startDeg <= endDeg
        ? (deg >= startDeg && deg <= endDeg)
        : (deg >= startDeg || deg <= endDeg);
      if (!inArc) continue;
      const cov = Math.max(0, Math.min(1, 0.8 - distRing));
      blendPixel(rgba, w, h, x, y, r, g, b, a * cov);
    }
  }
}

async function createLogoPngBuffer() {
  const { deflateSync } = await import('node:zlib');
  const w = 128;
  const h = 128;
  const rgba = Buffer.alloc(w * h * 4);
  drawRoundedRect(rgba, w, h, 8, 8, 112, 112, 26, [15, 23, 42, 255]);
  drawRoundedRect(rgba, w, h, 14, 14, 100, 100, 22, [30, 41, 59, 255]);
  drawArc(rgba, w, h, 64, 68, 32, 8.5, 150, 390, [59, 130, 246, 255]);
  drawArc(rgba, w, h, 64, 68, 32, 8.5, 150, 318, [16, 185, 129, 255]);
  drawSegment(rgba, w, h, 64, 68, 84, 49, 7, [245, 158, 11, 255]);
  drawRoundedRect(rgba, w, h, 58, 62, 12, 12, 6, [59, 130, 246, 255]);
  drawRoundedRect(rgba, w, h, 32, 92, 64, 10, 5, [59, 130, 246, 70]);
  drawRoundedRect(rgba, w, h, 32, 92, 41, 10, 5, [16, 185, 129, 255]);

  const rawRows = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    const rowStart = y * (1 + w * 4);
    rawRows[rowStart] = 0;
    rgba.copy(rawRows, rowStart + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    writePngChunk('IHDR', ihdr),
    writePngChunk('IDAT', deflateSync(rawRows, { level: 9 })),
    writePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function dosDateTime(date) {
  const yr = Math.max(1980, date.getFullYear());
  const dosDate = ((yr - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosDate, dosTime };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf-8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const compData = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const flags = 0x0800;
    const { dosDate, dosTime } = dosDateTime(entry.mtime || new Date());

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compData.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function escapeXml(s) {
  return String(s ?? '').replace(/[<>&'"]/g, (ch) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  }[ch]));
}

function collectFilesRecursive(rootDir, baseDir = rootDir) {
  const out = [];
  for (const name of readdirSync(rootDir).sort()) {
    const full = join(rootDir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectFilesRecursive(full, baseDir));
    } else if (st.isFile()) {
      out.push({
        rel: relative(baseDir, full).replace(/\\/g, '/'),
        full,
        mtime: st.mtime,
      });
    }
  }
  return out;
}

function buildContentTypesXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".mjs" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".html" ContentType="text/html" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".txt" ContentType="text/plain" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
  <Override PartName="/extension/server/LICENSE" ContentType="text/plain" />
</Types>
`;
}

function buildVsixManifest(pkg) {
  const repoUrl = pkg.repository?.url || 'https://github.com/abosstt/antigravity-context-telemetry';
  const tags = Array.isArray(pkg.keywords) ? pkg.keywords.join(',') : 'antigravity,context,telemetry';
  const categories = Array.isArray(pkg.categories) ? pkg.categories.join(',') : 'Other';
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher)}" />
    <DisplayName>${escapeXml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(pkg.description)}</Description>
    <Tags>${escapeXml(tags)}</Tags>
    <Categories>${escapeXml(categories)}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(pkg.engines?.vscode || '^1.85.0')}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${escapeXml(repoUrl)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${escapeXml(repoUrl)}" />
    </Properties>
    <Icon>extension/media/logo.png</Icon>
    <License>extension/LICENSE.txt</License>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" d:Source="File" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" d:Source="File" Path="extension/media/logo.png" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" d:Source="File" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" d:Source="File" Path="extension/LICENSE.txt" Addressable="true" />
  </Assets>
</PackageManifest>
`;
}

async function main() {
  const pkg = JSON.parse(readFileSync(join(EXT_DIR, 'package.json'), 'utf-8'));
  const logoPngPath = join(EXT_DIR, 'media', 'logo.png');
  const logoPng = await createLogoPngBuffer();
  mkdirSync(dirname(logoPngPath), { recursive: true });
  writeFileSync(logoPngPath, logoPng);

  const stageDir = join(DIST_DIR, `.stage-context-telemetry-${process.pid}`);
  const extStage = join(stageDir, 'extension');
  const serverStage = join(extStage, 'server');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(serverStage, { recursive: true });
  mkdirSync(join(extStage, 'media'), { recursive: true });

  try {
    for (const f of ['package.json', 'extension.js']) {
      cpSync(join(EXT_DIR, f), join(extStage, f));
    }
    cpSync(join(EXT_DIR, 'media', 'icon.svg'), join(extStage, 'media', 'icon.svg'));
    cpSync(logoPngPath, join(extStage, 'media', 'logo.png'));
    cpSync(join(REPO_ROOT, 'README.md'), join(extStage, 'README.md'));
    if (existsSync(join(REPO_ROOT, 'LICENSE'))) {
      cpSync(join(REPO_ROOT, 'LICENSE'), join(extStage, 'LICENSE.txt'));
    } else {
      writeFileSync(join(extStage, 'LICENSE.txt'), 'MIT License\n', 'utf-8');
    }

    for (const item of RUNTIME_ITEMS) {
      const src = join(REPO_ROOT, item);
      if (!existsSync(src)) continue;
      cpSync(src, join(serverStage, item), {
        recursive: true,
        filter: (p) => {
          const norm = p.replace(/\\/g, '/');
          return !norm.endsWith('.test.mjs') && !norm.includes('/node_modules/') && !norm.includes('/sidecar_data/');
        },
      });
    }

    const shimDir = join(serverStage, 'node_modules', 'sidecar_sdk');
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(
      join(shimDir, 'package.json'),
      JSON.stringify({ name: 'sidecar_sdk', version: '1.0.0', type: 'module', main: './index.mjs', exports: './index.mjs' }, null, 2),
      'utf-8',
    );
    cpSync(join(EXT_DIR, 'sidecar-sdk-shim.mjs'), join(shimDir, 'index.mjs'));

    const files = collectFilesRecursive(extStage, stageDir);
    const entries = [
      { name: '[Content_Types].xml', data: Buffer.from(buildContentTypesXml(), 'utf-8') },
      { name: 'extension.vsixmanifest', data: Buffer.from(buildVsixManifest(pkg), 'utf-8') },
      ...files.map((f) => ({ name: f.rel, data: readFileSync(f.full), mtime: f.mtime })),
    ];

    mkdirSync(DIST_DIR, { recursive: true });
    const outName = `context-telemetry-ide-${pkg.version}.vsix`;
    const outPath = join(DIST_DIR, outName);
    writeFileSync(outPath, buildZipBuffer(entries));
    console.log(JSON.stringify({ ok: true, vsix: outPath, entries: entries.length, bytes: statSync(outPath).size }));
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
