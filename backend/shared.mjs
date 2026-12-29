const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function formatUsd(value) {
  return Number.isFinite(Number(value))
    ? Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2 })
    : null;
}

export function parsePositiveInt(value, fallback, max) {
  if (value === null || value === undefined) return fallback;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  if (parsed < 1 || parsed > max) return null;
  return parsed;
}

export function isValidEmail(value) {
  return typeof value === 'string' && EMAIL_PATTERN.test(value);
}
