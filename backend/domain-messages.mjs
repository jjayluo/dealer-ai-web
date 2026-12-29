import { randomUUID, createHash } from 'node:crypto';
import { CONVERSATION_CHANNELS, isOptOut, ApiError, fail } from './schema.mjs';

export const messageMethods = {
  unreadCount(conversationId, actor) {
    const read = this.db.prepare('SELECT last_read_at FROM conversation_reads WHERE conversation_id = ? AND user_id = ?').get(conversationId, actor.id);
    const row = this.db.prepare(`SELECT COUNT(*) AS total FROM messages WHERE organization_id = ? AND conversation_id = ? AND direction = 'inbound' AND created_at > ?`).get(actor.organization_id, conversationId, read?.last_read_at || '');
    return row.total;
  },
  recordOptOut(customerId, body, actor, conversationId) {
    if (!isOptOut(body)) return;
    const result = this.db.prepare(`UPDATE customers SET data = json_set(data, '$.do_not_contact', json('true')),
      version = version + 1, updated_at = ? WHERE id = ? AND organization_id = ?
      AND COALESCE(json_extract(data, '$.do_not_contact'), 0) = 0`).run(new Date().toISOString(), customerId, actor.organization_id);
    if (result.changes) this.audit('customers', customerId, actor, 'contact_opt_out', { conversation_id: conversationId, do_not_contact: true });
  },
  markConversationRead(conversationId, actor) {
    this.db.prepare(`INSERT INTO conversation_reads (conversation_id, user_id, last_read_at) VALUES (?, ?, ?)
      ON CONFLICT(conversation_id, user_id) DO UPDATE SET last_read_at = excluded.last_read_at`).run(conversationId, actor.id, new Date().toISOString());
  },
  getMessageTranslation(messageId, targetLanguage) {
    return this.db.prepare('SELECT message_id, target_language, translated_body, provider, created_at FROM message_translations WHERE message_id = ? AND target_language = ?')
      .get(messageId, targetLanguage) || null;
  },
  saveMessageTranslation(messageId, targetLanguage, translatedBody, provider) {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO message_translations (message_id, target_language, translated_body, provider, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(message_id, target_language) DO UPDATE SET translated_body = excluded.translated_body, provider = excluded.provider, created_at = excluded.created_at`)
      .run(messageId, targetLanguage, translatedBody, provider, now);
  },
  conversationMessages(conversationId, actor) {
    this.conversationRow(conversationId, actor);
    return this.db.prepare(`SELECT m.*, u.name AS sender_name FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id
      WHERE m.organization_id = ? AND m.conversation_id = ? ORDER BY m.created_at, m.rowid`).all(actor.organization_id, conversationId).map(message => ({ ...message, ai_generated: Boolean(message.ai_generated) }));
  },
  addMessage(conversationId, input, actor, idempotencyKey) {
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    for (const key of Object.keys(input)) if (!['body', 'direction', 'language', 'channel', 'ai_generated'].includes(key)) fail(key, 'Unknown field');
    const conversation = this.conversationRow(conversationId, actor);
    const direction = input.direction ?? 'outbound';
    if (!['inbound', 'outbound'].includes(direction)) fail('direction', 'Allowed: inbound, outbound');
    if (typeof input.body !== 'string' || !input.body.trim() || input.body.length > 5000) fail('body', 'Enter a message of 1–5000 characters');
    const body = input.body.trim();
    const language = typeof input.language === 'string' && input.language.trim() ? input.language.trim() : (direction === 'inbound' ? conversation.customer_language : conversation.reply_language);
    if (language.length > 10) fail('language', 'Use a language code of at most 10 characters');
    const channel = input.channel ?? conversation.channel;
    if (!CONVERSATION_CHANNELS.includes(channel)) fail('channel', `Allowed: ${CONVERSATION_CHANNELS.join(', ')}`);
    const aiGenerated = input.ai_generated === true;
    if (direction === 'inbound' && aiGenerated) fail('ai_generated', 'Inbound messages cannot be AI generated');
    const key = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : null;
    if (direction === 'outbound' && (!key || key.length > 200)) throw new ApiError(428, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header for outbound messages');
    const requestHash = createHash('sha256').update(JSON.stringify({ conversationId, direction, body, language, aiGenerated })).digest('hex');
    const now = new Date().toISOString();
    return this.transaction(() => {
      if (key) {
        const operation = this.db.prepare('SELECT * FROM message_operations WHERE organization_id = ? AND user_id = ? AND idempotency_key = ?').get(actor.organization_id, actor.id, key);
        if (operation) {
          if (operation.request_hash !== requestHash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This operation key was already used with a different request');
          const existing = this.db.prepare('SELECT * FROM messages WHERE id = ? AND organization_id = ?').get(operation.message_id, actor.organization_id);
          if (existing.channel !== channel) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This operation key was used for a different channel');
          const current = this.db.prepare('SELECT version FROM conversations WHERE id = ? AND organization_id = ?').get(conversationId, actor.organization_id);
          return { message: { ...existing, ai_generated: Boolean(existing?.ai_generated) }, conversation_version: current.version, replayed: true };
        }
      }
      const id = randomUUID();
      if (conversation.status !== 'open') throw new ApiError(409, 'CONVERSATION_CLOSED', 'Reopen the conversation before adding messages');
      if (direction === 'outbound') {
        const customer = this.get('customers', conversation.customer_id, actor, true, true);
        if (customer.do_not_contact) throw new ApiError(409, 'CONTACT_SUPPRESSED', 'This customer is marked do not contact');
        if (channel === 'email' && !customer.email) fail('channel', 'Add an email address before recording an email reply');
        if (['sms', 'phone', 'whatsapp'].includes(channel) && !customer.phone) fail('channel', 'Add a phone number before recording a reply on this channel');
      }
      const senderType = direction === 'inbound' ? 'customer' : 'user';
      const senderUserId = direction === 'inbound' ? null : actor.id;
      const deliveryStatus = direction === 'inbound' ? 'received' : 'recorded';
      this.db.prepare(`INSERT INTO messages (id, organization_id, conversation_id, sender_type, sender_user_id, direction, body, original_body, original_language, translated_language, translation_provider, ai_generated, ai_confidence, channel, delivery_status, external_message_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?, NULL, ?)`)
        .run(id, actor.organization_id, conversationId, senderType, senderUserId, direction, body, body, language, aiGenerated ? 1 : 0, channel, deliveryStatus, now);
      const version = conversation.version + 1;
      this.db.prepare('UPDATE conversations SET last_message_at = ?, last_message_preview = ?, version = version + 1, updated_at = ? WHERE id = ? AND organization_id = ?')
        .run(now, body.slice(0, 200), now, conversationId, actor.organization_id);
      if (key) this.db.prepare('INSERT INTO message_operations (organization_id, user_id, idempotency_key, conversation_id, request_hash, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(actor.organization_id, actor.id, key, conversationId, requestHash, id, now);
      if (direction === 'inbound') {
        this.recordOptOut(conversation.customer_id, body, actor, conversationId);
        this.markConversationRead(conversationId, actor);
      }
      this.audit('conversations', conversationId, actor, direction === 'inbound' ? 'message_logged' : 'message_sent', { message_id: id, direction, channel, ai_generated: aiGenerated });
      return {
        message: { id, organization_id: actor.organization_id, conversation_id: conversationId, sender_type: senderType, sender_user_id: senderUserId, direction, body, original_body: body, original_language: language, translated_language: null, translation_provider: null, ai_generated: aiGenerated, ai_confidence: null, channel, delivery_status: deliveryStatus, external_message_id: null, created_at: now },
        conversation_version: version,
        replayed: false,
      };
    });
  },
};
