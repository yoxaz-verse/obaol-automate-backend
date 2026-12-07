import { TRADE_SCORE_COMPONENT_KEYS } from "../database/models/tradeScore";
import { TRADE_SCORE_RULES } from "./tradeScoreRules";

type Config = { version?: number; status?: string; components?: any[]; tiers?: any[]; rules?: Record<string, number> };

const definitions: Record<string, { summary: string; calculation: string; parameters: string[]; caps: string[]; specialCases: string[] }> = {
  deals: {
    summary: "Rewards completed trade execution and penalizes cancellations.",
    calculation: `${TRADE_SCORE_RULES.dealOutcomePoints} points come from completed deals as a share of completed plus cancelled deals. Add ${TRADE_SCORE_RULES.dealCompletionBonus} points for each of the first ${TRADE_SCORE_RULES.dealCompletionBonusLimit} completed deals.`,
    parameters: ["Completed deals", "Cancelled deals", "Active deals (informational only)"],
    caps: [`Completion bonus stops after ${TRADE_SCORE_RULES.dealCompletionBonusLimit} completed deals (${TRADE_SCORE_RULES.dealCompletionBonus * TRADE_SCORE_RULES.dealCompletionBonusLimit} points maximum).`],
    specialCases: ["No completed or cancelled deals produces a raw score of 0."],
  },
  activity: {
    summary: "Measures company tenure and recent member activity.",
    calculation: `${TRADE_SCORE_RULES.tenurePoints} points come from company age and ${TRADE_SCORE_RULES.activeMemberPoints} points come from recently active members.`,
    parameters: ["Company age", "Members active during the configured activity window"],
    caps: [`Tenure reaches its cap at ${TRADE_SCORE_RULES.tenureDaysLimit} days.`, `Member activity reaches its cap at ${TRADE_SCORE_RULES.activeMemberLimit} active members.`],
    specialCases: [],
  },
  listings: {
    summary: "Rewards approved listings and listings that are live.",
    calculation: `${TRADE_SCORE_RULES.approvedListingPoints} points come from approved listings and ${TRADE_SCORE_RULES.liveListingPoints} points come from live approved listings.`,
    parameters: ["Approved listings", "Live approved listings"],
    caps: [`Approved listings are capped at ${TRADE_SCORE_RULES.approvedListingLimit}.`, `Live approved listings are capped at ${TRADE_SCORE_RULES.liveListingLimit}.`],
    specialCases: [],
  },
  rateQuality: {
    summary: "Measures whether published rates are reviewed or aligned with recent peer rates.",
    calculation: "Approved or corrected reviewed rates score 100 and rejected rates score 0. Unreviewed rates are compared with the median of recent peer rates and decline linearly as deviation increases.",
    parameters: ["Rate review decision", "Recent peer-rate median", "Configured benchmark window", "Configured maximum deviation"],
    caps: [`At least ${TRADE_SCORE_RULES.ratePeerMinimum} peer rates are required for a benchmark.`],
    specialCases: [`When no rate can be evaluated, the raw score is ${TRADE_SCORE_RULES.unevaluatedRateScore}.`],
  },
  verification: {
    summary: "Measures completion of core company and statutory verification signals.",
    calculation: `Each completed verification check contributes ${TRADE_SCORE_RULES.verificationCheckPoints} points.`,
    parameters: ["Approved registration", "Verified GST", "IEC, CIN, or legal registration number", "Email and phone", "Company description or About text"],
    caps: ["Five checks produce a maximum raw score of 100."],
    specialCases: [],
  },
};

const definitionKeys = Object.keys(definitions).sort();
const componentKeys = [...TRADE_SCORE_COMPONENT_KEYS].sort();
if (definitionKeys.join("|") !== componentKeys.join("|")) throw new Error("Trade Score guide keys do not match component keys.");

function tierDetails(tiers: any[] = []) {
  const sorted = [...tiers].sort((a, b) => Number(a.minScore) - Number(b.minScore));
  return sorted.map((tier, index) => ({
    key: tier.key,
    label: tier.label,
    minScore: Number(tier.minScore),
    maxScore: sorted[index + 1] ? Number(sorted[index + 1].minScore) - 1 : null,
    entitlements: tier.entitlements || {},
  }));
}

export function resolveTradeScoreGuide(config: Config) {
  const components = (config.components || []).map(component => ({
    ...definitions[component.key],
    key: component.key,
    label: component.label,
    weight: Number(component.weight),
    enabled: component.enabled !== false,
  }));
  return {
    algorithmVersion: config.version,
    configStatus: config.status,
    general: {
      summary: "Each enabled component produces a raw score from 0 to 100. Apply its configured weight, combine the results, and scale the base score to 0–1000.",
      adjustment: `Active audited adjustments are applied after the base score. The final score is clamped between 0 and ${TRADE_SCORE_RULES.scoreMaximum}.`,
    },
    rules: {
      activityWindowDays: Number(config.rules?.activityWindowDays || 90),
      rateBenchmarkWindowDays: Number(config.rules?.rateBenchmarkWindowDays || 90),
      rateGoodDeviationPercent: Number(config.rules?.rateGoodDeviationPercent || 15),
    },
    components,
    tiers: tierDetails(config.tiers),
  };
}

export { definitions as TRADE_SCORE_GUIDE_DEFINITIONS, tierDetails as resolveTierDetails };
