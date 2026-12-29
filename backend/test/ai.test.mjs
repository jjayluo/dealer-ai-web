import test from 'node:test';
import assert from 'node:assert/strict';
import { generateReply } from '../ai.mjs';

const ENV_KEYS = ['AI_PROVIDER', 'AI_API_STYLE', 'AI_API_KEY', 'OPENAI_API_KEY', 'AI_MODEL', 'DEALER_AI_TEST_MODE'];

function withEnv(t, overrides) {
  const prev = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const useLocal = (t, extra = {}) => withEnv(t, {
  AI_PROVIDER: 'local', AI_API_KEY: undefined, OPENAI_API_KEY: undefined, AI_MODEL: undefined, ...extra,
});

const useStubProvider = t => withEnv(t, {
  AI_PROVIDER: 'openai', AI_API_STYLE: 'chat', AI_API_KEY: 'test-key', AI_MODEL: 'test-model',
});

const stubChat = payload => async () => Response.json({
  choices: [{
    finish_reason: 'stop',
    message: {
      content: JSON.stringify({
        verificationNotes: [], verifiedReplyTranslation: '', salesTranslation: '', ...payload,
      }),
    },
  }],
});

const facts = (overrides = {}) => ({
  vin: 'JTDKN3DU7D5683039',
  year: 2013,
  make: 'Toyota',
  model: 'Prius',
  trim: 'Two',
  price_usd: 10000,
  availability: 'available',
  mileage: 163099,
  mileage_source: 'CARFAX',
  mileage_reported_at: '2025-07-11',
  mileage_conflict: false,
  title_status: 'No title problems reported',
  accident_count: 0,
  accident_summary: null,
  history_summary: 'CARFAX report dated Sep 16, 2026: 3 owners, 24 service records, no accident issues reported, no title problems.',
  report_available: true,
  hybrid_battery_status: 'inspected_good',
  smog_status: 'unknown',
  ac_status: 'unknown',
  inspection_conflict: false,
  test_current_mileage: null,
  ...overrides,
});

const ask = (question, overrides, extra = {}) =>
  generateReply({ vehicleFacts: facts(overrides), question, ...extra });

const matchAll = (text, patterns) => { for (const re of patterns) assert.match(text, re); };

test('factual honesty: availability, VIN, mileage attribution, conflicts and test-only mileage gate', async t => {
  useLocal(t, { DEALER_AI_TEST_MODE: undefined });

  assert.match((await ask('Is this car still available?')).draft, /available/i);

  const sold = await ask('Is this car still available? Can I test drive it Saturday?', { availability: 'sold' });
  assert.match(sold.draft, /\bsold\b/i);
  assert.doesNotMatch(sold.draft, /confirm the appointment|test drive/i);

  const pending = await ask('Is it in stock?', { availability: 'draft' });
  assert.match(pending.draft, /check|confirm/i);
  assert.doesNotMatch(pending.draft, /listed as available/i);

  matchAll((await ask("What's the VIN and how many miles are on it?")).draft, [/JTDKN3DU7D5683039/, /163,099/, /CARFAX/i]);

  for (const mileage_source of ['Dealer', 'Other', null]) {
    const r = await ask('How many miles are on it?', { mileage_source });
    assert.match(r.draft, /163,099/);
    assert.doesNotMatch(r.draft, /CARFAX/i);
  }

  const missing = await ask('How many miles are on it?', { mileage: null, mileage_reported_at: null });
  assert.doesNotMatch(missing.draft, /\d/);
  assert.match(missing.draft, /check|verify/i);

  const conflict = await ask('How many miles are on it?', { mileage_conflict: true, test_current_mileage: 169999 });
  assert.doesNotMatch(conflict.draft, /163,099|169,999/);
  assert.match(conflict.draft, /verif|check/i);

  const prod = await ask('How many miles are on it?', { test_current_mileage: 164200 });
  assert.match(prod.draft, /163,099/);
  assert.doesNotMatch(prod.draft, /164,200/);

  process.env.DEALER_AI_TEST_MODE = '1';
  const testMode = await ask('How many miles are on it?', { test_current_mileage: 164200 });
  assert.match(testMode.draft, /164,200/);
  assert.ok(testMode.verification_notes.some(n => /test-only/i.test(n)));
});

test('factual honesty: CARFAX accident/title separation and inspection conflicts never overclaim', async t => {
  useLocal(t);

  const damage = await ask('Has it had any accidents? Does it have a clean title?', {
    accident_count: 2,
    accident_summary: '2 reported minor damage events; impact: front, left-front',
  });
  matchAll(damage.draft, [/2 reported minor damage events/i, /no title problems/i]);

  const noReport = await ask('Has the car had any accidents? Clean title?', {
    report_available: false, accident_count: 0, title_status: null,
  });
  assert.doesNotMatch(noReport.draft, /no accidents|accident-free|clean title/i);
  assert.match(noReport.draft, /title/i);

  const batConflict = await ask('Has the hybrid battery been tested?', {
    inspection_conflict: true, hybrid_battery_status: 'inspected_good',
  });
  assert.match(batConflict.draft, /conflict/i);
  assert.doesNotMatch(batConflict.draft, /good condition/i);

  const acConflict = await ask('Has it passed smog and does the A/C work?', {
    inspection_conflict: true, ac_status: 'works', smog_status: 'passed',
  });
  assert.match(acConflict.draft, /conflict/i);
  assert.doesNotMatch(acConflict.draft, /blows cold|passed smog/i);
});

test('pricing, OTD math, dealership policies and multi-turn follow-ups', async t => {
  useLocal(t);

  assert.match((await ask('What is the price?')).draft, /\$10,000/);
  matchAll((await ask("What's the out-the-door price for ZIP 91731?")).draft, [/\$10,000/, /\$1,000/, /\$50/, /\$200/, /\$11,250/]);
  matchAll((await ask('Out-the-door total for 91731 if I pay cash?')).draft, [/\$200/, /\$9,800/, /\$11,030/]);

  const badZip = await ask('What is the out-the-door price for ZIP 10001?');
  assert.match(badZip.draft, /10001/);
  assert.doesNotMatch(badZip.draft, /\$/);

  assert.match((await ask('Do you offer financing?', { price_usd: 7720 })).draft, /paying in full/i);
  matchAll((await ask('Do you offer financing with $2,000 down?')).draft, [/financing/i, /\$2,000/, /approval/i]);
  matchAll((await ask('Does it come with a warranty?')).draft, [/\$700/, /three-month/i]);
  matchAll((await ask('Do you take trade-ins? I have a Honda Accord.')).draft, [/trade-in/i, /Accord/]);
  matchAll((await ask('Has it passed smog and does the A/C work?')).draft, [/\$100/, /confirm|verif/i]);
  matchAll((await ask('Has it passed smog and does the A/C work?', { smog_status: 'passed', ac_status: 'works' })).draft, [/passed smog/i, /blows cold/i]);

  assert.match((await ask('Has the hybrid battery been tested?')).draft, /good condition/i);
  const batUnknown = await ask('Has the hybrid battery been tested?', { hybrid_battery_status: 'unknown' });
  assert.doesNotMatch(batUnknown.draft, /good condition/i);
  assert.match(batUnknown.draft, /check|verif/i);

  matchAll((await ask('Where are you located? Can I come in for a test drive?')).draft, [/3490 Valley Blvd, San Gabriel, CA/, /10 - 6pm/]);
  matchAll((await ask('Is it negotiable if I pay cash?')).draft, [/\$200/, /\$9,800/]);

  const zipFollow = await ask('What about cash?', {}, {
    history: [{ direction: 'inbound', body: 'Can I get an OTD quote for ZIP 10001?' }],
  });
  assert.match(zipFollow.draft, /10001/);
  assert.doesNotMatch(zipFollow.draft, /\$/);

  const noCashFollow = await ask("What if I'm not paying cash? And is there a warranty?", {}, {
    history: [{ direction: 'inbound', body: 'What is the out-the-door total for 91731 if I pay cash?' }],
  });
  matchAll(noCashFollow.draft, [/\$11,250/, /\$700/]);
  assert.doesNotMatch(noCashFollow.draft, /cash discount/i);

  const timeFollow = await ask('Tomorrow at 3 pm', {}, {
    history: [{ direction: 'outbound', body: 'When would you like a test drive?' }],
  });
  assert.match(timeFollow.draft, /Tomorrow at 3 pm/);
});

test('salesperson first-person voice and calm tone across policy and open-ended replies', async t => {
  useLocal(t);
  const thirdPerson = /\b(our team|sales team|staff)\b/i;
  const hype = /good news|thanks for asking|we['’]?d love to see you|love to see you|awesome|great question|hi there|!/i;

  for (const [question, overrides] of [
    ['Is it still available?'],
    ['Is it still available?', { availability: 'sold' }],
    ['Has it had any accidents?', { report_available: false, history_summary: null, title_status: null }],
    ['How many miles are on it?', { mileage: null, mileage_reported_at: null }],
    ['What is the price?'],
    ['Do you offer financing?', { price_usd: 7720 }],
    ['Does it come with a warranty?'],
    ['Where are you located? Can I come in for a test drive?'],
    ['Can I handle my own registration?'],
    ['Do you take trade-ins?'],
    ['Do you have any photos of the interior?'],
    ['Tell me more about the paint and interior.', { report_available: false, history_summary: null }],
  ]) {
    const r = await ask(question, overrides);
    assert.ok(r.draft.length > 0, `expected draft for: ${question}`);
    assert.doesNotMatch(r.draft, thirdPerson, `third-person handoff in: ${r.draft}`);
    assert.doesNotMatch(r.draft, hype, `hype or exclamation mark in: ${r.draft}`);
  }
});

test('Chinese inquiries target zh and guardrails block altered figures or missing translations', async t => {
  useLocal(t);

  for (const [q, expected] of [
    ['这辆车多少钱？', /\$10,000/],
    ['这辆车还在吗？', /available/i],
    ['这辆车有保修吗？', /\$700/],
    ['车架号是多少？', /JTDKN3DU7D5683039/],
    ['你们地址在哪里？可以试驾吗？', /3490 Valley Blvd/],
  ]) {
    const r = await ask(q, {}, { language: 'en' });
    assert.equal(r.language, 'zh');
    assert.equal(r.customer_language, 'zh');
    assert.match(r.draft, expected);
  }

  useStubProvider(t);

  for (const [q, payload, forbidden, expected] of [
    [
      '91731 邮编的落地价是多少？',
      {
        draft: '[[verified_reply]]\n请问还有其他需要确认的吗？',
        verifiedReplyTranslation: '邮编 91731 估算：车价 $10,000，税率 10%（$1,000），过户 $50，注册 $200，落地总价 $10,500。',
      },
      /10,500/,
      /\$11,250/,
    ],
    [
      '这辆车有保修吗？',
      {
        draft: '[[verified_reply]]\n需要我帮您确认吗？',
        verifiedReplyTranslation: '可提供三个月质保，费用为 $500，涵盖发动机、变速箱和电池。',
      },
      /\$500/,
      /\$700/,
    ],
    [
      '这车可以试驾吗？',
      { draft: '[[verified_reply]]\n好的。', verifiedReplyTranslation: '' },
      /\[\[/,
      /10 - 6pm/,
    ],
  ]) {
    const r = await ask(q, {}, { language: 'auto', fetchImpl: stubChat(payload) });
    assert.equal(r.language, 'zh');
    assert.ok(r.warning);
    assert.doesNotMatch(r.draft, forbidden);
    assert.match(r.draft, expected);
  }
});

test('LLM safety guardrails block hallucinated prices, bookings, conflicts and provider outages', async t => {
  useStubProvider(t);

  for (const [q, overrides, payload, forbidden, expected] of [
    [
      'What is the out-the-door price for ZIP 91731?', {},
      { draft: '[[verified_reply]]\nWe can also take $500 off today.' },
      /\$500/, /\$11,250/,
    ],
    [
      '有没有内饰照片？', {},
      { draft: '内饰很干净，这车只要一万美元。' },
      /一万美元/, null,
    ],
    [
      'Any photos of the interior?', {},
      { draft: 'Your test drive is booked for Saturday at 2pm.' },
      /booked/i, null,
    ],
    [
      '周六下午两点可以看车吗？', {},
      {
        draft: '[[verified_reply]]\n我给您预约好了。',
        verifiedReplyTranslation: '我们每天上午10点到下午6点营业，请告诉我您方便的时间。',
      },
      /预约好了/, null,
    ],
    [
      'Any photos of the interior?', { availability: 'sold' },
      { draft: 'It is still available for a test drive today.' },
      /still available/i, /\bsold\b/i,
    ],
    [
      'Does the A/C work?', { inspection_conflict: true },
      { draft: '[[verified_reply]]\nThe A/C blows cold.' },
      /blows cold/i, /conflict/i,
    ],
  ]) {
    const r = await ask(q, overrides, { fetchImpl: stubChat(payload) });
    assert.ok(r.warning, `expected warning for: ${q}`);
    assert.doesNotMatch(r.draft, forbidden);
    if (expected) assert.match(r.draft, expected);
  }

  // Focused Chinese multi-question reply passes cleanly without warning and preserves approved price/availability.
  const focused = await ask('这个车有没有在卖？多少钱？什么样子？', {}, {
    language: 'auto',
    fetchImpl: stubChat({
      draft: '[[verified_reply]]\n这是一辆 2016 款黑色 Toyota Prius Two 掀背车，自动挡、油电混动。',
      verifiedReplyTranslation: '这辆车标价 $10,000（不含税费），目前在售，我会再帮您确认一下。',
    }),
  });
  assert.equal(focused.warning, undefined);
  assert.match(focused.draft, /\$10,000/);
  assert.match(focused.draft, /黑色/);

  const httpOutage = await ask('What is the price?', {}, {
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Service unavailable' } }), { status: 503 }),
  });
  assert.ok(httpOutage.warning);
  assert.match(httpOutage.draft, /\$10,000/);

  const netOutage = await ask('Do you have interior photos?', {}, {
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.ok(netOutage.warning);
  assert.ok(netOutage.draft.length > 0);
});

test('bilingual sales translation guardrails handle same-language, unconfigured provider and leaked markers', async t => {
  useLocal(t);

  const sameLang = await ask('Is it still available?', {}, { language: 'en', salesLanguage: 'en' });
  assert.equal(sameLang.customer_language, 'en');
  assert.equal(sameLang.sales_language, 'en');
  assert.equal(sameLang.sales_translation, null);
  assert.equal(sameLang.sales_translation_provider, 'none');
  assert.equal(sameLang.sales_translation_warning, null);

  const localBilingual = await ask('Is it still available?', {}, { language: 'en', salesLanguage: 'zh' });
  assert.match(localBilingual.draft, /available/i);
  assert.equal(localBilingual.customer_language, 'en');
  assert.equal(localBilingual.sales_language, 'zh');
  assert.equal(localBilingual.sales_translation, null);
  assert.equal(localBilingual.sales_translation_provider, 'unavailable');
  assert.ok(localBilingual.sales_translation_warning);

  useStubProvider(t);
  let call = 0;
  const leaked = await ask('Does it come with a warranty?', {}, {
    language: 'en',
    salesLanguage: 'zh',
    fetchImpl: async () => {
      call += 1;
      const content = call === 1
        ? {
            draft: '[[verified_reply]]\nLet me know if you want anything else checked.',
            verificationNotes: [],
            verifiedReplyTranslation: '',
            salesTranslation: '[[verified_reply]]\n有其他问题请告诉我。',
          }
        : { translation: '我们可提供为期三个月、费用为 $700 的可选质保，我会向经理确认。有其他问题请告诉我。' };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] });
    },
  });
  assert.doesNotMatch(leaked.sales_translation, /\[\[/);
  assert.match(leaked.sales_translation, /\$700/);
  assert.equal(leaked.sales_translation_warning, null);
});
