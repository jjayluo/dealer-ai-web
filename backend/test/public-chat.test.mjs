import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createUser } from '../auth.mjs';
import { fixture, vehicle } from './_fixture.mjs';

test('anonymous public catalog lists only published dealership available stock and strips private fields', async t => {
  const { api, request, store, manager, loginAs } = await fixture(t);
  const add = async (client, stock, status = 'available') =>
    (await client('/vehicles', {
      method: 'POST',
      data: vehicle({
        stock_number: stock,
        status,
        vin: stock.padStart(17, '1'),
        purchase_cost: 4500,
        minimum_price: 5500,
        internal_notes: 'staff only',
        test_current_mileage: 40000,
        test_mileage_note: 'test only',
      }),
    })).data;

  const empty = await request('/public/vehicles');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, []);

  const first = await add(api, '101');
  const second = await add(api, '102');
  const archived = await add(api, '103');
  await api(`/vehicles/${archived.id}`, { method: 'DELETE', version: archived.version });

  const hidden = [];
  for (const [i, status] of ['draft', 'pending', 'reserved', 'in_transit', 'sold'].entries()) {
    hidden.push(await add(api, String(200 + i), status));
  }
  for (const car of [archived, ...hidden]) {
    assert.equal((await request(`/public/vehicles/${car.id}`)).status, 404);
  }
  assert.equal((await request('/public/inquiries', {
    method: 'POST',
    data: {
      vehicle_id: hidden.at(-1).id,
      name: 'Visitor',
      email: 'visitor@example.test',
      preferred_contact: 'email',
      consent: true,
      question: 'Still available?',
      submission_id: randomUUID(),
    },
  })).status, 404);

  const pages = await Promise.all([1, 2].map(n => request(`/public/vehicles?page=${n}&page_size=1`)));
  assert.equal(pages[0].meta.total, 2);
  assert.deepEqual(new Set(pages.flatMap(p => p.data.map(v => v.id))), new Set([first.id, second.id]));
  assert.equal((await request('/public/vehicles?page_size=0')).status, 422);

  const detail = await request(`/public/vehicles/${first.id}`);
  assert.equal(detail.status, 200);
  for (const field of ['purchase_cost', 'minimum_price', 'internal_notes', 'test_current_mileage', 'test_mileage_note', 'history_report_url', 'mileage_conflict', 'inspection_conflict']) {
    assert.equal(field in detail.data, false, field);
  }

  // Multi-dealership ambiguity requires DEALER_PUBLIC_ORG_ID to publish one dealership.
  const other = createUser(store, { organization_id: randomUUID(), email: 'other@example.test', password: 'test-password', name: 'Other', role: 'owner' });
  const otherApi = await loginAs(other.email, 'test-password');
  const foreign = await add(otherApi, '301');
  assert.equal((await request('/public/vehicles')).status, 503);

  process.env.DEALER_PUBLIC_ORG_ID = manager.organization_id;
  assert.equal((await request('/public/vehicles')).meta.total, 2);
  assert.equal((await request(`/public/vehicles/${foreign.id}`)).status, 404);
  assert.equal((await request('/public/inquiries', {
    method: 'POST',
    data: {
      vehicle_id: foreign.id,
      name: 'Visitor',
      email: 'visitor@example.test',
      preferred_contact: 'email',
      consent: true,
      question: 'Still available?',
      submission_id: randomUUID(),
    },
  })).status, 404);
  assert.equal((await api('/vehicles')).meta.total, 7);
});

test('public website inquiry creates customer, lead and conversation with idempotency and privacy', async t => {
  const { api, request } = await fixture(t);
  const car = (await api('/vehicles', {
    method: 'POST',
    data: vehicle({ list_price: 24995, purchase_cost: 19000, minimum_price: 22000, internal_notes: 'private' }),
  })).data;

  const payload = {
    vehicle_id: car.id,
    name: 'Taylor Buyer',
    email: 'taylor@example.com',
    phone: '+14085550111',
    preferred_contact: 'email',
    question: 'Is this car still available and what is the VIN?',
    consent: true,
    submission_id: randomUUID(),
  };
  const created = await request('/public/inquiries', { method: 'POST', data: payload });
  assert.equal(created.status, 201);
  assert.equal(created.data.reference, payload.submission_id);
  assert.equal(created.data.duplicate, false);
  assert.equal(created.data.vehicle.id, car.id);
  assert.equal(typeof created.data.inquiry_token, 'string');
  assert.ok(created.data.inquiry_token.length >= 32);
  assert.equal('purchase_cost' in created.data.vehicle, false);
  for (const key of ['customer_id', 'lead_id', 'conversation_id']) assert.equal(key in created.data, false);

  // Replay returns the same token without creating duplicate records.
  const replay = await request('/public/inquiries', { method: 'POST', data: payload });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.duplicate, true);
  assert.equal(replay.data.inquiry_token, created.data.inquiry_token);

  const leads = await api(`/leads?q=${payload.submission_id}`);
  assert.equal(leads.meta.total, 1);
  assert.equal(leads.data[0].status, 'new');
  assert.equal(leads.data[0].source, 'Website');
  assert.equal(leads.data[0].assigned_user_id ?? null, null);

  const customers = await api(`/customers?q=${encodeURIComponent('taylor@example.com')}`);
  assert.equal(customers.meta.total, 1);
  const customer = customers.data[0];
  assert.equal(leads.data[0].customer_id, customer.id);

  const conv = (await api('/conversations?channel=web&assigned_user_id=unassigned')).data[0];
  assert.ok(conv);
  const detail = (await api(`/conversations/${conv.id}`)).data;
  assert.equal(detail.messages.length, 1);
  assert.equal(detail.messages[0].body, payload.question);
  assert.equal((await api('/conversations?channel=email')).meta.counts.total, 0);

  // New submission for same email creates a separate inquiry customer and flags duplicate review.
  const second = await request('/public/inquiries', {
    method: 'POST',
    data: { ...payload, submission_id: randomUUID(), question: 'Can I see it on Saturday?' },
  });
  assert.equal(second.status, 201);
  assert.equal((await api('/customers')).meta.total, 2);
  const originalDetail = (await api(`/customers/${customer.id}`)).data;
  assert.equal(originalDetail.duplicate_candidates.length, 1);
  assert.equal(originalDetail.version, customer.version);

  // Reused submission_id with different body conflicts; invalid payloads rejected.
  assert.equal((await request('/public/inquiries', { method: 'POST', data: { ...payload, question: 'Different question' } })).status, 409);
  assert.equal((await request('/public/inquiries', { method: 'POST', data: { ...payload, consent: false, submission_id: randomUUID() } })).status, 422);
  assert.equal((await request('/public/inquiries', { method: 'POST', data: { ...payload, email: '', phone: '', submission_id: randomUUID() } })).status, 422);
  assert.equal((await request('/public/inquiries', { method: 'POST', data: { ...payload, email: '', preferred_contact: 'email', submission_id: randomUUID() } })).status, 422);
  assert.equal((await request('/public/inquiries', { method: 'POST', data: { ...payload, assigned_user_id: randomUUID(), submission_id: randomUUID() } })).status, 422);
  assert.equal((await request('/customers')).status, 401);
});

test('public inquiries preserve existing profiles and propagate do_not_contact on shared contacts', async t => {
  const { api, request } = await fixture(t);
  const car = (await api('/vehicles', { method: 'POST', data: vehicle() })).data;
  const original = (await api('/customers', {
    method: 'POST',
    data: { first_name: 'Original', last_name: 'Profile', phone: '5550123456', preferred_contact: 'phone', do_not_contact: true },
  })).data;
  const staffThread = (await api('/conversations', { method: 'POST', data: { customer_id: original.id, vehicle_id: car.id } })).data;

  const submission = {
    vehicle_id: car.id,
    name: 'Cillian',
    phone: '555-012-3456',
    email: 'sam@example.com',
    preferred_contact: 'email',
    question: 'Can I visit?',
    consent: true,
    submission_id: randomUUID(),
  };
  assert.equal((await request('/public/inquiries', { method: 'POST', data: submission })).status, 201);

  const matches = (await api('/conversations?q=Cillian')).data;
  assert.equal(matches.length, 1);
  const conv = (await api(`/conversations/${matches[0].id}`)).data;
  assert.equal(conv.inquiry_name, 'Cillian');
  assert.equal(conv.customer.first_name, 'Cillian');
  assert.notEqual(conv.customer.id, original.id);
  assert.equal(conv.customer.do_not_contact, true);
  assert.equal(conv.lead.customer_id, conv.customer.id);
  assert.equal((await api(`/conversations/${staffThread.id}`)).data.customer.last_name, 'Profile');

  const untouched = (await api(`/customers/${original.id}`)).data;
  assert.equal(untouched.version, original.version);
  assert.equal(untouched.preferred_contact, 'phone');
  const audit = (await api(`/customers/${conv.customer.id}/activity`)).data[0];
  assert.equal(audit.changes.consent, true);
  assert.equal(audit.changes.submission_id, submission.submission_id);
});

test('persistent customer live chat: replies, follow-ups, language detection, closed threads and STOP opt-out', async t => {
  const { api, request } = await fixture(t);
  const car = (await api('/vehicles', {
    method: 'POST',
    data: vehicle({ list_price: 21995, purchase_cost: 16500, minimum_price: 19500, internal_notes: 'secret wholesale note' }),
  })).data;

  const submissionId = randomUUID();
  const created = await request('/public/inquiries', {
    method: 'POST',
    data: {
      vehicle_id: car.id,
      name: 'Li Wei',
      email: 'liwei@example.com',
      preferred_contact: 'email',
      question: '这台车还在吗？落地价大概多少？',
      consent: true,
      submission_id: submissionId,
    },
  });
  assert.equal(created.status, 201);
  const token = created.data.inquiry_token;

  const conv = (await api('/conversations')).data.find(r => r.vehicle_id === car.id);
  assert.equal(conv.customer_language, 'zh');
  assert.equal(conv.reply_language, 'zh');

  // Public thread returns initial message without leaking internal IDs, staff info, costs or translations.
  const initialThread = await request(`/public/inquiries/${token}`);
  assert.equal(initialThread.status, 200);
  assert.equal(initialThread.data.reference, submissionId);
  assert.equal(initialThread.data.inquiry_name, 'Li Wei');
  assert.equal(initialThread.data.status, 'open');
  assert.equal(initialThread.data.do_not_contact, false);
  assert.equal(initialThread.data.messages.length, 1);
  const rawInitial = JSON.stringify(initialThread.data);
  for (const forbidden of [
    'customer_id', 'lead_id', 'conversation_id', 'sender_user_id', 'purchase_cost',
    'minimum_price', 'internal_notes', 'secret wholesale note', 'manager@example.com',
    'translated_body', 'sales_translation',
  ]) {
    assert.equal(rawInitial.includes(forbidden), false, forbidden);
  }
  assert.equal((await request('/public/inquiries/nonexistent-token-123')).status, 404);
  assert.equal((await request('/public/inquiries/bad%20token!')).status, 404);

  // Salesperson replies -> visible to customer without exposing staff identity.
  const outbound = await api(`/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers: { 'Idempotency-Key': randomUUID() },
    data: { direction: 'outbound', body: '在的，我可以帮您核实库存。' },
  });
  assert.equal(outbound.status, 201);

  const afterReply = await request(`/public/inquiries/${token}`);
  assert.equal(afterReply.data.messages.length, 2);
  assert.equal(afterReply.data.messages[1].direction, 'outbound');
  assert.equal(afterReply.data.messages[1].body, '在的，我可以帮您核实库存。');
  assert.equal('sender_user_id' in afterReply.data.messages[1], false);
  assert.equal('sender_name' in afterReply.data.messages[1], false);

  // Validation on customer follow-up.
  assert.equal((await request(`/public/inquiries/${token}/messages`, { method: 'POST', data: { body: 'Hi', extra: true } })).status, 422);
  assert.equal((await request(`/public/inquiries/${token}/messages`, { method: 'POST', data: { body: '   ' } })).status, 422);

  // Customer sends English follow-up -> visible in staff inbox and switches conversation language to EN.
  const followUp = await request(`/public/inquiries/${token}/messages`, {
    method: 'POST',
    data: { body: 'Can I come by tomorrow afternoon?' },
  });
  assert.equal(followUp.status, 201);
  assert.equal(followUp.data.message.direction, 'inbound');
  assert.equal(followUp.data.message.body, 'Can I come by tomorrow afternoon?');

  const staffThread = (await api(`/conversations/${conv.id}`)).data;
  assert.equal(staffThread.messages.length, 3);
  assert.equal(staffThread.customer_language, 'en');
  assert.equal(staffThread.reply_language, 'en');
  assert.equal(staffThread.last_message_preview, 'Can I come by tomorrow afternoon?');

  // Closed conversation rejects new customer messages until reopened.
  const closed = await api(`/conversations/${conv.id}`, { method: 'PATCH', version: staffThread.version, data: { status: 'closed' } });
  assert.equal(closed.status, 200);
  const onClosed = await request(`/public/inquiries/${token}/messages`, { method: 'POST', data: { body: 'Still there?' } });
  assert.equal(onClosed.status, 409);
  assert.equal(onClosed.error.code, 'CONVERSATION_CLOSED');
  assert.equal((await api(`/conversations/${conv.id}`, { method: 'PATCH', version: closed.data.version, data: { status: 'open' } })).status, 200);

  // STOP opts customer out and blocks further messages.
  const optOut = await request(`/public/inquiries/${token}/messages`, { method: 'POST', data: { body: 'STOP' } });
  assert.equal(optOut.status, 201);
  assert.equal(optOut.data.do_not_contact, true);

  const blocked = await request(`/public/inquiries/${token}/messages`, { method: 'POST', data: { body: 'One more question' } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.error.code, 'DO_NOT_CONTACT');
  assert.equal((await request(`/public/inquiries/${token}`)).data.do_not_contact, true);
});
