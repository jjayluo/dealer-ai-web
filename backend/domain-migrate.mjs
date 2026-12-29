import { schemas } from './schema.mjs';

export function migrateDatabase(db) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active', auth_version INTEGER NOT NULL DEFAULT 0,
      preferred_language TEXT NOT NULL DEFAULT 'en',
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', last_login_at TEXT);
    CREATE TABLE IF NOT EXISTS invitations (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT NOT NULL,
      email TEXT NOT NULL, role TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, invited_by TEXT NOT NULL,
      expires_at TEXT NOT NULL, accepted_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS invitations_pending ON invitations(organization_id, accepted_at, revoked_at, expires_at);
    CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, customer_id TEXT NOT NULL,
      author_user_id TEXT NOT NULL, note_text TEXT NOT NULL, is_pinned INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, kind TEXT NOT NULL,
      record_id TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, changes TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, vehicle_id TEXT NOT NULL,
      content BLOB NOT NULL, mime TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  const mediaColumns = db.prepare('PRAGMA table_info(media)').all();
  if (!mediaColumns.some(c => c.name === 'sort_position')) db.exec('ALTER TABLE media ADD COLUMN sort_position INTEGER NOT NULL DEFAULT 0');
  const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map(column => column.name));
  for (const [name, definition] of [
    ['status', "TEXT NOT NULL DEFAULT 'active'"],
    ['auth_version', 'INTEGER NOT NULL DEFAULT 0'],
    ['preferred_language', "TEXT NOT NULL DEFAULT 'en'"],
    ['created_at', "TEXT NOT NULL DEFAULT ''"],
    ['updated_at', "TEXT NOT NULL DEFAULT ''"],
    ['last_login_at', 'TEXT'],
  ]) if (!userColumns.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
  const migratedAt = new Date().toISOString();
  db.exec("UPDATE users SET status = CASE WHEN active = 1 THEN 'active' ELSE 'disabled' END WHERE status IS NULL OR status = ''");
  db.exec("UPDATE users SET preferred_language = 'en' WHERE preferred_language IS NULL OR preferred_language = ''");
  db.prepare("UPDATE users SET created_at = ? WHERE created_at = ''").run(migratedAt);
  db.prepare("UPDATE users SET updated_at = ? WHERE updated_at = ''").run(migratedAt);
  for (const kind of Object.keys(schemas)) db.exec(`CREATE TABLE IF NOT EXISTS ${kind} (
    id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
    version INTEGER NOT NULL DEFAULT 1, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ${kind}_tenant ON ${kind}(organization_id, archived_at, created_at);`);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS vehicle_stock ON vehicles(organization_id, json_extract(data, '$.stock_number'));
    CREATE UNIQUE INDEX IF NOT EXISTS vehicle_vin ON vehicles(organization_id, json_extract(data, '$.vin')) WHERE json_extract(data, '$.vin') IS NOT NULL AND json_extract(data, '$.vin') != '';
    CREATE UNIQUE INDEX IF NOT EXISTS lead_external ON leads(organization_id, json_extract(data, '$.source'), json_extract(data, '$.external_lead_id')) WHERE json_extract(data, '$.external_lead_id') IS NOT NULL AND json_extract(data, '$.external_lead_id') != '';
    CREATE INDEX IF NOT EXISTS customers_assigned ON customers(organization_id, json_extract(data, '$.assigned_user_id'));
    CREATE INDEX IF NOT EXISTS leads_assigned ON leads(organization_id, json_extract(data, '$.assigned_user_id'));
  `);
  db.prepare(`UPDATE vehicles SET data = json_set(data, '$.transmission', 'Unknown')
    WHERE json_extract(data, '$.transmission') IS NULL
       OR json_extract(data, '$.transmission') = ''
       OR json_extract(data, '$.transmission') NOT IN ('Automatic', 'Manual', 'CVT', 'eCVT', 'Other', 'Unknown')`).run();
  db.prepare(`UPDATE vehicles SET data = json_set(data, '$.drivetrain',
    CASE UPPER(TRIM(COALESCE(json_extract(data, '$.drivetrain'), '')))
      WHEN 'FWD' THEN 'FWD'
      WHEN 'FRONT-WHEEL DRIVE' THEN 'FWD'
      WHEN 'FRONT WHEEL DRIVE' THEN 'FWD'
      WHEN 'RWD' THEN 'RWD'
      WHEN 'REAR-WHEEL DRIVE' THEN 'RWD'
      WHEN 'REAR WHEEL DRIVE' THEN 'RWD'
      WHEN 'AWD' THEN 'AWD'
      WHEN 'ALL-WHEEL DRIVE' THEN 'AWD'
      WHEN 'ALL WHEEL DRIVE' THEN 'AWD'
      WHEN '4WD' THEN '4WD'
      WHEN '4-WHEEL DRIVE' THEN '4WD'
      WHEN '4 WHEEL DRIVE' THEN '4WD'
      WHEN '4X4' THEN '4WD'
      WHEN 'FOUR-WHEEL DRIVE' THEN '4WD'
      WHEN 'FOUR WHEEL DRIVE' THEN '4WD'
      WHEN 'UNKNOWN' THEN 'Unknown'
      ELSE 'Unknown'
    END)
    WHERE json_extract(data, '$.drivetrain') IS NULL
       OR json_extract(data, '$.drivetrain') = ''
       OR json_extract(data, '$.drivetrain') NOT IN ('FWD', 'RWD', 'AWD', '4WD', 'Unknown')`).run();
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      vehicle_id TEXT,
      lead_id TEXT,
      channel TEXT NOT NULL DEFAULT 'web',
      status TEXT NOT NULL DEFAULT 'open',
      assigned_user_id TEXT,
      customer_language TEXT NOT NULL DEFAULT 'en',
      reply_language TEXT NOT NULL DEFAULT 'en',
      ai_auto_reply_enabled INTEGER NOT NULL DEFAULT 0,
      last_message_at TEXT,
      last_message_preview TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversations_tenant ON conversations(organization_id, status, last_message_at);
    CREATE INDEX IF NOT EXISTS conversations_assigned ON conversations(organization_id, assigned_user_id);
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      sender_type TEXT NOT NULL,
      sender_user_id TEXT,
      direction TEXT NOT NULL,
      body TEXT NOT NULL,
      original_body TEXT,
      original_language TEXT,
      translated_language TEXT,
      translation_provider TEXT,
      ai_generated INTEGER NOT NULL DEFAULT 0,
      ai_confidence REAL,
      channel TEXT NOT NULL DEFAULT 'web',
      delivery_status TEXT NOT NULL DEFAULT 'recorded',
      external_message_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_conversation ON messages(organization_id, conversation_id, created_at);
    CREATE TABLE IF NOT EXISTS conversation_reads (
      conversation_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      last_read_at TEXT NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS inquiry_receipts (
      organization_id TEXT NOT NULL, submission_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      received_at TEXT NOT NULL, PRIMARY KEY (organization_id, submission_id)
    );
    CREATE TABLE IF NOT EXISTS message_operations (
      organization_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      message_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (organization_id, user_id, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS public_inquiry_tokens (
      token TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL UNIQUE,
      submission_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS public_inquiry_tokens_submission ON public_inquiry_tokens(organization_id, submission_id);
    CREATE TABLE IF NOT EXISTS message_translations (
      message_id TEXT NOT NULL,
      target_language TEXT NOT NULL,
      translated_body TEXT NOT NULL,
      provider TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (message_id, target_language)
    );
  `);
  if (!db.prepare('PRAGMA table_info(conversations)').all().some(column => column.name === 'inquiry_name')) {
    db.exec('ALTER TABLE conversations ADD COLUMN inquiry_name TEXT');
  }
}
