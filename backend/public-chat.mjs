import { randomUUID } from 'node:crypto';
import { ApiError } from './domain.mjs';
import { detectMessageLanguage } from './translate.mjs';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function requireTokenRow(store, token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new ApiError(404, 'NOT_FOUND', 'Inquiry conversation not found');
  }
  const tokenRow = store.db.prepare(
    'SELECT token, organization_id, conversation_id, submission_id, created_at FROM public_inquiry_tokens WHERE token = ?'
  ).get(token);
  if (!tokenRow) throw new ApiError(404, 'NOT_FOUND', 'Inquiry conversation not found');
  return tokenRow;
}

function loadCustomerData(store, customerId, organizationId) {
  const row = store.db.prepare(
    'SELECT data FROM customers WHERE id = ? AND organization_id = ?'
  ).get(customerId, organizationId);
  return row ? JSON.parse(row.data) : null;
}

export function getPublicInquiryThread(store, token) {
  const tokenRow = requireTokenRow(store, token);
  const conv = store.db.prepare(
    'SELECT id, organization_id, customer_id, vehicle_id, status, inquiry_name FROM conversations WHERE id = ? AND organization_id = ?'
  ).get(tokenRow.conversation_id, tokenRow.organization_id);
  if (!conv) throw new ApiError(404, 'NOT_FOUND', 'Inquiry conversation not found');

  const customer = loadCustomerData(store, conv.customer_id, tokenRow.organization_id);
  let publicVehicle = null;
  if (conv.vehicle_id) {
    const vehicleRow = store.db.prepare(
      'SELECT * FROM vehicles WHERE id = ? AND organization_id = ?'
    ).get(conv.vehicle_id, tokenRow.organization_id);
    if (vehicleRow) publicVehicle = store.publicVehicleFields(vehicleRow);
  }

  const messages = store.db.prepare(
    'SELECT id, sender_type, direction, body, created_at FROM messages WHERE organization_id = ? AND conversation_id = ? ORDER BY created_at ASC, rowid ASC'
  ).all(tokenRow.organization_id, conv.id);

  return {
    reference: tokenRow.submission_id,
    inquiry_name: conv.inquiry_name || '',
    status: conv.status,
    do_not_contact: Boolean(customer?.do_not_contact),
    vehicle: publicVehicle,
    messages: messages.map(m => ({
      id: m.id,
      sender_type: m.sender_type,
      direction: m.direction,
      body: m.body,
      created_at: m.created_at,
    })),
  };
}

export function postPublicInquiryMessage(store, token, input) {
  if (!input || Array.isArray(input) || typeof input !== 'object') {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Expected a JSON object', { body: 'Expected a JSON object' });
  }
  for (const key of Object.keys(input)) {
    if (key !== 'body') {
      throw new ApiError(422, 'VALIDATION_ERROR', `Unknown field: ${key}`, { [key]: 'Unknown field' });
    }
  }
  if (typeof input.body !== 'string' || !input.body.trim() || input.body.length > 4000) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Enter a message of 1–4000 characters', { body: 'Enter a message of 1–4000 characters' });
  }
  const body = input.body.trim();

  return store.transaction(() => {
    const tokenRow = requireTokenRow(store, token);
    const conv = store.db.prepare(
      'SELECT id, organization_id, customer_id, status FROM conversations WHERE id = ? AND organization_id = ?'
    ).get(tokenRow.conversation_id, tokenRow.organization_id);
    if (!conv) throw new ApiError(404, 'NOT_FOUND', 'Inquiry conversation not found');

    const customer = loadCustomerData(store, conv.customer_id, tokenRow.organization_id);
    if (conv.status !== 'open') {
      throw new ApiError(409, 'CONVERSATION_CLOSED', 'This conversation is closed.');
    }
    if (customer?.do_not_contact) {
      throw new ApiError(409, 'DO_NOT_CONTACT', 'This inquiry has opted out of messages.');
    }

    const msgLang = detectMessageLanguage(body);
    const now = new Date().toISOString();
    const messageId = randomUUID();
    store.db.prepare(`INSERT INTO messages (id, organization_id, conversation_id, sender_type, sender_user_id, direction, body, original_body, original_language, translated_language, translation_provider, ai_generated, ai_confidence, channel, delivery_status, external_message_id, created_at)
      VALUES (?, ?, ?, 'customer', NULL, 'inbound', ?, ?, ?, NULL, NULL, 0, NULL, 'web', 'received', NULL, ?)`)
      .run(messageId, tokenRow.organization_id, conv.id, body, body, msgLang, now);
    store.db.prepare(`UPDATE conversations
      SET customer_language = ?, reply_language = ?, last_message_at = ?, last_message_preview = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND organization_id = ?`)
      .run(msgLang, msgLang, now, body.slice(0, 200), now, conv.id, tokenRow.organization_id);

    const publicActor = { id: 'public', organization_id: tokenRow.organization_id, role: 'public' };
    store.recordOptOut(conv.customer_id, body, publicActor, conv.id);
    store.audit('conversations', conv.id, publicActor, 'public_message_received', {
      message_id: messageId,
      channel: 'web',
    });

    const updatedCustomer = loadCustomerData(store, conv.customer_id, tokenRow.organization_id);
    return {
      message: {
        id: messageId,
        sender_type: 'customer',
        direction: 'inbound',
        body,
        created_at: now,
      },
      status: conv.status,
      do_not_contact: Boolean(updatedCustomer?.do_not_contact),
    };
  });
}
