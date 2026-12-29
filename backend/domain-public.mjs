import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { detectMessageLanguage } from './translate.mjs';
import { publicStock, ApiError, fail, integerParam, validate } from './schema.mjs';

export const publicMethods = {
  publicOrganizationId() {
    if (process.env.DEALER_PUBLIC_ORG_ID) return process.env.DEALER_PUBLIC_ORG_ID;
    const organizations = this.db.prepare('SELECT DISTINCT organization_id FROM users LIMIT 2').all();
    if (organizations.length !== 1) throw new ApiError(503, 'CATALOG_UNAVAILABLE', 'The public inventory is currently unavailable.');
    return organizations[0].organization_id;
  },
  publicVehicleList(params) {
    const page = integerParam(params, 'page', 1, 1000000);
    const page_size = integerParam(params, 'page_size', 12, 48);
    const organizationId = this.publicOrganizationId();
    const total = this.db.prepare(`SELECT count(*) AS total FROM vehicles WHERE ${publicStock}`).get(organizationId).total;
    const rows = this.db.prepare(`SELECT * FROM vehicles WHERE ${publicStock} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
      .all(organizationId, page_size, (page - 1) * page_size);
    return { data: rows.map(row => this.publicVehicleFields(row)), pagination: { page, page_size, total, total_pages: Math.ceil(total / page_size) } };
  },
  publicVehicle(id) {
    const row = this.db.prepare(`SELECT * FROM vehicles WHERE id = ? AND ${publicStock}`).get(id, this.publicOrganizationId());
    return row ? this.publicVehicleFields(row) : null;
  },
  publicVehicleFields(row) {
    const vehicle = this.unpack(row);
    const fields = ['id', 'year', 'make', 'model', 'trim', 'body_type', 'condition', 'mileage', 'list_price', 'status', 'fuel_type', 'transmission', 'exterior_color', 'interior_color', 'location', 'description'];
    return Object.fromEntries(fields.filter(field => vehicle[field] !== undefined).map(field => [field, vehicle[field]]));
  },
  createPublicInquiry(input) {
    if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
    for (const key of Object.keys(input)) if (!['vehicle_id', 'name', 'email', 'phone', 'preferred_contact', 'question', 'consent', 'submission_id'].includes(key)) fail(key, 'Unknown field');
    if (typeof input.vehicle_id !== 'string' || !input.vehicle_id) fail('vehicle_id', 'Vehicle is required');
    const organizationId = this.publicOrganizationId();
    const vehicleRow = this.db.prepare('SELECT id FROM vehicles WHERE id = ? AND organization_id = ?').get(input.vehicle_id, organizationId);
    if (!vehicleRow) throw new ApiError(404, 'NOT_FOUND', 'Vehicle not found');
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 160) fail('name', 'Enter a name of 1–160 characters');
    if (typeof input.question !== 'string' || !input.question.trim() || input.question.trim().length > 4000) fail('question', 'Enter a question of 1–4000 characters');
    if (input.consent !== true) fail('consent', 'Consent is required');
    if (typeof input.submission_id !== 'string' || input.submission_id.trim().length < 8 || input.submission_id.length > 100) fail('submission_id', 'Invalid submission reference');
    if (!['email', 'phone'].includes(input.preferred_contact)) fail('preferred_contact', 'Choose email or phone');
    const email = typeof input.email === 'string' && input.email.trim() ? input.email.trim() : '';
    const phone = typeof input.phone === 'string' && input.phone.trim() ? input.phone.trim() : '';
    if (!email && !phone) fail('email', 'Enter an email or phone number');
    if (input.preferred_contact === 'email' && !email) fail('email', 'Email is required for your preferred contact');
    if (input.preferred_contact === 'phone' && !phone) fail('phone', 'Phone is required for your preferred contact');
    const submissionId = input.submission_id.trim();
    const questionText = input.question.trim();
    const questionLang = detectMessageLanguage(questionText);
    const nameParts = input.name.trim().replace(/\s+/g, ' ').split(' ');
    const firstName = nameParts.shift();
    const lastName = nameParts.join(' ');
    const customerData = validate('customers', {
      first_name: firstName,
      last_name: lastName,
      email,
      phone,
      preferred_language: questionLang,
      preferred_contact: input.preferred_contact,
      lead_source: 'Website',
      status: 'new',
    }, {});
    const now = new Date().toISOString();
    const publicActor = { id: 'public', organization_id: organizationId, role: 'public' };
    return this.transaction(() => {
      const requestHash = createHash('sha256').update(JSON.stringify([input.vehicle_id, customerData.first_name, customerData.last_name,
        customerData.email, customerData.phone, customerData.preferred_contact, questionText])).digest('hex');
      const receipt = this.db.prepare('SELECT * FROM inquiry_receipts WHERE organization_id = ? AND submission_id = ?').get(organizationId, submissionId);
      if (receipt && receipt.request_hash !== requestHash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This reference was used for a different inquiry');
      const existingLeadRow = !receipt && this.db.prepare(`SELECT * FROM leads WHERE organization_id = ? AND json_extract(data, '$.source') = 'Website' AND json_extract(data, '$.external_lead_id') = ?`).get(organizationId, submissionId);
      if (receipt || existingLeadRow) {
        const tokenRow = this.db.prepare('SELECT token FROM public_inquiry_tokens WHERE organization_id = ? AND submission_id = ?').get(organizationId, submissionId);
        return {
          reference: submissionId,
          inquiry_token: tokenRow?.token ?? null,
          received_at: receipt?.received_at ?? existingLeadRow.created_at,
          duplicate: true,
          vehicle: this.publicVehicle(input.vehicle_id),
          acknowledgement: 'We received your question. Our team will follow up using your preferred contact. This does not confirm availability or an appointment.',
        };
      }
      if (!this.publicVehicle(input.vehicle_id)) throw new ApiError(404, 'NOT_FOUND', 'Vehicle not found');
      // Public contact details identify review candidates, not an authenticated customer.
      const matches = this.db.prepare(`SELECT data FROM customers WHERE organization_id = ?
        AND archived_at IS NULL AND ((? != '' AND json_extract(data, '$.email') = ?)
          OR (? != '' AND json_extract(data, '$.phone') = ?))`)
        .all(organizationId, customerData.email, customerData.email, customerData.phone, customerData.phone);
      customerData.do_not_contact = matches.some(row => JSON.parse(row.data).do_not_contact);
      const customerId = randomUUID();
      this.db.prepare('INSERT INTO customers (id, organization_id, data, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(customerId, organizationId, JSON.stringify(customerData), now, now);
      this.audit('customers', customerId, publicActor, 'public_inquiry_customer_created', {
        source: 'Website', review_contact_match: matches.length > 0, preferred_contact: customerData.preferred_contact,
        consent: true, submission_id: submissionId,
      });
      this.db.prepare('INSERT INTO inquiry_receipts VALUES (?, ?, ?, ?)').run(organizationId, submissionId, requestHash, now);
      const leadData = validate('leads', {
        customer_id: customerId,
        vehicle_id: input.vehicle_id,
        source: 'Website',
        external_lead_id: submissionId,
        status: 'new',
        priority: 'normal',
        message: questionText,
      }, {});
      const leadId = randomUUID();
      this.db.prepare('INSERT INTO leads (id, organization_id, data, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(leadId, organizationId, JSON.stringify(leadData), now, now);
      this.audit('leads', leadId, publicActor, 'public_inquiry_received', { source: 'Website', external_lead_id: submissionId, vehicle_id: input.vehicle_id, customer_id: customerId });
      const conversationId = randomUUID();
      const inquiryToken = randomBytes(32).toString('base64url');
      this.db.prepare(`INSERT INTO conversations (id, organization_id, customer_id, vehicle_id, lead_id, channel, status, assigned_user_id, customer_language, reply_language, ai_auto_reply_enabled, last_message_at, last_message_preview, version, created_at, updated_at, inquiry_name)
        VALUES (?, ?, ?, ?, ?, 'web', 'open', NULL, ?, ?, 0, ?, ?, 1, ?, ?, ?)`)
        .run(conversationId, organizationId, customerId, input.vehicle_id, leadId, questionLang, questionLang, now, questionText.slice(0, 200), now, now, [firstName, lastName].filter(Boolean).join(' '));
      this.db.prepare('INSERT INTO public_inquiry_tokens (token, organization_id, conversation_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(inquiryToken, organizationId, conversationId, submissionId, now);
      this.db.prepare(`INSERT INTO messages (id, organization_id, conversation_id, sender_type, sender_user_id, direction, body, original_body, original_language, translated_language, translation_provider, ai_generated, ai_confidence, channel, delivery_status, external_message_id, created_at)
        VALUES (?, ?, ?, 'customer', NULL, 'inbound', ?, ?, ?, NULL, NULL, 0, NULL, 'web', 'received', NULL, ?)`)
        .run(randomUUID(), organizationId, conversationId, questionText, questionText, questionLang, now);
      this.recordOptOut(customerId, questionText, publicActor, conversationId);
      this.audit('conversations', conversationId, publicActor, 'public_inquiry_received', { lead_id: leadId, vehicle_id: input.vehicle_id });
      return {
        reference: submissionId,
        inquiry_token: inquiryToken,
        received_at: now,
        duplicate: false,
        vehicle: this.publicVehicle(input.vehicle_id),
        acknowledgement: 'We received your question. Our team will follow up using your preferred contact. This does not confirm availability or an appointment.',
      };
    });
  },
};
