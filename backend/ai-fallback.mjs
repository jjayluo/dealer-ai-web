import { formatUsd } from './shared.mjs';
import {
  detectMessageLanguage,
  languageLabel,
  normalizeLanguage,
} from './translate.mjs';

export function buildVehicleFacts(vehicle = {}) {
  const description = typeof vehicle.description === 'string' ? vehicle.description.slice(0, 1500) : null;
  const historySummary = typeof vehicle.history_summary === 'string' && vehicle.history_summary.trim()
    ? vehicle.history_summary.slice(0, 1500)
    : description && /CARFAX/i.test(description) ? description.slice(0, 1500) : null;
  const testMode = process.env.DEALER_AI_TEST_MODE === '1';
  return {
    stock_number: vehicle.stock_number ?? null,
    vin: vehicle.vin ?? null,
    year: vehicle.year ?? null,
    make: vehicle.make ?? null,
    model: vehicle.model ?? null,
    trim: vehicle.trim ?? null,
    body_type: vehicle.body_type ?? null,
    body_style: vehicle.body_style ?? null,
    condition: vehicle.condition ?? null,
    mileage: vehicle.mileage ?? null,
    price_usd: vehicle.list_price ?? null,
    availability: vehicle.status ?? null,
    exterior_color: vehicle.exterior_color ?? null,
    interior_color: vehicle.interior_color ?? null,
    transmission: vehicle.transmission ?? null,
    drivetrain: vehicle.drivetrain ?? null,
    fuel_type: vehicle.fuel_type ?? null,
    location: vehicle.location ?? null,
    description,
    mileage_source: vehicle.mileage_source ?? null,
    mileage_reported_at: vehicle.mileage_reported_at ?? null,
    mileage_conflict: vehicle.mileage_conflict === true,
    title_status: vehicle.title_status ?? null,
    accident_count: Number.isInteger(vehicle.accident_count) ? vehicle.accident_count : null,
    accident_summary: vehicle.accident_summary ?? null,
    service_record_count: Number.isInteger(vehicle.service_record_count) ? vehicle.service_record_count : null,
    last_service_date: vehicle.last_service_date ?? null,
    history_summary: historySummary,
    history_report_date: vehicle.history_report_date ?? null,
    report_available: Boolean(vehicle.history_report_date || vehicle.history_report_url),
    hybrid_battery_status: vehicle.hybrid_battery_status ?? 'unknown',
    smog_status: vehicle.smog_status ?? 'unknown',
    ac_status: vehicle.ac_status ?? 'unknown',
    inspection_notes: vehicle.inspection_notes ?? null,
    inspection_conflict: vehicle.inspection_conflict === true,
    test_current_mileage: testMode && Number.isInteger(vehicle.test_current_mileage) ? vehicle.test_current_mileage : null,
    test_mileage_note: testMode ? vehicle.test_mileage_note ?? null : null,
  };
}

export function detectQuestionLanguage(question) {
  return detectMessageLanguage(question) === 'zh' ? 'zh' : null;
}

export function resolveReplyLanguage(questionOrOptions = '', requestedLanguage) {
  const question = typeof questionOrOptions === 'object' && questionOrOptions !== null
    ? questionOrOptions.question ?? ''
    : questionOrOptions ?? '';
  const requestedRaw = typeof questionOrOptions === 'object' && questionOrOptions !== null
    ? questionOrOptions.language
    : requestedLanguage;
  const requested = typeof requestedRaw === 'string' ? requestedRaw.trim() : '';
  const detected = detectMessageLanguage(question);
  if (!requested || requested.toLowerCase() === 'auto') return detected;
  const normalized = normalizeLanguage(requested, '');
  if (detected === 'zh' && normalized === 'en') return 'zh';
  return normalized || detected;
}

const extraLanguageNames = {
  'zh-tw': 'Traditional Chinese',
  'zh-hant': 'Traditional Chinese',
  es: 'Spanish',
};
export function languageName(code) {
  const key = String(code || 'en').trim().toLowerCase();
  return extraLanguageNames[key] || languageLabel(code);
}

export function fallbackReply({ vehicleFacts = {}, question = '', language = 'en' } = {}) {
  language = resolveReplyLanguage({ question, language });
  const facts = vehicleFacts || {};
  const car = [facts.year, facts.make, facts.model, facts.trim].filter(Boolean).join(' ') || 'this vehicle';
  const text = String(question || '').toLowerCase();
  const sentences = [];
  const notes = [
    'Staff must confirm current availability before the customer visits.',
    'Review the recorded vehicle facts before sending.',
  ];
  let answeredDetail = false;

  if (facts.availability === 'sold') {
    sentences.push(`The ${car} is currently marked as sold.`);
    sentences.push('I can help you find a similar vehicle.');
    notes.push('The vehicle is sold; offer alternatives instead of promising availability.');
  } else if (/\b(available|still have|in stock|still there)\b|还在|在售|在卖|有货|卖了吗/.test(text)) {
    if (facts.availability === 'available') {
      sentences.push(`The ${car} is currently listed as available; I’ll confirm it for you.`);
    } else if (facts.availability) {
      sentences.push(`The ${car} is currently marked as ${String(facts.availability).replaceAll('_', ' ')}; I’ll confirm its availability for you.`);
    } else {
      sentences.push(`I’ll confirm the current availability of the ${car} for you.`);
    }
    answeredDetail = true;
  }

  if (/\b(test[- ]?drive|appointment|visit|see it|come in|today|tomorrow)\b/.test(text)) {
    sentences.push('What day and time would work for you? I’ll confirm the vehicle and the appointment with you before you visit.');
    notes.push('Do not confirm a test-drive slot until staff verify the vehicle and schedule.');
    answeredDetail = true;
  }

  if (/\b(price|cost|how much|asking|payment|monthly)\b/.test(text)) {
    if (Number.isFinite(facts.price_usd)) sentences.push(`The listed price is ${formatUsd(facts.price_usd)}.`);
    sentences.push('Taxes and fees are not included; I’ll confirm the final details for you.');
    notes.push('Do not negotiate or promise financing terms in the draft.');
    answeredDetail = true;
  }

  if (/\b(mile|miles|mileage|odometer)\b/.test(text) && Number.isFinite(facts.mileage) && !facts.mileage_conflict) {
    sentences.push(`It has ${Number(facts.mileage).toLocaleString('en-US')} miles on record.`);
    answeredDetail = true;
  }

  if (/\b(accident|history|carfax|damage|clean title|title|inspection)\b/.test(text)) {
    if (facts.history_summary) {
      sentences.push(`The report summary on file says: ${facts.history_summary}`);
      sentences.push('I can review the full report with you; this summary is not a substitute for an independent inspection.');
      notes.push('History summary is from the CARFAX report on file; do not claim it is independently verified or accident-free.');
    } else {
      sentences.push('We do not have verified accident or history information in the CRM; I’ll check it for you before you visit.');
      notes.push('Vehicle history is not verified; do not claim an accident-free history.');
    }
    answeredDetail = true;
  }

  if (/\b(warranty|guarantee|coverage)\b/.test(text)) {
    sentences.push('Warranty details are not confirmed in the CRM; I can review the available coverage with you.');
    notes.push('Warranty coverage is not verified.');
    answeredDetail = true;
  }

  if (/\b(financ|loan|apr|credit|lease)\b/.test(text)) {
    sentences.push('I can review financing options with you and explain the process.');
    notes.push('Do not promise approval, APR, term, lease terms or a monthly payment.');
    answeredDetail = true;
  }

  const features = [];
  const asksAppearance = /\b(look like|looks|appearance|details|specs?|describe)\b|什么样子|长什么样|外观|配置|什么样/.test(text);
  if ((asksAppearance || /\b(color|colour|paint)\b|颜色/.test(text)) && facts.exterior_color) features.push(`exterior color ${facts.exterior_color}`);
  if ((asksAppearance || /\b(interior|inside)\b|内饰/.test(text)) && facts.interior_color) features.push(`interior ${facts.interior_color}`);
  if ((asksAppearance || /\b(body|suv|sedan|truck|coupe|van)\b|车型/.test(text)) && facts.body_type) features.push(`body type ${facts.body_type}`);
  if ((asksAppearance || /\b(transmission|automatic|manual)\b|变速箱/.test(text)) && facts.transmission) features.push(`transmission ${facts.transmission}`);
  if ((asksAppearance || /\b(drivetrain|awd|fwd|rwd|4wd)\b|驱动/.test(text)) && facts.drivetrain) features.push(`drivetrain ${facts.drivetrain}`);
  if ((asksAppearance || /\b(fuel|gas|electric|hybrid|diesel)\b|燃料|动力/.test(text)) && facts.fuel_type) features.push(`fuel type ${facts.fuel_type}`);
  if ((asksAppearance || /\b(condition|new|used|certified)\b|车况/.test(text)) && facts.condition) features.push(`condition ${facts.condition}`);
  if (features.length) {
    sentences.push(`It is a ${car} with ${features.join(', ')}.`);
    answeredDetail = true;
  }

  if (/\b(where|location|located|address)\b/.test(text)) {
    sentences.push(facts.location ? `It is located at ${facts.location}.` : 'I’ll confirm the exact location for you.');
    answeredDetail = true;
  }

  if (!answeredDetail) {
    const details = [];
    if (Number.isFinite(facts.mileage) && !facts.mileage_conflict) details.push(`${Number(facts.mileage).toLocaleString('en-US')} miles`);
    if (Number.isFinite(facts.price_usd)) details.push(`a listed price of ${formatUsd(facts.price_usd)}`);
    if (details.length) sentences.push(`The ${car} has ${details.join(' and ')}.`);
    else sentences.push(`I can check the details on the ${car} for you.`);
  }

  if (language && language !== 'en') notes.push(`Customer language is ${language}; this local draft is in English and must be translated before sending.`);

  return {
    draft: sentences.slice(0, 4).join(' ').slice(0, 2000),
    verification_notes: [...new Set(notes)],
    provider: 'local',
    model: 'deterministic',
  };
}
