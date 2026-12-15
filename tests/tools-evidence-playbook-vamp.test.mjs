import test from 'node:test';
import assert from 'node:assert/strict';

import { DomainError } from '../src/lib/common.mjs';
import { scoreDisputeEvidencePack } from '../src/tools/score-dispute-evidence-pack.mjs';
import {
  SUPPORTED_REASON_CODES,
  lookupReasonCodePlaybook,
} from '../src/tools/lookup-reason-code-playbook.mjs';
import { calculateVampChargebackRisk } from '../src/tools/calculate-vamp-chargeback-risk.mjs';

test('score_dispute_evidence_pack: Visa 10.4 CE 3.0 ready vs partial missing IP/device', () => {
  const ready = scoreDisputeEvidencePack({
    network: 'visa',
    disputeCategory: 'fraudulent',
    reasonCode: '10.4',
    orderType: 'physical',
    orderAmountUsd: 320,
    evidence: {
      avsMatch: true,
      cvvMatch: true,
      carrierTrackingDelivered: true,
      deliveryGpsPhoto: true,
      billingShippingMatch: true,
      ipAddressMatch: true,
      deviceFingerprintMatch: true,
      priorUndisputedOrdersCount: 2,
      priorOrdersWithin120To365Days: true,
      ce3MatchingElementsCount: 3,
    },
  });

  assert.equal(ready.structured.visaCe3Readiness.ready, true);
  assert.equal(ready.structured.visaCe3Readiness.status, 'ready');
  assert.ok(ready.structured.score >= 88);
  assert.equal(ready.structured.winLikelihoodTier, 'very_high');
  assert.ok(ready.structured.missingHighImpactProofs.some((m) => m.signal === 'signatureConfirmation'));

  // Missing IP AND device fails CE 3.0 even with 2 prior orders in window + 2 other elements
  const noIpOrDevice = scoreDisputeEvidencePack({
    network: 'visa',
    disputeCategory: 'fraudulent',
    reasonCode: '10.4',
    orderType: 'physical',
    evidence: {
      avsMatch: true,
      billingShippingMatch: true,
      ipAddressMatch: false,
      deviceFingerprintMatch: false,
      priorUndisputedOrdersCount: 3,
      priorOrdersWithin120To365Days: true,
      ce3MatchingElementsCount: 2,
    },
  });

  assert.equal(noIpOrDevice.structured.visaCe3Readiness.ready, false);
  assert.equal(noIpOrDevice.structured.visaCe3Readiness.checklist.atLeastOneIpOrDeviceMatch, false);
  assert.equal(noIpOrDevice.structured.visaCe3Readiness.status, 'partial');
});

test('score_dispute_evidence_pack: physical PNR without delivery proof caps score at 45; Visa 10.5 caps at 30', () => {
  const pnrMissingDelivery = scoreDisputeEvidencePack({
    network: 'visa',
    disputeCategory: 'product_not_received',
    reasonCode: '13.1',
    orderType: 'physical',
    evidence: {
      carrierTrackingDelivered: false,
      signatureConfirmation: true,
      deliveryGpsPhoto: true,
      billingShippingMatch: true,
      customerCommunications: true,
      avsMatch: true,
      refundPolicyAccepted: true,
      ipAddressMatch: true,
    },
  });

  assert.equal(pnrMissingDelivery.structured.score, 45);
  assert.equal(pnrMissingDelivery.structured.grade, 'F');
  assert.ok(pnrMissingDelivery.structured.scoreCapApplied);

  const visa105 = scoreDisputeEvidencePack({
    network: 'visa',
    disputeCategory: 'fraudulent',
    reasonCode: '10.5',
    orderType: 'digital',
    evidence: {
      serviceOrDigitalUsageLogs: true,
      ipAddressMatch: true,
      deviceFingerprintMatch: true,
      avsMatch: true,
      cvvMatch: true,
      customerCommunications: true,
    },
  });

  assert.equal(visa105.structured.score, 30);
  assert.equal(visa105.structured.visaCe3Readiness.applicable, false);
});

test('lookup_reason_code_playbook: all 22 required Visa, Mastercard, Amex & Stripe/Shopify codes resolve cleanly', () => {
  const requiredCodes = [
    '10.4', '10.5', '13.1', '13.2', '13.3', '13.6', '13.7',
    '4837', '4853', '4855', '4863', '4841',
    'F29', 'C08', 'C31', 'C28',
    'fraudulent', 'product_not_received', 'product_unacceptable',
    'subscription_canceled', 'duplicate', 'credit_not_processed',
  ];

  assert.equal(SUPPORTED_REASON_CODES.length, 22);
  for (const code of requiredCodes) {
    const res = lookupReasonCodePlaybook({ codeOrCategory: code });
    assert.equal(res.structured.code, code);
    assert.ok(res.structured.mandatoryEvidenceChecklist.length >= 3, `${code} checklist`);
    assert.ok(res.structured.autoLossPitfalls.length >= 2, `${code} pitfalls`);
    assert.ok(res.structured.responseWindows.networkRepresentmentDays >= 20, `${code} window`);
  }

  // Amex tight 20-day window & Mastercard 45-day window verification
  assert.equal(lookupReasonCodePlaybook({ codeOrCategory: 'Amex F29' }).structured.responseWindows.networkRepresentmentDays, 20);
  assert.equal(lookupReasonCodePlaybook({ codeOrCategory: 'MC 4837' }).structured.responseWindows.networkRepresentmentDays, 45);
  assert.equal(lookupReasonCodePlaybook({ codeOrCategory: '10.4' }).structured.visaCe3.applicable, true);
  assert.equal(lookupReasonCodePlaybook({ codeOrCategory: '10.5' }).structured.visaCe3.applicable, false);
  assert.equal(lookupReasonCodePlaybook({ codeOrCategory: 'fraudulent', network: 'shopify_payments' }).structured.network, 'shopify_payments');

  // Prototype pollution & unknown / mismatch errors
  assert.throws(
    () => lookupReasonCodePlaybook({ codeOrCategory: '__proto__' }),
    (err) => err instanceof DomainError && err.code === 'UNKNOWN_REASON_CODE',
  );
  assert.throws(
    () => lookupReasonCodePlaybook({ codeOrCategory: '10.4', network: 'mastercard' }),
    (err) => err instanceof DomainError && err.code === 'NETWORK_CODE_MISMATCH',
  );
});

test('calculate_vamp_chargeback_risk: exact BigInt threshold boundaries for VAMP (0.9%/1.5%/2.2%), MC ECP (1.5% & >=100), and Stripe (0.75%/1.0%)', () => {
  // Exact boundary test: 1000 tx, 8 combined = 0.80% (< 0.9% -> headroom 0, next event breaches!)
  const justBelowStandard = calculateVampChargebackRisk({
    monthlySettledTransactions: 1000,
    monthlyTc40FraudCount: 1,
    monthlyTc15DisputeCount: 7,
    averageOrderValueUsd: 50,
    disputeFeeUsd: 15,
    cogsPct: 30,
  });
  assert.equal(justBelowStandard.structured.visaVamp.ratioBps, 80);
  assert.equal(justBelowStandard.structured.visaVamp.thresholds.standard0_9pct.breached, false);
  assert.equal(justBelowStandard.structured.visaVamp.thresholds.standard0_9pct.maxEventsStrictlyBelow, 8);
  assert.equal(justBelowStandard.structured.visaVamp.thresholds.standard0_9pct.headroomRemaining, 0);
  assert.equal(justBelowStandard.structured.visaVamp.thresholds.standard0_9pct.eventsToBreach, 1);
  // Stripe 0.75% on 1000 tx -> 7/1000 = 0.70% < 0.75% (max strictly below = 7, headroom 0, 1 more hits 0.80%!)
  assert.equal(justBelowStandard.structured.processorAlertBands.status, 'healthy');
  assert.equal(justBelowStandard.structured.processorAlertBands.thresholds.earlyWarning0_75pct.breached, false);
  assert.equal(justBelowStandard.structured.processorAlertBands.thresholds.earlyWarning0_75pct.headroomRemaining, 0);

  // Exact breach at 0.90% (9 / 1000) below min count 1500
  const exact09 = calculateVampChargebackRisk({
    monthlySettledTransactions: 1000,
    monthlyTc40FraudCount: 1,
    monthlyTc15DisputeCount: 8,
    averageOrderValueUsd: 4.52,
    disputeFeeUsd: 1.13,
  });
  assert.equal(exact09.structured.visaVamp.ratioBps, 90);
  assert.equal(exact09.structured.visaVamp.thresholds.standard0_9pct.breached, true);
  assert.equal(exact09.structured.visaVamp.enforcementStatus, 'ratio_breached_below_min_count');
  assert.equal(exact09.structured.processorAlertBands.status, 'early_warning');
  // Exact BigInt check: 8 * ($4.52 + $1.13) = 8 * 565 = 4520 cents!
  assert.equal(exact09.structured.monthlyDirectLoss.disputedGmvCents, 3616);
  assert.equal(exact09.structured.monthlyDirectLoss.totalDisputeFeesCents, 904);
  assert.equal(exact09.structured.monthlyDirectLoss.totalMonthlyDirectLossCents, 4520);

  // Mastercard ECP exact boundary: 100 disputes on 6,666 tx -> 100/6666 = 1.50015% >= 1.5% & >= 100 => ecm_breach
  const ecpBreach = calculateVampChargebackRisk({
    monthlySettledTransactions: 6666,
    monthlyTc40FraudCount: 50,
    monthlyTc15DisputeCount: 100,
    averageOrderValueUsd: 80,
    disputeFeeUsd: 15,
    averageCogsPerOrderUsd: 22.5,
  });
  assert.equal(ecpBreach.structured.mastercardEcp.meetsMinDisputeCount100, true);
  assert.equal(ecpBreach.structured.mastercardEcp.status, 'ecm_breach');
  assert.equal(ecpBreach.structured.overallRiskTier, 'critical');
  assert.equal(ecpBreach.structured.monthlyDirectLoss.disputedGmvCents, 800000);
  assert.equal(ecpBreach.structured.monthlyDirectLoss.totalDisputeFeesCents, 150000);
  assert.equal(ecpBreach.structured.monthlyDirectLoss.lostCogsCents, 225000);
  assert.equal(ecpBreach.structured.monthlyDirectLoss.totalMonthlyDirectLossCents, 1175000);

  // Severe VAMP 2.2% enforcement: 2200 events on 100,000 tx
  const severeVamp = calculateVampChargebackRisk({
    monthlySettledTransactions: 100000,
    monthlyTc40FraudCount: 1200,
    monthlyTc15DisputeCount: 1000,
    averageOrderValueUsd: 100,
  });
  assert.equal(severeVamp.structured.visaVamp.ratioBps, 220);
  assert.equal(severeVamp.structured.visaVamp.enforcementStatus, 'severe_excessive_2_2pct_enforcement');
  assert.equal(severeVamp.structured.processorAlertBands.status, 'high_risk');
});

test('score_dispute_evidence_pack: covers digital goods, subscription_canceled, duplicate, and credit_not_processed categories', () => {
  const digitalPnr = scoreDisputeEvidencePack({
    network: 'stripe',
    disputeCategory: 'product_not_received',
    orderType: 'digital',
    evidence: {
      serviceOrDigitalUsageLogs: true,
      ipAddressMatch: true,
      deviceFingerprintMatch: true,
      customerCommunications: true,
      refundPolicyAccepted: true,
      avsMatch: true,
    },
  });
  assert.equal(digitalPnr.structured.score, 100);
  assert.equal(digitalPnr.structured.grade, 'A');
  assert.equal(digitalPnr.structured.missingHighImpactProofs.length, 0);

  const dupNoProof = scoreDisputeEvidencePack({
    network: 'shopify_payments',
    disputeCategory: 'duplicate',
    evidence: {
      duplicateDistinctOrderProof: false,
      carrierTrackingDelivered: true,
      customerCommunications: true,
      avsMatch: true,
      cvvMatch: true,
      refundPolicyAccepted: true,
    },
  });
  assert.equal(dupNoProof.structured.score, 45);
  assert.ok(dupNoProof.structured.scoreCapApplied);

  const subCanceled = scoreDisputeEvidencePack({
    network: 'visa',
    disputeCategory: 'subscription_canceled',
    reasonCode: '13.2',
    orderType: 'subscription',
    evidence: {
      cancellationPolicyDisclosed: true,
      serviceOrDigitalUsageLogs: true,
      customerCommunications: true,
      refundPolicyAccepted: true,
      priorUndisputedOrdersCount: 3,
    },
  });
  assert.equal(subCanceled.structured.score, 100);
  assert.equal(subCanceled.structured.grade, 'A');

  const creditNotProcessed = scoreDisputeEvidencePack({
    network: 'visa',
    disputeCategory: 'credit_not_processed',
    reasonCode: '13.6',
    evidence: {
      refundOrCreditProof: true,
      refundPolicyAccepted: true,
      customerCommunications: true,
    },
  });
  assert.equal(creditNotProcessed.structured.score, 82);
  assert.equal(creditNotProcessed.structured.grade, 'B');
});

test('score_dispute_evidence_pack: rejects invalid network, negative orderAmountUsd, and missing evidence object', () => {
  assert.throws(
    () => scoreDisputeEvidencePack({ network: 'bogus', disputeCategory: 'fraudulent', evidence: {} }),
    (err) => err instanceof DomainError && err.code === 'INVALID_NETWORK',
  );
  assert.throws(
    () => scoreDisputeEvidencePack({ network: 'visa', disputeCategory: 'fraudulent', orderAmountUsd: -5, evidence: {} }),
    (err) => err instanceof DomainError && err.code === 'INVALID_AMOUNT',
  );
  assert.throws(
    () => scoreDisputeEvidencePack({ network: 'visa', disputeCategory: 'fraudulent' }),
    (err) => err instanceof DomainError && err.code === 'MISSING_EVIDENCE_OBJECT',
  );
});

test('calculate_vamp_chargeback_risk: supports separate Visa/Mastercard denominators, zero disputes, and rejects invalid inputs', () => {
  const splitDenom = calculateVampChargebackRisk({
    monthlySettledTransactions: 50000,
    visaSettledTransactions: 20000,
    mastercardSettledTransactions: 10000,
    monthlyTc40FraudCount: 100,
    monthlyTc15DisputeCount: 160,
    disputedGmvUsd: 12450.5,
    disputeFeeUsd: 15,
    cogsPct: 20,
  });
  // Visa: 260 / 20000 = 1.30% (130 bps -> above standard 0.9%, below min count 1500)
  assert.equal(splitDenom.structured.visaVamp.ratioBps, 130);
  assert.equal(splitDenom.structured.visaVamp.enforcementStatus, 'ratio_breached_below_min_count');
  // Mastercard: 160 / 10000 = 1.60% (160 bps >= 1.5% AND >= 100 -> ecm_breach)
  assert.equal(splitDenom.structured.mastercardEcp.ratioBps, 160);
  assert.equal(splitDenom.structured.mastercardEcp.status, 'ecm_breach');
  // Stripe blended: 160 / 50000 = 0.32% (32 bps -> healthy)
  assert.equal(splitDenom.structured.processorAlertBands.disputeRatioBps, 32);
  assert.equal(splitDenom.structured.processorAlertBands.status, 'healthy');

  const zeroDisputes = calculateVampChargebackRisk({
    monthlySettledTransactions: 5000,
    monthlyTc40FraudCount: 0,
    monthlyTc15DisputeCount: 0,
  });
  assert.equal(zeroDisputes.structured.overallRiskTier, 'low');
  assert.equal(zeroDisputes.structured.monthlyDirectLoss.totalMonthlyDirectLossCents, 0);

  assert.throws(
    () => calculateVampChargebackRisk({ monthlySettledTransactions: 0, monthlyTc15DisputeCount: 1, averageOrderValueUsd: 50 }),
    (err) => err instanceof DomainError && err.code === 'INTEGER_OUT_OF_RANGE',
  );
  assert.throws(
    () => calculateVampChargebackRisk({ monthlySettledTransactions: 1000, monthlyTc15DisputeCount: 5 }),
    (err) => err instanceof DomainError && err.code === 'MISSING_ORDER_VALUE',
  );
});
