import { Request, Response } from "express";
import mongoose from "mongoose";
import { AssociateModel } from "../database/models/associate";
import { ProductBiddingEventModel } from "../database/models/productBiddingEvent";
import { ProductBidOfferModel } from "../database/models/productBidOffer";
import { VariantRateModel } from "../database/models/variantRate";
import { ProductVariantModel } from "../database/models/productVariant";
import { InquiryModel } from "../database/models/enquiry";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { InquiryStatus } from "../core/inquiry/inquiryStateMachine";
import { matchesSellerBiddingView, synchronizeAllProductBiddingLifecycles, synchronizeProductBiddingLifecycle } from "../services/productBiddingService";
import { notificationService } from "../services/notificationService";
import { detectOffPlatformDisclosure } from "../utils/offPlatformDisclosure";

const idOf = (value: any) => String(value?._id || value || "");
const isId = (value: any) => mongoose.Types.ObjectId.isValid(String(value || ""));
const fail = (res: Response, status: number, message: string) => res.status(status).json({ success: false, message });
const roleOf = (req: Request) => String(req.user?.role || "").toLowerCase();
const elevated = (req: Request) => ["admin", "operator", "team"].includes(roleOf(req));
const canManageEvent = async (req: Request, event: any, companyId?: string) => {
  if (roleOf(req) === "admin") return true;
  if (roleOf(req) === "associate") return idOf(event.buyerCompany) === companyId;
  if (["operator", "team"].includes(roleOf(req))) return Boolean(await AssociateCompanyModel.exists({ _id: event.buyerCompany, assignedOperator: req.user?.id }));
  return false;
};

const actor = async (req: Request) => {
  if (roleOf(req) !== "associate") return { id: String(req.user?.id || ""), companyId: String(req.user?.associateCompany || "") };
  const associate: any = await AssociateModel.findById(req.user?.id).select("associateCompany registrationStatus isActive isDeleted").lean();
  if (!associate || associate.isDeleted || !associate.isActive || associate.registrationStatus !== "APPROVED") return null;
  return { id: idOf(associate), companyId: idOf(associate.associateCompany) };
};

const eventFields = ["title", "product", "productVariant", "quantity", "unit", "specifications", "deliveryLocation", "deliveryDate", "buyerNotes"];
const payloadFrom = (body: any) => Object.fromEntries(eventFields.filter((key) => body?.[key] !== undefined).map((key) => [key, body[key]]));

export const validateProductBiddingSchedule = (opensAt: any, closesAt: any, deliveryDate: any) => {
  const open = new Date(opensAt);
  const close = new Date(closesAt);
  const delivery = new Date(deliveryDate);
  if (!opensAt || !closesAt || Number.isNaN(open.getTime()) || Number.isNaN(close.getTime())) return "Valid opening and closing times are required.";
  if (close <= open) return "Closing time must be after opening time.";
  if (close <= new Date()) return "Closing time must be in the future.";
  if (!deliveryDate || Number.isNaN(delivery.getTime())) return "A valid delivery date is required.";
  if (delivery <= close) return "Delivery date must be after the closing date.";
  return null;
};

const disclosureError = (input: any) => {
  const violation = detectOffPlatformDisclosure(input?.title) || detectOffPlatformDisclosure(input?.specifications);
  return violation?.message || null;
};

const notifyAssociates = async (ids: any[], event: any, type: string, title: string, body: string, actorId?: string, route = "/dashboard/bidding") => {
  const recipientMap = new Map<string, "Associate">();
  ids.map(idOf).filter((id) => isId(id) && id !== String(actorId || "")).forEach((id) => recipientMap.set(id, "Associate"));
  if (!recipientMap.size) return;
  await notificationService.createNotifications({ recipientMap, createdByUserId: actorId || null, type, title, message: body, entityType: "SYSTEM", entityId: event._id, route, payload: { biddingEventId: idOf(event) } });
};

const baseEvent = (event: any, offerCount = 0, includeOwnership = false) => ({
  _id: idOf(event), title: event.title, product: event.product, productVariant: event.productVariant,
  quantity: event.quantity, unit: event.unit, specifications: event.specifications,
  deliveryLocation: event.deliveryLocation, deliveryPin: event.deliveryPin, deliveryDay: event.deliveryDay, deliveryDate: event.deliveryDate, buyerNotes: event.buyerNotes,
  opensAt: event.opensAt, closesAt: event.closesAt, status: event.status,
  offerCount, createdAt: event.createdAt, updatedAt: event.updatedAt,
  winningOffer: event.winningOffer ? idOf(event.winningOffer) : null,
  draftEnquiry: event.draftEnquiry ? idOf(event.draftEnquiry) : null,
  ...(includeOwnership ? {
    buyer: event.buyer && typeof event.buyer === "object" ? { _id: idOf(event.buyer), name: event.buyer.name, email: event.buyer.email } : idOf(event.buyer),
    buyerCompany: event.buyerCompany && typeof event.buyerCompany === "object" ? { _id: idOf(event.buyerCompany), name: event.buyerCompany.name } : idOf(event.buyerCompany),
    createdBy: event.createdBy ? idOf(event.createdBy) : null,
    createdByRole: event.createdByRole || "associate",
  } : {}),
});

export class ProductBiddingController {
  async create(req: Request, res: Response) {
    const who = await actor(req);
    const role = roleOf(req);
    let buyerId = who?.id || "";
    let buyerCompanyId = who?.companyId || "";
    if (role === "admin") {
      buyerId = String(req.body?.buyer || "");
      buyerCompanyId = String(req.body?.buyerCompany || "");
      if (!isId(buyerId) || !isId(buyerCompanyId)) return fail(res, 400, "Select a buyer company and approved buyer contact.");
      const [company, buyer] = await Promise.all([
        AssociateCompanyModel.findOne({ _id: buyerCompanyId, isDeleted: { $ne: true } }).select("_id").lean(),
        AssociateModel.findOne({ _id: buyerId, associateCompany: buyerCompanyId, registrationStatus: "APPROVED", isActive: true, isDeleted: { $ne: true } }).select("_id").lean(),
      ]);
      if (!company) return fail(res, 400, "The selected buyer company is unavailable.");
      if (!buyer) return fail(res, 400, "Select an active approved contact belonging to the buyer company.");
    } else if (role !== "associate" || !buyerCompanyId) {
      return fail(res, 403, "An approved buyer company is required.");
    } else if (req.body?.buyer !== undefined || req.body?.buyerCompany !== undefined) {
      return fail(res, 403, "Associates cannot create purchase requests for another company or contact.");
    }
    const input = payloadFrom(req.body);
    if (!input.title || !isId(input.product) || !isId(input.productVariant) || (!Number.isFinite(Number(input.quantity)) || Number(input.quantity) <= 0) || !["KG", "MT", "Quintal"].includes(String(input.unit))) return fail(res, 400, "Title, product, variant, quantity, and unit are required.");
    const specifications = typeof input.specifications === "string" ? input.specifications.trim() : "";
    if (!specifications || specifications.length > 2000) return fail(res, 400, "Enter specifications and terms (up to 2,000 characters).");
    input.specifications = specifications;
    const disclosureViolation = disclosureError(input);
    if (disclosureViolation) return fail(res, 400, disclosureViolation);
    const variant = await ProductVariantModel.exists({ _id: input.productVariant, product: input.product, isDeleted: { $ne: true }, approvalStatus: { $in: ["APPROVED", null] } });
    if (!variant) return fail(res, 400, "Select an approved variant belonging to the selected product.");
    const ownership = { buyer: buyerId, buyerCompany: buyerCompanyId, createdBy: req.user?.id || null, createdByRole: role };
    const schedule = req.body?.schedule;
    if (schedule !== undefined) {
      const key = String(req.body?.requestKey || "");
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key) || !["now", "scheduled"].includes(schedule?.mode)) {
        return fail(res, 400, "An opening mode and valid request key are required.");
      }
      const filter = { buyerCompany: buyerCompanyId, createdBy: ownership.createdBy, requestKey: key };
      const existing = await ProductBiddingEventModel.findOne(filter);
      if (existing) return res.json({ success: true, data: baseEvent(existing) });
      const now = new Date();
      const opensAt = schedule.mode === "now" ? now : new Date(schedule.opensAt);
      if (schedule.mode === "scheduled" && (!schedule.opensAt || opensAt <= now)) {
        return fail(res, 400, "Choose an opening time in the future.");
      }
      const scheduleError = validateProductBiddingSchedule(opensAt, schedule.closesAt, input.deliveryDate);
      if (scheduleError) return fail(res, 400, scheduleError);
      const pin = typeof req.body.deliveryPin === "string" ? req.body.deliveryPin.trim() : "";
      if (req.body.deliveryPin != null && (typeof req.body.deliveryPin !== "string" || (pin && !/^[1-9][0-9]{5}$/.test(pin)))) {
        return fail(res, 400, "Enter a valid six-digit delivery PIN code.");
      }
      const coordinates = req.body.deliveryCoordinates;
      if (coordinates != null && (
        !Number.isFinite(coordinates.latitude) || Math.abs(coordinates.latitude) > 90 ||
        !Number.isFinite(coordinates.longitude) || Math.abs(coordinates.longitude) > 180
      )) return fail(res, 400, "Select a valid delivery point on the map.");

      const deliveryDay = req.body.deliveryDay;
      if (deliveryDay !== undefined) {
        try {
          const dayFormat = new Intl.DateTimeFormat("en-CA", {
            timeZone: req.body.timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit",
          });
          const day = (date: Date) => {
            const parts = dayFormat.formatToParts(date);
            return ["year", "month", "day"].map((type) => parts.find((part) => part.type === type)?.value).join("-");
          };
          if (deliveryDay !== day(new Date(input.deliveryDate)) || deliveryDay <= day(new Date(schedule.closesAt))) {
            return fail(res, 400, "Delivery must be on a later day than closing.");
          }
        } catch {
          return fail(res, 400, "Choose a valid delivery date and time zone.");
        }
      }
      const purchase = {
        ...input,
        ...ownership,
        ...(pin ? { deliveryPin: pin } : {}),
        ...(coordinates != null ? { deliveryCoordinates: { latitude: coordinates.latitude, longitude: coordinates.longitude } } : {}),
        ...(deliveryDay ? { deliveryDay } : {}),
        createdAt: now,
        updatedAt: now,
        opensAt,
        closesAt: new Date(schedule.closesAt),
        status: schedule.mode === "now" ? "OPEN" : "SCHEDULED",
      };
      const event = await ProductBiddingEventModel.findOneAndUpdate(filter, {
        $setOnInsert: purchase,
      }, { upsert: true, new: true, runValidators: true, timestamps: false }).catch(async (error) => {
        if (error?.code !== 11000) throw error;
        const concurrent = await ProductBiddingEventModel.findOne(filter);
        if (!concurrent) throw error;
        return concurrent;
      });
      return res.status(201).json({ success: true, data: baseEvent(event) });
    }
    const event = await ProductBiddingEventModel.create({ ...input, ...ownership, status: "DRAFT" });
    return res.status(201).json({ success: true, data: baseEvent(event) });
  }

  async buyerContacts(req: Request, res: Response) {
    if (roleOf(req) !== "admin") return fail(res, 403, "Admin access is required.");
    const companyId = String(req.query.companyId || "");
    if (!isId(companyId)) return fail(res, 400, "A valid company is required.");
    const company = await AssociateCompanyModel.exists({ _id: companyId, isDeleted: { $ne: true } });
    if (!company) return fail(res, 404, "Buyer company not found.");
    const contacts = await AssociateModel.find({
      associateCompany: companyId,
      registrationStatus: "APPROVED",
      isActive: true,
      isDeleted: { $ne: true },
    }).select("_id name email phone").sort({ name: 1 }).lean();
    return res.json({ success: true, data: contacts });
  }

  async update(req: Request, res: Response) {
    const who = await actor(req);
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    if (!await canManageEvent(req, event, who?.companyId)) return fail(res, 403, "Forbidden.");
    if (event.status !== "DRAFT") return fail(res, 409, "Only draft bidding events can be edited.");
    const disclosureViolation = disclosureError(req.body);
    if (disclosureViolation) return fail(res, 400, disclosureViolation);
    Object.assign(event, payloadFrom(req.body));
    await event.save();
    return res.json({ success: true, data: baseEvent(event) });
  }

  async publish(req: Request, res: Response) {
    const who = await actor(req);
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    if (!await canManageEvent(req, event, who?.companyId)) return fail(res, 403, "Forbidden.");
    if (event.status !== "DRAFT") return fail(res, 409, "Only a draft can be scheduled.");
    const scheduleError = validateProductBiddingSchedule(req.body?.opensAt, req.body?.closesAt, event.deliveryDate);
    if (scheduleError) return fail(res, 400, scheduleError);
    event.opensAt = new Date(req.body.opensAt); event.closesAt = new Date(req.body.closesAt);
    event.status = event.opensAt <= new Date() ? "OPEN" : "SCHEDULED";
    await event.save();
    return res.json({ success: true, data: baseEvent(event) });
  }

  async cancel(req: Request, res: Response) {
    const who = await actor(req);
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    if (!await canManageEvent(req, event, who?.companyId)) return fail(res, 403, "Forbidden.");
    await synchronizeProductBiddingLifecycle(event);
    if (["AWARDED", "CANCELLED"].includes(event.status)) return fail(res, 409, "This event can no longer be cancelled.");
    event.status = "CANCELLED"; event.cancelledAt = new Date(); event.cancelledBy = who?.id || req.user?.id; event.cancellationReason = String(req.body?.reason || "");
    await event.save();
    const sellers = await ProductBidOfferModel.find({ event: event._id }).distinct("seller");
    await notifyAssociates(sellers, event, "PRODUCT_BIDDING_CANCELLED", "Bidding event cancelled", `${event.title} has been cancelled.`, who?.id);
    return res.json({ success: true, data: baseEvent(event) });
  }

  async close(req: Request, res: Response) {
    const who = await actor(req);
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    if (!await canManageEvent(req, event, who?.companyId)) return fail(res, 403, "Forbidden.");
    await synchronizeProductBiddingLifecycle(event);
    if (event.status === "CLOSED") return res.json({ success: true, data: baseEvent(event) });
    if (event.status !== "OPEN") return fail(res, 409, "Only an open bidding event can be closed.");
    event.status = "CLOSED"; event.closesAt = new Date(); await event.save();
    const sellers = await ProductBidOfferModel.find({ event: event._id }).distinct("seller");
    await notifyAssociates(sellers, event, "PRODUCT_BIDDING_CLOSED", "Bidding closed", `${event.title} is now closed.`, who?.id);
    return res.json({ success: true, data: baseEvent(event) });
  }

  async list(req: Request, res: Response) {
    await synchronizeAllProductBiddingLifecycles();
    const who = await actor(req);
    if (!who && !elevated(req)) return fail(res, 403, "Forbidden.");
    const mode = String(req.query.mode || "buyer");
    if (!["buyer", "seller"].includes(mode)) return fail(res, 400, "Invalid bidding mode.");
    const eventId = String(req.query.eventId || "");
    if (eventId && !isId(eventId)) return fail(res, 400, "Invalid purchase request ID.");
    const sellerView = String(req.query.view || "available").toLowerCase();
    if (mode === "seller" && !["available", "participating", "history"].includes(sellerView)) return fail(res, 400, "Seller view must be available, participating, or history.");
    let sellerCompanyId = who?.companyId || "";
    if (mode === "seller" && roleOf(req) !== "associate") {
      sellerCompanyId = String(req.query.sellerCompanyId || "");
      if (!isId(sellerCompanyId)) return fail(res, 400, "Select a seller company to preview purchase opportunities.");
      const previewCompany = await AssociateCompanyModel.exists({ _id: sellerCompanyId, isDeleted: { $ne: true } });
      if (!previewCompany) return fail(res, 404, "Seller company not found.");
    }
    const filter: any = eventId ? { _id: eventId } : {};
    if (req.query.status) filter.status = String(req.query.status).toUpperCase();
    if (mode === "seller") {
      filter.status = filter.status || { $in: ["OPEN", "CLOSED", "AWARDED", "CANCELLED"] };
      filter.buyerCompany = { $ne: sellerCompanyId };
    } else if (["operator", "team"].includes(roleOf(req))) {
      const scoped = await AssociateCompanyModel.find({ assignedOperator: req.user?.id }).distinct("_id");
      filter.buyerCompany = { $in: scoped };
    } else if (!elevated(req)) {
      if (!who?.companyId) return fail(res, 403, "A buyer company is required.");
      filter.buyerCompany = who.companyId;
    }
    let events: any[] = await ProductBiddingEventModel.find(filter).populate("product", "name").populate("productVariant", "name").populate("buyer", "name email").populate("buyerCompany", "name").sort({ createdAt: -1 }).limit(200).lean();
    const ids = events.map((event) => event._id);
    const offers: any[] = await ProductBidOfferModel.find({ event: { $in: ids } }).populate({ path: "listing", populate: { path: "productVariant", select: "name product", populate: { path: "product", select: "name" } } }).populate("sellerCompany", "name").lean();
    const byEvent = new Map<string, any[]>();
    offers.forEach((offer) => byEvent.set(idOf(offer.event), [...(byEvent.get(idOf(offer.event)) || []), offer]));
    let eligibleListings: any[] = [];
    let eligibleListingKeys = new Set<string>();
    if (mode === "seller") {
      eligibleListings = await VariantRateModel.find({ associateCompany: sellerCompanyId, isDeleted: { $ne: true }, approvalStatus: "APPROVED" })
        .select("productVariant isLive unit")
        .populate({ path: "productVariant", select: "name product", populate: { path: "product", select: "name" } })
        .lean();
      eligibleListingKeys = new Set(eligibleListings.map((listing) => `variant:${idOf(listing.productVariant)}`).filter((key) => !key.endsWith(":")));
      events = events.filter((event) => matchesSellerBiddingView(event, byEvent.get(idOf(event)) || [], sellerCompanyId, sellerView, eligibleListingKeys));
    }
    const data = events.map((event) => {
      const rows = byEvent.get(idOf(event)) || [];
      const base: any = baseEvent(event, rows.filter((row) => row.status !== "WITHDRAWN").length, roleOf(req) === "admin");
      const owns = idOf(event.buyerCompany) === who?.companyId;
      if (mode === "buyer") base.deliveryCoordinates = event.deliveryCoordinates;
      if (mode === "seller") {
        delete base.buyerNotes;
        delete base.draftEnquiry;
        delete base.winningOffer;
      }
      if (mode === "seller" && sellerCompanyId) base.ownOffer = rows.find((row) => idOf(row.sellerCompany) === sellerCompanyId) || null;
      if (mode === "buyer" && (owns || elevated(req)) && ["CLOSED", "AWARDED"].includes(event.status)) base.offers = rows;
      return base;
    });
    const matchingVariantIds = new Set(events.map((event) => idOf(event.productVariant)).filter(Boolean));
    return res.json({
      success: true,
      data,
      ...(mode === "seller" ? {
        meta: {
          sellerCompanyId,
          approvedListingCount: eligibleListings.length,
          matchingListingCount: eligibleListings.filter((listing) => matchingVariantIds.has(idOf(listing.productVariant))).length,
        },
        eligibleListings: eligibleListings.map((listing) => ({
          _id: idOf(listing),
          productVariant: listing.productVariant,
          isLive: Boolean(listing.isLive),
          unit: listing.unit,
        })),
      } : {}),
    });
  }

  async submitOffer(req: Request, res: Response) {
    const who = await actor(req);
    if (!who?.companyId || roleOf(req) !== "associate") return fail(res, 403, "An approved seller company is required.");
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    await synchronizeProductBiddingLifecycle(event);
    if (event.status !== "OPEN") return fail(res, 409, "Bidding is not open.");
    if (idOf(event.buyerCompany) === who.companyId) return fail(res, 409, "The buyer company cannot bid on its own event.");
    const listing: any = await VariantRateModel.findById(req.body?.listing).populate({ path: "productVariant", select: "product" }).lean();
    if (!listing || listing.isDeleted || String(listing.approvalStatus || "APPROVED") !== "APPROVED") return fail(res, 400, "Select an approved trade listing.");
    if (idOf(listing.associateCompany) !== who.companyId) return fail(res, 403, "You can only bid with your company’s listing.");
    if (idOf(listing.productVariant?.product) !== idOf(event.product)) return fail(res, 400, "The selected listing does not match this product.");
    if (event.productVariant && idOf(listing.productVariant) !== idOf(event.productVariant)) return fail(res, 400, "The selected listing does not match the requested variant.");
    const unitPrice = Number(req.body?.unitPrice), offeredQuantity = Number(req.body?.offeredQuantity);
    if (!(unitPrice > 0) || !(offeredQuantity > 0) || !["KG", "MT", "Quintal"].includes(String(req.body?.unit))) return fail(res, 400, "A valid price, quantity, and unit are required.");
    const existing: any = await ProductBidOfferModel.findOne({ event: event._id, sellerCompany: who.companyId });
    const next = { listing: listing._id, unitPrice, offeredQuantity, unit: req.body.unit, validUntil: req.body.validUntil || null, note: String(req.body.note || ""), status: "SUBMITTED" };
    let offer: any;
    if (existing) {
      existing.revisions.push({ unitPrice: existing.unitPrice, listing: existing.listing, offeredQuantity: existing.offeredQuantity, unit: existing.unit, validUntil: existing.validUntil, note: existing.note, revisedAt: new Date(), revisedBy: who.id });
      Object.assign(existing, next); offer = await existing.save();
    } else offer = await ProductBidOfferModel.create({ ...next, event: event._id, seller: who.id, sellerCompany: who.companyId });
    await notifyAssociates([event.buyer], event, existing ? "PRODUCT_BID_UPDATED" : "PRODUCT_BID_SUBMITTED", existing ? "Sealed offer updated" : "Sealed offer received", `A confidential offer was ${existing ? "updated" : "submitted"} for ${event.title}.`, who.id, `/dashboard/requirements/purchases/${idOf(event)}`);
    return res.status(existing ? 200 : 201).json({ success: true, data: offer });
  }

  async withdrawOffer(req: Request, res: Response) {
    const who = await actor(req);
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    await synchronizeProductBiddingLifecycle(event);
    if (event.status !== "OPEN") return fail(res, 409, "Offers can only be withdrawn while bidding is open.");
    const offer: any = await ProductBidOfferModel.findOne({ event: event._id, sellerCompany: who?.companyId });
    if (!offer) return fail(res, 404, "Offer not found.");
    offer.status = "WITHDRAWN"; await offer.save();
    return res.json({ success: true, data: offer });
  }

  async award(req: Request, res: Response) {
    const who = await actor(req);
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    if (!await canManageEvent(req, event, who?.companyId)) return fail(res, 403, "Forbidden.");
    await synchronizeProductBiddingLifecycle(event);
    if (event.status === "AWARDED") return res.json({ success: true, data: baseEvent(event) });
    if (event.status !== "CLOSED") return fail(res, 409, "The event must be closed before awarding a winner.");
    const offer: any = await ProductBidOfferModel.findOne({ _id: req.body?.offerId, event: event._id, status: "SUBMITTED" }).populate("listing");
    if (!offer) return fail(res, 400, "Select a valid submitted offer.");
    let awarded = false;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        awarded = false;
        const claimed = await ProductBiddingEventModel.updateOne(
          { _id: event._id, status: "CLOSED" },
          { $set: { status: "AWARDED", winningOffer: offer._id } },
          { session },
        );
        if (!claimed.modifiedCount) return;
        const enquiry: any = await InquiryModel.create([{
          productId: event.product, sourceProductVariantId: event.productVariant || offer.listing?.productVariant,
          quantity: event.quantity, specifications: event.specifications, variantRateId: offer.listing,
          buyerAssociateId: event.buyer, sellerAssociateId: offer.seller, status: InquiryStatus.DRAFT,
          biddingEventId: event._id, biddingOfferId: offer._id, biddingUnitPrice: offer.unitPrice,
        }], { session });
        await ProductBidOfferModel.updateMany({ event: event._id }, [{ $set: { status: { $cond: [{ $eq: ["$_id", offer._id] }, "AWARDED", { $cond: [{ $eq: ["$status", "WITHDRAWN"] }, "WITHDRAWN", "NOT_SELECTED"] }] } } }], { session });
        await ProductBiddingEventModel.updateOne({ _id: event._id }, { $set: { draftEnquiry: enquiry[0]._id } }, { session });
        awarded = true;
      });
    } finally { await session.endSession(); }
    const result = await ProductBiddingEventModel.findById(event._id);
    if (!awarded) {
      if (result?.status === "AWARDED") return res.json({ success: true, data: baseEvent(result) });
      return fail(res, 409, "The event is no longer available for award.");
    }
    const allOffers: any[] = await ProductBidOfferModel.find({ event: event._id }).select("seller status").lean();
    await notifyAssociates(allOffers.map((row) => row.seller), event, "PRODUCT_BIDDING_AWARDED", "Bidding result available", `${event.title} has been awarded.`, who?.id);
    await notifyAssociates([event.buyer], event, "PRODUCT_BIDDING_ENQUIRY_READY", "Draft enquiry ready", `Review and confirm the draft enquiry for ${event.title}.`, undefined, `/dashboard/requirements/purchases/${idOf(event)}`);
    return res.json({ success: true, data: baseEvent(result) });
  }

  async confirmEnquiry(req: Request, res: Response) {
    const who = await actor(req);
    const event: any = await ProductBiddingEventModel.findById(req.params.id);
    if (!event) return fail(res, 404, "Bidding event not found.");
    if (!await canManageEvent(req, event, who?.companyId)) return fail(res, 403, "Forbidden.");
    if (event.status !== "AWARDED" || !event.draftEnquiry) return fail(res, 409, "No awarded draft enquiry is available.");
    const enquiry: any = await InquiryModel.findById(event.draftEnquiry);
    if (!enquiry) return fail(res, 404, "Draft enquiry not found.");
    if (enquiry.status === InquiryStatus.NEW) return res.json({ success: true, data: enquiry });
    if (enquiry.status !== InquiryStatus.DRAFT) return fail(res, 409, "This enquiry is no longer a draft.");
    enquiry.status = InquiryStatus.NEW;
    await enquiry.save();
    await notifyAssociates([enquiry.sellerAssociateId], event, "PRODUCT_BIDDING_ENQUIRY_CONFIRMED", "Winning enquiry confirmed", `The buyer confirmed the enquiry for ${event.title}.`, who?.id);
    return res.json({ success: true, data: enquiry });
  }
}

export const productBiddingController = new ProductBiddingController();
