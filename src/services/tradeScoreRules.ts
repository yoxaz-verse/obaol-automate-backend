export const TRADE_SCORE_RULES = {
  dealOutcomePoints: 75,
  dealCompletionBonus: 2.5,
  dealCompletionBonusLimit: 10,
  tenurePoints: 40,
  tenureDaysLimit: 365,
  activeMemberPoints: 60,
  activeMemberLimit: 3,
  approvedListingPoints: 55,
  approvedListingLimit: 20,
  liveListingPoints: 45,
  liveListingLimit: 10,
  ratePeerMinimum: 3,
  unevaluatedRateScore: 50,
  verificationCheckPoints: 20,
  scoreMaximum: 1000,
} as const;

export const clampScore = (value: number, min = 0, max = 100) =>
  Math.min(max, Math.max(min, Number.isFinite(value) ? value : 0));

export function calculateDealPerformance(completedDeals: number, cancelledDeals: number) {
  const total = completedDeals + cancelledDeals;
  if (!total) return 0;
  return clampScore(
    (completedDeals / total) * TRADE_SCORE_RULES.dealOutcomePoints
      + Math.min(completedDeals, TRADE_SCORE_RULES.dealCompletionBonusLimit) * TRADE_SCORE_RULES.dealCompletionBonus,
  );
}

export function calculateActivityAndTenure(tenureDays: number, activeMembers: number) {
  return clampScore(
    Math.min(tenureDays, TRADE_SCORE_RULES.tenureDaysLimit) / TRADE_SCORE_RULES.tenureDaysLimit * TRADE_SCORE_RULES.tenurePoints
      + Math.min(activeMembers, TRADE_SCORE_RULES.activeMemberLimit) / TRADE_SCORE_RULES.activeMemberLimit * TRADE_SCORE_RULES.activeMemberPoints,
  );
}

export function calculateListingQuality(approvedListings: number, liveListings: number) {
  return clampScore(
    Math.min(approvedListings, TRADE_SCORE_RULES.approvedListingLimit) / TRADE_SCORE_RULES.approvedListingLimit * TRADE_SCORE_RULES.approvedListingPoints
      + Math.min(liveListings, TRADE_SCORE_RULES.liveListingLimit) / TRADE_SCORE_RULES.liveListingLimit * TRADE_SCORE_RULES.liveListingPoints,
  );
}

export function calculateRateDeviationScore(deviationPercent: number, allowedDeviationPercent: number) {
  return clampScore(100 - deviationPercent * (100 / allowedDeviationPercent));
}
