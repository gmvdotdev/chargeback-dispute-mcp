/**
 * Tool 5: generate_representment_narrative
 * Deterministic issuer-ready representment rebuttal packet generator built
 * STRICTLY from supplied factual fields — zero fabricated dates, tracking IDs,
 * IPs, policy terms, or claims.
 */

import {
  DomainError,
  assertArrayCap,
  assertString,
  countWordsLinear,
  parseIsoDateDays,
  sanitizeSingleLine,
} from '../lib/common.mjs';
import {
  assertNonNegativeSafeInt,
  bigIntToSafeNumber,
  centsToUsd,
  formatUsd,
  normalizeCurrency,
  parseMoneyToCents,
} from '../lib/money.mjs';
import { resolveReasonCodeEntry } from './lookup-reason-code-playbook.mjs';

export const NARRATIVE_NETWORKS = Object.freeze([
  'visa',
  'mastercard',
  'amex',
  'discover',
  'stripe',
  'shopify_payments',
]);

const FULFILLMENT_TYPES = Object.freeze(['physical', 'digital', 'subscription', 'service']);
const MAX_EXHIBITS = 50;
const WORDS_PER_PAGE_ESTIMATE = 420;
const RECOMMENDED_MAX_SUMMARY_WORDS = 500;

function optCleanText(value, fieldName, maxLength = 800) {
  if (value === undefined || value === null || value === '') return null;
  const str = assertString(value, fieldName, { required: false, maxLength });
  const clean = sanitizeSingleLine(str);
  return clean.length > 0 ? clean : null;
}

function exhibitLabelForIndex(index) {
  // 0 -> "Exhibit A", 25 -> "Exhibit Z", 26 -> "Exhibit AA"
  let n = index;
  let letters = '';
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Exhibit ${letters}`;
}

function findMatchingExhibitIds(exhibitIndex, categories) {
  const catSet = new Set(categories);
  return exhibitIndex
    .filter((ex) => ex.category && catSet.has(ex.category))
    .map((ex) => ex.exhibitId);
}

function citeExhibits(ids) {
  return ids.length > 0 ? ` [${ids.join(', ')}]` : '';
}

/**
 * Main handler for generate_representment_narrative.
 */
export function generateRepresentmentNarrative(args = {}) {
  if (!args || typeof args !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Arguments must be an object.');
  }

  const orderId = sanitizeSingleLine(assertString(args.orderId, 'orderId', { required: true, maxLength: 120 }));
  const merchantName = sanitizeSingleLine(
    assertString(args.merchantName, 'merchantName', { required: true, maxLength: 160 }),
  );
  const billingDescriptor = optCleanText(args.billingDescriptor, 'billingDescriptor', 120);

  const network = assertString(args.network, 'network', { required: true, maxLength: 40 }).toLowerCase();
  if (!NARRATIVE_NETWORKS.includes(network)) {
    throw new DomainError(
      'INVALID_NETWORK',
      `Unsupported network "${args.network}". Supported: ${NARRATIVE_NETWORKS.join(', ')}.`,
    );
  }

  const playbook = resolveReasonCodeEntry(args.reasonCode, {
    network: network === 'discover' ? undefined : network,
    throwIfUnknown: true,
  });

  const orderDate = parseIsoDateDays(args.orderDate, 'orderDate');
  const disputeDate = args.disputeDate ? parseIsoDateDays(args.disputeDate, 'disputeDate') : null;
  if (disputeDate && disputeDate.epochDays < orderDate.epochDays) {
    throw new DomainError(
      'INVALID_DATE_ORDER',
      `disputeDate (${disputeDate.isoDate}) cannot precede orderDate (${orderDate.isoDate}).`,
    );
  }

  const currency = normalizeCurrency(args.currency ?? 'USD', 'currency');
  const orderAmountCents = parseMoneyToCents(args.orderAmountUsd, 'orderAmountUsd', {
    allowNegative: false,
    allowZero: false,
  });
  const orderAmountFormatted = formatUsd(orderAmountCents, currency);

  const maxPagesBudget = assertNonNegativeSafeInt(args.maxPagesBudget ?? 10, 'maxPagesBudget', {
    min: 1,
    max: 50,
  });

  // Extract strictly supplied factual objects (never invent missing fields)
  const cf = args.customerFacts && typeof args.customerFacts === 'object' ? args.customerFacts : {};
  const ff = args.fulfillmentFacts && typeof args.fulfillmentFacts === 'object' ? args.fulfillmentFacts : {};
  const pf = args.policyFacts && typeof args.policyFacts === 'object' ? args.policyFacts : {};
  const cmf = args.communicationFacts && typeof args.communicationFacts === 'object' ? args.communicationFacts : {};

  const customerName = optCleanText(cf.customerName, 'customerFacts.customerName', 120);
  const accountCreatedDate = cf.accountCreatedDate
    ? parseIsoDateDays(cf.accountCreatedDate, 'customerFacts.accountCreatedDate')
    : null;
  const emailDomain = optCleanText(cf.emailDomain, 'customerFacts.emailDomain', 120);
  const avsResult = optCleanText(cf.avsResult, 'customerFacts.avsResult', 80);
  const cvvResult = optCleanText(cf.cvvResult, 'customerFacts.cvvResult', 80);
  const threeDsStatus = optCleanText(cf.threeDsStatus, 'customerFacts.threeDsStatus', 120);
  const checkoutIp = optCleanText(cf.checkoutIp, 'customerFacts.checkoutIp', 80);
  const deviceId = optCleanText(cf.deviceId, 'customerFacts.deviceId', 120);
  const billingCityState = optCleanText(cf.billingAddressCityState, 'customerFacts.billingAddressCityState', 160);
  const shippingCityState = optCleanText(cf.shippingAddressCityState, 'customerFacts.shippingAddressCityState', 160);
  const billingShippingMatch =
    typeof cf.billingShippingMatch === 'boolean' ? cf.billingShippingMatch : null;

  const priorOrdersRaw = assertArrayCap(cf.priorUndisputedOrders, 'customerFacts.priorUndisputedOrders', {
    required: false,
    maxItems: 25,
  });
  const priorOrders = priorOrdersRaw.map((po, idx) => {
    if (!po || typeof po !== 'object') {
      throw new DomainError('INVALID_INPUT', `customerFacts.priorUndisputedOrders[${idx}] must be an object.`);
    }
    const pOrderId = sanitizeSingleLine(
      assertString(po.orderId, `customerFacts.priorUndisputedOrders[${idx}].orderId`, {
        required: true,
        maxLength: 100,
      }),
    );
    const pDate = parseIsoDateDays(po.orderDate, `customerFacts.priorUndisputedOrders[${idx}].orderDate`);
    const pAmountCents = parseMoneyToCents(po.amountUsd, `customerFacts.priorUndisputedOrders[${idx}].amountUsd`, {
      allowNegative: false,
      allowZero: false,
    });
    const matchedElements = assertArrayCap(
      po.matchedElements,
      `customerFacts.priorUndisputedOrders[${idx}].matchedElements`,
      { required: false, maxItems: 10 },
    ).map((el, elIdx) =>
      sanitizeSingleLine(
        assertString(el, `customerFacts.priorUndisputedOrders[${idx}].matchedElements[${elIdx}]`, {
          required: true,
          maxLength: 60,
        }),
      ),
    );
    return {
      orderId: pOrderId,
      orderDate: pDate,
      amountCents: pAmountCents,
      amountFormatted: formatUsd(pAmountCents, currency),
      matchedElements,
    };
  });

  const fulfillmentType = ff.fulfillmentType
    ? assertString(ff.fulfillmentType, 'fulfillmentFacts.fulfillmentType', { required: true, maxLength: 32 }).toLowerCase()
    : null;
  if (fulfillmentType && !FULFILLMENT_TYPES.includes(fulfillmentType)) {
    throw new DomainError(
      'INVALID_FULFILLMENT_TYPE',
      `Unsupported fulfillmentType "${ff.fulfillmentType}". Supported: ${FULFILLMENT_TYPES.join(', ')}.`,
    );
  }
  const carrier = optCleanText(ff.carrier, 'fulfillmentFacts.carrier', 80);
  const trackingNumber = optCleanText(ff.trackingNumber, 'fulfillmentFacts.trackingNumber', 120);
  const shippedDate = ff.shippedDate ? parseIsoDateDays(ff.shippedDate, 'fulfillmentFacts.shippedDate') : null;
  const deliveredDate = ff.deliveredDate ? parseIsoDateDays(ff.deliveredDate, 'fulfillmentFacts.deliveredDate') : null;
  const deliveryStatus = optCleanText(ff.deliveryStatus, 'fulfillmentFacts.deliveryStatus', 160);
  const signedBy = optCleanText(ff.signedBy, 'fulfillmentFacts.signedBy', 120);
  const gpsCoordinatesConfirmed =
    typeof ff.gpsCoordinatesConfirmed === 'boolean' ? ff.gpsCoordinatesConfirmed : null;
  const productSummary = optCleanText(ff.productSummary, 'fulfillmentFacts.productSummary', 400);
  const checkoutListingComparisonSummary = optCleanText(
    ff.checkoutListingComparisonSummary,
    'fulfillmentFacts.checkoutListingComparisonSummary',
    600,
  );
  const digitalAccessSummary = optCleanText(ff.digitalAccessSummary, 'fulfillmentFacts.digitalAccessSummary', 400);
  const digitalFirstAccessDate = ff.digitalFirstAccessDate
    ? parseIsoDateDays(ff.digitalFirstAccessDate, 'fulfillmentFacts.digitalFirstAccessDate')
    : null;

  const policyAcceptedDate = pf.policyAcceptedAt
    ? parseIsoDateDays(pf.policyAcceptedAt, 'policyFacts.policyAcceptedAt')
    : null;
  const checkoutDisclosureSummary = optCleanText(
    pf.checkoutDisclosureSummary,
    'policyFacts.checkoutDisclosureSummary',
    500,
  );
  const refundPolicySummary = optCleanText(pf.refundPolicySummary, 'policyFacts.refundPolicySummary', 500);
  const cancellationPolicySummary = optCleanText(
    pf.cancellationPolicySummary,
    'policyFacts.cancellationPolicySummary',
    500,
  );
  const cancellationRequested =
    typeof pf.cancellationRequested === 'boolean' ? pf.cancellationRequested : null;
  const refundIssuedDate = pf.refundIssuedDate
    ? parseIsoDateDays(pf.refundIssuedDate, 'policyFacts.refundIssuedDate')
    : null;
  const refundArn = optCleanText(pf.refundArn, 'policyFacts.refundArn', 120);

  const buyerContactedMerchant =
    typeof cmf.buyerContactedMerchant === 'boolean' ? cmf.buyerContactedMerchant : null;
  const contactDate = cmf.contactDate ? parseIsoDateDays(cmf.contactDate, 'communicationFacts.contactDate') : null;
  const contactChannel = optCleanText(cmf.channel, 'communicationFacts.channel', 60);
  const commSummary = optCleanText(cmf.summary, 'communicationFacts.summary', 600);
  const merchantResponseDate = cmf.merchantResponseDate
    ? parseIsoDateDays(cmf.merchantResponseDate, 'communicationFacts.merchantResponseDate')
    : null;
  const resolutionOffered = optCleanText(cmf.resolutionOffered, 'communicationFacts.resolutionOffered', 400);

  // Exhibits index (strictly from supplied exhibits)
  const rawExhibits = assertArrayCap(args.exhibits, 'exhibits', { required: false, maxItems: MAX_EXHIBITS });
  const exhibitIndex = rawExhibits.map((ex, idx) => {
    if (!ex || typeof ex !== 'object') {
      throw new DomainError('INVALID_INPUT', `exhibits[${idx}] must be an object.`);
    }
    const exhibitId = ex.id
      ? sanitizeSingleLine(assertString(ex.id, `exhibits[${idx}].id`, { required: true, maxLength: 40 }))
      : exhibitLabelForIndex(idx);
    const title = sanitizeSingleLine(
      assertString(ex.title, `exhibits[${idx}].title`, { required: true, maxLength: 160 }),
    );
    const category = optCleanText(ex.category, `exhibits[${idx}].category`, 60)?.toLowerCase() ?? 'general';
    const description = sanitizeSingleLine(
      assertString(ex.description, `exhibits[${idx}].description`, { required: true, maxLength: 500 }),
    );
    const dateParsed = ex.date ? parseIsoDateDays(ex.date, `exhibits[${idx}].date`) : null;
    const pageCount =
      ex.pageCount !== undefined
        ? assertNonNegativeSafeInt(ex.pageCount, `exhibits[${idx}].pageCount`, { min: 1, max: 30 })
        : 1;
    return {
      exhibitId,
      title,
      category,
      description,
      ...(dateParsed ? { date: dateParsed.isoDate } : {}),
      pageCount,
    };
  });

  // Track grounded factual fields supplied (fabricationGuard)
  let groundedFactsCount = 4; // orderId, orderDate, orderAmount, merchantName/reasonCode
  const countIf = (v) => {
    if (v !== null && v !== undefined && v !== false) groundedFactsCount++;
  };
  [
    billingDescriptor,
    disputeDate,
    customerName,
    accountCreatedDate,
    emailDomain,
    avsResult,
    cvvResult,
    threeDsStatus,
    checkoutIp,
    deviceId,
    billingCityState,
    shippingCityState,
    carrier,
    trackingNumber,
    shippedDate,
    deliveredDate,
    deliveryStatus,
    signedBy,
    productSummary,
    checkoutListingComparisonSummary,
    digitalAccessSummary,
    digitalFirstAccessDate,
    policyAcceptedDate,
    checkoutDisclosureSummary,
    refundPolicySummary,
    cancellationPolicySummary,
    refundIssuedDate,
    refundArn,
    contactDate,
    commSummary,
    merchantResponseDate,
    resolutionOffered,
  ].forEach(countIf);
  if (billingShippingMatch !== null) groundedFactsCount++;
  if (gpsCoordinatesConfirmed !== null) groundedFactsCount++;
  if (cancellationRequested !== null) groundedFactsCount++;
  if (buyerContactedMerchant !== null) groundedFactsCount++;
  groundedFactsCount += priorOrders.length + exhibitIndex.length;

  // Build chronological timeline STRICTLY from supplied dated events
  const timelineEvents = [];
  if (accountCreatedDate) {
    timelineEvents.push({
      epochDays: accountCreatedDate.epochDays,
      rank: 1,
      date: accountCreatedDate.isoDate,
      event: `Customer account created${customerName ? ` (${customerName})` : ''}${emailDomain ? ` on domain ${emailDomain}` : ''}.`,
      source: 'customerFacts.accountCreatedDate',
    });
  }
  for (const po of priorOrders) {
    const matchText =
      po.matchedElements.length > 0 ? ` (matched elements: ${po.matchedElements.join(', ')})` : '';
    timelineEvents.push({
      epochDays: po.orderDate.epochDays,
      rank: 2,
      date: po.orderDate.isoDate,
      event: `Prior undisputed settled order ${po.orderId} for ${po.amountFormatted}${matchText}.`,
      source: 'customerFacts.priorUndisputedOrders',
    });
  }
  timelineEvents.push({
    epochDays: orderDate.epochDays,
    rank: 3,
    date: orderDate.isoDate,
    event: `Order ${orderId} placed with ${merchantName} for ${orderAmountFormatted}${productSummary ? ` (${productSummary})` : ''}.`,
    source: 'orderDate',
  });
  if (policyAcceptedDate) {
    timelineEvents.push({
      epochDays: policyAcceptedDate.epochDays,
      rank: 4,
      date: policyAcceptedDate.isoDate,
      event: `Customer accepted merchant checkout disclosures${checkoutDisclosureSummary ? `: ${checkoutDisclosureSummary}` : ''}.`,
      source: 'policyFacts.policyAcceptedAt',
    });
  }
  if (shippedDate) {
    timelineEvents.push({
      epochDays: shippedDate.epochDays,
      rank: 5,
      date: shippedDate.isoDate,
      event: `Order ${orderId} shipped${carrier ? ` via ${carrier}` : ''}${trackingNumber ? ` (tracking ${trackingNumber})` : ''}.`,
      source: 'fulfillmentFacts.shippedDate',
    });
  }
  if (deliveredDate) {
    timelineEvents.push({
      epochDays: deliveredDate.epochDays,
      rank: 6,
      date: deliveredDate.isoDate,
      event: `Order ${orderId} delivered${carrier ? ` by ${carrier}` : ''}${deliveryStatus ? ` (${deliveryStatus})` : ''}${signedBy ? `, signed by ${signedBy}` : ''}${gpsCoordinatesConfirmed ? ' with carrier GPS confirmation' : ''}.`,
      source: 'fulfillmentFacts.deliveredDate',
    });
  }
  if (digitalFirstAccessDate) {
    timelineEvents.push({
      epochDays: digitalFirstAccessDate.epochDays,
      rank: 6,
      date: digitalFirstAccessDate.isoDate,
      event: `Post-purchase digital/service access logged${digitalAccessSummary ? `: ${digitalAccessSummary}` : ''}.`,
      source: 'fulfillmentFacts.digitalFirstAccessDate',
    });
  }
  if (contactDate) {
    timelineEvents.push({
      epochDays: contactDate.epochDays,
      rank: 7,
      date: contactDate.isoDate,
      event: `Customer contacted merchant${contactChannel ? ` via ${contactChannel}` : ''}${commSummary ? `: ${commSummary}` : ''}.`,
      source: 'communicationFacts.contactDate',
    });
  }
  if (merchantResponseDate) {
    timelineEvents.push({
      epochDays: merchantResponseDate.epochDays,
      rank: 8,
      date: merchantResponseDate.isoDate,
      event: `Merchant responded to customer${resolutionOffered ? `: ${resolutionOffered}` : ''}.`,
      source: 'communicationFacts.merchantResponseDate',
    });
  }
  if (refundIssuedDate) {
    timelineEvents.push({
      epochDays: refundIssuedDate.epochDays,
      rank: 9,
      date: refundIssuedDate.isoDate,
      event: `Merchant issued refund/credit${refundArn ? ` (ARN ${refundArn})` : ''}.`,
      source: 'policyFacts.refundIssuedDate',
    });
  }
  if (disputeDate) {
    timelineEvents.push({
      epochDays: disputeDate.epochDays,
      rank: 10,
      date: disputeDate.isoDate,
      event: `Dispute initiated under ${network.toUpperCase()} reason code ${playbook.code} (${playbook.canonicalCategory}).`,
      source: 'disputeDate',
    });
  }

  timelineEvents.sort((a, b) => a.epochDays - b.epochDays || a.rank - b.rank || a.event.localeCompare(b.event));
  const chronologicalTimeline = timelineEvents.map(({ date, event, source }) => ({ date, event, source }));

  // Reason-code-aligned rebuttal bullets (strictly grounded in supplied facts)
  const rebuttalBullets = [];
  const authExhibitIds = findMatchingExhibitIds(exhibitIndex, ['auth', 'identity', 'ce3', 'invoice', 'order']);
  const deliveryExhibitIds = findMatchingExhibitIds(exhibitIndex, ['delivery', 'tracking', 'shipping', 'usage', 'digital']);
  const policyExhibitIds = findMatchingExhibitIds(exhibitIndex, ['policy', 'terms', 'cancellation', 'refund']);
  const commExhibitIds = findMatchingExhibitIds(exhibitIndex, ['communication', 'support', 'email']);
  const productExhibitIds = findMatchingExhibitIds(exhibitIndex, [
    'product',
    'product_description',
    'product_listing',
    'product_comparison',
    'listing',
    'qc',
    'spec',
    'specs',
  ]);

  // Bullet 1: Transaction & Descriptor Linkage
  rebuttalBullets.push(
    `Valid Order Record: Order ${orderId} was placed on ${orderDate.isoDate} with ${merchantName}${billingDescriptor ? ` (statement descriptor: "${billingDescriptor}")` : ''} for ${orderAmountFormatted}${productSummary ? ` covering ${productSummary}` : ''}.${citeExhibits(authExhibitIds)}`,
  );

  // Identity / Auth bullet (only if supplied)
  const authParts = [];
  if (avsResult) authParts.push(`AVS: ${avsResult}`);
  if (cvvResult) authParts.push(`CVV: ${cvvResult}`);
  if (threeDsStatus) authParts.push(`3DS: ${threeDsStatus}`);
  if (checkoutIp) authParts.push(`Checkout IP: ${checkoutIp}`);
  if (deviceId) authParts.push(`Device ID: ${deviceId}`);
  if (billingShippingMatch === true) authParts.push('Billing and shipping addresses matched');
  else if (billingShippingMatch === false) authParts.push('Billing and shipping addresses differed');
  if (billingCityState) authParts.push(`Billing location: ${billingCityState}`);
  if (shippingCityState) authParts.push(`Shipping location: ${shippingCityState}`);
  if (authParts.length > 0) {
    rebuttalBullets.push(
      `Cardholder Verification & Telemetry: ${authParts.join('; ')}.${citeExhibits(authExhibitIds)}`,
    );
  }

  // Prior undisputed orders bullet (Visa CE 3.0 / cardholder history)
  if (priorOrders.length > 0) {
    const refEpoch = (disputeDate ?? orderDate).epochDays;
    const ce3Qualifying = priorOrders.filter((po) => {
      const age = refEpoch - po.orderDate.epochDays;
      return age >= 120 && age <= 365;
    });
    const orderList = priorOrders
      .map((po) => `${po.orderId} (${po.orderDate.isoDate}, ${po.amountFormatted})`)
      .join('; ');
    const ce3Note =
      playbook.code === '10.4' && ce3Qualifying.length >= 2
        ? ` (${ce3Qualifying.length} prior orders fall within Visa CE 3.0 120-365 day window)`
        : '';
    rebuttalBullets.push(
      `Prior Undisputed Settlement History: Cardholder completed ${priorOrders.length} prior undisputed order(s)${ce3Note}: ${orderList}.${citeExhibits(authExhibitIds)}`,
    );
  }

  // Fulfillment / Delivery / Digital access bullet
  const fulfParts = [];
  if (carrier) fulfParts.push(`Carrier: ${carrier}`);
  if (trackingNumber) fulfParts.push(`Tracking: ${trackingNumber}`);
  if (shippedDate) fulfParts.push(`Shipped: ${shippedDate.isoDate}`);
  if (deliveredDate) fulfParts.push(`Delivered: ${deliveredDate.isoDate}`);
  if (deliveryStatus) fulfParts.push(`Status: ${deliveryStatus}`);
  if (signedBy) fulfParts.push(`Signed by: ${signedBy}`);
  if (gpsCoordinatesConfirmed === true) fulfParts.push('Carrier GPS delivery coordinates confirmed');
  if (digitalAccessSummary) fulfParts.push(`Digital/Service Access: ${digitalAccessSummary}`);
  if (fulfParts.length > 0) {
    rebuttalBullets.push(
      `Proof of Fulfillment & Delivery: ${fulfParts.join('; ')}.${citeExhibits(deliveryExhibitIds)}`,
    );
  }

  // Policy / Refund / Cancellation bullet
  const policyParts = [];
  if (policyAcceptedDate) policyParts.push(`Checkout terms accepted on ${policyAcceptedDate.isoDate}`);
  if (checkoutDisclosureSummary) policyParts.push(`Disclosure: ${checkoutDisclosureSummary}`);
  if (refundPolicySummary) policyParts.push(`Refund Policy: ${refundPolicySummary}`);
  if (cancellationPolicySummary) policyParts.push(`Cancellation Policy: ${cancellationPolicySummary}`);
  if (cancellationRequested === false) {
    policyParts.push('Merchant records confirm no cancellation request was received prior to billing/fulfillment');
  } else if (cancellationRequested === true) {
    policyParts.push('Customer submitted a cancellation request (see chronological timeline for cutoff comparison)');
  }
  if (refundIssuedDate || refundArn) {
    policyParts.push(
      `Prior Credit Issued${refundIssuedDate ? ` on ${refundIssuedDate.isoDate}` : ''}${refundArn ? ` (ARN: ${refundArn})` : ''}`,
    );
  }
  if (policyParts.length > 0) {
    rebuttalBullets.push(
      `Policy Disclosure & Billing Compliance: ${policyParts.join('; ')}.${citeExhibits(policyExhibitIds)}`,
    );
  }

  // Customer communication bullet
  const commParts = [];
  if (buyerContactedMerchant === false) {
    commParts.push('Cardholder did not contact merchant support prior to initiating this dispute');
  } else if (buyerContactedMerchant === true) {
    commParts.push(`Cardholder contacted merchant${contactDate ? ` on ${contactDate.isoDate}` : ''}${contactChannel ? ` via ${contactChannel}` : ''}`);
  }
  if (commSummary) commParts.push(`Summary: ${commSummary}`);
  if (resolutionOffered) commParts.push(`Merchant resolution offered: ${resolutionOffered}`);
  if (commParts.length > 0) {
    rebuttalBullets.push(
      `Customer Communications: ${commParts.join('; ')}.${citeExhibits(commExhibitIds)}`,
    );
  }

  // Product description / comparison bullet for product_unacceptable (strictly grounded)
  if (playbook.canonicalCategory === 'product_unacceptable') {
    if (checkoutListingComparisonSummary) {
      rebuttalBullets.push(
        `Product Listing Comparison: ${checkoutListingComparisonSummary}.${citeExhibits(productExhibitIds)}`,
      );
    } else if (productSummary) {
      rebuttalBullets.push(
        `Fulfilled Item Summary: ${productSummary}.${citeExhibits(productExhibitIds)}`,
      );
    }
  }

  // Missing-fact warnings strictly aligned to reason code (NEVER fabricate them)
  const missingFactWarnings = [];
  function warn(field, severity, reason) {
    missingFactWarnings.push({ field, severity, reason });
  }

  if (exhibitIndex.length === 0) {
    warn('exhibits', 'high', 'No supporting exhibits listed; issuers require static documentary attachments (PDF screenshots/receipts) backing narrative statements.');
  }

  const cat = playbook.canonicalCategory;
  if (cat === 'fraudulent') {
    if (!avsResult && !cvvResult && !threeDsStatus) {
      warn('customerFacts.avsResult / threeDsStatus', 'high', 'No gateway AVS/CVV or 3DS authentication record supplied for a fraud dispute.');
    }
    if (!checkoutIp && !deviceId) {
      warn('customerFacts.checkoutIp / deviceId', 'high', 'Missing checkout IP address and device ID weakens identity correlation (and is mandatory for Visa CE 3.0).');
    }
    if (playbook.code === '10.4' && priorOrders.length < 2) {
      warn('customerFacts.priorUndisputedOrders', 'medium', 'Fewer than 2 prior undisputed orders supplied; Visa CE 3.0 requires >= 2 historical settled orders aged 120-365 days.');
    }
    if (!trackingNumber && !deliveredDate && !digitalAccessSummary) {
      warn('fulfillmentFacts', 'critical', 'No carrier delivery proof or digital usage log supplied to confirm order receipt.');
    }
  } else if (cat === 'product_not_received') {
    const isDigital = fulfillmentType === 'digital' || fulfillmentType === 'service';
    if (!isDigital && (!trackingNumber || !deliveredDate)) {
      warn('fulfillmentFacts.trackingNumber / deliveredDate', 'critical', 'Physical non-receipt disputes require carrier tracking number and confirmed delivery date.');
    }
    if (isDigital && !digitalAccessSummary && !digitalFirstAccessDate) {
      warn('fulfillmentFacts.digitalAccessSummary', 'critical', 'Digital/service non-receipt disputes require timestamped access, login, or download logs.');
    }
    if (!isDigital && orderAmountCents >= 25_000n && !signedBy) {
      warn('fulfillmentFacts.signedBy', 'high', `High-value order (${orderAmountFormatted} >= $250): recipient signature confirmation strongly improves issuer win rate.`);
    }
  } else if (cat === 'product_unacceptable') {
    if (!productSummary) {
      warn('fulfillmentFacts.productSummary', 'critical', 'Missing product description / fulfilled SKU proof needed to rebut a Not as Described / Defective claim.');
    }
    if (!checkoutListingComparisonSummary && productExhibitIds.length === 0) {
      warn(
        'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits',
        'high',
        'Visa 13.3 / Not-as-Described representments require documentary comparison evidence (such as a checkout product listing screenshot, SKU spec sheet, or QC inspection record) proving the delivered item matched the description.',
      );
    }
    if (!refundPolicySummary && !checkoutDisclosureSummary) {
      warn('policyFacts.refundPolicySummary', 'high', 'Missing disclosed return/warranty policy summary accepted at checkout.');
    }
    if (buyerContactedMerchant === null && !commSummary && !resolutionOffered) {
      warn('communicationFacts', 'high', 'Missing customer support communication record (whether buyer contacted merchant or received an RMA/resolution offer).');
    }
  } else if (cat === 'subscription_canceled') {
    if (!cancellationPolicySummary && !checkoutDisclosureSummary) {
      warn('policyFacts.cancellationPolicySummary', 'critical', 'Missing pre-checkout recurring billing & cancellation policy disclosure.');
    }
    if (cancellationRequested === null) {
      warn('policyFacts.cancellationRequested', 'high', 'Specify whether a cancellation request was received prior to the billing cutoff.');
    }
    if (!digitalAccessSummary && !deliveredDate) {
      warn('fulfillmentFacts.digitalAccessSummary / deliveredDate', 'medium', 'Adding post-renewal usage logs or delivered subscription shipment strengthens representment.');
    }
  } else if (cat === 'credit_not_processed') {
    if (!refundArn && !refundPolicySummary) {
      warn('policyFacts.refundArn / refundPolicySummary', 'critical', 'Must supply either a prior refund ARN receipt OR checkout-disclosed refund ineligibility terms.');
    }
  } else if (cat === 'duplicate') {
    if (priorOrders.length === 0 && !trackingNumber) {
      warn('customerFacts.priorUndisputedOrders', 'critical', 'Duplicate-charge disputes require side-by-side details of both distinct orders and separate fulfillment records.');
    }
  }

  // Executive summary strictly grounded in supplied facts
  const summaryFacts = [];
  if (priorOrders.length > 0) summaryFacts.push(`${priorOrders.length} prior undisputed order(s)`);
  if (threeDsStatus) summaryFacts.push(`3DS authentication (${threeDsStatus})`);
  if (avsResult) summaryFacts.push(`AVS (${avsResult})`);
  if (deliveredDate) summaryFacts.push(`confirmed delivery on ${deliveredDate.isoDate}${carrier ? ` via ${carrier}` : ''}`);
  else if (digitalAccessSummary) summaryFacts.push('post-purchase digital/service access logs');
  if (playbook.canonicalCategory === 'product_unacceptable' && checkoutListingComparisonSummary) {
    summaryFacts.push('checkout product listing comparison records');
  }
  if (policyAcceptedDate || refundPolicySummary || cancellationPolicySummary) {
    summaryFacts.push('documented checkout policy disclosures');
  }
  if (refundArn) summaryFacts.push(`prior refund ARN ${refundArn}`);

  const summaryEvidencePhrase =
    summaryFacts.length > 0
      ? ` Based strictly on merchant records, this rebuttal documents ${summaryFacts.join(', ')}.`
      : ' This rebuttal summarizes the verified transaction facts currently supplied by the merchant.';

  const executiveSummary =
    `${merchantName} respectfully contests ${network.toUpperCase()} dispute reason code ${playbook.code} (${playbook.canonicalCategory}) for Order ${orderId} in the amount of ${orderAmountFormatted}, placed on ${orderDate.isoDate}${disputeDate ? ` and disputed on ${disputeDate.isoDate}` : ''}.${summaryEvidencePhrase} ${merchantName} requests reversal of this chargeback in accordance with ${network.toUpperCase()} dispute resolution rules.`;

  // Assemble clean issuer-ready markdown packet
  const mdLines = [
    `# Chargeback Representment Packet — Order ${orderId}`,
    '',
    `- **Merchant:** ${merchantName}${billingDescriptor ? ` (Billing Descriptor: ${billingDescriptor})` : ''}`,
    `- **Network / Reason Code:** ${network.toUpperCase()} ${playbook.code} (${playbook.canonicalCategory})`,
    `- **Order Date:** ${orderDate.isoDate}${disputeDate ? ` | **Dispute Date:** ${disputeDate.isoDate}` : ''}`,
    `- **Disputed Amount:** ${orderAmountFormatted} (${currency})`,
    '',
    '## 1. Executive Summary',
    executiveSummary,
    '',
    '## 2. Chronological Timeline',
    ...chronologicalTimeline.map((item) => `- **${item.date}:** ${item.event}`),
    '',
    '## 3. Reason-Code-Aligned Rebuttal',
    ...rebuttalBullets.map((b) => `- ${b}`),
  ];

  if (exhibitIndex.length > 0) {
    mdLines.push(
      '',
      '## 4. Exhibit Index',
      ...exhibitIndex.map(
        (ex) =>
          `- **${ex.exhibitId} — ${ex.title}** (${ex.pageCount}p${ex.date ? `, ${ex.date}` : ''}): ${ex.description}`,
      ),
    );
  }

  const formattedPacketMarkdown = mdLines.join('\n');

  // Word & page budget check
  const wordCount = countWordsLinear(formattedPacketMarkdown);
  const summaryWordCount = countWordsLinear(executiveSummary);
  const narrativeEstimatedPages = Math.max(1, Math.ceil(wordCount / WORDS_PER_PAGE_ESTIMATE));
  const exhibitPages = exhibitIndex.reduce((sum, ex) => sum + ex.pageCount, 0);
  const totalEstimatedPages = narrativeEstimatedPages + exhibitPages;
  const withinPageBudget = totalEstimatedPages <= maxPagesBudget;
  const withinWordGuideline = summaryWordCount <= RECOMMENDED_MAX_SUMMARY_WORDS;

  const budgetCheck = {
    wordCount,
    summaryWordCount,
    recommendedMaxSummaryWords: RECOMMENDED_MAX_SUMMARY_WORDS,
    narrativeEstimatedPages,
    exhibitPages,
    totalEstimatedPages,
    maxPagesBudget,
    withinPageBudget,
    withinWordGuideline,
    status: withinPageBudget && withinWordGuideline ? 'within_budget' : 'over_budget',
    guidance: withinPageBudget
      ? `Packet fits cleanly within the ${maxPagesBudget}-page issuer review budget (${totalEstimatedPages}/${maxPagesBudget} estimated pages, ${wordCount} narrative words).`
      : `Packet exceeds the ${maxPagesBudget}-page target (${totalEstimatedPages}/${maxPagesBudget} estimated pages) — trim redundant exhibit pages so issuer analysts see core proof on pages 1-3.`,
  };

  const structured = {
    packetHeader: {
      orderId,
      merchantName,
      ...(billingDescriptor ? { billingDescriptor } : {}),
      network,
      reasonCode: playbook.code,
      canonicalCategory: playbook.canonicalCategory,
      orderDate: orderDate.isoDate,
      ...(disputeDate ? { disputeDate: disputeDate.isoDate } : {}),
      orderAmountCents: bigIntToSafeNumber(orderAmountCents, 'orderAmountCents'),
      orderAmountUsd: centsToUsd(orderAmountCents),
      orderAmountFormatted,
      currency,
    },
    executiveSummary,
    chronologicalTimeline,
    rebuttalBullets,
    exhibitIndex,
    budgetCheck,
    missingFactWarnings,
    fabricationGuard: {
      strictFactualMode: true,
      fabricatedFieldsCount: 0,
      groundedFactsCount,
    },
    formattedPacketMarkdown,
  };

  const warningsSection =
    missingFactWarnings.length > 0
      ? `\n\nMissing-Fact Warnings (${missingFactWarnings.length}):\n${missingFactWarnings
          .map((w) => `- [${w.severity.toUpperCase()}] ${w.field}: ${w.reason}`)
          .join('\n')}`
      : '\n\nMissing-Fact Warnings: 0 (all core factual fields supplied).';

  const summaryText = `${formattedPacketMarkdown}\n\nBudget Check: ${budgetCheck.guidance}${warningsSection}`;

  return { summaryText, structured };
}
