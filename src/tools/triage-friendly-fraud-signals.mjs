/**
 * Tool 4: triage_friendly_fraud_signals
 * Weighted deterministic dispute classifier:
 *   likely_friendly_fraud | likely_true_fraud | merchant_error_fulfillment
 * with exact Visa Compelling Evidence 3.0 (120-365 day window + >=2 core elements incl. IP/device)
 * eligibility check and recommended action (ce3_deflect | fight_representment | accept_and_refund).
 */

import {
  DomainError,
  assertArrayCap,
  assertString,
  clampScore,
  parseIsoDateDays,
} from '../lib/common.mjs';
import { assertNonNegativeSafeInt } from '../lib/money.mjs';
import { resolveReasonCodeEntry } from './lookup-reason-code-playbook.mjs';

export const TRIAGE_NETWORKS = Object.freeze([
  'visa',
  'mastercard',
  'amex',
  'discover',
  'stripe',
  'shopify_payments',
]);

export const TRIAGE_DISPUTE_CATEGORIES = Object.freeze([
  'fraudulent',
  'product_not_received',
  'product_unacceptable',
  'subscription_canceled',
  'duplicate',
  'credit_not_processed',
]);

const CE3_MIN_AGE_DAYS = 120;
const CE3_MAX_AGE_DAYS = 365;

/**
 * Main handler for triage_friendly_fraud_signals.
 */
export function triageFriendlyFraudSignals(args = {}) {
  if (!args || typeof args !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Arguments must be an object.');
  }

  const network = assertString(args.network ?? 'visa', 'network', { required: true, maxLength: 40 }).toLowerCase();
  if (!TRIAGE_NETWORKS.includes(network)) {
    throw new DomainError(
      'INVALID_NETWORK',
      `Unsupported network "${args.network}". Supported: ${TRIAGE_NETWORKS.join(', ')}.`,
    );
  }

  const disputeCategory = assertString(args.disputeCategory ?? 'fraudulent', 'disputeCategory', {
    required: true,
    maxLength: 64,
  }).toLowerCase();
  if (!TRIAGE_DISPUTE_CATEGORIES.includes(disputeCategory)) {
    throw new DomainError(
      'INVALID_DISPUTE_CATEGORY',
      `Unsupported disputeCategory "${args.disputeCategory}". Supported: ${TRIAGE_DISPUTE_CATEGORIES.join(', ')}.`,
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

  const orderDateParsed = args.orderDate ? parseIsoDateDays(args.orderDate, 'orderDate') : null;
  const disputeDateParsed = args.disputeDate ? parseIsoDateDays(args.disputeDate, 'disputeDate') : null;
  if (orderDateParsed && disputeDateParsed && disputeDateParsed.epochDays < orderDateParsed.epochDays) {
    throw new DomainError(
      'INVALID_DATE_ORDER',
      `disputeDate (${disputeDateParsed.isoDate}) cannot precede orderDate (${orderDateParsed.isoDate}).`,
    );
  }

  if (!args.telemetry || typeof args.telemetry !== 'object' || Array.isArray(args.telemetry)) {
    throw new DomainError(
      'MISSING_TELEMETRY',
      'Field "telemetry" must be an object containing order, identity, and fulfillment signals.',
    );
  }

  const t = args.telemetry;
  const telemetry = {
    billingShippingMatch: Boolean(t.billingShippingMatch),
    avsMatch: Boolean(t.avsMatch),
    cvvMatch: Boolean(t.cvvMatch),
    threeDsAuthenticated: Boolean(t.threeDsAuthenticated),
    ipMatchesBillingGeo: Boolean(t.ipMatchesBillingGeo),
    ipMatchesPriorOrders: Boolean(t.ipMatchesPriorOrders),
    deviceFingerprintMatchesPrior: Boolean(t.deviceFingerprintMatchesPrior),
    accountIdMatchesPrior: Boolean(t.accountIdMatchesPrior),
    shippingAddressMatchesPrior: Boolean(t.shippingAddressMatchesPrior),
    accountAgeDays:
      t.accountAgeDays !== undefined
        ? assertNonNegativeSafeInt(t.accountAgeDays, 'telemetry.accountAgeDays', { min: 0, max: 36_500 })
        : 0,
    priorUndisputedOrdersCount:
      t.priorUndisputedOrdersCount !== undefined
        ? assertNonNegativeSafeInt(t.priorUndisputedOrdersCount, 'telemetry.priorUndisputedOrdersCount', {
            min: 0,
            max: 100_000,
          })
        : 0,
    priorUndisputedOrders120To365DaysCount:
      t.priorUndisputedOrders120To365DaysCount !== undefined
        ? assertNonNegativeSafeInt(
            t.priorUndisputedOrders120To365DaysCount,
            'telemetry.priorUndisputedOrders120To365DaysCount',
            { min: 0, max: 100_000 },
          )
        : null,
    carrierDelivered: Boolean(t.carrierDelivered),
    carrierGpsOrPhotoProof: Boolean(t.carrierGpsOrPhotoProof),
    signatureConfirmed: Boolean(t.signatureConfirmed),
    digitalUsageOrLoginAfterPurchase: Boolean(t.digitalUsageOrLoginAfterPurchase),
    buyerContactedSupportFirst: Boolean(t.buyerContactedSupportFirst),
    supportUnresolvedOrMerchantDefect: Boolean(t.supportUnresolvedOrMerchantDefect),
    shipmentDelayedOrLost: Boolean(t.shipmentDelayedOrLost),
    highRiskVelocityOrProxy: Boolean(t.highRiskVelocityOrProxy),
  };

  // Validate priorUndisputedOrderDates if provided and compute exact 120-365 day qualifying count
  const priorDatesInput = assertArrayCap(t.priorUndisputedOrderDates, 'telemetry.priorUndisputedOrderDates', {
    required: false,
    maxItems: 50,
  });

  const referenceDate = disputeDateParsed ?? orderDateParsed;
  const evaluatedPriorOrderAges = [];
  let qualifyingHistoricalOrdersFromDates = 0;

  if (priorDatesInput.length > 0) {
    if (!referenceDate) {
      throw new DomainError(
        'MISSING_REFERENCE_DATE',
        'Provide "disputeDate" (or "orderDate") when supplying "telemetry.priorUndisputedOrderDates" to evaluate the Visa CE 3.0 120-365 day window.',
      );
    }
    for (let i = 0; i < priorDatesInput.length; i++) {
      const parsedPrior = parseIsoDateDays(priorDatesInput[i], `telemetry.priorUndisputedOrderDates[${i}]`);
      const ageDays = referenceDate.epochDays - parsedPrior.epochDays;
      const inWindow = ageDays >= CE3_MIN_AGE_DAYS && ageDays <= CE3_MAX_AGE_DAYS;
      if (inWindow) qualifyingHistoricalOrdersFromDates++;
      evaluatedPriorOrderAges.push({
        orderDate: parsedPrior.isoDate,
        ageDaysBeforeReference: ageDays,
        within120To365Days: inWindow,
      });
    }
  }

  const effectivePriorOrdersTotal = Math.max(telemetry.priorUndisputedOrdersCount, priorDatesInput.length);
  const qualifyingHistoricalOrdersCount =
    priorDatesInput.length > 0
      ? qualifyingHistoricalOrdersFromDates
      : telemetry.priorUndisputedOrders120To365DaysCount ?? 0;

  if (
    telemetry.priorUndisputedOrders120To365DaysCount !== null &&
    priorDatesInput.length === 0 &&
    telemetry.priorUndisputedOrders120To365DaysCount > effectivePriorOrdersTotal
  ) {
    throw new DomainError(
      'INCONSISTENT_PRIOR_ORDER_COUNTS',
      `priorUndisputedOrders120To365DaysCount (${telemetry.priorUndisputedOrders120To365DaysCount}) cannot exceed priorUndisputedOrdersCount (${effectivePriorOrdersTotal}).`,
    );
  }

  // Exact Visa CE 3.0 eligibility check
  const networkEligibleForCe3 =
    network === 'visa' || network === 'stripe' || network === 'shopify_payments';
  const reasonEligibleForCe3 =
    disputeCategory === 'fraudulent' &&
    (!resolvedCode || resolvedCode === '10.4' || resolvedCode === 'fraudulent');

  const matchedCoreElements = [];
  if (telemetry.ipMatchesPriorOrders) matchedCoreElements.push('ip_address');
  if (telemetry.deviceFingerprintMatchesPrior) matchedCoreElements.push('device_id');
  if (telemetry.accountIdMatchesPrior) matchedCoreElements.push('account_id');
  if (telemetry.shippingAddressMatchesPrior) matchedCoreElements.push('shipping_address');

  const hasTwoHistoricalOrdersInWindow = qualifyingHistoricalOrdersCount >= 2;
  const hasTwoMatchingElements = matchedCoreElements.length >= 2;
  const hasRequiredIpOrDeviceMatch =
    telemetry.ipMatchesPriorOrders || telemetry.deviceFingerprintMatchesPrior;

  const failedCriteria = [];
  if (!networkEligibleForCe3) {
    failedCriteria.push(`Network "${network}" is not Visa (CE 3.0 applies strictly to Visa 10.4).`);
  }
  if (!reasonEligibleForCe3) {
    failedCriteria.push(
      `Dispute category/code (${disputeCategory}${resolvedCode ? ` / ${resolvedCode}` : ''}) is not Visa 10.4 card-absent fraud.`,
    );
  }
  if (!hasTwoHistoricalOrdersInWindow) {
    failedCriteria.push(
      `Need >= 2 prior undisputed settled orders aged 120-365 days before dispute date (found ${qualifyingHistoricalOrdersCount}).`,
    );
  }
  if (!hasTwoMatchingElements) {
    failedCriteria.push(
      `Need >= 2 matching core CE 3.0 elements across historical and disputed orders (found ${matchedCoreElements.length}).`,
    );
  }
  if (!hasRequiredIpOrDeviceMatch) {
    failedCriteria.push(
      'At least 1 matching core CE 3.0 element must be IP address or device ID/fingerprint.',
    );
  }

  const visaCe3Eligible =
    networkEligibleForCe3 &&
    reasonEligibleForCe3 &&
    hasTwoHistoricalOrdersInWindow &&
    hasTwoMatchingElements &&
    hasRequiredIpOrDeviceMatch;

  // Weighted deterministic scoring across all 3 hypotheses
  let ffPoints = 0;
  let tfPoints = 0;
  let mePoints = 0;
  const factors = [];

  function addFactor(factor, direction, weight, detail) {
    factors.push({ factor, direction, weight, detail });
    if (direction === 'supports_friendly_fraud') ffPoints += weight;
    else if (direction === 'supports_true_fraud') tfPoints += weight;
    else if (direction === 'supports_merchant_error') mePoints += weight;
  }

  // Identity & prior-history signals
  if (telemetry.ipMatchesPriorOrders) {
    addFactor('ip_matches_prior_orders', 'supports_friendly_fraud', 14, 'Checkout IP matches prior undisputed order history.');
  }
  if (telemetry.deviceFingerprintMatchesPrior) {
    addFactor('device_fingerprint_matches_prior', 'supports_friendly_fraud', 14, 'Device fingerprint matches prior undisputed customer sessions.');
  }
  if (telemetry.accountIdMatchesPrior) {
    addFactor('account_id_matches_prior', 'supports_friendly_fraud', 8, 'Logged-in customer account ID matches prior settled orders.');
  }
  if (telemetry.shippingAddressMatchesPrior) {
    addFactor('shipping_address_matches_prior', 'supports_friendly_fraud', 6, 'Shipping destination matches prior undisputed deliveries.');
  }

  if (qualifyingHistoricalOrdersCount >= 2) {
    addFactor(
      'prior_orders_120_365_days',
      'supports_friendly_fraud',
      14,
      `${qualifyingHistoricalOrdersCount} prior undisputed settled orders aged 120-365 days support established cardholder relationship.`,
    );
  } else if (effectivePriorOrdersTotal >= 2) {
    addFactor(
      'prior_undisputed_orders',
      'supports_friendly_fraud',
      10,
      `${effectivePriorOrdersTotal} prior undisputed settled orders on this customer/card.`,
    );
  } else if (effectivePriorOrdersTotal === 1) {
    addFactor('prior_undisputed_order_single', 'supports_friendly_fraud', 5, '1 prior undisputed settled order found.');
  }

  if (telemetry.accountAgeDays >= 90) {
    addFactor('established_account_age', 'supports_friendly_fraud', 6, `Established customer account (${telemetry.accountAgeDays} days old).`);
  } else if (telemetry.accountAgeDays >= 30) {
    addFactor('moderate_account_age', 'supports_friendly_fraud', 3, `Account aged ${telemetry.accountAgeDays} days.`);
  }

  if (telemetry.threeDsAuthenticated) {
    addFactor('three_ds_authenticated', 'supports_friendly_fraud', 12, 'EMV 3D Secure authentication completed by cardholder issuer.');
  }
  if (telemetry.billingShippingMatch) {
    addFactor('billing_shipping_match', 'supports_friendly_fraud', 8, 'Billing and shipping addresses match.');
  }
  if (telemetry.avsMatch) {
    addFactor('avs_match', 'supports_friendly_fraud', 6, 'Gateway AVS check passed.');
  }
  if (telemetry.cvvMatch) {
    addFactor('cvv_match', 'supports_friendly_fraud', 4, 'Gateway CVV/CVC verification passed.');
  }
  if (telemetry.ipMatchesBillingGeo) {
    addFactor('ip_matches_billing_geo', 'supports_friendly_fraud', 6, 'Checkout IP geolocation aligns with billing address.');
  }

  // Fulfillment & usage signals
  if (telemetry.carrierDelivered) {
    addFactor('carrier_delivered', 'supports_friendly_fraud', 8, 'Carrier tracking confirms delivery to order shipping address.');
  }
  if (telemetry.carrierGpsOrPhotoProof) {
    addFactor('carrier_gps_or_photo', 'supports_friendly_fraud', 5, 'Carrier GPS coordinates or doorstep photo confirms delivery.');
  }
  if (telemetry.signatureConfirmed) {
    addFactor('signature_confirmed', 'supports_friendly_fraud', 8, 'Recipient signed for delivery at the order address.');
  }
  if (telemetry.digitalUsageOrLoginAfterPurchase) {
    addFactor('digital_usage_after_purchase', 'supports_friendly_fraud', 14, 'Post-purchase digital login, download, or active service usage recorded.');
  }

  // Classic friendly-fraud indicator: buyer never contacted merchant before disputing despite fulfillment/identity match
  const hasFulfillmentOrIdentityLink =
    telemetry.carrierDelivered ||
    telemetry.digitalUsageOrLoginAfterPurchase ||
    telemetry.ipMatchesPriorOrders ||
    telemetry.deviceFingerprintMatchesPrior;
  if (!telemetry.buyerContactedSupportFirst && hasFulfillmentOrIdentityLink && !telemetry.supportUnresolvedOrMerchantDefect) {
    addFactor(
      'bypassed_merchant_support',
      'supports_friendly_fraud',
      8,
      'Cardholder went directly to issuer without contacting merchant support despite verified fulfillment/identity.',
    );
  }

  // True-fraud signals
  if (telemetry.highRiskVelocityOrProxy) {
    addFactor(
      'high_risk_velocity_or_proxy',
      'supports_true_fraud',
      38,
      'VPN/proxy/datacenter IP, card-testing velocity, or high-risk freight-forwarder anomaly detected.',
    );
    ffPoints -= 28;
  }
  if (!telemetry.billingShippingMatch && !telemetry.shippingAddressMatchesPrior) {
    addFactor(
      'billing_shipping_mismatch',
      'supports_true_fraud',
      16,
      'Shipping address differs from billing address and has no prior undisputed delivery history.',
    );
  }
  if (!telemetry.ipMatchesBillingGeo && !telemetry.ipMatchesPriorOrders) {
    addFactor(
      'ip_geo_mismatch',
      'supports_true_fraud',
      18,
      'Checkout IP geolocation does not match billing region or prior order IPs.',
    );
  }
  if (!telemetry.avsMatch) {
    addFactor('avs_mismatch_or_missing', 'supports_true_fraud', 12, 'AVS did not match billing address.');
  }
  if (!telemetry.cvvMatch) {
    addFactor('cvv_mismatch_or_missing', 'supports_true_fraud', 10, 'CVV/CVC security code did not match or was absent.');
  }
  if (telemetry.accountAgeDays < 7 && effectivePriorOrdersTotal === 0 && disputeCategory === 'fraudulent') {
    addFactor(
      'brand_new_account_zero_history',
      'supports_true_fraud',
      14,
      'Brand-new or guest account (< 7 days old) with zero prior undisputed order history.',
    );
  }
  if (!telemetry.avsMatch && !telemetry.billingShippingMatch && !telemetry.ipMatchesBillingGeo) {
    ffPoints -= 18;
  }

  // Offset true-fraud score when strong cardholder authentication/history exists
  if (telemetry.threeDsAuthenticated) tfPoints -= 30;
  if (effectivePriorOrdersTotal >= 2 && (telemetry.ipMatchesPriorOrders || telemetry.deviceFingerprintMatchesPrior)) {
    tfPoints -= 35;
  }
  if (telemetry.signatureConfirmed && telemetry.billingShippingMatch) tfPoints -= 15;

  // Merchant error / fulfillment failure signals
  if (telemetry.supportUnresolvedOrMerchantDefect) {
    addFactor(
      'unresolved_support_or_merchant_defect',
      'supports_merchant_error',
      48,
      'Unresolved customer support ticket, defective/wrong SKU shipped, or unhonored refund/cancellation request.',
    );
    ffPoints -= 30;
  }
  if (telemetry.shipmentDelayedOrLost) {
    addFactor(
      'shipment_delayed_or_lost',
      'supports_merchant_error',
      42,
      'Carrier tracking indicates lost parcel, missing delivery scan, or missed fulfillment SLA.',
    );
    ffPoints -= 25;
  }
  if (telemetry.buyerContactedSupportFirst && (!telemetry.carrierDelivered || disputeCategory !== 'fraudulent')) {
    addFactor(
      'buyer_contacted_support_prior',
      'supports_merchant_error',
      22,
      'Buyer attempted to resolve the issue with merchant support before escalating to a chargeback.',
    );
  }
  if (
    disputeCategory === 'product_not_received' &&
    !telemetry.carrierDelivered &&
    !telemetry.digitalUsageOrLoginAfterPurchase
  ) {
    addFactor(
      'missing_delivery_proof_on_pnr',
      'supports_merchant_error',
      26,
      'No carrier delivery scan or digital access log exists to rebut a Product Not Received claim.',
    );
  }
  if (
    (telemetry.carrierDelivered || telemetry.digitalUsageOrLoginAfterPurchase) &&
    !telemetry.supportUnresolvedOrMerchantDefect &&
    !telemetry.shipmentDelayedOrLost
  ) {
    mePoints -= 15;
  }

  const friendlyFraudScore = clampScore(ffPoints);
  const trueFraudScore = clampScore(tfPoints);
  const merchantErrorScore = clampScore(mePoints);

  // Deterministic 3-way classification
  let classification;
  if (
    (telemetry.supportUnresolvedOrMerchantDefect && telemetry.shipmentDelayedOrLost) ||
    (merchantErrorScore >= 45 && merchantErrorScore >= friendlyFraudScore && merchantErrorScore >= trueFraudScore)
  ) {
    classification = 'merchant_error_fulfillment';
  } else if (
    (visaCe3Eligible && !telemetry.supportUnresolvedOrMerchantDefect && !telemetry.shipmentDelayedOrLost) ||
    (friendlyFraudScore >= 55 && friendlyFraudScore >= trueFraudScore && friendlyFraudScore > merchantErrorScore)
  ) {
    classification = 'likely_friendly_fraud';
  } else if (trueFraudScore >= friendlyFraudScore && trueFraudScore >= merchantErrorScore) {
    classification = 'likely_true_fraud';
  } else if (disputeCategory !== 'fraudulent' && merchantErrorScore >= 25) {
    classification = 'merchant_error_fulfillment';
  } else {
    classification = 'likely_true_fraud';
  }

  // Recommended action: ce3_deflect | fight_representment | accept_and_refund
  let recommendedAction;
  let actionRationale;
  if (visaCe3Eligible && !telemetry.supportUnresolvedOrMerchantDefect && !telemetry.shipmentDelayedOrLost) {
    recommendedAction = 'ce3_deflect';
    actionRationale =
      'All Visa Compelling Evidence 3.0 criteria pass (>=2 prior undisputed orders aged 120-365 days + >=2 matching elements incl. IP/device). Submit CE 3.0 pre-dispute deflection or Visa 10.4 representment immediately.';
  } else if (
    classification === 'merchant_error_fulfillment' ||
    (classification === 'likely_true_fraud' && !telemetry.threeDsAuthenticated)
  ) {
    recommendedAction = 'accept_and_refund';
    actionRationale =
      classification === 'merchant_error_fulfillment'
        ? 'Evidence points to a merchant fulfillment/support gap; accepting avoids representment labor waste and further customer friction.'
        : 'Signals strongly indicate unauthorized third-party fraud without 3DS liability shift or CE 3.0 history; accept and tighten fraud filters.';
  } else {
    recommendedAction = 'fight_representment';
    actionRationale =
      telemetry.threeDsAuthenticated
        ? 'EMV 3DS authentication and supporting telemetry favor contesting via structured representment.'
        : 'Telemetry strongly indicates first-party friendly fraud; compile chronological representment packet with identity, delivery/usage, and policy exhibits.';
  }

  factors.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight) || a.factor.localeCompare(b.factor));

  const structured = {
    network,
    disputeCategory,
    ...(resolvedCode ? { reasonCode: resolvedCode } : {}),
    classification,
    friendlyFraudScore,
    subScores: {
      friendlyFraudScore,
      trueFraudScore,
      merchantErrorScore,
    },
    visaCe3Eligible,
    visaCe3Criteria: {
      networkEligible: networkEligibleForCe3,
      reasonEligible: reasonEligibleForCe3,
      qualifyingHistoricalOrdersCount,
      requiredHistoricalOrders: 2,
      windowDays: { min: CE3_MIN_AGE_DAYS, max: CE3_MAX_AGE_DAYS },
      hasTwoHistoricalOrdersIn120To365Days: hasTwoHistoricalOrdersInWindow,
      matchedCoreElements,
      matchedCoreElementsCount: matchedCoreElements.length,
      requiredMatchingElements: 2,
      hasRequiredIpOrDeviceMatch,
      ...(evaluatedPriorOrderAges.length > 0 ? { evaluatedPriorOrderAges } : {}),
      failedCriteria,
    },
    recommendedAction,
    actionRationale,
    keyEvidenceFactors: factors,
  };

  const topFactorsText = factors
    .slice(0, 6)
    .map((f) => `- [${f.direction} +${f.weight}] ${f.detail}`)
    .join('\n');

  const summaryText = [
    `Friendly-Fraud Triage: ${classification} | Recommended Action: ${recommendedAction}`,
    `Scores: Friendly Fraud ${friendlyFraudScore}/100 | True Fraud ${trueFraudScore}/100 | Merchant Error ${merchantErrorScore}/100`,
    `Visa CE 3.0 Eligible: ${visaCe3Eligible ? 'YES' : 'NO'}${visaCe3Eligible ? ` (${qualifyingHistoricalOrdersCount} prior orders in 120-365d window, matched: ${matchedCoreElements.join(', ')})` : ` (${failedCriteria[0] || 'criteria not met'})`}`,
    `Rationale: ${actionRationale}`,
    '',
    'Key Evidence Factors:',
    topFactorsText || '- None provided',
  ].join('\n');

  return { summaryText, structured };
}
