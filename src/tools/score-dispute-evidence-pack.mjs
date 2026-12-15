/**
 * Tool 1: score_dispute_evidence_pack
 * Deterministic representment evidence completeness scorer (0-100, grade A-F,
 * win-likelihood tier, Visa Compelling Evidence 3.0 readiness, and itemized missing proofs).
 */

import {
  DomainError,
  assertString,
  clampScore,
  scoreToGrade,
} from '../lib/common.mjs';
import {
  assertNonNegativeSafeInt,
  bigIntToSafeNumber,
  centsToUsd,
  formatUsd,
  parseMoneyToCents,
} from '../lib/money.mjs';
import { resolveReasonCodeEntry } from './lookup-reason-code-playbook.mjs';

export const SUPPORTED_NETWORKS = Object.freeze([
  'visa',
  'mastercard',
  'amex',
  'discover',
  'stripe',
  'shopify_payments',
]);

export const EVIDENCE_DISPUTE_CATEGORIES = Object.freeze([
  'fraudulent',
  'product_not_received',
  'product_unacceptable',
  'subscription_canceled',
  'duplicate',
  'credit_not_processed',
  'general',
]);

export const ORDER_TYPES = Object.freeze(['physical', 'digital', 'subscription', 'service']);

const HIGH_VALUE_SIGNATURE_THRESHOLD_CENTS = 25_000n; // $250.00

const SIGNAL_CATALOG = Object.freeze({
  threeDsAuthenticated: {
    label: 'EMV 3D Secure (3DS2 / SafeKey / Identity Check) authentication',
    action: 'Attach 3DS authentication record (ECI, CAVV/AAV, DS Transaction ID) to assert liability shift.',
  },
  ce3HistoricalLink: {
    label: 'Visa CE 3.0 / prior undisputed settled orders (2+ in 120-365 days)',
    action: 'Attach 2+ prior undisputed settled orders (120-365 days old) on the same payment credential with >=2 matching elements (incl. IP or device ID).',
  },
  priorUndisputedOrders: {
    label: 'Prior undisputed settled order history',
    action: 'Include prior undisputed settled order IDs, dates, and matching customer identifiers.',
  },
  ipAddressMatch: {
    label: 'Checkout IP address matches billing geo / account history',
    action: 'Export checkout IP address, ASN/geolocation match, and historical login IP correlation.',
  },
  deviceFingerprintMatch: {
    label: 'Device ID / fingerprint matches cardholder account history',
    action: 'Include device fingerprint / session ID linking the disputed order to prior legitimate sessions.',
  },
  avsMatch: {
    label: 'AVS (Address Verification Service) match',
    action: 'Attach payment gateway authorization log showing full AVS match (code Y/M).',
  },
  cvvMatch: {
    label: 'CVV / CVC security code match',
    action: 'Include gateway CVV/CVC match confirmation from transaction authorization record.',
  },
  billingShippingMatch: {
    label: 'Billing and shipping addresses match',
    action: 'Show side-by-side billing and shipping address match on the order invoice.',
  },
  carrierTrackingDelivered: {
    label: 'Carrier tracking showing confirmed Delivered status',
    action: 'Capture a static PDF screenshot of official carrier POD showing delivered timestamp and destination address.',
  },
  deliveryGpsPhoto: {
    label: 'Carrier GPS coordinates or doorstep photo proof of delivery',
    action: 'Download carrier photo POD or GPS delivery scan coordinates from carrier portal.',
  },
  signatureConfirmation: {
    label: 'Recipient signature confirmation on delivery',
    action: 'Include signed carrier proof-of-delivery receipt (strongly decisive on orders >= $250).',
  },
  serviceOrDigitalUsageLogs: {
    label: 'Post-purchase digital access, login, download, or service usage logs',
    action: 'Export timestamped server logs showing account login, IP, download, or product/service usage after order placement.',
  },
  customerCommunications: {
    label: 'Customer email / chat / support communications transcript',
    action: 'Attach chronological support emails, order/delivery notifications, or proof buyer never contacted support.',
  },
  refundPolicyAccepted: {
    label: 'Pre-checkout refund/return policy disclosure & clickwrap acceptance',
    action: 'Provide screenshot of checkout policy disclosure plus timestamped acceptance log.',
  },
  cancellationPolicyDisclosed: {
    label: 'Conspicuous recurring billing & cancellation policy acceptance',
    action: 'Provide checkout capture of recurring billing cadence, renewal notices, and cancellation cutoff acceptance.',
  },
  productDescriptionMatch: {
    label: 'Product listing description, specs & fulfilled SKU match proof',
    action: 'Attach product page screenshots, item specifications, and warehouse pick/pack verification matching the shipped SKU.',
  },
  duplicateDistinctOrderProof: {
    label: 'Side-by-side proof of two distinct legitimate orders',
    action: 'Present a 2-column table showing separate order IDs, timestamps, authorization codes, SKUs, and separate fulfillment records.',
  },
  refundOrCreditProof: {
    label: 'Refund settlement receipt (ARN) or policy ineligibility / non-return proof',
    action: 'Attach processor refund ARN/date/amount OR warehouse audit confirming no eligible return was received.',
  },
});

function buildCategoryWeights(category, orderType, highValuePhysical) {
  const isPhysical = orderType === 'physical';

  switch (category) {
    case 'fraudulent':
      if (isPhysical) {
        return [
          { key: 'threeDsAuthenticated', weight: 18 },
          { key: 'ce3HistoricalLink', weight: 22 },
          { key: 'ipAddressMatch', weight: 12 },
          { key: 'deviceFingerprintMatch', weight: 12 },
          { key: 'carrierTrackingDelivered', weight: highValuePhysical ? 8 : 10 },
          { key: 'signatureConfirmation', weight: highValuePhysical ? 10 : 6 },
          { key: 'deliveryGpsPhoto', weight: 4 },
          { key: 'avsMatch', weight: 5 },
          { key: 'cvvMatch', weight: 3 },
          { key: 'billingShippingMatch', weight: highValuePhysical ? 4 : 6 },
          { key: 'customerCommunications', weight: 2 },
        ].filter((w) => w.weight > 0);
      }
      return [
        { key: 'threeDsAuthenticated', weight: 18 },
        { key: 'ce3HistoricalLink', weight: 22 },
        { key: 'serviceOrDigitalUsageLogs', weight: 18 },
        { key: 'ipAddressMatch', weight: 12 },
        { key: 'deviceFingerprintMatch', weight: 12 },
        { key: 'avsMatch', weight: 6 },
        { key: 'cvvMatch', weight: 6 },
        { key: 'customerCommunications', weight: 6 },
      ];

    case 'product_not_received':
      if (isPhysical) {
        return [
          { key: 'carrierTrackingDelivered', weight: 30 },
          { key: 'signatureConfirmation', weight: highValuePhysical ? 24 : 18 },
          { key: 'deliveryGpsPhoto', weight: highValuePhysical ? 12 : 16 },
          { key: 'billingShippingMatch', weight: 10 },
          { key: 'customerCommunications', weight: 10 },
          { key: 'avsMatch', weight: 4 },
          { key: 'refundPolicyAccepted', weight: highValuePhysical ? 5 : 6 },
          { key: 'ipAddressMatch', weight: highValuePhysical ? 5 : 6 },
        ];
      }
      return [
        { key: 'serviceOrDigitalUsageLogs', weight: 40 },
        { key: 'ipAddressMatch', weight: 15 },
        { key: 'deviceFingerprintMatch', weight: 15 },
        { key: 'customerCommunications', weight: 14 },
        { key: 'refundPolicyAccepted', weight: 8 },
        { key: 'avsMatch', weight: 8 },
      ];

    case 'product_unacceptable':
      return [
        { key: 'productDescriptionMatch', weight: 28 },
        { key: 'refundPolicyAccepted', weight: 22 },
        { key: 'customerCommunications', weight: 22 },
        { key: isPhysical ? 'carrierTrackingDelivered' : 'serviceOrDigitalUsageLogs', weight: 14 },
        { key: isPhysical ? 'deliveryGpsPhoto' : 'ipAddressMatch', weight: 8 },
        { key: isPhysical ? 'signatureConfirmation' : 'deviceFingerprintMatch', weight: 6 },
      ];

    case 'subscription_canceled':
      return [
        { key: 'cancellationPolicyDisclosed', weight: 32 },
        { key: 'serviceOrDigitalUsageLogs', weight: 24 },
        { key: 'customerCommunications', weight: 18 },
        { key: 'refundPolicyAccepted', weight: 14 },
        { key: 'priorUndisputedOrders', weight: 12 },
      ];

    case 'duplicate':
      return [
        { key: 'duplicateDistinctOrderProof', weight: 42 },
        { key: isPhysical ? 'carrierTrackingDelivered' : 'serviceOrDigitalUsageLogs', weight: 24 },
        { key: 'customerCommunications', weight: 14 },
        { key: 'avsMatch', weight: 6 },
        { key: 'cvvMatch', weight: 6 },
        { key: 'refundPolicyAccepted', weight: 8 },
      ];

    case 'credit_not_processed':
      return [
        { key: 'refundOrCreditProof', weight: 36 },
        { key: 'refundPolicyAccepted', weight: 26 },
        { key: 'customerCommunications', weight: 20 },
        { key: isPhysical ? 'carrierTrackingDelivered' : 'serviceOrDigitalUsageLogs', weight: 10 },
        { key: 'productDescriptionMatch', weight: 8 },
      ];

    case 'general':
    default:
      return [
        { key: isPhysical ? 'carrierTrackingDelivered' : 'serviceOrDigitalUsageLogs', weight: 22 },
        { key: 'customerCommunications', weight: 16 },
        { key: 'refundPolicyAccepted', weight: 14 },
        { key: 'ipAddressMatch', weight: 10 },
        { key: 'deviceFingerprintMatch', weight: 10 },
        { key: 'avsMatch', weight: 8 },
        { key: 'cvvMatch', weight: 6 },
        { key: 'billingShippingMatch', weight: 6 },
        { key: 'priorUndisputedOrders', weight: 8 },
      ];
  }
}

function weightToImpact(weight) {
  if (weight >= 20) return 'critical';
  if (weight >= 12) return 'high';
  return 'medium';
}

function evaluateVisaCe3({ network, disputeCategory, resolvedCode, evidence }) {
  const networkEligible =
    network === 'visa' || network === 'stripe' || network === 'shopify_payments';
  const codeEligible =
    disputeCategory === 'fraudulent' &&
    (!resolvedCode || resolvedCode === '10.4' || resolvedCode === 'fraudulent');

  if (!networkEligible || !codeEligible) {
    return {
      applicable: false,
      status: 'not_applicable',
      ready: false,
      priorUndisputedOrdersCount: evidence.priorUndisputedOrdersCount,
      effectiveMatchingElementsCount: 0,
      hasIpOrDeviceMatch: false,
      checklist: {
        visa104Eligible: false,
        twoPriorUndisputedOrders: false,
        within120To365DaysWindow: false,
        twoMatchingCoreElements: false,
        atLeastOneIpOrDeviceMatch: false,
      },
      summary: 'Visa CE 3.0 applies exclusively to Visa 10.4 card-absent fraud disputes.',
    };
  }

  const twoPriorOrders = evidence.priorUndisputedOrdersCount >= 2;
  const inWindow = twoPriorOrders && evidence.priorOrdersWithin120To365Days;
  const hasIpOrDeviceMatch = evidence.ipAddressMatch || evidence.deviceFingerprintMatch;

  // Derive inferred matching core elements from explicit count and boolean signals
  const inferredElements =
    (evidence.ipAddressMatch ? 1 : 0) +
    (evidence.deviceFingerprintMatch ? 1 : 0) +
    (evidence.billingShippingMatch ? 1 : 0);
  const effectiveMatchingElementsCount = Math.min(
    4,
    Math.max(evidence.ce3MatchingElementsCount, inferredElements),
  );
  const twoMatchingElements = effectiveMatchingElementsCount >= 2;

  const ready = twoPriorOrders && inWindow && twoMatchingElements && hasIpOrDeviceMatch;
  const partial = !ready && (twoPriorOrders || (evidence.priorUndisputedOrdersCount >= 1 && hasIpOrDeviceMatch));

  const status = ready ? 'ready' : partial ? 'partial' : 'not_ready';
  const missingReasons = [];
  if (!twoPriorOrders) missingReasons.push('need >= 2 prior undisputed settled orders on same card');
  if (!inWindow) missingReasons.push('prior orders must be aged 120-365 days before dispute date');
  if (!twoMatchingElements) missingReasons.push('need >= 2 matching core elements across historical + disputed orders');
  if (!hasIpOrDeviceMatch) missingReasons.push('at least 1 matching core element must be IP address or device ID');

  return {
    applicable: true,
    status,
    ready,
    priorUndisputedOrdersCount: evidence.priorUndisputedOrdersCount,
    effectiveMatchingElementsCount,
    hasIpOrDeviceMatch,
    checklist: {
      visa104Eligible: true,
      twoPriorUndisputedOrders: twoPriorOrders,
      within120To365DaysWindow: inWindow,
      twoMatchingCoreElements: twoMatchingElements,
      atLeastOneIpOrDeviceMatch: hasIpOrDeviceMatch,
    },
    summary: ready
      ? 'Visa CE 3.0 READY: qualifies for Visa 10.4 compelling-evidence liability shift.'
      : `Visa CE 3.0 ${status.toUpperCase()}: ${missingReasons.join('; ')}.`,
  };
}

function classifyWinLikelihood(score, { ce3Ready, threeDsShift }) {
  if (ce3Ready || threeDsShift) {
    if (score >= 70) {
      return { tier: 'very_high', range: '80-95%' };
    }
    return { tier: 'high', range: '65-80%' };
  }
  if (score >= 85) return { tier: 'high', range: '65-82%' };
  if (score >= 65) return { tier: 'moderate', range: '40-64%' };
  if (score >= 45) return { tier: 'low', range: '18-39%' };
  return { tier: 'very_low', range: '< 18%' };
}

/**
 * Main handler for score_dispute_evidence_pack.
 */
export function scoreDisputeEvidencePack(args = {}) {
  if (!args || typeof args !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Arguments must be an object.');
  }

  const network = assertString(args.network ?? 'visa', 'network', { required: true, maxLength: 40 }).toLowerCase();
  if (!SUPPORTED_NETWORKS.includes(network)) {
    throw new DomainError(
      'INVALID_NETWORK',
      `Unsupported network "${args.network}". Supported: ${SUPPORTED_NETWORKS.join(', ')}.`,
    );
  }

  const disputeCategory = assertString(args.disputeCategory, 'disputeCategory', {
    required: true,
    maxLength: 64,
  }).toLowerCase();
  if (!EVIDENCE_DISPUTE_CATEGORIES.includes(disputeCategory)) {
    throw new DomainError(
      'INVALID_DISPUTE_CATEGORY',
      `Unsupported disputeCategory "${args.disputeCategory}". Supported: ${EVIDENCE_DISPUTE_CATEGORIES.join(', ')}.`,
    );
  }

  const orderType = assertString(args.orderType ?? 'physical', 'orderType', {
    required: true,
    maxLength: 32,
  }).toLowerCase();
  if (!ORDER_TYPES.includes(orderType)) {
    throw new DomainError(
      'INVALID_ORDER_TYPE',
      `Unsupported orderType "${args.orderType}". Supported: ${ORDER_TYPES.join(', ')}.`,
    );
  }

  let resolvedCode = null;
  if (args.reasonCode !== undefined && args.reasonCode !== null && String(args.reasonCode).trim() !== '') {
    const entry = resolveReasonCodeEntry(String(args.reasonCode), {
      network: network === 'discover' ? undefined : network,
      throwIfUnknown: true,
    });
    resolvedCode = entry.code;
  }

  let orderAmountCents = null;
  if (args.orderAmountUsd !== undefined && args.orderAmountUsd !== null) {
    orderAmountCents = parseMoneyToCents(args.orderAmountUsd, 'orderAmountUsd', {
      allowNegative: false,
      allowZero: false,
    });
  }

  if (!args.evidence || typeof args.evidence !== 'object' || Array.isArray(args.evidence)) {
    throw new DomainError(
      'MISSING_EVIDENCE_OBJECT',
      'Field "evidence" must be an object containing boolean/numeric evidence signals.',
    );
  }

  const rawEv = args.evidence;
  const evidence = {
    avsMatch: Boolean(rawEv.avsMatch),
    cvvMatch: Boolean(rawEv.cvvMatch),
    threeDsAuthenticated: Boolean(rawEv.threeDsAuthenticated),
    carrierTrackingDelivered: Boolean(rawEv.carrierTrackingDelivered),
    deliveryGpsPhoto: Boolean(rawEv.deliveryGpsPhoto),
    signatureConfirmation: Boolean(rawEv.signatureConfirmation),
    billingShippingMatch: Boolean(rawEv.billingShippingMatch),
    ipAddressMatch: Boolean(rawEv.ipAddressMatch),
    deviceFingerprintMatch: Boolean(rawEv.deviceFingerprintMatch),
    priorUndisputedOrdersCount:
      rawEv.priorUndisputedOrdersCount !== undefined
        ? assertNonNegativeSafeInt(rawEv.priorUndisputedOrdersCount, 'evidence.priorUndisputedOrdersCount', {
            min: 0,
            max: 100_000,
          })
        : 0,
    priorOrdersWithin120To365Days: Boolean(rawEv.priorOrdersWithin120To365Days),
    ce3MatchingElementsCount:
      rawEv.ce3MatchingElementsCount !== undefined
        ? assertNonNegativeSafeInt(rawEv.ce3MatchingElementsCount, 'evidence.ce3MatchingElementsCount', {
            min: 0,
            max: 4,
          })
        : 0,
    customerCommunications: Boolean(rawEv.customerCommunications),
    refundPolicyAccepted: Boolean(rawEv.refundPolicyAccepted),
    cancellationPolicyDisclosed: Boolean(rawEv.cancellationPolicyDisclosed),
    productDescriptionMatch: Boolean(rawEv.productDescriptionMatch),
    serviceOrDigitalUsageLogs: Boolean(rawEv.serviceOrDigitalUsageLogs),
    duplicateDistinctOrderProof: Boolean(rawEv.duplicateDistinctOrderProof),
    refundOrCreditProof: Boolean(rawEv.refundOrCreditProof),
  };

  const highValuePhysical =
    orderType === 'physical' &&
    orderAmountCents !== null &&
    orderAmountCents >= HIGH_VALUE_SIGNATURE_THRESHOLD_CENTS;

  const visaCe3Readiness = evaluateVisaCe3({
    network,
    disputeCategory,
    resolvedCode,
    evidence,
  });

  const weightSpecs = buildCategoryWeights(disputeCategory, orderType, highValuePhysical);
  const totalPossiblePoints = weightSpecs.reduce((sum, item) => sum + item.weight, 0);

  let rawEarnedPoints = 0;
  const providedProofs = [];
  const missingHighImpactProofs = [];

  for (const spec of weightSpecs) {
    let earnedFraction = 0;
    let partialNote = null;

    if (spec.key === 'ce3HistoricalLink') {
      if (visaCe3Readiness.ready) {
        earnedFraction = 1;
      } else if (evidence.priorUndisputedOrdersCount >= 2) {
        earnedFraction = 0.6;
        partialNote = '2+ prior orders supplied, but missing CE 3.0 120-365d window or IP/device element match.';
      } else if (evidence.priorUndisputedOrdersCount === 1) {
        earnedFraction = 0.35;
        partialNote = '1 prior undisputed order supplied (Visa CE 3.0 requires >= 2).';
      }
    } else if (spec.key === 'priorUndisputedOrders') {
      if (evidence.priorUndisputedOrdersCount >= 2) earnedFraction = 1;
      else if (evidence.priorUndisputedOrdersCount === 1) {
        earnedFraction = 0.6;
        partialNote = '1 prior undisputed order provided.';
      }
    } else {
      earnedFraction = evidence[spec.key] ? 1 : 0;
    }

    const earnedPoints = Math.round(spec.weight * earnedFraction);
    rawEarnedPoints += earnedPoints;
    const meta = SIGNAL_CATALOG[spec.key];

    if (earnedPoints > 0) {
      providedProofs.push({
        signal: spec.key,
        label: meta.label,
        earnedPoints,
        maxPoints: spec.weight,
        ...(partialNote ? { note: partialNote } : {}),
      });
    }

    if (earnedFraction < 1) {
      const missingPoints = spec.weight - earnedPoints;
      missingHighImpactProofs.push({
        signal: spec.key,
        label: meta.label,
        missingPoints,
        weightPoints: spec.weight,
        impact: weightToImpact(spec.weight),
        action: meta.action,
      });
    }
  }

  // Normalize to 0-100 scale cleanly
  let score = totalPossiblePoints > 0 ? clampScore((rawEarnedPoints / totalPossiblePoints) * 100) : 0;

  // Deterministic domain caps & boosts for decisive network rules
  let scoreCapApplied = null;
  if (disputeCategory === 'product_not_received' && orderType === 'physical' && !evidence.carrierTrackingDelivered) {
    if (score > 45) {
      score = 45;
      scoreCapApplied =
        'Capped at 45 because physical Product Not Received disputes almost always auto-lose without carrier Delivered proof.';
    }
  }
  if (disputeCategory === 'product_not_received' && orderType !== 'physical' && !evidence.serviceOrDigitalUsageLogs) {
    if (score > 45) {
      score = 45;
      scoreCapApplied =
        'Capped at 45 because digital/service Product Not Received disputes require post-purchase access or delivery logs.';
    }
  }
  if (disputeCategory === 'duplicate' && !evidence.duplicateDistinctOrderProof) {
    if (score > 45) {
      score = 45;
      scoreCapApplied =
        'Capped at 45 because Duplicate disputes require side-by-side proof of two distinct orders.';
    }
  }
  if (resolvedCode === '10.5' && !evidence.threeDsAuthenticated && !evidence.refundOrCreditProof) {
    if (score > 30) {
      score = 30;
      scoreCapApplied =
        'Capped at 30 because Visa 10.5 (VFMP) blocks standard compelling evidence unless EMV 3DS liability shift or prior refund exists.';
    }
  }

  // Boost when decisive liability-shift mechanism is fully satisfied
  const threeDsShift =
    disputeCategory === 'fraudulent' && evidence.threeDsAuthenticated && resolvedCode !== '10.5';
  if (visaCe3Readiness.ready && score < 88) {
    score = Math.min(100, Math.max(score, 88));
  } else if (threeDsShift && score < 85) {
    score = Math.min(100, Math.max(score, 85));
  }

  missingHighImpactProofs.sort((a, b) => b.missingPoints - a.missingPoints || a.signal.localeCompare(b.signal));
  providedProofs.sort((a, b) => b.earnedPoints - a.earnedPoints || a.signal.localeCompare(b.signal));

  const grade = scoreToGrade(score);
  const winLikelihood = classifyWinLikelihood(score, {
    ce3Ready: visaCe3Readiness.ready,
    threeDsShift,
  });

  const recommendations = [];
  if (visaCe3Readiness.ready) {
    recommendations.push('Submit Visa Compelling Evidence 3.0 package immediately to claim issuer liability shift.');
  } else if (visaCe3Readiness.applicable && visaCe3Readiness.status === 'partial') {
    recommendations.push(visaCe3Readiness.summary);
  }
  if (highValuePhysical && !evidence.signatureConfirmation) {
    recommendations.push(
      `High-value physical order (${formatUsd(orderAmountCents)} >= $250): obtain carrier signature POD if available.`,
    );
  }
  for (const missing of missingHighImpactProofs.slice(0, 3)) {
    recommendations.push(`[+${missing.missingPoints} pts] ${missing.action}`);
  }

  const structured = {
    network,
    disputeCategory,
    ...(resolvedCode ? { reasonCode: resolvedCode } : {}),
    orderType,
    ...(orderAmountCents !== null
      ? {
          orderAmountCents: bigIntToSafeNumber(orderAmountCents, 'orderAmountCents'),
          orderAmountUsd: centsToUsd(orderAmountCents),
        }
      : {}),
    score,
    grade,
    winLikelihoodTier: winLikelihood.tier,
    estimatedWinRatePctRange: winLikelihood.range,
    ...(scoreCapApplied ? { scoreCapApplied } : {}),
    visaCe3Readiness,
    providedProofs,
    missingHighImpactProofs,
    recommendations,
  };

  const missingLines =
    missingHighImpactProofs.length > 0
      ? missingHighImpactProofs
          .slice(0, 5)
          .map((m) => `- [${m.impact.toUpperCase()} / +${m.missingPoints} pts] ${m.label}`)
          .join('\n')
      : '- None (all weighted evidence signals provided)';

  const summaryText = [
    `Dispute Evidence Pack Score: ${score}/100 (Grade ${grade}) — Win Likelihood: ${winLikelihood.tier} (${winLikelihood.range})`,
    `Context: ${network.toUpperCase()} | Category: ${disputeCategory}${resolvedCode ? ` (${resolvedCode})` : ''} | Order Type: ${orderType}`,
    `Visa CE 3.0: ${visaCe3Readiness.status} — ${visaCe3Readiness.summary}`,
    ...(scoreCapApplied ? [`Rule Cap: ${scoreCapApplied}`] : []),
    '',
    `Provided Signals (${providedProofs.length}): ${providedProofs.map((p) => `${p.signal} (+${p.earnedPoints})`).join(', ') || 'none'}`,
    '',
    'Top Missing High-Impact Proofs:',
    missingLines,
  ].join('\n');

  return { summaryText, structured };
}
