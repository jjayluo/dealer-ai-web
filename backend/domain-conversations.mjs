import { randomUUID } from 'node:crypto';
import { CONVERSATION_CHANNELS, CONVERSATION_STATUSES, managerRoles, ApiError, fail, integerParam } from './schema.mjs';

export const conversationMethods = {
  conversationScope(actor) {
    if (managerRoles.includes(actor.role)) return { sql: '', params: [] };
    if (actor.role === 'sales') return { sql: 'AND assigned_user_id = ?', params: [actor.id] };
    if (actor.role === 'bdc') return { sql: "AND (assigned_user_id = ? OR assigned_user_id IS NULL OR assigned_user_id = '')", params: [actor.id] };
    return { sql: 'AND 0', params: [] };
  },
  conversationRow(id, actor) {
    const scope = this.conversationScope(actor);
    const row = this.db.prepare(`SELECT * FROM conversations WHERE id = ? AND organization_id = ? ${scope.sql}`).get(id, actor.organization_id, ...scope.params);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Conversation not found');
    return row;
  },
  conversationView(row, actor) {
    const customer = this.related('customers', row.customer_id, actor);
    return {
      ...row,
      ai_auto_reply_enabled: Boolean(row.ai_auto_reply_enabled),
      customer,
      inquiry_name: customer ? row.inquiry_name : null,
      vehicle: this.related('vehicles', row.vehicle_id, actor),
      lead: this.related('leads', row.lead_id, actor),
      assigned_user: row.assigned_user_id ? this.db.prepare('SELECT id, name, role FROM users WHERE id = ? AND organization_id = ?').get(row.assigned_user_id, actor.organization_id) : null,
      unread_count: this.unreadCount(row.id, actor),
    };
  },
  getConversation(id, actor) {
    const row = this.conversationRow(id, actor);
    const conversation = this.conversationView(row, actor);
    conversation.messages = this.conversationMessages(id, actor);
    this.markConversationRead(id, actor);
    conversation.unread_count = 0;
    return conversation;
  },
  listConversations(actor, params = new URLSearchParams()) {
    const page = integerParam(params, 'page', 1, 1000000);
    const page_size = integerParam(params, 'page_size', 20, 100);
    const status = params.get('status');
    if (status && !CONVERSATION_STATUSES.includes(status)) throw new ApiError(422, 'VALIDATION_ERROR', 'Invalid status', { status: `Allowed: ${CONVERSATION_STATUSES.join(', ')}` });
    const channel = params.get('channel');
    if (channel && !CONVERSATION_CHANNELS.includes(channel)) throw new ApiError(422, 'VALIDATION_ERROR', 'Invalid channel', { channel: `Allowed: ${CONVERSATION_CHANNELS.join(', ')}` });
    const unreadOnly = ['1', 'true'].includes(String(params.get('unread_only') || '').toLowerCase());
    const assigned = params.get('assigned_user_id');
    const q = params.get('q')?.trim().toLowerCase();
    const scope = this.conversationScope(actor);
    const all = this.db.prepare(`SELECT * FROM conversations WHERE organization_id = ? ${scope.sql}
      ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC`).all(actor.organization_id, ...scope.params).map(row => this.conversationView(row, actor));
    let rows = all;
    if (channel) rows = rows.filter(row => row.channel === channel);
    if (assigned) rows = rows.filter(row => assigned === 'unassigned' ? !row.assigned_user_id : row.assigned_user_id === assigned);
    if (q) rows = rows.filter(row => {
      const customer = row.customer;
      const vehicle = row.vehicle;
      return [row.inquiry_name, customer?.first_name, customer?.last_name, `${customer?.first_name || ''} ${customer?.last_name || ''}`, customer?.email, customer?.phone,
        vehicle?.year, vehicle?.make, vehicle?.model, vehicle?.stock_number, vehicle?.vin, row.last_message_preview]
        .some(value => String(value ?? '').toLowerCase().includes(q));
    });
    const counts = {
      total: rows.length,
      open: rows.filter(row => row.status === 'open').length,
      closed: rows.filter(row => row.status === 'closed').length,
      unread: rows.filter(row => row.unread_count > 0).length,
    };
    if (status) rows = rows.filter(row => row.status === status);
    if (unreadOnly) rows = rows.filter(row => row.unread_count > 0);
    const total = rows.length;
    return {
      data: rows.slice((page - 1) * page_size, page * page_size),
      pagination: { page, page_size, total, total_pages: Math.ceil(total / page_size) },
      counts,
    };
  },
  createConversation(input, actor) {
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    for (const key of Object.keys(input)) if (!['customer_id', 'vehicle_id', 'lead_id', 'message', 'channel', 'assigned_user_id', 'customer_language', 'reply_language'].includes(key)) fail(key, 'Unknown field');
    if (typeof input.customer_id !== 'string' || !input.customer_id) fail('customer_id', 'Choose a customer');
    let customer;
    try { customer = this.get('customers', input.customer_id, actor); } catch { fail('customer_id', 'Choose a customer in your access scope'); }
    let vehicle = null;
    if (input.vehicle_id !== undefined && input.vehicle_id !== null && input.vehicle_id !== '') {
      try { vehicle = this.get('vehicles', input.vehicle_id, actor); } catch { fail('vehicle_id', 'Choose an available vehicle'); }
    }
    let lead = null;
    if (input.lead_id !== undefined && input.lead_id !== null && input.lead_id !== '') {
      try { lead = this.get('leads', input.lead_id, actor); } catch { fail('lead_id', 'Choose a lead in your access scope'); }
      if (lead.customer_id !== customer.id) fail('lead_id', 'The lead belongs to a different customer');
      if (vehicle && lead.vehicle_id && lead.vehicle_id !== vehicle.id) fail('vehicle_id', 'The vehicle does not match the lead');
    }
    if (!lead) {
      lead = this.all('leads', actor).find(item => item.customer_id === customer.id && (!vehicle || item.vehicle_id === vehicle.id) && !['won', 'lost'].includes(item.status)) || null;
    }
    const channel = input.channel ?? 'web';
    if (!CONVERSATION_CHANNELS.includes(channel)) fail('channel', `Allowed: ${CONVERSATION_CHANNELS.join(', ')}`);
    const customerLanguage = typeof input.customer_language === 'string' && input.customer_language.trim() ? input.customer_language.trim() : 'en';
    const replyLanguage = typeof input.reply_language === 'string' && input.reply_language.trim() ? input.reply_language.trim() : 'en';
    if (customerLanguage.length > 10) fail('customer_language', 'Use a language code of at most 10 characters');
    if (replyLanguage.length > 10) fail('reply_language', 'Use a language code of at most 10 characters');
    let assigned = actor.id;
    if (Object.hasOwn(input, 'assigned_user_id') && input.assigned_user_id !== undefined) {
      if (!managerRoles.includes(actor.role) && input.assigned_user_id !== actor.id) throw new ApiError(403, 'FORBIDDEN', 'You can only assign conversations to yourself');
      assigned = input.assigned_user_id === '' ? null : input.assigned_user_id;
      if (assigned && !this.activeUser(assigned, actor.organization_id)) fail('assigned_user_id', 'Choose an active user in this dealership');
    }
    let message = null;
    if (input.message !== undefined) {
      if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 5000) fail('message', 'Enter a question of 1–5000 characters');
      message = input.message.trim();
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO conversations (id, organization_id, customer_id, vehicle_id, lead_id, channel, status, assigned_user_id, customer_language, reply_language, ai_auto_reply_enabled, last_message_at, last_message_preview, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 0, ?, ?, 1, ?, ?)`)
        .run(id, actor.organization_id, customer.id, vehicle?.id ?? null, lead?.id ?? null, channel, assigned, customerLanguage, replyLanguage, message ? now : null, message ? message.slice(0, 200) : null, now, now);
      if (message) {
        this.db.prepare(`INSERT INTO messages (id, organization_id, conversation_id, sender_type, sender_user_id, direction, body, original_body, original_language, translated_language, translation_provider, ai_generated, ai_confidence, channel, delivery_status, external_message_id, created_at)
          VALUES (?, ?, ?, 'customer', NULL, 'inbound', ?, ?, ?, NULL, NULL, 0, NULL, ?, 'received', NULL, ?)`)
          .run(randomUUID(), actor.organization_id, id, message, message, customerLanguage, channel, now);
      }
      this.recordOptOut(customer.id, message, actor, id);
      this.markConversationRead(id, actor);
      this.audit('conversations', id, actor, 'conversation_created', { customer_id: customer.id, vehicle_id: vehicle?.id ?? null, lead_id: lead?.id ?? null, channel });
      return this.getConversation(id, actor);
    });
  },
  aiContext(id, actor) {
    const conversation = this.conversationRow(id, actor);
    const customer = this.get('customers', conversation.customer_id, actor, true, true);
    if (customer.do_not_contact) throw new ApiError(409, 'CONTACT_SUPPRESSED', 'This customer is marked do not contact');
    if (conversation.status !== 'open') throw new ApiError(409, 'CONVERSATION_CLOSED', 'Reopen the conversation before requesting a draft');
    if (!conversation.vehicle_id) throw new ApiError(422, 'VEHICLE_REQUIRED', 'Link a vehicle before requesting an AI reply');
    let vehicle;
    try { vehicle = this.get('vehicles', conversation.vehicle_id, actor); } catch { throw new ApiError(422, 'VEHICLE_REQUIRED', 'The linked vehicle is unavailable'); }
    const question = this.db.prepare(`SELECT id, body, rowid AS sequence, created_at FROM messages WHERE organization_id = ? AND conversation_id = ? AND direction = 'inbound' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(actor.organization_id, id);
    if (!question) throw new ApiError(422, 'NO_CUSTOMER_MESSAGE', 'Add the customer question before requesting an AI reply');
    // Anchor history at the question being answered, including ties within one millisecond.
    const history = this.db.prepare(`SELECT direction, substr(body, 1, 1200) AS body FROM messages
      WHERE organization_id = ? AND conversation_id = ? AND (created_at, rowid) < (?, ?)
      ORDER BY created_at DESC, rowid DESC LIMIT 8`)
      .all(actor.organization_id, id, question.created_at, question.sequence).reverse();
    return { conversation, customer, vehicle, question, history };
  },
  updateConversation(id, input, actor, expectedVersion) {
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    for (const key of Object.keys(input)) if (!['status', 'assigned_user_id'].includes(key)) fail(key, 'Unknown or read-only field');
    return this.transaction(() => {
      const conversation = this.conversationRow(id, actor);
      if (conversation.version !== expectedVersion) throw new ApiError(409, 'STALE_VERSION', 'This conversation changed. Reload it before saving.');
      const next = { status: conversation.status, assigned_user_id: conversation.assigned_user_id };
      if (Object.hasOwn(input, 'status')) {
        if (!CONVERSATION_STATUSES.includes(input.status)) fail('status', `Allowed: ${CONVERSATION_STATUSES.join(', ')}`);
        next.status = input.status;
      }
      if (Object.hasOwn(input, 'assigned_user_id') && input.assigned_user_id !== undefined) {
        if (!managerRoles.includes(actor.role) && input.assigned_user_id !== actor.id) throw new ApiError(403, 'FORBIDDEN', 'You can only assign conversations to yourself');
        next.assigned_user_id = input.assigned_user_id === '' ? null : input.assigned_user_id;
        if (next.assigned_user_id && !this.activeUser(next.assigned_user_id, actor.organization_id)) fail('assigned_user_id', 'Choose an active user in this dealership');
      }
      const now = new Date().toISOString();
      this.db.prepare('UPDATE conversations SET status = ?, assigned_user_id = ?, version = version + 1, updated_at = ? WHERE id = ? AND organization_id = ?')
        .run(next.status, next.assigned_user_id, now, id, actor.organization_id);
      const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => conversation[key] !== value).map(([key, value]) => [key, { before: conversation[key], after: value }]));
      this.audit('conversations', id, actor, 'conversation_updated', changes);
      return this.getConversation(id, actor);
    });
  },
};
