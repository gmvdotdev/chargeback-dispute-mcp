/**
 * Shared offline primitives for gmv-chargeback-dispute-mcp:
 * - Prototype-pollution-safe null-prototype dictionaries (Object.create(null))
 * - Input length & array size caps
 * - Linear-time O(n) ReDoS-safe normalization, word counting & ISO date parsing
 * - Dual MCP content + structuredContent builders and structured { isError: true } domain errors
 */

export const MAX_STRING_BYTES = 128 * 1024; // 128 KB
export const MAX_SHORT_STRING = 2_000;
export const MAX_ARRAY_ITEMS = 200;

const BLOCKED_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Structured domain error mapped cleanly to MCP { isError: true }.
 */
export class DomainError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Create a prototype-less dictionary safe for arbitrary untrusted keys.
 */
export function safeDict() {
  return Object.create(null);
}

/**
 * Assign a property safely onto a null-prototype dictionary via Object.defineProperty.
 */
export function safeDictSet(dict, key, value) {
  Object.defineProperty(dict, String(key), {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return dict;
}

export function safeDictHas(dict, key) {
  return dict !== null && dict !== undefined && Object.prototype.hasOwnProperty.call(dict, String(key));
}

export function safeDictGet(dict, key, fallback = undefined) {
  const k = String(key);
  return safeDictHas(dict, k) ? dict[k] : fallback;
}

export function safeDictInc(dict, key, delta = 1) {
  const k = String(key);
  const current = safeDictHas(dict, k) ? dict[k] : 0;
  safeDictSet(dict, k, current + delta);
  return current + delta;
}

export function isBlockedProtoKey(key) {
  return BLOCKED_PROTO_KEYS.has(String(key));
}

/**
 * Build an immutable null-prototype lookup dictionary from [key, value] pairs.
 */
export function buildFrozenLookup(entries) {
  const dict = safeDict();
  for (const [key, value] of entries) {
    safeDictSet(dict, key, value);
  }
  return Object.freeze(dict);
}

/**
 * Validate a UTF-8 string input against type, emptiness, char cap, and byte cap.
 */
export function assertString(
  value,
  fieldName,
  { required = true, maxLength = MAX_SHORT_STRING, maxBytes = MAX_STRING_BYTES } = {},
) {
  if (value === undefined || value === null) {
    if (required) {
      throw new DomainError('MISSING_REQUIRED_FIELD', `Field "${fieldName}" is required and must be a non-empty string.`);
    }
    return '';
  }
  if (typeof value !== 'string') {
    throw new DomainError('INVALID_INPUT', `Field "${fieldName}" must be a string.`);
  }
  const byteSize = Buffer.byteLength(value, 'utf8');
  if (byteSize > maxBytes) {
    throw new DomainError(
      'PAYLOAD_TOO_LARGE',
      `Field "${fieldName}" (${byteSize} bytes) exceeds the ${maxBytes}-byte safety limit.`,
      { field: fieldName, byteSize, maxBytes },
    );
  }
  if (value.length > maxLength) {
    throw new DomainError(
      'INPUT_TOO_LONG',
      `Field "${fieldName}" (${value.length} chars) exceeds the ${maxLength}-character safety limit.`,
      { field: fieldName, length: value.length, maxLength },
    );
  }
  const trimmed = value.trim();
  if (required && trimmed.length === 0) {
    throw new DomainError('EMPTY_INPUT', `Field "${fieldName}" cannot be empty or whitespace-only.`);
  }
  return trimmed;
}

/**
 * Validate an array input against type, minimum length, and safety item cap.
 */
export function assertArrayCap(
  value,
  fieldName,
  { required = false, minItems = 0, maxItems = MAX_ARRAY_ITEMS } = {},
) {
  if (value === undefined || value === null) {
    if (required) {
      throw new DomainError('MISSING_REQUIRED_FIELD', `Field "${fieldName}" is required and must be an array.`);
    }
    return [];
  }
  if (!Array.isArray(value)) {
    throw new DomainError('INVALID_INPUT', `Field "${fieldName}" must be an array.`);
  }
  if (value.length < minItems) {
    throw new DomainError(
      'INVALID_INPUT',
      `Field "${fieldName}" requires at least ${minItems} item(s), got ${value.length}.`,
      { field: fieldName, length: value.length, minItems },
    );
  }
  if (value.length > maxItems) {
    throw new DomainError(
      'ARRAY_TOO_LARGE',
      `Field "${fieldName}" (${value.length} items) exceeds the maximum allowed ${maxItems} items.`,
      { field: fieldName, length: value.length, maxItems },
    );
  }
  return value;
}

function isWhitespaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function isControlCode(code) {
  return (code >= 0 && code < 32) || code === 127;
}

function isAsciiAlphaNum(code) {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

/**
 * Strictly O(n) whitespace collapse without catastrophic regex backtracking.
 */
export function collapseWhitespaceLinear(input) {
  if (typeof input !== 'string' || input.length === 0) return '';
  const parts = [];
  let inSpace = true;
  let chunkStart = 0;

  for (let i = 0; i < input.length; i++) {
    const ws = isWhitespaceCode(input.charCodeAt(i));
    if (ws) {
      if (!inSpace) {
        parts.push(input.slice(chunkStart, i));
        inSpace = true;
      }
    } else if (inSpace) {
      chunkStart = i;
      inSpace = false;
    }
  }
  if (!inSpace) {
    parts.push(input.slice(chunkStart));
  }
  return parts.join(' ');
}

/**
 * Strictly O(n) single-line sanitizer stripping ASCII control chars and collapsing whitespace.
 */
export function sanitizeSingleLine(input) {
  if (typeof input !== 'string' || input.length === 0) return '';
  let cleaned = '';
  let prevSpace = true;

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (isWhitespaceCode(code) || isControlCode(code)) {
      if (!prevSpace) {
        cleaned += ' ';
        prevSpace = true;
      }
    } else {
      cleaned += input[i];
      prevSpace = false;
    }
  }

  return cleaned.endsWith(' ') ? cleaned.slice(0, -1) : cleaned;
}

/**
 * Strictly O(n) lowercase snake_case token normalizer (ReDoS-proof).
 */
export function normalizeToken(input) {
  if (typeof input !== 'string' || input.length === 0) return '';
  let out = '';
  let prevSep = true;

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (isAsciiAlphaNum(code)) {
      out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : input[i];
      prevSep = false;
    } else if (!prevSep) {
      out += '_';
      prevSep = true;
    }
  }

  return out.endsWith('_') ? out.slice(0, -1) : out;
}

const PREFIX_TOKENS = new Set([
  'visa',
  'mastercard',
  'mc',
  'amex',
  'american',
  'express',
  'stripe',
  'shopify',
  'shopify_payments',
  'discover',
  'reason',
  'code',
  'rc',
]);

/**
 * Strictly O(n) normalizer for card-network reason codes and canonical dispute categories.
 * Examples:
 * - "Visa 10.4" / "10-4" -> "10.4"
 * - "MC 4837" / "Mastercard 4853" -> "4837" / "4853"
 * - "Amex f29" -> "F29"
 * - "Product Not Received" / "product-not-received" -> "product_not_received"
 */
export function normalizeReasonCode(input) {
  if (typeof input !== 'string') return '';
  const clean = collapseWhitespaceLinear(input);
  if (!clean) return '';

  // Split by whitespace in linear time and strip known leading network/label tokens
  const rawParts = clean.split(' ');
  let startIdx = 0;
  while (startIdx < rawParts.length - 1) {
    const lowered = normalizeToken(rawParts[startIdx]);
    if (PREFIX_TOKENS.has(lowered)) {
      startIdx++;
    } else {
      break;
    }
  }
  const core = rawParts.slice(startIdx).join(' ').trim();
  if (!core) return '';

  // Remove optional leading '#' or 'code:' marker
  let stripped = core;
  if (stripped.startsWith('#')) stripped = stripped.slice(1).trim();

  // Visa dotted numeric code (e.g. "10.4", "13.1", or hyphenated "10-4")
  if (/^\d{2}[.-]\d$/.test(stripped)) {
    return `${stripped.slice(0, 2)}.${stripped.slice(3)}`;
  }

  // Mastercard 4-digit numeric code (e.g. "4837", "4853")
  if (/^\d{4}$/.test(stripped)) {
    return stripped;
  }

  // Amex alphanumeric code (e.g. "F29", "C08", "C31", "C28")
  if (/^[A-Za-z]\d{2}$/.test(stripped)) {
    return stripped.toUpperCase();
  }

  // Otherwise normalize as canonical category token (e.g. "product_not_received")
  return normalizeToken(stripped);
}

/**
 * Strictly O(n) word counter.
 */
export function countWordsLinear(input) {
  if (typeof input !== 'string' || input.length === 0) return 0;
  let words = 0;
  let inWord = false;
  for (let i = 0; i < input.length; i++) {
    const ws = isWhitespaceCode(input.charCodeAt(i));
    if (!ws && !inWord) {
      words++;
      inWord = true;
    } else if (ws) {
      inWord = false;
    }
  }
  return words;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Parse a strict ISO calendar date ("YYYY-MM-DD" or ISO-8601 prefix "YYYY-MM-DDT...")
 * into exact UTC epoch days. Rejects impossible calendar dates like "2026-02-30".
 */
export function parseIsoDateDays(dateStr, fieldName = 'date') {
  const trimmed = assertString(dateStr, fieldName, { required: true, maxLength: 64 });
  const datePart = trimmed.length >= 10 ? trimmed.slice(0, 10) : trimmed;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    throw new DomainError(
      'INVALID_DATE',
      `Field "${fieldName}" must be a valid ISO date (YYYY-MM-DD), got "${trimmed}".`,
    );
  }
  const year = Number.parseInt(datePart.slice(0, 4), 10);
  const month = Number.parseInt(datePart.slice(5, 7), 10);
  const day = Number.parseInt(datePart.slice(8, 10), 10);

  if (year < 1970 || year > 2100 || month < 1 || month > 12) {
    throw new DomainError('INVALID_DATE', `Field "${fieldName}" has out-of-range calendar date "${datePart}".`);
  }
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month];
  if (day < 1 || day > maxDay) {
    throw new DomainError('INVALID_DATE', `Field "${fieldName}" is not a real calendar date: "${datePart}".`);
  }

  const utcMs = Date.UTC(year, month - 1, day);
  return {
    isoDate: datePart,
    epochDays: Math.floor(utcMs / 86_400_000),
  };
}

export function clampScore(score) {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function scoreToGrade(score) {
  const s = clampScore(score);
  if (s >= 90) return 'A';
  if (s >= 80) return 'B';
  if (s >= 70) return 'C';
  if (s >= 60) return 'D';
  return 'F';
}

/**
 * Dual MCP tool success response builder: human-readable content + machine-readable structuredContent.
 */
export function buildToolSuccess({ summaryText, structured }) {
  return {
    content: [
      {
        type: 'text',
        text: summaryText,
      },
    ],
    structuredContent: structured,
  };
}

/**
 * Structured MCP tool error response builder ({ isError: true }).
 */
export function buildToolError(err) {
  const code = err instanceof DomainError ? err.code : 'INVALID_INPUT';
  const message = err instanceof Error ? err.message : String(err);
  const details = err instanceof DomainError && err.details ? err.details : undefined;
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Error [${code}]: ${message}`,
      },
    ],
    structuredContent: {
      error: {
        code,
        message,
        ...(details ? { details } : {}),
      },
    },
  };
}
