import { NextFunction, Request, Response } from "express";
import { Types } from "mongoose";
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { DOCUMENT_TERM_FIELDS, DOCUMENT_TERM_MAX_LENGTH, DocumentTermModel } from "../database/models/documentTerm";
import { TradeDocumentModel } from "../database/models/tradeDocument";
import { DocumentSequenceModel } from "../database/models/documentSequence";
import { InquiryModel } from "../database/models/enquiry";
import { OrderModel } from "../database/models/order";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { AssociateModel } from "../database/models/associate";
import { CommercialCustomerModel } from "../database/models/commercialDocument";
import { ensureDefaultDocumentTemplate, resolveTemplateForRender } from "../utils/documentTemplates";
import { DocumentTemplateModel } from "../database/models/documentTemplate";
import { renderDocumentHtml, renderDocumentPdf } from "../services/documentRenderService";
import { IInquiry } from "../interfaces/enquiry";
import { DocumentRuleModel } from "../database/models/documentRule";
import { applyPaymentPlanDocUpdate, buildPaymentPlanFromTermId } from "../utils/paymentPlan";
import { FlowRuleModel } from "../database/models/flowRule";
import { ensureDefaultFlowRules } from "../utils/flowRules";
import { getCalculationConfig } from "../utils/calculationConfig";
import path from "path";
import { DocumentExtractionJobModel } from "../database/models/documentExtractionJob";
import { processDocumentExtraction } from "../services/documentExtractionService";
import { DocumentConversionRuleModel } from "../database/models/documentConversionRule";
import { prepareExternalOrder } from "../services/orders/externalOrder.service";
import { buildExternalDealSnapshot, validatePaymentPlan } from "../services/orders/dealSnapshot.service";
import { buildTradeDocumentEmail } from "../utils/emailTemplates/tradeDocumentEmail";
import { sendTradeDocumentEmail, tradeDocumentSender } from "../utils/mailer";
import { TradeDocumentDecisionOtpModel } from "../database/models/tradeDocumentDecisionOtp";
import { resolvePublicFrontendUrl } from "../utils/publicFrontendUrl";
import { getObjectBuffer, getObjectStream, putObject } from "../services/objectStorageService";
import { featureFlags } from "../config/featureFlags";
import { notificationService } from "../services/notificationService";
import { NotificationEntityTypes, NotificationTypes } from "../constants/notificationTypes";
import { obaolConfigMessage, resolveObaolCompany } from "../utils/obaolCompanyConfig";
import { DocumentEmailDeliveryModel } from "../database/models/documentEmailDelivery";
import { OperatorModel } from "../database/models/operator";
import { AdminModel } from "../database/models/admin";
import { WhatsappDeliveryModel } from "../database/models/whatsappDelivery";
import { sendWhatsappTemplate, uploadWhatsappPdf, usableWhatsappConnection } from "../services/whatsappService";
import { normalizePhoneInput } from "../utils/phone";
import { audienceScopeForDirection, isCompleteDocumentPair, PAIRED_TRADE_DOCUMENT_DIRECTIONS, PAIRED_TRADE_DOCUMENT_TYPES } from "../utils/pairedTradeDocuments";
import { SignatureModel } from "../database/models/signature";
import { consumeAuthorizationIntent } from "../services/authorizationIntentService";
import { sensitiveDocumentPayload } from "../utils/sensitiveDocumentAuthorization";
import { buildQuotationSignatureWarning, MissingQuotationSignature } from "../utils/quotationSignatureDisclosure";
import { effectiveDocumentStatus, normalizeDocumentStatus } from "../utils/documentStatus";

const normalizeRole = (value: unknown) => String(value || "").trim().toLowerCase();
const isAdminRole = (role: string) => role === "admin";
const isOperatorRole = (role: string) => role === "operator" || role === "team";
const isAssociateRole = (role: string) => role === "associate";
const directAssignedCompanyIds = async (userId: unknown) => {
  if (!Types.ObjectId.isValid(String(userId || ""))) return [] as Types.ObjectId[];
  return AssociateCompanyModel.distinct("_id", {
    assignedOperator: new Types.ObjectId(String(userId)),
    isDeleted: { $ne: true },
  }) as Promise<Types.ObjectId[]>;
};
const documentCompanyScope = (companyIds: Types.ObjectId[]) => ({
  $or: [
    { ownerCompanyId: { $in: companyIds } },
    { "buyer.companyId": { $in: companyIds } },
    { "seller.companyId": { $in: companyIds } },
  ],
});
const documentMatchesCompanyIds = (doc: any, companyIds: Types.ObjectId[]) => {
  const allowed = new Set(companyIds.map(String));
  return [doc?.ownerCompanyId, doc?.buyer?.companyId, doc?.seller?.companyId].some((value) => allowed.has(String(value || "")));
};
const canAccessSharedDocument = async (req: Request, doc: any) => {
  const role = normalizeRole(req.user?.role);
  const userId = String(req.user?.id || "");
  if (!userId) return false;
  if (isAdminRole(role)) return true;
  if (isOperatorRole(role)) return documentMatchesCompanyIds(doc, await directAssignedCompanyIds(userId));
  if (!isAssociateRole(role)) return false;
  const associate: any = Types.ObjectId.isValid(userId)
    ? await AssociateModel.findById(userId).select("associateCompany").lean()
    : null;
  const companyId = String(associate?.associateCompany || "");
  return [doc?.buyer?.associateId, doc?.seller?.associateId].some((value) => String(value || "") === userId)
    || Boolean(companyId && [doc?.ownerCompanyId, doc?.buyer?.companyId, doc?.seller?.companyId].some((value) => String(value || "") === companyId));
};
const operatorCanAccessCompany = async (req: Request, companyId: unknown) => {
  if (!Types.ObjectId.isValid(String(companyId || ""))) return false;
  return Boolean(await AssociateCompanyModel.exists({
    _id: companyId,
    assignedOperator: req.user?.id,
    isDeleted: { $ne: true },
  }));
};
const round2 = (value: number) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
const formatMoney = (value: unknown, currency = "INR") => `${currency} ${new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value || 0))}`;
const documentLabelForWhatsapp = (value: unknown) => String(value || "Document").replace(/_/g, " ").toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());
const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");
const invitationToken = (documentId: unknown, idempotencyKey: string) => createHmac("sha256", String(process.env.JWT_SECRET || "obaol-invitation-secret")).update(`${documentId}:${idempotencyKey}`).digest("hex");
const decisionSecretHash = (value: string, documentId: unknown) => createHmac("sha256", String(process.env.JWT_SECRET || "obaol-decision-secret")).update(`${documentId}:${value}`).digest("hex");
const secureHashEqual = (left: string, right: string) => {
  const a = Buffer.from(left, "hex"), b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};
const maskedEmail = (value: string) => {
  const [name, domain] = String(value || "").split("@");
  if (!name || !domain) return "the invited email";
  return `${name.slice(0, 2)}${"*".repeat(Math.max(2, name.length - 2))}@${domain}`;
};

const activityTimeline = (events: any[] = []) => events.map((event: any) => ({
  action: String(event?.action || ""),
  createdAt: event?.createdAt || null,
  actorRole: event?.actorRole ? String(event.actorRole) : null,
})).filter((event: any) => event.action);

const exposeDocument = (row: any, includeActivity = true) => {
  const doc = row?.toObject ? row.toObject() : { ...row };
  delete doc.inviteTokenHash;
  delete doc.inviteIdempotencyKey;
  delete doc.finalizedObjectKey;
  doc.hasIssuerSignature = Boolean(doc.issuerSignatureSnapshot?.imageDataUrl);
  if (doc.issuerSignatureSnapshot) delete doc.issuerSignatureSnapshot.imageDataUrl;
  const events = Array.isArray(doc.auditEvents) ? doc.auditEvents : [];
  delete doc.auditEvents;
  if (includeActivity) doc.activityTimeline = activityTimeline(events);
  const amountPaid = round2((doc.payments || []).reduce((sum: number, payment: any) => sum + Number(payment?.amount || 0), 0));
  const total = Number(doc?.totals?.grandTotal || 0);
  const balanceDue = Math.max(0, round2(total - amountPaid));
  const overdue = Boolean(doc.dueDate && new Date(doc.dueDate).getTime() < Date.now() && balanceDue > 0);
  doc.amountPaid = amountPaid;
  doc.balanceDue = balanceDue;
  doc.paymentStatus = balanceDue <= 0 && total > 0 ? "PAID" : amountPaid > 0 ? "PARTIALLY_PAID" : overdue ? "OVERDUE" : "UNPAID";
  doc.number = doc.documentNumber;
  const directionParties: Record<string, { issuer: any; recipient: any }> = {
    BUYER_TO_OBAOL: { issuer: doc.buyer, recipient: doc.seller },
    OBAOL_TO_SELLER: { issuer: doc.buyer, recipient: doc.seller },
    SELLER_TO_OBAOL: { issuer: doc.seller, recipient: doc.buyer },
    OBAOL_TO_BUYER: { issuer: doc.seller, recipient: doc.buyer },
  };
  const directed = directionParties[String(doc.direction || "")];
  const recipientParty = directed?.recipient || (["PURCHASE_ORDER", "GOODS_RECEIPT"].includes(String(doc.type || "")) ? doc.seller : doc.buyer);
  const issuerParty = directed?.issuer || (["PURCHASE_ORDER", "GOODS_RECEIPT"].includes(String(doc.type || "")) ? doc.buyer : doc.seller);
  doc.recipient = { ...(recipientParty || {}), billingAddress: recipientParty?.address || "" };
  doc.issuer = { ...(issuerParty || {}), billingAddress: issuerParty?.address || "" };
  doc.items = (doc.lineItems || []).map((item: any) => ({ ...item, description: item.description || item.productName || "", quantity: item.quantity || item.quantityMT || item.quantityKG || 0, unitPrice: item.unitPrice || item.ratePerKg || 0, subtotal: item.amount || 0 }));
  doc.currency = doc.totals?.currency || "INR";
  doc.subtotal = doc.totals?.subtotal || 0;
  doc.taxAmount = doc.totals?.taxAmount || 0;
  doc.discountAmount = doc.totals?.discountAmount || 0;
  doc.total = doc.totals?.grandTotal || 0;
  doc.notes = doc.terms?.notes || "";
  if (["BILL_OF_LADING", "AIR_WAYBILL"].includes(String(doc.type || ""))) {
    doc.authorityLabel = doc.sourceMode !== "UPLOADED" ? "OBAOL draft" : doc.verifiedStatus === "VERIFIED" ? "Verified carrier original" : doc.verifiedStatus === "REJECTED" ? "Rejected upload" : "Carrier original — pending verification";
  }
  return doc;
};

const exposeSharedDocument = (row: any) => {
  const doc = exposeDocument(row, false);
  for (const key of ["ownerCompanyId", "customerId", "createdBy", "uploadedBy", "enquiryId", "orderId", "inventoryReservationId", "legacyCommercialDocumentId", "demoCreatedBy"]) delete doc[key];
  const publicParty = (party: any) => { const value = { ...(party || {}) }; delete value.associateId; delete value.companyId; return value; };
  doc.buyer = publicParty(doc.buyer); doc.seller = publicParty(doc.seller); doc.recipient = publicParty(doc.recipient); doc.issuer = publicParty(doc.issuer);
  return doc;
};

const STUDIO_TYPES = new Set([
  "LOI", "QUOTATION", "PROFORMA_INVOICE", "INVOICE", "PURCHASE_ORDER",
  "SALES_CONTRACT", "PACKING_LIST", "QUALITY_CERTIFICATE", "INSPECTION_CERTIFICATE",
  "PHYTOSANITARY_CERTIFICATE", "FUMIGATION_CERTIFICATE", "BILL_OF_LADING", "AIR_WAYBILL",
  "INSURANCE_CERTIFICATE", "PAYMENT_ADVICE", "LORRY_RECEIPT", "LCL_DRAFT", "SHIPPING_BILL",
  "CERTIFICATE_OF_ORIGIN", "DISPATCH_CHALLAN", "BILL_OF_ENTRY", "CUSTOMS_CLEARANCE", "GOODS_RECEIPT",
]);
const SELLER_RECIPIENT_TYPES = new Set(["PURCHASE_ORDER", "GOODS_RECEIPT"]);
const pairIsComplete = async (doc: any) => {
  if (!PAIRED_TRADE_DOCUMENT_TYPES.has(String(doc?.type || "")) || !doc?.pairGroupId) return normalizeDocStatus(doc?.status) !== "DRAFT";
  const rows = await TradeDocumentModel.find({ pairGroupId: doc.pairGroupId, type: doc.type, isDeleted: { $ne: true } }).select("direction status").lean();
  return isCompleteDocumentPair(String(doc.type), rows as any[]);
};
const recipientPartyRole = (type: string) => SELLER_RECIPIENT_TYPES.has(type) ? "SELLER" : "BUYER";
const exposeCustomer = (row: any) => {
  const value = row?.toObject ? row.toObject() : { ...row };
  return { ...value, recipientRole: value.recipientRole || "BOTH", source: value.linkedCompanyId ? "REFERRED_COMPANY" : "EXTERNAL_CONTACT" };
};

const cleanText = (value: unknown, max = 500) => String(value || "").trim().slice(0, max);
const standaloneDocumentData = (type: string, value: any) => {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  if (type === "PACKING_LIST") {
    const packages = Array.isArray(input.packages) ? input.packages.slice(0, 100).map((row: any) => ({
      description: cleanText(row?.description, 250), packageType: cleanText(row?.packageType, 80),
      packageCount: Math.max(0, Number(row?.packageCount || 0)), grossWeight: Math.max(0, Number(row?.grossWeight || 0)),
      netWeight: Math.max(0, Number(row?.netWeight || 0)), dimensions: cleanText(row?.dimensions, 100), marks: cleanText(row?.marks, 200),
    })) : [];
    if (!packages.length || packages.some((row: any) => !row.description || !row.packageType || row.packageCount <= 0)) throw new Error("Add at least one valid package.");
    return { shipmentReference: cleanText(input.shipmentReference, 120), authorizedSignatory: cleanText(input.authorizedSignatory, 150), packages };
  }
  if (type === "QUALITY_CERTIFICATE") {
    const tests = Array.isArray(input.tests) ? input.tests.slice(0, 100).map((row: any) => ({
      parameter: cleanText(row?.parameter, 150), result: cleanText(row?.result, 150), unit: cleanText(row?.unit, 50),
      method: cleanText(row?.method, 150), limit: cleanText(row?.limit, 100),
    })) : [];
    const data = { commodity: cleanText(input.commodity, 200), sampleId: cleanText(input.sampleId, 100), batchLot: cleanText(input.batchLot, 100), conclusion: cleanText(input.conclusion, 1000), authorizedSignatory: cleanText(input.authorizedSignatory, 150), tests };
    if (!data.commodity || !data.sampleId || !data.batchLot || !data.tests.length || data.tests.some((row: any) => !row.parameter || !row.result)) throw new Error("Complete the sample, batch and test result details.");
    return data;
  }
  if (["BILL_OF_LADING", "AIR_WAYBILL"].includes(type)) {
    const packages = Array.isArray(input.packages) ? input.packages.slice(0, 100).map((row: any) => ({
      description: cleanText(row?.description, 250), packageType: cleanText(row?.packageType, 80),
      packageCount: Math.max(0, Number(row?.packageCount || 0)), grossWeight: Math.max(0, Number(row?.grossWeight || 0)),
      netWeight: Math.max(0, Number(row?.netWeight || 0)), dimensions: cleanText(row?.dimensions, 100), marks: cleanText(row?.marks, 200),
    })) : [];
    if (!packages.length || packages.some((row: any) => !row.description || !row.packageType || row.packageCount <= 0)) throw new Error("Add at least one valid cargo package.");
    const common: any = {
      shipmentReference: cleanText(input.shipmentReference, 120), shipper: cleanText(input.shipper, 500), consignee: cleanText(input.consignee, 500),
      carrier: cleanText(input.carrier, 250), cargoDescription: cleanText(input.cargoDescription, 2000), issuePlace: cleanText(input.issuePlace, 250),
      transportIssueDate: cleanText(input.transportIssueDate, 20), authorizedSignatory: cleanText(input.authorizedSignatory, 250), packages,
    };
    const required = [common.shipper, common.consignee, common.carrier, common.cargoDescription, common.issuePlace, common.transportIssueDate, common.authorizedSignatory];
    if (required.some((field) => !field)) throw new Error("Complete the required carrier, party, routing, cargo, issue and signature details.");
    if (type === "BILL_OF_LADING") {
      Object.assign(common, {
        notifyParty: cleanText(input.notifyParty, 500), billNumber: cleanText(input.billNumber, 120), billType: cleanText(input.billType, 80), vessel: cleanText(input.vessel, 250),
        placeOfReceipt: cleanText(input.placeOfReceipt, 250), portOfLoading: cleanText(input.portOfLoading, 250), portOfDischarge: cleanText(input.portOfDischarge, 250), placeOfDelivery: cleanText(input.placeOfDelivery, 250),
        freightTerms: cleanText(input.freightTerms, 250), containerNumbers: cleanText(input.containerNumbers, 500), sealNumbers: cleanText(input.sealNumbers, 500),
        totalGrossWeight: Math.max(0, Number(input.totalGrossWeight || 0)), totalMeasurement: Math.max(0, Number(input.totalMeasurement || 0)), originalsCount: Math.max(0, Number(input.originalsCount || 0)), declarations: cleanText(input.declarations, 2000),
      });
      if (!common.billNumber || !common.vessel || !common.portOfLoading || !common.portOfDischarge || !common.freightTerms || common.totalGrossWeight <= 0) throw new Error("Complete the B/L number, vessel, ports, freight terms and gross weight.");
    } else {
      Object.assign(common, {
        issuingCarrierAgent: cleanText(input.issuingCarrierAgent, 500), airWaybillNumber: cleanText(input.airWaybillNumber, 120), originAirport: cleanText(input.originAirport, 250), destinationAirport: cleanText(input.destinationAirport, 250),
        routing: cleanText(input.routing, 500), flightNumber: cleanText(input.flightNumber, 120), flightDate: cleanText(input.flightDate, 20), handlingInstructions: cleanText(input.handlingInstructions, 2000),
        declaredValueCarriage: Math.max(0, Number(input.declaredValueCarriage || 0)), declaredValueCustoms: Math.max(0, Number(input.declaredValueCustoms || 0)), charges: cleanText(input.charges, 2000), chargeableWeight: Math.max(0, Number(input.chargeableWeight || 0)), dimensions: cleanText(input.dimensions, 500),
      });
      if (!common.issuingCarrierAgent || !common.airWaybillNumber || !common.originAirport || !common.destinationAirport || common.chargeableWeight <= 0) throw new Error("Complete the AWB number, issuing carrier, airports and chargeable weight.");
    }
    return common;
  }
  return { reference: cleanText(input.reference, 120), authorizedSignatory: cleanText(input.authorizedSignatory, 150) };
};

const approvedAssociateCompany = async (req: Request, res: Response, requireEditor = false) => {
  if (!isAssociateRole(normalizeRole(req.user?.role)) || !Types.ObjectId.isValid(String(req.user?.id || ""))) {
    res.status(403).json({ success: false, message: "A verified company account is required." });
    return null;
  }
  const associate: any = await AssociateModel.findById(req.user?.id).select("associateCompany companyRole").lean();
  if (requireEditor && associate?.companyRole === "VIEWER") {
    res.status(403).json({ success: false, message: "Reusable terms are available to document editors." });
    return null;
  }
  const company: any = associate?.associateCompany
    ? await AssociateCompanyModel.findOne({ _id: associate.associateCompany, registrationStatus: "APPROVED", isDeleted: { $ne: true } }).select("name slug email phone address gstin logo").lean()
    : null;
  if (!company) res.status(403).json({ success: false, message: "Company verification is required." });
  return company;
};

const managedDocumentCompany = async (req: Request, res: Response, requestedCompanyId?: unknown) => {
  const role = normalizeRole(req.user?.role);
  if (isAssociateRole(role)) return approvedAssociateCompany(req, res);
  if ((!isAdminRole(role) && !isOperatorRole(role)) || !Types.ObjectId.isValid(String(requestedCompanyId || ""))) {
    res.status(400).json({ success: false, message: "A valid owner company is required." });
    return null;
  }
  if (isOperatorRole(role) && !await operatorCanAccessCompany(req, requestedCompanyId)) {
    res.status(403).json({ success: false, message: "This company is not assigned to you." });
    return null;
  }
  const company: any = await AssociateCompanyModel.findOne({ _id: requestedCompanyId, isDeleted: { $ne: true } })
    .select("name slug email phone address gstin logo registrationStatus")
    .lean();
  if (!company) res.status(404).json({ success: false, message: "Owner company not found." });
  return company;
};

const resolveTermsCompany = async (req: Request, res: Response, requestedCompanyId: unknown) => {
  const company = isAssociateRole(normalizeRole(req.user?.role))
    ? await approvedAssociateCompany(req, res, true)
    : await managedDocumentCompany(req, res, requestedCompanyId);
  if (company && requestedCompanyId != null && String(requestedCompanyId) !== String(company._id)) {
    res.status(403).json({ success: false, message: "Terms are available only for a company you manage." });
    return null;
  }
  return company;
};

const snapshotParty = (row: any, associateId?: any) => ({
  associateId: associateId && Types.ObjectId.isValid(String(associateId)) ? associateId : null,
  companyId: row?._id && Types.ObjectId.isValid(String(row._id)) ? row._id : row?.linkedCompanyId || null,
  name: String(row?.name || "").trim(), contactName: String(row?.contactName || "").trim(), email: String(row?.email || "").trim().toLowerCase(),
  phone: String(row?.phone || "").trim(), address: String(row?.address || row?.billingAddress || "").trim(), gstin: String(row?.gstin || "").trim(), logo: String(row?.logo || "").trim(),
});

const issuerSignatureSnapshot = async (req: Request, ownerCompanyId: unknown, signatureId: unknown) => {
  if (!signatureId || !Types.ObjectId.isValid(String(signatureId))) return null;
  const signature: any = await SignatureModel.findOne({ _id: signatureId, status: "ACTIVE" }).select("+objectKey");
  if (!signature) return null;
  const personal = signature.ownerType === "USER" && String(signature.ownerUserId || "") === String(req.user?.id || "");
  const shared = signature.ownerType === "COMPANY" && String(signature.companyId || "") === String(ownerCompanyId || "");
  if (!personal && !shared) return null;
  const imageDataUrl = `data:image/png;base64,${(await getObjectBuffer(signature.objectKey)).toString("base64")}`;
  return { imageDataUrl, signatureId: signature._id, signatureVersion: signature.version, signatureChecksum: signature.checksum, ownerType: signature.ownerType, signerName: signature.signerName || "", signerDesignation: signature.signerDesignation || "", sourceUpdatedAt: signature.updatedAt || null, capturedAt: new Date() };
};

const commercialItems = (body: any) => {
  if (!Array.isArray(body?.items) || body.items.length < 1 || body.items.length > 100) throw new Error("Add 1 to 100 product items.");
  return body.items.map((item: any) => {
    const description = String(item?.description || item?.productName || "").trim();
    const unit = String(item?.unit || "").trim();
    const quantity = Number(item?.quantity), unitPrice = Number(item?.unitPrice), taxRate = Number(item?.taxRate || 0);
    if (!description || !unit || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) throw new Error("Check item description, unit, quantity, price and tax rate.");
    const amount = round2(quantity * unitPrice), taxAmount = round2(amount * taxRate / 100);
    return { productId: toObjectId(item?.productId), productName: description, description, quantity, quantityMT: unit.toUpperCase() === "MT" ? quantity : 0, quantityKG: unit.toUpperCase() === "KG" ? quantity : 0, unit, unitPrice, ratePerKg: unit.toUpperCase() === "KG" ? unitPrice : 0, taxRate, hsnSac: String(item?.hsnSac || "").trim(), taxableValue: amount, cessRate: Number(item?.cessRate || 0), amount, taxAmount, total: round2(amount + taxAmount) };
  });
};

const pdfEscape = (value: unknown) => String(value ?? "").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
const buildDocumentPdf = (doc: any) => {
  const rows = (doc.lineItems || []).slice(0, 18);
  const studio = doc.documentData || {};
  const letterhead = doc?.templateSnapshot?.letterheadConfig || {};
  const lines = [
    ...(letterhead?.enabled ? [`${letterhead?.name || doc.seller?.name || "OBAOL"}${letterhead?.watermark ? ` - ${letterhead.watermark}` : ""}`] : []),
    `${doc.seller?.name || "OBAOL"} - ${String(doc.type || "DOCUMENT").replace(/_/g, " ")}`,
    `Number: ${doc.documentNumber}`,
    `Issue date: ${new Date(doc.issueDate || doc.createdAt).toLocaleDateString("en-IN")}`,
    `Buyer: ${doc.buyer?.name || ""}`,
    `Seller: ${doc.seller?.name || ""}`,
    "",
    "Description | Quantity | Unit | Unit price | Tax | Total",
    ...rows.map((item: any) => `${item.description || item.productName || ""} | ${item.quantity || item.quantityMT || 0} | ${item.unit || ""} | ${item.unitPrice || item.ratePerKg || 0} | ${item.taxAmount || 0} | ${item.total || item.amount || 0}`),
    ...(doc.type === "PACKING_LIST" ? ["", `Shipment reference: ${studio.shipmentReference || ""}`, "Description | Package | Count | Gross | Net | Dimensions | Marks", ...(studio.packages || []).slice(0, 18).map((item: any) => `${item.description || ""} | ${item.packageType || ""} | ${item.packageCount || 0} | ${item.grossWeight || 0} | ${item.netWeight || 0} | ${item.dimensions || ""} | ${item.marks || ""}`)] : []),
    ...(doc.type === "QUALITY_CERTIFICATE" ? ["", `Commodity: ${studio.commodity || ""} | Sample: ${studio.sampleId || ""} | Batch/lot: ${studio.batchLot || ""}`, "Parameter | Result | Unit | Method | Limit", ...(studio.tests || []).slice(0, 18).map((item: any) => `${item.parameter || ""} | ${item.result || ""} | ${item.unit || ""} | ${item.method || ""} | ${item.limit || ""}`), `Conclusion: ${studio.conclusion || ""}`, `Authorized signatory: ${studio.authorizedSignatory || ""}`] : []),
    "",
    `Subtotal: ${formatMoney(doc.totals?.subtotal, doc.totals?.currency || "INR")}`,
    `Tax: ${formatMoney(doc.totals?.taxAmount, doc.totals?.currency || "INR")}`,
    `Discount: ${formatMoney(doc.totals?.discountAmount, doc.totals?.currency || "INR")}`,
    `Total: ${formatMoney(doc.totals?.grandTotal, doc.totals?.currency || "INR")}`,
    `Payment terms: ${doc.terms?.paymentTerms || ""}`,
    `Delivery terms: ${doc.terms?.deliveryTerms || ""}`,
    `Terms and conditions: ${doc.terms?.termsAndConditions || ""}`,
    `Notes: ${doc.terms?.notes || ""}`,
  ];
  const stream = `BT\n/F1 11 Tf\n50 790 Td\n${lines.map((line, index) => `${index ? "0 -20 Td\n" : ""}(${pdfEscape(line)}) Tj`).join("\n")}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n `).join("\n")}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
};

const documentEmailSenderName = async (req: Request) => {
  const role = normalizeRole(req.user?.role);
  if (isOperatorRole(role)) {
    const actor = await OperatorModel.findById(req.user?.id).select("name").lean();
    return actor?.name;
  }
  if (isAdminRole(role)) {
    const actor = await AdminModel.findById(req.user?.id).select("name").lean();
    return actor?.name;
  }
  const actor = await AssociateModel.findById(req.user?.id).select("name").lean();
  return actor?.name;
};

const ownedCommercialDocument = async (req: Request, res: Response, includeInvite = false, allowAdmin = false, ownerOnly = false) => {
  if (!Types.ObjectId.isValid(String(req.params.id || ""))) {
    res.status(400).json({ success: false, message: "Invalid document id." });
    return null;
  }
  const role = normalizeRole(req.user?.role);
  let issuer: any = null;
  let documentFilter: any = { _id: req.params.id, isDeleted: { $ne: true } };
  if (isOperatorRole(role)) {
    const owned: any = await TradeDocumentModel.findOne(documentFilter).select("ownerCompanyId buyer.companyId seller.companyId").lean();
    const companyIds = await directAssignedCompanyIds(req.user?.id);
    const accessible = ownerOnly ? companyIds.some(companyId => String(companyId) === String(owned?.ownerCompanyId)) : documentMatchesCompanyIds(owned, companyIds);
    if (!owned || !accessible) {
      res.status(403).json({ success: false, message: "Access denied." });
      return null;
    }
    issuer = await AssociateCompanyModel.findById(owned.ownerCompanyId).select("name slug email phone address gstin logo");
    documentFilter.ownerCompanyId = owned.ownerCompanyId;
  } else if (allowAdmin && isAdminRole(role)) {
    const owned: any = await TradeDocumentModel.findOne(documentFilter).select("ownerCompanyId").lean();
    issuer = owned?.ownerCompanyId ? await AssociateCompanyModel.findById(owned.ownerCompanyId).select("name slug email phone address gstin logo") : null;
    if (!issuer) {
      res.status(404).json({ success: false, message: "Document or owner company not found." });
      return null;
    }
  } else {
    issuer = await approvedAssociateCompany(req, res);
    if (issuer) documentFilter.ownerCompanyId = issuer._id;
  }
  if (!issuer) return null;
  const query = TradeDocumentModel.findOne(documentFilter).select("+finalizedObjectKey");
  if (includeInvite) query.select("+inviteTokenHash +inviteIdempotencyKey");
  const doc: any = await query;
  if (!doc) {
    res.status(404).json({ success: false, message: "Document not found." });
    return null;
  }
  return { issuer, doc };
};

const templateAccessQuery = (doc: any, templateId?: unknown) => ({
  ...(templateId && Types.ObjectId.isValid(String(templateId)) ? { _id: templateId } : {}),
  documentType: doc.type,
  stage: "LIVE",
  isDeleted: { $ne: true },
  $or: [
    { scope: "GLOBAL" },
    ...(doc.ownerCompanyId ? [{ scope: "COMPANY_OVERRIDE", companyId: doc.ownerCompanyId }] : []),
  ],
});

const resolveDocumentTemplate = async (doc: any, requireActive = false) => {
  if (doc.selectedTemplateId) {
    const selected: any = await DocumentTemplateModel.findOne({
      ...templateAccessQuery(doc, doc.selectedTemplateId),
      ...(doc.selectedTemplateVersion ? { version: doc.selectedTemplateVersion } : {}),
      ...(requireActive ? { isActive: true } : {}),
    }).lean();
    if (selected) return selected;
  }
  if (doc.templateSnapshot) return doc.templateSnapshot;
  await ensureDefaultDocumentTemplate(String(doc.type || ""));
  return resolveTemplateForRender(String(doc.type || ""), String(doc.ownerCompanyId || "") || undefined);
};

const renderPdfForDocument = async (doc: any) => {
  if (doc?.finalizedObjectKey) return getObjectBuffer(doc.finalizedObjectKey);
  const template = await resolveDocumentTemplate(doc);
  const html = renderDocumentHtml(doc?.toObject ? doc.toObject() : doc, template);
  try {
    return await renderDocumentPdf(html);
  } catch (error) {
    if (process.env.NODE_ENV !== "production") return buildDocumentPdf(doc?.toObject ? doc.toObject() : doc);
    throw error;
  }
};

const typeShort: Record<string, string> = {
  LOI: "LOI",
  QUOTATION: "QUO",
  PROFORMA_INVOICE: "PI",
  INVOICE: "INV",
  PURCHASE_ORDER: "PO",
  SALES_CONTRACT: "SC",
  PACKING_LIST: "PL",
  QUALITY_CERTIFICATE: "QC",
  INSPECTION_CERTIFICATE: "IC",
  PHYTOSANITARY_CERTIFICATE: "PHY",
  FUMIGATION_CERTIFICATE: "FUM",
  BILL_OF_LADING: "BOL",
  AIR_WAYBILL: "AWB",
  INSURANCE_CERTIFICATE: "INS",
  PAYMENT_ADVICE: "PAY",
  LORRY_RECEIPT: "LR",
  LCL_DRAFT: "LCL",
  SHIPPING_BILL: "SB",
  CERTIFICATE_OF_ORIGIN: "COO",
  DISPATCH_CHALLAN: "DC",
  BILL_OF_ENTRY: "BOE",
  CUSTOMS_CLEARANCE: "CC",
  GOODS_RECEIPT: "GR",
};

const resolveInquiryWorkflowStage = (enquiry: any) => {
  if (enquiry?.workflowStage) return String(enquiry.workflowStage).toUpperCase();
  if (enquiry?.order) return "ORDER_CONFIRMED";
  if (enquiry?.poSubmittedAt) return "PURCHASE_ORDER_CREATED";
  if (enquiry?.otherDocsCompletedAt) return "PURCHASE_ORDER_CREATED";
  if (enquiry?.proformaCreatedAt) return "OTHER_DOCUMENTS";
  if (enquiry?.responsibilitiesFinalizedAt) return "PROFORMA_ISSUED";
  if (enquiry?.buyerConfirmedAt) return "RESPONSIBILITIES_FINALIZED";
  if (enquiry?.quotationCreatedAt) return "QUOTATION_DECISION";
  if (enquiry?.revisionRequestedAt) return "QUOTATION_REVISION";
  if (enquiry?.supplierQtyConfirmedAt) return "QUOTATION_REVISION";
  if (enquiry?.loiSubmittedAt) return "LOI_ACCEPTED_QTY_CONFIRMED";
  return "ENQUIRY_CREATED";
};
const resolveOrderWorkflowStage = (order: any) => {
  if (order?.workflowStage) return String(order.workflowStage).toUpperCase();
  const legacy = String(order?.status || "").toLowerCase();
  if (legacy === "completed") return "TRADE_CLOSED";
  if (legacy === "arrived") return "DELIVERED";
  if (legacy === "in transit") return "SHIPPED";
  if (legacy === "loaded") return "READY_FOR_SHIPMENT";
  return "ORDER_CREATED";
};

const toObjectId = (value: any) => {
  if (!Types.ObjectId.isValid(String(value || ""))) return null;
  return new Types.ObjectId(String(value));
};

const buildCompanyCode = (company: any) => {
  const raw = String(company?.slug || company?.name || "COMP");
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.slice(0, 6) || "COMP";
};

const computeTotals = (ratePerKg: number, commissionPerKg: number, quantityMT: number, taxAmount: number) => {
  const qtyKg = Number(quantityMT || 0) * 1000;
  const subtotal = Number(ratePerKg || 0) * qtyKg;
  const commissionTotal = Number(commissionPerKg || 0) * qtyKg;
  const taxes = Number(taxAmount || 0);
  const grandTotal = subtotal + commissionTotal + taxes;
  return { qtyKg, subtotal, commissionTotal, grandTotal };
};

const normalizeDocStatus = normalizeDocumentStatus;
const PUBLISHED_DOCUMENT_STATUSES = ["SENT", "ACCEPTED", "REJECTED"];

const resolveInquiryStageForDocument = (enquiry: any, docType: string, docStatus: string) => {
  const status = normalizeDocStatus(docStatus);
  if (docType === "QUOTATION" && status !== "DRAFT") {
    return "QUOTATION_DECISION";
  }
  if (docType === "PROFORMA_INVOICE" && status !== "DRAFT") return "OTHER_DOCUMENTS";
  if (docType === "PURCHASE_ORDER") return "PURCHASE_ORDER_CREATED";
  return null;
};

const shouldAdvanceInquiryStage = (currentStage: string, nextStage: string, stageOrder: Map<string, number>) => {
  const currentOrder = stageOrder.get(String(currentStage || "").toUpperCase());
  const nextOrder = stageOrder.get(String(nextStage || "").toUpperCase());
  if (currentOrder === undefined || nextOrder === undefined) return true;
  return nextOrder >= currentOrder;
};

const resolveObaolCompanyId = async (): Promise<Types.ObjectId | null> => {
  const resolved = await resolveObaolCompany();
  return resolved.companyId;
};

const buildSnapshotFromEnquiry = async (enquiry: IInquiry, inventoryReservationId?: Types.ObjectId | null) => {
  const populated = await InquiryModel.findById(enquiry._id)
    .populate([
      { path: "productId", select: "name" },
      {
        path: "variantRateId",
        select: "rate commission productVariant",
        populate: {
          path: "productVariant",
          select: "name product",
          populate: { path: "product", select: "name" },
        },
      },
      {
        path: "buyerAssociateId",
        select: "name email phone associateCompany",
        populate: { path: "associateCompany", select: "name email phone address gstin slug logo" },
      },
      {
        path: "sellerAssociateId",
        select: "name email phone associateCompany",
        populate: { path: "associateCompany", select: "name email phone address gstin slug logo" },
      },
      {
        path: "importListingId",
        select: "importerCompanyId importerAssociateId",
        populate: [
          { path: "importerCompanyId", select: "name email phone address gstin slug" },
          { path: "importerAssociateId", select: "name email phone associateCompany" },
        ],
      },
      { path: "preferredIncoterm", select: "code name" },
    ])
    .lean();

  if (!populated) throw new Error("Inquiry not found.");

  const buyerAssociate: any = populated.buyerAssociateId || {};
  let sellerAssociate: any = populated.sellerAssociateId || {};
  const buyerCompany: any = buyerAssociate.associateCompany || {};
  let sellerCompany: any = sellerAssociate.associateCompany || {};
  const importListing: any = (populated as any)?.importListingId || null;
  const importerCompany: any = importListing?.importerCompanyId || null;
  const importerAssociate: any = importListing?.importerAssociateId || null;

  if ((!sellerCompany || !sellerCompany?._id) && importerCompany) {
    sellerCompany = importerCompany;
  }
  if ((!sellerAssociate || !sellerAssociate?._id) && importerAssociate) {
    sellerAssociate = importerAssociate;
  }

  const ratePerKg = Number((populated as any).rate || (populated as any)?.variantRateId?.rate || 0);
  const commissionPerKg = Number(populated.adminCommission || 0) + Number(populated.mediatorCommission || 0);
  const quantityMT = Number(populated.quantity || 0);
  const baseTotals = computeTotals(ratePerKg, commissionPerKg, quantityMT, 0);
  const config = await getCalculationConfig();
  const gstPercent = Number(config.gstPercent || 0);
  const taxAmount = gstPercent > 0
    ? round2((baseTotals.subtotal + baseTotals.commissionTotal) * (gstPercent / 100))
    : 0;
  const subtotal = baseTotals.subtotal;
  const commissionTotal = baseTotals.commissionTotal;
  const qtyKg = baseTotals.qtyKg;
  const grandTotal = subtotal + commissionTotal + taxAmount;

  const productVariant = (populated as any)?.variantRateId?.productVariant;
  const productVariantId = productVariant?._id || null;
  const productVariantName = productVariant?.name || "";
  const productId = productVariant?.product?._id || (populated as any).productId?._id || null;
  const productName = productVariant?.product?.name || (populated as any).productId?.name || "";

  const incoterm = populated.preferredIncoterm as any;

  return {
    enquiry: populated,
    sellerCompany,
    buyer: {
      associateId: toObjectId(buyerAssociate?._id || populated.buyerAssociateId) || null,
      companyId: toObjectId(buyerCompany?._id || buyerAssociate?.associateCompany) || null,
      name: buyerCompany?.name || buyerAssociate?.name,
      contactName: buyerAssociate?.name || "",
      email: buyerCompany?.email || buyerAssociate?.email,
      phone: buyerCompany?.phone || buyerAssociate?.phone,
      address: buyerCompany?.address || "",
      gstin: buyerCompany?.gstin || "",
      logo: buyerCompany?.logo || "",
    },
    seller: {
      associateId: toObjectId(sellerAssociate?._id || populated.sellerAssociateId) || null,
      companyId: toObjectId(sellerCompany?._id || sellerAssociate?.associateCompany) || null,
      name: sellerCompany?.name || sellerAssociate?.name,
      contactName: sellerAssociate?.name || "",
      email: sellerCompany?.email || sellerAssociate?.email,
      phone: sellerCompany?.phone || sellerAssociate?.phone,
      address: sellerCompany?.address || "",
      gstin: sellerCompany?.gstin || "",
      logo: sellerCompany?.logo || "",
    },
    lineItems: [
      {
        productId: toObjectId(productId) || null,
        productName,
        productVariantId: toObjectId(productVariantId) || null,
        productVariantName,
        quantityMT,
        quantityKG: qtyKg,
        unit: "MT",
        ratePerKg,
        commissionPerKg,
        amount: subtotal,
      },
    ],
    totals: {
      currency: "INR",
      subtotal,
      commissionTotal,
      taxAmount,
      grandTotal,
    },
    terms: {
      incotermId: incoterm?._id || null,
      incotermCode: incoterm?.code || incoterm?.name || "",
      paymentTerms: "",
      deliveryTerms: "",
      notes: "",
    },
    inventoryReservationId: inventoryReservationId || null,
  };
};

const generateDocumentNumber = async (companyId: Types.ObjectId, docType: string, companyCode: string) => {
  const year = new Date().getFullYear();
  const seqDoc = await DocumentSequenceModel.findOneAndUpdate(
    { companyId, docType, year },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  const seq = String(seqDoc.seq || 1).padStart(4, "0");
  const short = typeShort[docType] || docType;
  return `${companyCode}/${short}/${year}/${seq}`;
};

export class TradeDocumentController {
  async listAccessibleCompanies(req: Request, res: Response, next: NextFunction) {
    try {
      const role = normalizeRole(req.user?.role);
      if (!isAdminRole(role) && !isOperatorRole(role)) return res.status(403).json({ success: false, message: "Access denied." });
      const query: any = { isDeleted: { $ne: true } };
      if (isOperatorRole(role)) query.assignedOperator = req.user?.id;
      const rows = await AssociateCompanyModel.find(query).select("name registrationStatus").sort({ name: 1 }).lean();
      return res.json({ success: true, data: rows });
    } catch (error) { next(error); }
  }

  async readiness(req: Request, res: Response, next: NextFunction) {
    try {
      const type = String(req.query?.type || "").trim().toUpperCase();
      if (type !== "QUOTATION") {
        return res.status(400).json({ success: false, message: "Readiness is only available for quotations." });
      }

      const enquiryId = toObjectId(req.query?.enquiryId);
      if (!enquiryId) {
        return res.status(400).json({ success: false, message: "Valid enquiryId is required." });
      }
      const enquiryExists = await InquiryModel.exists({ _id: enquiryId });
      if (!enquiryExists) return res.status(404).json({ success: false, message: "Enquiry not found." });

      const resolved = await resolveObaolCompany();
      const ready = resolved.status === "CONFIGURED";
      const enquiry: any = await InquiryModel.findById(enquiryId).lean();
      const snapshot = enquiry ? await buildSnapshotFromEnquiry(enquiry) : null;
      const sellerCompanyId = snapshot?.seller?.companyId || null;
      const [seller, obaol, viewerAssociate, sellerCompanySignature, obaolCompanySignature]: any[] = await Promise.all([
        sellerCompanyId ? AssociateCompanyModel.findById(sellerCompanyId).select("name registrationStatus isDeleted").lean() : null,
        ready && resolved.companyId ? AssociateCompanyModel.findById(resolved.companyId).select("name").lean() : null,
        isAssociateRole(normalizeRole(req.user?.role))
          ? AssociateModel.findById(req.user?.id).select("associateCompany").lean()
          : null,
        sellerCompanyId ? SignatureModel.exists({ ownerType: "COMPANY", companyId: sellerCompanyId, status: "ACTIVE" }) : null,
        ready && resolved.companyId ? SignatureModel.exists({ ownerType: "COMPANY", companyId: resolved.companyId, status: "ACTIVE" }) : null,
      ]);
      const viewerOwnsSellerCompany = String(viewerAssociate?.associateCompany || "") === String(sellerCompanyId || "");
      const sellerPersonalSignature = viewerOwnsSellerCompany
        ? await SignatureModel.exists({ ownerType: "USER", ownerUserId: req.user?.id, status: "ACTIVE" })
        : null;
      const missingSignatures: MissingQuotationSignature[] = [
        !sellerCompanySignature && !sellerPersonalSignature ? { leg: "SELLER_TO_OBAOL", companyId: sellerCompanyId ? String(sellerCompanyId) : null, companyName: seller?.name || "Seller" } : null,
        !obaolCompanySignature ? { leg: "OBAOL_TO_BUYER", companyId: resolved.companyId ? String(resolved.companyId) : null, companyName: obaol?.name || "OBAOL" } : null,
      ].filter((item): item is MissingQuotationSignature => Boolean(item));
      const signatureWarning = buildQuotationSignatureWarning({
        viewerRole: req.user?.role,
        viewerCompanyId: viewerAssociate?.associateCompany,
        sellerCompanyId,
        sellerRegistrationStatus: seller?.registrationStatus,
        sellerIsDeleted: seller?.isDeleted,
        missingSignatures,
      });
      return res.json({
        success: true,
        data: {
          canCreate: ready,
          canIssue: ready,
          reasonCode: !ready ? (resolved.status === "MISSING" ? "CONFIG_MISSING" : "CONFIG_INVALID") : "READY",
          message: !ready ? obaolConfigMessage(resolved.status) : missingSignatures.length ? "Quotation creation is ready. Add a verified signature if you want the issued document to be signed." : "Quotation creation is ready.",
          signatureWarning,
          missingSignatures,
          configurationUrl: "/dashboard/companies?configureObaol=1",
          obaolSignatureUrl: "/dashboard/settings/signature-management?scope=obaol",
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const role = normalizeRole(req.user?.role);
      const isPrivileged = isAdminRole(role) || isOperatorRole(role);

      const type = String(req.body?.type || "").toUpperCase();
      const allowedTypes = new Set([
        "LOI",
        "QUOTATION",
        "PROFORMA_INVOICE",
        "INVOICE",
        "PURCHASE_ORDER",
        "SALES_CONTRACT",
        "PACKING_LIST",
        "QUALITY_CERTIFICATE",
        "INSPECTION_CERTIFICATE",
        "PHYTOSANITARY_CERTIFICATE",
        "FUMIGATION_CERTIFICATE",
        "BILL_OF_LADING",
        "AIR_WAYBILL",
        "INSURANCE_CERTIFICATE",
        "PAYMENT_ADVICE",
        "LORRY_RECEIPT",
        "LCL_DRAFT"
        ,"SHIPPING_BILL", "CERTIFICATE_OF_ORIGIN", "DISPATCH_CHALLAN", "BILL_OF_ENTRY", "CUSTOMS_CLEARANCE", "GOODS_RECEIPT"
      ]);
      if (!allowedTypes.has(type)) {
        return res.status(400).json({ success: false, message: "Invalid document type." });
      }
      const enquiryId = toObjectId(req.body?.enquiryId);
      const orderId = toObjectId(req.body?.orderId);
      const inventoryReservationId = toObjectId(req.body?.inventoryReservationId);
      if (!type) return res.status(400).json({ success: false, message: "Document type is required." });

      let enquiry: any = null;
      let order: any = null;
      if (enquiryId) {
        enquiry = await InquiryModel.findById(enquiryId);
      } else if (orderId) {
        order = await OrderModel.findById(orderId).select("enquiry workflowStage status isExternal").lean();
        if (!order) return res.status(404).json({ success: false, message: "Order not found." });
        if (order.enquiry) enquiry = await InquiryModel.findById(order.enquiry);
        else if (!order.isExternal) return res.status(404).json({ success: false, message: "Order is missing its trade context." });
      }
      if (!enquiryId && (!orderId || (order?.isExternal && !order?.enquiry)) && STUDIO_TYPES.has(type)) {
        const issuer = await managedDocumentCompany(req, res, req.body?.companyId);
        if (!issuer) return;
        const customerId = toObjectId(req.body?.customerId);
        const customer: any = customerId ? await CommercialCustomerModel.findOne({ _id: customerId, ownerCompanyId: issuer._id }).lean() : null;
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found." });
        let items: any[] = [];
        let documentData: Record<string, unknown> = {};
        try {
          if (!["PACKING_LIST", "QUALITY_CERTIFICATE"].includes(type)) items = commercialItems(req.body);
          documentData = standaloneDocumentData(type, req.body?.documentData);
        } catch (error: any) { return res.status(400).json({ success: false, message: error.message }); }
        const issueDate = new Date(req.body?.issueDate || Date.now());
        const validUntil = req.body?.validUntil ? new Date(req.body.validUntil) : null;
        const dueDate = req.body?.dueDate ? new Date(req.body.dueDate) : null;
        if (Number.isNaN(issueDate.getTime()) || (validUntil && (Number.isNaN(validUntil.getTime()) || validUntil < issueDate)) || (dueDate && (Number.isNaN(dueDate.getTime()) || dueDate < issueDate))) {
          return res.status(400).json({ success: false, message: "Check document dates." });
        }
        const currency = String(req.body?.currency || "INR").toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency)) return res.status(400).json({ success: false, message: "Enter a three-letter currency code." });
        const subtotal = round2(items.reduce((sum, item) => sum + Number(item.amount || 0), 0));
        const taxAmount = round2(items.reduce((sum, item) => sum + Number(item.taxAmount || 0), 0));
        const discountAmount = round2(Number(req.body?.discountAmount || 0));
        if (!Number.isFinite(discountAmount) || discountAmount < 0 || discountAmount > subtotal + taxAmount) return res.status(400).json({ success: false, message: "Discount is invalid." });
        await ensureDefaultDocumentTemplate(type);
        const requestedTemplateId = String(req.body?.selectedTemplateId || "").trim();
        const template: any = await resolveTemplateForRender(type, String(issuer._id), requestedTemplateId || undefined);
        if (requestedTemplateId && !template) {
          return res.status(400).json({ success: false, message: "Selected template is not published, active, compatible with this document type, or available to your company." });
        }
        const documentNumber = await generateDocumentNumber(issuer._id, type, buildCompanyCode(issuer));
        const created = await TradeDocumentModel.create({
          type, status: "DRAFT", documentNumber, ownerCompanyId: issuer._id, customerId: customer._id,
          buyer: recipientPartyRole(type) === "BUYER" ? snapshotParty({ ...customer, _id: customer.linkedCompanyId || null }) : snapshotParty(issuer, req.user?.id),
          seller: recipientPartyRole(type) === "SELLER" ? snapshotParty({ ...customer, _id: customer.linkedCompanyId || null }) : snapshotParty(issuer, req.user?.id),
          lineItems: items, totals: { currency, subtotal, commissionTotal: 0, taxAmount, discountAmount, grandTotal: round2(subtotal + taxAmount - discountAmount) },
          terms: { paymentTerms: String(req.body?.terms || req.body?.paymentTerms || ""), deliveryTerms: String(req.body?.deliveryTerms || ""), termsAndConditions: String(req.body?.termsAndConditions || ""), notes: String(req.body?.notes || "") },
          issueDate, validUntil, dueDate, documentData, orderId: orderId || null, createdBy: req.user?.id || null, audienceScope: "OBAOL_BUYER",
          selectedTemplateId: template?._id || null, selectedTemplateVersion: template?.version || null,
          templateSnapshot: null, sourceMode: "CREATED", extractionStatus: "NOT_REQUIRED",
          auditEvents: [{ action: "CREATED", actorId: req.user?.id || null, actorRole: role, metadata: { standalone: !orderId, externalOrderId: orderId || null } }],
        });
        return res.status(201).json({ success: true, data: exposeDocument(created) });
      }
      if (!enquiry) return res.status(404).json({ success: false, message: "Enquiry is required to create document." });

      const stageType = enquiryId ? "INQUIRY" : "ORDER";
      const stageKey = stageType === "INQUIRY" ? resolveInquiryWorkflowStage(enquiry) : resolveOrderWorkflowStage(order);
      const stageRules = await DocumentRuleModel.find({
        docType: type,
        stageType,
        isActive: true,
        isDeleted: { $ne: true },
      }).lean();
      const rule = stageRules.find((r: any) => String(r.stageKey || "").toUpperCase() === stageKey) || stageRules[0] || null;

      if (!isPrivileged) {
        if (!rule) {
          return res.status(403).json({ success: false, message: "Only admin/operator can create documents." });
        }
        if (stageType === "INQUIRY") {
          await ensureDefaultFlowRules();
          const flowRules = await FlowRuleModel.find({
            flowType: "TRADE_ENQUIRY",
            isDeleted: { $ne: true },
            isActive: true,
          }).lean();
          const stageOrder = new Map<string, number>(
            flowRules.map((r: any) => [String(r.stageKey || "").toUpperCase(), Number(r.sortOrder || 0)])
          );
          const currentStage = String(stageKey || "").toUpperCase();
          const targetStage = String(rule.stageKey || "").toUpperCase();
          if (!shouldAdvanceInquiryStage(currentStage, targetStage, stageOrder)) {
            return res.status(403).json({ success: false, message: "Document cannot be created for the current inquiry stage." });
          }
        }
        const buyerId = String(enquiry?.buyerAssociateId || "");
        const sellerId = String(enquiry?.sellerAssociateId || "");
        const userId = String(req.user?.id || "");
        const roleKey = String(rule.responsibleRole || "");
        const isBuyer = roleKey === "BUYER" && buyerId === userId;
        const isSeller = roleKey === "SELLER" && sellerId === userId;
        if (!isBuyer && !isSeller) {
          return res.status(403).json({ success: false, message: "You are not allowed to create this document." });
        }
        if (String(rule.actionType || "") === "UPLOAD" && !req.body?.fileUrl) {
          return res.status(400).json({ success: false, message: "File URL is required for upload documents." });
        }
      }

      const snapshot = await buildSnapshotFromEnquiry(enquiry, inventoryReservationId || undefined);
      const sellerCompanyId = snapshot.seller?.companyId || null;
      if (!sellerCompanyId) return res.status(400).json({ success: false, message: "Seller company is missing." });

      const obaolResolution = await resolveObaolCompany();
      const obaolCompanyId = obaolResolution.companyId;
      if (!obaolCompanyId) return res.status(400).json({
        success: false,
        code: obaolResolution.status === "MISSING" ? "CONFIG_MISSING" : "CONFIG_INVALID",
        message: obaolConfigMessage(obaolResolution.status),
      });

      const sellerCompany = await AssociateCompanyModel.findById(sellerCompanyId).select("name slug email phone address gstin").lean();
      const buyerCompany = snapshot.buyer?.companyId
        ? await AssociateCompanyModel.findById(snapshot.buyer.companyId).select("name slug email phone address gstin logo").lean()
        : null;
      const obaolCompany = obaolResolution.company;

      const sellerCompanyCode = buildCompanyCode(sellerCompany);
      const obaolCompanyCode = buildCompanyCode(obaolCompany);
      const sellerDocNumber = await generateDocumentNumber(new Types.ObjectId(String(sellerCompanyId)), type, sellerCompanyCode);
      const obaolDocNumber = await generateDocumentNumber(obaolCompanyId, type, obaolCompanyCode);
      await ensureDefaultDocumentTemplate(type);
      const sellerTemplate: any = await resolveTemplateForRender(type, String(sellerCompanyId));
      const obaolTemplate: any = await resolveTemplateForRender(type, String(obaolCompanyId));
      const buyerTemplate: any = buyerCompany?._id ? await resolveTemplateForRender(type, String(buyerCompany._id)) : null;

      const obaolSnapshot = {
        associateId: null,
        companyId: obaolCompanyId,
        name: String(obaolCompany?.name || "").trim(),
        email: String(obaolCompany?.email || "").trim(),
        phone: String(obaolCompany?.phone || "").trim(),
        address: String(obaolCompany?.address || "").trim(),
        gstin: String(obaolCompany?.gstin || "").trim(),
      };

      const basePayload = {
        type,
        status: req.body?.status || "DRAFT",
        fileUrl: req.body?.fileUrl || null,
        uploadedBy: req.user?.id || null,
        verifiedStatus: req.body?.verifiedStatus || "PENDING",
        enquiryId: enquiry._id,
        orderId: orderId || null,
        inventoryReservationId: snapshot.inventoryReservationId || null,
        lineItems: snapshot.lineItems,
        totals: snapshot.totals,
        terms: { ...snapshot.terms, ...(req.body?.terms || {}) },
        createdBy: req.user?.id || null,
      };

      const pairGroupId = `${enquiryId ? `enquiry:${enquiry._id}` : `order:${orderId}`}:${type}`;
      const directions = PAIRED_TRADE_DOCUMENT_TYPES.has(type) ? PAIRED_TRADE_DOCUMENT_DIRECTIONS[type] : [recipientPartyRole(type) === "SELLER" ? "OBAOL_TO_SELLER" : "OBAOL_TO_BUYER"];
      const createdDocuments: any[] = [];
      for (const direction of directions) {
        const existingPairLeg = await TradeDocumentModel.findOne({
          ...(enquiryId ? { enquiryId: enquiry._id } : { orderId }),
          type,
          direction,
          isDeleted: { $ne: true },
        });
        if (existingPairLeg) {
          createdDocuments.push(existingPairLeg);
          continue;
        }
        const issuerIsObaol = String(direction).startsWith("OBAOL_TO_");
        const buyerSide = ["BUYER_TO_OBAOL", "OBAOL_TO_BUYER"].includes(direction);
        const ownerCompanyId = issuerIsObaol
          ? obaolCompanyId
          : direction === "SELLER_TO_OBAOL" ? sellerCompanyId : snapshot.buyer?.companyId || obaolCompanyId;
        const buyerDocNumber = direction === "BUYER_TO_OBAOL" && buyerCompany?._id
          ? await generateDocumentNumber(buyerCompany._id, type, buildCompanyCode(buyerCompany))
          : null;
        const documentNumber = buyerDocNumber || (issuerIsObaol ? obaolDocNumber : sellerDocNumber);
        const template = ownerCompanyId && String(ownerCompanyId) === String(sellerCompanyId)
          ? sellerTemplate
          : ownerCompanyId && buyerCompany?._id && String(ownerCompanyId) === String(buyerCompany._id) ? buyerTemplate : obaolTemplate;
        let createdLeg: any;
        try {
          createdLeg = await TradeDocumentModel.create({
            ...basePayload,
            ownerCompanyId,
            documentNumber,
            selectedTemplateId: template?._id || null,
            selectedTemplateVersion: template?.version || null,
            buyer: buyerSide ? snapshot.buyer : obaolSnapshot,
            seller: buyerSide ? obaolSnapshot : snapshot.seller,
            audienceScope: audienceScopeForDirection(direction),
            pairGroupId,
            pairLegKey: `${pairGroupId}:${direction}`,
            direction,
            auditEvents: [{ action: "PAIR_LEG_CREATED", actorId: req.user?.id || null, actorRole: role, metadata: { pairGroupId, direction } }],
          });
        } catch (error: any) {
          if (error?.code !== 11000) throw error;
          createdLeg = await TradeDocumentModel.findOne({ pairLegKey: `${pairGroupId}:${direction}` });
          if (!createdLeg) throw error;
        }
        createdDocuments.push(createdLeg);
      }

      const created = createdDocuments[0];

      if (stageType === "INQUIRY") {
        const completePair = await pairIsComplete(created);
        let nextStage = completePair ? resolveInquiryStageForDocument(enquiry, type, created?.status) : null;
        if (completePair && String(type || "").toUpperCase() === "PROFORMA_INVOICE") {
          (enquiry as any).proformaCreatedAt = new Date();
        }
        if (completePair && String(type || "").toUpperCase() === "PURCHASE_ORDER") {
          (enquiry as any).poSubmittedAt = new Date();
          nextStage = "CONVERT_TO_ORDER";
        }
        if (nextStage) {
          await ensureDefaultFlowRules();
          const flowRules = await FlowRuleModel.find({
            flowType: "TRADE_ENQUIRY",
            isDeleted: { $ne: true },
            isActive: true,
          }).lean();
          const stageOrder = new Map<string, number>(
            flowRules.map((r: any) => [String(r.stageKey || "").toUpperCase(), Number(r.sortOrder || 0)])
          );
          const currentStage = String((enquiry as any)?.workflowStage || stageKey || "").toUpperCase();
          if (shouldAdvanceInquiryStage(currentStage, nextStage, stageOrder)) {
            (enquiry as any).workflowStage = nextStage;
            await enquiry.save();
          }
        }
      }

      if ((created as any).orderId) {
        await applyPaymentPlanDocUpdate(
          new Types.ObjectId(String((created as any).orderId)),
          String(created.type || ""),
          String((created as any).verifiedStatus || "")
        );
      }

      return res.status(201).json({
        success: true,
        data: exposeDocument(created),
        documents: createdDocuments.map((document: any) => exposeDocument(document)),
        pairGroupId,
        reused: createdDocuments.some((document: any) => document.createdAt && document.createdAt < new Date(Date.now() - 1000)),
      });
    } catch (error) {
      next(error);
    }
  }

  async uploadAndExtract(req: Request, res: Response, next: NextFunction) {
    try {
      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file) return res.status(400).json({ success: false, message: "Choose a PDF, PNG, or JPEG document." });
      const role = normalizeRole(req.user?.role);
      const type = String(req.body?.type || "").toUpperCase();
      if (!STUDIO_TYPES.has(type)) return res.status(400).json({ success: false, message: "Choose a supported document type." });

      const company: any = await managedDocumentCompany(req, res, req.body?.companyId);
      if (!company) return;
      const orderId = toObjectId(req.body?.orderId);
      let linkedOrder: any = null;
      if (req.body?.orderId && !orderId) return res.status(400).json({ success: false, message: "A valid order is required." });
      if (orderId) {
        linkedOrder = await OrderModel.findById(orderId).select("associateCompanyId participantCompanyIds externalCreatedBy enquiry").lean();
        if (!linkedOrder) return res.status(404).json({ success: false, message: "Order not found." });
        if (!isAdminRole(role)) {
          const companyId = String(company._id);
          const allowedCompany = [linkedOrder.associateCompanyId, ...(linkedOrder.participantCompanyIds || [])].some((value: any) => String(value || "") === companyId);
          const allowedCreator = String(linkedOrder.externalCreatedBy || "") === String(req.user?.id || "");
          if (!allowedCompany && !(isAssociateRole(role) && allowedCreator)) return res.status(403).json({ success: false, message: "You do not have access to attach documents to this order." });
        }
      }
      const customerId = toObjectId(req.body?.customerId);
      const customer: any = customerId ? await CommercialCustomerModel.findOne({ _id: customerId, ownerCompanyId: company._id }).lean() : null;
      if (req.body?.customerId && !customerId) return res.status(400).json({ success: false, code: "UPLOAD_CUSTOMER_INVALID", message: "Choose a valid recipient or customer." });
      if (customerId && !customer) return res.status(404).json({ success: false, code: "UPLOAD_CUSTOMER_UNAVAILABLE", message: "The selected recipient is not available to this company." });
      const issueDate = req.body?.issueDate ? new Date(req.body.issueDate) : new Date();
      if (Number.isNaN(issueDate.getTime())) return res.status(400).json({ success: false, code: "UPLOAD_DATE_INVALID", message: "Choose a valid issue date." });
      const previousCarrierOriginal: any = orderId && ["BILL_OF_LADING", "AIR_WAYBILL"].includes(type)
        ? await TradeDocumentModel.findOne({ orderId, ownerCompanyId: company._id, type, sourceMode: "UPLOADED", isDeleted: { $ne: true } }).sort({ revision: -1, createdAt: -1 }).select("_id revision revisionOf").lean()
        : null;
      const documentNumber = await generateDocumentNumber(company._id, type, buildCompanyCode(company));
      await ensureDefaultDocumentTemplate(type);
      const requestedTemplateId = String(req.body?.selectedTemplateId || "").trim();
      if (requestedTemplateId && !Types.ObjectId.isValid(requestedTemplateId)) return res.status(400).json({ success: false, code: "UPLOAD_TEMPLATE_INVALID", message: "Choose a valid published template." });
      const template: any = await resolveTemplateForRender(type, String(company._id), requestedTemplateId || undefined);
      if (requestedTemplateId && (!template || String(template._id) !== requestedTemplateId)) return res.status(400).json({ success: false, code: "UPLOAD_TEMPLATE_UNAVAILABLE", message: "The selected template is not published, active, compatible with this document type, or available to this company." });
      const stored = await putObject({ domain: "trade-documents", body: file.buffer, originalName: file.originalname, mimeType: file.mimetype, metadata: { ownerCompanyId: String(company._id) } });
      const created: any = await TradeDocumentModel.create({
        type, status: "DRAFT", documentNumber, ownerCompanyId: company._id, customerId: customer?._id || null,
        revision: previousCarrierOriginal ? Number(previousCarrierOriginal.revision || 1) + 1 : 1,
        revisionOf: previousCarrierOriginal ? (previousCarrierOriginal.revisionOf || previousCarrierOriginal._id) : null,
        seller: snapshotParty(company, req.user?.id), buyer: customer ? snapshotParty({ ...customer, _id: customer.linkedCompanyId || null }) : {},
        issueDate, terms: { notes: String(req.body?.notes || "").trim().slice(0, 2000) },
        enquiryId: toObjectId(req.body?.enquiryId) || linkedOrder?.enquiry || null, orderId: orderId || null, inventoryReservationId: toObjectId(req.body?.inventoryReservationId),
        sourceMode: "UPLOADED", originalFileName: file.originalname, fileMimeType: file.mimetype, fileSize: file.size,
        fileUrl: "", storageProvider: "s3", objectKey: stored.objectKey, fileChecksum: stored.checksum, uploadedBy: req.user?.id || null, extractionStatus: "QUEUED", verifiedStatus: "PENDING",
        createdBy: req.user?.id || null, audienceScope: "OBAOL_BUYER",
        selectedTemplateId: template?._id || null, selectedTemplateVersion: template?.version || null,
        auditEvents: [{ action: previousCarrierOriginal ? "CARRIER_ORIGINAL_REVISED" : "FILE_UPLOADED", actorId: req.user?.id || null, actorRole: role, metadata: { name: file.originalname, mimeType: file.mimetype, size: file.size, orderId: orderId || null, previousDocumentId: previousCarrierOriginal?._id || null } }],
      });
      created.fileUrl = `/v1/web/trade-documents/${created._id}/file`;
      const job: any = await DocumentExtractionJobModel.create({ documentId: created._id, ownerCompanyId: company._id, requestedBy: req.user?.id, documentType: type, objectKey: stored.objectKey, mimeType: file.mimetype });
      created.extractionJobId = job._id; await created.save();
      setImmediate(() => { processDocumentExtraction(String(job._id)).catch(() => undefined); });
      return res.status(202).json({ success: true, data: exposeDocument(created), linkedOrder: orderId ? { id: orderId } : null, extractionJob: { id: job._id, status: job.status } });
    } catch (error) { next(error); }
  }

  async extraction(req: Request, res: Response, next: NextFunction) {
    try {
      const job: any = await DocumentExtractionJobModel.findOne({ _id: req.params.jobId }).lean();
      if (!job) return res.status(404).json({ success: false, message: "Extraction job not found." });
      const extractionRole = normalizeRole(req.user?.role);
      const extractionAllowed = isAdminRole(extractionRole) || String(job.requestedBy) === String(req.user?.id) || (isOperatorRole(extractionRole) && await operatorCanAccessCompany(req, job.ownerCompanyId));
      if (!extractionAllowed) return res.status(403).json({ success: false, message: "Access denied." });
      return res.json({ success: true, data: job });
    } catch (error) { next(error); }
  }

  async confirmExtraction(req: Request, res: Response, next: NextFunction) {
    try {
      const job: any = await DocumentExtractionJobModel.findOne({ _id: req.params.jobId }).select("+rawText");
      if (!job) return res.status(404).json({ success: false, message: "Extraction job not found." });
      const confirmRole = normalizeRole(req.user?.role);
      const confirmAllowed = isAdminRole(confirmRole) || String(job.requestedBy) === String(req.user?.id) || (isOperatorRole(confirmRole) && await operatorCanAccessCompany(req, job.ownerCompanyId));
      if (!confirmAllowed) return res.status(403).json({ success: false, message: "Access denied." });
      if (!["REVIEW_REQUIRED", "FAILED"].includes(job.status)) return res.status(409).json({ success: false, message: "Extraction is not ready for review." });
      const patch: any = { extractionStatus: "COMPLETED", extractionReviewedAt: new Date(), extractionReviewedBy: req.user?.id, documentData: req.body?.documentData || {}, terms: req.body?.terms || {}, auditEvents: [] };
      if (req.body?.buyer) patch.buyer = req.body.buyer;
      if (req.body?.seller) patch.seller = req.body.seller;
      if (Array.isArray(req.body?.lineItems)) patch.lineItems = req.body.lineItems;
      if (req.body?.totals) patch.totals = req.body.totals;
      const doc: any = await TradeDocumentModel.findById(job.documentId);
      if (!doc) return res.status(404).json({ success: false, message: "Document not found." });
      Object.assign(doc, patch); doc.auditEvents.push({ action: "EXTRACTION_REVIEWED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { jobId: job._id } }); await doc.save();
      job.status = "COMPLETED"; await job.save();
      return res.json({ success: true, data: exposeDocument(doc) });
    } catch (error) { next(error); }
  }

  async retryExtraction(req: Request, res: Response, next: NextFunction) {
    try {
      const job: any = await DocumentExtractionJobModel.findById(req.params.jobId);
      if (!job) return res.status(404).json({ success: false, message: "Extraction job not found." });
      const retryRole = normalizeRole(req.user?.role);
      const retryAllowed = isAdminRole(retryRole) || String(job.requestedBy) === String(req.user?.id) || (isOperatorRole(retryRole) && await operatorCanAccessCompany(req, job.ownerCompanyId));
      if (!retryAllowed) return res.status(403).json({ success: false, message: "Access denied." });
      if (job.status !== "FAILED") return res.status(409).json({ success: false, message: "Only failed extraction jobs can be retried." });
      job.status = "QUEUED"; job.error = ""; job.startedAt = null; job.completedAt = null; await job.save();
      await TradeDocumentModel.findByIdAndUpdate(job.documentId, { extractionStatus: "QUEUED" });
      setImmediate(() => { processDocumentExtraction(String(job._id)).catch(() => undefined); });
      return res.status(202).json({ success: true, data: { id: job._id, status: job.status } });
    } catch (error) { next(error); }
  }

  async file(req: Request, res: Response, next: NextFunction) {
    try {
      const doc: any = await TradeDocumentModel.findById(req.params.id).lean();
      if (!doc || (!doc.objectKey && !doc.extractionJobId)) return res.status(404).json({ success: false, message: "File not found." });
      const role = normalizeRole(req.user?.role);
      if (isOperatorRole(role)) {
        const companyIds = await directAssignedCompanyIds(req.user?.id);
        if (!documentMatchesCompanyIds(doc, companyIds)) return res.status(403).json({ success: false, message: "Access denied." });
      } else if (!isAdminRole(role) && String(doc.createdBy || doc.uploadedBy) !== String(req.user?.id)) {
        const associate: any = isAssociateRole(role) ? await AssociateModel.findById(req.user?.id).select("associateCompany").lean() : null;
        const sameCompany = associate?.associateCompany && [doc.ownerCompanyId, doc.buyer?.companyId, doc.seller?.companyId].some((value: any) => String(value || "") === String(associate.associateCompany));
        if (!sameCompany) return res.status(403).json({ success: false, message: "Access denied." });
      }
      res.type(doc.fileMimeType || "application/octet-stream");
      if (doc.objectKey) { res.setHeader("Content-Disposition", `inline; filename="${String(doc.originalFileName || "document").replace(/["\r\n]/g, "")}"`); return (await getObjectStream(doc.objectKey)).pipe(res); }
      const job: any = await DocumentExtractionJobModel.findById(doc.extractionJobId).select("+filePath");
      if (!job?.filePath) return res.status(404).json({ success: false, message: "File not found." });
      return res.sendFile(path.resolve(job.filePath));
    } catch (error) { next(error); }
  }

  async summary(req: Request, res: Response, next: NextFunction) {
    try {
      const role = normalizeRole(req.user?.role), userId = String(req.user?.id || "");
      const query: any = { isDeleted: { $ne: true } };
      if (isAssociateRole(role)) {
        const associate: any = await AssociateModel.findById(userId).select("associateCompany").lean();
        if (!associate?.associateCompany) return res.json({ success: true, data: { total: 0, drafts: 0, pendingVerification: 0, shared: 0, extractionReview: 0 } });
        query.$or = [{ ownerCompanyId: associate.associateCompany }, { "buyer.companyId": associate.associateCompany }, { "seller.companyId": associate.associateCompany }];
      } else if (isOperatorRole(role)) {
        const companyIds = await directAssignedCompanyIds(userId);
        if (!companyIds.length) return res.json({ success: true, data: { total: 0, drafts: 0, pendingVerification: 0, shared: 0, extractionReview: 0 } });
        Object.assign(query, documentCompanyScope(companyIds));
      } else if (!isAdminRole(role)) return res.status(403).json({ success: false, message: "Access denied." });
      const [total, drafts, pendingVerification, shared, extractionReview] = await Promise.all([
        TradeDocumentModel.countDocuments(query), TradeDocumentModel.countDocuments({ ...query, status: "DRAFT" }),
        TradeDocumentModel.countDocuments({ ...query, verifiedStatus: "PENDING", sourceMode: "UPLOADED" }),
        TradeDocumentModel.countDocuments({ ...query, status: { $in: PUBLISHED_DOCUMENT_STATUSES } }),
        TradeDocumentModel.countDocuments({ ...query, extractionStatus: { $in: ["REVIEW_REQUIRED", "FAILED"] } }),
      ]);
      return res.json({ success: true, data: { total, drafts, pendingVerification, shared, extractionReview } });
    } catch (error) { next(error); }
  }

  async list(req: Request, res: Response, next: NextFunction) {
    try {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      const role = normalizeRole(req.user?.role);
      const userId = String(req.user?.id || "").trim();
      const page = Math.max(parseInt(String(req.query?.page || "1"), 10), 1);
      const limit = Math.min(Math.max(parseInt(String(req.query?.limit || "20"), 10), 1), 200);
      const status = String(req.query?.status || "").toUpperCase();
      const type = String(req.query?.type || "").toUpperCase();
      const enquiryId = toObjectId(req.query?.enquiryId);
      const orderId = toObjectId(req.query?.orderId);
      const companyId = toObjectId(req.query?.companyId);
      const customerId = toObjectId(req.query?.customerId);
      const from = req.query?.from ? new Date(String(req.query.from)) : null;
      const to = req.query?.to ? new Date(String(req.query.to)) : null;

      const query: any = { isDeleted: { $ne: true } };
      if (status) query.status = status === "PUBLISHED" ? { $in: PUBLISHED_DOCUMENT_STATUSES } : status;
      if (type) query.type = type;
      if (enquiryId) query.enquiryId = enquiryId;
      if (orderId) query.orderId = orderId;
      if (companyId) query.$and = [...(query.$and || []), { $or: [{ ownerCompanyId: companyId }, { "buyer.companyId": companyId }, { "seller.companyId": companyId }] }];
      if (customerId) query.customerId = customerId;
      if ((from && !Number.isNaN(from.getTime())) || (to && !Number.isNaN(to.getTime()))) {
        query.issueDate = {};
        if (from && !Number.isNaN(from.getTime())) query.issueDate.$gte = from;
        if (to && !Number.isNaN(to.getTime())) { to.setHours(23, 59, 59, 999); query.issueDate.$lte = to; }
      }

      if (isAdminRole(role)) {
        // full access
      } else if (isOperatorRole(role)) {
        const companyIds = await directAssignedCompanyIds(userId);
        if (!companyIds.length) {
          return res.status(200).json({
            success: true,
            data: { data: [], total: 0, page, limit },
          });
        }
        query.$and = [...(query.$and || []), documentCompanyScope(companyIds)];
      } else if (isAssociateRole(role)) {
        const associate: any = await AssociateModel.findById(userId).select("associateCompany").lean();
        const associateCompanyId = associate?.associateCompany && Types.ObjectId.isValid(String(associate.associateCompany)) ? new Types.ObjectId(String(associate.associateCompany)) : null;
        query.$or = [
          { "buyer.associateId": new Types.ObjectId(userId) },
          { "seller.associateId": new Types.ObjectId(userId) },
          ...(associateCompanyId ? [{ ownerCompanyId: associateCompanyId }, { "buyer.companyId": associateCompanyId }, { "seller.companyId": associateCompanyId }] : []),
        ];
      } else {
        return res.status(403).json({ success: false, message: "Access denied." });
      }

      const [rows, total] = await Promise.all([
        TradeDocumentModel.find(query)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        TradeDocumentModel.countDocuments(query),
      ]);

      let filteredRows = rows;
      if (isAssociateRole(role)) {
        const docTypes = Array.from(new Set((rows || []).map((row: any) => String(row.type || ""))));
        const rules = await DocumentRuleModel.find({
          docType: { $in: docTypes },
          isDeleted: { $ne: true },
          isActive: true,
        }).lean();
        const ruleMap = new Map<string, any>();
        for (const rule of rules) {
          ruleMap.set(String(rule.docType), rule);
        }
        filteredRows = (rows || []).filter((row: any) => {
          const rule = ruleMap.get(String(row.type || ""));
          if (!rule) return true;
          const visibility = String(rule.visibility || "BOTH");
          if (visibility === "INTERNAL") return false;
          if (visibility === "BOTH") return true;
          const buyerId = String((row as any)?.buyer?.associateId || "");
          const sellerId = String((row as any)?.seller?.associateId || "");
          if (visibility === "BUYER") return buyerId === userId;
          if (visibility === "SELLER") return sellerId === userId;
          return true;
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          data: filteredRows.map((row: any) => exposeDocument(row)),
          total: filteredRows.length,
          page,
          limit,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
      const role = normalizeRole(req.user?.role);
      const userId = String(req.user?.id || "").trim();
      const id = req.params.id;
      if (!Types.ObjectId.isValid(String(id))) {
        return res.status(400).json({ success: false, message: "Invalid document id." });
      }

      const doc = await TradeDocumentModel.findById(id).lean();
      if (!doc || (doc as any).isDeleted) return res.status(404).json({ success: false, message: "Document not found." });

      if (isAdminRole(role)) {
        // ok
      } else if (isOperatorRole(role)) {
        const companyIds = await directAssignedCompanyIds(userId);
        if (!documentMatchesCompanyIds(doc, companyIds)) return res.status(403).json({ success: false, message: "Access denied." });
      } else if (isAssociateRole(role)) {
        const buyerId = String((doc as any)?.buyer?.associateId || "");
        const sellerId = String((doc as any)?.seller?.associateId || "");
        const associate: any = await AssociateModel.findById(userId).select("associateCompany").lean();
        const companyId = String(associate?.associateCompany || "");
        const companyMatch = companyId && [String((doc as any)?.ownerCompanyId || ""), String((doc as any)?.buyer?.companyId || ""), String((doc as any)?.seller?.companyId || "")].includes(companyId);
        if (buyerId !== userId && sellerId !== userId && !companyMatch) {
          return res.status(403).json({ success: false, message: "Access denied." });
        }
        const rule = await DocumentRuleModel.findOne({
          docType: String((doc as any)?.type || ""),
          isDeleted: { $ne: true },
          isActive: true,
        }).lean();
        if (rule) {
          const visibility = String(rule.visibility || "BOTH");
          if (visibility === "INTERNAL") {
            return res.status(403).json({ success: false, message: "Access denied." });
          }
          if (visibility === "BUYER" && buyerId !== userId) {
            return res.status(403).json({ success: false, message: "Access denied." });
          }
          if (visibility === "SELLER" && sellerId !== userId) {
            return res.status(403).json({ success: false, message: "Access denied." });
          }
        }
      } else {
        return res.status(403).json({ success: false, message: "Access denied." });
      }

      const linkedOrder: any = await OrderModel.findOne({ sourceTradeDocumentId: (doc as any)._id })
        .select("_id status workflowStage createdAt")
        .lean();
      const sourceId = doc.sourceDocumentId || doc.sourceQuotationId || null;
      const invoiceLinks = doc.type === "QUOTATION"
        ? [{ sourceQuotationId: doc._id }, { sourceDocumentId: doc._id }]
        : doc.type === "PROFORMA_INVOICE"
          ? [{ sourceDocumentId: doc._id }, ...(sourceId ? [{ sourceQuotationId: sourceId }] : [])]
          : [];
      const linkedInvoice = invoiceLinks.length
        ? await TradeDocumentModel.findOne({ ownerCompanyId: doc.ownerCompanyId, type: "INVOICE", isDeleted: { $ne: true }, $or: invoiceLinks })
          .select("_id documentNumber status createdAt")
          .lean()
        : null;
      const [sourceDocument, derivedDocuments]: any[] = await Promise.all([
        sourceId
          ? TradeDocumentModel.findOne({ _id: sourceId, isDeleted: { $ne: true } }).select("_id documentNumber type status revision createdAt").lean()
          : null,
        TradeDocumentModel.find({
          isDeleted: { $ne: true },
          $or: [{ sourceDocumentId: (doc as any)._id }, { sourceQuotationId: (doc as any)._id }],
        }).select("_id documentNumber type status revision createdAt").sort({ createdAt: 1 }).lean(),
      ]);
      const relatedSummary = (row: any, relationship: "SOURCE" | "DERIVED") => ({
        id: row._id,
        documentNumber: row.documentNumber,
        type: row.type,
        status: row.status,
        revision: row.revision || 1,
        relationship,
        route: `/dashboard/documentation/${row._id}`,
      });
      const exposed = exposeDocument(doc);
      exposed.relatedDocuments = [
        ...(sourceDocument ? [relatedSummary(sourceDocument, "SOURCE")] : []),
        ...derivedDocuments.map((row: any) => relatedSummary(row, "DERIVED")),
      ];
      exposed.convertedOrder = linkedOrder ? {
        id: linkedOrder._id,
        status: linkedOrder.status,
        workflowStage: linkedOrder.workflowStage,
        createdAt: linkedOrder.createdAt,
        route: `/dashboard/orders/${linkedOrder._id}`,
      } : null;
      exposed.convertedInvoice = linkedInvoice ? {
        id: linkedInvoice._id,
        documentNumber: linkedInvoice.documentNumber,
        status: linkedInvoice.status,
        createdAt: linkedInvoice.createdAt,
        route: `/dashboard/documentation/${linkedInvoice._id}`,
      } : null;
      exposed.conversionReady = exposed.type === "QUOTATION" && exposed.status === "ACCEPTED" && !linkedOrder;
      return res.status(200).json({ success: true, data: exposed });
    } catch (error) {
      next(error);
    }
  }

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const role = normalizeRole(req.user?.role);
      let isPrivileged = isAdminRole(role);

      const id = req.params.id;
      if (!Types.ObjectId.isValid(String(id))) {
        return res.status(400).json({ success: false, message: "Invalid document id." });
      }

      const existing = await TradeDocumentModel.findById(id).lean();
      if (!existing || (existing as any).isDeleted) return res.status(404).json({ success: false, message: "Document not found." });
      if (normalizeDocStatus((existing as any).status) !== "DRAFT") {
        const operationalFields = new Set(["verifiedStatus", "orderId"]);
        const attemptedContentFields = Object.keys(req.body || {}).filter((key) => !operationalFields.has(key));
        if (attemptedContentFields.length) {
          return res.status(409).json({ success: false, code: "DOCUMENT_IMMUTABLE", message: "Published documents cannot be edited. Create a draft revision to make changes." });
        }
      }
      if (isOperatorRole(role)) {
        const companyIds = await directAssignedCompanyIds(req.user?.id);
        if (!documentMatchesCompanyIds(existing, companyIds)) return res.status(403).json({ success: false, message: "Access denied." });
        isPrivileged = true;
      }
      if ((existing as any)?.gst?.filingLockedAt) return res.status(409).json({ success: false, code: "GST_INVOICE_LOCKED", message: "This invoice is included in a filed GST return. Create a credit/debit note or amendment instead." });
      if (req.body?.status !== undefined && normalizeDocStatus((existing as any).status) === "DRAFT" && normalizeDocStatus(req.body.status) !== "DRAFT") {
        return res.status(409).json({ success: false, code: "SENSITIVE_ACTION_ENDPOINT_REQUIRED", message: "Issue this draft through the protected issue action." });
      }

      const standaloneOwner = isAssociateRole(role) && String((existing as any)?.ownerCompanyId || "") && String((existing as any)?.status || "") === "DRAFT"
        ? await approvedAssociateCompany(req, res)
        : null;
      const canEditStandalone = Boolean(standaloneOwner && String(standaloneOwner._id) === String((existing as any).ownerCompanyId));
      if (!isPrivileged && !canEditStandalone) {
        const enquiry = (existing as any)?.enquiryId ? await InquiryModel.findById((existing as any).enquiryId) : null;
        const buyerId = String(enquiry?.buyerAssociateId || "");
        const sellerId = String(enquiry?.sellerAssociateId || "");
        const userId = String(req.user?.id || "");
        const rule = await DocumentRuleModel.findOne({
          docType: String((existing as any).type || ""),
          isActive: true,
          isDeleted: { $ne: true },
        }).lean();
        if (!rule) return res.status(403).json({ success: false, message: "Only admin/operator can update documents." });
        const roleKey = String(rule.responsibleRole || "");
        const isBuyer = roleKey === "BUYER" && buyerId === userId;
        const isSeller = roleKey === "SELLER" && sellerId === userId;
        if (!isBuyer && !isSeller) {
          return res.status(403).json({ success: false, message: "Access denied." });
        }
        if (String(rule.actionType || "") !== "UPLOAD") {
          return res.status(403).json({ success: false, message: "Only upload documents can be updated by associates." });
        }
      }

      const nextTerms = { ...(existing as any).terms, ...(req.body?.terms || {}) };
      const nextTotals = { ...(existing as any).totals, ...(req.body?.totals || {}) };
      const taxAmount = Number(nextTotals.taxAmount || 0);
      const subtotal = Number(nextTotals.subtotal || 0);
      const commissionTotal = Number(nextTotals.commissionTotal || 0);
      nextTotals.grandTotal = subtotal + commissionTotal + taxAmount;
      if (canEditStandalone) {
        const issueDate = new Date(req.body?.issueDate || (existing as any).issueDate);
        const validUntil = req.body?.validUntil ? new Date(req.body.validUntil) : null;
        const dueDate = req.body?.dueDate ? new Date(req.body.dueDate) : null;
        const currency = String(req.body?.currency || (existing as any)?.totals?.currency || "INR").toUpperCase();
        if (Number.isNaN(issueDate.getTime()) || (validUntil && (Number.isNaN(validUntil.getTime()) || validUntil < issueDate)) || (dueDate && (Number.isNaN(dueDate.getTime()) || dueDate < issueDate))) return res.status(400).json({ success: false, message: "Check document dates." });
        if (!/^[A-Z]{3}$/.test(currency)) return res.status(400).json({ success: false, message: "Enter a three-letter currency code." });
      }

      const updatePayload: any = isPrivileged
        ? {
          status: req.body?.status || (existing as any).status,
          terms: nextTerms,
          totals: nextTotals,
          ...(req.body?.documentData && normalizeDocStatus((existing as any).status) === "DRAFT" ? { documentData: { ...((existing as any).documentData || {}), authorizedSignatory: cleanText(req.body.documentData.authorizedSignatory, 150) } } : {}),
        }
        : canEditStandalone ? (() => {
          if (req.body?.documentData && !Array.isArray(req.body?.items)) {
            return { documentData: { ...((existing as any).documentData || {}), authorizedSignatory: cleanText(req.body.documentData.authorizedSignatory, 150) }, auditEvents: [...((existing as any).auditEvents || []), { action: "SIGNATORY_UPDATED", actorId: req.user?.id || null, actorRole: role }] };
          }
          const docType = String((existing as any).type || "");
          const items = ["PACKING_LIST", "QUALITY_CERTIFICATE"].includes(docType) ? [] : commercialItems(req.body);
          const documentData = standaloneDocumentData(docType, req.body?.documentData);
          const subtotal = round2(items.reduce((sum: number, item: any) => sum + Number(item.amount || 0), 0));
          const taxAmount = round2(items.reduce((sum: number, item: any) => sum + Number(item.taxAmount || 0), 0));
          const discountAmount = round2(Number(req.body?.discountAmount || 0));
          return { lineItems: items, documentData, totals: { currency: String(req.body?.currency || (existing as any)?.totals?.currency || "INR").toUpperCase(), subtotal, commissionTotal: 0, taxAmount, discountAmount, grandTotal: round2(subtotal + taxAmount - discountAmount) }, terms: { paymentTerms: String(req.body?.terms || ""), deliveryTerms: String(req.body?.deliveryTerms || ""), termsAndConditions: String(req.body?.termsAndConditions || ""), notes: String(req.body?.notes || "") }, issueDate: req.body?.issueDate || (existing as any).issueDate, validUntil: req.body?.validUntil || null, dueDate: req.body?.dueDate || null, auditEvents: [...((existing as any).auditEvents || []), { action: "DRAFT_UPDATED", actorId: req.user?.id || null, actorRole: role }] };
        })() : {};
      const nextStatus = effectiveDocumentStatus(updatePayload.status, (existing as any).status);
      if (["BILL_OF_LADING", "AIR_WAYBILL"].includes(String((existing as any).type || "")) && String((existing as any).sourceMode || "") !== "UPLOADED" && nextStatus !== "DRAFT") {
        return res.status(409).json({ success: false, message: "OBAOL-generated transport documents must remain drafts. Upload the carrier-issued original for verification." });
      }
      if (nextStatus !== "DRAFT" && normalizeDocStatus((existing as any).status) === "DRAFT") {
        return res.status(409).json({ success: false, code: "SENSITIVE_ACTION_ENDPOINT_REQUIRED", message: "Issue this draft through the protected issue action." });
      }
      if (req.body?.fileUrl !== undefined) {
        updatePayload.fileUrl = req.body.fileUrl || null;
        updatePayload.uploadedBy = req.user?.id || null;
      }
      if (isPrivileged && req.body?.verifiedStatus) {
        if (String((existing as any).sourceMode || "") !== "UPLOADED") return res.status(409).json({ success: false, message: "Only uploaded carrier originals can be verified." });
        updatePayload.verifiedStatus = req.body.verifiedStatus;
        updatePayload.auditEvents = [...((existing as any).auditEvents || []), { action: req.body.verifiedStatus === "VERIFIED" ? "UPLOAD_VERIFIED" : "UPLOAD_REJECTED", actorId: req.user?.id || null, actorRole: role }];
      }
      if (req.body?.orderId && Types.ObjectId.isValid(String(req.body.orderId))) {
        updatePayload.orderId = new Types.ObjectId(String(req.body.orderId));
      }
      if (canEditStandalone && req.body?.customerId) {
        const customerId = toObjectId(req.body.customerId);
        const customer: any = customerId ? await CommercialCustomerModel.findOne({ _id: customerId, ownerCompanyId: standaloneOwner!._id }).lean() : null;
        if (!customer) return res.status(404).json({ success: false, message: "Customer not found." });
        updatePayload.customerId = customer._id;
        const recipient = snapshotParty({ ...customer, _id: customer.linkedCompanyId || null });
        const issuer = snapshotParty(standaloneOwner, req.user?.id);
        updatePayload.buyer = recipientPartyRole(String((existing as any).type || "")) === "BUYER" ? recipient : issuer;
        updatePayload.seller = recipientPartyRole(String((existing as any).type || "")) === "SELLER" ? recipient : issuer;
      }

      const updated = await TradeDocumentModel.findByIdAndUpdate(id, updatePayload, { new: true });
      if ((updated as any)?.orderId) {
        await applyPaymentPlanDocUpdate(
          new Types.ObjectId(String((updated as any).orderId)),
          String((updated as any).type || ""),
          String((updated as any).verifiedStatus || "")
        );
      }
      if ((updated as any)?.enquiryId) {
        const enquiry = await InquiryModel.findById((updated as any).enquiryId);
        if (enquiry) {
          const completePair = await pairIsComplete(updated);
          const nextStage = completePair ? resolveInquiryStageForDocument(
            enquiry,
            String((updated as any)?.type || ""),
            String((updated as any)?.status || "")
          ) : null;
          if (completePair && String((updated as any)?.type || "") === "LOI" && !(enquiry as any).loiSubmittedAt) (enquiry as any).loiSubmittedAt = new Date();
          if (completePair && String((updated as any)?.type || "") === "QUOTATION" && !(enquiry as any).quotationCreatedAt) (enquiry as any).quotationCreatedAt = new Date();
          if (completePair && String((updated as any)?.type || "") === "PROFORMA_INVOICE" && !(enquiry as any).proformaCreatedAt) (enquiry as any).proformaCreatedAt = new Date();
          if (completePair && String((updated as any)?.type || "") === "PURCHASE_ORDER" && !(enquiry as any).poSubmittedAt) (enquiry as any).poSubmittedAt = new Date();
          if (nextStage) {
            await ensureDefaultFlowRules();
            const flowRules = await FlowRuleModel.find({
              flowType: "TRADE_ENQUIRY",
              isDeleted: { $ne: true },
              isActive: true,
            }).lean();
            const stageOrder = new Map<string, number>(
              flowRules.map((r: any) => [String(r.stageKey || "").toUpperCase(), Number(r.sortOrder || 0)])
            );
            const currentStage = String((enquiry as any)?.workflowStage || "").toUpperCase();
            if (shouldAdvanceInquiryStage(currentStage, nextStage, stageOrder)) {
              (enquiry as any).workflowStage = nextStage;
              await enquiry.save();
            }
          }
        }
      }
      return res.status(200).json({ success: true, data: exposeDocument(updated) });
    } catch (error) {
      next(error);
    }
  }

  async listReusableTerms(req: Request, res: Response, next: NextFunction) {
    try {
      const company = await resolveTermsCompany(req, res, req.query.companyId);
      if (!company) return;
      const field = DOCUMENT_TERM_FIELDS.find(value => value === req.query.field);
      if (!field) return res.status(400).json({ success: false, message: "Choose a valid term field." });

      const path = `terms.${field}`;
      const [saved, documents] = await Promise.all([
        DocumentTermModel.find({ ownerCompanyId: company._id, field }).sort({ createdAt: -1, _id: -1 }).limit(100).select("text -_id").lean(),
        TradeDocumentModel.find({
          ownerCompanyId: company._id,
          isDeleted: { $ne: true },
          [path]: { $type: "string", $ne: "" },
        }).sort({ createdAt: -1, _id: -1 }).limit(100).select(`${path} -_id`).lean(),
      ]);
      const savedTexts = saved.map(row => row.text);
      const seen = new Set(savedTexts);
      const recent: string[] = [];
      for (const document of documents) {
        const value = document.terms?.[field];
        const text = typeof value === "string" ? value.trim() : "";
        if (!text || seen.has(text)) continue;
        recent.push(text);
        seen.add(text);
        if (recent.length === 10) break;
      }
      res.set("Cache-Control", "private, no-store");
      return res.json({ success: true, data: { saved: savedTexts, recent } });
    } catch (error) {
      next(error);
    }
  }

  async saveReusableTerm(req: Request, res: Response, next: NextFunction) {
    try {
      const company = await resolveTermsCompany(req, res, req.body?.companyId);
      if (!company) return;
      const field = DOCUMENT_TERM_FIELDS.find(value => value === req.body?.field);
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!field || !text || text.length > DOCUMENT_TERM_MAX_LENGTH) {
        return res.status(400).json({ success: false, message: `Enter a valid term of up to ${DOCUMENT_TERM_MAX_LENGTH} characters.` });
      }

      const identity = { ownerCompanyId: company._id, field, textDigest: createHash("sha256").update(text).digest("hex") };
      try {
        await DocumentTermModel.updateOne(identity, { $setOnInsert: { ...identity, text } }, { upsert: true, runValidators: true });
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
      return res.json({ success: true, data: { text } });
    } catch (error) {
      next(error);
    }
  }

  async listCustomers(req: Request, res: Response, next: NextFunction) {
    try {
      const issuer = await approvedAssociateCompany(req, res); if (!issuer) return;
      const rows = await CommercialCustomerModel.find({ ownerCompanyId: issuer._id }).sort({ updatedAt: -1 }).limit(500).lean();
      return res.json({ success: true, data: rows.map(exposeCustomer) });
    } catch (error) { next(error); }
  }

  async listRecipientDirectory(req: Request, res: Response, next: NextFunction) {
    try {
      const issuer = await approvedAssociateCompany(req, res); if (!issuer) return;
      const rows = await AssociateCompanyModel.find({
        referredByCompanyId: issuer._id,
        registrationStatus: "APPROVED",
        isDeleted: { $ne: true },
      }).sort({ name: 1 }).select("name email phone address gstin logo").limit(500).lean();
      return res.json({ success: true, data: rows.map((row: any) => ({
        id: row._id, name: row.name || "", email: row.email || "", phone: row.phone || "",
        billingAddress: row.address || "", gstin: row.gstin || "", logo: row.logo || "",
      })) });
    } catch (error) { next(error); }
  }

  async createCustomer(req: Request, res: Response, next: NextFunction) {
    try {
      const issuer = await approvedAssociateCompany(req, res); if (!issuer) return;
      const recipientRole = String(req.body?.recipientRole || "BOTH").toUpperCase();
      const input = { name: String(req.body?.name || "").trim(), contactName: String(req.body?.contactName || "").trim(), email: String(req.body?.email || "").trim().toLowerCase(), billingAddress: String(req.body?.billingAddress || "").trim(), phone: String(req.body?.phone || "").trim(), gstin: String(req.body?.gstin || "").trim(), linkedCompanyId: toObjectId(req.body?.linkedCompanyId), recipientRole };
      if (!input.name || !input.contactName || !/^\S+@\S+\.\S+$/.test(input.email) || !input.billingAddress) return res.status(400).json({ success: false, message: "Customer name, contact, email and billing address are required." });
      if (!["BUYER", "SELLER", "BOTH"].includes(recipientRole)) return res.status(400).json({ success: false, message: "Choose Buyer, Seller, or Both." });
      if (input.linkedCompanyId && !await AssociateCompanyModel.exists({ _id: input.linkedCompanyId, referredByCompanyId: issuer._id, registrationStatus: "APPROVED", isDeleted: { $ne: true } })) return res.status(400).json({ success: false, message: "Only a directly referred company can be linked." });
      const created = await CommercialCustomerModel.create({ ...input, ownerCompanyId: issuer._id });
      return res.status(201).json({ success: true, data: exposeCustomer(created) });
    } catch (error) { next(error); }
  }

  async updateCustomer(req: Request, res: Response, next: NextFunction) {
    try {
      const issuer = await approvedAssociateCompany(req, res); if (!issuer) return;
      if (!Types.ObjectId.isValid(String(req.params.id || ""))) return res.status(400).json({ success: false, message: "Invalid customer id." });
      const recipientRole = String(req.body?.recipientRole || "BOTH").toUpperCase();
      const input = { name: String(req.body?.name || "").trim(), contactName: String(req.body?.contactName || "").trim(), email: String(req.body?.email || "").trim().toLowerCase(), billingAddress: String(req.body?.billingAddress || "").trim(), phone: String(req.body?.phone || "").trim(), gstin: String(req.body?.gstin || "").trim(), linkedCompanyId: toObjectId(req.body?.linkedCompanyId), recipientRole };
      if (!input.name || !input.contactName || !/^\S+@\S+\.\S+$/.test(input.email) || !input.billingAddress) return res.status(400).json({ success: false, message: "Customer name, contact, email and billing address are required." });
      if (!["BUYER", "SELLER", "BOTH"].includes(recipientRole)) return res.status(400).json({ success: false, message: "Choose Buyer, Seller, or Both." });
      if (input.linkedCompanyId && !await AssociateCompanyModel.exists({ _id: input.linkedCompanyId, referredByCompanyId: issuer._id, registrationStatus: "APPROVED", isDeleted: { $ne: true } })) return res.status(400).json({ success: false, message: "Only a directly referred company can be linked." });
      const updated = await CommercialCustomerModel.findOneAndUpdate({ _id: req.params.id, ownerCompanyId: issuer._id }, input, { new: true, runValidators: true });
      return updated ? res.json({ success: true, data: exposeCustomer(updated) }) : res.status(404).json({ success: false, message: "Customer not found." });
    } catch (error) { next(error); }
  }

  async issue(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res); if (!result) return;
      if (["BILL_OF_LADING", "AIR_WAYBILL"].includes(String(result.doc.type || "")) && String(result.doc.sourceMode || "") !== "UPLOADED") return res.status(409).json({ success: false, message: "OBAOL-generated Bills of Lading and Air Waybills are drafts only. Upload the carrier-issued original for verification." });
      if (result.doc.status !== "DRAFT") return res.status(409).json({ success: false, message: "Only a draft can be issued." });
      if (!String(result.doc?.issuer?.name || exposeDocument(result.doc).issuer?.name || "").trim() || !String(exposeDocument(result.doc).recipient?.name || "").trim()) {
        return res.status(409).json({ success: false, message: "The issuing and receiving legal company names are required before this document can be issued." });
      }
      const requestedSignature = Boolean(req.body?.signatureId);
      const signature = requestedSignature ? await issuerSignatureSnapshot(req, result.doc.ownerCompanyId, req.body?.signatureId) : null;
      if (requestedSignature && !signature) return res.status(409).json({ success: false, code: "SIGNATURE_INVALID", message: "Select a valid active personal or company signature, or issue the document without one." });
      const template: any = await resolveDocumentTemplate(result.doc, true);
      if (!template) return res.status(409).json({ success: false, message: "Choose an available published template before issuing." });
      if (template._id) {
        result.doc.selectedTemplateId = template._id;
        result.doc.selectedTemplateVersion = template.version;
      }
      const authorizationPayload = sensitiveDocumentPayload("DOCUMENT_ISSUE", result.doc, signature ? { signatureId: signature.signatureId, signatureVersion: signature.signatureVersion, signatureChecksum: signature.signatureChecksum } : {});
      const authorization: any = signature
        ? await consumeAuthorizationIntent(req, String(req.body?.authorizationIntentId || ""), "DOCUMENT_ISSUE", authorizationPayload)
        : null;
      result.doc.status = "SENT"; result.doc.issuedAt = new Date(); result.doc.revisionOpenKey = null; result.doc.issuerSignatureSnapshot = signature || undefined;
      result.doc.auditEvents.push({ action: "ISSUED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: signature ? { signatureMode: "SIGNED", authorizationIntentId: authorization._id, authenticationMethod: authorization.authenticationMethod, signatureId: signature.signatureId, signatureVersion: signature.signatureVersion } : { signatureMode: "UNSIGNED" } });
      const finalizedPdf = await renderPdfForDocument(result.doc);
      const finalized = await putObject({ domain: "finalized-documents", body: finalizedPdf, originalName: `${String(result.doc.documentNumber).replace(/[^a-z0-9_-]+/gi, "-")}.pdf`, mimeType: "application/pdf", metadata: { documentId: String(result.doc._id), revision: String(result.doc.revision || 1), contentHash: authorizationPayload.documentContentHash } });
      result.doc.finalizedObjectKey = finalized.objectKey; result.doc.finalizedChecksum = finalized.checksum; result.doc.finalizedSize = finalized.size; result.doc.finalizedAt = new Date();
      result.doc.auditEvents.push({ action: "FINALIZED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { checksum: finalized.checksum, contentHash: authorizationPayload.documentContentHash } }); await result.doc.save();
      if (result.doc.enquiryId && await pairIsComplete(result.doc)) {
        const enquiry: any = await InquiryModel.findById(result.doc.enquiryId);
        if (enquiry) {
          if (result.doc.type === "LOI" && !enquiry.loiSubmittedAt) enquiry.loiSubmittedAt = new Date();
          if (result.doc.type === "QUOTATION" && !enquiry.quotationCreatedAt) enquiry.quotationCreatedAt = new Date();
          if (result.doc.type === "PROFORMA_INVOICE" && !enquiry.proformaCreatedAt) enquiry.proformaCreatedAt = new Date();
          if (result.doc.type === "PURCHASE_ORDER" && !enquiry.poSubmittedAt) enquiry.poSubmittedAt = new Date();
          await enquiry.save();
        }
      }
      return res.json({ success: true, data: exposeDocument(result.doc) });
    } catch (error) { next(error); }
  }

  async invite(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res, true, true); if (!result) return;
      if (result.doc.status === "DRAFT") return res.status(409).json({ success: false, message: "Issue the document before creating an invitation." });
      const expiresInDays = Number(req.body?.expiresInDays ?? 30);
      if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90) return res.status(400).json({ success: false, message: "Invitation expiry must be between 1 and 90 days." });
      const sendEmail = req.body?.sendEmail === true;
      const recipientParty = exposeDocument(result.doc).recipient;
      if (!recipientParty?.companyId && !recipientParty?.associateId) {
        return res.status(409).json({ success: false, code: "OBAOL_RECIPIENT_REQUIRED", message: "Link this recipient to an OBAOL company before sharing the published document." });
      }
      const recipientEmail = String(req.body?.recipientEmail || recipientParty?.email || "").trim().toLowerCase();
      if (sendEmail && !/^\S+@\S+\.\S+$/.test(recipientEmail)) return res.status(400).json({ success: false, message: "Enter a valid recipient email address." });
      const message = String(req.body?.message || "").trim();
      if (message.length > 1000) return res.status(400).json({ success: false, message: "Invitation message cannot exceed 1000 characters." });
      const idempotencyKey = String(req.body?.idempotencyKey || randomBytes(16).toString("hex")).trim();
      if (!idempotencyKey || idempotencyKey.length > 200) return res.status(400).json({ success: false, message: "Invalid invitation idempotency key." });
      const token = invitationToken(result.doc._id, idempotencyKey);
      const frontendUrl = resolvePublicFrontendUrl();
      const inviteUrl = `${frontendUrl}/documents/share/${token}`;
      if (result.doc.inviteIdempotencyKey === idempotencyKey && result.doc.inviteTokenHash === tokenHash(token) && !result.doc.inviteRevokedAt) {
        return res.json({ success: true, data: exposeDocument(result.doc), inviteUrl, emailDelivery: "notRequested", expiresAt: result.doc.inviteExpiresAt, reused: true });
      }
      const inviteAuthorizationPayload = sensitiveDocumentPayload("DOCUMENT_INVITE", result.doc, { recipient: sendEmail ? recipientEmail : undefined, message, expiresInDays, channel: sendEmail ? "EMAIL" : "LINK" });
      const inviteAuthorization: any = result.doc.issuerSignatureSnapshot?.imageDataUrl
        ? await consumeAuthorizationIntent(req, String(req.body?.authorizationIntentId || ""), "DOCUMENT_INVITE", inviteAuthorizationPayload)
        : null;
      const replacing = Boolean(result.doc.inviteTokenHash && !result.doc.inviteRevokedAt);
      result.doc.inviteIdempotencyKey = idempotencyKey;
      result.doc.inviteTokenHash = tokenHash(token); result.doc.inviteExpiresAt = new Date(Date.now() + expiresInDays * 86400000); result.doc.inviteRevokedAt = null;
      result.doc.invitationSentAt = sendEmail ? new Date() : null;
      result.doc.firstViewedAt = null; result.doc.lastViewedAt = null; result.doc.viewCount = 0; result.doc.lastDownloadedAt = null; result.doc.downloadCount = 0;
      result.doc.auditEvents.push({ action: replacing ? "INVITE_LINK_REPLACED" : "INVITE_LINK_CREATED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: inviteAuthorization ? { expiresInDays, authorizationIntentId: inviteAuthorization._id, authenticationMethod: inviteAuthorization.authenticationMethod } : { expiresInDays, signatureMode: "UNSIGNED" } });
      await result.doc.save();
      let emailDelivery: "notRequested" | "sent" | "failed" = "notRequested", emailWarning = "";
      if (sendEmail) {
        try {
          const template = buildTradeDocumentEmail({ docType: result.doc.type, documentNumber: result.doc.documentNumber, status: result.doc.status, buyerName: result.doc.buyer?.name, sellerName: result.doc.seller?.name, recipientName: recipientParty?.contactName || recipientParty?.name, invitationUrl: inviteUrl, expiresAt: result.doc.inviteExpiresAt.toISOString(), message, companyName: result.issuer.name, senderName: await documentEmailSenderName(req), obaolUrl: frontendUrl });
          await sendTradeDocumentEmail(recipientEmail, template.subject, template.htmlPart, template.textPart);
          emailDelivery = "sent";
          result.doc.auditEvents.push({ action: "INVITATION_EMAIL_SENT", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { recipientEmail } });
        } catch {
          emailDelivery = "failed"; emailWarning = "The secure link was created, but the email could not be sent. Copy the link and share it manually.";
          result.doc.auditEvents.push({ action: "INVITATION_EMAIL_FAILED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { recipientEmail } });
        }
        await result.doc.save();
      }
      return res.json({ success: true, data: exposeDocument(result.doc), inviteUrl, emailDelivery, ...(emailWarning ? { emailWarning } : {}), expiresAt: result.doc.inviteExpiresAt, reused: false });
    } catch (error) { next(error); }
  }

  async revokeInvite(req: Request, res: Response, next: NextFunction) {
    try { const result = await ownedCommercialDocument(req, res); if (!result) return; result.doc.inviteRevokedAt = new Date(); result.doc.auditEvents.push({ action: "INVITE_REVOKED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role) }); await result.doc.save(); return res.json({ success: true, data: exposeDocument(result.doc) }); } catch (error) { next(error); }
  }

  async getShared(req: Request, res: Response, next: NextFunction) {
    try {
      const token = String(req.params.token || "");
      if (!/^[a-f0-9]{64}$/.test(token)) return res.status(404).json({ success: false, message: "Invitation not found." });
      const doc: any = await TradeDocumentModel.findOne({ inviteTokenHash: tokenHash(token), isDeleted: { $ne: true } }).select("+inviteTokenHash +finalizedObjectKey");
      if (!doc || !doc.inviteExpiresAt || doc.inviteExpiresAt.getTime() < Date.now() || doc.inviteRevokedAt || doc.status === "DRAFT") return res.status(404).json({ success: false, message: "Invitation expired or unavailable." });
      if (!await canAccessSharedDocument(req, doc)) return res.status(403).json({ success: false, message: "This document is not assigned to your OBAOL company." });
      const now = new Date();
      doc.firstViewedAt = doc.firstViewedAt || now; doc.lastViewedAt = now; doc.viewCount = Number(doc.viewCount || 0) + 1;
      doc.auditEvents.push({ action: "RECIPIENT_VIEWED", actorId: null, actorRole: "recipient" });
      await doc.save();
      return res.json({ success: true, data: exposeSharedDocument(doc) });
    } catch (error) { next(error); }
  }

  async requestDecisionOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const token = String(req.params.token || "");
      if (!/^[a-f0-9]{64}$/.test(token)) return res.status(404).json({ success: false, message: "Invitation not found." });
      const invitationHash = tokenHash(token);
      const doc: any = await TradeDocumentModel.findOne({ inviteTokenHash: invitationHash, type: "QUOTATION", status: "SENT", inviteRevokedAt: null, inviteExpiresAt: { $gt: new Date() }, isDeleted: { $ne: true } }).select("+inviteTokenHash");
      if (!doc) return res.status(404).json({ success: false, message: "This quotation invitation is expired or unavailable." });
      const recipientEmail = String(doc.buyer?.email || "").trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(recipientEmail)) return res.status(409).json({ success: false, message: "The quotation does not have a valid recipient email." });
      const latest: any = await TradeDocumentDecisionOtpModel.findOne({ documentId: doc._id, invitationHash }).sort({ createdAt: -1 }).lean();
      if (latest?.resendAvailableAt && new Date(latest.resendAvailableAt).getTime() > Date.now()) {
        const retryAfter = Math.ceil((new Date(latest.resendAvailableAt).getTime() - Date.now()) / 1000);
        res.setHeader("Retry-After", String(retryAfter));
        return res.status(429).json({ success: false, code: "OTP_COOLDOWN", message: `Wait ${retryAfter} seconds before requesting another code.`, retryAfter });
      }
      const code = randomInt(100000, 1000000).toString();
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      await TradeDocumentDecisionOtpModel.create({ documentId: doc._id, invitationHash, recipientEmail, otpHash: decisionSecretHash(code, doc._id), expiresAt, resendAvailableAt: new Date(Date.now() + 60 * 1000) });
      try {
        await sendTradeDocumentEmail(recipientEmail, `Verification code for ${doc.documentNumber}`, `<div style="font-family:Arial,sans-serif"><h2>Confirm your quotation decision</h2><p>Use this code to respond to <strong>${String(doc.documentNumber).replace(/[<>&]/g, "")}</strong>.</p><p style="font-size:26px;letter-spacing:6px;font-weight:700">${code}</p><p>This code expires in 5 minutes. Do not share it.</p></div>`, `Your verification code for ${doc.documentNumber} is ${code}. It expires in 5 minutes.`);
      } catch (error) {
        await TradeDocumentDecisionOtpModel.deleteMany({ documentId: doc._id, invitationHash, otpHash: decisionSecretHash(code, doc._id) });
        throw error;
      }
      doc.auditEvents.push({ action: "RECIPIENT_DECISION_OTP_SENT", actorId: null, actorRole: "recipient", metadata: { recipientEmail: maskedEmail(recipientEmail) } });
      await doc.save();
      return res.json({ success: true, data: { maskedEmail: maskedEmail(recipientEmail), expiresInSeconds: 300, resendInSeconds: 60 } });
    } catch (error) { next(error); }
  }

  async verifyDecisionOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const token = String(req.params.token || ""), code = String(req.body?.code || "").trim();
      if (!/^[a-f0-9]{64}$/.test(token)) return res.status(404).json({ success: false, message: "Invitation not found." });
      if (!/^\d{6}$/.test(code)) return res.status(400).json({ success: false, message: "Enter the 6-digit verification code." });
      const invitationHash = tokenHash(token);
      const doc: any = await TradeDocumentModel.findOne({ inviteTokenHash: invitationHash, type: "QUOTATION", status: "SENT", inviteRevokedAt: null, inviteExpiresAt: { $gt: new Date() }, isDeleted: { $ne: true } }).select("+inviteTokenHash");
      if (!doc) return res.status(404).json({ success: false, message: "This quotation invitation is expired or unavailable." });
      const record: any = await TradeDocumentDecisionOtpModel.findOne({ documentId: doc._id, invitationHash, verifiedAt: null, usedAt: null, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }).select("+otpHash");
      if (!record || Number(record.attempts || 0) >= Number(record.maxAttempts || 5)) return res.status(400).json({ success: false, code: "OTP_EXPIRED", message: "The verification code is invalid or expired." });
      const matches = secureHashEqual(String(record.otpHash || ""), decisionSecretHash(code, doc._id));
      if (!matches) {
        record.attempts = Number(record.attempts || 0) + 1; await record.save();
        doc.auditEvents.push({ action: "RECIPIENT_DECISION_OTP_FAILED", actorId: null, actorRole: "recipient" }); await doc.save();
        return res.status(400).json({ success: false, code: "OTP_INVALID", message: "The verification code is invalid or expired.", attemptsRemaining: Math.max(0, Number(record.maxAttempts || 5) - record.attempts) });
      }
      const decisionToken = randomBytes(32).toString("hex");
      record.verifiedAt = new Date(); record.decisionTokenHash = decisionSecretHash(decisionToken, doc._id); record.decisionTokenExpiresAt = new Date(Date.now() + 10 * 60 * 1000); await record.save();
      doc.auditEvents.push({ action: "RECIPIENT_DECISION_OTP_VERIFIED", actorId: null, actorRole: "recipient" }); await doc.save();
      return res.json({ success: true, data: { decisionToken, expiresInSeconds: 600 } });
    } catch (error) { next(error); }
  }

  async sharedPdf(req: Request, res: Response, next: NextFunction) {
    try {
      const token = String(req.params.token || "");
      if (!/^[a-f0-9]{64}$/.test(token)) return res.status(404).json({ success: false, message: "Invitation not found." });
      const doc: any = await TradeDocumentModel.findOne({ inviteTokenHash: tokenHash(token), isDeleted: { $ne: true } }).select("+inviteTokenHash");
      if (!doc || !doc.inviteExpiresAt || doc.inviteExpiresAt.getTime() < Date.now() || doc.inviteRevokedAt || doc.status === "DRAFT") return res.status(404).json({ success: false, message: "Invitation expired or unavailable." });
      if (!await canAccessSharedDocument(req, doc)) return res.status(403).json({ success: false, message: "This document is not assigned to your OBAOL company." });
      doc.lastDownloadedAt = new Date(); doc.downloadCount = Number(doc.downloadCount || 0) + 1;
      doc.auditEvents.push({ action: "RECIPIENT_PDF_DOWNLOADED", actorId: null, actorRole: "recipient" });
      await doc.save();
      const pdf = await renderPdfForDocument(doc);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${String(doc.documentNumber).replace(/[^a-z0-9_-]+/gi, "-")}.pdf"`);
      return res.send(pdf);
    } catch (error) { next(error); }
  }

  async sharedRender(req: Request, res: Response, next: NextFunction) {
    try {
      const token = String(req.params.token || "");
      if (!/^[a-f0-9]{64}$/.test(token)) return res.status(404).send("Invitation not found.");
      const doc: any = await TradeDocumentModel.findOne({ inviteTokenHash: tokenHash(token), isDeleted: { $ne: true } }).select("+inviteTokenHash");
      if (!doc || !doc.inviteExpiresAt || doc.inviteExpiresAt.getTime() < Date.now() || doc.inviteRevokedAt || doc.status === "DRAFT") return res.status(404).send("Invitation expired or unavailable.");
      if (!await canAccessSharedDocument(req, doc)) return res.status(403).send("This document is not assigned to your OBAOL company.");
      const template = await resolveDocumentTemplate(doc);
      res.type("html").setHeader("Cache-Control", "private, no-store");
      return res.send(renderDocumentHtml(doc.toObject(), template));
    } catch (error) { next(error); }
  }

  async buyerDecision(req: Request, res: Response, next: NextFunction) {
    try {
      const decision = String(req.body?.decision || "").toUpperCase();
      if (!["ACCEPTED", "REJECTED"].includes(decision)) return res.status(400).json({ success: false, message: "Choose ACCEPTED or REJECTED." });
      const token = String(req.params.token || "");
      const invitationHash = tokenHash(token);
      const doc: any = await TradeDocumentModel.findOne({ inviteTokenHash: invitationHash, type: "QUOTATION", status: { $in: ["SENT", "ACCEPTED", "REJECTED"] }, inviteRevokedAt: null, inviteExpiresAt: { $gt: new Date() } }).select("+inviteTokenHash");
      if (!doc) return res.status(404).json({ success: false, message: "Invitation expired or unavailable." });
      if (["ACCEPTED", "REJECTED"].includes(doc.status)) {
        return doc.status === decision
          ? res.json({ success: true, data: exposeDocument(doc), reused: true })
          : res.status(409).json({ success: false, message: `This quotation was already ${String(doc.status).toLowerCase()}.` });
      }
      let decisionSource: "PORTAL" | "EMAIL_OTP" = "PORTAL";
      if (req.user?.id) {
        const associate: any = await AssociateModel.findById(req.user.id).select("associateCompany").lean();
        if (!associate?.associateCompany || String(associate.associateCompany) !== String(doc.buyer?.companyId || "")) return res.status(403).json({ success: false, message: "This quotation is assigned to another buyer company." });
      } else {
        const decisionToken = String(req.body?.decisionToken || "");
        if (!/^[a-f0-9]{64}$/.test(decisionToken)) return res.status(401).json({ success: false, code: "DECISION_VERIFICATION_REQUIRED", message: "Verify the invited email before responding." });
        const record: any = await TradeDocumentDecisionOtpModel.findOneAndUpdate({ documentId: doc._id, invitationHash, verifiedAt: { $ne: null }, usedAt: null, decisionTokenExpiresAt: { $gt: new Date() }, decisionTokenHash: decisionSecretHash(decisionToken, doc._id) }, { $set: { usedAt: new Date() } }, { new: true }).select("+decisionTokenHash");
        if (!record) return res.status(401).json({ success: false, code: "DECISION_TOKEN_EXPIRED", message: "Decision verification expired. Request a new code." });
        decisionSource = "EMAIL_OTP";
      }
      doc.status = decision; doc.decision = decision; doc.decidedAt = new Date(); doc.decisionSource = decisionSource;
      doc.auditEvents.push({ action: `QUOTATION_${decision}`, actorId: req.user?.id || null, actorRole: "buyer" }); await doc.save();
      const ownerRecipients = new Map<string, "Associate">();
      const owners: any[] = await AssociateModel.find({ associateCompany: doc.ownerCompanyId, isDeleted: { $ne: true }, isActive: { $ne: false } }).select("_id").lean();
      owners.forEach((owner: any) => notificationService.addRecipient(ownerRecipients, owner._id, "Associate"));
      await notificationService.createNotifications({
        recipientMap: ownerRecipients,
        type: NotificationTypes.QUOTATION_DECIDED,
        title: `Quotation ${decision === "ACCEPTED" ? "accepted" : "rejected"}`,
        message: `${doc.documentNumber} was ${decision.toLowerCase()} by the recipient.${decision === "ACCEPTED" ? " Review it and convert it to an order when ready." : " Create a revision if updated terms are needed."}`,
        entityType: NotificationEntityTypes.DOCUMENT,
        entityId: doc._id,
        route: `/dashboard/documentation/${doc._id}`,
        payload: { documentId: doc._id, decision },
        priority: decision === "ACCEPTED" ? "high" : "medium",
      }).catch(() => []);
      return res.json({ success: true, data: exposeDocument(doc) });
    } catch (error) { next(error); }
  }

  async recordDecision(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res); if (!result) return;
      const decision = String(req.body?.decision || "").toUpperCase();
      if (result.doc.type !== "QUOTATION" || result.doc.status !== "SENT" || !["ACCEPTED", "REJECTED"].includes(decision)) return res.status(409).json({ success: false, message: "Only an issued quotation awaiting a response can be decided." });
      result.doc.status = decision; result.doc.decision = decision; result.doc.decidedAt = req.body?.decidedAt ? new Date(req.body.decidedAt) : new Date(); result.doc.decisionSource = "SELLER_RECORDED"; result.doc.decisionReference = String(req.body?.reference || ""); result.doc.decisionNotes = String(req.body?.notes || ""); result.doc.decisionProofUrl = req.body?.proofUrl || null;
      result.doc.auditEvents.push({ action: `QUOTATION_${decision}_RECORDED`, actorId: req.user?.id || null, actorRole: "seller", metadata: { reference: result.doc.decisionReference } }); await result.doc.save();
      return res.json({ success: true, data: exposeDocument(result.doc) });
    } catch (error) { next(error); }
  }

  async revise(req: Request, res: Response, next: NextFunction) {
    let revisionOpenKey = "";
    try {
      const result = await ownedCommercialDocument(req, res); if (!result) return;
      if (result.doc.status === "DRAFT") return res.status(409).json({ success: false, message: "Edit the draft directly." });
      const root = result.doc.revisionOf || result.doc._id;
      revisionOpenKey = `${String(result.issuer._id)}:${String(root)}`;
      let existingDraft = await TradeDocumentModel.findOne({ revisionOpenKey, status: "DRAFT", isDeleted: { $ne: true } });
      if (!existingDraft) {
        existingDraft = await TradeDocumentModel.findOne({ ownerCompanyId: result.issuer._id, revisionOf: root, status: "DRAFT", isDeleted: { $ne: true } }).sort({ createdAt: -1 });
        if (existingDraft) { existingDraft.revisionOpenKey = revisionOpenKey; await existingDraft.save(); }
      }
      if (existingDraft) return res.json({ success: true, data: exposeDocument(existingDraft), reused: true });
      const latest: any = await TradeDocumentModel.findOne({ ownerCompanyId: result.issuer._id, $or: [{ _id: root }, { revisionOf: root }], isDeleted: { $ne: true } }).sort({ revision: -1 }).select("revision").lean();
      const revision = await TradeDocumentModel.create({ ...result.doc.toObject(), _id: undefined, createdAt: undefined, updatedAt: undefined, pairLegKey: null, invoiceSourceId: null, sourceQuotationId: null, sourceDocumentId: result.doc.sourceDocumentId || result.doc.sourceQuotationId || null, conversionRuleId: null, documentNumber: await generateDocumentNumber(result.issuer._id, result.doc.type, buildCompanyCode(result.issuer)), revision: Number(latest?.revision || result.doc.revision || 1) + 1, revisionOf: root, revisionOpenKey, status: "DRAFT", orderId: null, issuedAt: null, decision: null, decidedAt: null, decisionSource: null, decisionReference: "", decisionNotes: "", decisionProofUrl: null, payments: [], inviteTokenHash: null, inviteIdempotencyKey: null, inviteExpiresAt: null, inviteRevokedAt: null, invitationSentAt: null, firstViewedAt: null, lastViewedAt: null, viewCount: 0, lastDownloadedAt: null, downloadCount: 0, auditEvents: [{ action: "REVISION_CREATED", actorId: req.user?.id || null, actorRole: "seller", metadata: { sourceId: result.doc._id } }] });
      return res.status(201).json({ success: true, data: exposeDocument(revision), reused: false });
    } catch (error: any) {
      if (error?.code === 11000) {
        const existing = revisionOpenKey ? await TradeDocumentModel.findOne({ status: "DRAFT", revisionOpenKey, isDeleted: { $ne: true } }) : null;
        if (existing) return res.json({ success: true, data: exposeDocument(existing), reused: true });
      }
      next(error);
    }
  }

  async revisions(req: Request, res: Response, next: NextFunction) {
    try { const result = await ownedCommercialDocument(req, res); if (!result) return; const root = result.doc.revisionOf || result.doc._id; const rows = await TradeDocumentModel.find({ ownerCompanyId: result.issuer._id, $or: [{ _id: root }, { revisionOf: root }] }).sort({ createdAt: 1 }).lean(); return res.json({ success: true, data: rows.map((row: any, index: number) => ({ ...exposeDocument(row), revision: index + 1, storedRevision: row.revision })) }); } catch (error) { next(error); }
  }

  private async createLinkedDraft(req: Request, source: any, company: any, type: string, ruleId?: Types.ObjectId) {
    const invoice = type === "INVOICE" && ["QUOTATION", "PROFORMA_INVOICE"].includes(source.type);
    const quotation = invoice && source.type === "PROFORMA_INVOICE" && source.sourceDocumentId
      ? await TradeDocumentModel.findOne({ _id: source.sourceDocumentId, ownerCompanyId: company._id, type: "QUOTATION", isDeleted: { $ne: true } }).select("_id").lean()
      : null;
    const quotationId = invoice && source.type === "QUOTATION" ? source._id : quotation?._id;
    const invoiceSourceId = invoice ? quotationId || source._id : null;
    const proformas = quotationId
      ? await TradeDocumentModel.distinct("_id", { ownerCompanyId: company._id, type: "PROFORMA_INVOICE", sourceDocumentId: quotationId })
      : [];
    const existingFilter = {
      ownerCompanyId: company._id,
      type,
      isDeleted: { $ne: true },
      ...(invoice ? { $or: [
        { invoiceSourceId },
        ...(quotationId ? [{ sourceQuotationId: quotationId }] : []),
        { sourceDocumentId: { $in: [source._id, ...(quotationId ? [quotationId] : []), ...proformas] } },
      ] } : { sourceDocumentId: source._id, conversionRuleId: ruleId }),
    };
    const existing = await TradeDocumentModel.findOne(existingFilter);
    if (existing) return { document: existing, reused: true };

    await ensureDefaultDocumentTemplate(type);
    const template: any = await resolveTemplateForRender(type, String(company._id));
    const original = source.toObject();
    try {
      const document = await TradeDocumentModel.create({
        type,
        status: "DRAFT",
        documentNumber: await generateDocumentNumber(company._id, type, buildCompanyCode(company)),
        ownerCompanyId: company._id,
        customerId: original.customerId,
        buyer: original.buyer,
        seller: original.seller,
        lineItems: original.lineItems,
        totals: original.totals,
        terms: original.terms,
        documentData: ["INVOICE", "PROFORMA_INVOICE"].includes(type)
          ? { reference: original.documentData?.reference }
          : original.documentData,
        gst: original.gst ? {
          registrationId: original.gst.registrationId,
          placeOfSupply: original.gst.placeOfSupply,
          recipientType: original.gst.recipientType,
          supplyType: original.gst.supplyType,
          reverseCharge: original.gst.reverseCharge,
          exchangeRate: original.gst.exchangeRate,
        } : undefined,
        orderId: original.orderId,
        enquiryId: original.enquiryId,
        audienceScope: original.audienceScope,
        direction: original.direction,
        isDemo: original.isDemo,
        demoTag: original.demoTag,
        demoCreatedBy: original.demoCreatedBy,
        sourceDocumentId: source._id,
        sourceQuotationId: quotationId,
        invoiceSourceId,
        conversionRuleId: ruleId,
        dueDate: invoice ? req.body?.dueDate || null : null,
        selectedTemplateId: template?._id || null,
        selectedTemplateVersion: template?.version || null,
        createdBy: req.user?.id || null,
        auditEvents: [{
          action: "DOCUMENT_CONVERTED",
          actorId: req.user?.id || null,
          actorRole: normalizeRole(req.user?.role),
          metadata: { sourceDocumentId: source._id, conversionRuleId: ruleId },
        }],
      });
      return { document, reused: false };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const document = await TradeDocumentModel.findOne(existingFilter);
      if (!document) throw error;
      return { document, reused: true };
    }
  }

  async toInvoice(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res, false, true, true);
      if (!result) return;
      const { doc, issuer } = result;
      if (!(doc.type === "QUOTATION" && doc.status === "ACCEPTED") && !(doc.type === "PROFORMA_INVOICE" && doc.status === "SENT")) {
        return res.status(409).json({ success: false, message: "An accepted quotation or published proforma invoice is required." });
      }
      const { document, reused } = await this.createLinkedDraft(req, doc, issuer, "INVOICE");
      return res.status(reused ? 200 : 201).json({ success: true, data: exposeDocument(document), reused });
    } catch (error) { next(error); }
  }

  async convert(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res, false, true); if (!result) return;
      const rule: any = await DocumentConversionRuleModel.findOne({ _id: req.params.ruleId, sourceType: result.doc.type, sourceStatuses: result.doc.status, isActive: true, isDeleted: { $ne: true } }).lean();
      if (!rule) return res.status(409).json({ success: false, message: "This conversion is not available for the document's current type and status." });
      if (rule.targetKind === "DOCUMENT") {
        const { document, reused } = await this.createLinkedDraft(req, result.doc, result.issuer, rule.targetDocumentType, rule._id);
        return res.status(reused ? 200 : 201).json({ success: true, data: exposeDocument(document), targetKind: "DOCUMENT", reused });
      }
      const existingOrder: any = await OrderModel.findOne({ sourceTradeDocumentId: result.doc._id, documentConversionRuleId: rule._id });
      if (existingOrder) {
        if (String(result.doc.orderId || "") !== String(existingOrder._id)) {
          result.doc.orderId = existingOrder._id;
          await result.doc.save();
        }
        return res.json({ success: true, data: existingOrder, targetKind: "ORDER", route: `/dashboard/orders/${existingOrder._id}`, reused: true });
      }
      const item = result.doc.lineItems?.[0] || {};
      const storedConversion = result.doc.documentData?.conversionOrder || {};
      const submittedConversion = req.body?.conversionOrder && typeof req.body.conversionOrder === "object" ? req.body.conversionOrder : {};
      const configured = {
        ...storedConversion,
        ...submittedConversion,
        externalBuyer: { ...(storedConversion.externalBuyer || {}), ...(submittedConversion.externalBuyer || {}) },
        externalSeller: { ...(storedConversion.externalSeller || {}), ...(submittedConversion.externalSeller || {}) },
        externalProduct: { ...(storedConversion.externalProduct || {}), ...(submittedConversion.externalProduct || {}) },
        executionContext: { ...(storedConversion.executionContext || {}), ...(submittedConversion.executionContext || {}) },
        responsibilities: { ...(storedConversion.responsibilities || {}), ...(submittedConversion.responsibilities || {}) },
      };
      const prepared = prepareExternalOrder({
        ...configured,
        externalBuyer: { name: result.doc.buyer?.name, email: result.doc.buyer?.email, phone: result.doc.buyer?.phone, ...configured.externalBuyer },
        externalSeller: { name: result.doc.seller?.name, email: result.doc.seller?.email, phone: result.doc.seller?.phone, ...configured.externalSeller },
        externalProduct: { name: item.description || item.productName, variant: item.productVariantName || "", quantity: item.quantity || item.quantityKG || item.quantityMT, unit: item.unit || "", ...configured.externalProduct },
        externalTradeType: configured.externalTradeType || result.doc.documentData?.tradeType,
        executionContext: configured.executionContext || result.doc.documentData?.executionContext,
        packagingSpecifications: configured.packagingSpecifications || result.doc.documentData?.packagingSpecifications,
        responsibilities: configured.responsibilities || result.doc.documentData?.responsibilities,
        externalRole: configured.externalRole || "SELLER",
      }, req.user?.id);
      if (!prepared.ok) return res.status(422).json({ success: false, code: "CONVERSION_REVIEW_REQUIRED", message: prepared.message });
      await ensureDefaultFlowRules();
      const firstStage: any = await FlowRuleModel.findOne({ flowType: "TRADE_ORDER", isDeleted: { $ne: true }, isActive: true, tradeType: { $in: [prepared.tradeType, "BOTH"] } }).sort({ sortOrder: 1 }).lean();
      const orderPayload: any = { ...prepared.payload, workflowStage: String(firstStage?.stageKey || "ORDER_CREATED"), associateCompanyId: result.issuer._id, sourceTradeDocumentId: result.doc._id, documentConversionRuleId: rule._id };
      orderPayload.dealSnapshot = buildExternalDealSnapshot(orderPayload);
      const paymentPlan = prepared.paymentTermId ? await buildPaymentPlanFromTermId(new Types.ObjectId(String(prepared.paymentTermId)), prepared.tradeType, orderPayload.dealSnapshot?.commercial) : null;
      const paymentPlanError = validatePaymentPlan(paymentPlan);
      if (paymentPlanError) return res.status(422).json({ success: false, code: "CONVERSION_REVIEW_REQUIRED", message: paymentPlanError });
      orderPayload.paymentPlan = paymentPlan;
      const order = await OrderModel.create(orderPayload);
      result.doc.orderId = order._id;
      result.doc.auditEvents.push({ action: "CONVERTED_TO_ORDER", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { orderId: order._id, conversionRuleId: rule._id } }); await result.doc.save();
      return res.status(201).json({ success: true, data: order, targetKind: "ORDER", route: `/dashboard/orders/${order._id}`, reused: false });
    } catch (error: any) {
      if (error?.code === 11000) {
        const existing: any = await OrderModel.findOne({ sourceTradeDocumentId: req.params.id, documentConversionRuleId: req.params.ruleId });
        if (existing) return res.json({ success: true, data: existing, targetKind: "ORDER", route: `/dashboard/orders/${existing._id}`, reused: true });
      }
      next(error);
    }
  }

  async addPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res, false, false, true); if (!result) return;
      if (result.doc.type !== "INVOICE" || !PUBLISHED_DOCUMENT_STATUSES.includes(result.doc.status)) {
        return res.status(409).json({ success: false, message: "Only issued invoices can receive payments." });
      }
      const amount = round2(Number(req.body?.amount));
      const paidAt = req.body?.paidAt ? new Date(req.body.paidAt) : new Date();
      const requestId = cleanText(req.body?.requestId, 100);
      const reference = cleanText(req.body?.reference, 250);
      const notes = cleanText(req.body?.notes, 1000);
      if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(paidAt.getTime())) {
        return res.status(400).json({ success: false, message: "Enter a positive payment amount and a valid date." });
      }
      const paymentFilter = {
        _id: result.doc._id,
        ownerCompanyId: result.issuer._id,
        type: "INVOICE",
        status: { $in: PUBLISHED_DOCUMENT_STATUSES },
        isDeleted: { $ne: true },
      };
      const payment = { amount, paidAt, reference, notes, requestId: requestId || null, recordedBy: req.user?.id || null };
      const updated = await TradeDocumentModel.findOneAndUpdate({
        ...paymentFilter,
        ...(requestId ? { "payments.requestId": { $ne: requestId } } : {}),
        $expr: { $gte: [
          { $round: [{ $subtract: ["$totals.grandTotal", { $sum: "$payments.amount" }] }, 2] },
          amount,
        ] },
      }, {
        $push: {
          payments: payment,
          auditEvents: { action: "PAYMENT_RECORDED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { amount, reference }, createdAt: new Date() },
        },
      }, { new: true, runValidators: true });
      if (updated) return res.json({ success: true, data: exposeDocument(updated) });
      if (requestId) {
        const recorded = await TradeDocumentModel.findOne({ ...paymentFilter, "payments.requestId": requestId });
        if (recorded) return res.json({ success: true, data: exposeDocument(recorded) });
      }
      return res.status(409).json({ success: false, message: "This payment exceeds the current balance or the invoice is no longer available for payments." });

    } catch (error) { next(error); }
  }

  async pdf(req: Request, res: Response, next: NextFunction) {
    try { const result = await ownedCommercialDocument(req, res); if (!result) return; const pdf = await renderPdfForDocument(result.doc); res.setHeader("Content-Type", "application/pdf"); res.setHeader("Content-Disposition", `attachment; filename="${String(result.doc.documentNumber).replace(/[^a-z0-9_-]+/gi, "-")}.pdf"`); return res.send(pdf); } catch (error) { next(error); }
  }

  async render(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res); if (!result) return;
      const template = await resolveDocumentTemplate(result.doc);
      res.type("html").setHeader("Cache-Control", "private, no-store");
      return res.send(renderDocumentHtml(result.doc.toObject(), template));
    } catch (error) { next(error); }
  }

  async selectTemplate(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res); if (!result) return;
      if (result.doc.status !== "DRAFT") return res.status(409).json({ success: false, message: "Issued documents keep their frozen template." });
      const templateId = String(req.body?.templateId || "");
      if (!Types.ObjectId.isValid(templateId)) return res.status(400).json({ success: false, message: "Choose a valid template." });
      const template: any = await DocumentTemplateModel.findOne({ ...templateAccessQuery(result.doc, templateId), isActive: true }).lean();
      if (!template) return res.status(404).json({ success: false, message: "Published template not found or unavailable for this company." });
      result.doc.selectedTemplateId = template._id;
      result.doc.selectedTemplateVersion = template.version;
      result.doc.auditEvents.push({ action: "TEMPLATE_SELECTED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { templateId: template._id, version: template.version } });
      await result.doc.save();
      return res.json({ success: true, data: exposeDocument(result.doc) });
    } catch (error) { next(error); }
  }

  async emailDeliveries(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await ownedCommercialDocument(req, res); if (!result) return;
      const rows = await DocumentEmailDeliveryModel.find({ companyId: result.issuer._id, documentId: result.doc._id }).sort({ createdAt: -1 }).limit(50).lean();
      return res.json({ success: true, data: rows });
    } catch (error) { next(error); }
  }

  async whatsappDeliveries(req: Request, res: Response, next: NextFunction) {
    try { if (!featureFlags.associateWhatsappIntegration) return res.status(403).json({ success: false, message: "WhatsApp document delivery is temporarily unavailable." }); const result = await ownedCommercialDocument(req, res); if (!result) return; const rows = await WhatsappDeliveryModel.find({ companyId: result.issuer._id, documentId: result.doc._id }).sort({ createdAt: -1 }).limit(50).lean(); return res.json({ success: true, data: rows }); } catch (error) { next(error); }
  }

  async whatsappDocument(req: Request, res: Response, next: NextFunction) {
    let delivery: any = null;
    try {
      if (!featureFlags.associateWhatsappIntegration) return res.status(403).json({ success: false, message: "WhatsApp document delivery is temporarily unavailable." });
      const result = await ownedCommercialDocument(req, res, true); if (!result) return;
      if (result.doc.status === "DRAFT") return res.status(409).json({ success: false, message: "Issue the document before sending it." });
      const recipientParty = SELLER_RECIPIENT_TYPES.has(String(result.doc.type || "")) ? result.doc.seller : result.doc.buyer;
      const rawPhone = String(req.body?.recipient || recipientParty?.phone || "").trim();
      if (!rawPhone.startsWith("+")) return res.status(400).json({ success: false, message: "Include the international country code, starting with +." });
      const phone = normalizePhoneInput({ rawPhone }).e164;
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) return res.status(400).json({ success: false, message: "Enter a valid WhatsApp number with its international country code." });
      const idempotencyKey = String(req.body?.idempotencyKey || "").trim(); if (!idempotencyKey || idempotencyKey.length > 200) return res.status(400).json({ success: false, message: "A valid idempotency key is required." });
      const existing: any = await WhatsappDeliveryModel.findOne({ companyId: result.issuer._id, idempotencyKey }).lean(); if (existing) return res.json({ success: true, data: existing, reused: true });
      const expiresInDays = Number(req.body?.expiresInDays ?? 30); if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90) return res.status(400).json({ success: false, message: "Invitation expiry must be between 1 and 90 days." });
      const whatsappAuthorizationPayload = sensitiveDocumentPayload("DOCUMENT_WHATSAPP", result.doc, { recipient: phone, expiresInDays, channel: "WHATSAPP" });
      const whatsappAuthorization: any = result.doc.issuerSignatureSnapshot?.imageDataUrl
        ? await consumeAuthorizationIntent(req, String(req.body?.authorizationIntentId || ""), "DOCUMENT_WHATSAPP", whatsappAuthorizationPayload)
        : null;
      const { connection, token: accessToken } = await usableWhatsappConnection(result.issuer._id);
      const inviteToken = invitationToken(result.doc._id, idempotencyKey), inviteUrl = `${resolvePublicFrontendUrl()}/documents/share/${inviteToken}`;
      result.doc.inviteIdempotencyKey = idempotencyKey; result.doc.inviteTokenHash = tokenHash(inviteToken); result.doc.inviteExpiresAt = new Date(Date.now() + expiresInDays * 86400000); result.doc.inviteRevokedAt = null; result.doc.firstViewedAt = null; result.doc.lastViewedAt = null; result.doc.viewCount = 0; result.doc.lastDownloadedAt = null; result.doc.downloadCount = 0;
      const templateName = String(process.env.META_WHATSAPP_DOCUMENT_TEMPLATE || "obaol_trade_document_v1"), language = String(process.env.META_WHATSAPP_TEMPLATE_LANGUAGE || "en_US");
      delivery = await WhatsappDeliveryModel.create({ companyId: result.issuer._id, documentId: result.doc._id, documentRevision: result.doc.revision || 1, recipient: phone, sender: connection.displayPhoneNumber, templateName, templateLanguage: language, idempotencyKey, status: "SENDING", initiatedBy: req.user?.id || null });
      result.doc.auditEvents.push({ action: "WHATSAPP_DOCUMENT_QUEUED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: whatsappAuthorization ? { deliveryId: delivery._id, recipient: phone, authorizationIntentId: whatsappAuthorization._id, authenticationMethod: whatsappAuthorization.authenticationMethod } : { deliveryId: delivery._id, recipient: phone, signatureMode: "UNSIGNED" } }); await result.doc.save();
      const pdf = await renderPdfForDocument(result.doc), filename = `${String(result.doc.documentNumber).replace(/[^a-z0-9_-]+/gi, "-")}.pdf`, mediaId = await uploadWhatsappPdf(connection.phoneNumberId, accessToken, pdf, filename);
      const metaMessageId = await sendWhatsappTemplate({ phoneNumberId: connection.phoneNumberId, token: accessToken, to: phone, templateName, language, mediaId, filename, bodyParameters: [recipientParty?.contactName || recipientParty?.name || "Customer", documentLabelForWhatsapp(result.doc.type), result.doc.documentNumber], buttonSuffix: `documents/share/${inviteToken}` });
      delivery.mediaId = mediaId; delivery.metaMessageId = metaMessageId; delivery.status = "SENT"; delivery.sentAt = new Date(); await delivery.save();
      connection.lastSuccessfulUseAt = new Date(); connection.lastErrorAt = null; connection.lastErrorCode = ""; await connection.save();
      result.doc.invitationSentAt = new Date(); result.doc.auditEvents.push({ action: "WHATSAPP_DOCUMENT_SENT", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { deliveryId: delivery._id, recipient: phone } }); await result.doc.save();
      return res.json({ success: true, data: delivery.toObject(), inviteUrl, expiresAt: result.doc.inviteExpiresAt, reused: false });
    } catch (error: any) { if (delivery) { delivery.status = "FAILED"; delivery.failedAt = new Date(); delivery.failureCode = String(error?.code || "SEND_FAILED"); delivery.failureMessage = cleanText(error?.message || "WhatsApp message could not be sent", 300); await delivery.save().catch(() => undefined); } if (error?.code === 11000) { const row = await WhatsappDeliveryModel.findOne({ companyId: delivery?.companyId, idempotencyKey: req.body?.idempotencyKey }).lean(); if (row) return res.json({ success: true, data: row, reused: true }); } next(error); }
  }

  async emailDocument(req: Request, res: Response, next: NextFunction) {
    let delivery: any = null;
    let accepted = false;
    let companyId: Types.ObjectId | undefined;
    try {
      const result = await ownedCommercialDocument(req, res, true, true); if (!result) return;
      companyId = result.issuer._id;
      if (result.doc.status === "DRAFT") return res.status(409).json({ success: false, message: "Issue the document before sending it." });
      const recipientParty = exposeDocument(result.doc).recipient;
      const recipient = String(req.body?.recipient || recipientParty?.email || "").trim().toLowerCase();
      const cc = Array.isArray(req.body?.cc) ? [...new Set(req.body.cc.map((value: unknown) => String(value || "").trim().toLowerCase()).filter(Boolean))].slice(0, 10) as string[] : [];
      const isEmail = (value: string) => /^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]+$/.test(value);
      if (!isEmail(recipient) || cc.some(value => !isEmail(value))) return res.status(400).json({ success: false, message: "Enter valid recipient and CC email addresses." });
      const idempotencyKey = String(req.body?.idempotencyKey || "").trim(); if (!idempotencyKey || idempotencyKey.length > 200) return res.status(400).json({ success: false, message: "A valid idempotency key is required." });
      const existing: any = await DocumentEmailDeliveryModel.findOne({ companyId: result.issuer._id, documentId: result.doc._id, idempotencyKey }).lean();
      if (existing) return res.json({ success: true, data: existing, reused: true });
      const expiresInDays = Number(req.body?.expiresInDays ?? 30); if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90) return res.status(400).json({ success: false, message: "Invitation expiry must be between 1 and 90 days." });
      const message = cleanText(req.body?.message, 1000), customSubject = cleanText(req.body?.subject, 200);
      const authorizationTemplate = buildTradeDocumentEmail({ docType: result.doc.type, documentNumber: result.doc.documentNumber, status: result.doc.status, buyerName: result.doc.buyer?.name, sellerName: result.doc.seller?.name, recipientName: recipientParty?.contactName || recipientParty?.name, invitationUrl: "PENDING_AUTHORIZATION", expiresAt: new Date(Date.now() + expiresInDays * 86400000).toISOString(), message });
      const authorizedSubject = customSubject || authorizationTemplate.subject;
      const emailAuthorizationPayload = sensitiveDocumentPayload("DOCUMENT_EMAIL", result.doc, { recipient, cc, subject: authorizedSubject, message, expiresInDays, channel: "EMAIL" });
      const emailAuthorization: any = result.doc.issuerSignatureSnapshot?.imageDataUrl
        ? await consumeAuthorizationIntent(req, String(req.body?.authorizationIntentId || ""), "DOCUMENT_EMAIL", emailAuthorizationPayload)
        : null;
      const sender = tradeDocumentSender();
      if (!sender) return res.status(503).json({ success: false, message: "OBAOL document email is temporarily unavailable." });
      const senderName = await documentEmailSenderName(req);
      const obaolUrl = resolvePublicFrontendUrl();
      const linkedRecipient = Boolean(recipientParty?.companyId || recipientParty?.associateId);
      const token = linkedRecipient ? invitationToken(result.doc._id, idempotencyKey) : undefined;
      const inviteUrl = token ? `${obaolUrl}/documents/share/${token}` : undefined;
      const expiresAt = token ? new Date(Date.now() + expiresInDays * 86400000) : undefined;
      delivery = await DocumentEmailDeliveryModel.create({ companyId: result.issuer._id, documentId: result.doc._id, documentRevision: result.doc.revision || 1, provider: "OBAOL", sender, recipient, cc, subject: authorizedSubject, status: "SENDING", idempotencyKey, initiatedBy: req.user?.id || null });
      if (token) {
        result.doc.inviteIdempotencyKey = idempotencyKey;
        result.doc.inviteTokenHash = tokenHash(token);
        result.doc.inviteExpiresAt = expiresAt;
        result.doc.inviteRevokedAt = null;
        result.doc.firstViewedAt = null;
        result.doc.lastViewedAt = null;
        result.doc.viewCount = 0;
        result.doc.lastDownloadedAt = null;
        result.doc.downloadCount = 0;
      }
      result.doc.auditEvents.push({ action: "OBAOL_EMAIL_QUEUED", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: emailAuthorization ? { recipient, provider: "OBAOL", authorizationIntentId: emailAuthorization._id, authenticationMethod: emailAuthorization.authenticationMethod } : { recipient, provider: "OBAOL", signatureMode: "UNSIGNED" } }); await result.doc.save();
      const template = buildTradeDocumentEmail({ docType: result.doc.type, documentNumber: result.doc.documentNumber, status: result.doc.status, buyerName: result.doc.buyer?.name, sellerName: result.doc.seller?.name, recipientName: recipientParty?.contactName || recipientParty?.name, invitationUrl: inviteUrl, expiresAt: expiresAt?.toISOString(), message, companyName: result.issuer.name, senderName, obaolUrl, attachedPdf: true });
      const pdf = await renderPdfForDocument(result.doc), filename = `${String(result.doc.documentNumber).replace(/[^a-z0-9_-]+/gi, "-")}.pdf`;
      const receipt = await sendTradeDocumentEmail(recipient, authorizedSubject, template.htmlPart, template.textPart, {
        cc,
        attachments: [{ filename, content: pdf, contentType: "application/pdf" }],
      });
      accepted = true;
      delivery.status = "SENT"; delivery.providerMessageId = receipt.messageId; delivery.sentAt = new Date(); await delivery.save();
      result.doc.invitationSentAt = new Date(); result.doc.auditEvents.push({ action: "OBAOL_EMAIL_SENT", actorId: req.user?.id || null, actorRole: normalizeRole(req.user?.role), metadata: { deliveryId: delivery._id, recipient, provider: "OBAOL" } }); await result.doc.save();
      return res.json({ success: true, data: delivery.toObject(), inviteUrl, expiresAt, reused: false });
    } catch (error: any) {
      if (delivery && !accepted) { delivery.status = "FAILED"; delivery.failureCode = "SEND_FAILED"; delivery.failureMessage = "OBAOL could not send the document email."; await delivery.save().catch(() => undefined); }
      if (companyId && error?.code === 11000) { const row = await DocumentEmailDeliveryModel.findOne({ companyId, documentId: req.params.id, idempotencyKey: req.body?.idempotencyKey }).lean(); if (row) return res.json({ success: true, data: row, reused: true }); }
      next(error);
    }
  }

  async autoCreateQuotationForInquiry(inquiryId: Types.ObjectId, inventoryReservationId?: Types.ObjectId | null) {
    const existingDocs = await TradeDocumentModel.find({ enquiryId: inquiryId, type: "QUOTATION", isDeleted: { $ne: true } }).lean();
    const existingScopes = new Set(existingDocs.map((doc: any) => String(doc?.audienceScope || "SELLER_OBAOL").toUpperCase()));
    if (existingDocs.length >= 2 && existingScopes.has("SELLER_OBAOL") && existingScopes.has("OBAOL_BUYER")) {
      return existingDocs[0] as any;
    }

    const enquiry = await InquiryModel.findById(inquiryId);
    if (!enquiry) return null;

    const snapshot = await buildSnapshotFromEnquiry(enquiry as any, inventoryReservationId || undefined);
    const sellerCompanyId = snapshot.seller?.companyId || null;
    if (!sellerCompanyId) return null;

    const obaolCompanyId = await resolveObaolCompanyId();
    if (!obaolCompanyId) return null;

    const [sellerCompany, obaolCompany] = await Promise.all([
      AssociateCompanyModel.findById(sellerCompanyId).select("name slug email phone address gstin").lean(),
      AssociateCompanyModel.findById(obaolCompanyId).select("name slug email phone address gstin").lean(),
    ]);
    if (!obaolCompany) return null;

    const sellerCompanyCode = buildCompanyCode(sellerCompany);
    const obaolCompanyCode = buildCompanyCode(obaolCompany);
    const sellerDocNumber = await generateDocumentNumber(new Types.ObjectId(String(sellerCompanyId)), "QUOTATION", sellerCompanyCode);
    const obaolDocNumber = await generateDocumentNumber(obaolCompanyId, "QUOTATION", obaolCompanyCode);
    await ensureDefaultDocumentTemplate("QUOTATION");
    const sellerTemplate: any = await resolveTemplateForRender("QUOTATION", String(sellerCompanyId));
    const obaolTemplate: any = await resolveTemplateForRender("QUOTATION", String(obaolCompanyId));

    const obaolSnapshot = {
      associateId: null,
      companyId: obaolCompanyId,
      name: String(obaolCompany?.name || "").trim(),
      email: String(obaolCompany?.email || "").trim(),
      phone: String(obaolCompany?.phone || "").trim(),
      address: String(obaolCompany?.address || "").trim(),
      gstin: String(obaolCompany?.gstin || "").trim(),
    };

    const basePayload = {
      type: "QUOTATION",
      status: "DRAFT",
      enquiryId: enquiry._id,
      inventoryReservationId: snapshot.inventoryReservationId || null,
      lineItems: snapshot.lineItems,
      totals: snapshot.totals,
      terms: snapshot.terms,
      createdBy: null,
      pairGroupId: `enquiry:${inquiryId}:QUOTATION`,
    };

    const createdSellerObaol = existingScopes.has("SELLER_OBAOL")
      ? existingDocs.find((doc: any) => String(doc?.audienceScope || "SELLER_OBAOL").toUpperCase() === "SELLER_OBAOL")
      : await TradeDocumentModel.create({
          ...basePayload,
          ownerCompanyId: sellerCompanyId,
          documentNumber: sellerDocNumber,
          selectedTemplateId: sellerTemplate?._id || null,
          selectedTemplateVersion: sellerTemplate?.version || null,
          buyer: obaolSnapshot,
          seller: snapshot.seller,
          audienceScope: "SELLER_OBAOL",
          pairLegKey: `enquiry:${inquiryId}:QUOTATION:SELLER_TO_OBAOL`,
          direction: "SELLER_TO_OBAOL",
        });

    if (!existingScopes.has("OBAOL_BUYER")) {
      await TradeDocumentModel.create({
        ...basePayload,
        ownerCompanyId: obaolCompanyId,
        documentNumber: obaolDocNumber,
        selectedTemplateId: obaolTemplate?._id || null,
        selectedTemplateVersion: obaolTemplate?.version || null,
        buyer: snapshot.buyer,
        seller: obaolSnapshot,
        audienceScope: "OBAOL_BUYER",
        pairLegKey: `enquiry:${inquiryId}:QUOTATION:OBAOL_TO_BUYER`,
        direction: "OBAOL_TO_BUYER",
      });
    }

    return createdSellerObaol as any;
  }

  async autoCreateLoiForInquiry(inquiryId: Types.ObjectId, inventoryReservationId?: Types.ObjectId | null) {
    const existingDocs = await TradeDocumentModel.find({ enquiryId: inquiryId, type: "LOI", isDeleted: { $ne: true } }).lean();
    const existingScopes = new Set(existingDocs.map((doc: any) => String(doc?.audienceScope || "SELLER_OBAOL").toUpperCase()));
    if (existingDocs.length >= 2 && existingScopes.has("SELLER_OBAOL") && existingScopes.has("OBAOL_BUYER")) {
      return existingDocs[0] as any;
    }

    const enquiry = await InquiryModel.findById(inquiryId);
    if (!enquiry) return null;

    const snapshot = await buildSnapshotFromEnquiry(enquiry as any, inventoryReservationId || undefined);
    const sellerCompanyId = snapshot.seller?.companyId || null;
    if (!sellerCompanyId) return null;

    const obaolCompanyId = await resolveObaolCompanyId();
    if (!obaolCompanyId) return null;

    const [sellerCompany, buyerCompany, obaolCompany] = await Promise.all([
      AssociateCompanyModel.findById(sellerCompanyId).select("name slug email phone address gstin").lean(),
      snapshot.buyer?.companyId ? AssociateCompanyModel.findById(snapshot.buyer.companyId).select("name slug email phone address gstin logo").lean() : null,
      AssociateCompanyModel.findById(obaolCompanyId).select("name slug email phone address gstin").lean(),
    ]);
    if (!obaolCompany) return null;

    const sellerCompanyCode = buildCompanyCode(sellerCompany);
    const obaolCompanyCode = buildCompanyCode(obaolCompany);
    const sellerDocNumber = await generateDocumentNumber(new Types.ObjectId(String(sellerCompanyId)), "LOI", sellerCompanyCode);
    const obaolDocNumber = await generateDocumentNumber(obaolCompanyId, "LOI", obaolCompanyCode);
    const buyerDocNumber = buyerCompany?._id ? await generateDocumentNumber(buyerCompany._id, "LOI", buildCompanyCode(buyerCompany)) : obaolDocNumber;
    await ensureDefaultDocumentTemplate("LOI");
    const sellerTemplate: any = await resolveTemplateForRender("LOI", String(sellerCompanyId));
    const obaolTemplate: any = await resolveTemplateForRender("LOI", String(obaolCompanyId));
    const buyerTemplate: any = buyerCompany?._id ? await resolveTemplateForRender("LOI", String(buyerCompany._id)) : obaolTemplate;

    const obaolSnapshot = {
      associateId: null,
      companyId: obaolCompanyId,
      name: String(obaolCompany?.name || "").trim(),
      email: String(obaolCompany?.email || "").trim(),
      phone: String(obaolCompany?.phone || "").trim(),
      address: String(obaolCompany?.address || "").trim(),
      gstin: String(obaolCompany?.gstin || "").trim(),
    };

    const basePayload = {
      type: "LOI",
      status: "SENT",
      enquiryId: enquiry._id,
      inventoryReservationId: snapshot.inventoryReservationId || null,
      lineItems: snapshot.lineItems,
      totals: snapshot.totals,
      terms: snapshot.terms,
      createdBy: null,
      pairGroupId: `enquiry:${inquiryId}:LOI`,
    };

    const createdSellerObaol = existingScopes.has("SELLER_OBAOL")
      ? existingDocs.find((doc: any) => String(doc?.audienceScope || "SELLER_OBAOL").toUpperCase() === "SELLER_OBAOL")
      : await TradeDocumentModel.create({
          ...basePayload,
          ownerCompanyId: obaolCompanyId,
          documentNumber: obaolDocNumber,
          selectedTemplateId: obaolTemplate?._id || null,
          selectedTemplateVersion: obaolTemplate?.version || null,
          buyer: obaolSnapshot,
          seller: snapshot.seller,
          audienceScope: "SELLER_OBAOL",
          pairLegKey: `enquiry:${inquiryId}:LOI:OBAOL_TO_SELLER`,
          direction: "OBAOL_TO_SELLER",
        });

    if (!existingScopes.has("OBAOL_BUYER")) {
      await TradeDocumentModel.create({
        ...basePayload,
        ownerCompanyId: buyerCompany?._id || obaolCompanyId,
        documentNumber: buyerDocNumber,
        selectedTemplateId: buyerTemplate?._id || null,
        selectedTemplateVersion: buyerTemplate?.version || null,
        buyer: snapshot.buyer,
        seller: obaolSnapshot,
        audienceScope: "OBAOL_BUYER",
        pairLegKey: `enquiry:${inquiryId}:LOI:BUYER_TO_OBAOL`,
        direction: "BUYER_TO_OBAOL",
      });
    }

    return createdSellerObaol as any;
  }
}
