import { randomUUID } from 'node:crypto';
import { managerRoles, ApiError, fail, validate } from './schema.mjs';

export const crmMethods = {
  unpack(row) {
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Record not found');
    const { data, ...rest } = row;
    return { ...JSON.parse(data), ...rest };
  },
  scopeClause(kind, actor) {
    if (!['customers', 'leads'].includes(kind) || managerRoles.includes(actor.role)) return { sql: '', params: [] };
    if (actor.role === 'sales') return { sql: "AND json_extract(data, '$.assigned_user_id') = ?", params: [actor.id] };
    if (actor.role === 'bdc') return { sql: "AND (json_extract(data, '$.assigned_user_id') = ? OR json_extract(data, '$.assigned_user_id') IS NULL OR json_extract(data, '$.assigned_user_id') = '')", params: [actor.id] };
    return { sql: 'AND 0', params: [] };
  },
  get(kind, id, actor, includeArchived = false, allowOutOfScope = false) {
    const scope = allowOutOfScope ? { sql: '', params: [] } : this.scopeClause(kind, actor);
    return this.unpack(this.db.prepare(`SELECT * FROM ${kind} WHERE id = ? AND organization_id = ? ${includeArchived ? '' : 'AND archived_at IS NULL'} ${scope.sql}`).get(id, actor.organization_id, ...scope.params));
  },
  all(kind, actor) {
    const scope = this.scopeClause(kind, actor);
    return this.db.prepare(`SELECT * FROM ${kind} WHERE organization_id = ? AND archived_at IS NULL ${scope.sql} ORDER BY created_at DESC, id`).all(actor.organization_id, ...scope.params).map(r => this.unpack(r));
  },
  related(kind, id, actor) {
    if (!id) return null;
    try { return this.project(kind, this.get(kind, id, actor, true), actor); }
    catch (error) { if (error.status === 404) return null; throw error; }
  },
  project(kind, record, actor) {
    const result = { ...record };
    if (kind === 'vehicles' && !['owner', 'manager'].includes(actor.role)) {
      delete result.purchase_cost; delete result.minimum_price; delete result.internal_notes;
      delete result.history_report_url; delete result.mileage_conflict; delete result.inspection_conflict;
      delete result.test_current_mileage; delete result.test_mileage_note;
    }
    return result;
  },
  references(kind, data, actor, previous = {}, input = {}) {
    if (kind === 'leads' && !previous.id && data.status !== 'new') fail('status', 'New leads must start at the new stage');
    for (const [key, type] of [['customer_id', 'customers'], ['vehicle_id', 'vehicles'], ['interested_vehicle_id', 'vehicles']]) {
      const reopening = kind === 'leads' && ['won', 'lost'].includes(previous.status) && !['won', 'lost'].includes(data.status);
      if (data[key] && (data[key] !== previous[key] || reopening)) {
        try { this.get(type, data[key], actor); } catch { fail(key, 'Related record is missing or unavailable'); }
      }
    }
    if (data.assigned_user_id && !this.db.prepare('SELECT id FROM users WHERE id = ? AND organization_id = ? AND active = 1').get(data.assigned_user_id, actor.organization_id)) fail('assigned_user_id', 'Choose an active user in this dealership');
    if (kind === 'vehicles' && previous.status === 'sold' && data.status !== 'sold') throw new ApiError(409, 'STATE_CONFLICT', 'Sold inventory cannot be reopened through an ordinary edit');
    if (kind === 'leads' && data.status === 'lost' && !data.lost_reason) fail('lost_reason', 'A reason is required when marking a lead lost');
    if (kind === 'leads' && previous.status && previous.status !== data.status) {
      const transitions = { new: ['working', 'lost'], working: ['qualified', 'lost'], qualified: ['working', 'lost'], won: [], lost: ['working'] };
      if (!transitions[previous.status].includes(data.status)) throw new ApiError(409, 'STATE_CONFLICT', `Cannot move lead from ${previous.status} to ${data.status}`);
      if (previous.status === 'lost' && !['manager', 'owner'].includes(actor.role)) throw new ApiError(403, 'FORBIDDEN', 'Only a manager can reopen a lost lead');
      if (data.status === 'lost' && (!Object.hasOwn(input, 'lost_reason') || !data.lost_reason)) fail('lost_reason', 'A reason is required when marking a lead lost');
      if (previous.status === 'lost' && (!Object.hasOwn(input, 'reopen_reason') || !data.reopen_reason)) fail('reopen_reason', 'A reason is required when reopening a lost lead');
    }
  },
  audit(kind, id, actor, action, changes) {
    this.db.prepare('INSERT INTO activity VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), actor.organization_id, kind, id, actor.id, action, JSON.stringify(changes), new Date().toISOString());
  },
  save(kind, input, actor, id, expectedVersion) {
    if (kind === 'vehicles' && !managerRoles.includes(actor.role)) throw new ApiError(403, 'FORBIDDEN', 'Inventory changes require manager access');
    try {
      return this.transaction(() => {
        const previous = id ? this.get(kind, id, actor) : {};
        if (id && previous.version !== expectedVersion) throw new ApiError(409, 'STALE_VERSION', 'This record changed. Reload it before saving.');
        let review;
        if (kind === 'customers' && !id && input && Object.hasOwn(input, 'duplicate_review')) {
          ({ duplicate_review: review, ...input } = input);
          if (!Array.isArray(review) || review.some(value => typeof value !== 'string')) fail('duplicate_review', 'Expected a list of reviewed customer IDs');
        }
        const data = validate(kind, input, previous);
        if (kind === 'customers' && !id) {
          const candidates = this.duplicates(data, actor);
          if ((candidates.length || review?.length) && (review?.length !== candidates.length || !candidates.every(c => review.includes(c.id)))) {
            const error = new ApiError(409, 'DUPLICATE_REVIEW', 'Review the matching contacts before creating a separate profile.');
            error.duplicate_candidates = candidates;
            throw error;
          }
        }
        if (['customers', 'leads'].includes(kind) && !managerRoles.includes(actor.role)) {
          if (Object.hasOwn(input, 'assigned_user_id')) {
            if (!input.assigned_user_id || input.assigned_user_id !== actor.id) throw new ApiError(403, 'FORBIDDEN', 'You can only keep records assigned to yourself');
          } else if (!id) {
            data.assigned_user_id = actor.id;
          }
        }
        this.references(kind, data, actor, previous, input);
        const now = new Date().toISOString();
        if (kind === 'vehicles' && data.status === 'sold') data.sold_at = previous.sold_at || now;
        if (kind === 'leads') {
          data.last_activity_at = now;
          if (data.status !== 'lost') delete data.lost_reason;
          if (data.status !== 'working') delete data.reopen_reason;
        }
        if (id) this.db.prepare(`UPDATE ${kind} SET data = ?, version = version + 1, updated_at = ? WHERE id = ? AND organization_id = ?`).run(JSON.stringify(data), now, id, actor.organization_id);
        else {
          id = randomUUID();
          this.db.prepare(`INSERT INTO ${kind} (id, organization_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, actor.organization_id, JSON.stringify(data), now, now);
        }
        const changes = Object.fromEntries(Object.entries(data).filter(([key, value]) => previous[key] !== value).map(([key, value]) => [key, { before: previous[key] ?? null, after: value }]));
        this.audit(kind, id, actor, previous.id ? 'updated' : 'created', changes);
        if (review?.length) this.audit(kind, id, actor, 'distinct_customer_confirmed', { reviewed_count: review.length });
        return this.get(kind, id, actor);
      });
    } catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/.test(error.message)) throw new ApiError(409, 'DUPLICATE', kind === 'vehicles' ? 'VIN or stock number already exists, including archived vehicles' : 'This external lead already exists');
      throw error;
    }
  },
  archive(kind, id, actor, version) {
    if (!['owner', 'manager'].includes(actor.role)) throw new ApiError(403, 'FORBIDDEN', 'Archival requires manager access');
    return this.transaction(() => {
      const record = this.get(kind, id, actor);
      if (record.version !== version) throw new ApiError(409, 'STALE_VERSION', 'This record changed. Reload before archiving.');
      if (kind !== 'leads' && this.all('leads', actor).some(l => !['won', 'lost'].includes(l.status) && l[kind === 'customers' ? 'customer_id' : 'vehicle_id'] === id)) throw new ApiError(409, 'ACTIVE_LEADS', 'Close or reassign active leads before archiving this record');
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE ${kind} SET archived_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND organization_id = ?`).run(now, now, id, actor.organization_id);
      this.audit(kind, id, actor, 'archived', {});
    });
  },
  notes(id, actor) {
    this.get('customers', id, actor);
    return this.db.prepare(`SELECT n.*, u.name AS author_name FROM notes n LEFT JOIN users u ON u.id = n.author_user_id
      WHERE n.customer_id = ? AND n.organization_id = ? ORDER BY n.is_pinned DESC, n.created_at DESC, n.id`).all(id, actor.organization_id).map(n => ({ ...n, is_pinned: Boolean(n.is_pinned) }));
  },
  addNote(id, input, actor) {
    if (!input || Object.keys(input).some(k => !['note_text', 'is_pinned'].includes(k))) fail('body', 'Only note_text and is_pinned are accepted');
    if (typeof input.note_text !== 'string' || !input.note_text.trim() || input.note_text.length > 10000) fail('note_text', 'Enter a note of 1–10000 characters');
    if (input.is_pinned !== undefined && typeof input.is_pinned !== 'boolean') fail('is_pinned', 'Expected boolean');
    return this.transaction(() => {
      this.get('customers', id, actor);
      const note = { id: randomUUID(), organization_id: actor.organization_id, customer_id: id, author_user_id: actor.id, note_text: input.note_text.trim(), is_pinned: input.is_pinned ?? false, created_at: new Date().toISOString() };
      this.db.prepare('INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?, ?)').run(note.id, note.organization_id, id, actor.id, note.note_text, Number(note.is_pinned), note.created_at);
      this.audit('customers', id, actor, 'note_added', { note_id: note.id });
      return note;
    });
  },
  activity(kind, id, actor) {
    this.get(kind, id, actor);
    return this.db.prepare('SELECT * FROM activity WHERE kind = ? AND record_id = ? AND organization_id = ? ORDER BY created_at DESC, rowid DESC').all(kind, id, actor.organization_id).map(r => ({ ...r, changes: this.project(kind, JSON.parse(r.changes), actor) }));
  },
  duplicates(data, actor, excludeId) {
    return this.all('customers', actor).filter(c => c.id !== excludeId && ((data.email && c.email === data.email) || (data.phone && c.phone === data.phone))).map(c => ({ id: c.id, first_name: c.first_name, last_name: c.last_name }));
  },
  media(id, actor) {
    this.get('vehicles', id, actor);
    return this.db.prepare('SELECT id, mime, created_at FROM media WHERE vehicle_id = ? AND organization_id = ? ORDER BY sort_position, created_at, id').all(id, actor.organization_id).map((m, index) => ({ ...m, is_primary: index === 0, url: `/api/v1/vehicles/${id}/media/${m.id}` }));
  },
  touchMedia(id, actor, action, changes) {
    this.db.prepare('UPDATE vehicles SET version = version + 1, updated_at = ? WHERE id = ? AND organization_id = ?')
      .run(new Date().toISOString(), id, actor.organization_id);
    this.audit('vehicles', id, actor, action, changes);
  },
  reorderMedia(id, ids, actor, expectedVersion) {
    this.requireManager(actor);
    return this.transaction(() => {
      const vehicle = this.get('vehicles', id, actor);
      if (vehicle.version !== expectedVersion) throw new ApiError(409, 'STALE_VERSION', 'Photos changed. Reload before reordering.');
      const current = this.media(id, actor);
      if (!Array.isArray(ids) || ids.length !== current.length || !current.every(m => ids.includes(m.id))) fail('media_ids', 'Include every current photo exactly once');
      const move = this.db.prepare('UPDATE media SET sort_position = ? WHERE id = ? AND vehicle_id = ? AND organization_id = ?');
      ids.forEach((mediaId, index) => move.run(index, mediaId, id, actor.organization_id));
      this.touchMedia(id, actor, 'photos_reordered', { media_ids: ids });
      return this.media(id, actor);
    });
  },
  addMedia(id, bytes, mime, actor, primary = false) {
    if (!managerRoles.includes(actor.role)) throw new ApiError(403, 'FORBIDDEN', 'Inventory changes require manager access');
    const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const jpg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (!((mime === 'image/png' && png) || (mime === 'image/jpeg' && jpg))) fail('file', 'Choose a PNG or JPEG image');
    return this.transaction(() => {
      if (this.media(id, actor).length >= 10) fail('file', 'A vehicle can have at most 10 images');
      const mediaId = randomUUID();
      const bounds = this.db.prepare('SELECT MIN(sort_position) AS first, MAX(sort_position) AS last FROM media WHERE vehicle_id = ? AND organization_id = ?').get(id, actor.organization_id);
      const position = primary ? (bounds.first ?? 0) - 1 : (bounds.last ?? -1) + 1;
      this.db.prepare('INSERT INTO media (id, organization_id, vehicle_id, content, mime, created_at, sort_position) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(mediaId, actor.organization_id, id, bytes, mime, new Date().toISOString(), position);
      this.touchMedia(id, actor, 'photo_added', { media_id: mediaId });
      return this.media(id, actor).find(m => m.id === mediaId);
    });
  },
};
