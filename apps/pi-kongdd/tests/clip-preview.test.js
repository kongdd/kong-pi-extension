import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPYfMYEiBggFAAxngbNogDDjAAAAABJRU5ErkJggg==', 'base64');

test('preview worker reuses the previous thumbnail and reports unreadable images', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-preview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = new Worker(new URL('../src/clip-preview.cjs', import.meta.url));
  t.after(() => worker.terminate());
  async function render(names) {
    const reply = once(worker, 'message');
    worker.postMessage({ id: 1, files: names.map(s => ({ path: join(dir, s), kb: 1 })),
      columns: 80, cell: { widthPx: 8, heightPx: 16 }, heightCells: 6, widthCells: 20 });
    return (await reply)[0];
  }
  for (const file of ['a', 'b']) writeFileSync(join(dir, file), bytes);
  assert.equal((await render(['a'])).result.count, 1);
  unlinkSync(join(dir, 'a'));
  const strip = (await render(['a', 'b'])).result;
  assert.equal(strip.count, 2);
  assert.match(strip.labels, /\[2\] 1 KB/);
  assert.ok(Buffer.from(strip.data, 'base64').subarray(0, 8).equals(bytes.subarray(0, 8)));
  assert.match((await render(['missing'])).error, /ENOENT/);
});
