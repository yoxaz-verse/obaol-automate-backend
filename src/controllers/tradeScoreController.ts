import { NextFunction, Request, Response } from "express";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { AssociateModel } from "../database/models/associate";
import { RateQualityReviewModel, TradeScoreAdjustmentModel, TradeScoreConfigModel, TradeScoreHistoryModel, TradeScoreSnapshotModel } from "../database/models/tradeScore";
import { calculateTradeScore, ensureTradeScoreConfig, getTradeScore, rebuildAllTradeScores } from "../services/tradeScoreService";
import mongoose from "mongoose";
import { resolveTierDetails, resolveTradeScoreGuide } from "../services/tradeScoreGuide";

const fail = (res: Response, status: number, message: string) => res.status(status).json({ success: false, message });
const safe = (fn: any) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res, next)).catch(next);

async function ownCompany(req: Request) {
  const role = String(req.user?.role || "").toLowerCase();
  if (role !== "associate" && role !== "customer") return null;
  const member: any = await AssociateModel.findById(req.user?.id).select("associateCompany").lean();
  return member?.associateCompany ? String(member.associateCompany) : null;
}

export const getMyTradeScore = safe(async (req: Request, res: Response) => {
  const companyId = await ownCompany(req); if (!companyId) return fail(res, 404, "Company not found.");
  const snapshot = await getTradeScore(companyId);
  const config = await TradeScoreConfigModel.findOne({
    version: snapshot.algorithmVersion,
    status: { $in: ["PUBLISHED", "ARCHIVED"] },
  }).select("tiers").lean();
  const tiers = resolveTierDetails(config?.tiers);
  const tierIndex = tiers.findIndex((tier) =>
    tier.key === snapshot.tierKey && snapshot.score >= tier.minScore &&
    (tier.maxScore === null || snapshot.score <= tier.maxScore)
  );
  const current = tiers[tierIndex];
  const next = current ? tiers[tierIndex + 1] : undefined;
  const tierStanding = current ? {
    minScore: current.minScore,
    maxScore: current.maxScore ?? 1000,
    nextTier: next ? { label: next.label, minScore: next.minScore } : null,
  } : null;
  res.json({ success: true, data: { ...snapshot, tierStanding } });
});

export const getPublicTradeScore = safe(async (req: Request, res: Response) => {
  const identifier = String(req.params.company || "");
  const identity = mongoose.Types.ObjectId.isValid(identifier) ? { $or: [{ _id: identifier }, { slug: identifier }] } : { slug: identifier };
  const company: any = await AssociateCompanyModel.findOne({ ...identity, isDeleted: { $ne: true } }).select("_id name slug registrationStatus").lean();
  if (!company) return fail(res, 404, "Company not found.");
  const row: any = await getTradeScore(String(company._id));
  res.json({ success: true, data: { company: { id: company._id, name: company.name, slug: company.slug }, score: row.score, tierKey: row.tierKey, tierLabel: row.tierLabel, algorithmVersion: row.algorithmVersion, breakdown: row.breakdown, entitlements: row.entitlements, calculatedAt: row.calculatedAt } });
});

export const getAdminOverview = safe(async (req: Request, res: Response) => {
  await ensureTradeScoreConfig(String(req.user?.id || ""));
  const [configs, snapshots, total] = await Promise.all([
    TradeScoreConfigModel.find().sort({ version: -1 }).lean(),
    TradeScoreSnapshotModel.find().populate("companyId", "name slug registrationStatus").sort({ score: -1 }).limit(Math.min(500, Number(req.query.limit || 100))).lean(),
    TradeScoreSnapshotModel.countDocuments(),
  ]);
  const distribution = await TradeScoreSnapshotModel.aggregate([{ $group: { _id: "$tierKey", count: { $sum: 1 } } }, { $sort: { _id: 1 } }]);
  const displayedConfig: any = configs.find((config: any) => config.status === "DRAFT") || configs.find((config: any) => config.status === "PUBLISHED");
  res.json({ success: true, data: { configs, snapshots, total, distribution, scoringGuide: displayedConfig ? resolveTradeScoreGuide(displayedConfig) : null } });
});

export const saveDraft = safe(async (req: Request, res: Response) => {
  const current: any = await ensureTradeScoreConfig(String(req.user?.id || ""));
  const components = Array.isArray(req.body.components) ? req.body.components : current.components;
  const tiers = Array.isArray(req.body.tiers) ? req.body.tiers : current.tiers;
  const weight = components.filter((x: any) => x.enabled !== false).reduce((sum: number, x: any) => sum + Number(x.weight || 0), 0);
  if (weight !== 100) return fail(res, 400, "Enabled component weights must total 100.");
  if (!tiers.length || Number(tiers[0]?.minScore) !== 0 || tiers.some((x: any) => Number(x.minScore) < 0 || Number(x.minScore) > 1000)) return fail(res, 400, "Tiers must cover score 0 and remain within 0–1000.");
  const maxVersion: any = await TradeScoreConfigModel.findOne().sort({ version: -1 }).select("version").lean();
  let draft: any = await TradeScoreConfigModel.findOne({ status: "DRAFT" }).sort({ version: -1 });
  if (!draft) draft = new TradeScoreConfigModel({ version: Number(maxVersion?.version || 0) + 1, status: "DRAFT", createdBy: req.user?.id });
  draft.components = components; draft.tiers = [...tiers].sort((a: any, b: any) => Number(a.minScore) - Number(b.minScore)); draft.rules = { ...(current.rules || {}), ...(req.body.rules || {}) };
  await draft.save(); res.json({ success: true, data: draft });
});

export const publishDraft = safe(async (req: Request, res: Response) => {
  const draft: any = await TradeScoreConfigModel.findOne({ status: "DRAFT" }).sort({ version: -1 });
  if (!draft) return fail(res, 404, "No draft configuration exists.");
  await TradeScoreConfigModel.updateMany({ status: "PUBLISHED" }, { $set: { status: "ARCHIVED" } });
  draft.status = "PUBLISHED"; draft.publishedAt = new Date(); draft.publishedBy = req.user?.id; await draft.save();
  const updated = await rebuildAllTradeScores(); res.json({ success: true, data: { config: draft, recalculatedCompanies: updated } });
});

export const recalculateCompany = safe(async (req: Request, res: Response) => res.json({ success: true, data: await calculateTradeScore(req.params.companyId, "ADMIN_RECALCULATION") }));
export const rebuildScores = safe(async (_req: Request, res: Response) => res.json({ success: true, data: { recalculatedCompanies: await rebuildAllTradeScores() } }));

export const createAdjustment = safe(async (req: Request, res: Response) => {
  const amount = Number(req.body.amount); const reason = String(req.body.reason || "").trim();
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000 || reason.length < 5) return fail(res, 400, "A non-zero amount and meaningful reason are required.");
  const row = await TradeScoreAdjustmentModel.create({ companyId: req.params.companyId, amount, reason, expiresAt: req.body.expiresAt || null, createdBy: req.user?.id });
  await calculateTradeScore(req.params.companyId, "ADMIN_ADJUSTMENT"); res.status(201).json({ success: true, data: row });
});

export const revokeAdjustment = safe(async (req: Request, res: Response) => {
  const row: any = await TradeScoreAdjustmentModel.findOneAndUpdate({ _id: req.params.adjustmentId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: req.user?.id } }, { new: true });
  if (!row) return fail(res, 404, "Adjustment not found."); await calculateTradeScore(String(row.companyId), "ADJUSTMENT_REVOKED"); res.json({ success: true, data: row });
});

export const reviewRate = safe(async (req: Request, res: Response) => {
  const decision = String(req.body.decision || "").toUpperCase(); const reason = String(req.body.reason || "").trim();
  if (!["APPROVED", "REJECTED", "CORRECTED"].includes(decision) || reason.length < 5) return fail(res, 400, "A valid decision and reason are required.");
  const row: any = await RateQualityReviewModel.findOneAndUpdate({ variantRateId: req.params.variantRateId }, { $set: { companyId: req.body.companyId, decision, reason, reviewedBy: req.user?.id, reviewedAt: new Date() } }, { upsert: true, new: true });
  await calculateTradeScore(String(row.companyId), "RATE_QUALITY_REVIEW"); res.json({ success: true, data: row });
});

export const getCompanyAdminDetail = safe(async (req: Request, res: Response) => {
  const [snapshot, history, adjustments] = await Promise.all([getTradeScore(req.params.companyId), TradeScoreHistoryModel.find({ companyId: req.params.companyId }).sort({ calculatedAt: -1 }).limit(50).lean(), TradeScoreAdjustmentModel.find({ companyId: req.params.companyId }).sort({ createdAt: -1 }).lean()]);
  res.json({ success: true, data: { snapshot, history, adjustments } });
});
