const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createChatCompletion, setOpenAiTransportForTests, normalizeQualification } = require('./chat-service');
process.env.OPENAI_API_KEY = 'test-key';

test('null qualification preserves confirmed facts; full corrections, withdrawals and resets still apply', async t => {
  t.after(() => setOpenAiTransportForTests());
  let analyzed = { interactionStage: 'understand', recommendationRequested: false, qualification: null };
  let answerInput;
  setOpenAiTransportForTests(async (_url, options) => {
    const request = JSON.parse(options.body);
    if (request.text.format.name === 'dealett_customer_need') {
      const choices = request.text.format.schema.properties.qualification.anyOf;
      assert.equal(choices[1].type, 'null');
      assert(choices[0].required.includes('monthlyBudget'));
      assert(choices[0].required.includes('people'));
      assert.equal(request.reasoning.effort, 'none');
      assert.match(request.input[0].content, /do not omit an explicit correction or withdrawal/);
      return { ok: true, json: async () => ({ output_text: JSON.stringify(analyzed) }) };
    }
    answerInput = JSON.parse(request.input.at(-1).content);
    assert.equal(request.reasoning.effort, 'low');
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ reply: 'Svar med samtliga villkor.', showOfferCards: false, quickReplies: [] }) }) };
  });
  const qualification = normalizeQualification({ peopleCount: 2, extraSimRequired: true,
    monthlyBudget: { amount: 600, scope: 'total', inclusive: true },
    people: [{ id: 'a', label: 'Jag', currentOperator: 'Telia', requiredDataGb: 10 }, { id: 'b', label: 'Partner', requiredDataGb: 20 }],
  });
  const before = structuredClone(qualification);
  analyzed.qualification = {};
  const control = await createChatCompletion({ message: 'Vad är Dealett?', qualification });
  analyzed.qualification = null;
  const unchanged = await createChatCompletion({ message: 'Vad är Dealett?', qualification });
  assert.deepEqual(unchanged.qualification, control.qualification);
  assert.equal(unchanged.qualification.extraSimRequired, true);
  assert.equal(unchanged.qualification.monthlyBudget.amount, 600);
  assert.deepEqual(answerInput.qualification, control.qualification);
  assert.deepEqual(qualification, before);
  analyzed.qualification = { extraSimRequired: false, monthlyBudget: { amount: null, scope: 'total', inclusive: true },
    people: [{ ...before.people[0] }, { ...before.people[1], dataNeed: 'high', requiredDataGb: null }],
  };
  const corrected = await createChatCompletion({ message: 'Ta bort extra SIM och budgeten. Partnern behöver obegränsat.', qualification });
  assert.equal(corrected.qualification.extraSimRequired, false);
  assert.equal(corrected.qualification.monthlyBudget, null);
  assert.equal(corrected.qualification.people[0].requiredDataGb, 10);
  assert.equal(corrected.qualification.people[1].dataNeed, 'high');
  assert.equal(corrected.qualification.people[1].requiredDataGb, null);
  analyzed = { ...analyzed, resetRequested: true, qualification: null };
  const reset = await createChatCompletion({ message: 'Börja om', qualification });
  assert.equal(reset.qualification.peopleCount, null);
  assert.equal(reset.qualification.extraSimRequired, false);
  assert.equal(reset.qualification.monthlyBudget, null);
  analyzed = { interactionStage: 'understand', recommendationRequested: false, qualification: null, quizAnswerDecision: 'unresolved' };
  const unconfirmed = await createChatCompletion({ message: 'Vad är Dealett?', context: { quizAnswersStatus: 'unconfirmed', historicalQuizQualification: before } });
  assert.equal(unconfirmed.qualification.peopleCount, null);
  analyzed.quizAnswerDecision = 'use';
  const confirmed = await createChatCompletion({ message: 'Använd mina svar', context: { quizAnswersStatus: 'unconfirmed', historicalQuizQualification: before } });
  assert.deepEqual(confirmed.qualification, control.qualification);
});
