import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../domain.mjs';
import { createUser } from '../auth.mjs';
import { createApp } from '../server.mjs';
import { generateReply } from '../ai.mjs';

export const vehicle = (extra = {}) => ({
  stock_number: 'A-1',
  vin: '1HGCM82633A004352',
  year: 2003,
  make: 'Honda',
  model: 'Accord',
  mileage: 80000,
  list_price: 8995,
  ...extra,
});

export async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dealer-api-test-'));
  const store = new Store(join(dir, 'dealer.sqlite'));
  const manager = createUser(store, {
    organization_id: randomUUID(),
    email: 'manager@example.com',
    password: 'test-password',
    name: 'Manager',
  });

  const prev = {
    origin: process.env.APP_ORIGIN,
    provider: process.env.AI_PROVIDER,
    publicOrg: process.env.DEALER_PUBLIC_ORG_ID,
  };
  process.env.AI_PROVIDER = 'local';
  delete process.env.DEALER_PUBLIC_ORG_ID;

  const { server } = createApp({
    store,
    aiReply: options.aiReply ?? generateReply,
    ...(options.translateText ? { translateText: options.translateText } : {}),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.APP_ORIGIN = base;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, env] of [['origin', 'APP_ORIGIN'], ['provider', 'AI_PROVIDER'], ['publicOrg', 'DEALER_PUBLIC_ORG_ID']]) {
      if (prev[k] === undefined) delete process.env[env];
      else process.env[env] = prev[k];
    }
  });

  async function request(path, { method = 'GET', data, token, version, headers = {}, body } = {}) {
    const reqHeaders = { ...headers };
    if (data !== undefined) {
      body = JSON.stringify(data);
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    if (version !== undefined) reqHeaders['If-Match'] = String(version);
    const response = await fetch(`${base}/api/v1${path}`, { method, body, headers: reqHeaders });
    const parsed = response.status === 204 ? null : await response.json();
    return { status: response.status, ...parsed };
  }

  const login = (email, password) =>
    request('/auth/login', { method: 'POST', data: { email, password } });

  function asToken(userToken) {
    const client = (path, opts = {}) => request(path, { token: userToken, ...opts });
    client.token = userToken;
    client.post = (path, data, opts = {}) => client(path, { method: 'POST', data, ...opts });
    client.patch = (path, data, version, opts = {}) => client(path, { method: 'PATCH', data, version, ...opts });
    client.del = (path, version, opts = {}) => client(path, { method: 'DELETE', version, ...opts });
    return client;
  }

  async function loginAs(email, password) {
    const res = await login(email, password);
    return asToken(res.data.access_token);
  }

  async function addUser({ email, role = 'manager', name = role, password = 'test-user-123', organization_id = manager.organization_id }) {
    const user = createUser(store, { organization_id, email, password, name, role });
    return { user, api: await loginAs(email, password) };
  }

  const api = await loginAs(manager.email, 'test-password');
  return { store, manager, base, request, api, token: api.token, login, loginAs, asToken, addUser };
}
