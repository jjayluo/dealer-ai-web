import { isValidEmail, parsePositiveInt } from './shared.mjs';

export { migrateDatabase } from './domain-migrate.mjs';

export const ROLES = ['owner', 'manager', 'sales', 'bdc'];
export const USER_STATUSES = ['invited', 'active', 'disabled'];
export const TRANSMISSIONS = ['Automatic', 'Manual', 'CVT', 'eCVT', 'Other', 'Unknown'];
export const DRIVETRAINS = ['FWD', 'RWD', 'AWD', '4WD', 'Unknown'];
export const CONVERSATION_CHANNELS = ['web', 'email', 'phone', 'sms', 'facebook', 'whatsapp'];
export const CONVERSATION_STATUSES = ['open', 'closed'];
export const roleRank = { owner: 3, manager: 2, sales: 1, bdc: 1 };
export const managerRoles = ['owner', 'manager'];
export const publicStock = "organization_id = ? AND archived_at IS NULL AND json_extract(data, '$.status') = 'available'";

export const isOptOut = body => typeof body === 'string' && /^(?:stop|unsubscribe|opt out|do not contact me|stop contacting me)[.!]?$/i.test(body.trim());

export class ApiError extends Error {
  constructor(status, code, message, field_errors = {}) {
    super(message);
    Object.assign(this, { status, code, field_errors });
  }
}

export const fail = (field, message) => {
  throw new ApiError(422, 'VALIDATION_ERROR', message, { [field]: message });
};

export function integerParam(params, name, fallback, max) {
  const parsed = parsePositiveInt(params.get(name), fallback, max);
  if (parsed === null) throw new ApiError(422, 'VALIDATION_ERROR', `Invalid ${name}`, { [name]: `Use an integer between 1 and ${max}` });
  return parsed;
}

const enumRule = (...values) => ({ type: 'string', values });
const string = { type: 'string', max: 200 };
const text = { type: 'string', max: 10000 };
const money = { type: 'number', min: 0, max: 9999999999.99, money: true };
const reference = { type: 'string', nullable: true, max: 36 };

export const schemas = {
  vehicles: {
    stock_number: { ...string, required: true, max: 40 }, vin: { ...string, nullable: true },
    year: { type: 'number', integer: true, min: 1900, max: new Date().getUTCFullYear() + 2, required: true },
    make: { ...string, required: true }, model: { ...string, required: true }, trim: string,
    status: { ...enumRule('draft', 'available', 'pending', 'reserved', 'in_transit', 'sold'), default: 'available' },
    body_type: string, body_style: string, exterior_color: string, interior_color: string,
    transmission: { ...enumRule(...TRANSMISSIONS), default: 'Unknown' }, drivetrain: { ...enumRule(...DRIVETRAINS), default: 'Unknown' }, fuel_type: string,
    condition: { ...enumRule('new', 'used', 'certified'), default: 'used' },
    mileage: { type: 'number', integer: true, min: 0, max: 99999999, nullable: true },
    mileage_source: { ...string, nullable: true, max: 40 },
    mileage_reported_at: { ...string, nullable: true },
    mileage_conflict: { type: 'boolean', default: false },
    title_status: { ...string, nullable: true, max: 200 },
    accident_count: { type: 'number', integer: true, min: 0, max: 100, nullable: true },
    accident_summary: { ...text, nullable: true },
    service_record_count: { type: 'number', integer: true, min: 0, max: 10000, nullable: true },
    last_service_date: { ...string, nullable: true },
    history_summary: { ...text, nullable: true },
    history_report_date: { ...string, nullable: true },
    history_report_url: { ...string, nullable: true, max: 500 },
    hybrid_battery_status: { ...enumRule('unknown', 'inspected_good', 'needs_attention', 'replaced'), default: 'unknown' },
    smog_status: { ...enumRule('unknown', 'passed', 'not_passed'), default: 'unknown' },
    ac_status: { ...enumRule('unknown', 'works', 'not_working'), default: 'unknown' },
    inspection_notes: { ...text, nullable: true },
    inspection_conflict: { type: 'boolean', default: false },
    test_current_mileage: { type: 'number', integer: true, min: 0, max: 99999999, nullable: true },
    test_mileage_note: { ...string, nullable: true, max: 200 },
    list_price: { ...money, required: true }, purchase_cost: { ...money, nullable: true }, minimum_price: { ...money, nullable: true },
    location: string, description: text, internal_notes: text, acquired_at: { ...string, nullable: true }, acquisition_source: string,
  },
  customers: {
    first_name: { ...string, required: true, max: 80 }, last_name: { ...string, max: 80 },
    phone: { ...string, max: 30 }, email: string, preferred_language: { ...string, default: 'en', max: 10 },
    lead_source: string,
    status: { ...enumRule('new', 'contacted', 'qualified', 'appointment', 'won', 'lost'), default: 'new' },
    preferred_contact: { ...enumRule('email', 'phone'), nullable: true },
    assigned_user_id: reference, interested_vehicle_id: reference,
    do_not_contact: { type: 'boolean', default: false },
  },
  leads: {
    customer_id: { ...reference, required: true, nullable: false }, vehicle_id: reference,
    source: { ...string, required: true, max: 40 }, external_lead_id: { ...string, nullable: true, max: 120 },
    status: { ...enumRule('new', 'working', 'qualified', 'won', 'lost'), default: 'new' },
    priority: { ...enumRule('low', 'normal', 'high'), default: 'normal' }, assigned_user_id: reference,
    message: text, lost_reason: { ...string, nullable: true, max: 1000 }, reopen_reason: { ...string, nullable: true, max: 1000 },
  },
};

export function validate(kind, input, previous = {}) {
  if (!input || Array.isArray(input) || typeof input !== 'object') fail('body', 'Expected a JSON object');
  const schema = schemas[kind];
  for (const key of Object.keys(input)) if (!Object.hasOwn(schema, key)) fail(key, 'Unknown or read-only field');
  const data = {};
  for (const [key, rule] of Object.entries(schema)) {
    let value = Object.hasOwn(input, key) ? input[key] : previous[key] ?? rule.default;
    if (typeof value === 'string') value = value.trim();
    if (value === undefined || value === null) {
      if (rule.required) fail(key, 'Required field');
      if (value === null && !rule.nullable) fail(key, 'Null is not allowed');
      if (value !== undefined) data[key] = value;
      continue;
    }
    if (typeof value !== rule.type) fail(key, `Expected ${rule.type}`);
    if (rule.required && value === '') fail(key, 'Required field');
    if (rule.max && typeof value === 'string' && value.length > rule.max) fail(key, `Maximum ${rule.max} characters`);
    if (rule.values && !rule.values.includes(value)) fail(key, `Allowed: ${rule.values.join(', ')}`);
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < rule.min || value > rule.max) fail(key, `Must be between ${rule.min} and ${rule.max}`);
      if (rule.integer && !Number.isInteger(value)) fail(key, 'Must be a whole number');
      if (rule.money && Math.abs(value * 100 - Math.round(value * 100)) > 0.0001) fail(key, 'Use at most two decimal places');
    }
    data[key] = value;
  }
  if (kind === 'vehicles') {
    data.stock_number = data.stock_number.toUpperCase();
    if (data.vin) data.vin = data.vin.toUpperCase();
    if (data.vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(data.vin)) fail('vin', 'VIN must have 17 characters, excluding I, O and Q');
    if (data.status !== 'draft' && !data.vin) fail('vin', 'VIN is required outside draft status');
    if (data.status !== 'draft' && data.mileage == null) fail('mileage', 'Enter the recorded mileage before listing this vehicle');
    if (data.minimum_price != null && data.minimum_price > data.list_price) fail('minimum_price', 'Minimum price cannot exceed list price');
    for (const field of ['acquired_at', 'mileage_reported_at', 'last_service_date', 'history_report_date']) {
      if (data[field] && (!/^\d{4}-\d{2}-\d{2}$/.test(data[field]) || !Number.isFinite(Date.parse(data[field])) || new Date(data[field]).toISOString().slice(0, 10) !== data[field])) fail(field, 'Use a valid YYYY-MM-DD date');
    }
  }
  if (kind === 'customers') {
    if (data.email) { data.email = data.email.toLowerCase(); if (!isValidEmail(data.email)) fail('email', 'Invalid email address'); }
    if (data.phone) { data.phone = data.phone.replace(/[\s().-]/g, ''); if (!/^\+?\d{7,15}$/.test(data.phone)) fail('phone', 'Use 7–15 digits, optionally prefixed with +'); }
  }
  return data;
}
