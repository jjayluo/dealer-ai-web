export const SUPPORTED_LANGUAGES = ['en', 'zh'];

const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

const ZH_ALIASES = new Set(['zh', 'zh-cn', 'zh_cn', 'zh-hans', 'zh_hans', 'zh-tw', 'zh_tw', 'zh-hant', 'zh_hant', 'chinese', '中文', '简体中文', '繁体中文', '繁體中文']);
const EN_ALIASES = new Set(['en', 'en-us', 'en_us', 'en-gb', 'en_gb', 'english', '英文', '英语']);

export function normalizeLanguage(value, fallback = 'en', { strict = false } = {}) {
  const raw = value === null || value === undefined ? '' : String(value).trim().toLowerCase();
  if (!raw) return fallback;
  if (ZH_ALIASES.has(raw) || raw.startsWith('zh-') || raw.startsWith('zh_')) return 'zh';
  if (EN_ALIASES.has(raw) || raw.startsWith('en-') || raw.startsWith('en_')) return 'en';
  return strict ? fallback : raw;
}

export function detectMessageLanguage(text) {
  return CJK_PATTERN.test(String(text || '')) ? 'zh' : 'en';
}

export function languageLabel(code) {
  const normalized = normalizeLanguage(code, '', { strict: true });
  if (normalized === 'zh') return 'Simplified Chinese';
  if (normalized === 'en') return 'English';
  return String(code || 'en');
}

export function aiConfig() {
  const apiKey = (process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  const model = (process.env.AI_MODEL || '').trim();
  const provider = (process.env.AI_PROVIDER || 'openai').trim().toLowerCase();
  const baseUrl = (process.env.AI_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const requestedStyle = (process.env.AI_API_STYLE || '').trim().toLowerCase();
  const inferredStyle = baseUrl.endsWith('/anthropic') ? 'anthropic' : provider === 'openai' ? 'responses' : 'chat';
  const apiStyle = ['chat', 'responses', 'anthropic'].includes(requestedStyle) ? requestedStyle : inferredStyle;
  return { apiKey, model, provider, baseUrl, apiStyle };
}

export function extractProviderText(data, apiStyle) {
  if (apiStyle === 'anthropic') {
    return (data?.content || [])
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('');
  }
  if (apiStyle === 'chat') {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('');
    }
    return '';
  }
  if (typeof data?.output_text === 'string') return data.output_text;
  return (data?.output || [])
    .flatMap(item => item.content || [])
    .filter(content => content.type === 'output_text' && typeof content.text === 'string')
    .map(content => content.text)
    .join('');
}

export function parseJsonObject(raw) {
  let text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  if (!text.startsWith('{')) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) text = text.slice(start, end + 1);
  }
  return JSON.parse(text);
}

const translationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['translation'],
  properties: {
    translation: { type: 'string' },
  },
};

export async function translateText({ text, sourceLanguage = null, targetLanguage, fetchImpl = globalThis.fetch } = {}) {
  const rawText = String(text ?? '');
  const target = normalizeLanguage(targetLanguage, null, { strict: true });
  const explicitSource = sourceLanguage ? normalizeLanguage(sourceLanguage, null, { strict: true }) : null;
  const source = explicitSource || detectMessageLanguage(rawText);

  if (!rawText || !rawText.trim() || !target || source === target) {
    return {
      text: rawText,
      translated: false,
      provider: 'none',
      source_language: source || 'en',
      target_language: target || source || 'en',
      warning: null,
    };
  }

  const config = aiConfig();
  if (!config || config.provider === 'local' || !config.apiKey || !config.model) {
    return {
      text: null,
      translated: false,
      provider: 'unavailable',
      source_language: source,
      target_language: target,
      warning: 'Translation provider is not configured.',
    };
  }

  const { apiKey, model, baseUrl, apiStyle } = config;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const endpoint = apiStyle === 'anthropic'
      ? `${baseUrl}/v1/messages`
      : apiStyle === 'chat'
        ? `${baseUrl}/chat/completions`
        : `${baseUrl}/responses`;
    const prompt = [
      `Translate the following dealership message faithfully from ${languageLabel(source)} to ${languageLabel(target)}.`,
      'Preserve every number, price, dollar sign, mileage, VIN, stock number, date, time, and address exactly.',
      'Use natural automotive terminology (in Chinese: translate "title" as 产权/过户记录 — never 标题, "service records" as 保养维修记录, "mileage" or "odometer" as 里程, "out-the-door" as 落地价/到手总价).',
      'Return ONLY valid JSON {"translation":"..."} with no extra commentary.',
    ].join('\n');
    const payload = apiStyle === 'anthropic'
      ? {
          model,
          temperature: 0.1,
          max_tokens: 2000,
          system: prompt,
          messages: [{ role: 'user', content: rawText }],
        }
      : apiStyle === 'chat'
        ? {
            model,
            temperature: 0.1,
            max_tokens: 2000,
            messages: [
              { role: 'system', content: prompt },
              { role: 'user', content: rawText },
            ],
          }
        : {
            model,
            store: false,
            temperature: 0.1,
            max_output_tokens: 2000,
            instructions: prompt,
            input: rawText,
            text: {
              format: {
                type: 'json_schema',
                name: 'dealer_translation',
                strict: true,
                schema: translationSchema,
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
      throw new Error(`Translation provider HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }

    const data = await response.json();
    const rawOutput = extractProviderText(data, apiStyle);
    const parsed = parseJsonObject(rawOutput);
    if (!parsed || typeof parsed.translation !== 'string' || !parsed.translation.trim()) {
      throw new Error('Translation provider returned an empty translation.');
    }

    return {
      text: parsed.translation.trim(),
      translated: true,
      provider: 'model',
      source_language: source,
      target_language: target,
      warning: null,
    };
  } catch (error) {
    return {
      text: null,
      translated: false,
      provider: 'unavailable',
      source_language: source,
      target_language: target,
      warning: error?.message || 'Translation failed.',
    };
  } finally {
    clearTimeout(timeout);
  }
}
