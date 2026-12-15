import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DomainError,
  assertArrayCap,
  assertString,
  buildFrozenLookup,
  collapseWhitespaceLinear,
  countWordsLinear,
  isBlockedProtoKey,
  normalizeReasonCode,
  normalizeToken,
  parseIsoDateDays,
  safeDict,
  safeDictGet,
  safeDictHas,
  safeDictSet,
  sanitizeSingleLine,
  scoreToGrade,
} from '../src/lib/common.mjs';
import {
  BPS_SCALE,
  applyBpsToCents,
  centsToUsd,
  divRoundHalfUp,
  formatUsd,
  parseMoneyToCents,
  parsePctToBps,
  ratioToBps,
} from '../src/lib/money.mjs';

test('money.mjs: exact BigInt integer-cent arithmetic avoids IEEE-754 float drift ($4.52 + $1.13 = 565 cents)', () => {
  const a = parseMoneyToCents(4.52, 'a');
  const b = parseMoneyToCents(1.13, 'b');
  assert.equal(a, 452n);
  assert.equal(b, 113n);
  assert.equal(a + b, 565n);
  assert.equal(centsToUsd(a + b), 5.65);
  assert.equal(formatUsd(a + b), '$5.65');

  // Classic 0.1 + 0.2 drift check
  assert.equal(parseMoneyToCents(0.1) + parseMoneyToCents(0.2), 30n);
  assert.equal(parseMoneyToCents('$1,249.50'), 124950n);
  assert.equal(parseMoneyToCents(19.995), 2000n); // exact half-up rounding
  assert.equal(formatUsd(-6625n), '-$66.25');
});

test('money.mjs: exact BigInt basis points & rounding', () => {
  assert.equal(BPS_SCALE, 10_000n);
  assert.equal(parsePctToBps(0.9), 90n);
  assert.equal(parsePctToBps(1.5), 150n);
  assert.equal(parsePctToBps('0.75%'), 75n);
  assert.equal(applyBpsToCents(100_00n, 290n), 290n); // 2.9% of $100 = $2.90
  assert.equal(ratioToBps(15n, 1000n), 150n); // 1.50%
  assert.equal(divRoundHalfUp(5n, 2n), 3n);
  assert.equal(divRoundHalfUp(-5n, 2n), -3n);
});

test('money.mjs: rejects NaN, Infinity, negative amounts, and out-of-range percentages', () => {
  assert.throws(() => parseMoneyToCents(Number.NaN, 'amt'), (err) => err instanceof DomainError && err.code === 'INVALID_NUMBER');
  assert.throws(() => parseMoneyToCents(Number.POSITIVE_INFINITY, 'amt'), (err) => err instanceof DomainError && err.code === 'INVALID_NUMBER');
  assert.throws(() => parseMoneyToCents(Number.NEGATIVE_INFINITY, 'amt'), (err) => err instanceof DomainError && err.code === 'INVALID_NUMBER');
  assert.throws(() => parseMoneyToCents(-0.01, 'amt'), (err) => err instanceof DomainError && err.code === 'INVALID_AMOUNT');
  assert.throws(
    () => parseMoneyToCents(0, 'amt', { allowZero: false }),
    (err) => err instanceof DomainError && err.code === 'INVALID_AMOUNT',
  );
  assert.throws(
    () => parsePctToBps(100.01, 'rate'),
    (err) => err instanceof DomainError && err.code === 'OUT_OF_RANGE_PERCENTAGE',
  );
  assert.throws(
    () => parsePctToBps(-1, 'rate'),
    (err) => err instanceof DomainError && err.code === 'OUT_OF_RANGE_PERCENTAGE',
  );
});

test('common.mjs: prototype-pollution-safe dictionaries ignore Object.prototype keys cleanly', () => {
  const dict = safeDict();
  assert.equal(Object.getPrototypeOf(dict), null);
  assert.equal(safeDictHas(dict, 'toString'), false);
  assert.equal(safeDictHas(dict, '__proto__'), false);
  assert.equal(safeDictHas(dict, 'constructor'), false);

  // Storing untrusted keys does NOT pollute Object.prototype
  safeDictSet(dict, '__proto__', { polluted: true });
  safeDictSet(dict, 'constructor', 'safe-value');
  safeDictSet(dict, 'prototype', 'safe-proto');
  assert.equal(({}).polluted, undefined);
  assert.equal(safeDictGet(dict, 'constructor'), 'safe-value');
  assert.equal(isBlockedProtoKey('__proto__'), true);
  assert.equal(isBlockedProtoKey('normal_key'), false);

  const lookup = buildFrozenLookup([['10.4', 'visa-cnp']]);
  assert.equal(safeDictGet(lookup, 'toString', null), null);
  assert.equal(safeDictGet(lookup, '__proto__', null), null);
  assert.equal(safeDictGet(lookup, '10.4', null), 'visa-cnp');
});

test('common.mjs: O(n) ReDoS-safe normalization, input caps, and strict ISO calendar validation', () => {
  // Large adversarial string processes in linear time (< 50ms)
  const hugeSpaces = `${' '.repeat(50_000)}Visa   10-4${' '.repeat(50_000)}`;
  const start = performance.now();
  assert.equal(normalizeReasonCode(hugeSpaces), '10.4');
  assert.equal(normalizeReasonCode('Mastercard 4853'), '4853');
  assert.equal(normalizeReasonCode('amex f29'), 'F29');
  assert.equal(normalizeReasonCode('Product-Not-Received'), 'product_not_received');
  assert.equal(normalizeToken('  Hello---World!! 2026  '), 'hello_world_2026');
  assert.equal(collapseWhitespaceLinear('  a \t\n b   c  '), 'a b c');
  assert.equal(sanitizeSingleLine('Line1\r\n\x00Line2'), 'Line1 Line2');
  assert.equal(countWordsLinear('One two   three\nfour'), 4);
  assert.ok(performance.now() - start < 200, 'Linear normalization should complete rapidly');

  // Length & array caps
  assert.throws(
    () => assertString('a'.repeat(2_001), 'shortField', { maxLength: 2_000 }),
    (err) => err instanceof DomainError && err.code === 'INPUT_TOO_LONG',
  );
  assert.throws(
    () => assertArrayCap(new Array(51).fill('x'), 'items', { maxItems: 50 }),
    (err) => err instanceof DomainError && err.code === 'ARRAY_TOO_LARGE',
  );

  // Strict ISO calendar validation
  const leap = parseIsoDateDays('2024-02-29', 'leap');
  assert.equal(leap.isoDate, '2024-02-29');
  assert.throws(
    () => parseIsoDateDays('2026-02-29', 'nonLeap'),
    (err) => err instanceof DomainError && err.code === 'INVALID_DATE',
  );
  assert.throws(
    () => parseIsoDateDays('2026-02-30', 'impossible'),
    (err) => err instanceof DomainError && err.code === 'INVALID_DATE',
  );

  // Score grades
  assert.equal(scoreToGrade(92), 'A');
  assert.equal(scoreToGrade(80), 'B');
  assert.equal(scoreToGrade(70), 'C');
  assert.equal(scoreToGrade(60), 'D');
  assert.equal(scoreToGrade(42), 'F');
});
