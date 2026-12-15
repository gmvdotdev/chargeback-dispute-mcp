/**
 * Tool 2: lookup_reason_code_playbook
 * Deterministic playbook lookup for Visa, Mastercard, Amex, and Stripe/Shopify
 * canonical chargeback reason codes and categories.
 */

import {
  DomainError,
  assertString,
  buildFrozenLookup,
  normalizeReasonCode,
  safeDictGet,
} from '../lib/common.mjs';

export const PLAYBOOK_NETWORKS = Object.freeze([
  'visa',
  'mastercard',
  'amex',
  'stripe',
  'shopify_payments',
]);

export const CANONICAL_DISPUTE_CATEGORIES = Object.freeze([
  'fraudulent',
  'product_not_received',
  'product_unacceptable',
  'subscription_canceled',
  'duplicate',
  'credit_not_processed',
]);

const VISA_CE3_REQUIREMENTS = Object.freeze([
  'At least 2 prior undisputed settled transactions on the same payment credential aged 120 to 365 calendar days before the dispute date.',
  'At least 2 matching core data elements across the disputed order and both historical orders from: IP address, device ID/fingerprint, account/login ID, or shipping address.',
  'At least 1 of the matching core elements MUST be IP address OR device ID/fingerprint.',
  'Applicable specifically to Visa card-absent fraud reason code 10.4 (excludes 10.5 VFMP and non-Visa networks).',
]);

const RAW_PLAYBOOKS = [
  // =========================================================================
  // VISA (7 codes: 10.4, 10.5, 13.1, 13.2, 13.3, 13.6, 13.7)
  // =========================================================================
  {
    code: '10.4',
    network: 'visa',
    canonicalCategory: 'fraudulent',
    title: 'Visa 10.4 — Other Fraud: Card-Absent Environment (CNP)',
    summary:
      'Cardholder claims they did not authorize a card-not-present (e-commerce / MOTO) transaction. Primary target for Visa Compelling Evidence 3.0 (CE 3.0) pre-dispute deflection and representment.',
    mappedNetworkCodes: { visa: ['10.4'], mastercard: ['4837', '4863'], amex: ['F29'] },
    responseWindows: {
      networkRepresentmentDays: 30,
      typicalProcessorDeadlineDays: '7-21 calendar days (check Stripe/Shopify portal exact cutoff)',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Visa allows acquirers 30 calendar days from dispute date to submit representment; payment facilitators typically enforce a 7-21 day merchant submission cutoff to allow review.',
    },
    visaCe3: {
      applicable: true,
      status: 'eligible',
      requirements: [...VISA_CE3_REQUIREMENTS],
      notes:
        'When all CE 3.0 criteria are met, liability shifts to the issuer and the dispute is excluded from VAMP TC15 dispute counts if deflected via Verifi Order Insight / CE 3.0.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Visa CE 3.0 Historical Order Pair (120-365 days prior) OR EMV 3DS Authentication Proof',
        priority: 'mandatory',
        detail:
          'Provide 2+ prior undisputed settled transactions on the same card aged 120-365 days with >=2 matching elements (at least 1 IP or device ID), OR CAVV/ECI 3DS liability-shift log.',
      },
      {
        item: 'Checkout Identity & Telemetry Match (IP, Device Fingerprint, Account ID, AVS/CVV)',
        priority: 'mandatory',
        detail:
          'Timestamped checkout log tying cardholder email, IP geolocation, device ID, AVS/CVV match codes, and billing/shipping match.',
      },
      {
        item: 'Proof of Fulfillment / Delivery or Digital Consumption',
        priority: 'mandatory',
        detail:
          'Carrier tracking screenshot showing delivered status to order shipping address (signature/GPS for high-value orders) or server login/download logs for digital goods.',
      },
      {
        item: 'Cardholder Communications or Order Confirmation Receipts',
        priority: 'strong_corroborating',
        detail:
          'Support emails, SMS delivery notifications, or account portal activity confirming the buyer interacted with the order.',
      },
    ],
    autoLossPitfalls: [
      'Relying solely on AVS/CVV match — AVS/CVV alone does NOT win Visa 10.4 without CE 3.0 history, 3DS liability shift, or strong delivery + identity link.',
      'Submitting historical orders younger than 120 days or older than 365 days for CE 3.0 (strictly outside Visa eligibility window).',
      'Matching only account ID + shipping address for CE 3.0 without matching IP address OR device ID/fingerprint.',
      'Attaching a clickable carrier tracking hyperlink instead of a static PDF screenshot displaying delivery address and timestamp.',
      'Failing to link a different shipping address to the cardholder (e.g., gift/work address with no corroborating proof).',
    ],
    tacticalNotes: [
      'Check Visa CE 3.0 eligibility first; a valid CE 3.0 packet has the highest reversal rate in card-not-present fraud.',
      'If order shipped to a known freight forwarder with mismatched AVS/IP and zero prior history, evaluate Fight ROI before spending representment labor.',
    ],
  },
  {
    code: '10.5',
    network: 'visa',
    canonicalCategory: 'fraudulent',
    title: 'Visa 10.5 — Visa Fraud Monitoring Program (VFMP / Programmatic Fraud)',
    summary:
      'Programmatic fraud chargeback issued when a merchant is enrolled in Visa fraud monitoring enforcement; standard merchant representment rights are strictly limited.',
    mappedNetworkCodes: { visa: ['10.5', '10.4'], mastercard: ['4837'], amex: ['F29'] },
    responseWindows: {
      networkRepresentmentDays: 30,
      typicalProcessorDeadlineDays: '7-14 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Representment is only permitted on narrow technical invalidity grounds (prior credit issued, valid EMV 3DS liability shift, or non-qualifying transaction).',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Visa Compelling Evidence 3.0 explicitly applies to Reason Code 10.4 and does NOT override 10.5 VFMP liability.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Proof of Prior Refund / Credit (ARN & Settlement Receipt)',
        priority: 'mandatory',
        detail: 'If the transaction was already refunded, provide Acquirer Reference Number (ARN), credit date, and matching amount.',
      },
      {
        item: 'Valid EMV 3DS / Liability Shift Proof (if applicable)',
        priority: 'mandatory',
        detail: 'Full 3DS authentication record (ECI 05, CAVV, DS Transaction ID) proving issuer accepted fraud liability.',
      },
      {
        item: 'Programmatic Remediation Action Plan (Internal Acquirer Escalation)',
        priority: 'strong_corroborating',
        detail: 'Document root-cause fraud controls (3DS step-up, velocity rules, RDR/Ethoca alerts) to exit monitoring quickly.',
      },
    ],
    autoLossPitfalls: [
      'Submitting standard delivery tracking or CE 3.0 evidence expecting a win — 10.5 blocks ordinary compelling evidence.',
      'Ignoring underlying TC40 fraud rate spikes, triggering escalating Visa VAMP monthly fees and acquirer termination.',
    ],
    tacticalNotes: [
      'Accept most 10.5 disputes unless prior credit or valid 3DS liability shift exists; focus engineering effort on cutting TC40 fraud volume immediately.',
    ],
  },
  {
    code: '13.1',
    network: 'visa',
    canonicalCategory: 'product_not_received',
    title: 'Visa 13.1 — Merchandise / Services Not Received',
    summary:
      'Cardholder claims ordered physical goods or digital services were never delivered or provided by the expected delivery date.',
    mappedNetworkCodes: { visa: ['13.1'], mastercard: ['4855'], amex: ['C08'] },
    responseWindows: {
      networkRepresentmentDays: 30,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Submit static carrier delivery confirmation showing the exact shipping destination and delivery date on or before the promised window.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 applies only to Visa 10.4 CNP fraud, not 13.1 non-receipt consumer disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Carrier Proof of Delivery (Static Screenshot / Official POD)',
        priority: 'mandatory',
        detail:
          'Carrier tracking page showing tracking number, shipped date, delivered date, and delivery city/state/ZIP matching the checkout shipping address.',
      },
      {
        item: 'Signature Confirmation or Carrier GPS / Photo POD',
        priority: 'strong_corroborating',
        detail: 'Signed delivery receipt (especially critical for orders >= $250) or carrier doorstep photo/GPS scan.',
      },
      {
        item: 'Digital Delivery / Access Logs (for Digital Goods or Services)',
        priority: 'mandatory',
        detail: 'Timestamped server logs showing download, activation, login IP, and usage after purchase when order is non-physical.',
      },
      {
        item: 'Order Invoice Showing Promised Shipping Address & Fulfillment SLA',
        priority: 'mandatory',
        detail: 'Order confirmation matching the address given to the carrier plus disclosed handling/transit windows.',
      },
    ],
    autoLossPitfalls: [
      'Submitting tracking that still shows "In Transit", "Label Created", or "Returned to Sender".',
      'Carrier proof showing only city/ZIP without matching the checkout order invoice address.',
      'Shipping after the merchant-disclosed delivery deadline without buyer consent.',
      'Providing a raw tracking URL instead of an embedded static PDF screenshot.',
    ],
    tacticalNotes: [
      'For high-AOV orders (>= $250), require adult/recipient signature on delivery to close the "delivered but stolen" loophole.',
    ],
  },
  {
    code: '13.2',
    network: 'visa',
    canonicalCategory: 'subscription_canceled',
    title: 'Visa 13.2 — Cancelled Recurring Transaction',
    summary:
      'Cardholder claims they cancelled a recurring subscription or installment billing plan prior to the disputed billing cycle.',
    mappedNetworkCodes: { visa: ['13.2'], mastercard: ['4841', '4853'], amex: ['C28'] },
    responseWindows: {
      networkRepresentmentDays: 30,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Prove express recurring-billing consent at checkout, clear cancellation instructions, zero timely cancellation request prior to rebilling, and active post-rebill usage if available.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 does not apply to Visa 13.2 subscription cancellation disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Express Recurring Terms & Cancellation Policy Acceptance',
        priority: 'mandatory',
        detail:
          'Checkout screenshot + timestamped clickwrap consent showing billing cadence, renewal price, trial end date, and cancellation cutoff.',
      },
      {
        item: 'Account / CRM Cancellation Audit Log',
        priority: 'mandatory',
        detail:
          'Evidence that no cancellation was submitted prior to the billing cutoff (or that cancellation arrived after renewal/shipment).',
      },
      {
        item: 'Pre-Renewal Reminder & Transaction Receipts',
        priority: 'strong_corroborating',
        detail: 'Renewal notice emails (mandatory for Visa trial-to-paid conversions) with delivery timestamps and prior settled billing cycles.',
      },
      {
        item: 'Post-Billing Usage or Delivered Shipment Proof',
        priority: 'strong_corroborating',
        detail: 'Active logins, digital access, or delivered subscription box tracking after the disputed renewal date.',
      },
    ],
    autoLossPitfalls: [
      'Failing to send a pre-billing reminder before a free/discounted trial converts to a paid recurring charge (Visa trial disclosure mandate).',
      'Hiding cancellation steps behind phone-only support or broken portal links.',
      'Rebilling after a timestamped email or portal cancellation request arrived before cutoff.',
    ],
    tacticalNotes: [
      'If the buyer emailed support asking to cancel before the charge date and support missed the ticket, accept and refund rather than contesting.',
    ],
  },
  {
    code: '13.3',
    network: 'visa',
    canonicalCategory: 'product_unacceptable',
    title: 'Visa 13.3 — Not as Described or Defective Merchandise / Services',
    summary:
      'Cardholder alleges delivered goods or services were damaged, defective, counterfeit, or materially different from the merchant product description.',
    mappedNetworkCodes: { visa: ['13.3'], mastercard: ['4853'], amex: ['C31'] },
    responseWindows: {
      networkRepresentmentDays: 30,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Directly rebut each specific buyer defect/mismatch claim with listing screenshots, SKU/QC proof, return policy disclosure, and resolution offer history.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 applies only to Visa 10.4 CNP fraud.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Product Listing / Specification Match Proof',
        priority: 'mandatory',
        detail:
          'Point-by-point comparison of product page description, dimensions, ingredients/specs, and photos against the exact SKU fulfilled.',
      },
      {
        item: 'Disclosed Return / Warranty Policy & Checkout Acceptance',
        priority: 'mandatory',
        detail: 'Visible return window, condition requirements, and evidence the buyer did not return the item or missed the stated return window.',
      },
      {
        item: 'Customer Support Transcript & Good-Faith Resolution Offer',
        priority: 'mandatory',
        detail: 'Emails/tickets showing merchant offered replacement, repair, or RMA return label — or proof buyer never contacted support prior to disputing.',
      },
      {
        item: 'Quality Control / Packing Proof & Delivery Confirmation',
        priority: 'strong_corroborating',
        detail: 'Warehouse pick/pack scan, lot/serial number, or intact delivery photo confirming correct undamaged shipment.',
      },
    ],
    autoLossPitfalls: [
      'Submitting generic terms of service without addressing the buyer\'s specific quality or mismatch allegation.',
      'Refusing a legitimate return/replacement when the buyer provided photo proof of transit damage or defect.',
      'Omitting proof of whether the merchandise was returned to the merchant.',
    ],
    tacticalNotes: [
      'Issuers strongly favor merchants who offered a clear RMA return label or replacement that the cardholder declined or ignored.',
    ],
  },
  {
    code: '13.6',
    network: 'visa',
    canonicalCategory: 'credit_not_processed',
    title: 'Visa 13.6 — Credit Not Processed',
    summary:
      'Cardholder claims they returned merchandise or were promised a refund/credit that never appeared on their card statement.',
    mappedNetworkCodes: { visa: ['13.6'], mastercard: ['4853', '4860'], amex: ['C05'] },
    responseWindows: {
      networkRepresentmentDays: 30,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Prove either that the credit was already issued (with ARN/date/amount) OR that the purchase was clearly ineligible under the checkout-disclosed refund policy.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 applies only to Visa 10.4 CNP fraud.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Refund Credit Receipt with ARN (if refunded) OR Policy Ineligibility Proof',
        priority: 'mandatory',
        detail:
          'Processor refund settlement receipt showing ARN, amount, and card last-4 — OR checkout screenshot showing disclosed "Final Sale / Non-Refundable / Store Credit Only" policy accepted before payment.',
      },
      {
        item: 'Return Tracking & Warehouse Inspection Record',
        priority: 'mandatory',
        detail: 'Evidence that returned merchandise was never received back, arrived outside the disclosed window, or failed disclosed condition rules.',
      },
      {
        item: 'Customer Refund/Return Communications',
        priority: 'strong_corroborating',
        detail: 'Timestamped correspondence clarifying refund status, store credit issuance, or missing return shipment.',
      },
    ],
    autoLossPitfalls: [
      'Issuing a refund to a different card or gift card without prior written cardholder agreement.',
      'Relying on a buried footer refund policy that was not conspicuously disclosed prior to checkout completion.',
      'Forgetting to include the processor ARN when arguing a credit was already processed.',
    ],
    tacticalNotes: [
      'If a return was received at your warehouse and refund is genuinely overdue, accept the dispute or issue credit immediately (avoid double refund!).',
    ],
  },
  {
    code: '13.7',
    network: 'visa',
    canonicalCategory: 'credit_not_processed',
    title: 'Visa 13.7 — Cancelled Merchandise / Services',
    summary:
      'Cardholder claims they cancelled an order, pre-order, or service booking in accordance with merchant policy, or returned merchandise, without receiving a refund.',
    mappedNetworkCodes: { visa: ['13.7', '13.6'], mastercard: ['4853'], amex: ['C05', 'C28'] },
    responseWindows: {
      networkRepresentmentDays: 30,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Provide conspicuous pre-purchase cancellation policy disclosure, proof order shipped/rendered before cancellation request, or proof refund was already processed.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 applies only to Visa 10.4 CNP fraud.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Conspicuous Checkout Cancellation / No-Refund Policy Disclosure',
        priority: 'mandatory',
        detail:
          'Timestamped clickwrap or checkout page capture showing cancellation cutoff or non-refundable custom-order disclosure.',
      },
      {
        item: 'Fulfillment / Shipment Timestamp vs Cancellation Request Timestamp',
        priority: 'mandatory',
        detail: 'Chronological proof that the item shipped or service was delivered prior to any cancellation notice, OR that no return was received.',
      },
      {
        item: 'Prior Credit Receipt (if already refunded) & Support Thread',
        priority: 'strong_corroborating',
        detail: 'ARN refund proof or customer communications explaining cancellation window terms.',
      },
    ],
    autoLossPitfalls: [
      'Citing a cancellation policy located only in post-purchase order confirmation emails rather than pre-checkout.',
      'Failing to show exact timestamps proving shipment occurred before the buyer requested cancellation.',
    ],
    tacticalNotes: [
      'Highlight exact UTC timestamps for order placement, cancellation cutoff, carrier pickup scan, and buyer cancellation inquiry.',
    ],
  },

  // =========================================================================
  // MASTERCARD (5 codes: 4837, 4853, 4855, 4863, 4841)
  // =========================================================================
  {
    code: '4837',
    network: 'mastercard',
    canonicalCategory: 'fraudulent',
    title: 'Mastercard 4837 — No Cardholder Authorization (Fraud)',
    summary:
      'Cardholder denies authorizing a card-not-present transaction. Mastercard requires strong authentication (Identity Check / 3DS) or compelling identity + delivery linkage.',
    mappedNetworkCodes: { visa: ['10.4'], mastercard: ['4837', '4863'], amex: ['F29'] },
    responseWindows: {
      networkRepresentmentDays: 45,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Mastercard provides 45 calendar days at the network level for second presentment; submit through your processor well before platform cutoff.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes:
        'Visa CE 3.0 is a Visa-specific liability-shift rule; however, providing prior undisputed Mastercard order history + matching IP/device/shipping still serves as persuasive compelling evidence.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Mastercard Identity Check (3DS / UCAF / AAV) Proof OR Compelling Identity Match',
        priority: 'mandatory',
        detail:
          '3DS2 authentication cryptogram (if authenticated) OR matched billing/shipping address, checkout IP, device fingerprint, email, and prior undisputed settled orders.',
      },
      {
        item: 'Carrier Proof of Delivery to Cardholder Address (or Digital Usage Logs)',
        priority: 'mandatory',
        detail: 'Static carrier POD showing delivery to verified address (signature strongly recommended) or post-purchase login/download logs.',
      },
      {
        item: 'Cardholder Account & Communication History',
        priority: 'strong_corroborating',
        detail: 'Account registration age, prior undisputed purchases on same account/card, and any post-order buyer correspondence.',
      },
    ],
    autoLossPitfalls: [
      'Assuming Visa CE 3.0 rules force automatic Mastercard liability shift — Mastercard evaluates compelling evidence holistically unless 3DS liability shift applies.',
      'Submitting AVS/CVV match without proof of delivery or customer identity linkage.',
      'Omitting device/IP/account correlation when contesting friendly fraud.',
    ],
    tacticalNotes: [
      'If Mastercard Identity Check (3DS2) succeeded with liability shift, lead the executive summary with the AAV/ECI proof on page 1.',
    ],
  },
  {
    code: '4853',
    network: 'mastercard',
    canonicalCategory: 'product_unacceptable',
    title: 'Mastercard 4853 — Cardholder Dispute (Defective / Not as Described / Cancelled / Credit)',
    summary:
      'Mastercard umbrella consumer-dispute code covering defective/not-as-described goods, cancelled recurring transactions, cancelled services, and credit not processed.',
    mappedNetworkCodes: { visa: ['13.3', '13.2', '13.6', '13.7'], mastercard: ['4853', '4841'], amex: ['C31', 'C28'] },
    responseWindows: {
      networkRepresentmentDays: 45,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Identify the exact 4853 sub-reason (defective, cancelled recurring, digital goods, or credit not processed) and address that specific claim directly.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 is Visa 10.4 only; not applicable to Mastercard 4853 consumer disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Point-by-Point Rebuttal of Specific 4853 Sub-Claim',
        priority: 'mandatory',
        detail:
          'Product listing/spec screenshots (if not-as-described), recurring terms + no timely cancellation (if subscription), or refund ARN / policy disclosure (if credit not processed).',
      },
      {
        item: 'Pre-Checkout Terms, Return & Cancellation Policy Acceptance',
        priority: 'mandatory',
        detail: 'Screenshot of checkout disclosures accepted prior to payment.',
      },
      {
        item: 'Customer Communications & Resolution History',
        priority: 'mandatory',
        detail: 'Support thread showing buyer contact (or non-contact), RMA return offer, or delivery confirmation.',
      },
    ],
    autoLossPitfalls: [
      'Treating 4853 as a generic delivery dispute without rebutting the specific consumer complaint sub-type.',
      'Omitting proof of whether the cardholder returned the goods or attempted to resolve with the merchant.',
    ],
    tacticalNotes: [
      'Clearly state the exact 4853 sub-scenario in sentence 1 of your executive summary so the issuer analyst maps your exhibits immediately.',
    ],
  },
  {
    code: '4855',
    network: 'mastercard',
    canonicalCategory: 'product_not_received',
    title: 'Mastercard 4855 — Goods or Services Not Provided',
    summary:
      'Cardholder states ordered physical merchandise was never received or purchased services/digital access were never rendered.',
    mappedNetworkCodes: { visa: ['13.1'], mastercard: ['4855'], amex: ['C08'] },
    responseWindows: {
      networkRepresentmentDays: 45,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Provide official carrier proof of delivery matching the order address (plus signature/GPS if available) or timestamped digital delivery/usage logs.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 is Visa 10.4 only.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Official Carrier Delivery Proof Matching Order Shipping Address',
        priority: 'mandatory',
        detail: 'Static carrier tracking screenshot displaying tracking ID, delivered date, and destination address/ZIP.',
      },
      {
        item: 'Signature Confirmation or Doorstep GPS/Photo POD',
        priority: 'strong_corroborating',
        detail: 'Signed receipt or carrier geo-tagged delivery confirmation.',
      },
      {
        item: 'Digital Service Provisioning / Login Logs (Non-Physical Orders)',
        priority: 'mandatory',
        detail: 'Account activation, download, IP access, and usage timestamps proving delivery.',
      },
    ],
    autoLossPitfalls: [
      'Shipping to an address different from the cardholder-supplied checkout address.',
      'Submitting tracking with no confirmed "Delivered" scan prior to dispute filing.',
      'Missing expected delivery date disclosure when order was a pre-order or backorder.',
    ],
    tacticalNotes: [
      'Attach both the order confirmation showing the shipping address and the carrier POD side by side so the address match is unmistakable.',
    ],
  },
  {
    code: '4863',
    network: 'mastercard',
    canonicalCategory: 'fraudulent',
    title: 'Mastercard 4863 — Cardholder Does Not Recognize — Potential Fraud',
    summary:
      'Cardholder does not recognize the billing descriptor or merchant name on their statement (often descriptor confusion or friendly fraud).',
    mappedNetworkCodes: { visa: ['10.4'], mastercard: ['4863', '4837'], amex: ['F29'] },
    responseWindows: {
      networkRepresentmentDays: 45,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Connect the unrecognizable billing descriptor explicitly to the storefront brand name, order receipt, delivery proof, and customer identity signals.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 is Visa 10.4 only; Mastercard 4863 responds well to clear descriptor linkage + delivery + customer history.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Billing Descriptor-to-Brand Mapping & Order Receipt',
        priority: 'mandatory',
        detail: 'Show exact statement descriptor, DBA/storefront brand name, customer-facing receipt email, and itemized SKU list.',
      },
      {
        item: 'Cardholder Identity & Historical Order Correlation',
        priority: 'mandatory',
        detail: 'Matched email, IP, device ID, billing/shipping match, AVS/CVV, and any prior undisputed settled orders.',
      },
      {
        item: 'Proof of Delivery or Digital Usage',
        priority: 'mandatory',
        detail: 'Carrier POD screenshot or post-purchase login/consumption logs.',
      },
    ],
    autoLossPitfalls: [
      'Failing to explain why the legal LLC name on the bank statement differs from the consumer storefront brand.',
      'Omitting delivery or usage proof on the assumption that showing an invoice alone will remind the cardholder.',
    ],
    tacticalNotes: [
      'Prevent future 4863 disputes by aligning your soft billing descriptor to your storefront brand + support URL/phone.',
    ],
  },
  {
    code: '4841',
    network: 'mastercard',
    canonicalCategory: 'subscription_canceled',
    title: 'Mastercard 4841 — Cancelled Recurring or Digital Goods Transactions (Mapped to 4853)',
    summary:
      'Mastercard recurring-cancellation dispute (consolidated under modern Mastercard 4853 framework, still widely referenced as 4841 in legacy processor reports).',
    mappedNetworkCodes: { visa: ['13.2'], mastercard: ['4841', '4853'], amex: ['C28'] },
    responseWindows: {
      networkRepresentmentDays: 45,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Submit recurring enrollment proof, Mastercard-compliant pre-billing reminders (especially post-trial), clear cancellation policy, and proof no timely cancellation was received.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'CE 3.0 is Visa 10.4 only.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Recurring Agreement & Cancellation Policy Disclosure',
        priority: 'mandatory',
        detail: 'Timestamped checkout consent showing recurring frequency, renewal amount, and cancellation instructions.',
      },
      {
        item: 'Pre-Renewal Notification Emails (Mastercard Subscription Standards)',
        priority: 'mandatory',
        detail: 'Proof that renewal reminders with a clear cancel link were sent prior to billing (required for trial conversions and long intervals).',
      },
      {
        item: 'Absence of Timely Cancellation & Post-Charge Usage/Delivery',
        priority: 'mandatory',
        detail: 'CRM/portal logs proving no cancellation before billing date, plus active account usage or delivered renewal shipment.',
      },
    ],
    autoLossPitfalls: [
      'Missing Mastercard\'s mandatory post-trial reminder notification before first full-price renewal.',
      'Not including cancellation instructions or link inside renewal receipt emails.',
    ],
    tacticalNotes: [
      'Reference both Mastercard 4841 and consolidated code 4853 in your packet header if your processor still displays legacy code 4841.',
    ],
  },

  // =========================================================================
  // AMEX (4 codes: F29, C08, C31, C28)
  // =========================================================================
  {
    code: 'F29',
    network: 'amex',
    canonicalCategory: 'fraudulent',
    title: 'American Express F29 — Card Not Present (Fraud)',
    summary:
      'Amex cardmember denies authorizing a card-not-present transaction. Amex enforces a significantly shorter 20-day response window than Visa/Mastercard.',
    mappedNetworkCodes: { visa: ['10.4'], mastercard: ['4837', '4863'], amex: ['F29'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-14 calendar days (tight Amex SLA)',
      issuerReviewDaysEstimate: '30-45 calendar days',
      guidance:
        'Amex strictly enforces a 20-calendar-day response window; prioritize F29 evidence assembly immediately upon dispute notification.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Visa CE 3.0 applies to Visa 10.4 only; Amex evaluates SafeKey (3DS), AVS/CID, verified shipping address, and delivery signature/POD.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Amex SafeKey (3DS) Proof OR Full Verification + Verified Delivery Proof',
        priority: 'mandatory',
        detail:
          'SafeKey authentication record, OR AVS/CID match + billing/shipping match + carrier proof of delivery to verified cardmember address.',
      },
      {
        item: 'Customer Identity, IP/Device & Prior Undisputed Order History',
        priority: 'mandatory',
        detail: 'Checkout IP, device fingerprint, email, account age, and prior settled undisputed purchases by the same cardmember.',
      },
      {
        item: 'Proof of Receipt / Usage',
        priority: 'strong_corroborating',
        detail: 'Signed delivery confirmation, carrier GPS photo, or digital login/download records.',
      },
    ],
    autoLossPitfalls: [
      'Missing Amex\'s tight 20-day network deadline (automatic merchant loss with zero appeal).',
      'Shipping to an unverified or freight-forwarder address without SafeKey authentication.',
      'Omitting official carrier POD showing full recipient street address.',
    ],
    tacticalNotes: [
      'Enable Amex SafeKey (3DS2) on high-AOV orders to shift F29 fraud liability away from the merchant.',
    ],
  },
  {
    code: 'C08',
    network: 'amex',
    canonicalCategory: 'product_not_received',
    title: 'American Express C08 — Goods / Services Not Received or Partially Received',
    summary:
      'Cardmember claims purchased goods or services were never received or arrived incomplete.',
    mappedNetworkCodes: { visa: ['13.1'], mastercard: ['4855'], amex: ['C08'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-14 calendar days',
      issuerReviewDaysEstimate: '30-45 calendar days',
      guidance: 'Submit complete carrier POD (including weight/itemized packing slip for partial-receipt claims) within Amex\'s 20-day window.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Not applicable (Amex consumer non-receipt dispute).',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Carrier Proof of Delivery to Cardmember Shipping Address',
        priority: 'mandatory',
        detail: 'Static carrier tracking screenshot confirming delivery date, destination address, and parcel weight.',
      },
      {
        item: 'Itemized Packing List / Multi-Parcel Tracking (for Partial Receipt Claims)',
        priority: 'mandatory',
        detail: 'Itemized fulfillment manifest proving every ordered SKU was packed and delivered (or separate tracking numbers for split shipments).',
      },
      {
        item: 'Signature Confirmation or Digital Delivery Logs',
        priority: 'strong_corroborating',
        detail: 'Signed POD for physical orders or timestamped access/download logs for digital goods.',
      },
    ],
    autoLossPitfalls: [
      'Submitting only 1 tracking number when the order shipped in multiple parcels.',
      'Missing Amex\'s 20-day representment deadline.',
    ],
    tacticalNotes: [
      'For split shipments, list every tracking number and SKU mapping explicitly in the timeline and exhibit index.',
    ],
  },
  {
    code: 'C31',
    network: 'amex',
    canonicalCategory: 'product_unacceptable',
    title: 'American Express C31 — Goods / Services Not as Described',
    summary:
      'Cardmember alleges merchandise or services did not conform to merchant description or arrived defective.',
    mappedNetworkCodes: { visa: ['13.3'], mastercard: ['4853'], amex: ['C31'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-14 calendar days',
      issuerReviewDaysEstimate: '30-45 calendar days',
      guidance: 'Respond within 20 days with exact product description proof, return policy disclosure, and resolution correspondence.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Not applicable (Amex quality/description dispute).',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Exact Product Listing Description & Fulfilled SKU Verification',
        priority: 'mandatory',
        detail: 'Product page copy/photos matching the shipped item specs, sizing, or service deliverables.',
      },
      {
        item: 'Disclosed Return / Exchange Policy & Buyer Contact Record',
        priority: 'mandatory',
        detail: 'Proof of disclosed return terms, whether cardmember contacted support, and whether goods were returned.',
      },
      {
        item: 'Resolution / Replacement Offer Documentation',
        priority: 'strong_corroborating',
        detail: 'Support transcripts showing prompt offer of repair, replacement, or RMA return label.',
      },
    ],
    autoLossPitfalls: [
      'Failing to answer the specific mismatch or defect described in the Amex inquiry.',
      'Missing Amex\'s 20-day turnaround window.',
    ],
    tacticalNotes: [
      'Amex inquiry alerts often precede formal C31 chargebacks — resolving valid quality issues during the inquiry window avoids a chargeback strike.',
    ],
  },
  {
    code: 'C28',
    network: 'amex',
    canonicalCategory: 'subscription_canceled',
    title: 'American Express C28 — Cancelled Recurring Billing',
    summary:
      'Cardmember states they cancelled a recurring charge prior to the billed period.',
    mappedNetworkCodes: { visa: ['13.2'], mastercard: ['4841', '4853'], amex: ['C28'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-14 calendar days',
      issuerReviewDaysEstimate: '30-45 calendar days',
      guidance: 'Submit signed/clickwrap recurring billing authorization, cancellation terms, and proof no timely cancellation occurred before billing.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Not applicable (Amex recurring billing dispute).',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Recurring Billing Consent & Cancellation Policy Disclosure',
        priority: 'mandatory',
        detail: 'Timestamped checkout authorization displaying recurring cadence, price, and cancellation method/cutoff.',
      },
      {
        item: 'Account Cancellation Audit Trail & Renewal Notices',
        priority: 'mandatory',
        detail: 'Logs proving no cancellation request arrived prior to billing plus renewal notice emails sent.',
      },
      {
        item: 'Post-Billing Usage or Delivery Confirmation',
        priority: 'strong_corroborating',
        detail: 'Active login/service consumption or delivered subscription shipment after renewal.',
      },
    ],
    autoLossPitfalls: [
      'Missing pre-billing trial-conversion notice or unclear cancellation steps.',
      'Contesting when the cardmember holds a dated cancellation confirmation email.',
    ],
    tacticalNotes: [
      'Always log UTC timestamps for self-serve portal cancellation clicks and email auto-acknowledgments.',
    ],
  },

  // =========================================================================
  // STRIPE / SHOPIFY CANONICAL CATEGORIES (6 categories)
  // =========================================================================
  {
    code: 'fraudulent',
    network: 'stripe',
    canonicalCategory: 'fraudulent',
    title: 'Stripe / Shopify Canonical — Fraudulent (Unauthorized Transaction)',
    summary:
      'Normalized processor category for cardholder-denied authorization (maps to Visa 10.4/10.5, Mastercard 4837/4863, Amex F29). Check underlying card network immediately to determine Visa CE 3.0 eligibility.',
    mappedNetworkCodes: { visa: ['10.4', '10.5'], mastercard: ['4837', '4863'], amex: ['F29'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-21 calendar days (Stripe/Shopify dashboard shows exact UTC cutoff)',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance:
        'Check the underlying card brand immediately: Amex F29 windows can close in as little as 7-14 days on Stripe/Shopify, whereas Visa/MC allow longer review.',
    },
    visaCe3: {
      applicable: true,
      status: 'conditional_visa_10_4',
      requirements: [...VISA_CE3_REQUIREMENTS],
      notes:
        'Visa CE 3.0 applies ONLY when the underlying card network is Visa and the network reason code is 10.4 (Stripe Smart Disputes / Visa CE 3.0 evidence fields).',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Prior Undisputed Settled Orders (2+ in 120-365 days for Visa CE 3.0) OR 3DS Proof',
        priority: 'mandatory',
        detail: 'Supply 2+ historical settled orders with matching IP/device + second core element for Visa 10.4, or 3DS/SafeKey/Identity Check liability shift proof.',
      },
      {
        item: 'Device Fingerprint, Checkout IP, Account ID & AVS/CVV Telemetry',
        priority: 'mandatory',
        detail: 'Demonstrate consistent cardholder identity across checkout, billing/shipping, and account history.',
      },
      {
        item: 'Static Proof of Delivery (Signature/GPS) or Digital Usage Logs',
        priority: 'mandatory',
        detail: 'Carrier POD screenshot matching checkout address or server login/consumption timestamps.',
      },
      {
        item: 'Customer Communications & Descriptor Clarity',
        priority: 'strong_corroborating',
        detail: 'Order confirmation emails, support interactions, and explicit link between billing descriptor and brand.',
      },
    ],
    autoLossPitfalls: [
      'Submitting AVS/CVV alone without delivery/usage proof or historical order correlation.',
      'Uploading multi-megabyte raw JSON dumps instead of a structured concise summary with labeled exhibits.',
      'Missing the Stripe/Shopify UTC evidence deadline (draft evidence saved in dashboard is NOT auto-submitted unless finalized!).',
    ],
    tacticalNotes: [
      'Inspect the underlying card network code inside Stripe/Shopify dispute details so you tailor evidence to Visa 10.4 CE 3.0 vs MC 4837/4863 vs Amex F29.',
    ],
  },
  {
    code: 'product_not_received',
    network: 'stripe',
    canonicalCategory: 'product_not_received',
    title: 'Stripe / Shopify Canonical — Product Not Received',
    summary:
      'Normalized processor category for non-delivery claims (maps to Visa 13.1, Mastercard 4855, Amex C08).',
    mappedNetworkCodes: { visa: ['13.1'], mastercard: ['4855'], amex: ['C08'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance: 'Submit static carrier proof of delivery (or digital access logs) showing full destination match before the processor deadline.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Visa CE 3.0 does not apply to product_not_received disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Carrier Proof of Delivery (Static Screenshot) with Destination Address Match',
        priority: 'mandatory',
        detail: 'Tracking ID, carrier name, shipped date, delivered date, and delivery city/state/ZIP matching checkout order.',
      },
      {
        item: 'Signature Confirmation or Carrier GPS/Photo POD',
        priority: 'strong_corroborating',
        detail: 'Recipient signature (vital on orders >= $250) or carrier photo/GPS coordinates.',
      },
      {
        item: 'Digital Provisioning / Usage Logs (if Digital or Service)',
        priority: 'mandatory',
        detail: 'Server delivery, download, license activation, or login timestamps.',
      },
    ],
    autoLossPitfalls: [
      'Tracking still stuck in transit or missing "Delivered" status.',
      'Providing tracking links instead of static rendered PDF screenshots.',
      'Unexplained shipping address change after checkout.',
    ],
    tacticalNotes: [
      'If carrier confirms parcel was lost in transit, file a carrier insurance claim and accept the dispute rather than contesting with incomplete tracking.',
    ],
  },
  {
    code: 'product_unacceptable',
    network: 'stripe',
    canonicalCategory: 'product_unacceptable',
    title: 'Stripe / Shopify Canonical — Product Unacceptable (Not as Described / Defective)',
    summary:
      'Normalized processor category for defective, damaged, or not-as-described disputes (maps to Visa 13.3, Mastercard 4853, Amex C31).',
    mappedNetworkCodes: { visa: ['13.3'], mastercard: ['4853'], amex: ['C31'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance: 'Submit exact product listing proof, disclosed return policy, and support correspondence showing good-faith resolution or buyer non-return.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Visa CE 3.0 does not apply to product_unacceptable disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Product Page Description & Fulfilled SKU Comparison',
        priority: 'mandatory',
        detail: 'Screenshots proving delivered product matched advertised specs, imagery, and sizing.',
      },
      {
        item: 'Checkout-Disclosed Return/Warranty Policy & Non-Return Proof',
        priority: 'mandatory',
        detail: 'Return window terms plus evidence the customer never returned the item or declined an RMA label.',
      },
      {
        item: 'Customer Support Transcript',
        priority: 'mandatory',
        detail: 'Complete correspondence proving merchant responsiveness and resolution offer.',
      },
    ],
    autoLossPitfalls: [
      'Ignoring the customer\'s specific defect allegation in the rebuttal summary.',
      'Failing to show return policy disclosure prior to checkout.',
    ],
    tacticalNotes: [
      'Highlight clearly whether the buyer still retains possession of the merchandise without returning it.',
    ],
  },
  {
    code: 'subscription_canceled',
    network: 'stripe',
    canonicalCategory: 'subscription_canceled',
    title: 'Stripe / Shopify Canonical — Subscription Canceled',
    summary:
      'Normalized processor category for cancelled recurring billing claims (maps to Visa 13.2, Mastercard 4841/4853, Amex C28).',
    mappedNetworkCodes: { visa: ['13.2'], mastercard: ['4841', '4853'], amex: ['C28'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance: 'Demonstrate express recurring consent, pre-renewal notices, cancellation policy compliance, and post-renewal usage/delivery.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Visa CE 3.0 does not apply to subscription_canceled disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Express Checkout Recurring Terms & Cancellation Disclosure',
        priority: 'mandatory',
        detail: 'Checkout capture showing billing interval, price, trial conversion date, and cancellation deadline.',
      },
      {
        item: 'Cancellation Audit Log & Pre-Renewal Reminders',
        priority: 'mandatory',
        detail: 'Proof no cancellation was received before cutoff plus sent reminder emails.',
      },
      {
        item: 'Post-Renewal Usage or Delivered Shipment',
        priority: 'strong_corroborating',
        detail: 'Active portal/app logins or delivered subscription box POD after the disputed charge.',
      },
    ],
    autoLossPitfalls: [
      'No pre-billing reminder for trial-to-paid conversion.',
      'Rebilling after a timestamped cancellation email or portal request.',
    ],
    tacticalNotes: [
      'Include the exact UTC timestamp of every billing notice, login, and support ticket to establish an airtight sequence.',
    ],
  },
  {
    code: 'duplicate',
    network: 'stripe',
    canonicalCategory: 'duplicate',
    title: 'Stripe / Shopify Canonical — Duplicate Processing',
    summary:
      'Normalized processor category where cardholder claims they were billed twice for the same order or service (maps to Visa 12.6, Mastercard 4834, Amex P08).',
    mappedNetworkCodes: { visa: ['12.6'], mastercard: ['4834'], amex: ['P08'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance: 'Provide side-by-side proof of two distinct orders (separate invoices, order IDs, timestamps, SKUs, or separate shipment tracking numbers).',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Visa CE 3.0 does not apply to duplicate processing disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Side-by-Side Comparison of Both Transactions (Distinct Orders)',
        priority: 'mandatory',
        detail: 'Two distinct order IDs, checkout timestamps, authorization codes, itemized SKUs, or quantities proving separate purchases.',
      },
      {
        item: 'Separate Fulfillment / Delivery Proof for Each Charge',
        priority: 'mandatory',
        detail: 'Two distinct carrier tracking numbers/PODs (or two distinct service periods/seats delivered).',
      },
      {
        item: 'Prior Refund ARN (if truly duplicated and already refunded)',
        priority: 'strong_corroborating',
        detail: 'If an accidental double charge occurred and was refunded, provide the refund ARN and date.',
      },
    ],
    autoLossPitfalls: [
      'Submitting documentation for only the disputed charge without showing the other non-disputed order side by side.',
      'Contesting an actual gateway retry double-charge where only one order was fulfilled.',
    ],
    tacticalNotes: [
      'Put a clean 2-column comparison table (Order #1 vs Order #2: timestamp, auth code, SKU, tracking ID, delivery date) on page 1.',
    ],
  },
  {
    code: 'credit_not_processed',
    network: 'stripe',
    canonicalCategory: 'credit_not_processed',
    title: 'Stripe / Shopify Canonical — Credit Not Processed',
    summary:
      'Normalized processor category where cardholder claims an agreed refund or return credit was never posted (maps to Visa 13.6/13.7, Mastercard 4853/4860, Amex C05).',
    mappedNetworkCodes: { visa: ['13.6', '13.7'], mastercard: ['4853', '4860'], amex: ['C05'] },
    responseWindows: {
      networkRepresentmentDays: 20,
      typicalProcessorDeadlineDays: '7-21 calendar days',
      issuerReviewDaysEstimate: '30-60 calendar days',
      guidance: 'Submit processor refund ARN receipt if refunded, or conspicuous checkout refund-policy disclosure + non-return/ineligibility proof.',
    },
    visaCe3: {
      applicable: false,
      status: 'not_applicable',
      requirements: [],
      notes: 'Visa CE 3.0 does not apply to credit_not_processed disputes.',
    },
    mandatoryEvidenceChecklist: [
      {
        item: 'Refund Settlement Proof (ARN) OR Conspicuous Refund Policy Ineligibility Proof',
        priority: 'mandatory',
        detail: 'Refund receipt with ARN/date/amount OR checkout capture proving buyer accepted non-refundable/window terms.',
      },
      {
        item: 'Return Tracking / Warehouse Receiving Audit',
        priority: 'mandatory',
        detail: 'Evidence that returned merchandise was never received back or failed disclosed return eligibility criteria.',
      },
      {
        item: 'Customer Support Correspondence',
        priority: 'strong_corroborating',
        detail: 'Email/chat record clarifying refund status or return instructions provided.',
      },
    ],
    autoLossPitfalls: [
      'Failing to show pre-checkout visibility of a "Final Sale" or restocking-fee policy.',
      'Omitting ARN when proving a refund was already issued.',
    ],
    tacticalNotes: [
      'Verify in your payment gateway whether a refund settled after the dispute opened; if so, include exact ARN and settlement date.',
    ],
  },
];

// Build prototype-safe null-prototype lookup tables
const PLAYBOOK_BY_KEY = buildFrozenLookup(RAW_PLAYBOOKS.map((entry) => [entry.code, Object.freeze(entry)]));

// Common category aliases -> canonical key
const ALIAS_LOOKUP = buildFrozenLookup([
  ['fraud', 'fraudulent'],
  ['unauthorized', 'fraudulent'],
  ['card_not_present_fraud', 'fraudulent'],
  ['cnp_fraud', 'fraudulent'],
  ['pnr', 'product_not_received'],
  ['item_not_received', 'product_not_received'],
  ['inr', 'product_not_received'],
  ['merchandise_not_received', 'product_not_received'],
  ['not_as_described', 'product_unacceptable'],
  ['item_not_as_described', 'product_unacceptable'],
  ['inad', 'product_unacceptable'],
  ['defective', 'product_unacceptable'],
  ['cancelled_subscription', 'subscription_canceled'],
  ['canceled_subscription', 'subscription_canceled'],
  ['recurring_canceled', 'subscription_canceled'],
  ['recurring_cancelled', 'subscription_canceled'],
  ['cancelled_recurring', 'subscription_canceled'],
  ['duplicate_charge', 'duplicate'],
  ['duplicate_processing', 'duplicate'],
  ['refund_not_processed', 'credit_not_processed'],
  ['credit_not_issued', 'credit_not_processed'],
  ['cancelled_merchandise', '13.7'],
  ['canceled_merchandise', '13.7'],
]);

export const SUPPORTED_REASON_CODES = Object.freeze(RAW_PLAYBOOKS.map((entry) => entry.code));

/**
 * Resolve a reason code or canonical category into a playbook entry.
 * Returns null if not found (when throwIfUnknown is false).
 */
export function resolveReasonCodeEntry(codeOrCategory, { network = undefined, throwIfUnknown = true } = {}) {
  const raw = assertString(codeOrCategory, 'codeOrCategory', { required: true, maxLength: 120 });
  const normalized = normalizeReasonCode(raw);

  let entry = safeDictGet(PLAYBOOK_BY_KEY, normalized, null);
  if (!entry) {
    const aliased = safeDictGet(ALIAS_LOOKUP, normalized, null);
    if (aliased) {
      entry = safeDictGet(PLAYBOOK_BY_KEY, aliased, null);
    }
  }

  if (!entry) {
    if (!throwIfUnknown) return null;
    throw new DomainError(
      'UNKNOWN_REASON_CODE',
      `Unsupported reason code or dispute category "${raw}". Supported values: ${SUPPORTED_REASON_CODES.join(', ')}.`,
      { input: raw, normalized, supportedCodes: [...SUPPORTED_REASON_CODES] },
    );
  }

  if (network !== undefined && network !== null && network !== '') {
    const normNet = assertString(network, 'network', { required: true, maxLength: 40 }).toLowerCase();
    if (!PLAYBOOK_NETWORKS.includes(normNet)) {
      throw new DomainError(
        'INVALID_NETWORK',
        `Unsupported network "${network}". Supported networks: ${PLAYBOOK_NETWORKS.join(', ')}.`,
      );
    }
    const isCanonical = entry.network === 'stripe';
    if (!isCanonical && normNet !== 'stripe' && normNet !== 'shopify_payments' && entry.network !== normNet) {
      throw new DomainError(
        'NETWORK_CODE_MISMATCH',
        `Reason code "${entry.code}" belongs to "${entry.network}", not "${normNet}".`,
        { code: entry.code, expectedNetwork: entry.network, providedNetwork: normNet },
      );
    }
  }

  return entry;
}

/**
 * Main handler for lookup_reason_code_playbook.
 */
export function lookupReasonCodePlaybook(args = {}) {
  if (!args || typeof args !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Arguments must be an object.');
  }
  const requestedNetwork = args.network;
  const entry = resolveReasonCodeEntry(args.codeOrCategory, {
    network: requestedNetwork,
    throwIfUnknown: true,
  });

  const effectiveNetwork =
    entry.network === 'stripe' && (requestedNetwork === 'shopify_payments' || requestedNetwork === 'stripe')
      ? requestedNetwork
      : entry.network;

  const structured = {
    code: entry.code,
    network: effectiveNetwork,
    canonicalCategory: entry.canonicalCategory,
    title: entry.title,
    summary: entry.summary,
    mappedNetworkCodes: entry.mappedNetworkCodes,
    responseWindows: entry.responseWindows,
    visaCe3: entry.visaCe3,
    mandatoryEvidenceChecklist: entry.mandatoryEvidenceChecklist,
    autoLossPitfalls: entry.autoLossPitfalls,
    tacticalNotes: entry.tacticalNotes,
  };

  const checklistText = entry.mandatoryEvidenceChecklist
    .map((item, idx) => `${idx + 1}. [${item.priority.toUpperCase()}] ${item.item}: ${item.detail}`)
    .join('\n');
  const pitfallsText = entry.autoLossPitfalls.map((p) => `- ${p}`).join('\n');

  const summaryText = [
    `Reason Code Playbook: ${entry.title}`,
    `Code: ${entry.code} | Network: ${effectiveNetwork} | Category: ${entry.canonicalCategory}`,
    `Response Window: ${entry.responseWindows.networkRepresentmentDays}d network / ${entry.responseWindows.typicalProcessorDeadlineDays} processor`,
    `Visa CE 3.0: ${entry.visaCe3.applicable ? entry.visaCe3.status : 'not_applicable'} — ${entry.visaCe3.notes}`,
    '',
    'Mandatory Evidence Checklist:',
    checklistText,
    '',
    'Common Auto-Loss Pitfalls:',
    pitfallsText,
  ].join('\n');

  return { summaryText, structured };
}
