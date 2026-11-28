import { Router } from "express";

import authRoute from "./authRoute";
import verifyTokenRoute from "./verifyTokenRoute";
import verificationRoutes from "./verificationRoutes";
import genericCrudRoute from "./genericCrudRoute";
import fileRoutes from "./v1/fileRoutes";
import profilePictureRoutes from "./v1/profilePictureRoutes";
import authenticateToken from "../middlewares/auth";

// Initialize the main router
const router = Router();
const version = "v1";
const webRoute = "web";
export const prefix = `/${version}/${webRoute}`;
const shouldLogRouteMounts = process.env.NODE_ENV !== "production" && process.env.ROUTE_MOUNT_LOGS !== "false";
const logRouteMount = (message: string) => {
  if (shouldLogRouteMounts) {
    console.info(message);
  }
};


// --- Specialized Routes (High Priority) ---

router.use(`${prefix}/upload`, fileRoutes);
router.use(`${prefix}`, profilePictureRoutes);

// Auth
router.use(`${prefix}/auth`, authRoute);
router.use(`${prefix}/login`, authRoute);
router.use(`${prefix}/verify-token`, verifyTokenRoute);
router.use(`${prefix}/verification`, verificationRoutes);

// Orders
import orderRoutes from "./v1/orderRoutes";
router.use(`${prefix}/orders`, orderRoutes);
import requirementRoutes from "./v1/requirementRoutes";
router.use(`${prefix}/requirements`, requirementRoutes);
import serviceDirectoryRoutes from "./v1/serviceDirectoryRoutes";
router.use(`${prefix}/service-directory`, serviceDirectoryRoutes);

// Inquiries (Clean deterministic engine)
import inquiryRoutes from "./v1/inquiryRoutes";
router.use(`${prefix}/inquiries`, inquiryRoutes);

import productBiddingRoutes from "./v1/productBiddingRoutes";
router.use(`${prefix}/product-bidding`, productBiddingRoutes);

import packagingRoutes from "./v1/packagingRoutes";
router.use(`${prefix}/packaging`, packagingRoutes);

import freightForwardingRoutes from "./v1/freightForwardingRoutes";
router.use(`${prefix}/freight-forwarding`, freightForwardingRoutes);
import financialPartnerRoutes from "./v1/financialPartnerRoutes";
router.use(`${prefix}/financial-partners`, financialPartnerRoutes);
import insurancePartnerRoutes from "./v1/insurancePartnerRoutes";
router.use(`${prefix}/insurance-partners`, insurancePartnerRoutes);
import inlandTransportationRoutes from "./v1/inlandTransportationRoutes";
router.use(`${prefix}/inland-transportation`, inlandTransportationRoutes);

// Variant-rates specialized endpoints
import variantRateRoutes from "./v1/variantRateRoutes";
router.use(`${prefix}/variant-rates`, variantRateRoutes);

// Sample requests
import sampleRequestRoutes from "./v1/sampleRequestRoutes";
router.use(`${prefix}/sample-requests`, sampleRequestRoutes);
logRouteMount(`[routes] mounted ${prefix}/sample-requests`);

// Imports (incoming loads)
import importRoutes from "./v1/importRoutes";
router.use(`${prefix}/imports`, importRoutes);
logRouteMount(`[routes] mounted ${prefix}/imports`);
import importReservationRoutes from "./v1/importReservationRoutes";
router.use(`${prefix}/import-reservations`, importReservationRoutes);
logRouteMount(`[routes] mounted ${prefix}/import-reservations`);

// Warehouses (operators + storage)
import warehouseRoutes from "./v1/warehouseRoutes";
router.use(`${prefix}`, warehouseRoutes);
logRouteMount(`[routes] mounted ${prefix}/warehouse`);

// Fast directory endpoints (warehouses + quality labs)
import directoryRoutes from "./v1/directoryRoutes";
router.use(`${prefix}`, directoryRoutes);
logRouteMount(`[routes] mounted ${prefix}/directory`);
import labProfileRoutes from "./v1/labProfileRoutes";
router.use(`${prefix}/lab-profiles`, labProfileRoutes);
logRouteMount(`[routes] mounted ${prefix}/lab-profiles`);
import agritechProfileRoutes from "./v1/agritechProfileRoutes";
router.use(`${prefix}/agritech-profiles`, agritechProfileRoutes);
logRouteMount(`[routes] mounted ${prefix}/agritech-profiles`);
import labWorkItemRoutes from "./v1/labWorkItemRoutes";
router.use(`${prefix}/lab-work-items`, labWorkItemRoutes);
logRouteMount(`[routes] mounted ${prefix}/lab-work-items`);
import tradeDirectoryRoutes from "./v1/tradeDirectoryRoutes";
router.use(`${prefix}`, tradeDirectoryRoutes);
logRouteMount(`[routes] mounted ${prefix}/trade-directory`);

import commercialDocumentRoutes from "./v1/commercialDocuments";
router.use(`${prefix}/commercial-documents`, commercialDocumentRoutes);

// Trade documents
import tradeDocumentRoutes from "./v1/tradeDocumentRoutes";
router.use(`${prefix}/trade-documents`, tradeDocumentRoutes);
import gstRoutes from "./v1/gstRoutes";
router.use(`${prefix}/gst`, gstRoutes);
import companyMailRoutes from "./v1/companyMailRoutes";
router.use(`${prefix}/mail-connections`, companyMailRoutes);
import whatsappRoutes from "./v1/whatsappRoutes";
router.use(`${prefix}/whatsapp`, whatsappRoutes);
logRouteMount(`[routes] mounted ${prefix}/trade-documents`);
// Document rules
import documentRuleRoutes from "./v1/documentRuleRoutes";
router.use(`${prefix}/document-rules`, documentRuleRoutes);
logRouteMount(`[routes] mounted ${prefix}/document-rules`);
import documentConversionRuleRoutes from "./v1/documentConversionRuleRoutes";
router.use(`${prefix}/document-conversion-rules`, documentConversionRuleRoutes);
logRouteMount(`[routes] mounted ${prefix}/document-conversion-rules`);
// Document templates
import documentTemplateRoutes from "./v1/documentTemplateRoutes";
router.use(`${prefix}/document-templates`, documentTemplateRoutes);
logRouteMount(`[routes] mounted ${prefix}/document-templates`);
import documentTypeRoutes from "./v1/documentTypeRoutes";
router.use(`${prefix}/document-types`, documentTypeRoutes);
logRouteMount(`[routes] mounted ${prefix}/document-types`);
import letterheadPresetRoutes from "./v1/letterheadPresetRoutes";
router.use(`${prefix}/letterhead-presets`, letterheadPresetRoutes);
logRouteMount(`[routes] mounted ${prefix}/letterhead-presets`);
// Order subflow configs
import orderSubflowConfigRoutes from "./v1/orderSubflowConfigRoutes";
router.use(`${prefix}/flow-rules/subflows`, orderSubflowConfigRoutes);
logRouteMount(`[routes] mounted ${prefix}/flow-rules/subflows`);
// System config (admin)
import systemConfigRoutes from "./v1/systemConfigRoutes";
router.use(`${prefix}/system-config`, systemConfigRoutes);
import companySignatureRoutes from "./v1/companySignatureRoutes";
router.use(`${prefix}/company-signature`, companySignatureRoutes);
import signatureRoutes from "./v1/signatureRoutes";
import authorizationIntentRoutes from "./v1/authorizationIntentRoutes";
router.use(`${prefix}/signatures`, signatureRoutes);
router.use(`${prefix}/authorization-intents`, authorizationIntentRoutes);
logRouteMount(`[routes] mounted ${prefix}/system-config`);
import realLifeScenarioRoutes from "./v1/realLifeScenarioRoutes";
router.use(`${prefix}/real-life-scenarios`, realLifeScenarioRoutes);
logRouteMount(`[routes] mounted ${prefix}/real-life-scenarios`);

// Enquiry rules
import enquiryRuleRoutes from "./v1/enquiryRuleRoutes";
import orderRuleRoutes from "./v1/orderRuleRoutes";
import flowRuleRoutes from "./v1/flowRuleRoutes";
router.use(`${prefix}/enquiry-rules`, enquiryRuleRoutes);
logRouteMount(`[routes] mounted ${prefix}/enquiry-rules`);
router.use(`${prefix}/order-rules`, orderRuleRoutes);
logRouteMount(`[routes] mounted ${prefix}/order-rules`);
router.use(`${prefix}/flow-rules`, flowRuleRoutes);
logRouteMount(`[routes] mounted ${prefix}/flow-rules`);

// Analytics
import analyticsRoutes from "./analyticsRoutes";
router.use(`${prefix}/analytics`, analyticsRoutes);

// Company Function System
import companyFunctionRoutes from "./v1/companyFunctionRoutes";
router.use(`${prefix}`, companyFunctionRoutes);

// Approvals (Admin)
import approvalRoutes from "./v1/approvalRoutes";
router.use(`${prefix}/approvals`, approvalRoutes);
import companyCapabilityChangeRequestRoutes from "./v1/companyCapabilityChangeRequestRoutes";
router.use(`${prefix}/company-capability-change-requests`, companyCapabilityChangeRequestRoutes);
import dataIntegrityRoutes from "./v1/dataIntegrityRoutes";
router.use(`${prefix}/admin`, dataIntegrityRoutes);

// Notifications (Authenticated)
import notificationRoutes from "./v1/notificationRoutes";
router.use(`${prefix}/notifications`, notificationRoutes);
import notificationCategoryRoutes from "./v1/notificationCategoryRoutes";
router.use(`${prefix}/notification-categories`, notificationCategoryRoutes);

// Presence ping (authenticated)
import presenceRoutes from "./v1/presenceRoutes";
router.use(`${prefix}/presence`, presenceRoutes);

// Customer support contacts (admin managed, associate visible)
import supportContactRoutes from "./v1/supportContactRoutes";
router.use(`${prefix}/support-contacts`, supportContactRoutes);

// Live customer support and admin-managed support accounts
import customerSupportAgentRoutes from "./v1/customerSupportAgentRoutes";
import supportChatRoutes from "./v1/supportChatRoutes";
router.use(`${prefix}/customer-support-agents`, customerSupportAgentRoutes);
router.use(`${prefix}/support`, supportChatRoutes);

// Associate onboarding (dashboard tutorial)
import associateOnboardingRoutes from "./v1/associateOnboardingRoutes";
router.use(`${prefix}`, associateOnboardingRoutes);

// Organization reports (custom admin actions + generic CRUD via catch-all)
import organizationReportRoutes from "./v1/organizationReportRoutes";
router.use(`${prefix}/organization-reports`, organizationReportRoutes);

// Operator hierarchy + commissions
import operatorHierarchyRoutes from "./v1/operatorHierarchyRoutes";
import commissionRoutes from "./v1/commissionRoutes";
import associateReferralRoutes from "./v1/associateReferralRoutes";
router.use("/commissions", commissionRoutes);
router.use("/operators", operatorHierarchyRoutes);
router.use(`${prefix}/operators`, operatorHierarchyRoutes);
router.use(`${prefix}/commissions`, commissionRoutes);
router.use(`${prefix}/associate-referrals`, associateReferralRoutes);

import companyMemberRoutes from "./v1/companyMemberRoutes";
router.use(`${prefix}/company-governance`, companyMemberRoutes);


// Catalog Management (Associate)
import catalogRoutes from "./v1/catalogRoutes";
router.use(`${prefix}/catalog`, catalogRoutes);
import catalogModerationRoutes from "./v1/catalogModerationRoutes";
router.use(`${prefix}/catalog-moderation`, catalogModerationRoutes);
import tradeScoreRoutes from "./v1/tradeScoreRoutes";
router.use(`${prefix}/trade-score`, tradeScoreRoutes);

// Company Metrics
import { CompanyController } from "../controllers/CompanyController";
import { getCompanyProfileSource } from "../controllers/companyProfileSourceController";
router.get(`${prefix}/company-profile-source`, authenticateToken, getCompanyProfileSource);
router.get(`${prefix}/associate-companies/:id/stats`, CompanyController.getTeamStats);
router.get(`${prefix}/associate-companies/:id/enquiries`, CompanyController.getCompanyEnquiries);
router.get(`${prefix}/associate-companies/:id/activity`, CompanyController.getCompanyActivity);

// Public Routes (No Auth)
import { GenericCrudController } from "../controllers/genericCrudController";
import brandRoutes from "./v1/brandRoutes";
import { ProductModel } from "../database/models/product";
import { ProductVariantModel } from "../database/models/productVariant";
import { VariantRateModel } from "../database/models/variantRate";
import demoRoutes from "./v1/demoRoutes";
const publicCrud = new GenericCrudController();
router.get(`${prefix}/products`, (req, res, next) => { (req.params as any).entity = "products"; next(); }, publicCrud.handleRequest.bind(publicCrud));
router.get(`${prefix}/products/slug/:slug/summary`, async (req, res) => {
  try {
    const slug = String(req.params.slug || "").toLowerCase().trim();
    if (!slug) {
      return res.status(400).json({
        success: false,
        message: "Product slug is required.",
      });
    }

    const product = await ProductModel.findOne({
      slug,
      isDeleted: { $ne: true },
      approvalStatus: { $in: ["APPROVED", null] },
    }).select("_id name slug").lean();

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    const variants = await ProductVariantModel.find({
      product: product._id,
      isDeleted: { $ne: true },
      approvalStatus: { $in: ["APPROVED", null] },
    }).select("_id").lean();

    const variantIds = variants.map((variant) => variant._id);
    const supplyLineCount = variantIds.length
      ? await VariantRateModel.countDocuments({
        productVariant: { $in: variantIds },
        isDeleted: { $ne: true },
        approvalStatus: { $in: ["APPROVED", null] },
      })
      : 0;

    return res.status(200).json({
      success: true,
      data: {
        productId: product._id,
        productName: product.name,
        supplyLineCount,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Failed to load product summary.",
      error: error?.message || "Unknown error",
    });
  }
});
router.get(`${prefix}/products/slug/:slug`, async (req, res) => {
  try {
    const slug = String(req.params.slug || "").toLowerCase().trim();
    if (!slug) {
      return res.status(400).json({
        success: false,
        message: "Product slug is required.",
      });
    }

    const product = await ProductModel.findOne({
      slug,
      isDeleted: { $ne: true },
      approvalStatus: { $in: ["APPROVED", null] },
    })
      .populate({
        path: "subCategory",
        select: "name description category",
        populate: { path: "category", select: "name description" },
      })
      .populate("state", "name")
      .lean();

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    return res.status(200).json({
      success: true,
      data: product,
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Failed to load product details.",
      error: error?.message || "Unknown error",
    });
  }
});
router.use(`${prefix}/brand`, brandRoutes);
router.use(`${prefix}/demo`, demoRoutes);

import userExportRoutes from "./v1/userExportRoutes";
router.use(`${prefix}/users/export`, userExportRoutes);


// --- Generic CRUD Route (Low Priority / Catch-All) ---
// This will match /:entity and /:entity/:id
// Mounted at prefix directly: /api/v1/web/:entity
router.use(`${prefix}`, genericCrudRoute);

export default router;
