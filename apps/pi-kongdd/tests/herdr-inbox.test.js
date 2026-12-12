import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, appendFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { watchInbox } from '../src/herdr-inbox.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPYfMYEiBggFAAxngbNogDDjAAAAABJRU5ErkJggg==', 'base64');

// The watcher is non-persistent, so keep the event loop alive until delivery.
function delivery(t) {
  const result = Promise.withResolvers();
  const timer = setTimeout(() => result.reject(new Error('inbox delivery timed out')), 3000);
  t.after(() => clearTimeout(timer));
  return result;
}

test('only complete marked PNGs enter the addressed inbox; close unpublishes it', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pi-inbox-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const received = [], errors = [], landed = delivery(t);
  function start(id, session = id) {
    return watchInbox(join(home, 'media'), (shot, elapsedMs) => {
      received.push([session, shot]);
      landed.resolve(elapsedMs);
    }, e => errors.push(e), { HOME: home, HC_TERMINAL_SOCKET: join(home, 'core/default/sock'), HC_TERMINAL_ID: id });
  }
  const stale = start('ta', 'old'), close = start('ta'), other = start('tb');
  t.after(other);
  const inbox = join(home, 'core/default/files/ta');
  const route = join(home, '.cache/herdr-pi/inbox/default/ta');
  assert.equal(readFileSync(route, 'utf8'), `${process.pid}\n${inbox}\n`);
  const name = `pi-shot-0123456789-${png.length}.png`;
  const file = join(inbox, name);
  const corrupt = Buffer.from(png);
  corrupt[42] ^= 1;
  writeFileSync(join(inbox, name.replace('0123456789', 'CCCCCCCCCC')), corrupt);
  writeFileSync(join(inbox, 'ordinary.png'), png);
  writeFileSync(join(inbox, name.replace('0123456789', 'XXXXXXXXXX')), Buffer.alloc(png.length));
  symlinkSync(join(inbox, 'ordinary.png'), join(inbox, name.replace('0123456789', 'AAAAAAAAAA')));
  writeFileSync(file, png.subarray(0, 32));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(received, []);
  appendFileSync(file, png.subarray(32));
  const elapsedMs = await landed.promise;
  assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
  stale();
  assert.equal(existsSync(route), true, 'closing the old session must preserve the new route');
  assert.deepEqual(received, [['ta', { path: join(home, 'media', name), kb: 1 }]]);
  assert.deepEqual(readFileSync(received[0][1].path), png);
  assert.deepEqual(errors, []);
  assert.equal(existsSync(file), false);
  close();
  assert.equal(existsSync(route), false);
  assert.equal(existsSync(join(home, '.cache/herdr-pi/inbox/default/tb')), true);
});

test('replacing the inbox path after validation cannot change the saved image', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pi-inbox-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'files/ta', `pi-shot-0123456789-${png.length}.png`);
  const result = delivery(t);
  const close = watchInbox(join(home, 'media'), result.resolve, result.reject, {
    HOME: home, HC_TERMINAL_SOCKET: join(home, 'sock'), HC_TERMINAL_ID: 'ta',
  });
  t.after(close);

  // The save timer starts after validation and before the destination is written.
  t.mock.method(performance, 'now', () => {
    rmSync(file);
    writeFileSync(file, 'replacement');
    return 0;
  }, { times: 1 });
  writeFileSync(file, png);
  const shot = await result.promise;
  assert.deepEqual(readFileSync(shot.path), png);
  assert.equal(readFileSync(file, 'utf8'), 'replacement');
});
