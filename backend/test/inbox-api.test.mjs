import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateReply } from '../ai.mjs';
import { fixture, vehicle } from './_fixture.mjs';

const idem = key => ({ headers: { 'Idempotency-Key': key ?? randomUUID() } });

test('conversations: vehicle-aware AI draft, idempotent messages, unread state, close/reopen and opt-out', async t => {
  const { api, addUser } = await fixture(t);
  const car = (await api.post('/vehicles', vehicle({ mileage: 34500, list_price: 24995, purchase_cost: 19000, minimum_price: 22000, internal_notes: 'floor plan note' }))).data;
  const cust = (await api.post('/customers', { first_name: 'Alex', last_name: 'Chen', email: 'alex@example.com', phone: '+14085550187' })).data;

  const created = await api.post('/conversations', { customer_id: cust.id, vehicle_id: car.id, message: 'Is it still available and how many miles does it have?', channel: 'web' });
  assert.equal(created.status, 201);
  const id = created.data.id;
  assert.equal(created.data.messages.length, 1);
  assert.equal(created.data.unread_count, 0);

  // Real AI draft uses vehicle facts, never leaks private costs, and never auto-sends.
  const draft = await api.post(`/conversations/${id}/ai-suggestion`, { tone: 'friendly' });
  assert.equal(draft.status, 200);
  assert.match(draft.data.draft, /34,500 miles/);
  assert.match(draft.data.draft.toLowerCase(), /available/);
  assert.ok(draft.data.verification_notes.length > 0);
  for (const s of ['floor plan note', '19,000', '22,000']) assert.equal(draft.data.draft.includes(s), false);
  assert.equal((await api(`/conversations/${id}`)).data.messages.length, 1);

  const postMsg = (data, key) => api.post(`/conversations/${id}/messages`, data, key === null ? {} : idem(key));
  const payload = { body: 'Yes, it is available. I can confirm before your visit.', direction: 'outbound', ai_generated: true };
  const sent = await postMsg(payload, 'msg-1');
  assert.equal(sent.status, 201);
  assert.equal(sent.data.ai_generated, true);
  assert.equal(sent.data.delivery_status, 'recorded');

  const replay = await postMsg(payload, 'msg-1');
  assert.equal(replay.status, 200);
  assert.equal(replay.meta.replayed, true);
  assert.equal(replay.data.id, sent.data.id);
  assert.equal((await api(`/conversations/${id}`)).data.messages.length, 2);
  assert.equal((await postMsg({ body: 'Different', direction: 'outbound' }, 'msg-1')).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await postMsg({ body: 'No key', direction: 'outbound' }, null)).status, 428);

  const { api: api2 } = await addUser({ email: 'manager2@example.com', role: 'manager' });
  const list2 = await api2('/conversations');
  assert.equal(list2.data.find(r => r.id === id).unread_count, 1);
  assert.equal(list2.meta.counts.unread, 1);
  await api2(`/conversations/${id}`);
  assert.equal((await api2('/conversations')).data.find(r => r.id === id).unread_count, 0);

  const cur = (await api(`/conversations/${id}`)).data;
  const closed = await api.patch(`/conversations/${id}`, { status: 'closed' }, cur.version);
  assert.equal((await postMsg({ body: 'Closed', direction: 'outbound' })).error.code, 'CONVERSATION_CLOSED');
  assert.equal((await api.patch(`/conversations/${id}`, { status: 'open' }, closed.data.version)).status, 200);

  const custCur = (await api(`/customers/${cust.id}`)).data;
  await api.patch(`/customers/${cust.id}`, { do_not_contact: true }, custCur.version);
  assert.equal((await api.post(`/conversations/${id}/ai-suggestion`, {})).error.code, 'CONTACT_SUPPRESSED');
  assert.equal((await postMsg({ body: 'Blocked', direction: 'outbound' })).error.code, 'CONTACT_SUPPRESSED');
});

test('inbound STOP opt-out, channel destination validation and replay after suppression', async t => {
  const { api } = await fixture(t);
  const cust = (await api.post('/customers', { first_name: 'Walk-in' })).data;
  const thread = (await api.post('/conversations', { customer_id: cust.id })).data;
  const p = `/conversations/${thread.id}/messages`;

  assert.equal((await api.post(p, { body: 'Hello', channel: 'email' }, idem('no-dest'))).status, 422);
  const orig = await api.post(p, { body: 'Hello' }, idem('reply'));
  assert.equal(orig.status, 201);
  assert.equal((await api.post(p, { body: 'Hello', channel: 'sms' }, idem('reply'))).error.code, 'IDEMPOTENCY_CONFLICT');

  await api.post(p, { direction: 'inbound', body: 'STOP' });
  assert.equal((await api(`/customers/${cust.id}`)).data.do_not_contact, true);
  assert.equal((await api.post(p, { body: 'Hello' }, idem('after-stop'))).error.code, 'CONTACT_SUPPRESSED');
  assert.equal((await api.post(p, { body: 'Hello' }, idem('reply'))).data.id, orig.data.id);
  assert.equal((await api(`/conversations/${thread.id}`)).data.messages.length, 2);
});

test('stale AI suggestion returns 409 when vehicle changes mid-generation and threads stay isolated', async t => {
  let pauseNext = false;
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { api } = await fixture(t, {
    aiReply: async input => {
      if (pauseNext) { pauseNext = false; entered.resolve(); await resume.promise; }
      return generateReply(input);
    },
  });

  const car = (await api.post('/vehicles', vehicle({ list_price: 10000 }))).data;
  const buyer = (await api.post('/customers', { first_name: 'Buyer' })).data;

  const other = (await api.post('/conversations', { customer_id: buyer.id, vehicle_id: car.id, message: 'What about cash?' })).data;
  const main = (await api.post('/conversations', { customer_id: buyer.id, vehicle_id: car.id, message: 'What is the OTD price for ZIP 91731?' })).data;
  await api.post(`/conversations/${main.id}/messages`, { direction: 'outbound', body: 'I can check our estimate.' }, idem());
  await api.post(`/conversations/${main.id}/messages`, { direction: 'inbound', body: 'What about cash?' });

  const mainDraft = await api.post(`/conversations/${main.id}/ai-suggestion`, {});
  assert.equal(mainDraft.status, 200);
  assert.match(mainDraft.data.draft, /\$11,030/);

  // Other thread never mentioned ZIP 91731 and must not inherit main thread's OTD context.
  const isolated = await api.post(`/conversations/${other.id}/ai-suggestion`, {});
  assert.equal(isolated.status, 200);
  assert.equal(isolated.data.draft.includes('$11,030') || isolated.data.draft.includes('91731'), false);

  // Editing vehicle price while AI draft is generating triggers 409 STALE_SUGGESTION.
  pauseNext = true;
  const inFlight = api.post(`/conversations/${main.id}/ai-suggestion`, {});
  await entered.promise;
  await api.patch(`/vehicles/${car.id}`, { list_price: 10900 }, car.version);
  resume.resolve();
  const stale = await inFlight;
  assert.equal(stale.status, 409);
  assert.equal(stale.error.code, 'STALE_SUGGESTION');
});

test('conversation RBAC scope and request validation', async t => {
  const { api, addUser } = await fixture(t);
  const { user: salesA, api: a } = await addUser({ email: 'conv.a@example.com', role: 'sales' });
  const { user: salesB } = await addUser({ email: 'conv.b@example.com', role: 'sales' });
  const { user: bdc, api: d } = await addUser({ email: 'conv.bdc@example.com', role: 'bdc' });

  const car = (await api.post('/vehicles', vehicle())).data;
  const mkCust = (name, uid) => api.post('/customers', { first_name: name, ...(uid ? { assigned_user_id: uid } : {}) }).then(r => r.data);
  const mkConv = (cid, msg, uid) => api.post('/conversations', { customer_id: cid, vehicle_id: car.id, message: msg, assigned_user_id: uid }).then(r => r.data);
  const [custA, custB, custQ, custD] = await Promise.all([mkCust('A', salesA.id), mkCust('B', salesB.id), mkCust('Queue'), mkCust('BDC', bdc.id)]);
  const [convA, convB, convQ, convD] = await Promise.all([mkConv(custA.id, 'Q A', salesA.id), mkConv(custB.id, 'Q B', salesB.id), mkConv(custQ.id, 'Q Q', null), mkConv(custD.id, 'Q D', bdc.id)]);

  assert.deepEqual((await a('/conversations')).data.map(r => r.id), [convA.id]);
  assert.equal((await a(`/conversations/${convB.id}`)).status, 404);
  assert.equal((await a.post(`/conversations/${convB.id}/messages`, { body: 'no', direction: 'outbound' }, idem())).status, 404);
  assert.equal((await a.patch(`/conversations/${convB.id}`, { status: 'closed' }, convB.version)).status, 404);

  assert.equal((await a.post('/conversations', { customer_id: custA.id, vehicle_id: car.id, message: 'Own' })).data.assigned_user_id, salesA.id);
  assert.equal((await a.post('/conversations', { customer_id: custA.id, vehicle_id: car.id, message: 'No', assigned_user_id: salesB.id })).status, 403);
  assert.equal((await a.patch(`/conversations/${convA.id}`, { assigned_user_id: salesB.id }, convA.version)).status, 403);

  assert.deepEqual((await d('/conversations')).data.map(r => r.id).sort(), [convQ.id, convD.id].sort());
  assert.equal((await d(`/conversations/${convA.id}`)).status, 404);
  const claimed = await d.patch(`/conversations/${convQ.id}`, { assigned_user_id: bdc.id }, convQ.version);
  assert.equal(claimed.status, 200);
  assert.equal((await d.patch(`/conversations/${convQ.id}`, { assigned_user_id: salesA.id }, claimed.data.version)).status, 403);
  assert.equal((await d.post(`/conversations/${convQ.id}/messages`, { body: 'BDC reply', direction: 'outbound' }, idem())).status, 201);

  const noVeh = (await api.post('/conversations', { customer_id: custA.id, message: 'Available?' })).data;
  const noMsg = (await api.post('/conversations', { customer_id: custA.id, vehicle_id: car.id })).data;
  assert.equal((await api.post(`/conversations/${noVeh.id}/ai-suggestion`, {})).error.code, 'VEHICLE_REQUIRED');
  assert.equal((await api.post(`/conversations/${noMsg.id}/ai-suggestion`, {})).error.code, 'NO_CUSTOMER_MESSAGE');
  assert.equal((await api.patch(`/conversations/${noMsg.id}`, { status: 'closed' })).status, 428);
  for (const res of await Promise.all([
    api.post('/conversations', { customer_id: custA.id, vehicle_id: car.id, channel: 'carrier-pigeon' }),
    api.post('/conversations', { customer_id: custA.id, vehicle_id: car.id, message: 'Hi', unknown: true }),
    api.post(`/conversations/${noVeh.id}/ai-suggestion`, { unknown: true }),
    api.post(`/conversations/${convA.id}/messages`, { body: 'bad', direction: 'sideways' }),
  ])) assert.equal(res.status, 422);
});

test('PATCH /api/v1/me updates preferred_language for any role and rejects invalid fields', async t => {
  const { api, addUser } = await fixture(t);
  assert.equal((await api('/me')).data.preferred_language, 'en');
  assert.equal((await api.patch('/me', { preferred_language: 'zh' })).data.user.preferred_language, 'zh');
  assert.equal((await api('/me')).data.preferred_language, 'zh');
  assert.equal((await api.patch('/me', { preferred_language: 'en' })).data.user.preferred_language, 'en');

  for (const data of [{ preferred_language: 'fr' }, { preferred_language: 'ZH' }, { preferred_language: 'zh', role: 'owner' }, {}]) {
    assert.equal((await api.patch('/me', data)).status, 422, JSON.stringify(data));
  }

  const { api: salesApi } = await addUser({ email: 'lang.sales@example.com', role: 'sales' });
  assert.equal((await salesApi.patch('/me', { preferred_language: 'zh' })).data.user.preferred_language, 'zh');
  assert.equal((await salesApi('/me')).data.preferred_language, 'zh');
});

test('inbound message auto-translation caches in SQLite and flips with language switch', async t => {
  let calls = 0;
  const translateText = async ({ text, sourceLanguage, targetLanguage }) => ({
    text: `[${sourceLanguage}->${targetLanguage}] ${text}`,
    translated: true,
    provider: 'model',
    source_language: sourceLanguage,
    target_language: targetLanguage,
    warning: null,
    _n: ++calls,
  });

  const { api } = await fixture(t, { translateText });
  const car = (await api.post('/vehicles', vehicle())).data;
  const cust = (await api.post('/customers', { first_name: 'Mei' })).data;
  const id = (await api.post('/conversations', { customer_id: cust.id, vehicle_id: car.id, message: '请问这辆车有事故记录吗？' })).data.id;
  await api.post(`/conversations/${id}/messages`, { direction: 'outbound', body: 'Let me check the CARFAX for you.' }, idem());
  await api.post(`/conversations/${id}/messages`, { direction: 'inbound', body: 'Also is the A/C working?' });

  const enRead = await api(`/conversations/${id}`);
  assert.equal(enRead.data.sales_language, 'en');
  assert.equal(calls, 1);
  assert.equal(enRead.data.messages[0].translated_body, '[zh->en] 请问这辆车有事故记录吗？');
  assert.equal(enRead.data.messages[2].translated_body, null);
  assert.equal((await api(`/conversations/${id}`)).data.messages[0].translated_body, '[zh->en] 请问这辆车有事故记录吗？');
  assert.equal(calls, 1);

  await api.patch('/me', { preferred_language: 'zh' });
  const zhRead = await api(`/conversations/${id}`);
  assert.equal(zhRead.data.sales_language, 'zh');
  assert.equal(calls, 2);
  assert.equal(zhRead.data.messages[0].translated_body, null);
  assert.equal(zhRead.data.messages[2].translated_body, '[en->zh] Also is the A/C working?');
  await api(`/conversations/${id}`);
  assert.equal(calls, 2);
});

test('local provider degrades inbound translation gracefully and returns real bilingual AI metadata', async t => {
  const { api } = await fixture(t);
  const car = (await api.post('/vehicles', vehicle())).data;
  const cust = (await api.post('/customers', { first_name: 'Lin' })).data;
  const zhConv = (await api.post('/conversations', { customer_id: cust.id, vehicle_id: car.id, message: '这车还在吗？' })).data;

  const degraded = await api(`/conversations/${zhConv.id}`);
  assert.equal(degraded.status, 200);
  assert.equal(degraded.data.messages[0].body, '这车还在吗？');
  assert.equal(degraded.data.messages[0].translated_body, null);
  assert.equal(degraded.data.messages[0].translation_provider, 'unavailable');
  assert.ok(degraded.data.messages[0].translation_warning);

  await api.patch('/me', { preferred_language: 'zh' });
  const enConv = (await api.post('/conversations', { customer_id: cust.id, vehicle_id: car.id, message: 'Is this Accord still available?' })).data;
  const bilingual = await api.post(`/conversations/${enConv.id}/ai-suggestion`, {});
  assert.equal(bilingual.data.customer_language, 'en');
  assert.equal(bilingual.data.sales_language, 'zh');
  assert.match(bilingual.data.draft.toLowerCase(), /available/);

  const same = await api.post(`/conversations/${enConv.id}/ai-suggestion`, { sales_language: 'en' });
  assert.equal(same.data.customer_language, 'en');
  assert.equal(same.data.sales_language, 'en');
  assert.equal(same.data.sales_translation, null);
  assert.equal(same.data.sales_translation_provider, 'none');
});
