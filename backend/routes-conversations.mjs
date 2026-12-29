import { ApiError } from './domain.mjs';
import { buildVehicleFacts, generateReply } from './ai.mjs';
import { SUPPORTED_LANGUAGES, detectMessageLanguage, normalizeLanguage, translateText } from './translate.mjs';
import { getPublicInquiryThread, postPublicInquiryMessage } from './public-chat.mjs';

export function createConversationRoutes({
  store,
  aiReply = generateReply,
  translateText: translateTextImpl = translateText,
  jsonBody,
  version,
}) {
  const aiAttempts = new Map();
  const publicAttempts = new Map();
  const publicMessageAttempts = new Map();
  const enforceRateLimit = (map, key, max, windowMs, message) => {
    const now = Date.now();
    const limit = map.get(key) || { count: 0, until: now + windowMs };
    if (limit.until <= now) { limit.count = 0; limit.until = now + windowMs; }
    limit.count += 1;
    map.set(key, limit);
    if (limit.count > max) throw new ApiError(429, 'RATE_LIMITED', message);
  };

  async function handlePublicInquiry(req, path, send) {
    if (path === '/api/v1/public/inquiries') {
      if (req.method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this endpoint');
      enforceRateLimit(publicAttempts, req.socket.remoteAddress || 'unknown', 20, 10 * 60 * 1000, 'Too many inquiries. Try again later.');
      const result = store.createPublicInquiry(await jsonBody(req));
      send(result.duplicate ? 200 : 201, result);
      return true;
    }
    const publicInquiryMessageMatch = /^\/api\/v1\/public\/inquiries\/([^/]+)\/messages$/.exec(path);
    if (publicInquiryMessageMatch) {
      if (req.method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this endpoint');
      enforceRateLimit(publicMessageAttempts, req.socket.remoteAddress || 'unknown', 30, 10 * 60 * 1000, 'Too many messages. Try again later.');
      send(201, postPublicInquiryMessage(store, publicInquiryMessageMatch[1], await jsonBody(req)));
      return true;
    }
    const publicInquiryMatch = /^\/api\/v1\/public\/inquiries\/([^/]+)$/.exec(path);
    if (publicInquiryMatch) {
      if (req.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this endpoint');
      send(200, getPublicInquiryThread(store, publicInquiryMatch[1]));
      return true;
    }
    return false;
  }

  async function handleConversation(req, path, url, actor, send) {
    if (path === '/api/v1/me') {
      if (req.method === 'GET') { send(200, actor); return true; }
      if (req.method === 'PATCH') { send(200, { user: store.updateOwnProfile(actor, await jsonBody(req)) }); return true; }
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this endpoint');
    }
    if (path === '/api/v1/conversations' && req.method === 'GET') {
      const result = store.listConversations(actor, url.searchParams);
      send(200, result.data, { ...result.pagination, counts: result.counts });
      return true;
    }
    if (path === '/api/v1/conversations' && req.method === 'POST') {
      send(201, store.createConversation(await jsonBody(req), actor));
      return true;
    }
    const messageMatch = /^\/api\/v1\/conversations\/([a-zA-Z0-9-]+)\/messages$/.exec(path);
    if (messageMatch) {
      if (req.method === 'POST') {
        const result = store.addMessage(messageMatch[1], await jsonBody(req), actor, req.headers['idempotency-key']);
        send(result.replayed ? 200 : 201, result.message, { conversation_version: result.conversation_version, replayed: result.replayed });
        return true;
      }
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this endpoint');
    }
    const suggestionMatch = /^\/api\/v1\/conversations\/([a-zA-Z0-9-]+)\/ai-suggestion$/.exec(path);
    if (suggestionMatch) {
      if (req.method === 'POST') {
        const input = await jsonBody(req);
        if (!input || Array.isArray(input) || typeof input !== 'object') throw new ApiError(422, 'VALIDATION_ERROR', 'Expected a JSON object');
        for (const key of Object.keys(input)) if (!['tone', 'objective', 'language', 'sales_language'].includes(key)) throw new ApiError(422, 'VALIDATION_ERROR', `Unknown field: ${key}`, { [key]: 'Unknown field' });
        for (const key of ['tone', 'objective', 'language', 'sales_language']) if (input[key] !== undefined && (typeof input[key] !== 'string' || input[key].length > 50)) throw new ApiError(422, 'VALIDATION_ERROR', `Invalid ${key}`, { [key]: 'Use a string of at most 50 characters' });
        enforceRateLimit(aiAttempts, actor.id, 20, 60000, 'Too many AI suggestions. Try again in a minute.');
        const context = store.aiContext(suggestionMatch[1], actor);
        const requestedLanguage = typeof input.language === 'string' && input.language.trim() && input.language.trim().toLowerCase() !== 'auto'
          ? input.language.trim()
          : 'auto';
        const salesLanguage = typeof input.sales_language === 'string' && input.sales_language.trim()
          ? input.sales_language.trim()
          : (actor.preferred_language || 'en');
        const result = await aiReply({
          vehicleFacts: buildVehicleFacts(context.vehicle),
          question: context.question.body,
          history: context.history,
          language: requestedLanguage,
          salesLanguage,
          tone: typeof input.tone === 'string' && input.tone.trim() ? input.tone.trim() : 'approachable, calm, and helpful',
          objective: typeof input.objective === 'string' && input.objective.trim() ? input.objective.trim() : 'answer_question',
        });
        const latest = store.aiContext(suggestionMatch[1], actor);
        if (latest.conversation.version !== context.conversation.version || latest.vehicle.version !== context.vehicle.version) {
          throw new ApiError(409, 'STALE_SUGGESTION', 'The conversation or vehicle changed. Refresh and generate a new draft.');
        }
        store.audit('conversations', suggestionMatch[1], actor, 'ai_suggestion_generated', { provider: result.provider, model: result.model, message_id: context.question.id, vehicle_id: context.vehicle.id });
        send(200, { ...result, question: context.question.body, vehicle_id: context.vehicle.id, generated_at: new Date().toISOString() });
        return true;
      }
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this endpoint');
    }
    const conversationMatch = /^\/api\/v1\/conversations\/([a-zA-Z0-9-]+)$/.exec(path);
    if (conversationMatch) {
      if (req.method === 'GET') {
        const thread = store.getConversation(conversationMatch[1], actor);
        const salesLang = normalizeLanguage(actor.preferred_language || 'en', 'en', { strict: true });
        thread.sales_language = salesLang;
        await Promise.all((thread.messages || []).map(async message => {
          if (message.direction !== 'inbound') return;
          const sourceText = message.original_body || message.body;
          const origLang = detectMessageLanguage(sourceText);
          message.original_language = origLang;
          if (origLang !== salesLang && SUPPORTED_LANGUAGES.includes(origLang)) {
            const cached = store.getMessageTranslation(message.id, salesLang);
            if (cached) {
              message.translated_body = cached.translated_body;
              message.translated_language = salesLang;
              message.translation_provider = cached.provider;
              return;
            }
            try {
              const translated = await translateTextImpl({
                text: sourceText,
                sourceLanguage: origLang,
                targetLanguage: salesLang,
              });
              if (translated?.translated && translated?.text) {
                store.saveMessageTranslation(message.id, salesLang, translated.text, translated.provider);
                message.translated_body = translated.text;
                message.translated_language = salesLang;
                message.translation_provider = translated.provider;
              } else {
                message.translated_body = null;
                message.translated_language = salesLang;
                message.translation_provider = translated?.provider || 'unavailable';
                message.translation_warning = translated?.warning || null;
              }
            } catch (error) {
              message.translated_body = null;
              message.translated_language = salesLang;
              message.translation_provider = 'unavailable';
              message.translation_warning = error?.message || 'Translation failed.';
            }
          } else {
            message.translated_body = null;
          }
        }));
        send(200, thread);
        return true;
      }
      if (req.method === 'PATCH') {
        send(200, store.updateConversation(conversationMatch[1], await jsonBody(req), actor, version(req)));
        return true;
      }
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not supported for this endpoint');
    }
    return false;
  }

  return { handlePublicInquiry, handleConversation };
}
