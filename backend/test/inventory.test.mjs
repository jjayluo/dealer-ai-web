import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fixture, vehicle } from './_fixture.mjs';

test('authentication, errors, untrusted origin and static file allowlist', async t => {
  const { api, base, request, login } = await fixture(t);
  assert.equal((await request('/vehicles')).status, 401);
  assert.equal((await request('/vehicles', { token: 'bad.token.value' })).status, 401);
  assert.equal((await api('/me')).data.email, 'manager@example.com');
  assert.equal((await login('manager@example.com', 'wrong')).status, 401);

  for (const path of ['/backend/.env', '/backend/data/dealer.sqlite', '/.git/config', '/docs/README.md', '/api/v1/nope']) {
    assert.ok((await fetch(base + path)).status >= 400, path);
  }
  assert.equal((await fetch(`${base}/app/`)).status, 200);
  if (existsSync(resolve('public/customer-chat.js'))) {
    const asset = await fetch(`${base}/app/customer-chat.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') || '', /text\/javascript/);
  }

  assert.equal((await api('/vehicles', { method: 'POST', body: '{', headers: { 'Content-Type': 'application/json' } })).status, 400);
  assert.equal((await api('/vehicles', { method: 'POST', data: {}, headers: { Origin: 'https://untrusted.example' } })).status, 403);
});

test('vehicle CRUD, normalization, filters, pagination and summaries', async t => {
  const { api } = await fixture(t);
  const created = await api('/vehicles', { method: 'POST', data: vehicle({ stock_number: ' a-1 ', vin: '1hgcm82633a004352' }) });
  assert.equal(created.status, 201);
  assert.equal(created.data.stock_number, 'A-1');
  const id = created.data.id;

  assert.equal((await api(`/vehicles/${id}`)).data.vin, '1HGCM82633A004352');
  const filtered = await api('/vehicles?make=Honda&price_min=8000&price_max=9000&q=Accord&page_size=1');
  assert.equal(filtered.meta.total, 1);
  assert.equal(filtered.data.length, 1);
  assert.equal((await api('/vehicles?make=Toyota')).meta.total, 0);
  assert.equal((await api('/vehicles?page=2&page_size=1')).data.length, 0);
  assert.equal((await api('/summary')).data.vehicles.by_status.available, 1);

  const patched = await api(`/vehicles/${id}`, { method: 'PATCH', version: 1, data: { list_price: 8500 } });
  assert.equal(patched.data.version, 2);
  assert.equal(patched.data.make, 'Honda');
  assert.equal((await api(`/vehicles/${id}`, { method: 'DELETE', version: 2 })).status, 204);
  assert.equal((await api(`/vehicles/${id}`)).status, 404);
  assert.equal((await api('/vehicles')).meta.total, 0);
});

test('drivetrain and body_type validate and persist through edits', async t => {
  const { api } = await fixture(t);
  for (const [index, drivetrain] of ['FWD', 'RWD', 'AWD', '4WD', 'Unknown'].entries()) {
    const suffix = String(index + 1).padStart(6, '0');
    const created = await api('/vehicles', {
      method: 'POST',
      data: vehicle({ stock_number: `DRV-${index + 1}`, vin: `1HGCM82633A${suffix}`, drivetrain, body_type: 'Hatchback' }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.drivetrain, drivetrain);
    assert.equal(created.data.body_type, 'Hatchback');
  }

  const edited = await api('/vehicles', {
    method: 'POST',
    data: vehicle({ stock_number: 'DRV-EDIT', vin: '1HGCM82633A100001', drivetrain: 'AWD', body_type: 'Hatchback' }),
  });
  const patched = await api(`/vehicles/${edited.data.id}`, { method: 'PATCH', version: 1, data: { list_price: 9000 } });
  assert.equal(patched.data.drivetrain, 'AWD');
  assert.equal(patched.data.body_type, 'Hatchback');
  const changed = await api(`/vehicles/${edited.data.id}`, { method: 'PATCH', version: 2, data: { drivetrain: '4WD' } });
  assert.equal(changed.data.drivetrain, '4WD');

  const invalid = await api('/vehicles', {
    method: 'POST',
    data: vehicle({ stock_number: 'DRV-BAD', vin: '1HGCM82633A100002', drivetrain: 'Front-wheel drive' }),
  });
  assert.equal(invalid.status, 422);
  assert.ok(invalid.error.field_errors.drivetrain);

  const defaulted = await api('/vehicles', {
    method: 'POST',
    data: vehicle({ stock_number: 'DRV-DEFAULT', vin: '1HGCM82633A100003' }),
  });
  assert.equal(defaulted.status, 201);
  assert.equal(defaulted.data.drivetrain, 'Unknown');
});

test('draft mileage can be unknown and draft stock stays private', async t => {
  const { api, request } = await fixture(t);
  const stock = vehicle({ mileage: undefined });
  assert.equal((await api('/vehicles', { method: 'POST', data: stock })).status, 422);

  const draft = (await api('/vehicles', { method: 'POST', data: { ...stock, status: 'draft' } })).data;
  assert.equal(draft.mileage ?? null, null);
  assert.equal((await request(`/public/vehicles/${draft.id}`)).status, 404);
  assert.equal((await api(`/vehicles/${draft.id}`, { method: 'PATCH', version: 1, data: { status: 'available', mileage: 0 } })).data.mileage, 0);
});

test('validation rejects invalid VINs, prices, years, input types and query values', async t => {
  const { api } = await fixture(t);
  const badInputs = [
    { vin: 'INVALID' },
    { list_price: -1 },
    { list_price: 1.001 },
    { minimum_price: 99999 },
    { mileage: 1.5 },
    { year: 1800 },
    { year: '2003' },
    { acquired_at: '2026-02-30' },
    { status: 'unknown' },
    { organization_id: 'forged' },
  ];
  for (const change of badInputs) {
    const result = await api('/vehicles', { method: 'POST', data: vehicle(change) });
    assert.equal(result.status, 422, JSON.stringify(change));
    assert.ok(result.error.request_id);
  }
  assert.equal((await api('/vehicles', { method: 'POST', data: [] })).status, 422);
  for (const query of ['page=0', 'page_size=101', 'page=abc', 'price_min=nope', 'price_min=10&price_max=1', 'status=nope']) {
    assert.equal((await api(`/vehicles?${query}`)).status, 422, query);
  }
  assert.equal((await api('/vehicles', { method: 'POST', data: vehicle({ status: 'draft', vin: null }) })).status, 201);
});

test('duplicate VIN and stock numbers conflict, even after archival', async t => {
  const { api } = await fixture(t);
  const created = await api('/vehicles', { method: 'POST', data: vehicle() });
  assert.equal((await api('/vehicles', { method: 'POST', data: vehicle({ stock_number: 'A-2' }) })).status, 409);
  assert.equal((await api('/vehicles', { method: 'POST', data: vehicle({ vin: '5YJ3E1EB7PF123456' }) })).status, 409);
  await api(`/vehicles/${created.data.id}`, { method: 'DELETE', version: 1 });
  assert.equal((await api('/vehicles', { method: 'POST', data: vehicle() })).status, 409);
});

test('optimistic concurrency prevents stale edits and sold inventory cannot reopen', async t => {
  const { api } = await fixture(t);
  const { data } = await api('/vehicles', { method: 'POST', data: vehicle() });
  const path = `/vehicles/${data.id}`;

  assert.equal((await api(path, { method: 'PATCH', data: { mileage: 90000 } })).status, 428);
  const updates = await Promise.all([
    api(path, { method: 'PATCH', version: 1, data: { mileage: 90000 } }),
    api(path, { method: 'PATCH', version: 1, data: { mileage: 91000 } }),
  ]);
  assert.deepEqual(updates.map(r => r.status).sort(), [200, 409]);
  assert.equal((await api(path, { method: 'DELETE', version: 1 })).error.code, 'STALE_VERSION');
  assert.equal((await api(`${path}/activity`)).data.length, 2);

  const sold = (await api('/vehicles', { method: 'POST', data: vehicle({ stock_number: 'SOLD-1', vin: '5YJ3E1EB7PF123456', status: 'sold' }) })).data;
  assert.ok(sold.sold_at);
  assert.equal((await api(`/vehicles/${sold.id}`, { method: 'PATCH', version: 1, data: { status: 'available' } })).status, 409);
});

test('multipart photo upload, retrieval, reorder, limit, validation and deletion', async t => {
  const { api, base, token } = await fixture(t);
  const car = (await api('/vehicles', { method: 'POST', data: vehicle() })).data;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');

  const upload = async (bytes, mime, primary = false) => {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime }), 'photo.png');
    if (primary) form.append('is_primary', 'true');
    const res = await fetch(`${base}/api/v1/vehicles/${car.id}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    return { status: res.status, ...await res.json() };
  };

  assert.equal((await upload('not an image', 'image/png')).status, 422);
  const first = await upload(png, 'image/png');
  assert.equal(first.status, 201);
  assert.equal(first.data.is_primary, true);

  const fetched = await fetch(base + first.data.url, { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), png);

  const second = await upload(png, 'image/png', true);
  assert.equal(second.data.is_primary, true);
  assert.equal((await api('/vehicles')).data[0].primary_photo, second.data.url);

  const mediaPath = `/vehicles/${car.id}/media`;
  const order = [first.data.id, second.data.id];
  const version = (await api(`/vehicles/${car.id}`)).data.version;
  assert.equal((await api(mediaPath, { method: 'PATCH', version, data: { media_ids: [order[0], order[0]] } })).status, 422);
  const moves = await Promise.all([order, [...order].reverse()].map(media_ids =>
    api(mediaPath, { method: 'PATCH', version, data: { media_ids } }),
  ));
  assert.deepEqual(moves.map(r => r.status).sort(), [200, 409]);

  const photos = (await api(mediaPath)).data;
  assert.equal(photos.filter(p => p.is_primary).length, 1);
  assert.deepEqual(photos.map(p => p.id), moves.find(r => r.status === 200).data.map(p => p.id));

  for (let i = 2; i < 10; i++) assert.equal((await upload(png, 'image/png')).status, 201);
  assert.equal((await upload(png, 'image/png')).status, 422);

  assert.equal((await api(`${mediaPath}/${first.data.id}`, { method: 'DELETE' })).status, 204);
  const remaining = (await api(mediaPath)).data;
  assert.equal(remaining.length, 9);
  assert.equal(remaining.filter(p => p.is_primary).length, 1);
});

test('price estimate endpoint returns itemized out-the-door total and validates ZIP', async t => {
  const { api } = await fixture(t);
  const car = (await api('/vehicles', { method: 'POST', data: vehicle({ list_price: 10000 }) })).data;

  const standard = await api(`/vehicles/${car.id}/price-estimate?zip=91731`);
  assert.equal(standard.status, 200);
  assert.equal(standard.data.vehicle_price, 10000);
  assert.equal(standard.data.tax, 1000);
  assert.equal(standard.data.title, 50);
  assert.equal(standard.data.registration, 200);
  assert.equal(standard.data.total, 11250);
  assert.equal(standard.data.test_only, true);

  const cash = await api(`/vehicles/${car.id}/price-estimate?zip=91731&cash=1`);
  assert.equal(cash.status, 200);
  assert.equal(cash.data.cash_discount, 200);
  assert.equal(cash.data.discounted_price, 9800);
  assert.equal(cash.data.tax, 980);
  assert.equal(cash.data.total, 11030);

  assert.equal((await api(`/vehicles/${car.id}/price-estimate?zip=90000`)).status, 422);
});
