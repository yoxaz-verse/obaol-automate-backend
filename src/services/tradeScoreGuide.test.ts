import { describe, expect, it } from "vitest";
import { TRADE_SCORE_COMPONENT_KEYS, defaultComponents, defaultTiers } from "../database/models/tradeScore";
import { resolveTierDetails, resolveTradeScoreGuide, TRADE_SCORE_GUIDE_DEFINITIONS } from "./tradeScoreGuide";
import { calculateDealPerformance, calculateRateDeviationScore, TRADE_SCORE_RULES } from "./tradeScoreRules";

const config = (overrides: any = {}) => ({
  version: 7,
  status: "DRAFT",
  components: defaultComponents,
  tiers: defaultTiers,
  rules: { activityWindowDays: 45, rateBenchmarkWindowDays: 60, rateGoodDeviationPercent: 12 },
  ...overrides,
});

describe("Trade Score guide", () => {
  it("covers every canonical component with complete developer metadata", () => {
    expect(Object.keys(TRADE_SCORE_GUIDE_DEFINITIONS).sort()).toEqual([...TRADE_SCORE_COMPONENT_KEYS].sort());
    for (const definition of Object.values(TRADE_SCORE_GUIDE_DEFINITIONS)) {
      expect(definition.summary).toBeTruthy();
      expect(definition.calculation).toBeTruthy();
      expect(definition.parameters.length).toBeGreaterThan(0);
    }
  });

  it("resolves weights, enabled state, and configurable rule values", () => {
    const guide = resolveTradeScoreGuide(config({ components: defaultComponents.map((item, index) => ({ ...item, weight: index ? item.weight : 30, enabled: index !== 4 })) }));
    expect(guide.rules).toEqual({ activityWindowDays: 45, rateBenchmarkWindowDays: 60, rateGoodDeviationPercent: 12 });
    expect(guide.components[0]).toMatchObject({ key: "deals", weight: 30, enabled: true });
    expect(guide.components[4]).toMatchObject({ key: "verification", enabled: false });
  });

  it("derives Standard and open-ended tier ranges from sorted thresholds", () => {
    const tiers = resolveTierDetails([...defaultTiers].reverse());
    expect(tiers.find(tier => tier.key === "STANDARD")).toMatchObject({ minScore: 250, maxScore: 499, entitlements: defaultTiers[1].entitlements });
    expect(tiers.at(-1)).toMatchObject({ key: "TRUSTED", minScore: 750, maxScore: null });
  });

  it("keeps formula metadata tied to the calculation constants", () => {
    expect(calculateDealPerformance(10, 0)).toBe(100);
    expect(calculateDealPerformance(0, 0)).toBe(0);
    expect(calculateRateDeviationScore(12, 12)).toBe(0);
    const guide = resolveTradeScoreGuide(config());
    expect(guide.components.find(component => component.key === "deals")?.calculation).toContain(String(TRADE_SCORE_RULES.dealCompletionBonus));
    expect(guide.general.adjustment).toContain("after the base score");
    expect(guide.general.adjustment).toContain("0 and 1000");
  });
});
