import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { buildToolError, buildToolSuccess } from './lib/common.mjs';
import {
  EVIDENCE_DISPUTE_CATEGORIES,
  ORDER_TYPES,
  SUPPORTED_NETWORKS,
  scoreDisputeEvidencePack,
} from './tools/score-dispute-evidence-pack.mjs';
import {
  PLAYBOOK_NETWORKS,
  lookupReasonCodePlaybook,
} from './tools/lookup-reason-code-playbook.mjs';
import { calculateVampChargebackRisk } from './tools/calculate-vamp-chargeback-risk.mjs';
import {
  TRIAGE_DISPUTE_CATEGORIES,
  TRIAGE_NETWORKS,
  triageFriendlyFraudSignals,
} from './tools/triage-friendly-fraud-signals.mjs';
import {
  NARRATIVE_NETWORKS,
  generateRepresentmentNarrative,
} from './tools/generate-representment-narrative.mjs';
import { calculateDisputeFightRoi } from './tools/calculate-dispute-fight-roi.mjs';

export function readPackageVersion() {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed.version === 'string' ? parsed.version : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export const SERVER_NAME = 'gmv-chargeback-dispute-mcp';
export const SERVER_VERSION = readPackageVersion();

function readOnlyAnnotations(title) {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

function runTool(fn, args) {
  try {
    return buildToolSuccess(fn(args));
  } catch (err) {
    return buildToolError(err);
  }
}

/**
 * Create and configure the 100% offline GMV Chargeback & Dispute Ops MCP server.
 * All 6 tools execute deterministically in local memory using exact BigInt math and zero network calls.
 */
export function createChargebackDisputeServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // 1. score_dispute_evidence_pack
  server.registerTool(
    'score_dispute_evidence_pack',
    {
      title: 'Score Merchant Representment Evidence Pack',
      description:
        'Score merchant chargeback representment evidence completeness (0-100, grade A-F, win-likelihood tier, Visa Compelling Evidence 3.0 readiness, and itemized missing high-impact proofs) from dispute network/category, order type, and available verification/delivery/policy/usage signals.',
      inputSchema: {
        network: z
          .enum(SUPPORTED_NETWORKS)
          .default('visa')
          .describe('Card network or payment processor: "visa", "mastercard", "amex", "discover", "stripe", or "shopify_payments".'),
        disputeCategory: z
          .enum(EVIDENCE_DISPUTE_CATEGORIES)
          .describe('Dispute category: "fraudulent", "product_not_received", "product_unacceptable", "subscription_canceled", "duplicate", "credit_not_processed", or "general".'),
        reasonCode: z
          .string()
          .optional()
          .describe('Optional specific card network reason code (e.g. "10.4", "13.1", "4837", "4853", "F29") to refine CE 3.0 & rule caps.'),
        orderType: z
          .enum(ORDER_TYPES)
          .default('physical')
          .describe('Fulfillment type: "physical", "digital", "subscription", or "service" (default "physical").'),
        orderAmountUsd: z
          .number()
          .optional()
          .describe('Optional disputed order amount in USD (> 0); orders >= $250 elevate recipient signature weight on physical deliveries.'),
        evidence: z
          .object({
            avsMatch: z.boolean().optional().describe('Gateway AVS address match (Y/M).'),
            cvvMatch: z.boolean().optional().describe('Gateway CVV/CVC security code match.'),
            threeDsAuthenticated: z.boolean().optional().describe('EMV 3D Secure (3DS2 / SafeKey / Identity Check) authentication proof.'),
            carrierTrackingDelivered: z.boolean().optional().describe('Static carrier tracking screenshot showing confirmed Delivered status.'),
            deliveryGpsPhoto: z.boolean().optional().describe('Carrier GPS delivery coordinates or doorstep photo POD.'),
            signatureConfirmation: z.boolean().optional().describe('Recipient signature confirmation on delivery.'),
            billingShippingMatch: z.boolean().optional().describe('Billing and shipping addresses match.'),
            ipAddressMatch: z.boolean().optional().describe('Checkout IP address matches billing geo / historical account logins.'),
            deviceFingerprintMatch: z.boolean().optional().describe('Device ID/fingerprint matches cardholder account history.'),
            priorUndisputedOrdersCount: z.number().int().optional().describe('Count of prior undisputed settled orders on same payment credential.'),
            priorOrdersWithin120To365Days: z.boolean().optional().describe('True when >= 2 prior undisputed orders settled 120-365 days prior to dispute date (Visa CE 3.0 window).'),
            ce3MatchingElementsCount: z.number().int().optional().describe('Count (0-4) of matching Visa CE 3.0 core elements across historical + disputed orders (IP, device ID, account ID, shipping address).'),
            customerCommunications: z.boolean().optional().describe('Email/chat/ticket transcript proving buyer acknowledged order or resolution offer.'),
            refundPolicyAccepted: z.boolean().optional().describe('Timestamped pre-checkout refund/return policy disclosure & clickwrap acceptance.'),
            cancellationPolicyDisclosed: z.boolean().optional().describe('Conspicuous pre-checkout recurring billing & cancellation terms acceptance.'),
            productDescriptionMatch: z.boolean().optional().describe('Product listing screenshots, specs & fulfilled SKU match proof.'),
            serviceOrDigitalUsageLogs: z.boolean().optional().describe('Post-purchase login, download, license activation, or digital/service usage logs.'),
            duplicateDistinctOrderProof: z.boolean().optional().describe('Side-by-side proof of two distinct orders (separate order IDs, timestamps, SKUs, shipments).'),
            refundOrCreditProof: z.boolean().optional().describe('Prior refund settlement receipt (ARN) or proof order was ineligible for refund.'),
          })
          .describe('Available merchant representment evidence signals.'),
      },
      annotations: readOnlyAnnotations('Score Merchant Representment Evidence Pack'),
    },
    (args) => runTool(scoreDisputeEvidencePack, args),
  );

  // 2. lookup_reason_code_playbook
  server.registerTool(
    'lookup_reason_code_playbook',
    {
      title: 'Lookup Chargeback Reason Code Playbook',
      description:
        'Deterministic reason-code playbook lookup for Visa (10.4, 10.5, 13.1, 13.2, 13.3, 13.6, 13.7), Mastercard (4837, 4853, 4855, 4863, 4841), Amex (F29, C08, C31, C28), and Stripe/Shopify canonical categories (fraudulent, product_not_received, product_unacceptable, subscription_canceled, duplicate, credit_not_processed): mandatory evidence checklist, issuer response windows, Visa CE 3.0 applicability, and common auto-loss pitfalls.',
      inputSchema: {
        codeOrCategory: z
          .string()
          .describe('Reason code or canonical category (e.g. "10.4", "Visa 13.1", "4837", "4853", "F29", "C08", "fraudulent", "product_not_received", "subscription_canceled").'),
        network: z
          .enum(PLAYBOOK_NETWORKS)
          .optional()
          .describe('Optional network disambiguator/validator: "visa", "mastercard", "amex", "stripe", or "shopify_payments".'),
      },
      annotations: readOnlyAnnotations('Lookup Chargeback Reason Code Playbook'),
    },
    (args) => runTool(lookupReasonCodePlaybook, args),
  );

  // 3. calculate_vamp_chargeback_risk
  server.registerTool(
    'calculate_vamp_chargeback_risk',
    {
      title: 'Calculate VAMP, Mastercard ECP & Processor Chargeback Risk',
      description:
        'Exact BigInt integer-basis-point & integer-cent risk calculator for Visa Acquirer Monitoring Program (VAMP combined TC40 fraud + TC15 dispute ratio vs 0.9% / 1.5% / 2.2% thresholds & min monthly count), Mastercard Excessive Chargeback Program (ECP 1.5% & >= 100 disputes), and Stripe/Shopify Payments alert bands (0.75% early warning / 1.0% high risk), including exact dispute headroom and monthly direct loss (disputed GMV + dispute fees + lost COGS).',
      inputSchema: {
        monthlySettledTransactions: z
          .number()
          .describe('Total monthly settled card transactions (integer >= 1).'),
        monthlyTc40FraudCount: z
          .number()
          .default(0)
          .describe('Monthly Visa TC40 fraud report count (integer >= 0, default 0). Added to TC15 under Visa VAMP.'),
        monthlyTc15DisputeCount: z
          .number()
          .describe('Monthly chargeback / dispute count (TC15; integer >= 0).'),
        visaSettledTransactions: z
          .number()
          .optional()
          .describe('Optional Visa-only monthly settled transaction denominator for VAMP ratio (defaults to monthlySettledTransactions).'),
        mastercardSettledTransactions: z
          .number()
          .optional()
          .describe('Optional Mastercard-only monthly settled transaction denominator for ECP ratio (defaults to monthlySettledTransactions).'),
        vampMinMonthlyCount: z
          .number()
          .default(1500)
          .describe('Visa VAMP minimum combined monthly TC40+TC15 enforcement count threshold (integer >= 1, default 1500).'),
        averageOrderValueUsd: z
          .number()
          .optional()
          .describe('Average disputed order value in USD (used to compute disputed GMV when disputedGmvUsd is omitted).'),
        disputedGmvUsd: z
          .number()
          .optional()
          .describe('Optional exact total monthly disputed GMV in USD (overrides monthlyTc15DisputeCount * averageOrderValueUsd).'),
        disputeFeeUsd: z
          .number()
          .default(15)
          .describe('Processor dispute fee per chargeback in USD (>= 0, default 15.00).'),
        cogsPct: z
          .number()
          .optional()
          .describe('Product COGS as a percentage of disputed GMV (0-100) for lost COGS calculation when averageCogsPerOrderUsd is omitted.'),
        averageCogsPerOrderUsd: z
          .number()
          .optional()
          .describe('Optional exact average landed COGS per disputed order in USD (>= 0; takes precedence over cogsPct).'),
        currency: z
          .string()
          .default('USD')
          .describe('3-letter ISO-4217 display currency code (default "USD").'),
      },
      annotations: readOnlyAnnotations('Calculate VAMP, Mastercard ECP & Processor Chargeback Risk'),
    },
    (args) => runTool(calculateVampChargebackRisk, args),
  );

  // 4. triage_friendly_fraud_signals
  server.registerTool(
    'triage_friendly_fraud_signals',
    {
      title: 'Triage Friendly Fraud vs True Fraud & Visa CE 3.0 Eligibility',
      description:
        'Weighted deterministic classifier (likely_friendly_fraud | likely_true_fraud | merchant_error_fulfillment) from order, identity, historical 120-365 day Visa CE 3.0 order dates, carrier GPS/signature delivery, digital usage, and support telemetry — returning friendlyFraudScore (0-100), exact visaCe3Eligible criteria breakdown, key evidence factors, and recommended action (ce3_deflect | fight_representment | accept_and_refund).',
      inputSchema: {
        network: z
          .enum(TRIAGE_NETWORKS)
          .default('visa')
          .describe('Card network or payment processor (default "visa").'),
        disputeCategory: z
          .enum(TRIAGE_DISPUTE_CATEGORIES)
          .default('fraudulent')
          .describe('Canonical dispute category (default "fraudulent").'),
        reasonCode: z
          .string()
          .optional()
          .describe('Optional card network reason code (e.g. "10.4", "10.5", "4837", "13.1").'),
        orderDate: z
          .string()
          .optional()
          .describe('Optional order ISO date (YYYY-MM-DD).'),
        disputeDate: z
          .string()
          .optional()
          .describe('Optional dispute ISO date (YYYY-MM-DD) used as reference date for exact 120-365 day Visa CE 3.0 historical order checks.'),
        telemetry: z
          .object({
            billingShippingMatch: z.boolean().optional().describe('Billing and shipping addresses match.'),
            avsMatch: z.boolean().optional().describe('Gateway AVS match.'),
            cvvMatch: z.boolean().optional().describe('Gateway CVV/CVC match.'),
            threeDsAuthenticated: z.boolean().optional().describe('EMV 3D Secure authentication succeeded.'),
            ipMatchesBillingGeo: z.boolean().optional().describe('Checkout IP geolocation matches billing region.'),
            ipMatchesPriorOrders: z.boolean().optional().describe('Checkout IP matches prior undisputed settled orders (CE 3.0 core element).'),
            deviceFingerprintMatchesPrior: z.boolean().optional().describe('Device ID/fingerprint matches prior undisputed orders (CE 3.0 core element).'),
            accountIdMatchesPrior: z.boolean().optional().describe('Customer account/login ID matches prior undisputed orders (CE 3.0 core element).'),
            shippingAddressMatchesPrior: z.boolean().optional().describe('Shipping address matches prior undisputed deliveries (CE 3.0 core element).'),
            accountAgeDays: z.number().optional().describe('Customer account age in days (>= 0).'),
            priorUndisputedOrdersCount: z.number().optional().describe('Total count of prior undisputed settled orders on same payment credential.'),
            priorUndisputedOrders120To365DaysCount: z.number().optional().describe('Count of prior undisputed settled orders aged 120-365 days prior to dispute date.'),
            priorUndisputedOrderDates: z.array(z.string()).optional().describe('Optional array of ISO dates (YYYY-MM-DD) of prior undisputed orders for exact 120-365 day window evaluation.'),
            carrierDelivered: z.boolean().optional().describe('Carrier tracking confirms Delivered status.'),
            carrierGpsOrPhotoProof: z.boolean().optional().describe('Carrier GPS coordinates or photo POD confirms delivery.'),
            signatureConfirmed: z.boolean().optional().describe('Recipient signature confirmed on delivery.'),
            digitalUsageOrLoginAfterPurchase: z.boolean().optional().describe('Post-purchase login, download, or active digital service usage logged.'),
            buyerContactedSupportFirst: z.boolean().optional().describe('Whether buyer contacted merchant support before opening the dispute.'),
            supportUnresolvedOrMerchantDefect: z.boolean().optional().describe('Unresolved support ticket, wrong/defective item, or unhonored refund/cancellation.'),
            shipmentDelayedOrLost: z.boolean().optional().describe('Carrier lost parcel, missing delivery scan, or late fulfillment.'),
            highRiskVelocityOrProxy: z.boolean().optional().describe('VPN/proxy/datacenter IP, card-testing velocity, or freight-forwarder risk anomaly.'),
          })
          .describe('Order, identity, historical-order, fulfillment, and support telemetry.'),
      },
      annotations: readOnlyAnnotations('Triage Friendly Fraud vs True Fraud & Visa CE 3.0 Eligibility'),
    },
    (args) => runTool(triageFriendlyFraudSignals, args),
  );

  // 5. generate_representment_narrative
  server.registerTool(
    'generate_representment_narrative',
    {
      title: 'Generate Zero-Fabrication Representment Rebuttal Narrative',
      description:
        'Deterministic issuer-ready representment rebuttal packet generator strictly grounded in supplied factual fields (order ID, date, amount, network, reason code, customer/fulfillment/policy/communication facts, exhibits list). Outputs executive summary, chronological timeline, reason-code-aligned rebuttal bullets, exhibit index, word/page budget check, and missing-fact warnings without ever fabricating facts.',
      inputSchema: {
        orderId: z.string().describe('Merchant order identifier (e.g. "ORD-90421").'),
        merchantName: z.string().describe('Merchant storefront or legal business name.'),
        billingDescriptor: z.string().optional().describe('Optional statement billing descriptor shown on cardholder statement.'),
        orderDate: z.string().describe('Order placement ISO date (YYYY-MM-DD).'),
        disputeDate: z.string().optional().describe('Optional dispute filing ISO date (YYYY-MM-DD).'),
        orderAmountUsd: z.number().describe('Disputed order amount in USD (> 0; exact BigInt cents).'),
        currency: z.string().default('USD').describe('3-letter ISO-4217 currency code (default "USD").'),
        network: z
          .enum(NARRATIVE_NETWORKS)
          .describe('Card network or payment processor: "visa", "mastercard", "amex", "discover", "stripe", or "shopify_payments".'),
        reasonCode: z.string().describe('Card network reason code or canonical category (e.g. "10.4", "13.1", "4853", "F29", "fraudulent").'),
        customerFacts: z
          .object({
            customerName: z.string().optional(),
            accountCreatedDate: z.string().optional(),
            emailDomain: z.string().optional(),
            avsResult: z.string().optional(),
            cvvResult: z.string().optional(),
            threeDsStatus: z.string().optional(),
            checkoutIp: z.string().optional(),
            deviceId: z.string().optional(),
            billingAddressCityState: z.string().optional(),
            shippingAddressCityState: z.string().optional(),
            billingShippingMatch: z.boolean().optional(),
            priorUndisputedOrders: z
              .array(
                z.object({
                  orderId: z.string(),
                  orderDate: z.string(),
                  amountUsd: z.number(),
                  matchedElements: z.array(z.string()).optional(),
                }),
              )
              .optional(),
          })
          .optional()
          .describe('Supplied factual customer verification, telemetry, and prior undisputed order records.'),
        fulfillmentFacts: z
          .object({
            fulfillmentType: z.enum(['physical', 'digital', 'subscription', 'service']).optional(),
            carrier: z.string().optional(),
            trackingNumber: z.string().optional(),
            shippedDate: z.string().optional(),
            deliveredDate: z.string().optional(),
            deliveryStatus: z.string().optional(),
            signedBy: z.string().optional(),
            gpsCoordinatesConfirmed: z.boolean().optional(),
            productSummary: z.string().optional(),
            checkoutListingComparisonSummary: z
              .string()
              .optional()
              .describe('Factual comparison of checkout product listing/specs/photos against fulfilled SKU or QC inspection record.'),
            digitalAccessSummary: z.string().optional(),
            digitalFirstAccessDate: z.string().optional(),
          })
          .optional()
          .describe('Supplied factual carrier delivery, product, or digital access records.'),
        policyFacts: z
          .object({
            policyAcceptedAt: z.string().optional(),
            checkoutDisclosureSummary: z.string().optional(),
            refundPolicySummary: z.string().optional(),
            cancellationPolicySummary: z.string().optional(),
            cancellationRequested: z.boolean().optional(),
            refundIssuedDate: z.string().optional(),
            refundArn: z.string().optional(),
          })
          .optional()
          .describe('Supplied factual checkout disclosure, refund, cancellation, or prior credit records.'),
        communicationFacts: z
          .object({
            buyerContactedMerchant: z.boolean().optional(),
            contactDate: z.string().optional(),
            channel: z.string().optional(),
            summary: z.string().optional(),
            merchantResponseDate: z.string().optional(),
            resolutionOffered: z.string().optional(),
          })
          .optional()
          .describe('Supplied factual customer support communication timeline and resolution offers.'),
        exhibits: z
          .array(
            z.object({
              id: z.string().optional(),
              title: z.string(),
              category: z.string().optional(),
              description: z.string(),
              date: z.string().optional(),
              pageCount: z.number().optional(),
            }),
          )
          .optional()
          .describe('Optional list of documentary exhibits to index and cross-reference in rebuttal bullets (max 50).'),
        maxPagesBudget: z
          .number()
          .default(10)
          .describe('Target issuer PDF review page budget (integer 1-50, default 10).'),
      },
      annotations: readOnlyAnnotations('Generate Zero-Fabrication Representment Rebuttal Narrative'),
    },
    (args) => runTool(generateRepresentmentNarrative, args),
  );

  // 6. calculate_dispute_fight_roi
  server.registerTool(
    'calculate_dispute_fight_roi',
    {
      title: 'Calculate Dispute Fight vs Accept vs Pre-Dispute RDR ROI',
      description:
        'Exact BigInt integer-cent expected-value and breakeven win-rate calculator comparing fight (representment) vs accept (concede) vs pre_dispute_alert (Ethoca/Verifi RDR) given order amount, dispute fee, non-refundable fee flag, COGS, shipping cost, ops/labor cost, optional RDR alert fee, and estimated win rate.',
      inputSchema: {
        orderAmountUsd: z.number().describe('Disputed order amount in USD (> 0).'),
        disputeFeeUsd: z.number().default(15).describe('Processor chargeback fee in USD (>= 0, default 15.00).'),
        disputeFeeNonRefundable: z
          .boolean()
          .default(true)
          .describe('True if processor keeps the dispute fee even when merchant wins (default true, standard on Stripe/Shopify Payments).'),
        cogsUsd: z.number().default(0).describe('Landed product COGS already spent on the fulfilled order in USD (>= 0, default 0).'),
        shippingCostUsd: z.number().default(0).describe('Outbound shipping/fulfillment cost already spent in USD (>= 0, default 0).'),
        opsLaborCostUsd: z.number().default(0).describe('Merchant operational/labor cost to assemble and submit representment in USD (>= 0, default 0).'),
        rdrAlertFeeUsd: z
          .number()
          .optional()
          .describe('Optional pre-dispute alert deflection fee (Ethoca/Verifi RDR) in USD (>= 0). When supplied, evaluates pre_dispute_alert alongside fight and accept.'),
        vampPenaltyAvoidedUsd: z
          .number()
          .default(0)
          .describe('Optional estimated VAMP/ECP program penalty or reserve cost avoided per deflected dispute in USD (>= 0, default 0).'),
        estimatedWinRatePct: z.number().describe('Estimated representment win probability percentage (0 to 100).'),
        currency: z.string().default('USD').describe('3-letter ISO-4217 display currency code (default "USD").'),
      },
      annotations: readOnlyAnnotations('Calculate Dispute Fight vs Accept vs Pre-Dispute RDR ROI'),
    },
    (args) => runTool(calculateDisputeFightRoi, args),
  );

  return server;
}
