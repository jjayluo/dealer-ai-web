import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ROLES, ApiError, schemas, validate, isOptOut, migrateDatabase } from './schema.mjs';
import { crmMethods } from './domain-crm.mjs';
import { userMethods } from './domain-users.mjs';
import { conversationMethods } from './domain-conversations.mjs';
import { messageMethods } from './domain-messages.mjs';
import { publicMethods } from './domain-public.mjs';

export { ROLES, ApiError, schemas, validate, isOptOut };

export class Store {
  constructor(filename = ':memory:') {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    migrateDatabase(this.db);
  }
  close() { this.db.close(); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}

Object.assign(Store.prototype, crmMethods, userMethods, conversationMethods, messageMethods, publicMethods);
