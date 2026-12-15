/**
 * Tool 3: calculate_vamp_chargeback_risk
 * Exact BigInt integer-basis-point & integer-cent risk calculator for:
 * - Visa Acquirer Monitoring Program (VAMP: TC40 + TC15 combined ratio vs 0.9% / 1.5% / 2.2% & min count)
 * - Mastercard Excessive Chargeback Program (ECP: 1.5% & >= 100 disputes; HECM: 3.0% & >= 300 disputes)
 * - Stripe / Shopify Payments alert bands (0.75% early warning / 1.0% high risk)
 * - Exact dispute headroom before breaching next tier
 * - Exact monthly direct loss (disputed GMV + dispute fees + lost COGS in integer cents)
 */

import { DomainError } from '../lib/common.mjs';
import {
  BPS_SCALE,
  applyRateToCents,
  assertNonNegativeSafeInt,
  bigIntToSafeNumber,
  bpsToPctNumber,
  centsToUsd,
  formatBpsAsPct,
  formatUsd,
  maxBigInt,
  normalizeCurrency,
  parseMoneyToCents,
  parsePctToRateScaled,
  ratioToBps,
  ratioToPctNumber,
} from '../lib/money.mjs';

const VAMP_STANDARD_BPS = 90n; // 0.90%
const VAMP_EXCESSIVE_BPS = 150n; // 1.50%
const VAMP_SEVERE_EXCESSIVE_BPS = 220n; // 2.20%

const MC_ECM_BPS = 150n; // 1.50%
const MC_ECM_MIN_COUNT = 100n;
const MC_HECM_BPS = 300n; // 3.00%
const MC_HECM_MIN_COUNT = 300n;

const PROCESSOR_EARLY_WARNING_BPS = 75n; // 0.75%
const PROCESSOR_HIGH_RISK_BPS = 100n; // 1.00%

/**
 * Exact BigInt check whether count / denominator >= thresholdBps / 10_000 (zero float drift).
 */
function meetsOrExceedsBps(count, denominator, thresholdBps) {
  return count * BPS_SCALE >= thresholdBps * denominator;
}

/**
 * Exact BigInt headroom relative to a basis-point threshold T on denominator N:
 * - maxStrictlyBelow: largest integer k where k / N < T / 10_000 (i.e. 10_000 * k < T * N)
 * - breachAtCount: smallest integer k where k / N >= T / 10_000
 * - headroomRemaining: how many additional events can occur while staying STRICTLY below T
 * - eventsToBreach: how many additional events trigger reaching/exceeding T (0 if already breached)
 */
function computeThresholdHeadroom(currentCount, denominator, thresholdBps) {
  const product = thresholdBps * denominator;
  const maxStrictlyBelow = product > 0n ? (product - 1n) / BPS_SCALE : 0n;
  const breachAtCount = maxStrictlyBelow + 1n;
  const breached = meetsOrExceedsBps(currentCount, denominator, thresholdBps);
  const headroomRemaining = breached ? 0n : maxBigInt(0n, maxStrictlyBelow - currentCount);
  const eventsToBreach = breached ? 0n : maxBigInt(0n, breachAtCount - currentCount);

  return {
    thresholdBps: bigIntToSafeNumber(thresholdBps, 'thresholdBps'),
    thresholdPct: bpsToPctNumber(thresholdBps),
    breached,
    maxEventsStrictlyBelow: bigIntToSafeNumber(maxStrictlyBelow, 'maxEventsStrictlyBelow'),
    breachAtEvents: bigIntToSafeNumber(breachAtCount, 'breachAtEvents'),
    headroomRemaining: bigIntToSafeNumber(headroomRemaining, 'headroomRemaining'),
    eventsToBreach: bigIntToSafeNumber(eventsToBreach, 'eventsToBreach'),
  };
}

/**
 * Main handler for calculate_vamp_chargeback_risk.
 */
export function calculateVampChargebackRisk(args = {}) {
  if (!args || typeof args !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Arguments must be an object.');
  }

  const totalTx = assertNonNegativeSafeInt(args.monthlySettledTransactions, 'monthlySettledTransactions', {
    min: 1,
    max: 1_000_000_000,
  });
  const tc40Count = assertNonNegativeSafeInt(args.monthlyTc40FraudCount ?? 0, 'monthlyTc40FraudCount', {
    min: 0,
    max: 1_000_000_000,
  });
  const tc15DisputeCount = assertNonNegativeSafeInt(args.monthlyTc15DisputeCount, 'monthlyTc15DisputeCount', {
    min: 0,
    max: 1_000_000_000,
  });

  const visaTx =
    args.visaSettledTransactions !== undefined
      ? assertNonNegativeSafeInt(args.visaSettledTransactions, 'visaSettledTransactions', {
          min: 1,
          max: 1_000_000_000,
        })
      : totalTx;
  const mcTx =
    args.mastercardSettledTransactions !== undefined
      ? assertNonNegativeSafeInt(args.mastercardSettledTransactions, 'mastercardSettledTransactions', {
          min: 1,
          max: 1_000_000_000,
        })
      : totalTx;

  const vampMinMonthlyCount = assertNonNegativeSafeInt(
    args.vampMinMonthlyCount ?? 1500,
    'vampMinMonthlyCount',
    { min: 1, max: 1_000_000 },
  );

  const currency = normalizeCurrency(args.currency ?? 'USD', 'currency');

  const disputeFeeCents = parseMoneyToCents(args.disputeFeeUsd ?? 15, 'disputeFeeUsd', {
    allowNegative: false,
    allowZero: true,
  });

  let disputedGmvCents;
  let aovCents = null;
  if (args.disputedGmvUsd !== undefined && args.disputedGmvUsd !== null) {
    disputedGmvCents = parseMoneyToCents(args.disputedGmvUsd, 'disputedGmvUsd', {
      allowNegative: false,
      allowZero: tc15DisputeCount === 0,
    });
    if (args.averageOrderValueUsd !== undefined && args.averageOrderValueUsd !== null) {
      aovCents = parseMoneyToCents(args.averageOrderValueUsd, 'averageOrderValueUsd', {
        allowNegative: false,
        allowZero: false,
      });
    }
  } else if (args.averageOrderValueUsd !== undefined && args.averageOrderValueUsd !== null) {
    aovCents = parseMoneyToCents(args.averageOrderValueUsd, 'averageOrderValueUsd', {
      allowNegative: false,
      allowZero: tc15DisputeCount === 0,
    });
    disputedGmvCents = BigInt(tc15DisputeCount) * aovCents;
  } else if (tc15DisputeCount === 0) {
    disputedGmvCents = 0n;
  } else {
    throw new DomainError(
      'MISSING_ORDER_VALUE',
      'Provide either "averageOrderValueUsd" or "disputedGmvUsd" to compute exact monthly direct loss.',
    );
  }

  let lostCogsCents = 0n;
  if (args.averageCogsPerOrderUsd !== undefined && args.averageCogsPerOrderUsd !== null) {
    const avgCogsCents = parseMoneyToCents(args.averageCogsPerOrderUsd, 'averageCogsPerOrderUsd', {
      allowNegative: false,
      allowZero: true,
    });
    lostCogsCents = BigInt(tc15DisputeCount) * avgCogsCents;
  } else if (args.cogsPct !== undefined && args.cogsPct !== null) {
    const cogsRateScaled = parsePctToRateScaled(args.cogsPct, 'cogsPct', {
      minScaled: 0n,
      maxScaled: 1_000_000n,
    });
    lostCogsCents = applyRateToCents(disputedGmvCents, cogsRateScaled);
  }

  // Exact BigInt counts & ratios
  const totalTxBi = BigInt(totalTx);
  const visaTxBi = BigInt(visaTx);
  const mcTxBi = BigInt(mcTx);
  const tc40Bi = BigInt(tc40Count);
  const tc15Bi = BigInt(tc15DisputeCount);
  const vampCombinedBi = tc40Bi + tc15Bi;
  const vampMinCountBi = BigInt(vampMinMonthlyCount);

  // 1. Visa VAMP (combined TC40 + TC15)
  const vampRatioBps = ratioToBps(vampCombinedBi, visaTxBi);
  const vampRatioPct = ratioToPctNumber(vampCombinedBi, visaTxBi, 4);
  const vampMeetsMinCount = vampCombinedBi >= vampMinCountBi;

  const vampStandardHeadroom = computeThresholdHeadroom(vampCombinedBi, visaTxBi, VAMP_STANDARD_BPS);
  const vampExcessiveHeadroom = computeThresholdHeadroom(vampCombinedBi, visaTxBi, VAMP_EXCESSIVE_BPS);
  const vampSevereHeadroom = computeThresholdHeadroom(vampCombinedBi, visaTxBi, VAMP_SEVERE_EXCESSIVE_BPS);

  let vampRatioTier = 'below_standard';
  if (vampSevereHeadroom.breached) vampRatioTier = 'severe_excessive_2_2pct';
  else if (vampExcessiveHeadroom.breached) vampRatioTier = 'excessive_1_5pct';
  else if (vampStandardHeadroom.breached) vampRatioTier = 'above_standard_0_9pct';

  let vampEnforcementStatus = 'compliant';
  if (vampSevereHeadroom.breached && vampMeetsMinCount) {
    vampEnforcementStatus = 'severe_excessive_2_2pct_enforcement';
  } else if (vampExcessiveHeadroom.breached && vampMeetsMinCount) {
    vampEnforcementStatus = 'excessive_1_5pct_enforcement';
  } else if (vampStandardHeadroom.breached && vampMeetsMinCount) {
    vampEnforcementStatus = 'above_standard_0_9pct_watch';
  } else if (vampStandardHeadroom.breached && !vampMeetsMinCount) {
    vampEnforcementStatus = 'ratio_breached_below_min_count';
  }

  const nextVampTier = !vampStandardHeadroom.breached
    ? { tier: 'standard_0_9pct', ...vampStandardHeadroom }
    : !vampExcessiveHeadroom.breached
      ? { tier: 'excessive_1_5pct', ...vampExcessiveHeadroom }
      : !vampSevereHeadroom.breached
        ? { tier: 'severe_excessive_2_2pct', ...vampSevereHeadroom }
        : { tier: 'severe_excessive_2_2pct_already_breached', ...vampSevereHeadroom };

  const vampCountHeadroomToMin = vampMeetsMinCount
    ? 0n
    : maxBigInt(0n, vampMinCountBi - 1n - vampCombinedBi);

  // 2. Mastercard Excessive Chargeback Program (ECP)
  const mcRatioBps = ratioToBps(tc15Bi, mcTxBi);
  const mcRatioPct = ratioToPctNumber(tc15Bi, mcTxBi, 4);
  const mcEcmRatioHeadroom = computeThresholdHeadroom(tc15Bi, mcTxBi, MC_ECM_BPS);
  const mcHecmRatioHeadroom = computeThresholdHeadroom(tc15Bi, mcTxBi, MC_HECM_BPS);
  const mcMeetsMin100 = tc15Bi >= MC_ECM_MIN_COUNT;
  const mcMeetsMin300 = tc15Bi >= MC_HECM_MIN_COUNT;

  let mcStatus = 'compliant';
  if (mcHecmRatioHeadroom.breached && mcMeetsMin300) {
    mcStatus = 'hecm_breach';
  } else if (mcEcmRatioHeadroom.breached && mcMeetsMin100) {
    mcStatus = 'ecm_breach';
  } else if (mcEcmRatioHeadroom.breached && !mcMeetsMin100) {
    mcStatus = 'ratio_breached_below_min_count';
  }

  const mcCountHeadroomTo100 = mcMeetsMin100 ? 0n : maxBigInt(0n, MC_ECM_MIN_COUNT - 1n - tc15Bi);

  // 3. Stripe / Shopify Payments Alert Bands (0.75% early warning / 1.0% high risk)
  const disputeRatioBps = ratioToBps(tc15Bi, totalTxBi);
  const disputeRatioPct = ratioToPctNumber(tc15Bi, totalTxBi, 4);
  const earlyWarningHeadroom = computeThresholdHeadroom(tc15Bi, totalTxBi, PROCESSOR_EARLY_WARNING_BPS);
  const highRiskHeadroom = computeThresholdHeadroom(tc15Bi, totalTxBi, PROCESSOR_HIGH_RISK_BPS);

  let processorAlertBand = 'healthy';
  if (highRiskHeadroom.breached) processorAlertBand = 'high_risk';
  else if (earlyWarningHeadroom.breached) processorAlertBand = 'early_warning';

  const nextProcessorBand = !earlyWarningHeadroom.breached
    ? { band: 'early_warning_0_75pct', ...earlyWarningHeadroom }
    : !highRiskHeadroom.breached
      ? { band: 'high_risk_1_00pct', ...highRiskHeadroom }
      : { band: 'high_risk_1_00pct_already_breached', ...highRiskHeadroom };

  // 4. Exact Monthly Direct Loss (BigInt integer cents)
  const totalDisputeFeesCents = tc15Bi * disputeFeeCents;
  const monthlyDirectLossCents = disputedGmvCents + totalDisputeFeesCents + lostCogsCents;
  const annualizedDirectLossCents = monthlyDirectLossCents * 12n;

  // Overall risk severity
  let overallRiskTier = 'low';
  if (
    vampEnforcementStatus === 'severe_excessive_2_2pct_enforcement' ||
    vampEnforcementStatus === 'excessive_1_5pct_enforcement' ||
    mcStatus === 'ecm_breach' ||
    mcStatus === 'hecm_breach'
  ) {
    overallRiskTier = 'critical';
  } else if (
    processorAlertBand === 'high_risk' ||
    vampEnforcementStatus === 'above_standard_0_9pct_watch' ||
    vampRatioTier === 'excessive_1_5pct' ||
    vampRatioTier === 'severe_excessive_2_2pct'
  ) {
    overallRiskTier = 'high';
  } else if (
    processorAlertBand === 'early_warning' ||
    vampEnforcementStatus === 'ratio_breached_below_min_count' ||
    mcStatus === 'ratio_breached_below_min_count'
  ) {
    overallRiskTier = 'elevated';
  }

  const remediationActions = [];
  if (vampRatioTier !== 'below_standard') {
    remediationActions.push(
      `Reduce combined TC40 + TC15 volume (${tc40Count} TC40 + ${tc15DisputeCount} TC15 = ${tc40Count + tc15DisputeCount}): deploy Verifi RDR / Order Insight & Visa CE 3.0 to deflect disputes before TC15 escalation and add 3DS2 step-up on high-risk checkouts to curb TC40 fraud alerts.`,
    );
  }
  if (mcStatus === 'ecm_breach' || mcStatus === 'hecm_breach') {
    remediationActions.push(
      'Mastercard ECP threshold breached (>= 1.50% and >= 100 monthly disputes): enable Ethoca Alerts immediately and review top reason codes with your acquirer.',
    );
  }
  if (processorAlertBand === 'high_risk') {
    remediationActions.push(
      'Stripe/Shopify Payments high-risk band (>= 1.00%): expect rolling reserve or monitoring review — tighten billing descriptor clarity, shipping speed, and pre-dispute refunds.',
    );
  } else if (processorAlertBand === 'early_warning') {
    remediationActions.push(
      `Stripe/Shopify early warning (>= 0.75%): only ${highRiskHeadroom.headroomRemaining} dispute(s) of headroom remain before reaching 1.00% high-risk territory.`,
    );
  }
  if (remediationActions.length === 0) {
    remediationActions.push(
      `All network & processor ratios are within healthy bounds (${earlyWarningHeadroom.headroomRemaining} disputes of headroom below 0.75% processor early warning).`,
    );
  }

  const structured = {
    currency,
    overallRiskTier,
    inputs: {
      monthlySettledTransactions: totalTx,
      visaSettledTransactions: visaTx,
      mastercardSettledTransactions: mcTx,
      monthlyTc40FraudCount: tc40Count,
      monthlyTc15DisputeCount: tc15DisputeCount,
      vampMinMonthlyCount,
      disputeFeeCents: bigIntToSafeNumber(disputeFeeCents, 'disputeFeeCents'),
      ...(aovCents !== null ? { averageOrderValueCents: bigIntToSafeNumber(aovCents, 'averageOrderValueCents') } : {}),
    },
    visaVamp: {
      combinedEventCount: bigIntToSafeNumber(vampCombinedBi, 'combinedEventCount'),
      tc40FraudCount: tc40Count,
      tc15DisputeCount,
      ratioBps: bigIntToSafeNumber(vampRatioBps, 'vampRatioBps'),
      ratioPct: vampRatioPct,
      meetsMinMonthlyCount: vampMeetsMinCount,
      minMonthlyCountThreshold: vampMinMonthlyCount,
      countHeadroomBelowMinCount: bigIntToSafeNumber(vampCountHeadroomToMin, 'vampCountHeadroomToMin'),
      ratioTier: vampRatioTier,
      enforcementStatus: vampEnforcementStatus,
      thresholds: {
        standard0_9pct: vampStandardHeadroom,
        excessive1_5pct: vampExcessiveHeadroom,
        severeExcessive2_2pct: vampSevereHeadroom,
      },
      nextTierHeadroom: nextVampTier,
    },
    mastercardEcp: {
      disputeCount: tc15DisputeCount,
      ratioBps: bigIntToSafeNumber(mcRatioBps, 'mcRatioBps'),
      ratioPct: mcRatioPct,
      meetsMinDisputeCount100: mcMeetsMin100,
      countHeadroomBelow100: bigIntToSafeNumber(mcCountHeadroomTo100, 'mcCountHeadroomTo100'),
      status: mcStatus,
      thresholds: {
        ecm1_5pct: mcEcmRatioHeadroom,
        hecm3_0pct: mcHecmRatioHeadroom,
      },
    },
    processorAlertBands: {
      disputeRatioBps: bigIntToSafeNumber(disputeRatioBps, 'disputeRatioBps'),
      disputeRatioPct,
      status: processorAlertBand,
      thresholds: {
        earlyWarning0_75pct: earlyWarningHeadroom,
        highRisk1_00pct: highRiskHeadroom,
      },
      nextBandHeadroom: nextProcessorBand,
    },
    monthlyDirectLoss: {
      disputedGmvCents: bigIntToSafeNumber(disputedGmvCents, 'disputedGmvCents'),
      disputedGmvUsd: centsToUsd(disputedGmvCents),
      totalDisputeFeesCents: bigIntToSafeNumber(totalDisputeFeesCents, 'totalDisputeFeesCents'),
      totalDisputeFeesUsd: centsToUsd(totalDisputeFeesCents),
      lostCogsCents: bigIntToSafeNumber(lostCogsCents, 'lostCogsCents'),
      lostCogsUsd: centsToUsd(lostCogsCents),
      totalMonthlyDirectLossCents: bigIntToSafeNumber(monthlyDirectLossCents, 'monthlyDirectLossCents'),
      totalMonthlyDirectLossUsd: centsToUsd(monthlyDirectLossCents),
      annualizedDirectLossCents: bigIntToSafeNumber(annualizedDirectLossCents, 'annualizedDirectLossCents'),
      annualizedDirectLossUsd: centsToUsd(annualizedDirectLossCents),
    },
    remediationActions,
  };

  const summaryText = [
    `VAMP & Chargeback Risk Assessment — Overall Risk: ${overallRiskTier.toUpperCase()}`,
    `Visa VAMP: ${vampCombinedBi.toString()}/${visaTx} = ${formatBpsAsPct(vampRatioBps)} (${vampRatioBps.toString()} bps) | Status: ${vampEnforcementStatus} | Next tier headroom: ${nextVampTier.headroomRemaining} events`,
    `Mastercard ECP: ${tc15DisputeCount}/${mcTx} = ${formatBpsAsPct(mcRatioBps)} (${mcRatioBps.toString()} bps) | Min 100 met: ${mcMeetsMin100} | Status: ${mcStatus}`,
    `Stripe/Shopify Band: ${tc15DisputeCount}/${totalTx} = ${formatBpsAsPct(disputeRatioBps)} (${disputeRatioBps.toString()} bps) | Status: ${processorAlertBand} | Next band headroom: ${nextProcessorBand.headroomRemaining} disputes`,
    `Monthly Direct Loss: ${formatUsd(monthlyDirectLossCents, currency)} (Disputed GMV ${formatUsd(disputedGmvCents, currency)} + Fees ${formatUsd(totalDisputeFeesCents, currency)} + Lost COGS ${formatUsd(lostCogsCents, currency)}) | Annualized: ${formatUsd(annualizedDirectLossCents, currency)}`,
    '',
    'Recommended Actions:',
    ...remediationActions.map((a) => `- ${a}`),
  ].join('\n');

  return { summaryText, structured };
}
