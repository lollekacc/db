const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readEvents, replyPrefix } = require('./chat-stream');
const { createChatCompletion, setOpenAiTransportForTests } = require('./chat-service');
const { createServer } = require('./server');

process.env.OPENAI_API_KEY = 'test-key';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const analysis = { topic: 'greeting', interactionStage: 'greeting', recommendationRequested: false, qualification: {} };
const answer = { reply: 'Hej! Svenska åäö, "citat", ny rad\n😀', showOfferCards: false, quickReplies: [] };
const completed = { status: 'completed', output_text: JSON.stringify(answer), usage: { input_tokens: 100, output_tokens: 25, input_tokens_details: { cached_tokens: 50 } } };
const frame = event => `data: ${JSON.stringify(event)}\n\n`;

const transport = (mode = 'success', captured = []) => async (_url, options) => {
  const request = JSON.parse(options.body);
  captured.push(request);
  if (request.text.format.name === 'dealett_customer_need') return { ok: true, json: async () => ({ output_text: JSON.stringify(analysis), usage: { input_tokens: 200, output_tokens: 60 } }) };
  assert.equal(request.stream, true);
  assert.deepEqual(request.text.format.schema.required, ['reply', 'showOfferCards', 'quickReplies']);
  return {
    ok: true,
    body: (async function* () {
      const json = JSON.stringify(answer);
      for (let i = 0; i < json.length; i += 3) {
        yield Buffer.from(frame({ type: 'response.output_text.delta', delta: json.slice(i, i + 3) }));
      }
      await pause(80);
      if (mode === 'success') yield Buffer.from(frame({ type: 'response.completed', response: completed }));
      if (mode === 'failed') yield Buffer.from(frame({ type: 'response.failed' }));
    })(),
  };
};

test('reply prefix preserves escapes and split Unicode without exposing JSON fields', () => {
  const json = JSON.stringify(answer);
  let previous = '';
  for (let i = 0; i <= json.length; i++) {
    const prefix = replyPrefix(json.slice(0, i));
    assert.ok(answer.reply.startsWith(prefix));
    assert.ok(prefix.startsWith(previous));
    previous = prefix;
  }
  assert.equal(previous, answer.reply);
  assert.equal(replyPrefix('{"reply":"hello \\uD83D'), 'hello ');
  assert.equal(replyPrefix('{"reply":"hello \\uD83D\\uDE00"'), 'hello 😀');
});

test('SSE parser handles byte boundaries, CRLF, comments and multiline data', async () => {
  const bytes = Buffer.from(': keepalive\r\n\r\ndata: {"text":\r\ndata: "å😀"}\r\n\r\n');
  const results = [];
  await readEvents((async function* () { for (const byte of bytes) yield Uint8Array.of(byte); })(), e => results.push(e));
  assert.deepEqual(results, [{ text: 'å😀' }]);
  await assert.rejects(readEvents((async function* () { yield Buffer.from('data: {'); })(), () => {}), /Interrupted/);
});

test('chat streams text before completion, records tokens and reduces irrelevant inputs', async () => {
  const requests = [], metrics = [], deltas = [];
  setOpenAiTransportForTests(transport('success', requests));
  const start = performance.now();
  let first;
  const result = await createChatCompletion({ message: 'Hej' }, {
    onReplyDelta: text => { first ??= performance.now(); deltas.push(text); },
    onMetric: metric => metrics.push(metric),
  });
  assert.equal(deltas.join(''), answer.reply);
  assert.equal(result.reply, answer.reply);
  assert.ok(performance.now() - first >= 65);
  assert.ok(first >= start);
  assert.deepEqual(metrics.map(m => m.stage), ['analysis', 'preparation', 'answer']);
  assert.equal(metrics[2].outputTokens, 25);
  assert.equal(metrics[2].cachedInputTokens, 50);
  assert.equal(metrics[2].succeeded, true);
  assert.doesNotMatch(requests[0].input[0].content, /## Interface copy/);
  assert.doesNotMatch(requests[1].input[0].content, /## Message analysis/);
  assert.equal(JSON.parse(requests[1].input.at(-1).content).mobilePlanCatalog, undefined);
  assert.ok(!JSON.stringify(metrics).includes('Hej'));
});

test('interrupted and failed AI streams cannot become successful answers', async () => {
  for (const mode of ['truncated', 'failed']) {
    setOpenAiTransportForTests(transport(mode));
    const metrics = [];
    await assert.rejects(createChatCompletion({ message: 'Hej' }, { onReplyDelta() {}, onMetric: m => metrics.push(m) }));
    assert.equal(metrics.at(-1).succeeded, false);
  }
});

test('Fast processing changes only the service tier and records the tier actually served', async t => {
  const saved = process.env.OPENAI_SERVICE_TIER;
  t.after(() => {
    if (saved === undefined) delete process.env.OPENAI_SERVICE_TIER;
    else process.env.OPENAI_SERVICE_TIER = saved;
    setOpenAiTransportForTests();
  });
  delete process.env.OPENAI_SERVICE_TIER;
  const baseline = [];
  setOpenAiTransportForTests(transport('success', baseline));
  const original = await createChatCompletion({ message: 'Hej' }, { onReplyDelta() {} });
  for (const tier of ['fast', 'priority', 'default', 'auto']) {
    process.env.OPENAI_SERVICE_TIER = tier;
    const captured = [], metrics = [], deltas = [];
    setOpenAiTransportForTests(async (url, options) => {
      const response = await transport('success', captured)(url, options);
      if (response.json) {
        const body = await response.json();
        return { ...response, json: async () => ({ ...body, service_tier: 'default' }) };
      }
      return { ...response, body: (async function* () {
        for await (const chunk of response.body) {
          yield Buffer.from(chunk.toString().replace('"status":"completed"', '"service_tier":"priority","status":"completed"'));
        }
      })() };
    });
    const result = await createChatCompletion({ message: 'Hej' }, {
      onReplyDelta: delta => deltas.push(delta), onMetric: metric => metrics.push(metric),
    });
    assert.deepEqual(result, original);
    assert.equal(deltas.join(''), result.reply);
    assert.deepEqual(captured.map(({ service_tier, ...request }) => {
      assert.equal(service_tier, tier);
      return request;
    }), baseline);
    assert.equal(metrics[0].requestedServiceTier, tier);
    assert.equal(metrics[0].serviceTier, 'default');
    assert.equal(metrics[2].serviceTier, 'priority');
  }
  process.env.OPENAI_SERVICE_TIER = 'invalid';
  setOpenAiTransportForTests(() => { assert.fail('Invalid tier must not reach the API'); });
  await assert.rejects(createChatCompletion({ message: 'Hej' }), /Invalid OPENAI_SERVICE_TIER/);
});

test('HTTP route emits delta then done; failures use error without done', async () => {
  const server = createServer({ publicPreview: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const mode of ['success', 'truncated']) {
      setOpenAiTransportForTests(transport(mode));
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
        method: 'POST', headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Hej' }),
      });
      assert.match(response.headers.get('content-type'), /text\/event-stream/);
      const text = await response.text();
      assert.match(text, /event: delta/);
      if (mode === 'success') {
        assert.match(text, /event: done/);
        assert.ok(text.indexOf('event: delta') < text.indexOf('event: done'));
        assert.match(text, /"outputTokens":25/);
      } else {
        assert.match(text, /event: error/);
        assert.doesNotMatch(text, /event: done/);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    setOpenAiTransportForTests();
  }
});

test('client cancellation reaches the AI request', async () => {
  const controller = new AbortController();
  setOpenAiTransportForTests(async (_url, options) => {
    assert.ok(options.signal);
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      controller.abort();
    });
  });
  await assert.rejects(createChatCompletion({ message: 'Hej' }, { signal: controller.signal }));
  setOpenAiTransportForTests();
});

test('conversation-only storage saves chat without enabling platform routes or simulated identity', async () => {
  const { createPlatformRuntime } = require('./platform/runtime');
  const runtime = createPlatformRuntime({ environment: { DEMO_MODE: 'true' } });
  runtime.config = { ...runtime.config, demoMode: false };
  const server = createServer({ publicPreview: false, platformRuntime: runtime, conversationStorageOnly: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    setOpenAiTransportForTests(transport());
    const response = await fetch(`${base}/api/chat`, {
      method: 'POST', headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Hej' }),
    });
    assert.equal(response.status, 200);
    const events = await response.text();
    const result = JSON.parse(events.split('event: done\ndata: ')[1].split('\n')[0]);
    const conversation = await runtime.repository.getConversation(result.conversationId, { token: result.conversationToken, requireToken: true });
    assert.deepEqual(conversation.messages.map(m => m.role), ['user', 'assistant']);
    assert.equal(conversation.messages[1].content, answer.reply);
    const bankId = await fetch(`${base}/api/bankid/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(bankId.status, 503);
    const platform = await fetch(`${base}/api/admin/v1/conversations`);
    assert.equal(platform.status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    setOpenAiTransportForTests(null);
  }
});

test('disabled conversation storage leaves chat and catalog available with broken database configuration', async t => {
  const changes = {
    DEALETT_CONVERSATION_STORAGE_ONLY: 'true',
    DEALETT_CONVERSATION_STORAGE_ENABLED: 'false',
    DATABASE_URL: 'postgresql://invalid:invalid@127.0.0.1:1/unavailable',
    DEALETT_DATA_ENCRYPTION_KEY: 'invalid',
    DEMO_MODE: 'false',
  };
  const saved = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  Object.assign(process.env, changes);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    setOpenAiTransportForTests(null);
  });
  const server = createServer({ publicPreview: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  setOpenAiTransportForTests(transport());
  for (const accept of ['application/json', 'text/event-stream']) {
    setOpenAiTransportForTests(async (url, options) => {
      const request = JSON.parse(options.body);
      if (request.text.format.name !== 'dealett_customer_need' && !request.stream) {
        return { ok: true, json: async () => completed };
      }
      return transport()(url, options);
    });
    const response = await fetch(`${base}/api/chat`, {
      method: 'POST', headers: { Accept: accept, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hej', conversationId: 'existing-conversation', conversationToken: 'existing-token' }),
    });
    assert.equal(response.status, 200);
    const result = accept === 'application/json' ? await response.json()
      : JSON.parse((await response.text()).split('event: done\ndata: ')[1].split('\n')[0]);
    assert.equal(result.reply, answer.reply);
    assert.equal(result.conversationToken, undefined);
  }
  for (const route of ['/api/featured-offers', '/api/mobile/plans', '/api/broadband/offers']) {
    const response = await fetch(base + route);
    assert.equal(response.status, 200);
    assert.ok((await response.json()).length > 0);
  }
  const environment = await (await fetch(`${base}/api/public/v1/environment`)).json();
  assert.equal(environment.chatEnabled, true);
  assert.equal(environment.ordersEnabled, false);
  assert.equal((await fetch(`${base}/api/admin/v1/conversations`)).status, 404);
});

test('server starts without database migrations when conversation storage is disabled', async t => {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: '0', PUBLIC_PREVIEW: 'false', DEMO_MODE: 'false',
      DEALETT_CONVERSATION_STORAGE_ONLY: 'true', DEALETT_CONVERSATION_STORAGE_ENABLED: 'false',
      DATABASE_URL: 'postgresql://invalid:invalid@127.0.0.1:1/unavailable', DEALETT_DATA_ENCRYPTION_KEY: 'invalid' },
    windowsHide: true,
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server did not start without storage')), 10000);
    child.once('error', reject);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited before listening: ${code}`)); });
    child.stdout.on('data', chunk => {
      if (chunk.toString().includes('Dealett backend running on port')) { clearTimeout(timer); resolve(); }
    });
  });
});

test('complete reply detection keeps later caveats and escaped quotes together', () => {
  const { replyState } = require('./chat-stream');
  const text = 'Du kan spara. Men bara efter bindningstiden. "Villkor" gäller. Å😀';
  const encoded = JSON.stringify({ reply: text, quickReplies: [] });
  const end = ('{"reply":' + JSON.stringify(text)).length;
  for (let i = 0; i < end; i++) assert.equal(replyState(encoded.slice(0, i)).complete, false);
  assert.deepEqual(replyState(encoded.slice(0, end)), { text, complete: true });
});

test('voice receives the whole reply before metadata, once, and rejects later failure or changed text', async t => {
  t.after(() => setOpenAiTransportForTests());
  for (const mode of ['success', 'failed', 'changed']) {
    const ready = [];
    const text = 'Du kan spara. Men byteskostnaden måste först kontrolleras.';
    const payload = { reply: text, showOfferCards: false, quickReplies: [] };
    setOpenAiTransportForTests(async (_url, options) => {
      const request = JSON.parse(options.body);
      if (request.text.format.name === 'dealett_customer_need') return { ok: true, json: async () => ({ output_text: JSON.stringify(analysis) }) };
      return { ok: true, body: (async function* () {
        const prefix = '{"reply":' + JSON.stringify(text);
        yield Buffer.from(frame({ type: 'response.output_text.delta', delta: prefix.slice(0, -1) }));
        assert.deepEqual(ready, []);
        yield Buffer.from(frame({ type: 'response.output_text.delta', delta: '"' }));
        assert.deepEqual(ready, [text]);
        yield Buffer.from(frame({ type: 'response.output_text.delta', delta: JSON.stringify(payload).slice(prefix.length) }));
        assert.deepEqual(ready, [text]);
        if (mode === 'failed') yield Buffer.from(frame({ type: 'response.failed' }));
        else yield Buffer.from(frame({ type: 'response.completed', response: { status: 'completed', output_text: JSON.stringify({ ...payload, reply: mode === 'changed' ? 'Other text' : text }) } }));
      })() };
    });
    const promise = createChatCompletion({ message: 'Hej' }, { onReplyReady: text => ready.push(text) });
    if (mode === 'success') assert.equal((await promise).reply, text);
    else await assert.rejects(promise);
  }
});

test('only voice requests receive early reply events and late failure never emits done', async t => {
  const server = createServer({ publicPreview: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { setOpenAiTransportForTests(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const voice of [true, false]) for (const mode of ['success', 'failed']) {
    setOpenAiTransportForTests(transport(mode));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
      method: 'POST', headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Hej', voice }),
    });
    const events = await response.text();
    assert.equal(events.includes('event: reply\n'), voice);
    assert.equal(events.includes('event: done\n'), mode === 'success');
    if (voice && mode === 'success') assert(events.indexOf('event: reply\n') < events.indexOf('event: done\n'));
    if (mode === 'failed') assert(events.includes('event: error\n'));
  }
});
