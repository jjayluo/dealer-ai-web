import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createUser } from '../auth.mjs';
import { fixture, vehicle } from './_fixture.mjs';

test('customers persist notes, duplicate warnings, consent, multiple leads and SQLi-safe search', async t => {
  const { api } = await fixture(t);
  const c = (await api.post('/customers', { first_name: 'Alex', email: ' ALEX@example.com ', phone: '+1 (408) 555-9213', do_not_contact: true })).data;
  assert.equal(c.email, 'alex@example.com');
  assert.equal(c.phone, '+14085559213');

  const dup = await api.post('/customers', { first_name: 'Another', email: 'alex@example.com' });
  assert.equal(dup.status, 409);
  assert.deepEqual(dup.error.duplicate_candidates.map(x => x.id), [c.id]);
  assert.equal((await api('/customers')).meta.total, 1);

  const distinct = await api.post('/customers', { first_name: 'Another', email: 'alex@example.com', duplicate_review: [c.id] });
  assert.equal(distinct.status, 201);
  assert.equal((await api(`/customers/${distinct.data.id}/activity`)).data[0].action, 'distinct_customer_confirmed');

  const note = d => api.post(`/customers/${c.id}/notes`, d);
  assert.equal((await note({ note_text: 'Call next week', is_pinned: true })).status, 201);
  assert.equal((await note({ note_text: ' ' })).status, 422);
  assert.equal((await note({ note_text: 'Hi', is_pinned: 'true' })).status, 422);

  for (let i = 0; i < 2; i++) assert.equal((await api.post('/leads', { customer_id: c.id, source: 'Website' })).status, 201);
  const detail = (await api(`/customers/${c.id}`)).data;
  assert.equal(detail.lead_count, 2);
  assert.equal(detail.notes[0].is_pinned, true);
  assert.equal(detail.do_not_contact, true);
  assert.equal((await api('/leads?q=Alex')).meta.total, 2);
  assert.equal((await api('/customers?q=%27%20OR%201%3D1--')).meta.total, 0);
});

test('lead lifecycle, assignment, deduplication, audit history and required reasons', async t => {
  const { api, manager } = await fixture(t);
  const c = (await api.post('/customers', { first_name: 'Alex' })).data;
  const base = { customer_id: c.id, source: 'Website', external_lead_id: 'EXT-1', assigned_user_id: manager.id };

  assert.equal((await api.post('/leads', { ...base, status: 'won' })).status, 422);
  const lead = (await api.post('/leads', base)).data;
  assert.equal((await api.post('/leads', base)).status, 409);
  assert.equal((await api.post('/leads', { ...base, external_lead_id: '2', customer_id: randomUUID() })).status, 422);

  const move = (id, data, v) => api.patch(`/leads/${id}`, data, v);
  for (const status of ['won', 'qualified']) assert.equal((await move(lead.id, { status }, 1)).status, 409);
  assert.equal((await move(lead.id, { status: 'working', priority: 'high' }, 1)).status, 200);
  await move(lead.id, { status: 'qualified' }, 2);
  assert.equal((await move(lead.id, { status: 'won' }, 3)).status, 409);
  assert.equal((await move(lead.id, { status: 'working' }, 4)).status, 409);
  assert.equal((await api(`/leads/${lead.id}/activity`)).data[0].changes.status.after, 'qualified');

  const lead2 = (await api.post('/leads', { customer_id: c.id, source: 'Phone' })).data;
  const noLost = await move(lead2.id, { status: 'lost' }, 1);
  assert.equal(noLost.status, 422);
  assert.ok(noLost.error.field_errors.lost_reason);
  assert.equal((await move(lead2.id, { status: 'lost', lost_reason: 'Price too high' }, 1)).status, 200);

  const noReopen = await move(lead2.id, { status: 'working' }, 2);
  assert.equal(noReopen.status, 422);
  assert.ok(noReopen.error.field_errors.reopen_reason);
  assert.equal((await move(lead2.id, { status: 'working', reopen_reason: 'Returned' }, 2)).status, 200);
});

test('active leads prevent archival and terminal history remains linked', async t => {
  const { api } = await fixture(t);
  const c = (await api.post('/customers', { first_name: 'Alex' })).data;
  const car = (await api.post('/vehicles', vehicle())).data;
  const lead = (await api.post('/leads', { customer_id: c.id, vehicle_id: car.id, source: 'Walk-in' })).data;

  assert.equal((await api.del(`/vehicles/${car.id}`, 1)).error.code, 'ACTIVE_LEADS');
  assert.equal((await api.del(`/customers/${c.id}`, 1)).status, 409);

  await api.patch(`/leads/${lead.id}`, { status: 'lost', lost_reason: 'Chose another vehicle' }, 1);
  assert.equal((await api.del(`/vehicles/${car.id}`, 1)).status, 204);
  assert.equal((await api('/leads')).data[0].vehicle.model, 'Accord');
  assert.equal((await api.post('/leads', { customer_id: c.id, vehicle_id: car.id, source: 'Website' })).status, 422);
  assert.equal((await api.patch(`/leads/${lead.id}`, { status: 'working', reopen_reason: 'Retry' }, 2)).status, 422);
});

test('multi-tenant isolation covers list, detail, references, notes and activity', async t => {
  const { api, addUser } = await fixture(t);
  const other = await addUser({ organization_id: randomUUID(), email: 'other@example.com' });
  const c = (await other.api.post('/customers', { first_name: 'Private' })).data;
  const car = (await other.api.post('/vehicles', vehicle())).data;

  for (const p of [`/customers/${c.id}`, `/customers/${c.id}/notes`, `/customers/${c.id}/activity`, `/vehicles/${car.id}/media`]) {
    assert.equal((await api(p)).status, 404, p);
  }
  assert.equal((await api('/customers')).meta.total, 0);
  for (const res of await Promise.all([
    api.post('/leads', { customer_id: c.id, source: 'Website' }),
    api.post('/customers', { first_name: 'Alex', interested_vehicle_id: car.id }),
    api.post('/customers', { first_name: 'Alex', assigned_user_id: other.user.id }),
  ])) assert.equal(res.status, 422);
});

test('RBAC scopes: sales and BDC visibility, private cost protection and reassignment', async t => {
  const { api, addUser } = await fixture(t);
  const { user: salesA, api: a } = await addUser({ email: 'sales.a@example.com', role: 'sales' });
  const { user: salesB, api: b } = await addUser({ email: 'sales.b@example.com', role: 'sales' });
  const { user: bdc, api: d } = await addUser({ email: 'bdc@example.com', role: 'bdc' });

  const mkCust = (name, extra = {}) => api.post('/customers', { first_name: name, ...extra }).then(r => r.data);
  const mkLead = (cid, extra = {}) => api.post('/leads', { customer_id: cid, source: 'Website', ...extra }).then(r => r.data);
  const car = (await api.post('/vehicles', vehicle({ purchase_cost: 5000, minimum_price: 7000, internal_notes: 'private' }))).data;
  const [custA, custB, custQ, custD] = await Promise.all([
    mkCust('A', { interested_vehicle_id: car.id, assigned_user_id: salesA.id }),
    mkCust('B', { assigned_user_id: salesB.id }),
    mkCust('Queue', { email: 'queue@example.com' }),
    mkCust('BDC', { assigned_user_id: bdc.id }),
  ]);
  const [leadA, leadB, leadQ, leadD] = await Promise.all([
    mkLead(custA.id, { vehicle_id: car.id, assigned_user_id: salesA.id }),
    mkLead(custB.id, { assigned_user_id: salesB.id }),
    mkLead(custQ.id),
    mkLead(custD.id, { assigned_user_id: bdc.id }),
  ]);

  // Sales cannot read private costs anywhere and cannot write inventory.
  for (const p of ['/vehicles', `/vehicles/${car.id}`, `/vehicles/${car.id}/activity`, '/leads', '/customers']) {
    const raw = JSON.stringify(await a(p));
    for (const f of ['purchase_cost', 'minimum_price', 'internal_notes']) assert.equal(raw.includes(f), false, `${p}:${f}`);
  }
  for (const res of await Promise.all([
    a.post('/vehicles', vehicle({ stock_number: 'A-2' })),
    a.patch(`/vehicles/${car.id}`, { purchase_cost: 1 }, 1),
    a.patch(`/vehicles/${car.id}`, { mileage: 81000 }, 1),
    a.del(`/vehicles/${car.id}`, 1),
    a(`/vehicles/${car.id}/media`, { method: 'POST' }),
    a.del(`/vehicles/${car.id}/media/${randomUUID()}`),
  ])) assert.equal(res.status, 403);

  // Sales A sees only own records and auto-assigns creations to self.
  assert.deepEqual((await a('/customers')).data.map(r => r.id), [custA.id]);
  assert.deepEqual((await a('/leads')).data.map(r => r.id), [leadA.id]);
  for (const p of [`/customers/${custB.id}`, `/customers/${custB.id}/notes`, `/leads/${leadB.id}`, `/leads/${leadB.id}/activity`, `/customers/${custQ.id}`]) {
    assert.equal((await a(p)).status, 404, p);
  }
  const ownCust = await a.post('/customers', { first_name: 'Own A' });
  assert.equal(ownCust.data.assigned_user_id, salesA.id);
  assert.equal((await a.post('/leads', { customer_id: ownCust.data.id, source: 'Walk-in' })).data.assigned_user_id, salesA.id);
  assert.equal((await a.post('/leads', { customer_id: custB.id, source: 'Website' })).status, 422);
  for (const res of await Promise.all([
    a.post('/customers', { first_name: 'X', assigned_user_id: salesB.id }),
    a.patch(`/customers/${custA.id}`, { assigned_user_id: salesB.id }, custA.version),
  ])) assert.equal(res.status, 403);
  assert.equal((await a.patch(`/customers/${custA.id}`, { assigned_user_id: salesA.id, first_name: 'Up A' }, custA.version)).status, 200);

  assert.deepEqual((await d('/customers')).data.map(r => r.id).sort(), [custQ.id, custD.id].sort());
  assert.deepEqual((await d('/leads')).data.map(r => r.id).sort(), [leadQ.id, leadD.id].sort());
  assert.equal((await d(`/customers/${custA.id}`)).status, 404);
  const claimed = await d.patch(`/customers/${custQ.id}`, { assigned_user_id: bdc.id }, custQ.version);
  assert.equal(claimed.status, 200);
  assert.equal((await d.patch(`/customers/${custQ.id}`, { assigned_user_id: salesA.id }, claimed.data.version)).status, 403);
  assert.equal((await d.post('/vehicles', vehicle({ stock_number: 'A-3' }))).status, 403);

  assert.deepEqual(await Promise.all([a, d, api].map(c => c('/summary').then(r => r.data.customers.total))), [2, 2, 5]);
  const qVer = (await api(`/customers/${custQ.id}`)).data.version;
  assert.equal((await api.patch(`/customers/${custQ.id}`, { assigned_user_id: salesB.id }, qVer)).status, 200);
  assert.deepEqual(await Promise.all([d, b].map(c => c('/summary').then(r => r.data.customers.total))), [1, 2]);

  const hidden = await mkCust('Hidden', { email: 'hidden@example.com' });
  const repLead = await mkLead(hidden.id, { assigned_user_id: salesB.id });
  const repConv = (await api.post('/conversations', { customer_id: hidden.id, lead_id: repLead.id, assigned_user_id: salesB.id })).data;
  assert.equal((await b('/leads?q=Hidden')).meta.total, 0);
  assert.equal((await b(`/leads/${repLead.id}`)).data.customer, null);
  assert.equal((await b('/conversations?q=hidden%40example.com')).meta.total, 0);
  assert.equal((await b(`/conversations/${repConv.id}`)).data.customer, null);
  assert.equal((await api(`/leads/${repLead.id}`)).data.customer.id, hidden.id);
});

test('user management: invitations, roles, disablement, last owner and cross-tenant isolation', async t => {
  const { api, store, manager, request, login, addUser } = await fixture(t);
  const inv = d => api.post('/users/invitations', d);
  const accept = data => request('/auth/accept-invitation', { method: 'POST', data });

  const listed = await api('/users');
  const self = listed.data.find(u => u.id === manager.id);
  assert.equal(self.is_self, true);
  assert.equal('password_hash' in self || 'auth_version' in self, false);
  assert.equal(listed.meta.counts.by_status.active, 1);

  assert.equal((await inv({ email: 'owner2@example.com', role: 'owner' })).status, 403);
  const invite = await inv({ email: 'New-Sales@Example.com', name: 'New Sales', role: 'sales' });
  assert.equal(invite.status, 201);
  assert.equal(invite.data.email, 'new-sales@example.com');
  assert.ok(invite.data.token.length >= 20);
  assert.equal((await inv({ email: 'new-sales@example.com', role: 'sales' })).error.code, 'INVITATION_PENDING');
  assert.equal((await api('/users/invitations')).data.length, 1);

  const uPath = id => `/users/${id}`;
  const invited = (await api('/users')).data.find(u => u.email === 'new-sales@example.com');
  assert.equal(invited.status, 'invited');
  assert.equal((await login('new-sales@example.com', 'new-pass-123')).status, 401);
  assert.equal((await api.patch(uPath(invited.id), { status: 'active' })).error.code, 'INVITATION_PENDING');
  assert.equal((await (await addUser({ email: 'viewer@example.com', role: 'bdc' })).api('/users')).status, 403);

  const accepted = await accept({ token: invite.data.token, name: 'New Sales', password: 'new-pass-123' });
  assert.equal(accepted.status, 200);
  const sTok = accepted.data.access_token;
  assert.equal((await accept({ token: invite.data.token, password: 'new-pass-123' })).error.code, 'INVALID_INVITATION');
  assert.equal((await request('/users', { token: sTok })).status, 403);

  assert.equal((await api.patch(uPath(invited.id), { role: 'manager' })).data.role, 'manager');
  assert.equal((await request('/me', { token: sTok })).status, 401);

  const relogin = await login('new-sales@example.com', 'new-pass-123');
  assert.equal((await api.patch(uPath(invited.id), { status: 'disabled' })).data.status, 'disabled');
  assert.equal((await request('/me', { token: relogin.data.access_token })).status, 401);
  assert.equal((await login('new-sales@example.com', 'new-pass-123')).status, 401);
  assert.equal((await api('/users?status=disabled&role=manager')).meta.total, 1);
  for (const q of ['status=nope', 'role=nope']) assert.equal((await api(`/users?${q}`)).status, 422);

  const { user: owner, api: ownerApi } = await addUser({ email: 'owner@example.com', role: 'owner' });
  assert.equal((await api.patch(uPath(owner.id), { role: 'manager' })).status, 403);
  assert.equal((await ownerApi.patch(uPath(owner.id), { role: 'manager' })).error.code, 'LAST_OWNER');
  assert.equal((await ownerApi.patch(uPath(owner.id), { status: 'disabled' })).error.code, 'LAST_OWNER');
  assert.equal((await ownerApi.patch(uPath(owner.id), { name: 'Renamed' })).data.name, 'Renamed');

  createUser(store, { organization_id: manager.organization_id, email: 'owner2@example.com', password: 'owner-pass-12', name: 'Owner 2', role: 'owner' });
  assert.equal((await ownerApi.patch(uPath(owner.id), { role: 'manager' })).status, 200);
  assert.equal((await ownerApi('/me')).status, 401);
  assert.equal((await api.patch(uPath(owner.id), { status: 'disabled' })).status, 200);

  for (const d of [{ email: 'bad', role: 'sales' }, { email: 'a@b.com', role: 'superuser' }, { email: 'a@b.com' }, { email: 'r@b.com', role_ids: ['sales', 'manager'] }]) {
    assert.ok([422, 409].includes((await inv(d)).status));
  }
  assert.equal((await inv({ email: 'manager@example.com', role: 'sales' })).error.code, 'EMAIL_EXISTS');
  const pending = await inv({ email: 'revoke@example.com', role_ids: ['bdc'] });
  assert.equal((await api.del(`/users/invitations/${pending.data.id}`)).status, 204);
  assert.equal((await accept({ token: pending.data.token, password: 'revoked-pass' })).error.code, 'INVALID_INVITATION');
  assert.equal((await api('/users')).data.find(u => u.email === 'revoke@example.com').status, 'disabled');

  const stranger = await addUser({ organization_id: randomUUID(), email: 'stranger@example.com', role: 'owner' });
  assert.equal((await stranger.api('/users')).data.length, 1);
  assert.equal((await stranger.api.patch(uPath(manager.id), { status: 'disabled' })).status, 404);
  assert.equal((await api.patch(uPath(stranger.user.id), { status: 'disabled' })).status, 404);
});
