const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('./server');

test('video responses support seeking with exact byte ranges', async t => {
  const server = createServer({ publicPreview: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/assets/home-film/dealett-story.mp4`;
  const data = fs.readFileSync(path.resolve(__dirname, '../df/assets/home-film/dealett-story.mp4'));
  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), data);
  for (const [range, start, end] of [
    ['bytes=0-1', 0, 1], ['bytes=100-199', 100, 199],
    ['bytes=100-', 100, data.length - 1], ['bytes=-20', data.length - 20, data.length - 1],
    [`bytes=${data.length - 10}-${data.length + 100}`, data.length - 10, data.length - 1],
  ]) {
    const response = await fetch(url, { headers: { Range: range } });
    assert.equal(response.status, 206, range);
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${data.length}`);
    assert.equal(Number(response.headers.get('content-length')), end - start + 1);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), data.subarray(start, end + 1));
  }
  for (const range of [`bytes=${data.length}-`, 'bytes=100-10', 'bytes=-0']) {
    const response = await fetch(url, { headers: { Range: range } });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), `bytes */${data.length}`);
    assert.equal((await response.arrayBuffer()).byteLength, 0);
  }
  const head = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=0-1' } });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), data.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});
