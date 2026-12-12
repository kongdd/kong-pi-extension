// One worker per Pi, loaded only when a graphical preview is visible.
const { parentPort } = require('node:worker_threads');
const { readFileSync, statSync } = require('node:fs');
const { PhotonImage, resize, watermark, SamplingFilter } = require('@silvia-odwyer/photon-node');
const cache = new Map();

function thumbnail(path, w, h) {
  const key = `${path}:${w}:${h}`;
  if (cache.has(key)) return cache.get(key);
  if (statSync(path).size > 18 * 1024 * 1024) throw Error('图片过大');
  const data = readFileSync(path);
  if (data.length < 24 || data.readUInt32BE(16) * data.readUInt32BE(20) > 64_000_000) throw Error('无效图片尺寸');
  const source = PhotonImage.new_from_byteslice(data);
  try {
    const scale = Math.min(w / source.get_width(), h / source.get_height());
    const image = resize(source, Math.max(1, Math.round(source.get_width() * scale)),
      Math.max(1, Math.round(source.get_height() * scale)), SamplingFilter.Lanczos3);
    cache.set(key, image);
    if (cache.size > 32) {
      const oldest = cache.keys().next().value;
      cache.get(oldest).free();
      cache.delete(oldest);
    }
    return image;
  } finally { source.free(); }
}

function strip({ files, columns, cell, heightCells, widthCells }) {
  const h = heightCells * cell.heightPx;
  // Render directly while iterating so cache eviction cannot invalidate a pending draw.
  const maxSlot = Math.max(widthCells, ...files.map((f, i) => `[${i + 1}] ${f.kb} KB`.length));
  const width = Math.min(columns, files.length * (maxSlot + 1)) * cell.widthPx;
  const sheet = new PhotonImage(new Uint8Array(width * h * 4), width, h);
  let used = 0, labels = '', count = 0;
  try {
    for (const [i, f] of files.entries()) {
      const label = `[${i + 1}] ${f.kb} KB`, x = used + (i ? 1 : 0);
      if (x + Math.min(columns, label.length) > columns) break;
      const img = thumbnail(f.path, Math.min(widthCells, columns) * cell.widthPx, h);
      const slot = Math.min(columns, Math.max(Math.ceil(img.get_width() / cell.widthPx), label.length));
      if (x + slot > columns) break;
      watermark(sheet, img, BigInt(x * cell.widthPx), 0n);
      labels = labels.padEnd(x) + label;
      used = x + slot;
      count++;
    }
    return { data: Buffer.from(sheet.get_bytes()).toString('base64'), labels, count };
  } finally { sheet.free(); }
}

exports.strip = strip;
if (parentPort && require.main === module) parentPort.on('message', ({ id, ...args }) => {
  try { parentPort.postMessage({ id, result: strip(args) }); }
  catch (error) { parentPort.postMessage({ id, error: String(error.message || error) }); }
});
