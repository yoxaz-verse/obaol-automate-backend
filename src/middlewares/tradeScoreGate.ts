import { NextFunction, Request, Response } from "express";
import { AssociateModel } from "../database/models/associate";
import { VariantRateModel } from "../database/models/variantRate";
import { assertTradeEntitlement, calculateTradeScore } from "../services/tradeScoreService";

export async function enforceTradeScoreOnGenericMutation(req: Request, _res: Response, next: NextFunction) {
  try {
    if (String(req.params.entity || "") !== "variant-rates" || !["POST", "PUT", "PATCH"].includes(req.method)) return next();
    if (String(req.user?.role || "").toLowerCase() !== "associate") return next();
    const member: any = await AssociateModel.findById(req.user?.id).select("associateCompany").lean();
    if (!member?.associateCompany) return next();
    const companyId = String(member.associateCompany);
    const wantsLive = req.body?.isLive === true;
    if (wantsLive) {
      const liveCount = await VariantRateModel.countDocuments({ associateCompany: companyId, isLive: true, isDeleted: { $ne: true }, ...(req.params.id ? { _id: { $ne: req.params.id } } : {}) });
      await assertTradeEntitlement(companyId, "selling.publish", { currentCount: liveCount });
      await assertTradeEntitlement(companyId, "selling.live_listing_limit", { currentCount: liveCount });
    }
    const originalJson = _res.json.bind(_res);
    _res.json = ((body: any) => { if (_res.statusCode >= 200 && _res.statusCode < 300) void calculateTradeScore(companyId, "RATE_MUTATION"); return originalJson(body); }) as any;
    next();
  } catch (error) { next(error); }
}
