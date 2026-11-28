import mongoose, { Schema } from "mongoose";

export const TRADE_SCORE_COMPONENT_KEYS = ["deals", "activity", "listings", "rateQuality", "verification"] as const;

const componentSchema = new Schema({
  key: { type: String, enum: TRADE_SCORE_COMPONENT_KEYS, required: true },
  label: { type: String, required: true, trim: true },
  weight: { type: Number, required: true, min: 0, max: 100 },
  enabled: { type: Boolean, default: true },
}, { _id: false });

const tierSchema = new Schema({
  key: { type: String, required: true, uppercase: true, trim: true },
  label: { type: String, required: true, trim: true },
  minScore: { type: Number, required: true, min: 0, max: 1000 },
  entitlements: { type: Schema.Types.Mixed, default: {} },
}, { _id: false });

const defaultComponents = [
  { key: "deals", label: "Deal performance", weight: 35, enabled: true },
  { key: "activity", label: "Activity and tenure", weight: 20, enabled: true },
  { key: "listings", label: "Listing quality", weight: 20, enabled: true },
  { key: "rateQuality", label: "Rate quality", weight: 20, enabled: true },
  { key: "verification", label: "Verification", weight: 5, enabled: true },
];

const defaultTiers = [
  { key: "RESTRICTED", label: "Restricted", minScore: 0, entitlements: { "selling.publish": false, "selling.live_listing_limit": 0, "selling.rate_deviation_percent": 0, "trading.concurrent_deal_limit": 0, "payments.custom_terms": false } },
  { key: "STANDARD", label: "Standard", minScore: 250, entitlements: { "selling.publish": true, "selling.live_listing_limit": 5, "selling.rate_deviation_percent": 5, "trading.concurrent_deal_limit": 3, "payments.custom_terms": false } },
  { key: "ESTABLISHED", label: "Established", minScore: 500, entitlements: { "selling.publish": true, "selling.live_listing_limit": 25, "selling.rate_deviation_percent": 10, "trading.concurrent_deal_limit": 10, "payments.custom_terms": false } },
  { key: "TRUSTED", label: "Trusted", minScore: 750, entitlements: { "selling.publish": true, "selling.live_listing_limit": -1, "selling.rate_deviation_percent": 20, "trading.concurrent_deal_limit": -1, "payments.custom_terms": true } },
];

const TradeScoreConfigSchema = new Schema({
  version: { type: Number, required: true, unique: true, index: true },
  status: { type: String, enum: ["DRAFT", "PUBLISHED", "ARCHIVED"], default: "DRAFT", index: true },
  components: { type: [componentSchema], default: defaultComponents },
  tiers: { type: [tierSchema], default: defaultTiers },
  rules: {
    activityWindowDays: { type: Number, default: 90, min: 7, max: 365 },
    rateBenchmarkWindowDays: { type: Number, default: 90, min: 7, max: 365 },
    rateGoodDeviationPercent: { type: Number, default: 15, min: 1, max: 100 },
  },
  publishedAt: { type: Date, default: null },
  publishedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
  createdBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
}, { timestamps: true });

const breakdownSchema = new Schema({
  key: String, label: String, weight: Number, rawScore: Number, points: Number,
  metrics: { type: Schema.Types.Mixed, default: {} }, guidance: String,
}, { _id: false });

const TradeScoreSnapshotSchema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: "AssociateCompany", required: true, unique: true, index: true },
  algorithmVersion: { type: Number, required: true, index: true },
  rawScore: { type: Number, required: true, min: 0, max: 1000 },
  adjustmentTotal: { type: Number, default: 0 },
  score: { type: Number, required: true, min: 0, max: 1000, index: true },
  tierKey: { type: String, required: true, index: true },
  tierLabel: { type: String, required: true },
  entitlements: { type: Schema.Types.Mixed, default: {} },
  breakdown: { type: [breakdownSchema], default: [] },
  calculatedAt: { type: Date, required: true, index: true },
  sourceDataCutoff: { type: Date, required: true },
}, { timestamps: true });

const TradeScoreHistorySchema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: "AssociateCompany", required: true, index: true },
  algorithmVersion: Number, rawScore: Number, adjustmentTotal: Number, score: Number, tierKey: String,
  breakdown: { type: [breakdownSchema], default: [] }, calculatedAt: Date, reason: String,
}, { timestamps: true });
TradeScoreHistorySchema.index({ companyId: 1, calculatedAt: -1 });

const TradeScoreAdjustmentSchema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: "AssociateCompany", required: true, index: true },
  amount: { type: Number, required: true, min: -1000, max: 1000 },
  reason: { type: String, required: true, trim: true, minlength: 5, maxlength: 500 },
  expiresAt: { type: Date, default: null, index: true },
  revokedAt: { type: Date, default: null }, revokedBy: { type: Schema.Types.ObjectId, ref: "Admin", default: null },
  createdBy: { type: Schema.Types.ObjectId, ref: "Admin", required: true },
}, { timestamps: true });
TradeScoreAdjustmentSchema.index({ companyId: 1, revokedAt: 1, expiresAt: 1 });

const RateQualityReviewSchema = new Schema({
  variantRateId: { type: Schema.Types.ObjectId, ref: "VariantRate", required: true, unique: true, index: true },
  companyId: { type: Schema.Types.ObjectId, ref: "AssociateCompany", required: true, index: true },
  decision: { type: String, enum: ["APPROVED", "REJECTED", "CORRECTED"], required: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  reviewedBy: { type: Schema.Types.ObjectId, ref: "Admin", required: true }, reviewedAt: { type: Date, default: Date.now },
}, { timestamps: true });

export const TradeScoreConfigModel = mongoose.model("TradeScoreConfig", TradeScoreConfigSchema);
export const TradeScoreSnapshotModel = mongoose.model("TradeScoreSnapshot", TradeScoreSnapshotSchema);
export const TradeScoreHistoryModel = mongoose.model("TradeScoreHistory", TradeScoreHistorySchema);
export const TradeScoreAdjustmentModel = mongoose.model("TradeScoreAdjustment", TradeScoreAdjustmentSchema);
export const RateQualityReviewModel = mongoose.model("RateQualityReview", RateQualityReviewSchema);
export { defaultComponents, defaultTiers };
