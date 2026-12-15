/**
 * Tool 6: calculate_dispute_fight_roi
 * Exact BigInt integer-cent expected-value & breakeven win-rate calculator comparing:
 *   - fight (submit representment)
 *   - accept (concede chargeback)
 *   - pre_dispute_alert (Ethoca / Verifi RDR automated refund deflection)
 */

import { DomainError } from '../lib/common.mjs';
import {
  BPS_SCALE,
  applyRateToCents,
  bigIntToSafeNumber,
  bpsToPctNumber,
  centsToUsd,
  formatBpsAsPct,
  formatUsd,
  normalizeCurrency,
  parseMoneyToCents,
  parsePctToBps,
  parsePctToRateScaled,
  ratioToBps,
  ratioToPctNumber,
} from '../lib/money.mjs';

/**
 * Compute exact breakeven win rate p* = numerator / denominator in bps & %.
 */
function computeBreakevenRate(numeratorCents, denominatorCents) {
  if (denominatorCents <= 0n) {
    return {
      winRateBps: null,
      winRatePct: null,
      achievable: false,
      dominanceNote: 'Zero recoverable amount on win.',
    };
  }
  if (numeratorCents <= 0n) {
    return {
      winRateBps: 0,
      winRatePct: 0,
      achievable: true,
      dominanceNote: 'Fighting has zero or negative incremental cost vs alternative (breakeven <= 0%).',
    };
  }
  const exactBps = ratioToBps(numeratorCents, denominatorCents);
  const exactPct = ratioToPctNumber(numeratorCents, denominatorCents, 2);
  const achievable = numeratorCents <= denominatorCents;
  return {
    winRateBps: bigIntToSafeNumber(exactBps, 'winRateBps'),
    winRatePct: exactPct,
    achievable,
    dominanceNote: achievable
      ? `Fight breaks even at ${formatBpsAsPct(exactBps)} (${exactBps.toString()} bps) win rate.`
      : `Breakeven (${formatBpsAsPct(exactBps)}) exceeds 100%; fighting cannot beat this alternative even at a 100% win rate.`,
  };
}

/**
 * Main handler for calculate_dispute_fight_roi.
 */
export function calculateDisputeFightRoi(args = {}) {
  if (!args || typeof args !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Arguments must be an object.');
  }

  const currency = normalizeCurrency(args.currency ?? 'USD', 'currency');

  const orderAmountCents = parseMoneyToCents(args.orderAmountUsd, 'orderAmountUsd', {
    allowNegative: false,
    allowZero: false,
  });
  const disputeFeeCents = parseMoneyToCents(args.disputeFeeUsd ?? 15, 'disputeFeeUsd', {
    allowNegative: false,
    allowZero: true,
  });
  const disputeFeeNonRefundable =
    args.disputeFeeNonRefundable === undefined ? true : Boolean(args.disputeFeeNonRefundable);
  const cogsCents = parseMoneyToCents(args.cogsUsd ?? 0, 'cogsUsd', {
    allowNegative: false,
    allowZero: true,
  });
  const shippingCostCents = parseMoneyToCents(args.shippingCostUsd ?? 0, 'shippingCostUsd', {
    allowNegative: false,
    allowZero: true,
  });
  const opsLaborCostCents = parseMoneyToCents(args.opsLaborCostUsd ?? 0, 'opsLaborCostUsd', {
    allowNegative: false,
    allowZero: true,
  });

  const hasRdrAlert = args.rdrAlertFeeUsd !== undefined && args.rdrAlertFeeUsd !== null;
  const rdrAlertFeeCents = hasRdrAlert
    ? parseMoneyToCents(args.rdrAlertFeeUsd, 'rdrAlertFeeUsd', {
        allowNegative: false,
        allowZero: true,
      })
    : null;

  const vampPenaltyAvoidedCents = parseMoneyToCents(args.vampPenaltyAvoidedUsd ?? 0, 'vampPenaltyAvoidedUsd', {
    allowNegative: false,
    allowZero: true,
  });

  const winRateBps = parsePctToBps(args.estimatedWinRatePct, 'estimatedWinRatePct', {
    minBps: 0n,
    maxBps: BPS_SCALE,
  });
  const winRateScaled = parsePctToRateScaled(args.estimatedWinRatePct, 'estimatedWinRatePct', {
    minScaled: 0n,
    maxScaled: 1_000_000n,
  });

  // Exact BigInt order-lifecycle P&L & dispute-stage cashflow for each strategy
  // Fulfilled sunk costs: C + S
  const fulfilledCostCents = cogsCents + shippingCostCents;
  const recoverableOnWinCents = disputeFeeNonRefundable
    ? orderAmountCents
    : orderAmountCents + disputeFeeCents;

  // 1. ACCEPT (concede chargeback: lose order revenue, pay dispute fee, goods/shipping unrecovered)
  const acceptNetEvCents = -(fulfilledCostCents + disputeFeeCents);
  const acceptDisputeImpactCents = -(orderAmountCents + disputeFeeCents);

  // 2. FIGHT (submit representment with win probability p)
  // If WIN:  order revenue kept (+A), minus COGS (-C), minus shipping (-S), minus labor (-L), minus non-refundable fee (-F if non-ref)
  // If LOSE: order revenue debited (0), minus COGS (-C), minus shipping (-S), minus labor (-L), minus fee (-F)
  // Notice: winOutcome - loseOutcome === recoverableOnWinCents (A if non-ref, A + F if refundable)
  const fightLoseOutcomeCents = -(fulfilledCostCents + disputeFeeCents + opsLaborCostCents);
  const fightWinOutcomeCents = fightLoseOutcomeCents + recoverableOnWinCents;
  const expectedRecoveryCents = applyRateToCents(recoverableOnWinCents, winRateScaled);
  const fightNetEvCents = fightLoseOutcomeCents + expectedRecoveryCents;
  const fightDisputeImpactCents = -(orderAmountCents + disputeFeeCents + opsLaborCostCents) + expectedRecoveryCents;

  // 3. PRE-DISPUTE ALERT (Ethoca / Verifi RDR)
  // Auto-refunds before chargeback hits: avoids dispute fee F and VAMP strike, pays alert fee R, goods/shipping unrecovered
  let rdrNetEvCents = null;
  let rdrDisputeImpactCents = null;
  if (hasRdrAlert) {
    rdrNetEvCents = -(fulfilledCostCents + rdrAlertFeeCents) + vampPenaltyAvoidedCents;
    rdrDisputeImpactCents = -(orderAmountCents + rdrAlertFeeCents) + vampPenaltyAvoidedCents;
  }

  // Exact breakeven win rates
  // Fight vs Accept: p * recoverableOnWin - L = 0 => p* = L / recoverableOnWin
  const breakevenVsAccept = computeBreakevenRate(opsLaborCostCents, recoverableOnWinCents);

  // Fight vs Pre-Dispute Alert (RDR):
  //   fightNetEv = -(C+S+F+L) + p * recoverableOnWin
  //   rdrNetEv   = -(C+S+R) + V
  //   Equal when p * recoverableOnWin = F + L - R + V
  const breakevenVsRdr = hasRdrAlert
    ? computeBreakevenRate(
        disputeFeeCents + opsLaborCostCents - rdrAlertFeeCents + vampPenaltyAvoidedCents,
        recoverableOnWinCents,
      )
    : null;

  // Rank available strategies deterministically (tie-breaker: pre_dispute_alert > accept > fight)
  const tieOrder = { pre_dispute_alert: 0, accept: 1, fight: 2 };
  const candidates = [
    { strategy: 'fight', evCents: fightNetEvCents },
    { strategy: 'accept', evCents: acceptNetEvCents },
  ];
  if (hasRdrAlert) {
    candidates.push({ strategy: 'pre_dispute_alert', evCents: rdrNetEvCents });
  }

  candidates.sort((a, b) => {
    if (a.evCents !== b.evCents) return a.evCents > b.evCents ? -1 : 1;
    return tieOrder[a.strategy] - tieOrder[b.strategy];
  });

  const best = candidates[0];
  const worst = candidates[candidates.length - 1];
  const savingsVsWorstCents = best.evCents - worst.evCents;
  const savingsVsAcceptCents = best.evCents - acceptNetEvCents;
  const fightIncrementalVsAcceptCents = fightNetEvCents - acceptNetEvCents;

  // Exact ROI % on representment labor when labor > 0
  const fightLaborRoiPct =
    opsLaborCostCents > 0n ? ratioToPctNumber(fightIncrementalVsAcceptCents, opsLaborCostCents, 2) : null;

  // Clear deterministic recommendation rationale
  let rationale;
  if (best.strategy === 'fight') {
    rationale = `Fight wins with net EV ${formatUsd(fightNetEvCents, currency)} (${formatUsd(fightIncrementalVsAcceptCents, currency)} better than accepting), because estimated win rate (${formatBpsAsPct(winRateBps)}) exceeds the ${breakevenVsAccept.winRatePct}% fight-vs-accept breakeven threshold.`;
  } else if (best.strategy === 'pre_dispute_alert') {
    rationale = `Pre-dispute alert (RDR/Ethoca) wins with net EV ${formatUsd(rdrNetEvCents, currency)}, saving ${formatUsd(savingsVsWorstCents, currency)} vs the worst option (${worst.strategy}) while preventing a formal chargeback ratio strike.`;
  } else {
    rationale = `Accepting is optimal with net EV ${formatUsd(acceptNetEvCents, currency)} — estimated win rate (${formatBpsAsPct(winRateBps)}) is too low to recover the ${formatUsd(opsLaborCostCents, currency)} representment labor cost${hasRdrAlert ? `, and the ${formatUsd(rdrAlertFeeCents, currency)} alert fee outweighs avoided fees` : ''}.`;
  }

  const structured = {
    currency,
    inputs: {
      orderAmountCents: bigIntToSafeNumber(orderAmountCents, 'orderAmountCents'),
      orderAmountUsd: centsToUsd(orderAmountCents),
      disputeFeeCents: bigIntToSafeNumber(disputeFeeCents, 'disputeFeeCents'),
      disputeFeeUsd: centsToUsd(disputeFeeCents),
      disputeFeeNonRefundable,
      cogsCents: bigIntToSafeNumber(cogsCents, 'cogsCents'),
      shippingCostCents: bigIntToSafeNumber(shippingCostCents, 'shippingCostCents'),
      opsLaborCostCents: bigIntToSafeNumber(opsLaborCostCents, 'opsLaborCostCents'),
      ...(hasRdrAlert
        ? {
            rdrAlertFeeCents: bigIntToSafeNumber(rdrAlertFeeCents, 'rdrAlertFeeCents'),
            rdrAlertFeeUsd: centsToUsd(rdrAlertFeeCents),
          }
        : {}),
      vampPenaltyAvoidedCents: bigIntToSafeNumber(vampPenaltyAvoidedCents, 'vampPenaltyAvoidedCents'),
      estimatedWinRateBps: bigIntToSafeNumber(winRateBps, 'winRateBps'),
      estimatedWinRatePct: bpsToPctNumber(winRateBps),
    },
    strategies: {
      fight: {
        netEvCents: bigIntToSafeNumber(fightNetEvCents, 'fightNetEvCents'),
        netEvUsd: centsToUsd(fightNetEvCents),
        disputeStageImpactCents: bigIntToSafeNumber(fightDisputeImpactCents, 'fightDisputeImpactCents'),
        disputeStageImpactUsd: centsToUsd(fightDisputeImpactCents),
        winOutcomeNetCents: bigIntToSafeNumber(fightWinOutcomeCents, 'fightWinOutcomeCents'),
        loseOutcomeNetCents: bigIntToSafeNumber(fightLoseOutcomeCents, 'fightLoseOutcomeCents'),
        recoverableOnWinCents: bigIntToSafeNumber(recoverableOnWinCents, 'recoverableOnWinCents'),
        expectedRecoveryCents: bigIntToSafeNumber(expectedRecoveryCents, 'expectedRecoveryCents'),
        incrementalVsAcceptCents: bigIntToSafeNumber(fightIncrementalVsAcceptCents, 'fightIncrementalVsAcceptCents'),
        incrementalVsAcceptUsd: centsToUsd(fightIncrementalVsAcceptCents),
        ...(fightLaborRoiPct !== null ? { representmentLaborRoiPct: fightLaborRoiPct } : {}),
      },
      accept: {
        netEvCents: bigIntToSafeNumber(acceptNetEvCents, 'acceptNetEvCents'),
        netEvUsd: centsToUsd(acceptNetEvCents),
        disputeStageImpactCents: bigIntToSafeNumber(acceptDisputeImpactCents, 'acceptDisputeImpactCents'),
        disputeStageImpactUsd: centsToUsd(acceptDisputeImpactCents),
      },
      preDisputeAlert: hasRdrAlert
        ? {
            available: true,
            netEvCents: bigIntToSafeNumber(rdrNetEvCents, 'rdrNetEvCents'),
            netEvUsd: centsToUsd(rdrNetEvCents),
            disputeStageImpactCents: bigIntToSafeNumber(rdrDisputeImpactCents, 'rdrDisputeImpactCents'),
            disputeStageImpactUsd: centsToUsd(rdrDisputeImpactCents),
            rdrAlertFeeCents: bigIntToSafeNumber(rdrAlertFeeCents, 'rdrAlertFeeCents'),
            vampPenaltyAvoidedCents: bigIntToSafeNumber(vampPenaltyAvoidedCents, 'vampPenaltyAvoidedCents'),
          }
        : {
            available: false,
            note: 'Provide rdrAlertFeeUsd to model Ethoca/Verifi RDR pre-dispute deflection.',
          },
    },
    breakeven: {
      vsAccept: breakevenVsAccept,
      ...(breakevenVsRdr ? { vsPreDisputeAlert: breakevenVsRdr } : {}),
    },
    comparison: {
      recommendedStrategy: best.strategy,
      worstStrategy: worst.strategy,
      rankedStrategies: candidates.map((c) => ({
        strategy: c.strategy,
        netEvCents: bigIntToSafeNumber(c.evCents, 'evCents'),
        netEvUsd: centsToUsd(c.evCents),
      })),
      savingsVsWorstCents: bigIntToSafeNumber(savingsVsWorstCents, 'savingsVsWorstCents'),
      savingsVsWorstUsd: centsToUsd(savingsVsWorstCents),
      savingsVsAcceptCents: bigIntToSafeNumber(savingsVsAcceptCents, 'savingsVsAcceptCents'),
      savingsVsAcceptUsd: centsToUsd(savingsVsAcceptCents),
      rationale,
    },
  };

  const summaryLines = [
    `Dispute Fight ROI Analysis — Recommended: ${best.strategy.toUpperCase()}`,
    `Order: ${formatUsd(orderAmountCents, currency)} | Dispute Fee: ${formatUsd(disputeFeeCents, currency)} (${disputeFeeNonRefundable ? 'non-refundable' : 'refundable on win'}) | COGS+Ship: ${formatUsd(fulfilledCostCents, currency)} | Ops Labor: ${formatUsd(opsLaborCostCents, currency)} | Est. Win Rate: ${formatBpsAsPct(winRateBps)}`,
    `Breakeven Win Rate (Fight vs Accept): ${breakevenVsAccept.winRatePct !== null ? `${breakevenVsAccept.winRatePct}% (${breakevenVsAccept.winRateBps} bps)` : 'N/A'}`,
    ...(breakevenVsRdr
      ? [
          `Breakeven Win Rate (Fight vs RDR): ${breakevenVsRdr.winRatePct !== null ? `${breakevenVsRdr.winRatePct}% (${breakevenVsRdr.winRateBps} bps)` : 'N/A'}`,
        ]
      : []),
    `Strategy Net EVs: Fight ${formatUsd(fightNetEvCents, currency)} | Accept ${formatUsd(acceptNetEvCents, currency)}${hasRdrAlert ? ` | Pre-Dispute Alert ${formatUsd(rdrNetEvCents, currency)}` : ''}`,
    `Savings vs Worst (${worst.strategy}): ${formatUsd(savingsVsWorstCents, currency)}`,
    `Rationale: ${rationale}`,
  ];

  return { summaryText: summaryLines.join('\n'), structured };
}
