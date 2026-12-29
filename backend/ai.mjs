import { policyReply } from './policy.mjs';
import {
  SUPPORTED_LANGUAGES,
  aiConfig,
  extractProviderText,
  languageLabel,
  normalizeLanguage,
  translateText,
} from './translate.mjs';
import {
  buildVehicleFacts,
  detectQuestionLanguage,
  fallbackReply,
  languageName,
  resolveReplyLanguage,
} from './ai-fallback.mjs';
import {
  buildDealershipFacts,
  instructions,
  parseDraft,
  replySchema,
} from './ai-prompts.mjs';

export { buildVehicleFacts, detectQuestionLanguage, resolveReplyLanguage, fallbackReply };

const MAX_OUTPUT_TOKENS = 2500;

class DraftOutputError extends Error {
  constructor(kind, apiStyle, reason) {
    super({ truncated: 'Model output reached its token limit.', format: 'The model returned invalid draft JSON.', stopped: 'The model stopped before completing the draft.' }[kind]);
    this.kind = kind;
    this.apiStyle = apiStyle;
    // Keep logs to completion metadata, without customer text or partial drafts.
    this.stopReason = typeof reason === 'string' && /^[a-z_]{1,40}$/i.test(reason) ? reason : 'unknown';
  }
}

function readModelOutput(data, apiStyle) {
  let reason, complete;
  if (apiStyle === 'anthropic') {
    reason = data.stop_reason;
    complete = !reason || ['end_turn', 'stop_sequence'].includes(reason);
  } else if (apiStyle === 'chat') {
    reason = data.choices?.[0]?.finish_reason;
    complete = !reason || reason === 'stop';
  } else {
    reason = data.incomplete_details?.reason || data.status;
    complete = !data.status || data.status === 'completed';
  }
  const text = extractProviderText(data, apiStyle);
  if (['max_tokens', 'length', 'max_output_tokens'].includes(reason)) throw new DraftOutputError('truncated', apiStyle, reason);
  if (!complete) throw new DraftOutputError('stopped', apiStyle, reason);
  try { return parseDraft(text); }
  catch { throw new DraftOutputError('format', apiStyle, reason); }
}

async function openaiReply({
  vehicleFacts,
  question,
  history = [],
  verifiedReply,
  language = 'en',
  salesLanguage = null,
  tone = 'approachable, calm, and helpful',
  objective = 'answer_question',
  fetchImpl = globalThis.fetch,
}, retryKind) {
  const { apiKey, model, baseUrl, apiStyle } = aiConfig();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const endpoint = apiStyle === 'anthropic'
      ? `${baseUrl}/v1/messages`
      : apiStyle === 'chat' ? `${baseUrl}/chat/completions` : `${baseUrl}/responses`;
    const input = {
      buyerMessage: question,
      recentMessages: history,
      verifiedReply,
      vehicle: vehicleFacts,
      dealership: buildDealershipFacts(vehicleFacts),
      replyLanguage: language,
      replyLanguageName: languageName(language),
      ...(salesLanguage ? { salesLanguage, salesLanguageName: languageLabel(salesLanguage) } : {}),
      tone: tone || 'approachable, calm, and helpful',
      objective,
    };
    const jsonInstruction = 'Return only a valid JSON object with exactly four keys: "draft" (string), "verificationNotes" (array of strings), "verifiedReplyTranslation" (string; empty unless replyLanguage is not English and verifiedReply is present), and "salesTranslation" (string; empty unless salesLanguage is provided and differs from replyLanguage).';
    const budget = retryKind === 'truncated' ? MAX_OUTPUT_TOKENS * 2 : MAX_OUTPUT_TOKENS;
    const retryInstruction = retryKind ? 'Keep the draft concise. Use short JSON strings for notes and separate array entries with commas. No commentary outside JSON.' : '';
    const prompt = [instructions, jsonInstruction, retryInstruction].filter(Boolean).join('\n');
    const payload = apiStyle === 'anthropic'
      ? {
          model,
          temperature: 0.2,
          max_tokens: budget,
          system: prompt,
          messages: [{ role: 'user', content: JSON.stringify(input) }],
        }
      : apiStyle === 'chat'
        ? {
            model,
            temperature: 0.2,
            max_tokens: budget,
            messages: [
              { role: 'system', content: prompt },
              { role: 'user', content: JSON.stringify(input) },
            ],
          }
        : {
            model,
            store: false,
            max_output_tokens: budget,
            instructions: prompt,
            input: JSON.stringify(input),
            text: {
              format: {
                type: 'json_schema',
                name: 'dealer_draft_reply',
                strict: true,
                schema: replySchema,
              },
            },
          };
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(apiStyle === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
      },
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      let detail = '';
      try {
        const body = await response.json();
        detail = body?.error?.message || '';
      } catch {}
      throw new Error(`AI provider HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    let data;
    try { data = await response.json(); }
    catch (error) {
      if (error instanceof SyntaxError) throw new DraftOutputError('format', apiStyle);
      throw error;
    }
    if (!data || typeof data !== 'object') throw new DraftOutputError('format', apiStyle);
    const parsed = readModelOutput(data, apiStyle);
    return { ...parsed, provider: apiStyle === 'anthropic' ? 'anthropic' : 'openai', model };
  } finally {
    clearTimeout(timeout);
  }
}

async function modelReply(input) {
  let retryKind;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try { return await openaiReply(input, retryKind); }
    catch (error) {
      if (!(error instanceof DraftOutputError)) throw error;
      console.warn('AI draft output:', { apiStyle: error.apiStyle, attempt, kind: error.kind, stopReason: error.stopReason });
      if (attempt === 2 || error.kind === 'stopped') throw error;
      retryKind = error.kind;
    }
  }
}

// Financial terms and booking status in the protected portion come from the server.
const verifiedMarker = '[[verified_reply]]';
const protectedIntents = new Set(['out_the_door', 'listed_price', 'best_price', 'financing', 'warranty', 'location_test_drive', 'smog_ac', 'hybrid_battery', 'availability']);

const financialClaim = /[$€£¥￥]\s*\d|\b(?:USD|CAD|EUR)\s*\d|\d[\d.,]*\s*(?:万|千|百)?\s*(?:dollars?|USD|bucks?|%|美元|元|块钱?)|[一二两三四五六七八九十百千万零〇半]+\s*(?:美元|块钱?|元)|\b(?:price|total|discount|payment|listed|priced)\s*(?:is|of|at|:|=|will be)?\s*\d|\b\d[\d,.]*\s*(?:off|down|dólares)\b|\b(?:hundred|thousand|million)\s+(?:dollars?|bucks?)\b|\b(?:we can|we will|we['’]ll|guaranteed)\s+(?:waive|discount|take off)\b/iu;
// Strip only the measurement phrase, retaining other financial claims in the same sentence.
const listedMeasurement = /\b(?:listed|priced)\s+(?:at\s+)?\d[\d,]*(?:\.\d+)?[\s-]*(?:miles?|mi|kilomet(?:er|re)s?|km|owners?|(?:service\s+)?records?)\b/giu;
const bookingClaim = [
  /\b(?:appointment|test[- ]drive|visit|reservation|time slot|slot)\s+(?:(?:is|was|has been|is now|is already)\s+)*(?:booked|confirmed|scheduled|reserved|set|locked in)\b/i,
  /\b(?:booked|scheduled|confirmed|reserved)\s+(?:(?:your|the|a|an|our)\s+(?:appointment|visit|test[- ]drive|slot|reservation)|(?:(?:it|a slot|a spot)\s+)?for you|you(?:r spot)?\s+(?:in|for|at|on))\b/i,
  /\b(?:your\s+(?:scheduled|confirmed|booked)\s+(?:appointment|visit|test[- ]drive)|you(?:['’]re| are)\s+(?:booked|confirmed|scheduled|all set|on (?:our|the) calendar)|(?:we have|we['’]ve got|have) you down for|see you (?:at|on|then|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i,
  /\b(?:your\s+(?:appointment|test[- ]drive|visit|slot)|you['’]re|you are)\s+(?:has been\s+|is\s+|(?:now|already)\s+)*(?:booked|scheduled|confirmed|reserved)\b/i,
  /(?:预约|试驾)已(?:经)?(?:确认|安排)|(?:cita|reserva)\s+(?:está\s+)?confirmada/iu,
  /(?:已经?|已帮您|已为您|已给您)\s*(?:帮您|为您|给您)?\s*(?:预约|安排|订)(?:好|了|下)?|我(?:已经)?(?:帮|给)(?:您|你)?(?:预约|安排|订)(?:好|了|下)?|(?:预约|试驾|到店)(?:时间)?(?:已经?)?(?:确认|安排|订)(?:好|了)?/u,
];

function figuresPreserved(approvedText, translation) {
  const target = String(translation || '').replaceAll(',', '');
  const source = String(approvedText || '').matchAll(/\d[\d,]*(?:\.\d+)?/g);
  for (const match of source) {
    const number = match[0].replaceAll(',', '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    if (!target.includes(number)) return false;
  }
  return true;
}

function reviewModelDraft(reply, approved, vehicle, language) {
  const parts = reply.draft.split(verifiedMarker);
  const freeText = parts.join(' ');
  if (financialClaim.test(freeText.replace(listedMeasurement, ''))) {
    return 'The model supplied financial terms outside the verified quote.';
  }
  const bookingText = freeText.replace(/\b(?:not(?: yet)?|must be|needs? to be|has not been)\s+(?:booked|confirmed|scheduled|reserved)\b/gi, '');
  if (bookingClaim.some(pattern => pattern.test(bookingText))) {
    return 'The model implied a confirmed booking. Staff must check the schedule.';
  }
  if (vehicle?.availability === 'sold' && /\b(?:still available|available for (?:a )?(?:visit|test drive|purchase)|in stock)\b/i.test(freeText)) {
    return 'The model contradicted the sold status of this vehicle.';
  }
  if (vehicle?.inspection_conflict && /\b(?:blows cold|passed (?:the )?smog|battery (?:is|was) (?:good|replaced)|(?:a\/c|air conditioning) works)\b/i.test(freeText)) {
    return 'The inspection records conflict; a condition claim requires staff verification.';
  }
  const markerOnOwnLine = reply.draft.split('\n').some(line => line.trim() === verifiedMarker);
  if ((approved && (parts.length !== 2 || !markerOnOwnLine)) || (!approved && parts.length !== 1)) {
    return 'The model did not preserve the verified vehicle or dealership answer.';
  }
  if (approved && language && language !== 'en') {
    const translation = String(reply.verified_reply_translation || '').trim();
    if (!translation || translation.includes(verifiedMarker)) {
      return 'The model did not translate the verified vehicle or dealership answer.';
    }
    if (!figuresPreserved(approved.draft, translation)) {
      return 'The translated verified answer omitted or changed an approved figure.';
    }
  }
  return null;
}

async function attachSalesTranslation(result, {
  replyLanguage,
  normalizedSalesLang,
  needsSalesTranslation,
  modelSalesTranslation = '',
  approved = null,
  fetchImpl = globalThis.fetch,
}) {
  const base = {
    ...result,
    language: replyLanguage,
    customer_language: replyLanguage,
    sales_language: normalizedSalesLang || replyLanguage,
  };
  if (!needsSalesTranslation) {
    return {
      ...base,
      sales_translation: null,
      sales_translation_provider: 'none',
      sales_translation_warning: null,
    };
  }
  const cleanModelTranslation = Boolean(modelSalesTranslation)
    && !modelSalesTranslation.includes(verifiedMarker)
    && (!approved || figuresPreserved(approved.draft, modelSalesTranslation));
  if (cleanModelTranslation) {
    return {
      ...base,
      sales_translation: modelSalesTranslation,
      sales_translation_provider: 'model',
      sales_translation_warning: null,
    };
  }
  const translated = await translateText({
    text: result.draft,
    sourceLanguage: replyLanguage,
    targetLanguage: normalizedSalesLang,
    fetchImpl,
  });
  return {
    ...base,
    sales_translation: translated.text,
    sales_translation_provider: translated.provider,
    sales_translation_warning: translated.warning,
  };
}

export async function generateReply(input = {}) {
  const replyLanguage = resolveReplyLanguage(input.question, input.language);
  const normalizedSalesLang = input.salesLanguage ? normalizeLanguage(input.salesLanguage, null, { strict: true }) : null;
  const needsSalesTranslation = Boolean(
    normalizedSalesLang
    && normalizedSalesLang !== replyLanguage
    && SUPPORTED_LANGUAGES.includes(replyLanguage),
  );
  const fetchImpl = input.fetchImpl || globalThis.fetch;
  const resolvedInput = { ...input, language: replyLanguage };
  const policy = policyReply(resolvedInput);
  const localDraft = () => ({ ...(policy ?? fallbackReply(resolvedInput)), language: replyLanguage });
  const finish = (result, { modelSalesTranslation = '', approved = null } = {}) => attachSalesTranslation(result, {
    replyLanguage,
    normalizedSalesLang,
    needsSalesTranslation,
    modelSalesTranslation,
    approved,
    fetchImpl,
  });

  const { apiKey, model, provider } = aiConfig();
  if (provider === 'local' || !apiKey || !model) return finish(localDraft());

  const approved = policy?.intents.some(intent => protectedIntents.has(intent)) ? policy : null;
  let reply;
  try {
    reply = await modelReply({
      ...resolvedInput,
      verifiedReply: approved?.draft,
      salesLanguage: needsSalesTranslation ? normalizedSalesLang : null,
      fetchImpl,
    });
  } catch (error) {
    if (error instanceof DraftOutputError) {
      return finish({ ...localDraft(), warning: error.message + ' Review the locally generated draft.' });
    }
    console.error('AI reply provider failed:', error.message);
    return finish({ ...localDraft(), warning: 'AI provider unavailable. Review the locally generated draft.' });
  }
  const issue = reviewModelDraft(reply, approved, input.vehicleFacts, replyLanguage);
  if (issue) {
    return finish({ ...localDraft(), warning: `Model draft withheld: ${issue} A local draft is shown for review.` });
  }
  const { verified_reply_translation: translation, sales_translation: modelSalesTranslation, ...publicReply } = reply;
  if (!approved) {
    const notes = new Set(reply.verification_notes);
    if (replyLanguage !== 'en') notes.add(`Draft written in ${languageName(replyLanguage)}; review the translation before sending.`);
    return finish({ ...publicReply, verification_notes: [...notes] }, { modelSalesTranslation });
  }
  const notes = new Set([...approved.verification_notes, ...reply.verification_notes]);
  if (replyLanguage !== 'en') {
    notes.add(`Approved terms were translated to ${languageName(replyLanguage)}; verify figures and wording before sending.`);
    return finish({
      ...publicReply,
      draft: reply.draft.replace(verifiedMarker, () => translation.trim()),
      verification_notes: [...notes],
    }, { modelSalesTranslation, approved });
  }
  return finish({
    ...publicReply,
    draft: reply.draft.replace(verifiedMarker, () => approved.draft),
    verification_notes: [...notes],
  }, { modelSalesTranslation, approved });
}
