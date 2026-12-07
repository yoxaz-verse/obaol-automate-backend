import mongoose from "mongoose";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { AssociateModel } from "../database/models/associate";
import { OrderModel } from "../database/models/order";
import { VariantRateModel } from "../database/models/variantRate";
import { RateQualityReviewModel, TradeScoreAdjustmentModel, TradeScoreConfigModel, TradeScoreHistoryModel, TradeScoreSnapshotModel, defaultComponents, defaultTiers } from "../database/models/tradeScore";
import { calculateActivityAndTenure, calculateDealPerformance, calculateListingQuality, calculateRateDeviationScore, clampScore, TRADE_SCORE_RULES } from "./tradeScoreRules";

const round = (value: number) => Math.round(value * 100) / 100;

export async function ensureTradeScoreConfig(adminId?: string) {
  let published: any = await TradeScoreConfigModel.findOne({ status: "PUBLISHED" }).sort({ version: -1 }).lean();
  if (!published) {
    published = await TradeScoreConfigModel.create({ version: 1, status: "PUBLISHED", components: defaultComponents, tiers: defaultTiers, publishedAt: new Date(), publishedBy: adminId || null, createdBy: adminId || null });
    published = published.toObject();
  }
  return published;
}

function tierFor(config: any, score: number) {
  return [...(config.tiers || [])].sort((a: any, b: any) => Number(b.minScore) - Number(a.minScore)).find((tier: any) => score >= Number(tier.minScore)) || config.tiers?.[0];
}

export async function calculateTradeScore(companyId: string, reason = "RECALCULATION") {
  if (!mongoose.Types.ObjectId.isValid(companyId)) throw new Error("Invalid company id.");
  const config: any = await ensureTradeScoreConfig();
  const company: any = await AssociateCompanyModel.findById(companyId).lean();
  if (!company) throw new Error("Company not found.");
  const now = new Date();
  const activitySince = new Date(now.getTime() - Number(config.rules?.activityWindowDays || 90) * 86400000);
  const rateSince = new Date(now.getTime() - Number(config.rules?.rateBenchmarkWindowDays || 90) * 86400000);

  const [members, completedDeals, cancelledDeals, activeDeals, listings, reviews, adjustments] = await Promise.all([
    AssociateModel.find({ associateCompany: company._id, isDeleted: { $ne: true } }).select("lastLoginAt createdAt").lean(),
    OrderModel.countDocuments({ participantCompanyIds: company._id, $or: [{ workflowStage: "COMPLETED" }, { status: { $regex: /complete|delivered|closed/i } }] }),
    OrderModel.countDocuments({ participantCompanyIds: company._id, status: { $regex: /cancel/i } }),
    OrderModel.countDocuments({ participantCompanyIds: company._id, status: { $not: /complete|delivered|closed|cancel/i } }),
    VariantRateModel.find({ associateCompany: company._id, isDeleted: { $ne: true } }).select("_id rate productVariant unit isLive approvalStatus createdAt updatedAt").lean(),
    RateQualityReviewModel.find({ companyId: company._id }).lean(),
    TradeScoreAdjustmentModel.find({ companyId: company._id, revokedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }).lean(),
  ]);

  const dealsRaw = calculateDealPerformance(completedDeals, cancelledDeals);
  const recentActiveMembers = members.filter((m: any) => m.lastLoginAt && new Date(m.lastLoginAt) >= activitySince).length;
  const tenureDays = Math.max(0, Math.floor((now.getTime() - new Date(company.createdAt || now).getTime()) / 86400000));
  const activityRaw = calculateActivityAndTenure(tenureDays, recentActiveMembers);
  const approvedListings = listings.filter((x: any) => String(x.approvalStatus || "APPROVED") === "APPROVED");
  const liveListings = approvedListings.filter((x: any) => x.isLive);
  const listingsRaw = calculateListingQuality(approvedListings.length, liveListings.length);

  const reviewByRate = new Map(reviews.map((r: any) => [String(r.variantRateId), r.decision]));
  let qualitySum = 0, qualityCount = 0;
  for (const listing of approvedListings) {
    const decision = reviewByRate.get(String(listing._id));
    if (decision) { qualitySum += decision === "APPROVED" || decision === "CORRECTED" ? 100 : 0; qualityCount++; continue; }
    const peers: any[] = await VariantRateModel.find({ _id: { $ne: listing._id }, productVariant: listing.productVariant, unit: listing.unit, isDeleted: { $ne: true }, approvalStatus: "APPROVED", updatedAt: { $gte: rateSince }, rate: { $gt: 0 } }).select("rate").limit(100).lean();
    if (peers.length < TRADE_SCORE_RULES.ratePeerMinimum) continue;
    const values = peers.map((x: any) => Number(x.rate)).sort((a, b) => a - b); const median = values[Math.floor(values.length / 2)];
    const deviation = Math.abs(Number(listing.rate) - median) / median * 100;
    qualitySum += calculateRateDeviationScore(deviation, Number(config.rules?.rateGoodDeviationPercent || 15)); qualityCount++;
  }
  const rateQualityRaw = qualityCount ? qualitySum / qualityCount : TRADE_SCORE_RULES.unevaluatedRateScore;
  const verificationChecks = [company.registrationStatus === "APPROVED", company.gstVerificationStatus === "VERIFIED", Boolean(company.iecCode || company.cin || company.legalRegistrationNumber), Boolean(company.email && company.phone), Boolean(company.description || company.aboutUs)];
  const verificationRaw = verificationChecks.filter(Boolean).length / verificationChecks.length * 100;
  const rawByKey: Record<string, { value: number; metrics: any; guidance: string }> = {
    deals: { value: dealsRaw, metrics: { completedDeals, cancelledDeals, activeDeals }, guidance: "Complete genuine deals and avoid cancellations." },
    activity: { value: activityRaw, metrics: { tenureDays, activeMembersLastWindow: recentActiveMembers, windowDays: Number(config.rules?.activityWindowDays || 90) }, guidance: "Keep company members active on OBAOL." },
    listings: { value: listingsRaw, metrics: { approvedListings: approvedListings.length, liveListings: liveListings.length }, guidance: "Maintain complete, approved product listings." },
    rateQuality: { value: rateQualityRaw, metrics: { evaluatedRates: qualityCount, reviewedRates: reviews.length }, guidance: "Publish fresh, market-aligned rates." },
    verification: { value: verificationRaw, metrics: { completedChecks: verificationChecks.filter(Boolean).length, totalChecks: verificationChecks.length }, guidance: "Complete company and statutory verification." },
  };
  const breakdown = (config.components || []).filter((c: any) => c.enabled).map((component: any) => ({ key: component.key, label: component.label, weight: component.weight, rawScore: round(rawByKey[component.key]?.value || 0), points: round((rawByKey[component.key]?.value || 0) * Number(component.weight)), metrics: rawByKey[component.key]?.metrics || {}, guidance: rawByKey[component.key]?.guidance || "" }));
  const rawScore = Math.round(clampScore(breakdown.reduce((sum: number, c: any) => sum + c.points, 0) / 100) * 10);
  const adjustmentTotal = adjustments.reduce((sum: number, a: any) => sum + Number(a.amount || 0), 0);
  const score = Math.round(clampScore(rawScore + adjustmentTotal, 0, TRADE_SCORE_RULES.scoreMaximum));
  const tier: any = tierFor(config, score);
  const snapshot: any = { companyId: company._id, algorithmVersion: config.version, rawScore, adjustmentTotal, score, tierKey: tier.key, tierLabel: tier.label, entitlements: tier.entitlements || {}, breakdown, calculatedAt: now, sourceDataCutoff: now };
  await Promise.all([TradeScoreSnapshotModel.findOneAndUpdate({ companyId: company._id }, { $set: snapshot }, { upsert: true, new: true }), TradeScoreHistoryModel.create({ ...snapshot, reason })]);
  return snapshot;
}

export async function getTradeScore(companyId: string, recalculateIfMissing = true) {
  const snapshot: any = await TradeScoreSnapshotModel.findOne({ companyId }).lean();
  return snapshot || (recalculateIfMissing ? calculateTradeScore(companyId, "INITIAL") : null);
}

export async function assertTradeEntitlement(companyId: string, key: string, options: { currentCount?: number } = {}) {
  const snapshot: any = await getTradeScore(companyId);
  const value = snapshot?.entitlements?.[key];
  if (value === false || value === undefined || (typeof value === "number" && value >= 0 && options.currentCount !== undefined && options.currentCount >= value)) {
    const error: any = new Error(`Trade Score does not unlock ${key}.`); error.status = 403; error.code = "TRADE_SCORE_INELIGIBLE"; error.tradeScore = { score: snapshot?.score, tier: snapshot?.tierKey, capability: key, limit: value }; throw error;
  }
  return { snapshot, value };
}

export async function rebuildAllTradeScores() {
  const ids = await AssociateCompanyModel.find({ registrationStatus: "APPROVED", isDeleted: { $ne: true } }).distinct("_id");
  let updated = 0; for (const id of ids) { try { await calculateTradeScore(String(id), "NIGHTLY_REBUILD"); updated++; } catch { /* continue and expose count in logs */ } }
  return updated;
}
