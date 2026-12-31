import { Request, Response } from "express";
import { createHash, randomBytes } from "crypto";
import { Types } from "mongoose";
import { RequirementModel } from "../database/models/requirement";
import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { ProductBiddingEventModel } from "../database/models/productBiddingEvent";
import { resolveProductBiddingStatus } from "../services/productBiddingService";
import { OrderModel } from "../database/models/order";
import { REQUIREMENT_ITEM_TYPES } from "../interfaces/requirement";
import { InlandVehicleModel } from "../database/models/inlandTransportation";
import { sendOperationalNotificationEmail } from "../utils/mailer";
import { normalizeBuyTradeInput } from "../utils/requirementTrade";
import {
  matchesRequirementTypeByCompanyFunctions,
  requirementTypeToCompanyFunctionSlugs,
} from "../utils/companyCapabilities";

const role = (req: Request) => String(req.user?.role || "").toLowerCase();
const id = (value: unknown) => String(value || "");
const allowedRoles = new Set(["admin", "operator", "team", "associate"]);
const itemTypes = new Set<string>(REQUIREMENT_ITEM_TYPES);
const journeys = new Set(["BUY_PRODUCT", "HIRE_SERVICE", "TRACK_EXISTING"]);
const fulfilmentStrategies = new Set(["MATCHED_BIDDING", "INVITE_ONLY", "DIRECT_ASSIGN", "TRACK_ONLY"]);
const identityPolicies = new Set(["IMMEDIATE", "AFTER_AWARD", "PRIVATE"]);
const defaultStages: Record<string, string[]> = {
  BUY_PRODUCT: ["Requirement confirmed", "Offers received", "Supplier selected", "Order confirmed", "Fulfilment in progress", "Delivered"],
  HIRE_SERVICE: ["Brief confirmed", "Provider selected", "Work started", "Review and approval", "Service completed"],
  TRACK_EXISTING: ["Work registered", "Provider acknowledged", "Work in progress", "Review and evidence", "Completed"],
};

const actor = async (req: Request) => {
  if (!req.user?.id || !allowedRoles.has(role(req))) return null;
  if (role(req) !== "associate") return { userId: id(req.user.id), companyId: id(req.user.associateCompany) };
  const row: any = await AssociateModel.findById(req.user.id).select("associateCompany").lean();
  return { userId: id(req.user.id), companyId: id(row?.associateCompany) };
};

const reference = () => `REQ-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");
const normalizeProduct = (value: any) => ({
  productId: Types.ObjectId.isValid(value?.productId) ? new Types.ObjectId(value.productId) : null,
  variantId: Types.ObjectId.isValid(value?.variantId) ? new Types.ObjectId(value.variantId) : null,
  name: String(value?.name || "").trim(),
  variant: String(value?.variant || "").trim(),
  quantity: Number(value?.quantity),
  unit: String(value?.unit || "").trim(),
});
const escaped = (value: unknown) => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const customProviderQuery = (row: any, item: any) => {
  const phrases = [row.serviceCategory, row.customServiceName, item.title]
    .map((value) => String(value || "").replace(/_/g, " ").trim())
    .filter(Boolean)
    .slice(0, 3);
  const patterns = phrases.map((phrase) => new RegExp(escaped(phrase), "i"));
  return patterns.length ? { $or: [{ providedCapabilities: { $in: patterns } }, { tags: { $in: patterns } }, { name: { $in: patterns } }, { description: { $in: patterns } }] } : { _id: null };
};
const matchedCompaniesForItem = async (row: any, item: any) => {
  if (item.type === "CUSTOM_SERVICE") {
    return AssociateCompanyModel.find({
      registrationStatus: "APPROVED",
      _id: { $ne: row.ownerCompanyId },
      ...customProviderQuery(row, item),
    }).select("_id").limit(250).lean();
  }

  if (!requirementTypeToCompanyFunctionSlugs(item.type).length) return [];
  const companies: any[] = await AssociateCompanyModel.find({
    registrationStatus: "APPROVED",
    _id: { $ne: row.ownerCompanyId },
  }).select("_id providedCapabilities").limit(1000).lean();
  return companies.filter((company) =>
    matchesRequirementTypeByCompanyFunctions(item.type, company.providedCapabilities)
  );
};
const owns = (row: any, who: { userId: string; companyId: string }) => id(row.createdBy) === who.userId || Boolean(who.companyId && id(row.ownerCompanyId) === who.companyId);
const providerView = (row: any, companyId: string) => {
  const awarded = (row.items || []).some((item: any) => id(item.awardedCompanyId) === companyId);
  const revealParties = row.identityVisibility === "IMMEDIATE" || (row.identityVisibility === "AFTER_AWARD" && awarded);
  const { createdBy: _createdBy, ownerCompanyId: _ownerCompanyId, activity: _activity, ...safeRow } = row;
  return { ...safeRow, parties: revealParties ? row.parties : {}, conversation: (row.conversation || []).filter((message: any) => message.visibility !== "REQUESTER_INTERNAL"), items: (row.items || []).filter((item: any) => [item.awardedCompanyId, ...(item.candidateCompanyIds || []), ...(item.invitedCompanyIds || [])].some((value: any) => id(value) === companyId)).map((item: any) => { const { candidateCompanyIds: _candidates, invitedCompanyIds: _invited, ...safeItem } = item; return { ...safeItem, awardedCompanyId: id(item.awardedCompanyId) === companyId ? item.awardedCompanyId : null, bids: (item.bids || []).filter((bid: any) => id(bid.companyId) === companyId) }; }) };
};
const providerDiscoveryView = (row: any, companyId: string) => {
  const awarded = (row.items || []).some((item: any) => id(item.awardedCompanyId) === companyId);
  const revealParties = row.identityVisibility === "IMMEDIATE" || (row.identityVisibility === "AFTER_AWARD" && awarded);
  const items = (row.items || []).map((item: any) => {
    const candidate = (item.candidateCompanyIds || []).some((value: any) => id(value) === companyId);
    const invited = (item.invitedCompanyIds || []).some((value: any) => id(value) === companyId);
    const selected = id(item.awardedCompanyId) === companyId;
    const canRespond = selected || invited || (item.fulfilmentMethod === "MATCHED_BIDDING" && candidate);
    const { candidateCompanyIds: _candidates, invitedCompanyIds: _invited, ...safeItem } = item;
    return {
      ...safeItem,
      awardedCompanyId: selected ? item.awardedCompanyId : null,
      bids: (item.bids || []).filter((bid: any) => id(bid.companyId) === companyId),
      eligibility: {
        eligible: canRespond,
        matched: candidate,
        invited,
        reasons: canRespond ? [] : ["Your verified company capabilities do not meet this opportunity's essential requirements."],
      },
    };
  });
  const { createdBy: _createdBy, ownerCompanyId: _ownerCompanyId, activity: _activity, ...safeRow } = row;
  return {
    ...safeRow,
    parties: revealParties ? row.parties : {},
    conversation: [],
    items,
    discovery: { matched: items.some((item: any) => item.eligibility.matched || item.eligibility.invited) },
  };
};
const normalizeItems = (items: unknown) => Array.isArray(items) ? items.map((item: any) => ({
  type: String(item?.type || "").toUpperCase(),
  title: String(item?.title || "").trim(),
  specifications: item?.specifications && typeof item.specifications === "object" ? item.specifications : {},
  fulfilmentMethod: String(item?.fulfilmentMethod || "MATCHED_BIDDING").toUpperCase(),
  invitedCompanyIds: Array.isArray(item?.invitedCompanyIds) ? item.invitedCompanyIds.filter(Types.ObjectId.isValid) : [],
  preferredProviderCompanyId: item?.preferredProviderCompanyId && Types.ObjectId.isValid(item.preferredProviderCompanyId) ? item.preferredProviderCompanyId : null,
  preferredVehicleId: item?.preferredVehicleId && Types.ObjectId.isValid(item.preferredVehicleId) ? item.preferredVehicleId : null,
  awardedCompanyId: item?.awardedCompanyId && Types.ObjectId.isValid(item.awardedCompanyId) ? item.awardedCompanyId : null,
  status: "DRAFT",
})) : [];
const normalizeStages = (stages: unknown, journeyType: string) => {
  const source = Array.isArray(stages) && stages.length ? stages : (defaultStages[journeyType] || defaultStages.HIRE_SERVICE).map((label) => ({ label }));
  return source.map((stage: any, index: number) => ({
    key: String(stage?.key || `STAGE_${index + 1}`).trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 80),
    label: String(stage?.label || "").trim().slice(0, 160), description: String(stage?.description || "").trim().slice(0, 1000), sortOrder: index + 1,
    ownerRole: String(stage?.ownerRole || "PROVIDER").toUpperCase(), expectedAt: stage?.expectedAt || null, status: "PENDING",
  })).filter((stage: any) => stage.label);
};
const validatePreferredTransport = async (items: any[]) => {
  for (const item of items) {
    if (!item.preferredVehicleId) continue;
    if (item.type !== "TRANSPORTATION" || !item.preferredProviderCompanyId) return "A preferred truck requires a transport provider.";
    const vehicle = await InlandVehicleModel.exists({ _id: item.preferredVehicleId, companyId: item.preferredProviderCompanyId, publiclyListed: true, status: { $ne: "INACTIVE" } });
    if (!vehicle) return "The selected truck is not available from this transport provider.";
    item.fulfilmentMethod = "INVITE_ONLY"; item.invitedCompanyIds = [item.preferredProviderCompanyId];
  }
  return "";
};

export class RequirementController {
  create = async (req: Request, res: Response) => {
    try {
      const who = await actor(req);
      if (!who) return res.status(403).json({ success: false, message: "Not allowed." });
      const journeyType: string = String(req.body?.journeyType || (req.body?.mode === "TRADE" ? "BUY_PRODUCT" : "HIRE_SERVICE")).toUpperCase();
      if (journeyType === "BUY_PRODUCT" && process.env.LEGACY_PRODUCT_REQUIREMENT_CREATION !== "enabled") {
        return res.status(409).json({ success: false, message: "Create a sealed purchase request from Requirements → Buy a product." });
      }
      const mode = journeyType === "HIRE_SERVICE" ? "SERVICE_ONLY" : "TRADE";
      const title = String(req.body?.title || "").trim();
      const items = normalizeItems(req.body?.items);
      const product = normalizeProduct(req.body?.product);
      const fulfilmentStrategy = String(req.body?.fulfilmentStrategy || (journeyType === "TRACK_EXISTING" ? "TRACK_ONLY" : "MATCHED_BIDDING")).toUpperCase();
      const identityVisibility = String(req.body?.identityVisibility || "AFTER_AWARD").toUpperCase();
      if (!journeys.has(journeyType) || !title || !items.length) return res.status(400).json({ success: false, message: "Journey, title, and at least one need are required." });
      if (!fulfilmentStrategies.has(fulfilmentStrategy) || !identityPolicies.has(identityVisibility)) return res.status(400).json({ success: false, message: "Fulfilment or identity visibility is invalid." });
      if (items.some((item: any) => !itemTypes.has(item.type) || !item.title || !["MATCHED_BIDDING", "INVITE_ONLY", "DIRECT_ASSIGN"].includes(item.fulfilmentMethod))) return res.status(400).json({ success: false, message: "One or more requirement items are invalid." });
      if (mode === "TRADE" && !product.name) return res.status(400).json({ success: false, message: "A product is required for trade requirements." });
      if (mode === "TRADE" && (!Number.isFinite(product.quantity) || product.quantity <= 0)) return res.status(400).json({ success: false, message: "A quantity greater than zero is required for trade requirements." });
      if (mode === "TRADE" && !product.unit) return res.status(400).json({ success: false, message: "A unit is required for trade requirements." });
      if (journeyType === "BUY_PRODUCT") {
        const buyTrade = normalizeBuyTradeInput(req.body?.trade, req.body?.route);
        if (buyTrade.error) return res.status(400).json({ success: false, message: buyTrade.error });
        req.body.trade = buyTrade.trade;
        req.body.route = buyTrade.route;
      }
      if (journeyType === "TRACK_EXISTING") {
        const seller = req.body?.parties || {};
        const trade = req.body?.trade || {};
        if (!String(seller.sellerName || seller.providerName || "").trim()) return res.status(400).json({ success: false, message: "The agreed seller is required." });
        if (!String(seller.sellerEmail || seller.providerEmail || seller.sellerPhone || "").trim()) return res.status(400).json({ success: false, message: "A seller email or phone number is required for confirmation." });
        if (!String(req.body?.route?.from || "").trim() || !String(req.body?.route?.to || "").trim()) return res.status(400).json({ success: false, message: "Origin and destination are required for an existing trade." });
        if (!String(trade.tradeType || "").trim()) return res.status(400).json({ success: false, message: "Trade type is required." });
      }
      const preferenceError = await validatePreferredTransport(items); if (preferenceError) return res.status(400).json({ success: false, message: preferenceError });
      const trackedTrade = journeyType === "TRACK_EXISTING";
      const confirmationToken = trackedTrade ? randomBytes(32).toString("base64url") : "";
      const partyApproval = trackedTrade ? { status: "PENDING", sellerKind: Types.ObjectId.isValid(req.body?.parties?.sellerCompanyId) ? "REGISTERED" : "EXTERNAL", sellerCompanyId: Types.ObjectId.isValid(req.body?.parties?.sellerCompanyId) ? req.body.parties.sellerCompanyId : null, confirmationTokenHash: tokenHash(confirmationToken), confirmationExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), invitedAt: new Date() } : { status: "NOT_REQUIRED" };
      const row = await RequirementModel.create({ reference: reference(), mode, journeyType, serviceCategory: trackedTrade ? "" : req.body?.serviceCategory || "", customServiceName: trackedTrade ? "" : req.body?.customServiceName || "", title, description: req.body?.description, visibility: trackedTrade ? "PRIVATE" : req.body?.visibility || "MATCHED", identityVisibility: trackedTrade ? "PRIVATE" : identityVisibility, fulfilmentStrategy, budget: trackedTrade ? {} : req.body?.budget || {}, urgency: trackedTrade ? "STANDARD" : req.body?.urgency || "STANDARD", parties: req.body?.parties || {}, trade: mode === "TRADE" ? req.body?.trade || {} : {}, partyApproval, trackingPlan: { activationStatus: "NOT_REQUIRED" }, createdBy: who.userId, ownerCompanyId: who.companyId || null, product: mode === "TRADE" ? product : {}, route: req.body?.route || {}, targetDate: trackedTrade ? null : req.body?.targetDate || null, attachments: req.body?.attachments || [], items, stages: normalizeStages(req.body?.stages, journeyType), activity: [{ action: "CREATED", actorId: who.userId }, ...(trackedTrade ? [{ action: "SELLER_CONFIRMATION_REQUESTED", actorId: who.userId }] : [])] });
      if (trackedTrade && req.body?.parties?.sellerEmail) {
        sendOperationalNotificationEmail({ toEmail: String(req.body.parties.sellerEmail), title: "Confirm an agreed trade", moduleLabel: "Requirements", summary: `${req.body?.parties?.requesterName || "A buyer"} recorded an agreed trade for your confirmation. Review the terms before execution begins.`, route: `/requirements/confirm/${confirmationToken}`, reference: row.reference }).catch((error) => console.warn(`[requirement-confirmation] ${error.message}`));
      }
      const responseData: any = row.toObject();
      if (responseData.partyApproval) delete responseData.partyApproval.confirmationTokenHash;
      return res.status(201).json({ success: true, data: responseData });
    } catch (error: any) { return res.status(500).json({ success: false, message: error.message }); }
  };

  getGuestConfirmation = async (req: Request, res: Response) => {
    const hash = tokenHash(String(req.params.token || ""));
    const row: any = await RequirementModel.findOne({ "partyApproval.confirmationTokenHash": hash }).select("+partyApproval.confirmationTokenHash").lean();
    if (!row || row.partyApproval?.status !== "PENDING" || !row.partyApproval?.confirmationExpiresAt || new Date(row.partyApproval.confirmationExpiresAt).getTime() < Date.now()) return res.status(404).json({ success: false, message: "This confirmation link is invalid or has expired." });
    return res.json({ success: true, data: { reference: row.reference, title: row.title, description: row.description, product: row.product, route: row.route, trade: row.trade, parties: { requesterName: row.parties?.requesterName, sellerName: row.parties?.sellerName || row.parties?.providerName }, attachments: row.attachments, status: row.partyApproval.status, expiresAt: row.partyApproval.confirmationExpiresAt } });
  };

  respondGuestConfirmation = async (req: Request, res: Response) => {
    const hash = tokenHash(String(req.params.token || ""));
    const row: any = await RequirementModel.findOne({ "partyApproval.confirmationTokenHash": hash }).select("+partyApproval.confirmationTokenHash");
    if (!row || row.partyApproval?.status !== "PENDING" || !row.partyApproval?.confirmationExpiresAt || new Date(row.partyApproval.confirmationExpiresAt).getTime() < Date.now()) return res.status(404).json({ success: false, message: "This confirmation link is invalid or has expired." });
    const decision = String(req.body?.decision || "").toUpperCase();
    if (!['APPROVED', 'REJECTED'].includes(decision)) return res.status(400).json({ success: false, message: "Choose approve or reject." });
    row.partyApproval.status = decision; row.partyApproval.respondedAt = new Date(); row.partyApproval.approvedAt = decision === "APPROVED" ? new Date() : null; row.partyApproval.rejectedAt = decision === "REJECTED" ? new Date() : null; row.partyApproval.confirmationTokenHash = "";
    row.activity.push({ action: `SELLER_${decision}`, actorId: row.createdBy, metadata: { guest: true } }); await row.save();
    return res.json({ success: true, data: { reference: row.reference, decision } });
  };

  workspace = async (req: Request, res: Response) => {
    const who = await actor(req);
    if (!who || !Types.ObjectId.isValid(who.userId)) {
      return res.status(403).json({ success: false, message: "Not allowed." });
    }
    const type = String(req.query.type || "");
    if (type && !journeys.has(type)) {
      return res.status(400).json({ success: false, message: "Invalid requirement type." });
    }

    const page = Math.max(1, Number.parseInt(String(req.query.page), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit), 10) || 24));
    const userId = new Types.ObjectId(who.userId);
    const companyId = Types.ObjectId.isValid(who.companyId) ? new Types.ObjectId(who.companyId) : null;
    const isAdmin = role(req) === "admin";
    const requirementsScope = isAdmin ? {} : {
      $or: [{ createdBy: userId }, ...(companyId ? [{ ownerCompanyId: companyId }] : [])],
    };

    const pipeline: Parameters<typeof RequirementModel.aggregate>[0] = [
      { $match: { ...requirementsScope, ...(type ? { journeyType: type } : {}) } },
      { $project: { title: 1, description: 1, reference: 1, status: 1, journeyType: 1, updatedAt: 1, source: { $literal: "requirement" } } },
    ];

    if (!type || type === "BUY_PRODUCT") {
      let purchaseScope: Record<string, unknown> = {};
      if (role(req) === "associate") {
        const approved = companyId && await AssociateModel.exists({ _id: userId, registrationStatus: "APPROVED", isActive: true, isDeleted: { $ne: true } });
        purchaseScope = approved ? { buyerCompany: companyId } : { _id: null };
      } else if (!isAdmin) {
        const companies = await AssociateCompanyModel.find({ assignedOperator: userId }).distinct("_id");
        purchaseScope = { buyerCompany: { $in: companies } };
      }
      pipeline.push({ $unionWith: { coll: ProductBiddingEventModel.collection.name, pipeline: [
        { $match: purchaseScope },
        { $project: { title: 1, status: 1, opensAt: 1, closesAt: 1, updatedAt: 1,
          description: "$specifications", journeyType: { $literal: "BUY_PRODUCT" }, source: { $literal: "purchase" } } },
      ] } });
    }

    if (!type || type === "TRACK_EXISTING") {
      pipeline.push({ $unionWith: { coll: OrderModel.collection.name, pipeline: [
        { $match: { isExternal: true, ...(isAdmin ? {} : { externalCreatedBy: userId }) } },
        { $project: { status: 1, updatedAt: 1, reference: "$trackingId",
          title: { $ifNull: ["$externalProduct.name", "Existing order"] },
          journeyType: { $literal: "TRACK_EXISTING" }, source: { $literal: "order" } } },
      ] } });
    }

    pipeline.push({ $facet: {
      data: [{ $sort: { updatedAt: -1, _id: -1, source: 1 } }, { $skip: (page - 1) * limit }, { $limit: limit }],
      count: [{ $count: "total" }],
    } });
    const [result] = await RequirementModel.aggregate(pipeline);
    const now = new Date();
    const data = result.data.map((row: any) => row.source === "purchase"
      ? { ...row, status: resolveProductBiddingStatus(row.status, row.opensAt, row.closesAt, now) }
      : row);
    return res.json({ success: true, data, pagination: { page, limit, total: result.count[0]?.total || 0 } });
  };

  list = async (req: Request, res: Response) => {
    try {
      const who = await actor(req);
      if (!who) return res.status(403).json({ success: false, message: "Not allowed." });
      const page = Math.max(1, Number(req.query.page || 1));
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 30)));
      const opportunities = String(req.query.view || "") === "opportunities";
      const browseAll = opportunities && String(req.query.discover || "") === "all";
      const query: any = role(req) === "admin" ? {} : opportunities && who.companyId
        ? browseAll
          ? { status: { $nin: ["DRAFT", "CANCELLED"] }, ownerCompanyId: { $ne: who.companyId } }
          : { status: { $nin: ["DRAFT", "CANCELLED"] }, $or: [{ "items.candidateCompanyIds": who.companyId }, { "items.invitedCompanyIds": who.companyId }, { "items.awardedCompanyId": who.companyId }] }
        : { $or: [{ createdBy: who.userId }, ...(who.companyId ? [{ ownerCompanyId: who.companyId }] : [])] };
      if (req.query.status) query.status = String(req.query.status).toUpperCase();
      const [data, total] = await Promise.all([RequirementModel.find(query).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), RequirementModel.countDocuments(query)]);
      const legacy = String(req.query.includeLegacy || "true") !== "false" && !opportunities
        ? await OrderModel.find({ isExternal: true, ...(role(req) === "admin" ? {} : { externalCreatedBy: who.userId }) }).sort({ updatedAt: -1 }).limit(limit).lean()
        : [];
      const visibleData = opportunities && role(req) !== "admin"
        ? data
            .map((row: any) => browseAll ? providerDiscoveryView(row, who.companyId) : providerView(row, who.companyId))
            .sort((left: any, right: any) => Number(Boolean(right.discovery?.matched)) - Number(Boolean(left.discovery?.matched)))
        : data;
      return res.json({ success: true, data: visibleData, legacy: legacy.map((row: any) => ({ ...row, legacy: { type: "EXTERNAL_ORDER", id: row._id }, reference: row.trackingId || `LEGACY-${String(row._id).slice(-6).toUpperCase()}`, title: row.externalProduct?.name || "Legacy external order" })), pagination: { page, limit, total } });
    } catch (error: any) { return res.status(500).json({ success: false, message: error.message }); }
  };

  get = async (req: Request, res: Response) => {
    const who = await actor(req); if (!who) return res.status(403).json({ success: false, message: "Not allowed." });
    const row: any = await RequirementModel.findById(req.params.id).lean();
    if (!row) return res.status(404).json({ success: false, message: "Requirement not found." });
    const provider = row.items?.some((item: any) => [item.awardedCompanyId, ...(item.candidateCompanyIds || []), ...(item.invitedCompanyIds || [])].some((value: any) => id(value) === who.companyId));
    if (role(req) !== "admin" && !owns(row, who) && !provider) return res.status(403).json({ success: false, message: "Not allowed." });
    return res.json({ success: true, data: role(req) === "admin" || owns(row, who) ? row : providerView(row, who.companyId) });
  };

  update = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id);
    if (!who || !row || (role(req) !== "admin" && !owns(row, who))) return res.status(row ? 403 : 404).json({ success: false, message: row ? "Not allowed." : "Requirement not found." });
    if (row.status !== "DRAFT") return res.status(409).json({ success: false, message: "Only draft requirements can be edited." });
    for (const key of ["title", "description", "visibility", "identityVisibility", "fulfilmentStrategy", "serviceCategory", "customServiceName", "budget", "urgency", "parties", "trade", "product", "route", "targetDate", "attachments"] as const) if (Object.prototype.hasOwnProperty.call(req.body, key)) row[key] = req.body[key];
    if (req.body.stages) row.stages = normalizeStages(req.body.stages, row.journeyType || "HIRE_SERVICE");
    if (req.body.items) { const items = normalizeItems(req.body.items); const preferenceError = await validatePreferredTransport(items); if (preferenceError) return res.status(400).json({ success: false, message: preferenceError }); row.items = items; }
    row.activity.push({ action: "UPDATED", actorId: who.userId }); await row.save(); return res.json({ success: true, data: row });
  };

  publish = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id);
    if (!who || !row || (role(req) !== "admin" && !owns(row, who))) return res.status(row ? 403 : 404).json({ success: false, message: row ? "Not allowed." : "Requirement not found." });
    if (row.status !== "DRAFT") return res.status(409).json({ success: false, message: "Only draft requirements can be published." });
    const preferenceError = await validatePreferredTransport(row.items); if (preferenceError) return res.status(409).json({ success: false, message: preferenceError });
    if (row.journeyType === "TRACK_EXISTING" && row.partyApproval?.status !== "APPROVED") return res.status(409).json({ success: false, message: "The seller must confirm the agreed trade before execution begins." });
    const matched = await Promise.all(row.items.map(async (item: any) =>
      item.fulfilmentMethod === "MATCHED_BIDDING" ? matchedCompaniesForItem(row, item) : []
    ));
    row.status = "PUBLISHED"; row.items.forEach((item: any, index: number) => { item.candidateCompanyIds = matched[index].map((company: any) => company._id); const externallyAssigned = item.fulfilmentMethod === "DIRECT_ASSIGN" && Boolean(row.parties?.providerName); item.status = row.journeyType === "TRACK_EXISTING" ? "IN_EXECUTION" : item.fulfilmentMethod === "DIRECT_ASSIGN" && (item.awardedCompanyId || externallyAssigned) ? "AWARDED" : "OPEN"; if (item.status === "AWARDED") item.awardedAt = new Date(); });
    if (row.journeyType === "TRACK_EXISTING") { row.status = "IN_EXECUTION"; if (row.stages?.length) row.stages[0].status = "IN_PROGRESS"; }
    const awarded = row.items.filter((item: any) => item.status === "AWARDED").length; row.status = awarded === row.items.length ? "AWARDED" : awarded ? "PARTIALLY_AWARDED" : "SOURCING";
    if (row.journeyType === "TRACK_EXISTING") row.status = "IN_EXECUTION";
    row.activity.push({ action: "PUBLISHED", actorId: who.userId }); await row.save(); return res.json({ success: true, data: row });
  };

  bid = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id); const item = row?.items.id(req.params.itemId);
    if (!who?.companyId || !row || !item) return res.status(row ? 404 : 403).json({ success: false, message: row ? "Requirement item not found." : "A company profile is required." });
    if (item.status !== "OPEN" || item.fulfilmentMethod === "DIRECT_ASSIGN") return res.status(409).json({ success: false, message: "This item is not accepting bids." });
    if (item.fulfilmentMethod === "INVITE_ONLY" && !item.invitedCompanyIds.some((value: any) => id(value) === who.companyId)) return res.status(403).json({ success: false, message: "This opportunity is invitation-only." });
    if (item.fulfilmentMethod === "MATCHED_BIDDING" && !item.candidateCompanyIds.some((value: any) => id(value) === who.companyId)) return res.status(403).json({ success: false, message: "Your company is not matched to this opportunity." });
    const existing = item.bids.find((bid: any) => id(bid.companyId) === who.companyId && bid.status !== "WITHDRAWN");
    if (existing) { existing.amount = req.body?.amount; existing.currency = req.body?.currency || "INR"; existing.note = req.body?.note || ""; existing.updatedAt = new Date(); }
    else item.bids.push({ companyId: who.companyId, amount: req.body?.amount, currency: req.body?.currency || "INR", note: req.body?.note || "", status: "SUBMITTED", createdBy: who.userId });
    row.activity.push({ action: "BID_SUBMITTED", actorId: who.userId, metadata: { itemId: item._id } }); await row.save(); return res.json({ success: true, data: row });
  };

  award = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id); const item = row?.items.id(req.params.itemId);
    if (!who || !row || !item || (role(req) !== "admin" && !owns(row, who))) return res.status(row && item ? 403 : 404).json({ success: false, message: row && item ? "Not allowed." : "Requirement item not found." });
    const companyId = String(req.body?.companyId || ""); if (!Types.ObjectId.isValid(companyId)) return res.status(400).json({ success: false, message: "A valid provider company is required." });
    item.awardedCompanyId = companyId; item.awardedAt = new Date(); item.status = "AWARDED"; item.bids.forEach((bid: any) => { bid.status = id(bid.companyId) === companyId ? "AWARDED" : "NOT_SELECTED"; });
    const awarded = row.items.filter((x: any) => x.status === "AWARDED" || x.status === "IN_EXECUTION" || x.status === "COMPLETED").length; row.status = awarded === row.items.length ? "AWARDED" : "PARTIALLY_AWARDED";
    row.activity.push({ action: "ITEM_AWARDED", actorId: who.userId, metadata: { itemId: item._id, companyId } }); await row.save(); return res.json({ success: true, data: row });
  };

  updateItemStatus = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id); const item = row?.items.id(req.params.itemId);
    if (!who || !row || !item) return res.status(row ? 404 : 403).json({ success: false, message: row ? "Requirement item not found." : "Not allowed." });
    const owner = role(req) === "admin" || owns(row, who); const provider = who.companyId && id(item.awardedCompanyId) === who.companyId;
    if (!owner && !provider) return res.status(403).json({ success: false, message: "Only the requester or awarded provider can update execution." });
    const next = String(req.body?.status || "").toUpperCase();
    const allowed: Record<string, string[]> = { AWARDED: ["IN_EXECUTION", "CANCELLED"], IN_EXECUTION: ["COMPLETED", "CANCELLED"] };
    if (!allowed[item.status]?.includes(next)) return res.status(409).json({ success: false, message: `Cannot move this item from ${item.status} to ${next}.` });
    item.status = next;
    const statuses = row.items.map((value: any) => value.status);
    row.status = statuses.every((value: string) => value === "COMPLETED") ? "COMPLETED" : statuses.some((value: string) => value === "IN_EXECUTION") ? "IN_EXECUTION" : row.status;
    row.activity.push({ action: `ITEM_${next}`, actorId: who.userId, metadata: { itemId: item._id } }); await row.save(); return res.json({ success: true, data: row });
  };

  updateStage = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id); const stage = row?.stages.id(req.params.stageId);
    if (!who || !row || !stage) return res.status(row ? 404 : 403).json({ success: false, message: row ? "Stage not found." : "Not allowed." });
    const provider = row.items?.some((item: any) => id(item.awardedCompanyId) === who.companyId);
    if (role(req) !== "admin" && !owns(row, who) && !provider) return res.status(403).json({ success: false, message: "Not allowed." });
    const next = String(req.body?.status || stage.status).toUpperCase();
    if (!["PENDING", "IN_PROGRESS", "COMPLETED", "BLOCKED", "SKIPPED"].includes(next)) return res.status(400).json({ success: false, message: "Invalid stage status." });
    stage.status = next; stage.notes = String(req.body?.notes ?? stage.notes ?? "").slice(0, 4000); stage.evidenceUrls = Array.isArray(req.body?.evidenceUrls) ? req.body.evidenceUrls.slice(0, 20) : stage.evidenceUrls; stage.updatedBy = who.userId; stage.completedAt = next === "COMPLETED" ? new Date() : null;
    if (row.stages.every((value: any) => ["COMPLETED", "SKIPPED"].includes(value.status))) row.status = "COMPLETED";
    row.activity.push({ action: "STAGE_UPDATED", actorId: who.userId, metadata: { stageId: stage._id, status: next } }); await row.save(); return res.json({ success: true, data: row });
  };

  addMessage = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id); const body = String(req.body?.body || "").trim();
    if (!who || !row) return res.status(row ? 403 : 404).json({ success: false, message: row ? "Not allowed." : "Requirement not found." });
    const provider = row.items?.some((item: any) => [item.awardedCompanyId, ...(item.candidateCompanyIds || []), ...(item.invitedCompanyIds || [])].some((value: any) => id(value) === who.companyId));
    if (role(req) !== "admin" && !owns(row, who) && !provider) return res.status(403).json({ success: false, message: "Not allowed." });
    if (!body) return res.status(400).json({ success: false, message: "Message is required." });
    row.conversation.push({ authorId: who.userId, authorRole: role(req).toUpperCase(), body, attachmentUrls: Array.isArray(req.body?.attachmentUrls) ? req.body.attachmentUrls.slice(0, 10) : [], visibility: req.body?.visibility === "REQUESTER_INTERNAL" ? "REQUESTER_INTERNAL" : "ALL_PARTICIPANTS" });
    row.activity.push({ action: "MESSAGE_ADDED", actorId: who.userId }); await row.save(); return res.status(201).json({ success: true, data: row });
  };

  activateTracking = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id);
    if (!who || !row) return res.status(row ? 403 : 404).json({ success: false, message: row ? "Not allowed." : "Requirement not found." });
    if (role(req) !== "admin") return res.status(403).json({ success: false, message: "Administrator activation is required." });
    if (row.journeyType !== "TRACK_EXISTING" || row.trackingPlan?.activationStatus !== "PENDING") return res.status(409).json({ success: false, message: "Tracking is not awaiting activation." });
    row.trackingPlan.activationStatus = "ACTIVE"; row.activity.push({ action: "TRACKING_ACTIVATED", actorId: who.userId }); await row.save(); return res.json({ success: true, data: row });
  };

  cancel = async (req: Request, res: Response) => {
    const who = await actor(req); const row: any = await RequirementModel.findById(req.params.id);
    if (!who || !row || (role(req) !== "admin" && !owns(row, who))) return res.status(row ? 403 : 404).json({ success: false, message: row ? "Not allowed." : "Requirement not found." });
    row.status = "CANCELLED"; row.items.forEach((item: any) => { if (!["COMPLETED", "CANCELLED"].includes(item.status)) item.status = "CANCELLED"; }); row.activity.push({ action: "CANCELLED", actorId: who.userId }); await row.save(); return res.json({ success: true, data: row });
  };
}
