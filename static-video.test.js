'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('./server');

test('static videos support playback, seeking and invalid ranges without changing ordinary files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dealett-video-'));
  const bytes = Buffer.from('0123456789');
  const files = ['clip.mp4', 'clip.webm', 'index.html'];
  files.forEach(file => fs.writeFileSync(path.join(root, file), bytes));
  t.after(() => { files.forEach(file => fs.unlinkSync(path.join(root, file))); fs.rmdirSync(root); });
  const server = createServer({ publicPreview: true, staticRoot: root });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const [file, type] of [['clip.mp4', 'video/mp4'], ['clip.webm', 'video/webm']]) {
    const full = await fetch(`${base}/${file}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), type);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(await full.text(), '0123456789');
    for (const [range, body, contentRange] of [
      ['bytes=2-5', '2345', 'bytes 2-5/10'],
      ['bytes=7-', '789', 'bytes 7-9/10'],
      ['bytes=-3', '789', 'bytes 7-9/10'],
      ['bytes=8-100', '89', 'bytes 8-9/10'],
    ]) {
      const part = await fetch(`${base}/${file}`, { headers: { Range: range } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), contentRange);
      assert.equal(Number(part.headers.get('content-length')), body.length);
      assert.equal(await part.text(), body);
    }
    for (const range of ['bytes=10-', 'bytes=5-3', 'bytes=-0', 'bytes=-', 'bytes=0-1,3-4', 'nonsense']) {
      const invalid = await fetch(`${base}/${file}`, { headers: { Range: range } });
      assert.equal(invalid.status, 416, range);
      assert.equal(invalid.headers.get('content-range'), 'bytes */10');
      assert.equal(await invalid.text(), '');
    }
    const head = await fetch(`${base}/${file}`, { method: 'HEAD', headers: { Range: 'bytes=2-5' } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '10');
    assert.equal(await head.text(), '');
    const stale = await fetch(`${base}/${file}`, { headers: { Range: 'bytes=2-5', 'If-Range': '"old"' } });
    assert.equal(stale.status, 200);
    assert.equal(await stale.text(), '0123456789');
  }
  const page = await fetch(base, { headers: { Range: 'bytes=2-5' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await page.text(), '0123456789');
});
