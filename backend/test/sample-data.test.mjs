import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../domain.mjs';
import { createUser } from '../auth.mjs';
import { seedSampleData } from '../sample-data.mjs';

const createOwner = store => createUser(store, {
  organization_id: randomUUID(),
  email: `owner-${randomUUID()}@example.com`,
  password: 'sample-password',
  name: 'Sample Owner',
  role: 'owner',
});

function withSeedEnv(t, value) {
  const prev = process.env.DEALER_SEED_SAMPLE_DATA;
  t.after(() => {
    if (prev === undefined) delete process.env.DEALER_SEED_SAMPLE_DATA;
    else process.env.DEALER_SEED_SAMPLE_DATA = prev;
  });
  if (value === undefined) delete process.env.DEALER_SEED_SAMPLE_DATA;
  else process.env.DEALER_SEED_SAMPLE_DATA = value;
}

test('first-run seeding populates public inventory and conversations once without duplicating', t => {
  withSeedEnv(t, undefined);
  const store = new Store();
  t.after(() => store.close());

  const owner = createOwner(store);
  const seeded = seedSampleData(store);
  assert.ok(seeded && seeded.vehicles > 0 && seeded.conversations > 0);

  const vehicles = store.all('vehicles', owner).length;
  const conversations = store.listConversations(owner);
  assert.equal(vehicles, seeded.vehicles);
  assert.equal(conversations.pagination.total, seeded.conversations);
  assert.ok(store.publicVehicleList(new URLSearchParams()).pagination.total > 0);
  assert.ok(conversations.data.every(c => store.getConversation(c.id, owner).messages.some(m => m.direction === 'inbound')));

  assert.equal(seedSampleData(store), null);
  assert.equal(store.all('vehicles', owner).length, vehicles);
  assert.equal(store.listConversations(owner).pagination.total, seeded.conversations);
});

test('setting DEALER_SEED_SAMPLE_DATA=0 leaves an empty database unseeded', t => {
  withSeedEnv(t, '0');
  const store = new Store();
  t.after(() => store.close());

  const owner = createOwner(store);
  assert.equal(seedSampleData(store), null);
  assert.equal(store.all('vehicles', owner).length, 0);
  assert.equal(store.listConversations(owner).pagination.total, 0);
  assert.equal(store.publicVehicleList(new URLSearchParams()).pagination.total, 0);
});
