import { Request, Response, NextFunction } from "express";
import { InquiryModel } from "../database/models/enquiry";
import {
    InquiryEventModel,
    createInquiryEvent,
    InquiryEventType
} from "../database/models/InquiryEvent";
import {
    InquiryStatus,
    validateInquiryTransition,
    InvalidTransitionError,
    isValidInquiryStatus
} from "../core/inquiry/inquiryStateMachine";
import {
    canAccessInquiry,
    canOperatorActOnPerspective,
    filterInquiryFields,
    buildInquiryAccessFilter,
    isExecutionProviderForTask,
    InquiryAccessContext,
    UserRole,
    getAssociateRole
} from "../core/inquiry/inquiryAccessControl";
import mongoose, { Types } from "mongoose";
import { createHash } from "crypto";
import { VariantRateModel } from "../database/models/variantRate";
import { assertVariantRateEligible } from "../services/catalogModeration.service";
import { CatalogItemModel } from "../database/models/catalogItem";
import { CountryModel } from "../database/models/country";
import { StateModel } from "../database/models/state";
import { DistrictModel } from "../database/models/district";
import { UnLoCodeModel } from "../database/models/unLoCode";
import { UnLoCodeFunctionsModel } from "../database/models/unLoCodeFunction";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { assertTradeEntitlement, calculateTradeScore } from "../services/tradeScoreService";
import { AssociateModel } from "../database/models/associate";
import { InventoryModel } from "../database/models/inventory";
import { InventoryReservationModel } from "../database/models/inventoryReservation";
import { WarehouseModel } from "../database/models/warehouse";
import { OrderModel } from "../database/models/order";
import { TradeDocumentModel } from "../database/models/tradeDocument";
import { DocumentRuleModel } from "../database/models/documentRule";
import { FlowRuleModel } from "../database/models/flowRule";
import { OrderSubflowConfigModel } from "../database/models/orderSubflowConfig";
import { PaymentTermModel } from "../database/models/paymentTerm";
import { IncotermModel } from "../database/models/incoterm";
import { buildPaymentPlanFromTermId } from "../utils/paymentPlan";
import { buildDealSnapshot, validatePaymentPlan } from "../services/orders/dealSnapshot.service";
import { ensureDefaultFlowRules } from "../utils/flowRules";
import { notificationService } from "../services/notificationService";
import { AssociateReferralService } from "../services/associateReferral.service";
import { operationalNotificationService } from "../services/operationalNotificationService";
import { NotificationEntityTypes, NotificationTypes } from "../constants/notificationTypes";
import { TradeDocumentController } from "./tradeDocumentController";
import { normalizeCompanyFunctionSlugs, requestTypeToCapabilityAliases } from "../utils/companyCapabilities";
import { getOperatorCompanyScope } from "../core/hooks/operatorScope";
import {
    getExecutionSubflowType,
    executionOpportunityPermissions,
    isActiveExecutionBiddingPhase,
    isPositiveFiniteBid,
    MAX_BID_NOTE_LENGTH,
    ProviderMatchLevel,
    resolveBiddingPhase,
} from "../utils/executionBidding";
import { detectOffPlatformDisclosure } from "../utils/offPlatformDisclosure";
import { LabWorkItemModel } from "../database/models/labWorkItem";
import { LabProfileModel } from "../database/models/labProfile";
import { ensureInlandTripForAward } from "./inlandTransportationController";
import {
    buildInquiryAccessContext,
    getPartyLocation,
    resolveTradeInputContributor,
} from "../core/inquiry/inquiryParticipants";
import {
    allSupplierRevisionDecisionsSubmitted,
    hasSupplierRevisionDecision,
    normalizeSupplierRevisionDecisions,
} from "../utils/revisionWorkflow";
import { buildInquiryWorkflowSummary, isInquiryActionSatisfied } from "../utils/inquiryWorkflowSummary";

/**
 * Inquiry Controller
 * Implements business logic with state machine and access control
 */
export class InquiryController {
    private tradeDocController = new TradeDocumentController();
    private async notifyInquiryParticipants(params: {
        inquiry: any;
        actorId?: string | null;
        type: string;
        title: string;
        message: string;
        route?: string;
        payload?: Record<string, any>;
        priority?: "low" | "medium" | "high";
    }) {
        const recipients = await notificationService.buildInquiryRecipients(params.inquiry);
        notificationService.removeActor(recipients, params.actorId || null);
        const inquiryId = String(params.inquiry?._id || "");
        if (!inquiryId) return;
        await notificationService.createNotifications({
            recipientMap: recipients,
            createdByUserId: params.actorId || null,
            type: params.type,
            title: params.title,
            message: params.message,
            entityType: NotificationEntityTypes.INQUIRY,
            entityId: inquiryId,
            route: params.route || `/dashboard/enquiries/${inquiryId}`,
            payload: { inquiryId, ...(params.payload || {}) },
            priority: params.priority || "medium",
        });
    }

    private async notifySellerTeamOfNewInquiry(inquiry: any, actorId?: string | null) {
        const recipients = await notificationService.buildSellerTeamRecipients(inquiry);
        notificationService.removeActor(recipients, actorId || null);
        const inquiryId = String(inquiry?._id || "");
        if (!inquiryId) return;
        const productName = String(inquiry?.productId?.name || inquiry?.variantRateId?.productVariant?.product?.name || inquiry?.catalogItemId?.productVariantId?.product?.name || "Product");
        const variantName = String(inquiry?.variantRateId?.productVariant?.name || inquiry?.catalogItemId?.productVariantId?.name || "");
        const buyerName = String(inquiry?.buyerAssociateId?.name || "Buyer");
        const buyerCompanyName = String(inquiry?.buyerAssociateId?.associateCompany?.name || "");
        const quantity = Number(inquiry?.quantity || 0);
        const unit = String(inquiry?.unit || "MT");

        await notificationService.createNotifications({
            recipientMap: recipients,
            createdByUserId: actorId || null,
            type: NotificationTypes.INQUIRY_CREATED,
            title: "New enquiry received",
            message: `${buyerCompanyName || buyerName} enquired about ${variantName ? `${productName} — ${variantName}` : productName}.${inquiry?.sourceListingWasPast ? " Please confirm the latest price and availability." : ""}`,
            entityType: NotificationEntityTypes.INQUIRY,
            entityId: inquiryId,
            route: `/dashboard/enquiries/${inquiryId}`,
            payload: { inquiryId, productName, variantName, quantity, unit, buyerName, buyerCompanyName, pricingConfirmationRequired: Boolean(inquiry?.sourceListingWasPast), createdAt: inquiry?.createdAt || new Date() },
            priority: "high",
        });
    }

    private buildAccessContext(req: Request): InquiryAccessContext {
        return buildInquiryAccessContext(req.user);
    }

    private tradeInputContributor(req: Request, inquiry: any): "BUYER" | "SELLER" | "OBAOL" {
        return resolveTradeInputContributor(req.user, inquiry);
    }

    private setTradeInputAttribution(inquiry: any, key: "specifications" | "packagingSpecifications" | "routeNotes" | "inlandTransportSegments", contributor: "BUYER" | "SELLER" | "OBAOL") {
        inquiry.set(`tradeInputAttribution.${key}`, { contributor, updatedAt: new Date() });
    }

    private partyLocation(associate: any, companyOverride?: any): { district: string | null; state: string | null; label: string } {
        return getPartyLocation(associate, companyOverride);
    }

    private async companyDisclosureNames(companyId: any): Promise<string[]> {
        if (!companyId || !Types.ObjectId.isValid(String(companyId))) return [];
        const company: any = await AssociateCompanyModel.findById(companyId)
            .select("name registeredTradeName gstVerification.legalName gstVerification.tradeName")
            .lean();
        return [company?.name, company?.registeredTradeName, company?.gstVerification?.legalName, company?.gstVerification?.tradeName]
            .map((value) => String(value || "").trim())
            .filter(Boolean);
    }

    private async associateDisclosureNames(associateId: any): Promise<string[]> {
        if (!associateId || !Types.ObjectId.isValid(String(associateId))) return [];
        const associate: any = await AssociateModel.findById(associateId).select("associateCompany").lean();
        return this.companyDisclosureNames(associate?.associateCompany);
    }

    private disclosureViolation(value: any, companyNames: string[] = []) {
        return detectOffPlatformDisclosure(value, { companyNames });
    }

    private isOperatorUser(req: Request): boolean {
        const roleLower = String(req.user?.role || "").toLowerCase();
        return roleLower === "operator" || roleLower === "team";
    }

    private canOperatorAct(
        req: Request,
        inquiry: any,
        required: "buyer" | "supplier" | "any"
    ): boolean {
        if (!this.isOperatorUser(req)) return false;
        return canOperatorActOnPerspective(inquiry, req.user!.id, required);
    }

    private async getCapabilityMatchedProviders(type: string, route: {
        districtIds?: unknown[];
        stateIds?: unknown[];
        countryIds?: unknown[];
    }): Promise<{ ids: string[]; matchLevel: ProviderMatchLevel }> {
        const capabilities = requestTypeToCapabilityAliases(type);
        const canonicalCapabilities = normalizeCompanyFunctionSlugs([type, ...capabilities], "sought");
        const rows = await AssociateCompanyModel.find({
            isDeleted: { $ne: true },
            isApproved: true,
            providedCapabilities: { $in: canonicalCapabilities.length ? canonicalCapabilities : [String(type || "").toLowerCase()] },
        })
            .select("_id district state country")
            .limit(5000)
            .lean();
        const match = (field: "district" | "state" | "country", targets: unknown[] = []) => {
            const targetIds = new Set(targets.map((target) => String(target || "")).filter((id) => Types.ObjectId.isValid(id)));
            return targetIds.size ? rows.filter((row: any) => targetIds.has(String(row?.[field] || ""))) : [];
        };
        const districtRows = match("district", route.districtIds);
        if (districtRows.length) return { ids: districtRows.map((row: any) => String(row._id)), matchLevel: "district" };
        const stateRows = match("state", route.stateIds);
        if (stateRows.length) return { ids: stateRows.map((row: any) => String(row._id)), matchLevel: "state" };
        const countryRows = match("country", route.countryIds);
        if (countryRows.length) return { ids: countryRows.map((row: any) => String(row._id)), matchLevel: "country" };
        return { ids: rows.map((row: any) => String(row._id)), matchLevel: "capability_fallback" };
    }

    private async sellerAcceptAtomic(req: Request, res: Response, next: NextFunction) {
        const session = await mongoose.startSession();
        try {
            const { id } = req.params;
            const inventoryId = String(req.body?.inventoryId || "").trim();
            const warehouseId = String(req.body?.warehouseId || "").trim();
            const idempotencyKey = String(req.body?.idempotencyKey || req.headers["idempotency-key"] || "").trim();
            const addQuantity = Number(req.body?.addQuantity || 0);
            const payloadHash = createHash("sha256").update(JSON.stringify({ inventoryId, warehouseId, addQuantity })).digest("hex");

            if (!Types.ObjectId.isValid(id)) return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            if (!idempotencyKey || idempotencyKey.length > 200) {
                return res.status(400).json({ success: false, message: "A valid idempotency key is required." });
            }
            if (inventoryId && !Types.ObjectId.isValid(inventoryId)) {
                return res.status(400).json({ success: false, message: "Invalid inventory selection." });
            }
            if (!inventoryId && (!warehouseId || !Types.ObjectId.isValid(warehouseId))) {
                return res.status(400).json({ success: false, message: "Inventory or warehouse selection is required for supplier acceptance." });
            }
            if (!Number.isFinite(addQuantity) || addQuantity < 0) {
                return res.status(400).json({ success: false, message: "Added stock quantity cannot be negative." });
            }

            const initialInquiry = await InquiryModel.findById(id);
            if (!initialInquiry) return res.status(404).json({ success: false, message: "Inquiry not found" });
            const context: InquiryAccessContext = this.buildAccessContext(req);
            if (!canAccessInquiry(initialInquiry as any, context)) return res.status(403).json({ success: false, message: "Access denied" });
            const associateRole = req.user!.role === UserRole.ASSOCIATE && context.associateId
                ? getAssociateRole(initialInquiry as any, context.associateId)
                : null;
            const allowed = associateRole === "seller" || req.user!.role === UserRole.ADMIN || this.canOperatorAct(req, initialInquiry as any, "supplier");
            if (!allowed) return res.status(403).json({ success: false, message: "Only the supplier, supplier-side operator, or admin can accept this inquiry" });

            let committedInquiry: any = null;
            let committedReservation: any = null;
            let replayed = false;

            await session.withTransaction(async () => {
                const inquiry: any = await InquiryModel.findById(id).session(session);
                if (!inquiry) throw Object.assign(new Error("Inquiry not found"), { statusCode: 404 });

                const existingReservation: any = await InventoryReservationModel.findOne({ enquiryId: inquiry._id, status: "RESERVED" })
                    .select("+idempotencyKey +idempotencyPayloadHash")
                    .session(session);
                if (existingReservation || inquiry.sellerAcceptedAt) {
                    if (!existingReservation) {
                        throw Object.assign(new Error("Inquiry is already accepted, but its inventory reservation could not be found."), { statusCode: 409 });
                    }
                    if (existingReservation.idempotencyKey === idempotencyKey && existingReservation.idempotencyPayloadHash && existingReservation.idempotencyPayloadHash !== payloadHash) {
                        throw Object.assign(new Error("This idempotency key was already used with different supplier acceptance details."), { statusCode: 409 });
                    }
                    committedInquiry = inquiry;
                    committedReservation = existingReservation;
                    replayed = true;
                    return;
                }

                const sellerAssociate: any = await AssociateModel.findById(inquiry.sellerAssociateId)
                    .select("_id associateCompany")
                    .session(session)
                    .lean();
                const sellerCompanyId = sellerAssociate?.associateCompany;
                if (!sellerCompanyId) throw Object.assign(new Error("Supplier company is missing for this inquiry."), { statusCode: 400 });

                const variantRate: any = inquiry.variantRateId
                    ? await VariantRateModel.findById(inquiry.variantRateId).select("productVariant").session(session).lean()
                    : null;
                const productVariantId = variantRate?.productVariant;
                if (!productVariantId) throw Object.assign(new Error("Product variant is required to reserve inventory."), { statusCode: 400 });

                let inventory: any = null;
                if (inventoryId) {
                    inventory = await InventoryModel.findById(inventoryId).session(session);
                    if (!inventory || inventory.isDeleted) throw Object.assign(new Error("Selected inventory not found."), { statusCode: 404 });
                    if (String(inventory.associateCompany || "") !== String(sellerCompanyId)) {
                        throw Object.assign(new Error("Selected inventory does not belong to the supplier company."), { statusCode: 400 });
                    }
                    if (String(inventory.productVariant || "") !== String(productVariantId)) {
                        throw Object.assign(new Error("Selected inventory is for a different product variant."), { statusCode: 400 });
                    }
                    if (addQuantity > 0) inventory.quantity = Number(inventory.quantity || 0) + addQuantity;
                } else {
                    const warehouse: any = await WarehouseModel.findById(warehouseId).session(session).lean();
                    if (!warehouse || warehouse.isActive === false) throw Object.assign(new Error("Selected warehouse not found."), { statusCode: 404 });
                    if (String(warehouse.ownerCompanyId || "") !== String(sellerCompanyId)) {
                        throw Object.assign(new Error("Selected warehouse does not belong to the supplier company."), { statusCode: 400 });
                    }
                    if (addQuantity <= 0) throw Object.assign(new Error("Enter stock quantity for the selected warehouse."), { statusCode: 400 });
                    inventory = new InventoryModel({
                        product: inquiry.productId,
                        productVariant: productVariantId,
                        associate: inquiry.sellerAssociateId,
                        associateCompany: sellerCompanyId,
                        storageLocation: "MY",
                        warehouseId: warehouse._id,
                        warehouseName: warehouse.name,
                        quantity: addQuantity,
                        unit: "MT",
                    });
                }

                const qty = Number(inquiry.quantity || 0);
                if (!Number.isFinite(qty) || qty <= 0) throw Object.assign(new Error("Inquiry quantity must be greater than 0 to reserve inventory."), { statusCode: 400 });
                const reservedRows = await InventoryReservationModel.aggregate([
                    { $match: { inventoryId: inventory._id, status: "RESERVED", isDeleted: { $ne: true } } },
                    { $group: { _id: "$inventoryId", qty: { $sum: "$quantity" } } },
                ]).session(session);
                const availableQty = Math.max(0, Number(inventory.quantity || 0) - Number(reservedRows?.[0]?.qty || 0));
                if (qty > availableQty) throw Object.assign(new Error(`Only ${availableQty} MT is available in the selected inventory.`), { statusCode: 400 });

                inventory.reservationVersion = Number(inventory.reservationVersion || 0) + 1;
                await inventory.save({ session });
                const created = await InventoryReservationModel.create([{
                    inventoryId: inventory._id,
                    enquiryId: inquiry._id,
                    productVariant: productVariantId,
                    associateCompany: sellerCompanyId,
                    quantity: qty,
                    status: "RESERVED",
                    reservedAt: new Date(),
                    idempotencyKey,
                    idempotencyPayloadHash: payloadHash,
                }], { session });

                inquiry.sellerAcceptedAt = new Date();
                inquiry.supplierQtyConfirmedAt = new Date();
                const stage = String(inquiry.workflowStage || "").trim().toUpperCase();
                if (!stage || stage === "ENQUIRY_CREATED" || stage === "LOI_ACCEPTED_QTY_CONFIRMED") inquiry.workflowStage = "QUOTATION_REVISION";
                await inquiry.save({ session });
                committedInquiry = inquiry;
                committedReservation = created[0];
            });

            if (!committedInquiry || !committedReservation) throw new Error("Supplier acceptance did not complete.");
            if (!replayed) {
                if (String(req.user?.role || "").toLowerCase() === "associate") {
                    await AssociateReferralService.activateForAssociate(req.user!.id, "INQUIRY_TAKEN", committedInquiry._id).catch(() => undefined);
                }
                try { await this.tradeDocController.autoCreateQuotationForInquiry(committedInquiry._id, committedReservation._id); } catch { /* non-blocking */ }
                await createInquiryEvent(committedInquiry._id, InquiryEventType.UPDATED, req.user!.id, { metadata: { action: "SELLER_ACCEPTED" } }).catch(() => undefined);
                await this.notifyInquiryParticipants({
                    inquiry: committedInquiry,
                    actorId: req.user!.id,
                    type: NotificationTypes.INQUIRY_SUPPLIER_ACCEPTED,
                    title: "Supplier accepted inquiry",
                    message: "Supplier has accepted the inquiry. Move to next confirmation steps.",
                    payload: { action: "SELLER_ACCEPTED" },
                    priority: "high",
                }).catch(() => undefined);
            }
            return res.json({
                success: true,
                data: committedInquiry,
                reservation: committedReservation,
                replayed,
                message: replayed ? "Inquiry already accepted by supplier" : "Inquiry accepted by supplier",
            });
        } catch (error: any) {
            if (error?.code === 11000) {
                const existing = await InventoryReservationModel.findOne({ enquiryId: req.params.id, status: "RESERVED" }).lean();
                const inquiry = await InquiryModel.findById(req.params.id).lean();
                if (existing && inquiry?.sellerAcceptedAt) {
                    return res.json({ success: true, data: inquiry, reservation: existing, replayed: true, message: "Inquiry already accepted by supplier" });
                }
            }
            if (error?.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
            next(error);
        } finally {
            await session.endSession();
        }
    }

    /**
     * List only sea ports (UN/LOCODE function code "1")
     * GET /api/v1/web/inquiries/sea-ports?country=...
     */
    async listSeaPorts(req: Request, res: Response, next: NextFunction) {
        try {
            const country = String(req.query.country || "");
            const page = Math.max(parseInt(String(req.query.page || "1"), 10), 1);
            const limit = Math.min(Math.max(parseInt(String(req.query.limit || "200"), 10), 1), 2000);

            const seaPortFn = await UnLoCodeFunctionsModel.findOne({ code: "1", isDeleted: false }).select("_id");
            if (!seaPortFn?._id) {
                return res.json({
                    success: true,
                    data: { data: [], page, limit, total: 0, pages: 0 },
                });
            }

            const query: any = { isDeleted: false };
            if (country && Types.ObjectId.isValid(country)) {
                query.country = new Types.ObjectId(country);
            }
            const rawRows = await UnLoCodeModel.find(query)
                .select("name loCode country functions status")
                .populate("country", "name")
                .populate("functions", "code name")
                .sort({ name: 1 })
                .limit(5000);

            // Strictly keep only maritime sea ports (UN/LOCODE function code "1")
            const seaRows = rawRows.filter((row: any) => {
                const functions = Array.isArray(row?.functions) ? row.functions : [];
                return functions.some((fn: any) => {
                    const code = String(fn?.code || "");
                    const id = String(fn?._id || fn || "");
                    return code === "1" || id === String(seaPortFn._id);
                });
            });
            const total = seaRows.length;
            const skip = (page - 1) * limit;
            const rows = seaRows.slice(skip, skip + limit);

            res.json({
                success: true,
                data: {
                    data: rows,
                    page,
                    limit,
                    total,
                    pages: Math.ceil(total / limit),
                },
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Buyer options for admin/operator enquiry creation.
     * GET /api/v1/web/inquiries/buyer-options
     */
    async listBuyerOptions(req: Request, res: Response, next: NextFunction) {
        try {
            const roleLower = String(req.user?.role || "").toLowerCase();
            if (!["admin", "operator", "team"].includes(roleLower)) {
                return res.status(403).json({ success: false, message: "Forbidden" });
            }

            const search = String(req.query.search || "").trim();
            const limit = Math.min(Math.max(parseInt(String(req.query.limit || "1000"), 10), 1), 5000);
            const searchRegex = search ? new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;

            const query: any = {
                isDeleted: { $ne: true },
                isActive: true,
                registrationStatus: "APPROVED",
                associateCompany: { $exists: true, $ne: null },
            };

            if (searchRegex) {
                query.$or = [{ name: searchRegex }, { email: searchRegex }, { phone: searchRegex }];
            }

            const rows = await AssociateModel.find(query)
                .select("_id name email phone associateCompany")
                .populate("associateCompany", "name")
                .sort({ name: 1, createdAt: -1 })
                .limit(limit)
                .lean();

            return res.json({
                success: true,
                data: rows,
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Create a new inquiry
     * POST /api/v1/web/inquiries
     */
    async create(req: Request, res: Response, next: NextFunction) {
        try {
            const {
                productId,
                quantity,
                specifications,
                packagingSpecifications,
                buyerAssociateId,
                sellerAssociateId,
                mediatorAssociateId,
                supplierOperatorId,
                dealCloserOperatorId,
                handlerOperatorId,
                variantRateId,
                catalogItemId,
                preferredIncoterm,
                paymentTermId,
                supplierCommitUntil,
                notes
            } = req.body;
            let { rate, adminCommission, mediatorCommission } = req.body;
            let sourceListingWasPast = false;
            let sourceProductVariantId: any = null;
            const normalizeId = (value: any): string => {
                if (value === null || value === undefined) return "";
                if (typeof value === "object") {
                    return String((value as any)?._id || (value as any)?.id || "").trim();
                }
                return String(value).trim();
            };
            const isValidId = (value: any): boolean => Types.ObjectId.isValid(normalizeId(value));
            const hasValue = (value: any): boolean => {
                if (value === null || value === undefined) return false;
                if (typeof value === "string") return value.trim().length > 0;
                if (typeof value === "object") return Boolean((value as any)?._id || (value as any)?.id);
                return true;
            };

            // Validation
            if (!productId || !buyerAssociateId || !sellerAssociateId) {
                return res.status(400).json({
                    success: false,
                    message: "productId, buyerAssociateId, and sellerAssociateId are required"
                });
            }
            const buyerDisclosureNames = await this.associateDisclosureNames(buyerAssociateId);
            const createDisclosureViolation = this.disclosureViolation(specifications, buyerDisclosureNames)
                || this.disclosureViolation(packagingSpecifications, buyerDisclosureNames);
            if (createDisclosureViolation) {
                return res.status(400).json({
                    success: false,
                    message: createDisclosureViolation.message,
                });
            }
            if (!isValidId(productId)) {
                return res.status(400).json({ success: false, message: "Invalid productId" });
            }
            if (!isValidId(buyerAssociateId)) {
                return res.status(400).json({ success: false, message: "Invalid buyerAssociateId" });
            }
            if (!isValidId(sellerAssociateId)) {
                return res.status(400).json({ success: false, message: "Invalid sellerAssociateId" });
            }
            if (hasValue(mediatorAssociateId) && !isValidId(mediatorAssociateId)) {
                return res.status(400).json({ success: false, message: "Invalid mediatorAssociateId" });
            }
            if (hasValue(supplierOperatorId) && !isValidId(supplierOperatorId)) {
                return res.status(400).json({ success: false, message: "Invalid supplierOperatorId" });
            }
            if (hasValue(dealCloserOperatorId) && !isValidId(dealCloserOperatorId)) {
                return res.status(400).json({ success: false, message: "Invalid dealCloserOperatorId" });
            }
            if (hasValue(handlerOperatorId) && !isValidId(handlerOperatorId)) {
                return res.status(400).json({ success: false, message: "Invalid handlerOperatorId" });
            }
            if (hasValue(variantRateId) && !isValidId(variantRateId)) {
                return res.status(400).json({ success: false, message: "Invalid variantRateId" });
            }
            if (hasValue(catalogItemId) && !isValidId(catalogItemId)) {
                return res.status(400).json({ success: false, message: "Invalid catalogItemId" });
            }
            if (hasValue(preferredIncoterm) && !isValidId(preferredIncoterm)) {
                return res.status(400).json({ success: false, message: "Invalid preferredIncoterm" });
            }
            if (hasValue(paymentTermId) && !isValidId(paymentTermId)) {
                return res.status(400).json({ success: false, message: "Invalid paymentTermId" });
            }
            const normalizedProductId = normalizeId(productId);
            const normalizedBuyerAssociateId = normalizeId(buyerAssociateId);
            const normalizedSellerAssociateId = normalizeId(sellerAssociateId);
            const normalizedMediatorAssociateId = hasValue(mediatorAssociateId) ? normalizeId(mediatorAssociateId) : null;
            const normalizedSupplierOperatorIdInput = hasValue(supplierOperatorId) ? normalizeId(supplierOperatorId) : null;
            const normalizedDealCloserOperatorIdInput = hasValue(dealCloserOperatorId) ? normalizeId(dealCloserOperatorId) : null;
            const normalizedHandlerOperatorIdInput = hasValue(handlerOperatorId) ? normalizeId(handlerOperatorId) : null;
            const normalizedVariantRateId = hasValue(variantRateId) ? normalizeId(variantRateId) : null;
            const normalizedCatalogItemId = hasValue(catalogItemId) ? normalizeId(catalogItemId) : null;
            const normalizedPreferredIncoterm = hasValue(preferredIncoterm) ? normalizeId(preferredIncoterm) : null;
            const normalizedPaymentTermId = hasValue(paymentTermId) ? normalizeId(paymentTermId) : null;

            if (normalizedPreferredIncoterm) {
                const activeIncoterm = await IncotermModel.exists({ _id: normalizedPreferredIncoterm, isActive: { $ne: false } });
                if (!activeIncoterm) return res.status(400).json({ success: false, message: "Selected Incoterm was not found or is inactive." });
            }
            if (normalizedPaymentTermId) {
                const activePaymentTerm: any = await PaymentTermModel.findOne({ _id: normalizedPaymentTermId, isActive: { $ne: false } }).lean();
                if (!activePaymentTerm) return res.status(400).json({ success: false, message: "Selected payment term was not found or is inactive." });
                if (normalizedPreferredIncoterm) {
                    const selectedIncoterm: any = await IncotermModel.findById(normalizedPreferredIncoterm).lean();
                    const applicable = Array.isArray(activePaymentTerm.applicableIncoterms) ? activePaymentTerm.applicableIncoterms.map((value: any) => String(value).toUpperCase()) : [];
                    if (!applicable.includes(String(selectedIncoterm?.code || "").toUpperCase())) {
                        return res.status(400).json({ success: false, message: "The selected payment term is not available for this Incoterm." });
                    }
                }
            }

            let autoSupplierOperatorId: any = null;
            try {
                const sellerAssociate = await AssociateModel.findById(normalizedSellerAssociateId).select("associateCompany").lean();
                const sellerCompanyId = sellerAssociate?.associateCompany || null;
                if (sellerCompanyId) {
                    const sellerCompany = await AssociateCompanyModel.findById(sellerCompanyId).select("assignedOperator").lean();
                    autoSupplierOperatorId = sellerCompany?.assignedOperator || null;
                }
            } catch (error) {
                autoSupplierOperatorId = null;
            }
            const resolvedSupplierOperatorId = normalizedSupplierOperatorIdInput || autoSupplierOperatorId || null;
            const roleLower = String(req.user?.role || "").toLowerCase();
            const resolvedDealCloserOperatorId = normalizedDealCloserOperatorIdInput
                || ((roleLower === "operator" || roleLower === "team") ? req.user!.id : null);

            // Backend Rate & Commission Lookup
            if (normalizedCatalogItemId) {
                const catalogItem = await CatalogItemModel.findById(normalizedCatalogItemId).populate("baseRateId");
                const baseRate = catalogItem?.baseRateId as any;
                await assertVariantRateEligible(baseRate, { requireLive: false });
                rate = baseRate?.rate || 0;
                adminCommission = baseRate?.commission || 0;
                mediatorCommission = catalogItem?.margin || 0;
            } else if (normalizedVariantRateId) {
                const variantRate = await VariantRateModel.findById(normalizedVariantRateId);
                await assertVariantRateEligible(variantRate, { requireLive: false });
                rate = variantRate!.rate || 0;
                adminCommission = variantRate!.commission || 0;
                mediatorCommission = 0;
                sourceListingWasPast = variantRate!.isLive !== true;
                sourceProductVariantId = variantRate!.productVariant || null;
            }

            const isImport = String(req.body?.sourceType || "").toUpperCase() === "IMPORT" || Boolean(req.body?.importListingId);
            if (roleLower === "associate") {
                const buyer: any = await AssociateModel.findById(normalizedBuyerAssociateId).select("associateCompany").lean();
                if (buyer?.associateCompany) {
                    const companyAssociates = await AssociateModel.find({ associateCompany: buyer.associateCompany, isDeleted: { $ne: true } }).distinct("_id");
                    const activeDealCount = await InquiryModel.countDocuments({ buyerAssociateId: { $in: companyAssociates }, status: { $nin: ["COMPLETED", "CANCELLED", "REJECTED"] } });
                    await assertTradeEntitlement(String(buyer.associateCompany), "trading.concurrent_deal_limit", { currentCount: activeDealCount });
                }
            }
            // Create inquiry
            const inquiry = await InquiryModel.create({
                productId: normalizedProductId,
                quantity,
                specifications,
                packagingSpecifications,
                buyerAssociateId: normalizedBuyerAssociateId,
                sellerAssociateId: normalizedSellerAssociateId,
                mediatorAssociateId: normalizedMediatorAssociateId,
                supplierOperatorId: resolvedSupplierOperatorId,
                dealCloserOperatorId: resolvedDealCloserOperatorId,
                handlerOperatorId: roleLower === "admin" ? (normalizedHandlerOperatorIdInput || null) : null,
                variantRateId: normalizedVariantRateId,
                catalogItemId: normalizedCatalogItemId,
                preferredIncoterm: normalizedPreferredIncoterm,
                paymentTermId: normalizedPaymentTermId,
                supplierCommitUntil,
                rate,
                adminCommission,
                mediatorCommission,
                sourceListingWasPast,
                pricingConfirmationRequired: sourceListingWasPast,
                historicalListedPrice: sourceListingWasPast ? Number(rate || 0) + Number(adminCommission || 0) : null,
                sourceProductVariantId,
                notes,
                status: InquiryStatus.NEW,
                loiSubmittedAt: isImport || sourceListingWasPast ? null : new Date(),
                workflowStage: isImport || sourceListingWasPast ? "QUOTATION_REVISION" : "LOI_ACCEPTED_QTY_CONFIRMED",
                createdBy: req.user!.id
            });
            const initialContributor = this.tradeInputContributor(req, inquiry);
            if (String(specifications || "").trim()) {
                this.setTradeInputAttribution(inquiry, "specifications", initialContributor);
            }
            if (String(packagingSpecifications || "").trim()) {
                this.setTradeInputAttribution(inquiry, "packagingSpecifications", initialContributor);
            }
            if (String(specifications || "").trim() || String(packagingSpecifications || "").trim()) {
                await inquiry.save();
            }
            if (roleLower === "associate") {
                await AssociateReferralService.activateForAssociate(req.user!.id, "INQUIRY_CREATED", inquiry._id);
                const creator: any = await AssociateModel.findById(req.user!.id).select("associateCompany").lean();
                if (creator?.associateCompany) await calculateTradeScore(String(creator.associateCompany), "INQUIRY_CREATED");
            }

            // Log creation event
            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.CREATED,
                req.user!.id,
                { metadata: { status: InquiryStatus.NEW } }
            );

            // Populate relations
            await inquiry.populate([
                { path: "productId", select: "name description" },
                {
                    path: "variantRateId",
                    select: "productVariant rate commission",
                    populate: {
                        path: "productVariant",
                        select: "name product",
                        populate: { path: "product", select: "name" }
                    }
                },
                {
                    path: "catalogItemId",
                    select: "productVariantId baseRateId finalPrice margin",
                    populate: [
                        {
                            path: "productVariantId",
                            select: "name product",
                            populate: { path: "product", select: "name" }
                        },
                        {
                            path: "baseRateId",
                            select: "rate commission"
                        }
                    ]
                },
                {
                    path: "buyerAssociateId",
                    select: "name email phone associateCompany",
                    populate: { path: "associateCompany", select: "name" }
                },
                {
                    path: "sellerAssociateId",
                    select: "name email phone associateCompany",
                    populate: { path: "associateCompany", select: "name" }
                },
                {
                    path: "mediatorAssociateId",
                    select: "name email phone associateCompany",
                    populate: { path: "associateCompany", select: "name" }
                },
                { path: "supplierOperatorId", select: "name email phone" },
                { path: "dealCloserOperatorId", select: "name email phone" },
                { path: "handlerOperatorId", select: "name email phone" },
                { path: "pendingHandlerOperatorId", select: "name email phone" }
            ]);

            await this.notifySellerTeamOfNewInquiry(inquiry, req.user!.id);

            res.status(201).json({
                success: true,
                data: inquiry
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Seller commits the inquiry until a specific date (price/stock commitment)
     * PATCH /api/v1/web/inquiries/:id/commit
     */
    async commitUntil(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const { commitUntil } = req.body;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid inquiry ID"
                });
            }

            if (!commitUntil) {
                return res.status(400).json({
                    success: false,
                    message: "commitUntil is required"
                });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);

            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied"
                });
            }

            // Only seller associate, supplier-side operator, or admin can commit
            const isAdmin = req.user!.role === UserRole.ADMIN;
            const canOperatorCommit = this.canOperatorAct(req, inquiry as any, "supplier");

            let isSeller = false;
            if (req.user!.role === UserRole.ASSOCIATE && context.associateId) {
                const role = getAssociateRole(inquiry as any, context.associateId);
                isSeller = role === "seller";
            }

            if (!isAdmin && !canOperatorCommit && !isSeller) {
                return res.status(403).json({
                    success: false,
                    message: "Only the supplier, supplier-side operator, or admin can commit this inquiry"
                });
            }

            const previousValue = inquiry.supplierCommitUntil
                ? inquiry.supplierCommitUntil.toISOString()
                : null;

            inquiry.supplierCommitUntil = new Date(commitUntil);
            await inquiry.save();

            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.UPDATED,
                req.user!.id,
                {
                    previousValue,
                    newValue: inquiry.supplierCommitUntil.toISOString(),
                    metadata: { field: "supplierCommitUntil" }
                }
            );

            res.json({
                success: true,
                data: inquiry,
                message: "Inquiry committed until date updated"
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Seller accepts the inquiry
     * PATCH /api/v1/web/inquiries/:id/seller-accept
     */
    async sellerAccept(req: Request, res: Response, next: NextFunction) {
        return this.sellerAcceptAtomic(req, res, next);
        /* Legacy implementation retained temporarily below for a low-risk rollout; unreachable by design.
        try {
            const { id } = req.params;
            const { inventoryId } = req.body || {};

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid inquiry ID"
                });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);

            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied"
                });
            }

            let isSeller = false;
            if (req.user!.role === UserRole.ASSOCIATE && context.associateId) {
                const role = getAssociateRole(inquiry as any, context.associateId);
                isSeller = role === "seller";
            }

            const isAdmin = req.user!.role === UserRole.ADMIN;
            const canSupplierOperatorAccept = this.canOperatorAct(req, inquiry as any, "supplier");

            if (!isSeller && !isAdmin && !canSupplierOperatorAccept) {
                return res.status(403).json({
                    success: false,
                    message: "Only the supplier, supplier-side operator, or admin can accept this inquiry"
                });
            }

            if (inquiry.sellerAcceptedAt) {
                return res.json({
                    success: true,
                    data: inquiry,
                    message: "Inquiry already accepted by supplier"
                });
            }

            if (!inventoryId || !Types.ObjectId.isValid(String(inventoryId))) {
                return res.status(400).json({
                    success: false,
                    message: "Inventory selection is required for supplier acceptance."
                });
            }

            const inventory = await InventoryModel.findById(inventoryId).lean();
            if (!inventory || (inventory as any).isDeleted) {
                return res.status(404).json({
                    success: false,
                    message: "Selected inventory not found."
                });
            }

            const sellerAssociate = await AssociateModel.findById(inquiry.sellerAssociateId)
                .select("_id associateCompany")
                .lean();
            const sellerCompanyId = (sellerAssociate as any)?.associateCompany;
            if (!sellerCompanyId) {
                return res.status(400).json({
                    success: false,
                    message: "Supplier company is missing for this inquiry."
                });
            }

            if (String(sellerCompanyId) !== String((inventory as any).associateCompany || "")) {
                return res.status(400).json({
                    success: false,
                    message: "Selected inventory does not belong to the supplier company."
                });
            }

            const variantRateId = inquiry.variantRateId;
            const variantRate = variantRateId
                ? await VariantRateModel.findById(variantRateId).select("productVariant").lean()
                : null;
            const productVariantId = variantRate?.productVariant;
            if (!productVariantId) {
                return res.status(400).json({
                    success: false,
                    message: "Product variant is required to reserve inventory."
                });
            }

            const qty = Number((inquiry as any)?.quantity || 0);
            if (!qty || Number.isNaN(qty) || qty <= 0) {
                return res.status(400).json({
                    success: false,
                    message: "Inquiry quantity must be greater than 0 to reserve inventory."
                });
            }

            const reservedAgg = await InventoryReservationModel.aggregate([
                { $match: { inventoryId: inventory._id, status: "RESERVED", isDeleted: { $ne: true } } },
                { $group: { _id: "$inventoryId", qty: { $sum: "$quantity" } } }
            ]);
            const reservedQty = reservedAgg?.[0]?.qty || 0;
            const availableQty = Math.max(0, Number((inventory as any).quantity || 0) - reservedQty);
            if (qty > availableQty) {
                return res.status(400).json({
                    success: false,
                    message: `Only ${availableQty} MT is available in the selected inventory.`
                });
            }

            inquiry.sellerAcceptedAt = new Date();
            (inquiry as any).supplierQtyConfirmedAt = new Date();
            const currentStage = String((inquiry as any).workflowStage || "").trim().toUpperCase();
            if (!currentStage || currentStage === "ENQUIRY_CREATED" || currentStage === "LOI_ACCEPTED_QTY_CONFIRMED") {
                (inquiry as any).workflowStage = "QUOTATION_REVISION";
            }
            await inquiry.save();
            if (String(req.user?.role || "").toLowerCase() === "associate") {
                await AssociateReferralService.activateForAssociate(req.user!.id, "INQUIRY_TAKEN", inquiry._id);
            }

            const reservation = await InventoryReservationModel.create({
                inventoryId: inventory._id,
                enquiryId: inquiry._id,
                productVariant: productVariantId,
                associateCompany: sellerCompanyId,
                quantity: qty,
                status: "RESERVED",
                reservedAt: new Date(),
            });

            try {
                await this.tradeDocController.autoCreateQuotationForInquiry(
                    inquiry._id,
                    reservation?._id || null
                );
            } catch {
                // Do not block seller acceptance if document creation fails.
            }

            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.UPDATED,
                req.user!.id,
                {
                    metadata: { action: "SELLER_ACCEPTED" }
                }
            );

            await this.notifyInquiryParticipants({
                inquiry,
                actorId: req.user!.id,
                type: NotificationTypes.INQUIRY_SUPPLIER_ACCEPTED,
                title: "Supplier accepted inquiry",
                message: "Supplier has accepted the inquiry. Move to next confirmation steps.",
                payload: { action: "SELLER_ACCEPTED" },
                priority: "high",
            });

            res.json({
                success: true,
                data: inquiry,
                message: "Inquiry accepted by supplier"
            });
        } catch (error: any) {
            next(error);
        } */
    }

    /**
     * Buyer confirms everything is good to go
     * PATCH /api/v1/web/inquiries/:id/buyer-confirm
     */
    async buyerConfirm(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid inquiry ID"
                });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);

            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied"
                });
            }

            let isBuyer = false;
            if (req.user!.role === UserRole.ASSOCIATE && context.associateId) {
                const role = getAssociateRole(inquiry as any, context.associateId);
                isBuyer = role === "buyer";
            }

            const isAdmin = req.user!.role === UserRole.ADMIN;
            const canBuyerOperatorConfirm = this.canOperatorAct(req, inquiry as any, "buyer");

            if (!isBuyer && !isAdmin && !canBuyerOperatorConfirm) {
                return res.status(403).json({
                    success: false,
                    message: "Only the buyer, buyer-side operator, or admin can confirm this inquiry"
                });
            }

            if (inquiry.buyerConfirmedAt) {
                return res.json({
                    success: true,
                    data: inquiry,
                    message: "Inquiry already confirmed by buyer"
                });
            }

            inquiry.buyerConfirmedAt = new Date();
            await inquiry.save();
            if (String(req.user?.role || "").toLowerCase() === "associate") {
                await AssociateReferralService.activateForAssociate(req.user!.id, "INQUIRY_TAKEN", inquiry._id);
            }

            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.UPDATED,
                req.user!.id,
                {
                    metadata: { action: "BUYER_CONFIRMED" }
                }
            );

            res.json({
                success: true,
                data: inquiry,
                message: "Inquiry confirmed by buyer"
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Buyer requests clarification on quotation
     * PATCH /api/v1/web/inquiries/:id/request-clarification
     */
    async requestClarification(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid inquiry ID"
                });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);

            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied"
                });
            }

            let isBuyer = false;
            if (req.user!.role === UserRole.ASSOCIATE && context.associateId) {
                const role = getAssociateRole(inquiry as any, context.associateId);
                isBuyer = role === "buyer";
            }

            const isAdmin = req.user!.role === UserRole.ADMIN;
            const canBuyerOperatorRequest = this.canOperatorAct(req, inquiry as any, "buyer");

            if (!isBuyer && !isAdmin && !canBuyerOperatorRequest) {
                return res.status(403).json({
                    success: false,
                    message: "Only the buyer, buyer-side operator, or admin can request clarification"
                });
            }

            const reasonsRaw = Array.isArray(req.body?.reasons) ? req.body.reasons : [];
            const reasons = reasonsRaw
                .map((value: any) => String(value || "").trim().toUpperCase())
                .filter((value: string) => ["RATE", "PAYMENT_TERMS", "DELIVERY_TIMELINE"].includes(value));
            if (reasons.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "At least one clarification reason is required"
                });
            }
            const communicatedConfirmed = Boolean(req.body?.communicatedConfirmed);
            if (!communicatedConfirmed) {
                return res.status(400).json({
                    success: false,
                    message: "Please confirm clarification has been communicated"
                });
            }
            let clarificationRate: number | null = null;
            if (reasons.includes("RATE")) {
                const rateValue = Number(req.body?.clarificationRate);
                if (!rateValue || Number.isNaN(rateValue)) {
                    return res.status(400).json({
                        success: false,
                        message: "Clarification rate is required"
                    });
                }
                clarificationRate = rateValue;
            }

            (inquiry as any).buyerClarificationRequestedAt = new Date();
            (inquiry as any).clarificationReasons = reasons;
            (inquiry as any).clarificationRate = clarificationRate;
            (inquiry as any).clarificationPaymentTerms = reasons.includes("PAYMENT_TERMS");
            (inquiry as any).clarificationDeliveryTimeline = reasons.includes("DELIVERY_TIMELINE");
            (inquiry as any).clarificationCommunicatedAt = new Date();
            inquiry.buyerConfirmedAt = null;
            (inquiry as any).workflowStage = "QUOTATION_REVISION";
            await inquiry.save();

            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.UPDATED,
                req.user!.id,
                {
                    metadata: { action: "CLARIFICATION_REQUESTED" }
                }
            );

            await this.notifyInquiryParticipants({
                inquiry,
                actorId: req.user!.id,
                type: NotificationTypes.INQUIRY_STATUS_CHANGED,
                title: "Buyer requested clarification",
                message: "Buyer requested clarification. Quotation needs revision.",
                payload: { action: "CLARIFICATION_REQUESTED" },
                priority: "high",
            });

            res.json({
                success: true,
                data: inquiry,
                message: "Clarification requested"
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Apply workflow action
     * PATCH /api/v1/web/inquiries/:id/actions
     */
    async applyAction(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const actionKey = String(req.body?.actionKey || "").trim().toUpperCase();
            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }
            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }
            const context: InquiryAccessContext = this.buildAccessContext(req);
            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({ success: false, message: "Access denied" });
            }
            if (actionKey === "CONVERT_TO_ORDER") {
                const companyNames = await this.companyDisclosureNames(context.associateCompanyId);
                const violation = this.disclosureViolation(req.body?.notes, companyNames);
                if (violation) return res.status(400).json({ success: false, message: violation.message });
            }

            if (this.isOperatorUser(req)) {
                const actionPerspectiveMap: Record<string, "buyer" | "supplier" | "any"> = {
                    LOI_SUBMITTED: "buyer",
                    SUPPLIER_QTY_CONFIRMED: "supplier",
                    REVISION_REQUESTED: "buyer",
                    REVISION_SKIPPED: "buyer",
                    REVISION_CONFIRMED: "buyer",
                    QUOTATION_CREATED: "any",
                    QUOTATION_ACCEPTED: "buyer",
                    RETURN_TO_REVISION: "buyer",
                    RESPONSIBILITIES_FINALIZED: "any",
                    PROFORMA_CREATED: "any",
                    OTHER_DOCS_UPLOADED: "any",
                    OTHER_DOCS_SKIPPED: "any",
                    PO_UPLOADED: "buyer",
                    PO_SKIPPED: "buyer",
                    CONVERT_TO_ORDER: "any",
                };
                const requiredPerspective = actionPerspectiveMap[actionKey];
                if (!requiredPerspective || !this.canOperatorAct(req, inquiry as any, requiredPerspective)) {
                    return res.status(403).json({
                        success: false,
                        message: "This action is not allowed for your operator assignment on this inquiry."
                    });
                }
            } else if (["REVISION_REQUESTED", "REVISION_SKIPPED", "REVISION_CONFIRMED", "RETURN_TO_REVISION"].includes(actionKey)) {
                const isAdmin = req.user?.role === UserRole.ADMIN;
                const associateRole = context.associateId ? getAssociateRole(inquiry as any, context.associateId) : null;
                if (!isAdmin && associateRole !== "buyer") {
                    return res.status(403).json({ success: false, message: "Only the buyer or a buyer-side operator can perform this revision action." });
                }
            }
            const now = new Date();
            const reasons = Array.isArray(req.body?.reasons) ? req.body.reasons.map((r: any) => String(r).toUpperCase()) : [];

            switch (actionKey) {
                case "LOI_SUBMITTED":
                    (inquiry as any).loiSubmittedAt = now;
                    (inquiry as any).workflowStage = "LOI_ACCEPTED_QTY_CONFIRMED";
                    await this.tradeDocController.autoCreateLoiForInquiry(new Types.ObjectId(String(inquiry._id)));
                    break;
                case "SUPPLIER_QTY_CONFIRMED":
                    (inquiry as any).supplierQtyConfirmedAt = now;
                    (inquiry as any).sellerAcceptedAt = now;
                    (inquiry as any).workflowStage = "QUOTATION_REVISION";
                    break;
                case "REVISION_REQUESTED": {
                    if (!reasons.length) {
                        return res.status(400).json({ success: false, message: "At least one revision reason is required." });
                    }
                    const communicatedConfirmed = Boolean(req.body?.communicatedConfirmed);
                    if (!communicatedConfirmed) {
                        return res.status(400).json({ success: false, message: "Please confirm that the revision request was communicated." });
                    }
                    const wantsRate = reasons.includes("RATE");
                    const parsedRate = wantsRate ? Number(req.body?.revisionRate) : null;
                    if (wantsRate && (!parsedRate || Number.isNaN(parsedRate))) {
                        return res.status(400).json({ success: false, message: "Revision rate is required when Rate is selected." });
                    }
                    const wantsDelivery = reasons.includes("DELIVERY_TIMELINE");
                    const wantsPaymentTerms = reasons.includes("PAYMENT_TERMS");
                    const deliveryMode = String(req.body?.deliveryMode || "").trim().toUpperCase();
                    const deliveryDate = req.body?.deliveryDate ? new Date(req.body.deliveryDate) : null;
                    const revisionPaymentTermIdRaw = String(req.body?.revisionPaymentTermId || "").trim();
                    let revisionPaymentTermId: Types.ObjectId | null = null;
                    if (wantsPaymentTerms) {
                        if (!Types.ObjectId.isValid(revisionPaymentTermIdRaw)) {
                            return res.status(400).json({ success: false, message: "Valid payment term is required when Payment Terms is selected." });
                        }
                        const paymentTermExists = await PaymentTermModel.exists({ _id: revisionPaymentTermIdRaw, isActive: { $ne: false } });
                        if (!paymentTermExists) {
                            return res.status(400).json({ success: false, message: "Selected payment term was not found." });
                        }
                        revisionPaymentTermId = new Types.ObjectId(revisionPaymentTermIdRaw);
                    }
                    if (wantsDelivery) {
                        if (!["DELIVER_TO_LOCATION", "PRODUCT_READY"].includes(deliveryMode)) {
                            return res.status(400).json({ success: false, message: "Delivery mode is required when Delivery Timeline is selected." });
                        }
                        if (!deliveryDate || Number.isNaN(deliveryDate.getTime())) {
                            return res.status(400).json({ success: false, message: "Delivery date is required when Delivery Timeline is selected." });
                        }
                    }
                    const revisionItems = reasons.map((key: string) => ({
                        key,
                        buyerRequested: true,
                        buyerRate: key === "RATE" ? parsedRate : null,
                        buyerPaymentTermId: key === "PAYMENT_TERMS" ? revisionPaymentTermId : null,
                        buyerDeliveryMode: key === "DELIVERY_TIMELINE" ? deliveryMode || null : null,
                        buyerDeliveryDate: key === "DELIVERY_TIMELINE" ? deliveryDate : null,
                        supplierAcknowledged: false,
                        supplierReplyStatus: null,
                        supplierCounterRate: null,
                        supplierCounterPaymentTermId: null,
                        supplierCounterDeliveryMode: null,
                        supplierCounterDeliveryDate: null,
                        repliedAt: null,
                    }));
                    const rounds = Array.isArray((inquiry as any).revisionRounds)
                        ? [...(inquiry as any).revisionRounds]
                        : [];
                    const openRoundIndex = rounds.findIndex((round: any) => String(round?.status || "").toUpperCase() === "OPEN");
                    if (openRoundIndex >= 0) {
                        return res.status(409).json({ success: false, message: "Finish the current revision round before starting another one." });
                    }
                    const roundId = new Types.ObjectId().toString();
                    rounds.push({
                        roundId,
                        status: "OPEN",
                        items: revisionItems,
                        buyerRequestedAt: now,
                        buyerConfirmedAt: null,
                        closedAt: null,
                    });
                    (inquiry as any).revisionRounds = rounds;
                    (inquiry as any).revisionRequestedAt = now;
                    (inquiry as any).revisionReasons = reasons;
                    (inquiry as any).revisionRate = wantsRate ? parsedRate : null;
                    (inquiry as any).revisionPaymentTerms = reasons.includes("PAYMENT_TERMS");
                    (inquiry as any).revisionDeliveryTimeline = reasons.includes("DELIVERY_TIMELINE");
                    (inquiry as any).revisionCommunicatedAt = now;
                    (inquiry as any).revisionThread = {
                        items: revisionItems,
                        buyerRequestedAt: now,
                        buyerConfirmedAt: null,
                    };
                    (inquiry as any).buyerConfirmedAt = null;
                    (inquiry as any).workflowStage = "QUOTATION_REVISION";
                    break;
                }
                case "REVISION_SKIPPED": {
                    const rounds = Array.isArray((inquiry as any).revisionRounds)
                        ? [...(inquiry as any).revisionRounds]
                        : [];
                    const openRoundIndex = rounds.findIndex((round: any) => String(round?.status || "").toUpperCase() === "OPEN");
                    const openRound = openRoundIndex >= 0 ? rounds[openRoundIndex] : null;
                    const openItems = Array.isArray(openRound?.items) ? openRound.items : [];
                    const hasSupplierResponse = openItems.some(hasSupplierRevisionDecision);
                    if (hasSupplierResponse) {
                        return res.status(409).json({ success: false, message: "A supplier response has already been submitted. Authorize the revision instead of skipping it." });
                    }
                    if (openRoundIndex >= 0) {
                        rounds[openRoundIndex] = { ...openRound, status: "SKIPPED", closedAt: now };
                    } else {
                        rounds.push({
                            roundId: new Types.ObjectId().toString(),
                            status: "SKIPPED",
                            items: [],
                            buyerRequestedAt: now,
                            buyerConfirmedAt: null,
                            closedAt: now,
                        });
                    }
                    (inquiry as any).revisionRounds = rounds;
                    (inquiry as any).revisionThread = {
                        items: openItems,
                        buyerRequestedAt: openRound?.buyerRequestedAt || now,
                        buyerConfirmedAt: null,
                    };
                    (inquiry as any).workflowStage = "QUOTATION_CREATED";
                    break;
                }
                case "REVISION_CONFIRMED": {
                    const rounds = Array.isArray((inquiry as any).revisionRounds)
                        ? [...(inquiry as any).revisionRounds]
                        : [];
                    const openRoundIndex = rounds.findIndex((round: any) => String(round?.status || "").toUpperCase() === "OPEN");
                    const currentRound = openRoundIndex >= 0 ? rounds[openRoundIndex] : null;
                    const items = Array.isArray(currentRound?.items) ? currentRound.items : [];
                    if (!items.length) {
                        return res.status(409).json({ success: false, message: "There is no open revision round to authorize." });
                    }
                    const normalizedItems = normalizeSupplierRevisionDecisions(items);
                    const allAcknowledged = allSupplierRevisionDecisionsSubmitted(normalizedItems);
                    if (!allAcknowledged) {
                        return res.status(400).json({ success: false, message: "Supplier decisions are required for all revision items before authorization." });
                    }
                    if (openRoundIndex >= 0) {
                        rounds[openRoundIndex] = {
                            ...rounds[openRoundIndex],
                            status: "CONFIRMED",
                            items: normalizedItems,
                            buyerConfirmedAt: now,
                            closedAt: now,
                        };
                        (inquiry as any).revisionRounds = rounds;
                    }
                    (inquiry as any).revisionThread = {
                        items: normalizedItems,
                        buyerRequestedAt: currentRound?.buyerRequestedAt || now,
                        buyerConfirmedAt: now,
                    };
                    (inquiry as any).workflowStage = "QUOTATION_CREATED";
                    break;
                }
                case "QUOTATION_CREATED":
                    (inquiry as any).quotationCreatedAt = now;
                    (inquiry as any).revisionRequestedAt = null;
                    (inquiry as any).workflowStage = "QUOTATION_DECISION";
                    break;
                case "QUOTATION_ACCEPTED":
                    (inquiry as any).buyerConfirmedAt = now;
                    (inquiry as any).workflowStage = "RESPONSIBILITIES_FINALIZED";
                    break;
                case "RETURN_TO_REVISION":
                    if (Array.isArray((inquiry as any).revisionRounds) && (inquiry as any).revisionRounds.some((round: any) => String(round?.status || "").toUpperCase() === "OPEN")) {
                        return res.status(409).json({ success: false, message: "An open revision round already exists." });
                    }
                    (inquiry as any).revisionRequestedAt = now;
                    (inquiry as any).buyerConfirmedAt = null;
                    (inquiry as any).workflowStage = "QUOTATION_REVISION";
                    break;
                case "RESPONSIBILITIES_FINALIZED":
                    {
                        const preferredIncotermId = String((inquiry as any).preferredIncoterm || "");
                        const paymentTermId = String((inquiry as any).paymentTermId || "");
                        const [hasValidIncoterm, hasValidPaymentTerm] = await Promise.all([
                            Types.ObjectId.isValid(preferredIncotermId)
                                ? IncotermModel.exists({ _id: preferredIncotermId })
                                : Promise.resolve(null),
                            Types.ObjectId.isValid(paymentTermId)
                                ? PaymentTermModel.exists({ _id: paymentTermId })
                                : Promise.resolve(null),
                        ]);
                        const missingFields = [
                            ...(!hasValidIncoterm ? ["preferredIncoterm"] : []),
                            ...(!hasValidPaymentTerm ? ["paymentTermId"] : []),
                        ];
                        if (missingFields.length) {
                            return res.status(400).json({
                                success: false,
                                code: "RESPONSIBILITY_FINALIZATION_INCOMPLETE",
                                missingFields,
                                message: "Select and save valid Incoterms and payment terms before finalization.",
                            });
                        }
                    }
                    (inquiry as any).responsibilitiesFinalizedAt = now;
                    (inquiry as any).workflowStage = "PROFORMA_ISSUED";
                    break;
                case "PROFORMA_CREATED":
                    (inquiry as any).proformaCreatedAt = now;
                    (inquiry as any).workflowStage = "OTHER_DOCUMENTS";
                    break;
                case "OTHER_DOCS_UPLOADED":
                case "OTHER_DOCS_SKIPPED":
                    (inquiry as any).otherDocsCompletedAt = now;
                    (inquiry as any).workflowStage = "PURCHASE_ORDER_CREATED";
                    break;
                case "PO_UPLOADED":
                case "PO_SKIPPED":
                    (inquiry as any).poSubmittedAt = now;
                    (inquiry as any).workflowStage = "CONVERT_TO_ORDER";
                    break;
                case "CONVERT_TO_ORDER": {
                    if (!inquiry.sellerAcceptedAt || !inquiry.buyerConfirmedAt) {
                        return res.status(400).json({
                            success: false,
                            message: "Supplier acceptance and buyer confirmation are required before order confirmation"
                        });
                    }
                    if (!(inquiry as any).responsibilitiesFinalizedAt) {
                        return res.status(400).json({
                            success: false,
                            message: "Responsibilities must be finalized before order confirmation"
                        });
                    }
                    const responsibilityPlan: any = (inquiry as any).responsibilityPlan || {};
                    const requiredKeys = [
                        "procurementBy",
                        "certificateBy",
                        "transportBy",
                        "shippingBy",
                        "packagingBy",
                        "qualityTestingBy"
                    ];
                    const allowedOwners = new Set(["buyer", "seller", "obaol"]);
                    const isPlanComplete = requiredKeys.every((k) => allowedOwners.has(String(responsibilityPlan?.[k] || "")));
                    if (!isPlanComplete) {
                        return res.status(400).json({
                            success: false,
                            message: "Responsibilities must be finalized before order confirmation"
                        });
                    }
                    if (!(inquiry as any).order) {
                        const executionTasks = Array.isArray((inquiry as any).executionInquiries)
                            ? (inquiry as any).executionInquiries
                            : [];
                        const inlandTransportInstances = executionTasks
                            .filter((task: any) => String(task?.type || "").toUpperCase() === "TRANSPORTATION")
                            .map((task: any, index: number) => ({
                                type: "INLAND_TRANSPORTATION",
                                instanceKey: String(task?._id || `SEGMENT_${index + 1}`),
                                label: String(task?.details?.segmentLabel || task?.title || "").trim() || `Inland Transportation ${index + 1}`,
                            }));
                        const paymentTermId = (inquiry as any).paymentTermId ? new Types.ObjectId(String((inquiry as any).paymentTermId)) : null;
                        if (!paymentTermId) return res.status(400).json({ success: false, message: "Payment terms must be agreed before conversion" });
                        if (!(inquiry as any)?.executionContext?.tradeType) return res.status(400).json({ success: false, message: "Execution context must be finalized before conversion" });
                        const incotermId = (inquiry as any).preferredIncoterm
                            ? new Types.ObjectId(String((inquiry as any).preferredIncoterm))
                            : null;
                        const tradeType = String((inquiry as any)?.executionContext?.tradeType || "DOMESTIC").toUpperCase();
                        const dealSnapshot = await buildDealSnapshot(inquiry._id, "CONVERSION");
                        const paymentPlan = await buildPaymentPlanFromTermId(paymentTermId, tradeType, dealSnapshot?.commercial);
                        const paymentPlanError = validatePaymentPlan(paymentPlan);
                        if (paymentPlanError) return res.status(400).json({ success: false, message: paymentPlanError });
                        const createdOrder = await OrderModel.create({
                            enquiry: inquiry._id,
                            participantCompanyIds: await AssociateReferralService.getParticipantCompanyIds(inquiry),
                            responsibilities: responsibilityPlan,
                            paymentTermId,
                            incotermId,
                            paymentPlan,
                            dealSnapshot,
                            subflowInstances: inlandTransportInstances,
                            supplierOperatorId: (inquiry as any).supplierOperatorId || null,
                            dealCloserOperatorId: (inquiry as any).dealCloserOperatorId || null,
                            handlerOperatorId: (inquiry as any).handlerOperatorId || null,
                        });
                        await InventoryReservationModel.updateMany(
                            { enquiryId: inquiry._id, status: "RESERVED", isDeleted: { $ne: true } },
                            { $set: { orderId: createdOrder._id } }
                        );
                        await TradeDocumentModel.updateMany(
                            { enquiryId: inquiry._id, isDeleted: { $ne: true } },
                            { $set: { orderId: createdOrder._id } }
                        );
                        (inquiry as any).order = createdOrder._id;
                    }
                    (inquiry as any).workflowStage = "CONVERT_TO_ORDER";
                    break;
                }
                default:
                    return res.status(400).json({ success: false, message: "Unknown actionKey." });
            }

            await inquiry.save();
            return res.status(200).json({ success: true, data: inquiry, message: "Action applied." });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Supplier replies to revision checklist
     * PATCH /api/v1/web/inquiries/:id/revision-reply
     */
    async replyToRevision(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }
            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }
            const role = String(req.user?.role || "").toLowerCase();
            if (role !== "admin" && role !== "operator" && role !== "team" && role !== "associate") {
                return res.status(403).json({ success: false, message: "Not authorized to reply to revisions" });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);
            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({ success: false, message: "Access denied" });
            }

            const isAdmin = req.user?.role === UserRole.ADMIN || role === "admin";
            const isSupplierSideOperator = this.canOperatorAct(req, inquiry as any, "supplier");
            let isSeller = false;
            if (req.user?.role === UserRole.ASSOCIATE && context.associateId) {
                const associationRole = getAssociateRole(inquiry as any, context.associateId);
                isSeller = associationRole === "seller";
            }
            const isSupplier = String((inquiry as any)?.sellerAssociateId || "") === String(req.user?.id || "");

            if (!isAdmin && !isSupplierSideOperator && !isSeller && !isSupplier) {
                return res.status(403).json({ success: false, message: "Only the supplier, supplier-side operator, or admin can reply to revisions." });
            }

            const replies = Array.isArray(req.body?.replies) ? req.body.replies : [];
            if (!replies.length) {
                return res.status(400).json({ success: false, message: "No revision replies provided." });
            }

            const rounds = Array.isArray((inquiry as any).revisionRounds)
                ? [...(inquiry as any).revisionRounds]
                : [];
            const openRoundIndex = rounds.findIndex((round: any) => String(round?.status || "").toUpperCase() === "OPEN");
            const currentRound = openRoundIndex >= 0 ? rounds[openRoundIndex] : null;
            const items = Array.isArray(currentRound?.items) ? currentRound.items : [];
            if (!items.length) {
                return res.status(409).json({ success: false, message: "There is no open revision round to reply to." });
            }
            if (items.some(hasSupplierRevisionDecision)) {
                return res.status(409).json({ success: false, message: "The supplier response for this revision round has already been submitted." });
            }

            const requestedKeys = new Set(items.map((item: any) => String(item?.key || "").toUpperCase()));
            const soleRequestedKey = requestedKeys.size === 1 ? [...requestedKeys][0] : "";
            const replyKeys = replies.map((reply: any) => {
                const key = String(reply?.key || "").toUpperCase();
                return !key && replies.length === 1 ? soleRequestedKey : key;
            });
            if (replyKeys.some((key: string) => !requestedKeys.has(key))) {
                return res.status(400).json({ success: false, message: "A revision reply references an unknown item." });
            }
            if (new Set(replyKeys).size !== replyKeys.length) {
                return res.status(400).json({ success: false, message: "Only one reply is allowed for each revision item." });
            }
            if (replyKeys.length !== requestedKeys.size || [...requestedKeys].some((key) => !replyKeys.includes(key))) {
                return res.status(400).json({ success: false, message: "Choose accept or provide a valid counter for every revision item before submitting." });
            }

            for (const rawReply of replies) {
                const replyKey = String(rawReply?.key || "").toUpperCase();
                const explicitDecision = String(rawReply?.decision || "").toUpperCase();
                if (explicitDecision && !["ACCEPTED", "COUNTERED"].includes(explicitDecision)) {
                    return res.status(400).json({ success: false, message: `Invalid response decision for ${replyKey}.` });
                }
                const hasPaymentCounterField =
                    rawReply?.counterPaymentTermId !== undefined &&
                    rawReply?.counterPaymentTermId !== null &&
                    String(rawReply?.counterPaymentTermId).trim() !== "";
                if (replyKey === "PAYMENT_TERMS" && hasPaymentCounterField) {
                    const paymentId = String(rawReply?.counterPaymentTermId || "").trim();
                    if (!Types.ObjectId.isValid(paymentId)) {
                        return res.status(400).json({ success: false, message: "Valid counter payment term is required for payment-term counter." });
                    }
                    const exists = await PaymentTermModel.exists({ _id: paymentId, isActive: { $ne: false } });
                    if (!exists) {
                        return res.status(400).json({ success: false, message: "Counter payment term not found." });
                    }
                }

                const hasCounterDeliveryMode =
                    rawReply?.counterDeliveryMode !== undefined &&
                    rawReply?.counterDeliveryMode !== null &&
                    String(rawReply?.counterDeliveryMode).trim() !== "";
                const hasCounterDeliveryDate =
                    rawReply?.counterDeliveryDate !== undefined &&
                    rawReply?.counterDeliveryDate !== null &&
                    String(rawReply?.counterDeliveryDate).trim() !== "";
                if (replyKey === "DELIVERY_TIMELINE" && (hasCounterDeliveryMode || hasCounterDeliveryDate)) {
                    const mode = String(rawReply?.counterDeliveryMode || "").trim().toUpperCase();
                    const parsedDate = new Date(rawReply?.counterDeliveryDate);
                    if (!hasCounterDeliveryMode || !["DELIVER_TO_LOCATION", "PRODUCT_READY"].includes(mode)) {
                        return res.status(400).json({ success: false, message: "Valid counter delivery mode is required for timeline counter." });
                    }
                    if (!hasCounterDeliveryDate || Number.isNaN(parsedDate.getTime())) {
                        return res.status(400).json({ success: false, message: "Valid counter delivery date is required for timeline counter." });
                    }
                }
                if (explicitDecision === "COUNTERED") {
                    const hasRateCounter = rawReply?.counterRate !== undefined && rawReply?.counterRate !== null && String(rawReply.counterRate).trim() !== "";
                    if (replyKey === "RATE" && (!hasRateCounter || !Number.isFinite(Number(rawReply.counterRate)) || Number(rawReply.counterRate) <= 0)) {
                        return res.status(400).json({ success: false, message: "Counter rate must be a positive number." });
                    }
                    if (replyKey === "PAYMENT_TERMS" && !hasPaymentCounterField) {
                        return res.status(400).json({ success: false, message: "Valid counter payment term is required for payment-term counter." });
                    }
                    if (replyKey === "DELIVERY_TIMELINE" && (!hasCounterDeliveryMode || !hasCounterDeliveryDate)) {
                        return res.status(400).json({ success: false, message: "Valid counter delivery mode and date are required for timeline counter." });
                    }
                }
            }

            const now = new Date();
            const updatedItems = items.map((item: any) => {
                const normalizedKey = String(item?.key || "").toUpperCase();
                let reply = replies.find((r: any) => String(r?.key || "").toUpperCase() === normalizedKey);
                if (!reply && replies.length === 1 && items.length === 1) {
                    reply = replies[0];
                }
                if (!reply) return item;
                const explicitDecision = String(reply?.decision || "").toUpperCase();
                const isExplicitAccept = explicitDecision === "ACCEPTED";
                const isExplicitCounter = explicitDecision === "COUNTERED";
                const hasAck = typeof reply?.acknowledged !== "undefined";
                const hasRateCounter = !isExplicitAccept && reply?.counterRate !== undefined && reply?.counterRate !== null && String(reply?.counterRate).trim() !== "";
                const hasPaymentCounter = !isExplicitAccept && reply?.counterPaymentTermId !== undefined && reply?.counterPaymentTermId !== null && String(reply?.counterPaymentTermId).trim() !== "";
                const hasTimelineCounter =
                    !isExplicitAccept &&
                    reply?.counterDeliveryMode !== undefined &&
                    reply?.counterDeliveryMode !== null &&
                    String(reply?.counterDeliveryMode).trim() !== "" &&
                    reply?.counterDeliveryDate !== undefined &&
                    reply?.counterDeliveryDate !== null &&
                    String(reply?.counterDeliveryDate).trim() !== "";
                let acknowledged = explicitDecision ? true : hasAck ? Boolean(reply?.acknowledged) : Boolean(item?.supplierAcknowledged);
                if (hasRateCounter || hasPaymentCounter || hasTimelineCounter) acknowledged = true;
                const counterRate = hasRateCounter ? Number(reply.counterRate) : item?.supplierCounterRate ?? null;
                const counterPaymentTermIdRaw = hasPaymentCounter ? String(reply.counterPaymentTermId).trim() : "";
                const counterDeliveryModeRaw = hasTimelineCounter ? String(reply.counterDeliveryMode || "").trim().toUpperCase() : "";
                const counterDeliveryDateRaw = hasTimelineCounter ? new Date(reply.counterDeliveryDate) : null;
                if (normalizedKey === "RATE" && hasRateCounter && (!Number.isFinite(counterRate) || Number(counterRate) <= 0)) {
                    throw new Error("Counter rate must be a positive number.");
                }
                if (normalizedKey === "PAYMENT_TERMS" && hasPaymentCounter) {
                    if (!Types.ObjectId.isValid(counterPaymentTermIdRaw)) {
                        throw new Error("Valid counter payment term is required for payment-term counter.");
                    }
                }
                if (normalizedKey === "DELIVERY_TIMELINE" && hasTimelineCounter) {
                    if (!["DELIVER_TO_LOCATION", "PRODUCT_READY"].includes(counterDeliveryModeRaw)) {
                        throw new Error("Valid counter delivery mode is required for timeline counter.");
                    }
                    if (!counterDeliveryDateRaw || Number.isNaN(counterDeliveryDateRaw.getTime())) {
                        throw new Error("Valid counter delivery date is required for timeline counter.");
                    }
                }

                const supplierReplyStatus = isExplicitCounter || hasRateCounter || hasPaymentCounter || hasTimelineCounter
                    ? "COUNTERED"
                    : isExplicitAccept || acknowledged
                        ? "ACCEPTED"
                        : item?.supplierReplyStatus ?? null;
                return {
                    ...item,
                    supplierAcknowledged: acknowledged,
                    supplierReplyStatus,
                    supplierCounterRate: normalizedKey === "RATE" ? (isExplicitAccept ? null : counterRate) : item?.supplierCounterRate ?? null,
                    supplierCounterPaymentTermId:
                        normalizedKey === "PAYMENT_TERMS" && hasPaymentCounter
                            ? new Types.ObjectId(counterPaymentTermIdRaw)
                            : normalizedKey === "PAYMENT_TERMS" && isExplicitAccept ? null : item?.supplierCounterPaymentTermId ?? null,
                    supplierCounterDeliveryMode:
                        normalizedKey === "DELIVERY_TIMELINE" && hasTimelineCounter
                            ? counterDeliveryModeRaw
                            : normalizedKey === "DELIVERY_TIMELINE" && isExplicitAccept ? null : item?.supplierCounterDeliveryMode ?? null,
                    supplierCounterDeliveryDate:
                        normalizedKey === "DELIVERY_TIMELINE" && hasTimelineCounter
                            ? counterDeliveryDateRaw
                            : normalizedKey === "DELIVERY_TIMELINE" && isExplicitAccept ? null : item?.supplierCounterDeliveryDate ?? null,
                    repliedAt: acknowledged ? now : item?.repliedAt || null,
                };
            });

            if (!allSupplierRevisionDecisionsSubmitted(updatedItems)) {
                return res.status(400).json({ success: false, message: "Choose accept or provide a valid counter for every revision item before submitting." });
            }

            if (openRoundIndex >= 0) {
                rounds[openRoundIndex] = {
                    ...rounds[openRoundIndex],
                    items: updatedItems,
                };
                (inquiry as any).revisionRounds = rounds;
            }
            (inquiry as any).revisionThread = {
                items: updatedItems,
                buyerRequestedAt: currentRound?.buyerRequestedAt || null,
                buyerConfirmedAt: currentRound?.buyerConfirmedAt || null,
            };
            inquiry.markModified("revisionRounds");
            inquiry.markModified("revisionThread");
            await inquiry.save();

            return res.status(200).json({ success: true, data: inquiry, message: "Revision reply saved." });
        } catch (error: any) {
            const message = String(error?.message || "");
            if (
                message.includes("Valid counter payment term is required") ||
                message.includes("Valid counter delivery mode is required") ||
                message.includes("Valid counter delivery date is required") ||
                message.includes("Counter rate must be a positive number")
            ) {
                return res.status(400).json({ success: false, message });
            }
            next(error);
        }
    }

    /**
     * Finalize responsibilities and generate execution inquiries
     * PATCH /api/v1/web/inquiries/:id/finalize-responsibilities
     */
    async finalizeResponsibilities(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);

            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({ success: false, message: "Access denied" });
            }

            const isAdmin = req.user!.role === UserRole.ADMIN;
            const canOperatorFinalize = this.canOperatorAct(req, inquiry as any, "any");
            let isBuyerOrSeller = false;
            if (req.user!.role === UserRole.ASSOCIATE && context.associateId) {
                const role = getAssociateRole(inquiry as any, context.associateId);
                isBuyerOrSeller = role === "buyer" || role === "seller";
            }
            if (!isAdmin && !isBuyerOrSeller && !canOperatorFinalize) {
                return res.status(403).json({
                    success: false,
                    message: "Only admin, buyer, supplier, or assigned operator can finalize responsibilities"
                });
            }

            if (!inquiry.sellerAcceptedAt || !inquiry.buyerConfirmedAt) {
                return res.status(400).json({
                    success: false,
                    message: "Supplier acceptance and buyer confirmation are required before finalization"
                });
            }

            if ((inquiry as any).responsibilitiesFinalizedAt) {
                return res.json({
                    success: true,
                    data: inquiry,
                    message: "Responsibilities already finalized"
                });
            }

            const missingFields: string[] = [];
            const preferredIncotermId = String((inquiry as any).preferredIncoterm || "");
            const paymentTermId = String((inquiry as any).paymentTermId || "");
            const [hasValidIncoterm, hasValidPaymentTerm] = await Promise.all([
                Types.ObjectId.isValid(preferredIncotermId)
                    ? IncotermModel.exists({ _id: preferredIncotermId })
                    : Promise.resolve(null),
                Types.ObjectId.isValid(paymentTermId)
                    ? PaymentTermModel.exists({ _id: paymentTermId })
                    : Promise.resolve(null),
            ]);
            if (!hasValidIncoterm) missingFields.push("preferredIncoterm");
            if (!hasValidPaymentTerm) missingFields.push("paymentTermId");

            const incomplete = (fields: string[], message: string) => res.status(400).json({
                success: false,
                code: "RESPONSIBILITY_FINALIZATION_INCOMPLETE",
                missingFields: Array.from(new Set(fields)),
                message,
            });

            const planRaw: any = inquiry.responsibilityPlan || {};
            const plan: any = {
                ...planRaw,
                exportCustomsBy: planRaw.exportCustomsBy || planRaw.certificateBy || "obaol",
                cargoInsuranceBy: planRaw.cargoInsuranceBy || planRaw.shippingBy || "obaol",
                importCustomsBy: planRaw.importCustomsBy || "buyer",
                dutiesTaxesBy: planRaw.dutiesTaxesBy || "buyer",
                portHandlingBy: planRaw.portHandlingBy || "buyer",
                destinationInlandTransportBy: planRaw.destinationInlandTransportBy || "buyer",
                destinationInspectionBy: planRaw.destinationInspectionBy || "buyer",
                finalDeliveryConfirmationBy: planRaw.finalDeliveryConfirmationBy || "obaol",
            };

            const bodyContext = req.body?.executionContext || {};
            const packagingSpecifications = String(
                req.body?.packagingSpecifications ?? (inquiry as any)?.packagingSpecifications ?? ""
            ).trim();
            const finalizationCompanyNames = await this.companyDisclosureNames(context.associateCompanyId);
            const finalizationViolation = this.disclosureViolation(packagingSpecifications, finalizationCompanyNames)
                || this.disclosureViolation(bodyContext?.routeNotes, finalizationCompanyNames);
            if (finalizationViolation) {
                return res.status(400).json({ success: false, message: finalizationViolation.message });
            }
            if (!packagingSpecifications) {
                missingFields.push("packagingSpecifications");
            }
            const mergedContext: any = {
                ...(inquiry as any).executionContext,
                ...bodyContext,
            };
            const tradeType = String(mergedContext.tradeType || "DOMESTIC").toUpperCase() === "INTERNATIONAL"
                ? "INTERNATIONAL"
                : "DOMESTIC";
            mergedContext.tradeType = tradeType;
            const isIndiaName = (name: any) => String(name || "").trim().toLowerCase() === "india";
            let isFromIndia = false;
            let isToIndia = false;
            if (tradeType === "INTERNATIONAL") {
                const [originCountryRef, destinationCountryRef] = await Promise.all([
                    mergedContext.originCountry && Types.ObjectId.isValid(String(mergedContext.originCountry))
                        ? CountryModel.findById(mergedContext.originCountry).select("name")
                        : null,
                    mergedContext.destinationCountry && Types.ObjectId.isValid(String(mergedContext.destinationCountry))
                        ? CountryModel.findById(mergedContext.destinationCountry).select("name")
                        : null,
                ]);
                isFromIndia = isIndiaName((originCountryRef as any)?.name) || isIndiaName(mergedContext.originCountryName);
                isToIndia = isIndiaName((destinationCountryRef as any)?.name) || isIndiaName(mergedContext.destinationCountryName);
            }

            const allowedByKey: Record<string, Set<string>> = {
                procurementBy: new Set(["buyer", "seller", "obaol"]),
                qualityTestingBy: new Set(["buyer", "seller", "obaol"]),
                packagingBy: new Set(["buyer", "seller", "obaol"]),
                transportBy: new Set(["buyer", "seller", "obaol"]),
                shippingBy: new Set(["buyer", "seller", "obaol"]),
                cargoInsuranceBy: new Set(["buyer", "seller", "obaol"]),
                exportCustomsBy: new Set(["buyer", "seller", "obaol"]),
                importCustomsBy: new Set(["buyer", "obaol"]),
                dutiesTaxesBy: new Set(["buyer"]),
                portHandlingBy: new Set(["buyer", "obaol"]),
                destinationInlandTransportBy: new Set(["buyer", "obaol"]),
                destinationInspectionBy: new Set(["buyer", "obaol"]),
                finalDeliveryConfirmationBy: new Set(["obaol"]),
            };
            const domesticRequiredKeys = [
                "procurementBy",
                "qualityTestingBy",
                "packagingBy",
                ...((inquiry as any).importDeliveryMode === "PORT_PICKUP" ? [] : ["transportBy"]),
            ];
            const internationalRequiredKeys = [
                "shippingBy",
                ...(isFromIndia ? ["exportCustomsBy"] : []),
                ...(isToIndia
                    ? [
                        "importCustomsBy",
                        "dutiesTaxesBy",
                        "portHandlingBy",
                        ...((inquiry as any).importDeliveryMode === "PORT_PICKUP"
                            ? []
                            : [
                                "destinationInlandTransportBy",
                                "destinationInspectionBy",
                                "finalDeliveryConfirmationBy",
                            ]),
                    ]
                    : []),
            ];
            const requiredPlanKeys = tradeType === "INTERNATIONAL"
                ? [...domesticRequiredKeys, ...internationalRequiredKeys]
                : domesticRequiredKeys;
            for (const key of requiredPlanKeys) {
                const value = String(plan[key] || "");
                if (!allowedByKey[key]?.has(value)) {
                    missingFields.push(`responsibilityPlan.${key}`);
                }
            }

            if (tradeType === "DOMESTIC") {
                if (!mergedContext.originState || !mergedContext.destinationState) {
                    if (!mergedContext.originState) missingFields.push("executionContext.originState");
                    if (!mergedContext.destinationState) missingFields.push("executionContext.destinationState");
                }
                if (!mergedContext.originDistrict || !mergedContext.destinationDistrict) {
                    if (!mergedContext.originDistrict) missingFields.push("executionContext.originDistrict");
                    if (!mergedContext.destinationDistrict) missingFields.push("executionContext.destinationDistrict");
                }
                mergedContext.originCountry = null;
                mergedContext.destinationCountry = null;
                mergedContext.originPort = null;
                mergedContext.destinationPort = null;
            } else {
                if (!mergedContext.originCountry || !mergedContext.destinationCountry) {
                    if (!mergedContext.originCountry) missingFields.push("executionContext.originCountry");
                    if (!mergedContext.destinationCountry) missingFields.push("executionContext.destinationCountry");
                }
                if (!mergedContext.originPort || !mergedContext.destinationPort) {
                    if (!mergedContext.originPort) missingFields.push("executionContext.originPort");
                    if (!mergedContext.destinationPort) missingFields.push("executionContext.destinationPort");
                }
                mergedContext.originState = null;
                mergedContext.destinationState = null;
                mergedContext.originDistrict = null;
                mergedContext.destinationDistrict = null;
            }

            if (missingFields.length) {
                return incomplete(
                    missingFields,
                    "Specify and save all trade terms, logistics, packaging, and responsibility owners before finalizing."
                );
            }

            const [originCountryDoc, destinationCountryDoc, originStateDoc, destinationStateDoc, originDistrictDoc, destinationDistrictDoc, originPortDoc, destinationPortDoc] = await Promise.all([
                mergedContext.originCountry && Types.ObjectId.isValid(String(mergedContext.originCountry))
                    ? CountryModel.findById(mergedContext.originCountry).select("name")
                    : null,
                mergedContext.destinationCountry && Types.ObjectId.isValid(String(mergedContext.destinationCountry))
                    ? CountryModel.findById(mergedContext.destinationCountry).select("name")
                    : null,
                mergedContext.originState && Types.ObjectId.isValid(String(mergedContext.originState))
                    ? StateModel.findById(mergedContext.originState).select("name")
                    : null,
                mergedContext.destinationState && Types.ObjectId.isValid(String(mergedContext.destinationState))
                    ? StateModel.findById(mergedContext.destinationState).select("name")
                    : null,
                mergedContext.originDistrict && Types.ObjectId.isValid(String(mergedContext.originDistrict))
                    ? DistrictModel.findById(mergedContext.originDistrict).select("name")
                    : null,
                mergedContext.destinationDistrict && Types.ObjectId.isValid(String(mergedContext.destinationDistrict))
                    ? DistrictModel.findById(mergedContext.destinationDistrict).select("name")
                    : null,
                mergedContext.originPort && Types.ObjectId.isValid(String(mergedContext.originPort))
                    ? UnLoCodeModel.findById(mergedContext.originPort).select("name loCode")
                    : null,
                mergedContext.destinationPort && Types.ObjectId.isValid(String(mergedContext.destinationPort))
                    ? UnLoCodeModel.findById(mergedContext.destinationPort).select("name loCode")
                    : null,
            ]);

            const originCountryName = originCountryDoc ? String((originCountryDoc as any).name || "") : "";
            const isOriginIndia = originCountryName.trim().toLowerCase() === "india";
            const routeFrom =
                tradeType === "INTERNATIONAL"
                    ? [originPortDoc ? `${(originPortDoc as any).name} (${(originPortDoc as any).loCode})` : null, originCountryDoc ? (originCountryDoc as any).name : null]
                        .filter(Boolean)
                        .join(", ")
                    : [originDistrictDoc ? (originDistrictDoc as any).name : null, originStateDoc ? (originStateDoc as any).name : null]
                        .filter(Boolean)
                        .join(", ");
            const routeTo =
                tradeType === "INTERNATIONAL"
                    ? [destinationPortDoc ? `${(destinationPortDoc as any).name} (${(destinationPortDoc as any).loCode})` : null, destinationCountryDoc ? (destinationCountryDoc as any).name : null]
                        .filter(Boolean)
                        .join(", ")
                    : [destinationDistrictDoc ? (destinationDistrictDoc as any).name : null, destinationStateDoc ? (destinationStateDoc as any).name : null]
                        .filter(Boolean)
                        .join(", ");
            const commonDetails = {
                tradeType,
                from: routeFrom,
                to: routeTo,
                routeNotes: mergedContext.routeNotes || "",
                requiresShipping: tradeType === "INTERNATIONAL",
                fromState: originStateDoc ? (originStateDoc as any).name : null,
                fromDistrict: originDistrictDoc ? (originDistrictDoc as any).name : null,
                packagingSpecifications: null,
            };
            const originPortLabel = originPortDoc
                ? `${(originPortDoc as any).name} (${(originPortDoc as any).loCode})`
                : "";
            const originDistrictLabel = originDistrictDoc ? String((originDistrictDoc as any).name || "") : "";
            const originStateLabel = originStateDoc ? String((originStateDoc as any).name || "") : "";
            const inlandDetails = {
                ...commonDetails,
                from:
                    tradeType === "INTERNATIONAL" && isOriginIndia && plan.transportBy !== "seller"
                        ? (originDistrictLabel || originStateLabel || originCountryName)
                        : "",
                to:
                    tradeType === "INTERNATIONAL" && isOriginIndia && plan.transportBy !== "seller"
                        ? originPortLabel
                        : "",
            };

            const rawSegments = Array.isArray(req.body?.inlandTransportSegments)
                ? req.body.inlandTransportSegments
                : [];
            const transportSegments = rawSegments
                .map((segment: any, index: number) => ({
                    label: String(segment?.label || "").trim(),
                    from: String(segment?.from || "").trim(),
                    to: String(segment?.to || "").trim(),
                    index,
                }))
                .filter((segment: any) => segment.label || segment.from || segment.to);

            const transportationTasks = transportSegments.length > 0
                ? transportSegments.map((segment: any) => ({
                    type: "TRANSPORTATION",
                    ownerBy: plan.transportBy,
                    title: segment.label ? `Inland Transportation: ${segment.label}` : "Inland Transportation",
                    details: {
                        ...commonDetails,
                        from: segment.from || inlandDetails.from,
                        to: segment.to || inlandDetails.to,
                        segmentLabel: segment.label || null,
                        segmentKey: `SEGMENT_${segment.index + 1}`,
                    },
                }))
                : [
                    {
                        type: "TRANSPORTATION",
                        ownerBy: plan.transportBy,
                        title: "Inland Transportation",
                        details: inlandDetails,
                    },
                ];

            const executionInquirySeed = [
                { type: "PROCUREMENT", ownerBy: plan.procurementBy, title: "Procurement Inquiry", details: commonDetails },
                ...(tradeType === "INTERNATIONAL" && isFromIndia
                    ? [{ type: "CERTIFICATION", ownerBy: plan.exportCustomsBy, title: "Export Customs Clearance Inquiry", details: commonDetails }]
                    : []),
                ...transportationTasks,
                ...(tradeType === "INTERNATIONAL"
                    ? [{ type: "SHIPPING", ownerBy: plan.shippingBy, title: "Freight Forwarding & Shipping Inquiry", details: { ...commonDetails, requiresShipping: true } }]
                    : []),
                {
                    type: "PACKAGING",
                    ownerBy: plan.packagingBy,
                    title: "Packaging Inquiry",
                    details: {
                        ...commonDetails,
                        packagingSpecifications,
                    },
                },
                { type: "QUALITY_TESTING", ownerBy: plan.qualityTestingBy, title: "Quality Testing & Assurance Inquiry", details: commonDetails },
            ];
            const operatorExecutionSeed = executionInquirySeed.filter((task: any) => String(task?.ownerBy || "").toLowerCase() === "obaol");

            const candidateSets = await Promise.all(
                operatorExecutionSeed.map((x: any) => this.getCapabilityMatchedProviders(x.type, {
                    districtIds: [mergedContext.originDistrict, mergedContext.destinationDistrict],
                    stateIds: [mergedContext.originState, mergedContext.destinationState],
                    countryIds: [mergedContext.originCountry, mergedContext.destinationCountry],
                }))
            );

            const executionInquiries = operatorExecutionSeed.map((x: any, index: number) => ({
                ...x,
                status: "OPEN" as const,
                candidateProviders: candidateSets[index]?.ids || [],
                candidateMatchLevel: candidateSets[index]?.matchLevel || "capability_fallback",
                bids: [],
                committedProvider: null,
                createdAt: new Date()
            }));

            (inquiry as any).responsibilitiesFinalizedAt = new Date();
            (inquiry as any).responsibilityPlan = plan;
            (inquiry as any).executionContext = mergedContext;
            (inquiry as any).packagingSpecifications = packagingSpecifications;
            (inquiry as any).inlandTransportSegments = rawSegments;
            const contributor = this.tradeInputContributor(req, inquiry);
            if (Object.prototype.hasOwnProperty.call(bodyContext, "routeNotes")) {
                this.setTradeInputAttribution(inquiry, "routeNotes", contributor);
            }
            if (typeof req.body?.packagingSpecifications !== "undefined") {
                this.setTradeInputAttribution(inquiry, "packagingSpecifications", contributor);
            }
            if (Array.isArray(req.body?.inlandTransportSegments)) {
                this.setTradeInputAttribution(inquiry, "inlandTransportSegments", contributor);
            }
            (inquiry as any).executionInquiries = executionInquiries;
            (inquiry as any).workflowStage = "PROFORMA_ISSUED";
            await inquiry.save();

            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.UPDATED,
                req.user!.id,
                {
                    metadata: {
                        action: "RESPONSIBILITIES_FINALIZED",
                        executionInquiryCount: executionInquiries.length
                    }
                }
            );

            try {
                if (!executionInquiries.length) {
                    return res.json({
                        success: true,
                        data: inquiry,
                        message: "Responsibilities finalized."
                    });
                }
                const recipients = await notificationService.buildInquiryRelatedRecipients(inquiry as any);
                notificationService.removeActor(recipients, req.user?.id || null);

                const candidateCompanyIds = Array.from(
                    new Set(
                        executionInquiries
                            .flatMap((task: any) => task.candidateProviders || [])
                            .map((id: any) => String(id || ""))
                            .filter(Boolean)
                    )
                );
                if (candidateCompanyIds.length) {
                    const companies = await AssociateCompanyModel.find({ _id: { $in: candidateCompanyIds } })
                        .select("supervisor assignedOperator")
                        .lean();
                    companies.forEach((row: any) => {
                        if (row.supervisor) {
                            notificationService.addRecipient(recipients, row.supervisor, "Associate");
                        }
                        if (row.assignedOperator) {
                            notificationService.addRecipient(recipients, row.assignedOperator, "Operator");
                        }
                    });
                }

                await notificationService.createNotifications({
                    recipientMap: recipients,
                    createdByUserId: req.user?.id || null,
                    type: NotificationTypes.EXECUTION_TASKS_CREATED,
                    title: "New execution tasks",
                    message: "Execution tasks have been generated for this inquiry.",
                    entityType: NotificationEntityTypes.INQUIRY,
                    entityId: inquiry._id,
                    route: `/dashboard/execution-enquiries?tab=deal-execution&enquiryId=${inquiry._id}`,
                    payload: { inquiryId: inquiry._id },
                    priority: "high",
                });
            } catch {
                // non-blocking
            }

            return res.json({
                success: true,
                data: inquiry,
                message: "Responsibilities finalized and execution inquiries generated"
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Update one execution inquiry item (bid / commit / status)
     * PATCH /api/v1/web/inquiries/:id/execution-inquiries/:type
     */
    async updateExecutionInquiry(req: Request, res: Response, next: NextFunction) {
        try {
            const { id, type } = req.params;
            const { bidAmount, commitNote, status, committedProvider, bidCompanyId, taskId, labProfileId } = req.body;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }

            if (!(inquiry as any).responsibilitiesFinalizedAt) {
                return res.status(409).json({
                    success: false,
                    message: "Responsibilities must be finalized before execution tasks can be updated.",
                });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);
            const normalizedType = String(type || "").toUpperCase();
            const tasks = ((inquiry as any).executionInquiries || []) as any[];
            const idx = tasks.findIndex((t) =>
                String(t?.type || "").toUpperCase() === normalizedType &&
                (!taskId || String(t?._id || "") === String(taskId))
            );
            if (idx < 0) {
                return res.status(404).json({ success: false, message: "Execution inquiry item not found" });
            }

            const task = tasks[idx];
            const associateCompanyId = String(context.associateCompanyId || "");
            const candidateProviders = Array.isArray(task?.candidateProviders) ? task.candidateProviders : [];
            const isProviderCandidate = isExecutionProviderForTask(task, associateCompanyId);
            const hasCommercialAccess = canAccessInquiry(inquiry as any, context);

            // Execution candidates are authorized only for this exact task. They
            // intentionally do not receive access to the parent commercial inquiry.
            if (!hasCommercialAccess && !isProviderCandidate) {
                return res.status(403).json({ success: false, message: "Access denied" });
            }

            const isAdmin = req.user!.role === UserRole.ADMIN;
            const isOperatorUser = req.user!.role === UserRole.OPERATOR || req.user!.role === "team";
            let associateRole: "buyer" | "seller" | "mediator" | null = null;
            if (req.user!.role === UserRole.ASSOCIATE && context.associateId) {
                associateRole = getAssociateRole(inquiry as any, context.associateId);
            }

            const taskStatus = String(task.status || "OPEN").toUpperCase();
            if (["COMPLETED", "CANCELLED"].includes(taskStatus)) {
                return res.status(409).json({ success: false, message: "This bidding task is already closed." });
            }
            if (bidAmount !== undefined && !isPositiveFiniteBid(bidAmount)) {
                return res.status(400).json({ success: false, message: "Bid amount must be a positive finite number." });
            }
            if (typeof commitNote === "string" && commitNote.length > MAX_BID_NOTE_LENGTH) {
                return res.status(400).json({ success: false, message: `Bid note cannot exceed ${MAX_BID_NOTE_LENGTH} characters.` });
            }
            let bidNotificationType: string | null = null;
            let bidNotificationCompanyId: string | null = null;
            let awardedProviderId: string | null = null;
            const ownerBy = String(task.ownerBy || "").toLowerCase();
            const requiredOperatorPerspective: "buyer" | "supplier" | "any" =
                ownerBy === "buyer" ? "buyer" : ownerBy === "seller" ? "supplier" : "any";
            const canOperatorHandleTask = Boolean(
                isOperatorUser && this.canOperatorAct(req, inquiry as any, requiredOperatorPerspective)
            );
            const bidCompanyOverride = String(bidCompanyId || "").trim();
            const isAdminBid = (isAdmin || canOperatorHandleTask) && bidCompanyOverride;
            if (typeof commitNote === "string") {
                const biddingCompanyNames = await this.companyDisclosureNames(bidCompanyOverride || associateCompanyId);
                const violation = this.disclosureViolation(commitNote, biddingCompanyNames);
                if (violation) return res.status(400).json({ success: false, message: violation.message });
            }
            const canBid =
                isProviderCandidate ||
                (ownerBy === "buyer" && associateRole === "buyer") ||
                (ownerBy === "seller" && associateRole === "seller") ||
                isAdminBid;
            const canCommit = isAdmin || canOperatorHandleTask;
            const canUpdateStatus = isAdmin;
            const canAct = canBid || canCommit || canUpdateStatus;

            if (!canAct) {
                return res.status(403).json({
                    success: false,
                    message: "You are not authorized to update this execution inquiry"
                });
            }

            const isBidAttempt = canBid && (bidAmount !== undefined || typeof commitNote === "string");

            if (isBidAttempt && !isPositiveFiniteBid(bidAmount)) {
                return res.status(400).json({ success: false, message: "A valid bid amount is required." });
            }

            if (isBidAttempt) {
                const subflowType = getExecutionSubflowType(normalizedType);
                if (subflowType) {
                    const order = await OrderModel.findOne({ enquiry: inquiry._id }).select("workflowStage").lean();
                    const orderStage = String(order?.workflowStage || "").toUpperCase();
                    if (order && orderStage) {
                        const config = await OrderSubflowConfigModel.findOne({
                            subflowType,
                            isDeleted: { $ne: true },
                            isActive: true,
                        }).lean();
                        const startStage = String(config?.biddingStartAtOrderStage || "").toUpperCase();
                        const endStage = String(config?.biddingEndAtOrderStage || "").toUpperCase();
                        if (config && startStage && endStage) {
                            const orderStages = await FlowRuleModel.find({
                                flowType: "TRADE_ORDER",
                                isDeleted: { $ne: true },
                            })
                                .sort({ sortOrder: 1 })
                                .lean();
                            const orderStageMap = new Map<string, number>();
                            orderStages.forEach((stage: any, index: number) => {
                                const key = String(stage?.stageKey || "").toUpperCase();
                                if (!key) return;
                                orderStageMap.set(key, stage?.sortOrder ?? index);
                            });
                            const currentOrder = orderStageMap.get(orderStage);
                            const startOrder = orderStageMap.get(startStage);
                            const endOrder = orderStageMap.get(endStage);
                            const phase = resolveBiddingPhase({
                                taskStatus: task.status,
                                currentStageOrder: currentOrder,
                                startStageOrder: startOrder,
                                endStageOrder: endOrder,
                            });
                            if (phase !== "OPEN") {
                                return res.status(400).json({
                                    success: false,
                                    message: phase === "UPCOMING"
                                        ? "Bidding has not opened for this service yet."
                                        : "Bidding is closed for this service at the current order stage.",
                                });
                            }
                        }
                    }
                }
            }

            if ((canBid || canCommit) && isPositiveFiniteBid(bidAmount)) {
                task.bidAmount = bidAmount;
            }
            if ((canBid || canCommit) && typeof commitNote === "string") {
                task.commitNote = commitNote;
            }
            if ((isProviderCandidate || isAdminBid) && isBidAttempt) {
                const biddingCompanyId = isAdminBid ? bidCompanyOverride : associateCompanyId;
                if (!Types.ObjectId.isValid(String(biddingCompanyId || ""))) {
                    return res.status(400).json({ success: false, message: "Invalid bid company id." });
                }
                if (isAdminBid) {
                    const isCommittedCandidate = candidateProviders.some(
                        (provider: any) => String(provider?._id || provider || "") === biddingCompanyId
                    );
                    if (!isCommittedCandidate) {
                        return res.status(400).json({
                            success: false,
                            message: "Bid company is not in candidate providers",
                        });
                    }
                }
                const bidRows = Array.isArray(task.bids) ? task.bids : [];
                const existingBidIndex = bidRows.findIndex(
                    (bid: any) => String(bid?.company?._id || bid?.company || "") === biddingCompanyId
                );
                bidNotificationType = existingBidIndex >= 0 ? NotificationTypes.BID_UPDATED : NotificationTypes.BID_SUBMITTED;
                bidNotificationCompanyId = biddingCompanyId;
                const now = new Date();
                const bidPayload = {
                    company: biddingCompanyId,
                    amount: bidAmount,
                    note: typeof commitNote === "string" ? commitNote.trim() : "",
                    status: "SUBMITTED",
                    createdBy: isAdminBid ? null : context.associateId || null,
                    createdAt: now,
                    updatedAt: now,
                };
                if (existingBidIndex >= 0) {
                    bidRows[existingBidIndex] = {
                        ...bidRows[existingBidIndex],
                        ...bidPayload,
                        createdAt: bidRows[existingBidIndex]?.createdAt || now,
                    };
                } else {
                    bidRows.push(bidPayload);
                }
                task.bids = bidRows;
            }
            if (canUpdateStatus && status && ["OPEN", "IN_PROGRESS", "COMPLETED"].includes(String(status).toUpperCase())) {
                const nextStatus = String(status).toUpperCase();
                task.status = nextStatus;
            }

            if (committedProvider) {
                if (!canCommit) {
                    return res.status(403).json({
                        success: false,
                        message: "You are not authorized to commit this execution inquiry"
                    });
                }
                const committedProviderId = String(committedProvider || "");
                if (!Types.ObjectId.isValid(committedProviderId)) {
                    return res.status(400).json({
                        success: false,
                        message: "Invalid committedProvider id"
                    });
                }

                const isCommittedCandidate = candidateProviders.some(
                    (provider: any) => String(provider?._id || provider || "") === committedProviderId
                );
                if (!isCommittedCandidate) {
                    return res.status(400).json({
                        success: false,
                        message: "Committed provider is not in candidate providers"
                    });
                }

                const bidRows = Array.isArray(task.bids) ? task.bids : [];
                const winningBid = bidRows.find(
                    (bid: any) => String(bid?.company?._id || bid?.company || "") === committedProviderId &&
                        String(bid?.status || "SUBMITTED").toUpperCase() === "SUBMITTED" &&
                        isPositiveFiniteBid(bid?.amount)
                );
                if (!winningBid) {
                    return res.status(400).json({
                        success: false,
                        message: "The selected provider must have a valid submitted bid."
                    });
                }

                task.committedProvider = committedProviderId;
                awardedProviderId = committedProviderId;
                task.bids = bidRows.map((bid: any) => {
                    const bidCompanyId = String(bid?.company?._id || bid?.company || "");
                    return {
                        ...bid,
                        status: bidCompanyId === committedProviderId ? "AWARDED" : "NOT_SELECTED",
                        updatedAt: new Date(),
                    };
                });

                if (!(typeof task.bidAmount === "number" && !Number.isNaN(task.bidAmount))) {
                    const winningAmount = Number(winningBid?.amount);
                    if (!Number.isNaN(winningAmount)) {
                        task.bidAmount = winningAmount;
                    }
                }

                task.status = "COMPLETED";
                task.committedAt = new Date();
            }
            if (task.status === "COMPLETED") {
                task.committedAt = new Date();
            }

            tasks[idx] = task;
            (inquiry as any).executionInquiries = tasks;
            let insertedLabWorkItem = false;
            if (awardedProviderId && normalizedType === "QUALITY_TESTING") {
                const eligibleLabs: any[] = await LabProfileModel.find({ companyId: awardedProviderId, published: { $ne: null }, status: "PUBLISHED" }).select("_id").lean();
                const requestedLabId = String(labProfileId || "");
                const selectedLab = requestedLabId
                    ? eligibleLabs.find((row) => String(row._id) === requestedLabId)
                    : eligibleLabs.length === 1 ? eligibleLabs[0] : null;
                if (!selectedLab) {
                    return res.status(400).json({ success: false, message: eligibleLabs.length > 1 ? "Select the laboratory facility that will perform this work." : "The selected provider has no eligible published laboratory facility.", error: { code: eligibleLabs.length > 1 ? "LAB_PROFILE_REQUIRED" : "LAB_PROFILE_UNAVAILABLE", eligibleLabProfileIds: eligibleLabs.map((row) => String(row._id)) } });
                }
                task.committedLabProfile = selectedLab._id;
                const now = new Date();
                const existingLabWorkItem = await LabWorkItemModel.exists({ inquiryId: inquiry._id, executionTaskId: task._id });
                await LabWorkItemModel.findOneAndUpdate(
                    { inquiryId: inquiry._id, executionTaskId: task._id },
                    {
                        $setOnInsert: {
                            labCompanyId: awardedProviderId,
                            labProfileId: selectedLab._id,
                            status: "EXPECTED",
                            expectedAt: now,
                            createdBy: req.user!.id,
                            statusHistory: [{ status: "EXPECTED", at: now, by: req.user!.id, note: "Quality testing work awarded." }],
                        },
                        $set: { labCompanyId: awardedProviderId, labProfileId: selectedLab._id, updatedBy: req.user!.id },
                    },
                    { upsert: true, new: true }
                );
                insertedLabWorkItem = !existingLabWorkItem;
            }

            try {
                await inquiry.save();
            } catch (error) {
                if (insertedLabWorkItem) {
                    await LabWorkItemModel.deleteOne({ inquiryId: inquiry._id, executionTaskId: task._id, status: "EXPECTED" }).catch(() => undefined);
                }
                throw error;
            }

            if (awardedProviderId && normalizedType === "TRANSPORTATION") {
                const linkedOrder: any = await OrderModel.findOne({ enquiry: inquiry._id }).select("_id").lean();
                await ensureInlandTripForAward({
                    companyId: awardedProviderId,
                    inquiryId: inquiry._id,
                    executionTaskId: task._id,
                    orderId: linkedOrder?._id || null,
                    segmentKey: String(task.details?.segmentKey || "default"),
                    segmentLabel: String(task.details?.segmentLabel || task.title || "Inland transportation"),
                    origin: String(task.details?.from || task.details?.fromDistrict || ""),
                    destination: String(task.details?.to || ""),
                    cargoDescription: String((inquiry as any)?.productId?.name || "Commodity cargo"),
                    actorId: req.user!.id,
                });
            }

            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.UPDATED,
                req.user!.id,
                {
                    metadata: {
                        action: "EXECUTION_INQUIRY_UPDATED",
                        type: normalizedType,
                        status: task.status
                    }
                }
            );

            try {
                if (bidNotificationType && bidNotificationCompanyId) {
                    const recipients = await notificationService.buildExecutionBidActivityRecipients(inquiry as any, bidNotificationCompanyId);
                    await operationalNotificationService.dispatch({
                        recipientMap: recipients,
                        actorId: req.user?.id || null,
                        type: bidNotificationType,
                        title: bidNotificationType === NotificationTypes.BID_SUBMITTED ? "Bid submitted" : "Bid updated",
                        message: `${normalizedType} bid has been ${bidNotificationType === NotificationTypes.BID_SUBMITTED ? "submitted" : "updated"}.`,
                        entityType: NotificationEntityTypes.INQUIRY,
                        entityId: inquiry._id,
                        route: `/dashboard/execution-enquiries?tab=execution-bidding&view=active&enquiryId=${inquiry._id}`,
                        payload: {
                            inquiryId: inquiry._id,
                            executionType: normalizedType,
                            bidCompanyId: bidNotificationCompanyId,
                        },
                        priority: "medium",
                        moduleLabel: "Bidding",
                        reference: String(inquiry._id || ""),
                        inAppOnly: true,
                    });
                }

                if (awardedProviderId) {
                    const awardedCompany = await AssociateCompanyModel.findById(awardedProviderId).select("name").lean();
                    const awardedCompanyName = String((awardedCompany as any)?.name || "the selected provider");
                    const recipients = await notificationService.buildExecutionBidRecipients(inquiry as any, task, awardedProviderId, awardedProviderId);
                    await operationalNotificationService.dispatch({
                        recipientMap: recipients,
                        actorId: req.user?.id || null,
                        type: NotificationTypes.BID_AWARDED,
                        title: "Bid awarded",
                        message: `${normalizedType} execution has been awarded to ${awardedCompanyName}.`,
                        entityType: NotificationEntityTypes.INQUIRY,
                        entityId: inquiry._id,
                        route: `/dashboard/execution-enquiries?tab=execution-bidding&view=history&enquiryId=${inquiry._id}`,
                        payload: {
                            inquiryId: inquiry._id,
                            executionType: normalizedType,
                            bidCompanyId: awardedProviderId,
                        },
                        priority: "high",
                        moduleLabel: "Bidding",
                        reference: String(inquiry._id || ""),
                        inAppOnly: true,
                    });
                }
            } catch (error: any) {
                console.warn("[operational-notification] Failed to notify execution bidding update:", error?.message || error);
            }

            const providerResponse = isProviderCandidate && !hasCommercialAccess
                ? {
                    enquiryId: String(inquiry._id),
                    taskId: String(task?._id || ""),
                    serviceType: normalizedType,
                    status: task.status,
                    ownBid: (Array.isArray(task?.bids) ? task.bids : []).find(
                        (bid: any) => String(bid?.company?._id || bid?.company || "") === associateCompanyId
                    ) || null,
                }
                : inquiry;

            return res.json({
                success: true,
                data: providerResponse,
                message: "Execution inquiry updated"
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * List role-scoped execution bidding opportunities.
     * GET /api/v1/web/inquiries/execution-bids
     */
    async listExecutionBids(req: Request, res: Response, next: NextFunction) {
        try {
            const context = this.buildAccessContext(req);
            const role = String(req.user?.role || "").toLowerCase();
            const isAdmin = role === "admin";
            const isOperator = role === "operator" || role === "team";
            let companyId = String(context.associateCompanyId || "");
            const userId = String(context.userId || "");
            const requestedState = String(req.query.state || "active").toLowerCase();
            const stateFilter = requestedState === "history" ? "history" : "active";
            const serviceFilter = String(req.query.serviceType || "").toUpperCase();
            const locationFilter = String(req.query.location || "").trim().toLowerCase();
            const search = String(req.query.search || "").trim().toLowerCase();
            const enquiryId = String(req.query.enquiryId || "").trim();
            const providerCompanyId = String(req.query.providerCompanyId || "").trim();
            if ((isAdmin || isOperator) && providerCompanyId) {
                if (!Types.ObjectId.isValid(providerCompanyId)) return res.status(400).json({ success: false, message: "Invalid provider company id." });
                if (isOperator && !isAdmin && !(await getOperatorCompanyScope(String(req.user?.id || ""))).companyIdSet.has(providerCompanyId)) {
                    return res.status(403).json({ success: false, message: "You cannot manage this transport company." });
                }
                companyId = providerCompanyId;
            }

            const filters: any = {
                executionInquiries: { $exists: true, $ne: [] },
                responsibilitiesFinalizedAt: { $ne: null },
            };
            if (enquiryId && Types.ObjectId.isValid(enquiryId)) filters._id = enquiryId;
            if (providerCompanyId || (!isAdmin && !isOperator)) {
                if (!companyId || !Types.ObjectId.isValid(companyId)) {
                    return res.json({ success: true, data: [] });
                }
                filters["executionInquiries.candidateProviders"] = companyId;
            } else if (isOperator && !isAdmin) {
                filters.$or = [
                    { supplierOperatorId: userId },
                    { dealCloserOperatorId: userId },
                    { handlerOperatorId: userId },
                ];
            }

            const inquiries = await InquiryModel.find(filters)
                .select("enquiryCode productId productVariant executionContext workflowStage status buyerAssociateId sellerAssociateId mediatorAssociateId supplierOperatorId dealCloserOperatorId handlerOperatorId executionInquiries createdAt")
                .populate([
                    { path: "productId", select: "name" },
                    { path: "executionInquiries.candidateProviders", select: "name providedCapabilities district state country" },
                    { path: "executionInquiries.committedProvider", select: "name" },
                    { path: "executionInquiries.committedLabProfile", select: "published.displayName published.city published.state status" },
                    { path: "executionInquiries.bids.company", select: "name" },
                ])
                .sort({ createdAt: -1 })
                .lean();

            const inquiryIds = inquiries.map((inquiry: any) => inquiry._id);
            const [orders, configs, stages] = await Promise.all([
                OrderModel.find({ enquiry: { $in: inquiryIds } }).select("enquiry workflowStage").lean(),
                OrderSubflowConfigModel.find({ isDeleted: { $ne: true }, isActive: true }).lean(),
                FlowRuleModel.find({ flowType: "TRADE_ORDER", isDeleted: { $ne: true } }).sort({ sortOrder: 1 }).lean(),
            ]);
            const orderByInquiry = new Map(orders.map((order: any) => [String(order.enquiry), String(order.workflowStage || "").toUpperCase()]));
            const configByType = new Map(configs.map((config: any) => [String(config.subflowType).toUpperCase(), config]));
            const stageOrder = new Map(stages.map((stage: any, index: number) => [String(stage.stageKey).toUpperCase(), Number(stage.sortOrder ?? index)]));

            const opportunities: any[] = [];
            for (const inquiry of inquiries as any[]) {
                const currentStage = orderByInquiry.get(String(inquiry._id)) || String(inquiry.workflowStage || "").toUpperCase();
                for (const task of inquiry.executionInquiries || []) {
                    const type = String(task.type || "").toUpperCase();
                    if (serviceFilter && type !== serviceFilter) continue;
                    const candidates = Array.isArray(task.candidateProviders) ? task.candidateProviders : [];
                    const isCandidate = candidates.some((provider: any) => String(provider?._id || provider) === companyId);
                    if ((providerCompanyId || (!isAdmin && !isOperator)) && !isCandidate) continue;
                    const config: any = configByType.get(getExecutionSubflowType(type));
                    const startStage = String(config?.biddingStartAtOrderStage || "").toUpperCase();
                    const endStage = String(config?.biddingEndAtOrderStage || "").toUpperCase();
                    const phase = resolveBiddingPhase({
                        taskStatus: task.status,
                        currentStageOrder: stageOrder.get(currentStage),
                        startStageOrder: stageOrder.get(startStage),
                        endStageOrder: stageOrder.get(endStage),
                    });
                    const isActive = isActiveExecutionBiddingPhase(phase);
                    if ((stateFilter === "active" && !isActive) || (stateFilter === "history" && isActive)) continue;
                    const route = {
                        from: String(task.details?.from || task.details?.fromDistrict || ""),
                        to: String(task.details?.to || ""),
                        notes: String(task.details?.routeNotes || ""),
                    };
                    const product = String((inquiry.productId as any)?.name || "Commodity");
                    const haystack = [inquiry.enquiryCode, product, type, route.from, route.to, route.notes].join(" ").toLowerCase();
                    if (search && !haystack.includes(search)) continue;
                    if (locationFilter && ![route.from, route.to, route.notes].join(" ").toLowerCase().includes(locationFilter)) continue;
                    const bids = Array.isArray(task.bids) ? task.bids : [];
                    const ownBid = bids.find((bid: any) => String(bid?.company?._id || bid?.company || "") === companyId) || null;
                    const awardedBid = bids.find((bid: any) => String(bid?.status || "").toUpperCase() === "AWARDED") || null;
                    const operatorView = isAdmin || isOperator;
                    const canViewCommercialInquiry = canAccessInquiry(inquiry as any, context);
                    opportunities.push({
                        id: `${inquiry._id}:${type}:${task.details?.segmentKey || "default"}`,
                        taskId: String(task._id || ""),
                        enquiryId: String(inquiry._id),
                        enquiryCode: inquiry.enquiryCode || String(inquiry._id).slice(-6).toUpperCase(),
                        product,
                        serviceType: type,
                        title: task.title || type.split("_").join(" "),
                        requirements: {
                            packagingSpecifications: task.details?.packagingSpecifications || null,
                            segmentLabel: task.details?.segmentLabel || null,
                        },
                        route,
                        phase,
                        status: task.status,
                        currentStage,
                        biddingStartsAtStage: startStage || null,
                        biddingClosesAtStage: endStage || null,
                        matchLevel: operatorView ? (task.candidateMatchLevel || "capability_fallback") : undefined,
                        ownBid: providerCompanyId || !operatorView ? ownBid : undefined,
                        bids: operatorView ? bids : undefined,
                        candidates: operatorView ? candidates : undefined,
                        committedProvider: task.committedProvider || null,
                        awardedAmount: awardedBid?.amount ?? null,
                        awardedNote: awardedBid?.note || null,
                        permissions: executionOpportunityPermissions(phase, isCandidate, canViewCommercialInquiry),
                        bidCount: bids.length,
                        createdAt: task.createdAt || null,
                        updatedAt: bids.reduce((latest: Date | null, bid: any) => {
                            const candidate = bid?.updatedAt ? new Date(bid.updatedAt) : null;
                            return candidate && (!latest || candidate > latest) ? candidate : latest;
                        }, task.createdAt ? new Date(task.createdAt) : null),
                        committedAt: task.committedAt || null,
                    });
                }
            }

            return res.json({ success: true, data: opportunities, meta: { state: stateFilter, count: opportunities.length } });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Get inquiry by ID with access control
     * GET /api/v1/web/inquiries/:id
     */
    async getById(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid inquiry ID"
                });
            }

            // Fetch inquiry
            const inquiry = await InquiryModel.findById(id)
                .populate([
                    { path: "productId", select: "name description" },
                    {
                        path: "variantRateId",
                        select: "productVariant rate commission",
                        populate: {
                            path: "productVariant",
                            select: "name product",
                            populate: { path: "product", select: "name" }
                        }
                    },
                    {
                        path: "catalogItemId",
                        select: "productVariantId baseRateId finalPrice margin",
                        populate: [
                            {
                                path: "productVariantId",
                                select: "name product",
                                populate: { path: "product", select: "name" }
                            },
                            {
                                path: "baseRateId",
                                select: "rate commission"
                            }
                        ]
                    },
                    {
                        path: "buyerAssociateId",
                        select: "name email phone associateCompany state district",
                        populate: [
                            { path: "state", select: "name" },
                            { path: "district", select: "name" },
                            { path: "associateCompany", select: "name state district", populate: [{ path: "state", select: "name" }, { path: "district", select: "name" }] }
                        ]
                    },
                    {
                        path: "sellerAssociateId",
                        select: "name email phone associateCompany state district",
                        populate: [
                            { path: "state", select: "name" },
                            { path: "district", select: "name" },
                            { path: "associateCompany", select: "name state district", populate: [{ path: "state", select: "name" }, { path: "district", select: "name" }] }
                        ]
                    },
                    {
                        path: "mediatorAssociateId",
                        select: "name email phone associateCompany",
                        populate: { path: "associateCompany", select: "name" }
                    },
                    {
                        path: "importListingId",
                        select: "importerCompanyId importerAssociateId portName expectedArrivalDate",
                        populate: [
                            {
                                path: "importerCompanyId",
                                select: "name phone supervisor state district",
                                populate: [
                                    { path: "state", select: "name" },
                                    { path: "district", select: "name" },
                                    { path: "supervisor", select: "name email phone lastSeenAt associateCompany", populate: { path: "associateCompany", select: "name" } }
                                ]
                            },
                            {
                                path: "importerAssociateId",
                                select: "name email phone lastSeenAt associateCompany",
                                populate: { path: "associateCompany", select: "name" }
                            }
                        ]
                    },
                { path: "supplierOperatorId", select: "name email phone" },
                { path: "dealCloserOperatorId", select: "name email phone" },
                { path: "handlerOperatorId", select: "name email phone" },
                { path: "pendingHandlerOperatorId", select: "name email phone" },
                    { path: "executionInquiries.candidateProviders", select: "name email phone providedCapabilities" },
                    { path: "executionInquiries.committedProvider", select: "name email phone providedCapabilities" },
                    { path: "executionInquiries.committedLabProfile", select: "published.displayName published.city published.state status" },
                    { path: "executionInquiries.bids.company", select: "name email phone providedCapabilities" }
                ])
                .select("+notes"); // Include notes for access control filtering

            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            // Build access context
            const context: InquiryAccessContext = this.buildAccessContext(req);

            // Check access
            if (!canAccessInquiry(inquiry, context)) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied"
                });
            }

            // Filter fields based on role
            const rawInquiry = inquiry.toObject();
            const filteredInquiry = filterInquiryFields(rawInquiry, context);
            const workflowRule = await FlowRuleModel.findOne({
                flowType: "TRADE_ENQUIRY",
                stageKey: String((inquiry as any).workflowStage || "").toUpperCase(),
                isDeleted: { $ne: true },
                isActive: true,
            }).lean();
            const importCompany = (inquiry as any)?.importListingId?.importerCompanyId;
            const partyLocations = {
                buyer: this.partyLocation((inquiry as any).buyerAssociateId),
                seller: this.partyLocation((inquiry as any).sellerAssociateId, importCompany),
            };

            res.json({
                success: true,
                data: {
                    ...filteredInquiry,
                    partyLocations,
                    workflowSummary: buildInquiryWorkflowSummary(rawInquiry, workflowRule as any),
                }
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * List inquiries with role-based filtering
     * GET /api/v1/web/inquiries
     */
    async list(req: Request, res: Response, next: NextFunction) {
        try {
            const { status, page = 1, limit = 20, hasExecution } = req.query;

            // Build access context
            const context: InquiryAccessContext = this.buildAccessContext(req);

            // Build access filter
            const accessFilter = buildInquiryAccessFilter(context);

            // Additional filters
            const filters: any = { ...accessFilter };
            if (status && isValidInquiryStatus(status as string)) {
                filters.status = status;
            }
            const hasExecutionFilter = String(hasExecution || "").toLowerCase();
            if (hasExecutionFilter === "true") {
                filters.executionInquiries = { $exists: true, $ne: [] };
                filters.responsibilitiesFinalizedAt = { $ne: null };
            } else if (hasExecutionFilter === "false") {
                filters.$or = [
                    { executionInquiries: { $exists: false } },
                    { executionInquiries: { $size: 0 } },
                ];
            }

            // Query with pagination
            const skip = (Number(page) - 1) * Number(limit);
            const [inquiries, total] = await Promise.all([
                InquiryModel.find(filters)
                    .populate([
                        { path: "productId", select: "name description" },
                        {
                            path: "variantRateId",
                            select: "productVariant rate commission",
                            populate: {
                                path: "productVariant",
                                select: "name product",
                                populate: { path: "product", select: "name" }
                            }
                        },
                        {
                            path: "catalogItemId",
                            select: "productVariantId baseRateId finalPrice margin",
                            populate: [
                                {
                                    path: "productVariantId",
                                    select: "name product",
                                    populate: { path: "product", select: "name" }
                                },
                                {
                                    path: "baseRateId",
                                    select: "rate commission"
                                }
                            ]
                        },
                        {
                            path: "buyerAssociateId",
                            select: "name email phone associateCompany",
                            populate: { path: "associateCompany", select: "name" }
                        },
                        {
                            path: "sellerAssociateId",
                            select: "name email phone associateCompany",
                            populate: { path: "associateCompany", select: "name" }
                        },
                        {
                            path: "mediatorAssociateId",
                            select: "name email phone associateCompany",
                            populate: { path: "associateCompany", select: "name" }
                        },
                    { path: "supplierOperatorId", select: "name email phone" },
                    { path: "dealCloserOperatorId", select: "name email phone" },
                    { path: "handlerOperatorId", select: "name email phone" },
                    { path: "pendingHandlerOperatorId", select: "name email phone" },
                        { path: "order", select: "status workflowStage createdAt updatedAt" },
                        { path: "executionInquiries.candidateProviders", select: "name email phone providedCapabilities" },
                        { path: "executionInquiries.committedProvider", select: "name email phone providedCapabilities" },
                        { path: "executionInquiries.committedLabProfile", select: "published.displayName published.city published.state status" },
                        { path: "executionInquiries.bids.company", select: "name email phone providedCapabilities" }
                    ])
                    .sort({ createdAt: -1 })
                    .skip(skip)
                    .limit(Number(limit)),
                InquiryModel.countDocuments(filters)
            ]);

            // Filter fields for each inquiry
            const stageKeys = [...new Set(inquiries.map((inquiry: any) => String(inquiry.workflowStage || "").toUpperCase()).filter(Boolean))];
            const workflowRules = await FlowRuleModel.find({
                flowType: "TRADE_ENQUIRY",
                stageKey: { $in: stageKeys },
                isDeleted: { $ne: true },
                isActive: true,
            }).lean();
            const workflowRuleByStage = new Map(workflowRules.map((rule: any) => [String(rule.stageKey || "").toUpperCase(), rule]));
            const filteredInquiries = inquiries.map((inquiry: any) => {
                const rawInquiry = inquiry.toObject();
                const filtered = filterInquiryFields(rawInquiry, context);
                const rule = workflowRuleByStage.get(String(inquiry.workflowStage || "").toUpperCase());
                return { ...filtered, workflowSummary: buildInquiryWorkflowSummary(rawInquiry, rule as any) };
            });

            res.json({
                success: true,
                data: filteredInquiries,
                pagination: {
                    page: Number(page),
                    limit: Number(limit),
                    total,
                    pages: Math.ceil(total / Number(limit))
                }
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Update inquiry status with state machine validation
     * PATCH /api/v1/web/inquiries/:id/status
     */
    async updateStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const { status } = req.body;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid inquiry ID"
                });
            }

            if (!status || !isValidInquiryStatus(status)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid status value"
                });
            }

            // Fetch inquiry
            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            // Validate transition
            if (!validateInquiryTransition(inquiry.status as InquiryStatus, status as InquiryStatus)) {
                throw new InvalidTransitionError(inquiry.status as InquiryStatus, status as InquiryStatus);
            }

            // Store previous status for event log
            const previousStatus = inquiry.status;

            // Update status
            inquiry.status = status as InquiryStatus;
            await inquiry.save();

            // Log status change event
            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.STATUS_CHANGE,
                req.user!.id,
                {
                    previousValue: previousStatus,
                    newValue: status
                }
            );

            await this.notifyInquiryParticipants({
                inquiry,
                actorId: req.user!.id,
                type: NotificationTypes.INQUIRY_STATUS_CHANGED,
                title: "Inquiry status updated",
                message: `Inquiry moved from ${previousStatus} to ${status}.`,
                payload: { previousStatus, status },
            });

            res.json({
                success: true,
                data: inquiry,
                message: `Status updated to ${status}`
            });
        } catch (error: any) {
            if (error instanceof InvalidTransitionError) {
                return res.status(400).json({
                    success: false,
                    message: error.message
                });
            }
            next(error);
        }
    }

    /**
     * Update inquiry details (responsibilities/specifications/context)
     * PATCH /api/v1/web/inquiries/:id
     */
    async update(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }

            const context: InquiryAccessContext = this.buildAccessContext(req);
            if (!canAccessInquiry(inquiry as any, context)) {
                return res.status(403).json({ success: false, message: "Access denied" });
            }
            const roleLower = String(req.user?.role || "").toLowerCase();
            const isAdminUser = roleLower === "admin";
            const previousSupplierOperatorId = String((inquiry as any).supplierOperatorId || "");
            const previousDealCloserOperatorId = String((inquiry as any).dealCloserOperatorId || "");
            const previousHandlerOperatorId = String((inquiry as any).handlerOperatorId || "");
            const actorCompanyNames = await this.companyDisclosureNames(context.associateCompanyId);
            const buyerCompanyNames = await this.associateDisclosureNames((inquiry as any).buyerAssociateId);
            const contributor = this.tradeInputContributor(req, inquiry);

            if (typeof req.body?.specifications !== "undefined") {
                const violation = this.disclosureViolation(req.body.specifications, buyerCompanyNames);
                if (violation) {
                    return res.status(400).json({
                        success: false,
                        message: violation.message,
                    });
                }
                (inquiry as any).specifications = req.body.specifications;
                this.setTradeInputAttribution(inquiry, "specifications", contributor);
            }
            const sharedTradeViolation = this.disclosureViolation(req.body?.packagingSpecifications, actorCompanyNames)
                || this.disclosureViolation(req.body?.executionContext?.routeNotes, actorCompanyNames);
            if (sharedTradeViolation) {
                return res.status(400).json({ success: false, message: sharedTradeViolation.message });
            }
            if (typeof req.body?.responsibilityPlan === "object") {
                (inquiry as any).responsibilityPlan = req.body.responsibilityPlan || {};
            }
            if (typeof req.body?.executionContext === "object") {
                const mergedContext: any = {
                    ...(inquiry as any).executionContext,
                    ...(req.body.executionContext || {}),
                };
                const tradeType = String(mergedContext.tradeType || "DOMESTIC").toUpperCase() === "INTERNATIONAL"
                    ? "INTERNATIONAL"
                    : "DOMESTIC";
                mergedContext.tradeType = tradeType;
                (inquiry as any).executionContext = mergedContext;
                if (Object.prototype.hasOwnProperty.call(req.body.executionContext || {}, "routeNotes")) {
                    this.setTradeInputAttribution(inquiry, "routeNotes", contributor);
                }
            }
            if (typeof req.body?.packagingSpecifications !== "undefined") {
                (inquiry as any).packagingSpecifications = String(req.body.packagingSpecifications || "");
                this.setTradeInputAttribution(inquiry, "packagingSpecifications", contributor);
            }
            if (
                typeof req.body?.preferredIncoterm !== "undefined" ||
                typeof req.body?.paymentTermId !== "undefined"
            ) {
                if ((inquiry as any).order) {
                    return res.status(409).json({
                        success: false,
                        message: "Trade terms cannot be changed after order conversion.",
                    });
                }

                const preferredIncotermId = req.body?.preferredIncoterm == null
                    ? ""
                    : String(req.body.preferredIncoterm).trim();
                const paymentTermId = req.body?.paymentTermId == null
                    ? ""
                    : String(req.body.paymentTermId).trim();

                const currentIncotermId = String((inquiry as any).preferredIncoterm || "");
                const currentPaymentTermId = String((inquiry as any).paymentTermId || "");
                const nextIncotermId = typeof req.body?.preferredIncoterm !== "undefined" ? preferredIncotermId : currentIncotermId;
                const nextPaymentTermId = typeof req.body?.paymentTermId !== "undefined" ? paymentTermId : currentPaymentTermId;
                const incotermChanged = nextIncotermId !== currentIncotermId;
                const paymentTermChanged = nextPaymentTermId !== currentPaymentTermId;

                if ((incotermChanged || paymentTermChanged) && nextIncotermId && nextPaymentTermId && Types.ObjectId.isValid(nextIncotermId) && Types.ObjectId.isValid(nextPaymentTermId)) {
                    const [nextIncoterm, nextPaymentTerm]: any[] = await Promise.all([
                        IncotermModel.findById(nextIncotermId).lean(),
                        PaymentTermModel.findById(nextPaymentTermId).lean(),
                    ]);
                    if (!nextIncoterm || nextIncoterm.isActive === false) {
                        return res.status(400).json({ success: false, message: "Select an active Incoterm." });
                    }
                    if (!nextPaymentTerm || nextPaymentTerm.isActive === false) {
                        return res.status(400).json({ success: false, message: "Select an active payment term." });
                    }
                    const applicable = Array.isArray(nextPaymentTerm.applicableIncoterms)
                        ? nextPaymentTerm.applicableIncoterms.map((value: any) => String(value).toUpperCase())
                        : [];
                    if (!applicable.includes(String(nextIncoterm.code || "").toUpperCase())) {
                        return res.status(400).json({ success: false, message: "The selected payment term is not available for this Incoterm." });
                    }
                }

                if (typeof req.body?.preferredIncoterm !== "undefined") {
                    if (preferredIncotermId && !Types.ObjectId.isValid(preferredIncotermId)) {
                        return res.status(400).json({ success: false, message: "Invalid preferredIncoterm" });
                    }
                    if (preferredIncotermId && incotermChanged) {
                        const selectedIncoterm: any = await IncotermModel.findById(preferredIncotermId).select("isActive").lean();
                        if (!selectedIncoterm) return res.status(400).json({ success: false, message: "Selected Incoterm was not found." });
                        if (selectedIncoterm.isActive === false) return res.status(400).json({ success: false, message: "Selected Incoterm is inactive." });
                    }
                    (inquiry as any).preferredIncoterm = preferredIncotermId || null;
                }

                if (typeof req.body?.paymentTermId !== "undefined") {
                    if (paymentTermId && !Types.ObjectId.isValid(paymentTermId)) {
                        return res.status(400).json({ success: false, message: "Invalid paymentTermId" });
                    }
                    if (paymentTermId && paymentTermChanged) {
                        const selectedPaymentTerm: any = await PaymentTermModel.findById(paymentTermId).select("isActive").lean();
                        if (!selectedPaymentTerm) return res.status(400).json({ success: false, message: "Selected payment term was not found." });
                        if (selectedPaymentTerm.isActive === false) return res.status(400).json({ success: false, message: "Selected payment term is inactive." });
                    }
                    (inquiry as any).paymentTermId = paymentTermId || null;
                }
            }
            if (Array.isArray(req.body?.inlandTransportSegments)) {
                (inquiry as any).inlandTransportSegments = req.body.inlandTransportSegments.map((segment: any) => ({
                    label: String(segment?.label || "").trim(),
                    from: String(segment?.from || "").trim(),
                    to: String(segment?.to || "").trim(),
                }));
                this.setTradeInputAttribution(inquiry, "inlandTransportSegments", contributor);
            }
            if (typeof req.body?.supplierOperatorId !== "undefined") {
                if (!isAdminUser) {
                    return res.status(403).json({ success: false, message: "Only admins can change supplier operator assignment." });
                }
                (inquiry as any).supplierOperatorId = req.body.supplierOperatorId || null;
            }
            if (typeof req.body?.dealCloserOperatorId !== "undefined") {
                if (!isAdminUser) {
                    return res.status(403).json({ success: false, message: "Only admins can change deal closer assignment." });
                }
                (inquiry as any).dealCloserOperatorId = req.body.dealCloserOperatorId || null;
            }
            if (typeof req.body?.handlerOperatorId !== "undefined") {
                if (!isAdminUser) {
                    return res.status(403).json({ success: false, message: "Only admins can change handler assignment." });
                }
                const handlerId = req.body.handlerOperatorId || null;
                (inquiry as any).handlerOperatorId = handlerId;
                if (handlerId) {
                    (inquiry as any).pendingHandlerStatus = "NONE";
                    (inquiry as any).pendingHandlerOperatorId = null;
                    (inquiry as any).pendingHandlerRequestedAt = null;
                    (inquiry as any).pendingHandlerRequestedBy = null;
                }
            }
            if (typeof req.body?.importDeliveryMode !== "undefined") {
                const isImport = String((inquiry as any)?.sourceType || "").toUpperCase() === "IMPORT" || Boolean((inquiry as any)?.importListingId);
                if (!isImport) {
                    return res.status(400).json({ success: false, message: "importDeliveryMode is only allowed for import enquiries." });
                }
                const mode = String(req.body.importDeliveryMode || "").toUpperCase();
                if (mode && !["PORT_PICKUP", "OBAOL_SERVICE"].includes(mode)) {
                    return res.status(400).json({ success: false, message: "Invalid importDeliveryMode value." });
                }
                (inquiry as any).importDeliveryMode = mode || null;
            }
            if (Array.isArray(req.body?.history)) {
                (inquiry as any).history = req.body.history;
            }

            await inquiry.save();

            const nextSupplierOperatorId = String((inquiry as any).supplierOperatorId || "");
            const nextDealCloserOperatorId = String((inquiry as any).dealCloserOperatorId || "");
            const nextHandlerOperatorId = String((inquiry as any).handlerOperatorId || "");
            if (
                isAdminUser &&
                (
                    previousSupplierOperatorId !== nextSupplierOperatorId ||
                    previousDealCloserOperatorId !== nextDealCloserOperatorId ||
                    previousHandlerOperatorId !== nextHandlerOperatorId
                )
            ) {
                await createInquiryEvent(
                    inquiry._id,
                    InquiryEventType.UPDATED,
                    req.user!.id,
                    {
                        metadata: {
                            action: "OPERATOR_ASSIGNMENTS_UPDATED",
                            previousSupplierOperatorId,
                            previousDealCloserOperatorId,
                            previousHandlerOperatorId,
                            nextSupplierOperatorId,
                            nextDealCloserOperatorId,
                            nextHandlerOperatorId,
                        }
                    }
                );
                await this.notifyInquiryParticipants({
                    inquiry,
                    actorId: req.user!.id,
                    type: NotificationTypes.INQUIRY_ASSIGNED,
                    title: "Operator assignments updated",
                    message: "Admin updated operator assignments for this inquiry.",
                    payload: {
                        inquiryId: inquiry._id,
                        nextSupplierOperatorId,
                        nextDealCloserOperatorId,
                        nextHandlerOperatorId,
                    },
                    priority: "high",
                });
            }
            return res.status(200).json({ success: true, data: inquiry, message: "Inquiry updated" });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Update inquiry workflow stage (additive workflow, no status mutation)
     * PATCH /api/v1/web/inquiries/:id/workflow-stage
     */
    async updateWorkflowStage(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const workflowStage = String(req.body?.workflowStage || "").trim().toUpperCase();

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }

            await ensureDefaultFlowRules();
            const stageRule = await FlowRuleModel.findOne({
                flowType: "TRADE_ENQUIRY",
                stageKey: workflowStage,
                isDeleted: { $ne: true },
                isActive: true,
            }).lean();
            if (!stageRule) {
                return res.status(400).json({ success: false, message: "Invalid or inactive workflow stage" });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }

            const requiredActions = Array.isArray((stageRule as any)?.requiredActions)
                ? (stageRule as any).requiredActions
                : [];
            const requiredActionMode = String((stageRule as any)?.requiredActionMode || "ALL").toUpperCase();

            const isActionSatisfied = (action: string) => isInquiryActionSatisfied(inquiry, action);

            if (requiredActions.length) {
                const missingActions = requiredActions.filter((action: string) => !isActionSatisfied(action));
                if (requiredActionMode === "ANY") {
                    const anySatisfied = requiredActions.some((action: string) => isActionSatisfied(action));
                    if (!anySatisfied) {
                        return res.status(400).json({
                            success: false,
                            message: `At least one required action must be completed: ${requiredActions.join(", ")}`,
                        });
                    }
                } else if (missingActions.length) {
                    return res.status(400).json({
                        success: false,
                        message: `Required actions missing: ${missingActions.join(", ")}`,
                    });
                }
            }

            const tradeType = String((inquiry as any)?.executionContext?.tradeType || "DOMESTIC").toUpperCase();
            const requiredRules = await DocumentRuleModel.find({
                isDeleted: { $ne: true },
                isActive: true,
                stageType: "INQUIRY",
                stageKey: workflowStage,
                isRequired: true,
                tradeType: { $in: [tradeType, "BOTH"] },
            }).lean();

            if (requiredRules.length > 0) {
                const requiredTypes: string[] = Array.from(
                    new Set(requiredRules.map((r: any) => String(r.docType || "")))
                ).filter(Boolean);
                const missingDocs: string[] = [];
                for (const type of requiredTypes) {
                    const count = await TradeDocumentModel.countDocuments({
                        enquiryId: inquiry._id,
                        type,
                        isDeleted: { $ne: true },
                    });
                    if (count <= 0) missingDocs.push(String(type));
                }
                if (missingDocs.length > 0) {
                    return res.status(400).json({
                        success: false,
                        message: `Required documents missing for ${workflowStage}: ${missingDocs.join(", ")}.`,
                    });
                }
            }

            // Auto-create order when workflow reaches a stage that triggers it
            if ((stageRule as any).triggersOrderCreation) {
                if (!inquiry.sellerAcceptedAt || !inquiry.buyerConfirmedAt) {
                    return res.status(400).json({
                        success: false,
                        message: "Supplier acceptance and buyer confirmation are required before order confirmation"
                    });
                }
                if (!(inquiry as any).responsibilitiesFinalizedAt) {
                    return res.status(400).json({
                        success: false,
                        message: "Responsibilities must be finalized before order confirmation"
                    });
                }
                const responsibilityPlan: any = (inquiry as any).responsibilityPlan || {};
                const requiredKeys = [
                    "procurementBy",
                    "certificateBy",
                    "transportBy",
                    "shippingBy",
                    "packagingBy",
                    "qualityTestingBy"
                ];
                const allowedOwners = new Set(["buyer", "seller", "obaol"]);
                const isPlanComplete = requiredKeys.every((k) => allowedOwners.has(String(responsibilityPlan?.[k] || "")));
                if (!isPlanComplete) {
                    return res.status(400).json({
                        success: false,
                        message: "Responsibilities must be finalized before order confirmation"
                    });
                }

                if (!(inquiry as any).order) {
                    const executionTasks = Array.isArray((inquiry as any).executionInquiries)
                        ? (inquiry as any).executionInquiries
                        : [];
                    const inlandTransportInstances = executionTasks
                        .filter((task: any) => String(task?.type || "").toUpperCase() === "TRANSPORTATION")
                        .map((task: any, index: number) => ({
                            type: "INLAND_TRANSPORTATION",
                            instanceKey: String(task?._id || `SEGMENT_${index + 1}`),
                            label: String(task?.details?.segmentLabel || task?.title || "").trim() || `Inland Transportation ${index + 1}`,
                        }));
                    const paymentTermId = (inquiry as any).paymentTermId ? new Types.ObjectId(String((inquiry as any).paymentTermId)) : null;
                    if (!paymentTermId) return res.status(400).json({ success: false, message: "Payment terms must be agreed before conversion" });
                    if (!(inquiry as any)?.executionContext?.tradeType) return res.status(400).json({ success: false, message: "Execution context must be finalized before conversion" });
                    const incotermId = (inquiry as any).preferredIncoterm
                        ? new Types.ObjectId(String((inquiry as any).preferredIncoterm))
                        : null;
                    const tradeType = String((inquiry as any)?.executionContext?.tradeType || "DOMESTIC").toUpperCase();
                    const dealSnapshot = await buildDealSnapshot(inquiry._id, "CONVERSION");
                    const paymentPlan = await buildPaymentPlanFromTermId(paymentTermId, tradeType, dealSnapshot?.commercial);
                    const paymentPlanError = validatePaymentPlan(paymentPlan);
                    if (paymentPlanError) return res.status(400).json({ success: false, message: paymentPlanError });
                        const createdOrder = await OrderModel.create({
                            enquiry: inquiry._id,
                            participantCompanyIds: await AssociateReferralService.getParticipantCompanyIds(inquiry),
                            responsibilities: responsibilityPlan,
                            paymentTermId,
                            incotermId,
                            paymentPlan,
                            dealSnapshot,
                            subflowInstances: inlandTransportInstances,
                            supplierOperatorId: (inquiry as any).supplierOperatorId || null,
                            dealCloserOperatorId: (inquiry as any).dealCloserOperatorId || null,
                            handlerOperatorId: (inquiry as any).handlerOperatorId || null,
                        });
                    await InventoryReservationModel.updateMany(
                        { enquiryId: inquiry._id, status: "RESERVED", isDeleted: { $ne: true } },
                        { $set: { orderId: createdOrder._id } }
                    );
                    await TradeDocumentModel.updateMany(
                        { enquiryId: inquiry._id, isDeleted: { $ne: true } },
                        { $set: { orderId: createdOrder._id } }
                    );
                    (inquiry as any).order = createdOrder._id;
                }
            }

            (inquiry as any).workflowStage = workflowStage;
            await inquiry.save();

            return res.json({ success: true, data: inquiry, message: "Workflow stage updated" });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Request volunteer as handler (supplier owner/deal closer only)
     * POST /api/v1/web/inquiries/:id/handler-volunteer
     */
    async requestHandlerVolunteer(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }

            const roleLower = String(req.user?.role || "").toLowerCase();
            if (!(roleLower === "operator" || roleLower === "team")) {
                return res.status(403).json({ success: false, message: "Only operators can volunteer as handler." });
            }

            const actorId = String(req.user?.id || "");
            const supplierId = String((inquiry as any).supplierOperatorId || "");
            const closerId = String((inquiry as any).dealCloserOperatorId || "");
            if (actorId !== supplierId && actorId !== closerId) {
                return res.status(403).json({ success: false, message: "Only current supplier owner or deal closer can volunteer as handler." });
            }

            (inquiry as any).pendingHandlerOperatorId = req.user!.id;
            (inquiry as any).pendingHandlerRequestedBy = req.user!.id;
            (inquiry as any).pendingHandlerRequestedAt = new Date();
            (inquiry as any).pendingHandlerStatus = "PENDING";
            await inquiry.save();

            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.UPDATED,
                req.user!.id,
                {
                    metadata: { action: "HANDLER_VOLUNTEER_REQUESTED", operatorId: req.user!.id }
                }
            );

            await this.notifyInquiryParticipants({
                inquiry,
                actorId: req.user!.id,
                type: NotificationTypes.GENERAL_MESSAGE,
                title: "Handler volunteer request",
                message: "A handler volunteer request is pending admin approval.",
                payload: { inquiryId: inquiry._id, volunteerOperatorId: req.user!.id },
                priority: "medium",
            });

            return res.status(200).json({ success: true, data: inquiry, message: "Handler volunteer request submitted for admin approval." });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Approve/reject handler volunteer request (admin only)
     * PATCH /api/v1/web/inquiries/:id/handler-volunteer
     */
    async reviewHandlerVolunteer(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const action = String(req.body?.action || "").trim().toLowerCase();
            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, message: "Invalid inquiry ID" });
            }
            const roleLower = String(req.user?.role || "").toLowerCase();
            if (roleLower !== "admin") {
                return res.status(403).json({ success: false, message: "Only admins can review handler volunteer requests." });
            }
            if (!["approve", "reject"].includes(action)) {
                return res.status(400).json({ success: false, message: "Invalid action. Use approve or reject." });
            }

            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({ success: false, message: "Inquiry not found" });
            }

            const pendingOperatorId = (inquiry as any).pendingHandlerOperatorId;
            const pendingStatus = String((inquiry as any).pendingHandlerStatus || "NONE").toUpperCase();
            if (!pendingOperatorId || pendingStatus !== "PENDING") {
                return res.status(400).json({ success: false, message: "No pending handler volunteer request to review." });
            }

            if (action === "approve") {
                (inquiry as any).handlerOperatorId = pendingOperatorId;
                (inquiry as any).pendingHandlerStatus = "NONE";
                (inquiry as any).pendingHandlerOperatorId = null;
                (inquiry as any).pendingHandlerRequestedAt = null;
                (inquiry as any).pendingHandlerRequestedBy = null;

                await createInquiryEvent(
                    inquiry._id,
                    InquiryEventType.UPDATED,
                    req.user!.id,
                    {
                        metadata: { action: "HANDLER_VOLUNTEER_APPROVED", operatorId: String(pendingOperatorId) }
                    }
                );
                await this.notifyInquiryParticipants({
                    inquiry,
                    actorId: req.user!.id,
                    type: NotificationTypes.GENERAL_MESSAGE,
                    title: "Handler request approved",
                    message: "Admin approved the handler volunteer request.",
                    payload: { inquiryId: inquiry._id, operatorId: String(pendingOperatorId) },
                    priority: "high",
                });
            } else {
                (inquiry as any).pendingHandlerStatus = "REJECTED";
                (inquiry as any).pendingHandlerOperatorId = null;
                (inquiry as any).pendingHandlerRequestedAt = null;
                (inquiry as any).pendingHandlerRequestedBy = null;
                await createInquiryEvent(
                    inquiry._id,
                    InquiryEventType.UPDATED,
                    req.user!.id,
                    {
                        metadata: { action: "HANDLER_VOLUNTEER_REJECTED" }
                    }
                );
            }

            await inquiry.save();
            return res.status(200).json({ success: true, data: inquiry, message: action === "approve" ? "Volunteer request approved." : "Volunteer request rejected." });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Assign operator to inquiry (admin only)
     * PATCH /api/v1/web/inquiries/:id/assign
     */
    async assignOperator(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;
            const { operatorId } = req.body;

            // Admin-only check
            if (req.user!.role !== UserRole.ADMIN) {
                return res.status(403).json({
                    success: false,
                    message: "Only admins can assign operators"
                });
            }

            if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(operatorId)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid ID"
                });
            }

            // Fetch inquiry
            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            // Store previous assignment
            const previousOperator = (inquiry as any).supplierOperatorId?.toString() || null;

            // Update supply ownership operator
            (inquiry as any).supplierOperatorId = new Types.ObjectId(operatorId);
            await inquiry.save();

            // Log assignment event
            await createInquiryEvent(
                inquiry._id,
                InquiryEventType.ASSIGNED,
                req.user!.id,
                {
                    previousValue: previousOperator,
                    newValue: operatorId
                }
            );

            await inquiry.populate("supplierOperatorId", "name email");

            await this.notifyInquiryParticipants({
                inquiry,
                actorId: req.user!.id,
                type: NotificationTypes.INQUIRY_ASSIGNED,
                title: "Supply ownership operator updated",
                message: "Supply ownership operator has been assigned for this inquiry.",
                payload: { previousOperator, operatorId },
                priority: "high",
            });

            res.json({
                success: true,
                data: inquiry,
                message: "Supply ownership operator assigned successfully"
            });
        } catch (error: any) {
            next(error);
        }
    }

    /**
     * Get inquiry event history (admin/assigned operator only)
     * GET /api/v1/web/inquiries/:id/events
     */
    async getEvents(req: Request, res: Response, next: NextFunction) {
        try {
            const { id } = req.params;

            if (!Types.ObjectId.isValid(id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid inquiry ID"
                });
            }

            // Fetch inquiry to check access
            const inquiry = await InquiryModel.findById(id);
            if (!inquiry) {
                return res.status(404).json({
                    success: false,
                    message: "Inquiry not found"
                });
            }

            // Only admin or assigned operator can view events
            const isAdmin = req.user!.role === UserRole.ADMIN;
            const isAssignedOperator =
                (req.user!.role === UserRole.OPERATOR || req.user!.role === "team") &&
                (
                    (inquiry as any).supplierOperatorId?.toString() === req.user!.id ||
                    (inquiry as any).dealCloserOperatorId?.toString() === req.user!.id ||
                    (inquiry as any).handlerOperatorId?.toString() === req.user!.id
                );

            if (!isAdmin && !isAssignedOperator) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied"
                });
            }

            // Fetch events
            const events = await InquiryEventModel.find({ inquiryId: id })
                .sort({ createdAt: -1 })
                .populate("performedBy", "name email role");

            res.json({
                success: true,
                data: events
            });
        } catch (error: any) {
            next(error);
        }
    }
}
