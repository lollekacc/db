const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getLaptops, adviseLaptops } = require('./laptop-service');

test('budget excludes expensive products and persists across follow-up questions', async () => {
  const result = await adviseLaptops({ message: 'Jag studerar, max 9 000 kr' }, { aiEnabled: false });
  assert.equal(result.ids.length, 2);
  assert(result.ids.every(id => getLaptops().products.find(p => p.id === id).price <= 9000));
  const followup = await adviseLaptops({ message: 'Och om jag vill spela?', history: [{ role: 'user', content: 'Max 9000 kr' }] }, { aiEnabled: false });
  assert(followup.ids.every(id => getLaptops().products.find(p => p.id === id).price <= 9000));
});
test('does not fabricate matches when budget fits zero or one product', async () => {
  assert.deepEqual((await adviseLaptops({ message: 'Max 1000 kr' }, { aiEnabled: false })).ids, []);
  assert.equal((await adviseLaptops({ message: 'Max 6k' }, { aiEnabled: false })).ids.length, 1);
});
test('product explanation is limited to the requested product', async () => {
  const result = await adviseLaptops({ message: 'Förklara RAM', productId: 'study-14' }, { aiEnabled: false });
  assert.deepEqual(result.ids, ['study-14']);
  assert.match(result.reply, /16 GB RAM/);
});
test('rejects invalid input and unknown products', async () => {
  for (const body of [null, {}, { message: 'a'.repeat(2001) }, { message: 'Hej', budget: -1 }, { message: 'Hej', productId: 'unknown' }]) {
    await assert.rejects(adviseLaptops(body), { statusCode: 400 });
  }
});
test('AI result must reference exactly two valid catalogue products', async () => {
  const original = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key';
  try {
    const transport = async () => ({ ok: true, json: async () => ({ output_text: JSON.stringify({ reply: 'Jämför dessa två.', ids: ['study-14', 'everyday-14'] }) }) });
    const result = await adviseLaptops({ message: 'Studier max 9000 kr' }, { transport });
    assert.equal(result.source, 'ai');
    for (const ids of [['fake', 'study-14'], ['study-14', 'play-16'], ['study-14', 'study-14']]) {
      const fallback = await adviseLaptops({ message: 'Max 9000 kr' }, { transport: async () => ({ ok: true, json: async () => ({ output_text: JSON.stringify({ reply: 'Invalid', ids }) }) }) });
      assert.equal(fallback.source, 'catalogue');
    }
  } finally { if (original === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = original; }
});
test('provider failure returns clearly identified catalogue advice', async () => {
  const original = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'test-key';
  try { assert.equal((await adviseLaptops({ message: 'Studier' }, { transport: async () => { throw new Error('offline'); } })).source, 'catalogue'); }
  finally { if (original === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = original; }
});
