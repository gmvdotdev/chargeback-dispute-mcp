/**
 * Exact BigInt integer-cent and integer-basis-point arithmetic engine.
 * Eliminates IEEE-754 floating-point drift across all chargeback loss,
 * VAMP/ECP threshold, dispute headroom, and fight-vs-accept-vs-RDR ROI math.
 */

import { DomainError } from './common.mjs';

export { DomainError };

export const BPS_SCALE = 10_000n; // 100% = 10,000 bps (1% = 100 bps, 0.01% = 1 bps)
export const RATE_SCALE = 1_000_000n; // 100% = 1,000,000 (1% = 10,000, 0.0001% = 1)
export const MAX_MONEY_CENTS = 100_000_000_000n; // $1,000,000,000.00 cap
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Expand scientific notation (e.g. "1.5e-2", "2e+4") into a plain decimal string.
 */
function expandScientificString(str, fieldName) {
  const match = str.match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!match) {
    throw new DomainError('INVALID_NUMBER', `${fieldName} has malformed numeric format: "${str}"`);
  }
  const [, sign, intPart, fracPart = '', expStr] = match;
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 24) {
    throw new DomainError('NUMBER_OUT_OF_RANGE', `${fieldName} exponent out of supported range: "${str}"`);
  }
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Parse a finite number or decimal string into an exact BigInt scaled by 10^scaleDigits,
 * using half-away-from-zero rounding at the boundary digit (zero float multiplication).
 */
export function parseDecimalToScaled(value, scaleDigits, fieldName = 'value') {
  if (typeof value === 'bigint') {
    return value * (10n ** BigInt(scaleDigits));
  }

  let raw;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new DomainError('INVALID_NUMBER', `${fieldName} must be a finite number (got ${String(value)}).`);
    }
    raw = Object.is(value, -0) ? '0' : String(value);
  } else if (typeof value === 'string') {
    raw = value.trim();
  } else {
    throw new DomainError('INVALID_NUMBER', `${fieldName} must be a finite number or numeric string.`);
  }

  if (!raw) {
    throw new DomainError('INVALID_NUMBER', `${fieldName} cannot be empty.`);
  }

  if (raw.includes('e') || raw.includes('E')) {
    raw = expandScientificString(raw, fieldName);
  }

  const match = raw.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!match || (!match[2] && !match[3])) {
    throw new DomainError('INVALID_NUMBER', `${fieldName} is not a valid decimal number: "${raw}"`);
  }

  const negative = match[1] === '-';
  const intPart = match[2] || '0';
  const fracPart = match[3] || '';

  const paddedFrac = fracPart.padEnd(scaleDigits, '0');
  const keptFrac = scaleDigits > 0 ? paddedFrac.slice(0, scaleDigits) : '';
  const extraFrac = fracPart.slice(scaleDigits);

  let scaled = BigInt(intPart + keptFrac);
  if (extraFrac.length > 0 && extraFrac.charCodeAt(0) - 48 >= 5) {
    scaled += 1n;
  }

  return negative && scaled !== 0n ? -scaled : scaled;
}

/**
 * Parse a monetary amount (number, BigInt cents, or formatted currency string) into exact BigInt cents.
 * Rejects NaN, Infinity, negative amounts (by default), and unsafe magnitudes.
 */
export function parseMoneyToCents(
  value,
  fieldName = 'amount',
  { allowNegative = false, allowZero = true, maxCents = MAX_MONEY_CENTS } = {},
) {
  let cents;
  if (typeof value === 'number') {
    cents = parseDecimalToScaled(value, 2, fieldName);
  } else if (typeof value === 'bigint') {
    cents = value;
  } else if (typeof value === 'string') {
    let s = value.trim();
    if (!s) {
      throw new DomainError('INVALID_AMOUNT', `${fieldName} cannot be empty.`);
    }
    s = s.replace(/^(?:USD|EUR|GBP|CAD|AUD)\s*/i, '');
    s = s.replace(/\s*(?:USD|EUR|GBP|CAD|AUD)$/i, '');
    s = s.replace(/^([+-]?)\s*[$€£]\s*/, '$1');
    s = s.replace(/\s*[$€£]$/, '');
    s = s.replace(/\s+/g, '');
    if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) {
      s = s.replace(/,/g, '');
    } else if (s.includes(',')) {
      throw new DomainError('INVALID_AMOUNT', `${fieldName} has malformed currency formatting: "${value}"`);
    }
    cents = parseDecimalToScaled(s, 2, fieldName);
  } else {
    throw new DomainError('INVALID_AMOUNT', `${fieldName} must be a finite numeric amount.`);
  }

  if (!allowNegative && cents < 0n) {
    throw new DomainError('INVALID_AMOUNT', `${fieldName} cannot be negative.`);
  }
  if (!allowZero && cents === 0n) {
    throw new DomainError('INVALID_AMOUNT', `${fieldName} must be strictly greater than 0.`);
  }
  const abs = cents < 0n ? -cents : cents;
  if (abs > maxCents) {
    throw new DomainError('NUMBER_OUT_OF_RANGE', `${fieldName} exceeds supported monetary limit.`);
  }
  return cents;
}

/**
 * Parse a percentage (e.g. 0.9 -> 90n bps, 1.5 -> 150n bps, 62.5 -> 6250n bps) into exact BigInt basis points.
 */
export function parsePctToBps(
  value,
  fieldName = 'percentage',
  { minBps = 0n, maxBps = BPS_SCALE } = {},
) {
  const cleaned = typeof value === 'string' ? value.trim().replace(/%$/, '').trim() : value;
  const bps = parseDecimalToScaled(cleaned, 2, fieldName);
  if (bps < minBps || bps > maxBps) {
    throw new DomainError(
      'OUT_OF_RANGE_PERCENTAGE',
      `${fieldName} must be between ${formatScaledBigInt(minBps, 2)}% and ${formatScaledBigInt(maxBps, 2)}%.`,
      { field: fieldName, minPct: bpsToPctNumber(minBps), maxPct: bpsToPctNumber(maxBps) },
    );
  }
  return bps;
}

/**
 * Parse a percentage into RATE_SCALE (100% = 1_000_000n, 0.0001% precision).
 */
export function parsePctToRateScaled(
  value,
  fieldName = 'percentage',
  { minScaled = 0n, maxScaled = RATE_SCALE } = {},
) {
  const cleaned = typeof value === 'string' ? value.trim().replace(/%$/, '').trim() : value;
  const scaled = parseDecimalToScaled(cleaned, 4, fieldName);
  if (scaled < minScaled || scaled > maxScaled) {
    throw new DomainError(
      'OUT_OF_RANGE_PERCENTAGE',
      `${fieldName} must be between ${formatScaledBigInt(minScaled, 4)}% and ${formatScaledBigInt(maxScaled, 4)}%.`,
    );
  }
  return scaled;
}

/**
 * Validate a finite safe integer count within [min, max].
 */
export function assertNonNegativeSafeInt(
  value,
  fieldName,
  { min = 0, max = 1_000_000_000 } = {},
) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new DomainError('INVALID_INTEGER', `${fieldName} must be a finite integer.`);
  }
  if (value < min || value > max) {
    throw new DomainError(
      'INTEGER_OUT_OF_RANGE',
      `${fieldName} must be an integer between ${min} and ${max} (got ${value}).`,
      { field: fieldName, value, min, max },
    );
  }
  return value;
}

/**
 * Exact BigInt division with half-away-from-zero rounding. Denominator must be > 0n.
 */
export function divRoundHalfUp(numerator, denominator) {
  if (denominator <= 0n) {
    throw new DomainError('DIVISION_BY_ZERO', 'Denominator must be strictly positive.');
  }
  if (numerator === 0n) return 0n;
  if (numerator > 0n) {
    return (numerator * 2n + denominator) / (denominator * 2n);
  }
  return -(((-numerator) * 2n + denominator) / (denominator * 2n));
}

/**
 * Exact BigInt floor division for non-negative numerator and strictly positive denominator.
 */
export function divFloorNonNegative(numerator, denominator) {
  if (denominator <= 0n) {
    throw new DomainError('DIVISION_BY_ZERO', 'Denominator must be strictly positive.');
  }
  if (numerator <= 0n) return 0n;
  return numerator / denominator;
}

/**
 * Exact BigInt ceiling division for non-negative numerator and strictly positive denominator.
 */
export function divCeilNonNegative(numerator, denominator) {
  if (denominator <= 0n) {
    throw new DomainError('DIVISION_BY_ZERO', 'Denominator must be strictly positive.');
  }
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Apply integer basis points (100% = 10_000n) to integer cents using exact half-up rounding.
 */
export function applyBpsToCents(cents, bps) {
  return divRoundHalfUp(cents * bps, BPS_SCALE);
}

/**
 * Apply RATE_SCALE percentage (100% = 1_000_000n) to integer cents using exact half-up rounding.
 */
export function applyRateToCents(cents, rateScaled) {
  return divRoundHalfUp(cents * rateScaled, RATE_SCALE);
}

/**
 * Exact integer basis points of (numerator / denominator) with half-up rounding.
 */
export function ratioToBps(numerator, denominator) {
  if (denominator <= 0n) {
    throw new DomainError('DIVISION_BY_ZERO', 'Denominator must be strictly positive.');
  }
  return divRoundHalfUp(numerator * BPS_SCALE, denominator);
}

/**
 * Compute percentage ((numerator / denominator) * 100) rounded to `decimals` places via exact BigInt.
 */
export function ratioToPctNumber(numerator, denominator, decimals = 2) {
  if (denominator === 0n) return null;
  const sign = (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const scale = 10n ** BigInt(decimals);
  const scaled = divRoundHalfUp(absNum * 100n * scale, absDen) * sign;
  return Number(formatScaledBigInt(scaled, decimals));
}

export function bigIntToSafeNumber(bi, fieldName = 'value') {
  if (bi > MAX_SAFE_BIGINT || bi < MIN_SAFE_BIGINT) {
    throw new DomainError('INTEGER_OVERFLOW', `${fieldName} exceeds IEEE-754 safe integer bounds.`);
  }
  return Number(bi);
}

export function formatScaledBigInt(scaled, decimals = 2) {
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  if (decimals === 0) {
    return `${neg ? '-' : ''}${abs.toString()}`;
  }
  const factor = 10n ** BigInt(decimals);
  const whole = abs / factor;
  const frac = (abs % factor).toString().padStart(decimals, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

export function centsToUsd(cents) {
  return Number(formatScaledBigInt(cents, 2));
}

export function bpsToPctNumber(bps) {
  return Number(formatScaledBigInt(bps, 2));
}

export function formatBpsAsPct(bps) {
  return `${formatScaledBigInt(bps, 2)}%`;
}

export function normalizeCurrency(code = 'USD', fieldName = 'currency') {
  if (code === undefined || code === null || code === '') return 'USD';
  if (typeof code !== 'string') {
    throw new DomainError('INVALID_CURRENCY', `${fieldName} must be a 3-letter ISO-4217 code.`);
  }
  const upper = code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(upper)) {
    throw new DomainError('INVALID_CURRENCY', `${fieldName} must be a 3-letter ISO-4217 currency code (got "${code}").`);
  }
  return upper;
}

export function formatUsd(cents, currency = 'USD') {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % 100n).toString().padStart(2, '0');
  const symbol = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : `${currency} `;
  return `${neg ? '-' : ''}${symbol}${whole}.${frac}`;
}

export function maxBigInt(a, b) {
  return a >= b ? a : b;
}

export function minBigInt(a, b) {
  return a <= b ? a : b;
}
