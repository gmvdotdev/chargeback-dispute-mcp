import test from 'node:test';
import assert from 'node:assert/strict';

import { DomainError } from '../src/lib/common.mjs';
import { triageFriendlyFraudSignals } from '../src/tools/triage-friendly-fraud-signals.mjs';
import { generateRepresentmentNarrative } from '../src/tools/generate-representment-narrative.mjs';
import { calculateDisputeFightRoi } from '../src/tools/calculate-dispute-fight-roi.mjs';

test('triage_friendly_fraud_signals: exact 120-365 day Visa CE 3.0 window boundaries (119d & 366d rejected, 120d & 365d accepted)', () => {
  // Reference disputeDate: 2026-12-01
  // 2026-08-03 is 120 days prior (PASS); 2025-12-01 is 365 days prior (PASS)
  // 2026-08-04 is 119 days prior (FAIL); 2025-11-30 is 366 days prior (FAIL)
  const boundaryPass = triageFriendlyFraudSignals({
    network: 'visa',
    disputeCategory: 'fraudulent',
    reasonCode: '10.4',
    orderDate: '2026-11-10',
    disputeDate: '2026-12-01',
    telemetry: {
      billingShippingMatch: true,
      avsMatch: true,
      cvvMatch: true,
      ipMatchesPriorOrders: true,
      accountIdMatchesPrior: true,
      priorUndisputedOrderDates: ['2026-08-03', '2025-12-01'],
      carrierDelivered: true,
      buyerContactedSupportFirst: false,
    },
  });

  assert.equal(boundaryPass.structured.visaCe3Eligible, true);
  assert.equal(boundaryPass.structured.visaCe3Criteria.qualifyingHistoricalOrdersCount, 2);
  assert.equal(boundaryPass.structured.classification, 'likely_friendly_fraud');
  assert.equal(boundaryPass.structured.recommendedAction, 'ce3_deflect');

  // 119d and 366d must NOT qualify for CE 3.0
  const boundaryFail = triageFriendlyFraudSignals({
    network: 'visa',
    disputeCategory: 'fraudulent',
    reasonCode: '10.4',
    orderDate: '2026-11-10',
    disputeDate: '2026-12-01',
    telemetry: {
      billingShippingMatch: true,
      avsMatch: true,
      cvvMatch: true,
      ipMatchesPriorOrders: true,
      accountIdMatchesPrior: true,
      priorUndisputedOrderDates: ['2026-08-04', '2025-11-30'],
      carrierDelivered: true,
      buyerContactedSupportFirst: false,
    },
  });

  assert.equal(boundaryFail.structured.visaCe3Eligible, false);
  assert.equal(boundaryFail.structured.visaCe3Criteria.qualifyingHistoricalOrdersCount, 0);
  assert.equal(boundaryFail.structured.recommendedAction, 'fight_representment');

  // CE 3.0 requires IP or device match (accountId + shippingAddress alone fails!)
  const noIpDevice = triageFriendlyFraudSignals({
    network: 'visa',
    disputeCategory: 'fraudulent',
    reasonCode: '10.4',
    disputeDate: '2026-12-01',
    telemetry: {
      accountIdMatchesPrior: true,
      shippingAddressMatchesPrior: true,
      ipMatchesPriorOrders: false,
      deviceFingerprintMatchesPrior: false,
      priorUndisputedOrderDates: ['2026-07-01', '2026-02-01'],
    },
  });

  assert.equal(noIpDevice.structured.visaCe3Eligible, false);
  assert.equal(noIpDevice.structured.visaCe3Criteria.hasRequiredIpOrDeviceMatch, false);
});

test('triage_friendly_fraud_signals: distinguishes likely_true_fraud and merchant_error_fulfillment', () => {
  const trueFraud = triageFriendlyFraudSignals({
    network: 'mastercard',
    disputeCategory: 'fraudulent',
    reasonCode: '4837',
    telemetry: {
      billingShippingMatch: false,
      avsMatch: false,
      cvvMatch: false,
      ipMatchesBillingGeo: false,
      accountAgeDays: 0,
      priorUndisputedOrdersCount: 0,
      highRiskVelocityOrProxy: true,
      carrierDelivered: true,
    },
  });
  assert.equal(trueFraud.structured.classification, 'likely_true_fraud');
  assert.equal(trueFraud.structured.recommendedAction, 'accept_and_refund');
  assert.equal(trueFraud.structured.visaCe3Eligible, false);

  const merchantError = triageFriendlyFraudSignals({
    network: 'visa',
    disputeCategory: 'product_not_received',
    reasonCode: '13.1',
    telemetry: {
      billingShippingMatch: true,
      avsMatch: true,
      carrierDelivered: false,
      buyerContactedSupportFirst: true,
      supportUnresolvedOrMerchantDefect: true,
      shipmentDelayedOrLost: true,
    },
  });
  assert.equal(merchantError.structured.classification, 'merchant_error_fulfillment');
  assert.equal(merchantError.structured.recommendedAction, 'accept_and_refund');
});

test('generate_representment_narrative: strictly non-fabricating with sparse inputs and emits accurate missing-fact warnings', () => {
  const sparse = generateRepresentmentNarrative({
    orderId: 'ORD-1009',
    merchantName: 'Atelier Goods Co',
    orderDate: '2026-10-12',
    orderAmountUsd: 145.75,
    network: 'visa',
    reasonCode: '13.1',
  });

  assert.equal(sparse.structured.fabricationGuard.strictFactualMode, true);
  assert.equal(sparse.structured.fabricationGuard.fabricatedFieldsCount, 0);
  assert.equal(sparse.structured.chronologicalTimeline.length, 1);
  assert.equal(sparse.structured.chronologicalTimeline[0].date, '2026-10-12');
  // Must NOT fabricate tracking numbers, IPs, delivery dates, or signed-by claims
  assert.equal(sparse.structured.formattedPacketMarkdown.includes('Tracking:'), false);
  assert.equal(sparse.structured.formattedPacketMarkdown.includes('Delivered:'), false);
  assert.equal(sparse.structured.formattedPacketMarkdown.includes('Signed by:'), false);
  assert.equal(sparse.structured.formattedPacketMarkdown.includes('Checkout IP:'), false);
  // Must warn about missing tracking/delivery & exhibits
  assert.ok(sparse.structured.missingFactWarnings.some((w) => w.field.includes('trackingNumber')));
  assert.ok(sparse.structured.missingFactWarnings.some((w) => w.field === 'exhibits'));

  // Reject impossible calendar date & disputeDate preceding orderDate
  assert.throws(
    () =>
      generateRepresentmentNarrative({
        orderId: 'ORD-BAD',
        merchantName: 'Atelier',
        orderDate: '2026-10-15',
        disputeDate: '2026-10-10',
        orderAmountUsd: 50,
        network: 'visa',
        reasonCode: '13.1',
      }),
    (err) => err instanceof DomainError && err.code === 'INVALID_DATE_ORDER',
  );
});

test('calculate_dispute_fight_roi: exact BigInt math across non-refundable fee, refundable fee, accept-optimal, and RDR-optimal scenarios', () => {
  // 1. Refundable dispute fee lowers breakeven win rate: L / (A + F) = 2000 / 11500 = 1739 bps (17.39%)
  const refundable = calculateDisputeFightRoi({
    orderAmountUsd: 100,
    disputeFeeUsd: 15,
    disputeFeeNonRefundable: false,
    cogsUsd: 25,
    shippingCostUsd: 5,
    opsLaborCostUsd: 20,
    estimatedWinRatePct: 50,
  });
  assert.equal(refundable.structured.strategies.fight.recoverableOnWinCents, 11500);
  assert.equal(refundable.structured.breakeven.vsAccept.winRateBps, 1739);
  assert.equal(refundable.structured.breakeven.vsAccept.winRatePct, 17.39);
  assert.equal(refundable.structured.strategies.accept.netEvCents, -4500);
  // Fight EV: -(25+5+15+20) + 50% * 115 = -6500 + 5750 = -750 cents
  assert.equal(refundable.structured.strategies.fight.netEvCents, -750);
  assert.equal(refundable.structured.comparison.recommendedStrategy, 'fight');

  // 2. Low-value order with high ops labor -> Accept wins (breakeven > 100% unachievable)
  const acceptWins = calculateDisputeFightRoi({
    orderAmountUsd: 18,
    disputeFeeUsd: 15,
    disputeFeeNonRefundable: true,
    cogsUsd: 4.52,
    shippingCostUsd: 1.13,
    opsLaborCostUsd: 25,
    estimatedWinRatePct: 80,
  });
  // Exact BigInt C+S = 452 + 113 = 565 cents; Accept EV = -(565 + 1500) = -2065 cents
  assert.equal(acceptWins.structured.strategies.accept.netEvCents, -2065);
  assert.equal(acceptWins.structured.breakeven.vsAccept.achievable, false);
  assert.equal(acceptWins.structured.comparison.recommendedStrategy, 'accept');

  // 3. Pre-dispute RDR alert wins when low win rate & high dispute fee / VAMP penalty avoided
  const rdrWins = calculateDisputeFightRoi({
    orderAmountUsd: 75,
    disputeFeeUsd: 25,
    disputeFeeNonRefundable: true,
    cogsUsd: 15,
    shippingCostUsd: 5,
    opsLaborCostUsd: 20,
    rdrAlertFeeUsd: 29,
    vampPenaltyAvoidedUsd: 30,
    estimatedWinRatePct: 20,
  });
  // Accept EV: -(2000 + 2500) = -4500
  // Fight EV:  -(2000 + 2500 + 2000) + 20% * 7500 = -6500 + 1500 = -5000
  // RDR EV:    -(2000 + 2900) + 3000 = -1900
  assert.equal(rdrWins.structured.strategies.accept.netEvCents, -4500);
  assert.equal(rdrWins.structured.strategies.fight.netEvCents, -5000);
  assert.equal(rdrWins.structured.strategies.preDisputeAlert.netEvCents, -1900);
  assert.equal(rdrWins.structured.comparison.recommendedStrategy, 'pre_dispute_alert');
  assert.equal(rdrWins.structured.comparison.worstStrategy, 'fight');
  assert.equal(rdrWins.structured.comparison.savingsVsWorstCents, 3100);
});

test('triage_friendly_fraud_signals: rejects inconsistent prior order counts, missing reference date, and non-Visa CE 3.0', () => {
  const mastercardNotCe3 = triageFriendlyFraudSignals({
    network: 'mastercard',
    disputeCategory: 'fraudulent',
    reasonCode: '4837',
    disputeDate: '2026-12-01',
    telemetry: {
      ipMatchesPriorOrders: true,
      deviceFingerprintMatchesPrior: true,
      priorUndisputedOrderDates: ['2026-07-01', '2026-03-01'],
      carrierDelivered: true,
      avsMatch: true,
      cvvMatch: true,
      billingShippingMatch: true,
    },
  });
  assert.equal(mastercardNotCe3.structured.visaCe3Eligible, false);
  assert.equal(mastercardNotCe3.structured.classification, 'likely_friendly_fraud');
  assert.equal(mastercardNotCe3.structured.recommendedAction, 'fight_representment');

  assert.throws(
    () =>
      triageFriendlyFraudSignals({
        network: 'visa',
        telemetry: {
          priorUndisputedOrderDates: ['2026-06-01'],
        },
      }),
    (err) => err instanceof DomainError && err.code === 'MISSING_REFERENCE_DATE',
  );

  assert.throws(
    () =>
      triageFriendlyFraudSignals({
        network: 'visa',
        telemetry: {
          priorUndisputedOrdersCount: 1,
          priorUndisputedOrders120To365DaysCount: 2,
        },
      }),
    (err) => err instanceof DomainError && err.code === 'INCONSISTENT_PRIOR_ORDER_COUNTS',
  );
});

test('generate_representment_narrative: sorts chronological timeline across prior orders, flags over-budget exhibits, and cites exhibits cleanly', () => {
  const packet = generateRepresentmentNarrative({
    orderId: 'ORD-5501',
    merchantName: 'Peak Supply Co',
    billingDescriptor: 'PEAK*SUPPLY',
    orderDate: '2026-10-20',
    disputeDate: '2026-11-18',
    orderAmountUsd: 210.0,
    network: 'visa',
    reasonCode: '10.4',
    customerFacts: {
      accountCreatedDate: '2025-11-01',
      avsResult: 'Y',
      cvvResult: 'M',
      checkoutIp: '203.0.113.42',
      deviceId: 'dev_98a1bc',
      priorUndisputedOrders: [
        { orderId: 'ORD-4100', orderDate: '2026-06-01', amountUsd: 185.0, matchedElements: ['ip_address', 'device_id'] },
        { orderId: 'ORD-3012', orderDate: '2026-02-15', amountUsd: 160.0, matchedElements: ['ip_address', 'device_id'] },
      ],
    },
    fulfillmentFacts: {
      fulfillmentType: 'physical',
      carrier: 'FedEx',
      trackingNumber: '789012345678',
      shippedDate: '2026-10-21',
      deliveredDate: '2026-10-24',
    },
    exhibits: [
      { title: 'CE 3.0 Historical Order Bundle', category: 'ce3', description: 'Orders ORD-3012 and ORD-4100 logs', pageCount: 6 },
      { title: 'FedEx Signed POD', category: 'delivery', description: 'Tracking 789012345678 POD', pageCount: 5 },
    ],
    maxPagesBudget: 10,
  });

  // Chronological sorting: account created -> ORD-3012 -> ORD-4100 -> ORD-5501 -> shipped -> delivered -> dispute
  const dates = packet.structured.chronologicalTimeline.map((e) => e.date);
  assert.deepEqual(dates, [
    '2025-11-01',
    '2026-02-15',
    '2026-06-01',
    '2026-10-20',
    '2026-10-21',
    '2026-10-24',
    '2026-11-18',
  ]);
  assert.equal(packet.structured.budgetCheck.withinPageBudget, false);
  assert.equal(packet.structured.budgetCheck.status, 'over_budget');
  assert.ok(packet.structured.rebuttalBullets.some((b) => b.includes('[Exhibit A]')));
  assert.ok(packet.structured.rebuttalBullets.some((b) => b.includes('[Exhibit B]')));
});

test('generate_representment_narrative: Visa 13.3 with only productSummary never fabricates conformity and emits high missing-comparison warning', () => {
  const onlyProductSummary = generateRepresentmentNarrative({
    orderId: 'ORD-13301',
    merchantName: 'Atelier Goods Co',
    orderDate: '2026-10-10',
    disputeDate: '2026-10-29',
    orderAmountUsd: 249.0,
    network: 'visa',
    reasonCode: '13.3',
    fulfillmentFacts: {
      fulfillmentType: 'physical',
      carrier: 'UPS',
      trackingNumber: '1Z999AA10987654321',
      deliveredDate: '2026-10-14',
      productSummary: 'Ceramic Pour-Over Kettle 1.0L Matte Black (SKU: CPK-100-MB)',
    },
    policyFacts: {
      refundPolicySummary: '30-day return/replacement policy disclosed at checkout.',
    },
    communicationFacts: {
      buyerContactedMerchant: false,
    },
  });

  assert.equal(onlyProductSummary.structured.packetHeader.reasonCode, '13.3');
  assert.equal(onlyProductSummary.structured.packetHeader.canonicalCategory, 'product_unacceptable');
  assert.equal(onlyProductSummary.structured.fabricationGuard.strictFactualMode, true);
  assert.equal(onlyProductSummary.structured.fabricationGuard.fabricatedFieldsCount, 0);

  // Must NEVER fabricate an unsupported conformity claim
  assert.equal(onlyProductSummary.structured.formattedPacketMarkdown.includes('strictly matched the checkout description'), false);
  assert.equal(onlyProductSummary.structured.formattedPacketMarkdown.includes('Product Conformity:'), false);
  assert.equal(onlyProductSummary.structured.formattedPacketMarkdown.includes('Product Listing Comparison:'), false);
  assert.equal(onlyProductSummary.summaryText.includes('strictly matched the checkout description'), false);

  // Must neutrally state ONLY the supplied productSummary
  assert.ok(
    onlyProductSummary.structured.rebuttalBullets.includes(
      'Fulfilled Item Summary: Ceramic Pour-Over Kettle 1.0L Matte Black (SKU: CPK-100-MB).',
    ),
  );

  // Must emit a high missing-comparison-evidence warning (and NOT critical missing productSummary)
  assert.equal(
    onlyProductSummary.structured.missingFactWarnings.some((w) => w.field === 'fulfillmentFacts.productSummary'),
    false,
  );
  const comparisonWarning = onlyProductSummary.structured.missingFactWarnings.find(
    (w) => w.field === 'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits',
  );
  assert.ok(comparisonWarning, 'Expected missing-comparison-evidence warning when no comparison summary or product exhibit is supplied');
  assert.equal(comparisonWarning.severity, 'high');

  // Non-product exhibits (e.g. delivery POD only) must NOT clear the product comparison warning
  const withOnlyDeliveryExhibit = generateRepresentmentNarrative({
    orderId: 'ORD-13302',
    merchantName: 'Atelier Goods Co',
    orderDate: '2026-10-10',
    orderAmountUsd: 249.0,
    network: 'visa',
    reasonCode: '13.3',
    fulfillmentFacts: {
      productSummary: 'Ceramic Pour-Over Kettle 1.0L Matte Black (SKU: CPK-100-MB)',
    },
    policyFacts: {
      refundPolicySummary: '30-day return/replacement policy disclosed at checkout.',
    },
    communicationFacts: {
      buyerContactedMerchant: false,
    },
    exhibits: [
      { title: 'UPS Delivery POD', category: 'delivery', description: 'Carrier delivered scan', pageCount: 1 },
    ],
  });
  assert.ok(
    withOnlyDeliveryExhibit.structured.missingFactWarnings.some(
      (w) =>
        w.field === 'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits' &&
        w.severity === 'high',
    ),
  );
});

test('generate_representment_narrative: Visa 13.3 with checkoutListingComparisonSummary and product_description exhibit cites comparison and clears warning', () => {
  const comparisonText =
    'Checkout PDP screenshot lists 1.0L matte black ceramic body (SKU CPK-100-MB); warehouse pick/pack scan and pre-shipment QC inspection confirmed SKU CPK-100-MB matched listed capacity and finish';

  const withComparisonAndExhibit = generateRepresentmentNarrative({
    orderId: 'ORD-13303',
    merchantName: 'Atelier Goods Co',
    orderDate: '2026-10-10',
    disputeDate: '2026-10-29',
    orderAmountUsd: 249.0,
    network: 'visa',
    reasonCode: '13.3',
    fulfillmentFacts: {
      fulfillmentType: 'physical',
      carrier: 'UPS',
      trackingNumber: '1Z999AA10987654321',
      deliveredDate: '2026-10-14',
      productSummary: 'Ceramic Pour-Over Kettle 1.0L Matte Black (SKU: CPK-100-MB)',
      checkoutListingComparisonSummary: comparisonText,
    },
    policyFacts: {
      refundPolicySummary: '30-day return/replacement policy disclosed at checkout.',
    },
    communicationFacts: {
      buyerContactedMerchant: false,
    },
    exhibits: [
      {
        title: 'Checkout Product Listing & QC Spec Comparison',
        category: 'product_description',
        description: 'Timestamped PDP screenshot alongside SKU CPK-100-MB warehouse QC inspection record.',
        date: '2026-10-10',
        pageCount: 2,
      },
    ],
  });

  assert.ok(
    withComparisonAndExhibit.structured.rebuttalBullets.includes(
      `Product Listing Comparison: ${comparisonText}. [Exhibit A]`,
    ),
  );
  assert.equal(withComparisonAndExhibit.structured.formattedPacketMarkdown.includes('strictly matched the checkout description'), false);
  assert.equal(withComparisonAndExhibit.structured.formattedPacketMarkdown.includes('Fulfilled Item Summary:'), false);
  assert.equal(
    withComparisonAndExhibit.structured.missingFactWarnings.some(
      (w) => w.field === 'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits',
    ),
    false,
  );
  assert.equal(withComparisonAndExhibit.structured.missingFactWarnings.length, 0);
  assert.equal(withComparisonAndExhibit.structured.fabricationGuard.fabricatedFieldsCount, 0);

  // Supplying a product_description exhibit WITHOUT checkoutListingComparisonSummary still stays neutral and clears warning
  const exhibitWithoutComparisonText = generateRepresentmentNarrative({
    orderId: 'ORD-13304',
    merchantName: 'Atelier Goods Co',
    orderDate: '2026-10-10',
    orderAmountUsd: 249.0,
    network: 'visa',
    reasonCode: '13.3',
    fulfillmentFacts: {
      productSummary: 'Ceramic Pour-Over Kettle 1.0L Matte Black (SKU: CPK-100-MB)',
    },
    policyFacts: {
      refundPolicySummary: '30-day return/replacement policy disclosed at checkout.',
    },
    communicationFacts: {
      buyerContactedMerchant: false,
    },
    exhibits: [
      {
        title: 'Checkout PDP Listing Capture',
        category: 'product_description',
        description: 'Product listing screenshot archived at checkout.',
        pageCount: 1,
      },
    ],
  });
  assert.ok(
    exhibitWithoutComparisonText.structured.rebuttalBullets.includes(
      'Fulfilled Item Summary: Ceramic Pour-Over Kettle 1.0L Matte Black (SKU: CPK-100-MB). [Exhibit A]',
    ),
  );
  assert.equal(
    exhibitWithoutComparisonText.structured.formattedPacketMarkdown.includes('strictly matched the checkout description'),
    false,
  );
  assert.equal(
    exhibitWithoutComparisonText.structured.missingFactWarnings.some(
      (w) => w.field === 'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits',
    ),
    false,
  );

  // Supplying checkoutListingComparisonSummary WITHOUT productSummary still keeps critical warning for productSummary
  const comparisonWithoutProductSummary = generateRepresentmentNarrative({
    orderId: 'ORD-13305',
    merchantName: 'Atelier Goods Co',
    orderDate: '2026-10-10',
    orderAmountUsd: 249.0,
    network: 'visa',
    reasonCode: '13.3',
    fulfillmentFacts: {
      checkoutListingComparisonSummary: comparisonText,
    },
    policyFacts: {
      refundPolicySummary: '30-day return/replacement policy disclosed at checkout.',
    },
    communicationFacts: {
      buyerContactedMerchant: false,
    },
  });
  assert.ok(
    comparisonWithoutProductSummary.structured.rebuttalBullets.includes(
      `Product Listing Comparison: ${comparisonText}.`,
    ),
  );
  assert.ok(
    comparisonWithoutProductSummary.structured.missingFactWarnings.some(
      (w) => w.field === 'fulfillmentFacts.productSummary' && w.severity === 'critical',
    ),
  );
  assert.equal(
    comparisonWithoutProductSummary.structured.missingFactWarnings.some(
      (w) => w.field === 'fulfillmentFacts.checkoutListingComparisonSummary / product exhibits',
    ),
    false,
  );
});

test('calculate_dispute_fight_roi: handles zero-labor breakeven, exact tie-breaking, and rejects out-of-range win rate or NaN', () => {
  const zeroLabor = calculateDisputeFightRoi({
    orderAmountUsd: 50,
    disputeFeeUsd: 15,
    opsLaborCostUsd: 0,
    estimatedWinRatePct: 1,
  });
  assert.equal(zeroLabor.structured.breakeven.vsAccept.winRateBps, 0);
  assert.equal(zeroLabor.structured.comparison.recommendedStrategy, 'fight');

  // Exact tie between fight and accept (p = 20%, L = $20, A = $100 non-ref -> both EV = -$15) -> tie-breaker prefers accept
  const exactTie = calculateDisputeFightRoi({
    orderAmountUsd: 100,
    disputeFeeUsd: 15,
    disputeFeeNonRefundable: true,
    opsLaborCostUsd: 20,
    estimatedWinRatePct: 20,
  });
  assert.equal(exactTie.structured.strategies.fight.netEvCents, exactTie.structured.strategies.accept.netEvCents);
  assert.equal(exactTie.structured.comparison.recommendedStrategy, 'accept');

  assert.throws(
    () => calculateDisputeFightRoi({ orderAmountUsd: 100, estimatedWinRatePct: 105 }),
    (err) => err instanceof DomainError && err.code === 'OUT_OF_RANGE_PERCENTAGE',
  );
  assert.throws(
    () => calculateDisputeFightRoi({ orderAmountUsd: Number.NaN, estimatedWinRatePct: 50 }),
    (err) => err instanceof DomainError && err.code === 'INVALID_NUMBER',
  );
});
