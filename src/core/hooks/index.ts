import { HookDispatcher } from "./hook.dispatcher";
import { ExecutionMode } from "../types";
import { operatorFilterHook } from "./operatorAccessHooks";
import { associateCompanyCapabilityFilterHook, associateFilterHook } from "./associateAccessHooks";
import { companyStatsHook } from "./companyStatsHooks";
import { categoryFilterHook } from "./categoryHooks";
import { orderFilterHook } from "./orderAccessHooks";
import { associateReadNormalizationHook } from "./associateReadNormalizationHook";
import { operatorReadNormalizationHook } from "./operatorReadNormalizationHook";
import {
    companyFunctionMasterWriteHook,
    companySubFunctionMasterWriteHook,
    companyFunctionMappingWriteHook,
} from "./companyFunctionHooks";
import { companyFunctionReadHook } from "./companyFunctionReadHook";
import { variantRateLivePreWriteHook, variantRateNotificationPostWriteHook } from "./notificationHooks";
import { variantRateOwnershipPreWriteHook } from "./variantRateOwnershipHooks";
import { operatorAssociateCreatePreWriteHook, operatorCompanyCreatePreWriteHook } from "./operatorOnboardingHooks";
import { operatorVariantRateWritePreHook } from "./operatorVariantRateWriteHook";
import { variantRateCommissionPreWriteHook } from "./variantRateCommissionHook";
import { variantRateLocationPostReadHook, variantRateLocationPreWriteHook } from "./variantRateLocationHook";
import { orderCommissionPreWriteHook } from "./orderCommissionPreWriteHook";
import { orderCommissionPostWriteHook } from "./orderCommissionPostWriteHook";
import { operatorMentorValidationHook } from "./operatorMentorValidationHook";
import { organizationReportPreReadHook, organizationReportPreWriteHook } from "./organizationReportHooks";
import { variantRateMarketplaceQueryHook } from "./variantRateMarketplaceQueryHook";
import { inventoryVariantRateSyncHook } from "./inventoryVariantRateSyncHook";
import { inventoryWarehouseSelectionHook } from "./inventoryWarehouseSelectionHook";
import { variantRateInventoryLinkHook } from "./variantRateInventoryLinkHook";
import { inventoryReservationNotificationPostWriteHook, inventoryReservationPreReadHook, inventoryReservationPreWriteHook } from "./inventoryReservationHooks";
import { orderInventoryReservationHook } from "./orderInventoryReservationHook";
import { enquiryInventoryReservationHook } from "./enquiryInventoryReservationHook";
import { associateCompanyDirectoryFiltersHook } from "./associateCompanyDirectoryFiltersHook";
import { associateGovernanceWriteHook, companyGovernanceWriteHook } from "./companyGovernanceHooks";
import { variantRateClassificationPreReadHook, variantRateClassificationPreWriteHook } from "./productClassificationHook";
import { variantRateLifecyclePreWriteHook } from "./variantRateLifecycleHook";
import { variantRateListingLockPreWriteHook } from "./variantRateListingLockHook";
import { variantRateListingPolicyView } from "../policies/variantRateListingPolicy";
import { CatalogModerationAuditModel } from "../../database/models/catalogModerationAudit";
import { syncVariantRateAvailability } from "../../services/variantRateFreshnessService";
import { associateCompanyPendingLabPreWriteHook } from "./pendingListingHooks";
import {
    inventoryNotificationPostWriteHook,
    inventoryNotificationPreWriteHook,
    orderNotificationPostWriteHook,
    orderNotificationPreWriteHook,
} from "./operationalNotificationHooks";
import { associateVariantRateModerationPreWriteHook, catalogModerationPreReadHook, catalogModerationPreWriteHook, variantRateModerationPreReadHook } from "./catalogModerationHooks";
import { activeConfigurationReadHook, incotermConfigurationWriteHook, paymentTermConfigurationWriteHook } from "./paymentConfigurationHooks";

export const registerAllHooks = () => {
    HookDispatcher.registerPreRead("incoterms", activeConfigurationReadHook);
    HookDispatcher.registerPreRead("payment-terms", activeConfigurationReadHook);
    HookDispatcher.registerPreWrite("incoterms", incotermConfigurationWriteHook);
    HookDispatcher.registerPreWrite("payment-terms", paymentTermConfigurationWriteHook);
    // RBAC Hooks for Operators (Overseers)
    HookDispatcher.registerPreRead("associate-companies", async (query, mode, id, req) => {
        let q = await operatorFilterHook(query, mode, id, req);
        return await associateCompanyDirectoryFiltersHook(q, mode, id, req);
    });

    // Composite hook for variant-rates:
    // Marketplace normalization -> Category Filter -> Operator Filter -> Associate Filter
    HookDispatcher.registerPreRead("variant-rates", async (query, mode, id, req) => {
        let q = await variantRateClassificationPreReadHook(query, mode, id, req);
        q = await variantRateMarketplaceQueryHook(q, mode, id, req);
        q = await categoryFilterHook(q, mode, id, req);
        q = await operatorFilterHook(q, mode, id, req);
        q = await associateFilterHook(q, mode, id, req);
        return await variantRateModerationPreReadHook(q, mode, id, req);
    });

    HookDispatcher.registerPreRead("enquiries", operatorFilterHook);
    HookDispatcher.registerPreRead("inventories", operatorFilterHook);
    HookDispatcher.registerPostWrite("enquiries", enquiryInventoryReservationHook);
    HookDispatcher.registerPreRead("associates", async (query, mode, id, req) => {
        let q = await operatorFilterHook(query, mode, id, req);
        q = await associateFilterHook(q, mode, id, req);
        return await associateCompanyCapabilityFilterHook(q, mode, id, req);
    });
    HookDispatcher.registerPreRead("orders", orderFilterHook);
    HookDispatcher.registerPostRead("associates", associateReadNormalizationHook);
    HookDispatcher.registerPostRead("operators", operatorReadNormalizationHook);

    // RBAC Hooks for Associates
    HookDispatcher.registerPreRead("catalog-items", async (query, mode, id, req) => {
        let q = await categoryFilterHook(query, mode, id, req);
        return await associateFilterHook(q, mode, id, req);
    });
    HookDispatcher.registerPreRead("displayed-rates", async (query, mode, id, req) => {
        let q = await categoryFilterHook(query, mode, id, req);
        q = await operatorFilterHook(q, mode, id, req);
        return await associateFilterHook(q, mode, id, req);
    });

    ["categories", "sub-categories", "products", "product-variants"].forEach((entity) => {
        HookDispatcher.registerPreRead(entity, catalogModerationPreReadHook);
        HookDispatcher.registerPreWrite(entity, catalogModerationPreWriteHook);
    });

    // Dynamic Statistics Hooks
    HookDispatcher.registerPostRead("associate-companies", companyStatsHook);

    // Variant-rate guards + notifications (single dispatcher slot, so compose hooks in order)
    HookDispatcher.registerPreWrite("variant-rates", async (payload, mode, id, req) => {
        let nextPayload = await variantRateOwnershipPreWriteHook(payload, mode, id, req);
        nextPayload = await associateVariantRateModerationPreWriteHook(nextPayload, mode, id, req);
        nextPayload = await operatorVariantRateWritePreHook(nextPayload, mode, id, req);
        nextPayload = await variantRateListingLockPreWriteHook(nextPayload, mode, id, req);
        nextPayload = await variantRateLocationPreWriteHook(nextPayload, mode, id, req);
        nextPayload = await variantRateCommissionPreWriteHook(nextPayload, mode, id, req);
        nextPayload = await variantRateClassificationPreWriteHook(nextPayload, mode, id, req);
        nextPayload = await variantRateLifecyclePreWriteHook(nextPayload, mode, id, req);
        nextPayload = await variantRateLivePreWriteHook(nextPayload, mode, id, req);
        return nextPayload;
    });
    HookDispatcher.registerPostWrite("variant-rates", async (entityName: any, payload: any, mode: any, req: any) => {
        if (
            String(req?.user?.role || "").toLowerCase() === "admin" &&
            [ExecutionMode.UPDATE, ExecutionMode.DELETE].includes(mode) &&
            payload?._id &&
            req?.user?.id
        ) {
            const before = req.variantRateAdminAuditBefore || null;
            await CatalogModerationAuditModel.create({
                entityType: "variantRate",
                entityId: payload._id,
                action: mode === ExecutionMode.DELETE ? "ADMIN_DELETE" : "ADMIN_EDIT",
                before,
                after: mode === ExecutionMode.DELETE ? null : payload,
                actorId: req.user.id,
                actorRole: "Admin",
            });
        }
        await variantRateNotificationPostWriteHook(entityName, payload, mode, req);
        if (mode === ExecutionMode.UPDATE && payload?._id) {
            await syncVariantRateAvailability([payload._id], Boolean(payload.isLive));
        }
        return await variantRateInventoryLinkHook(payload, mode, undefined, req);
    });
    HookDispatcher.registerPostRead("variant-rates", async (rows: any[]) => {
        const located = await variantRateLocationPostReadHook(rows);
        const now = Date.now();
        return located.map((row: any) => ({
            ...row,
            listingPolicy: variantRateListingPolicyView(row, now),
        }));
    });

    // Company capability masters are admin managed and soft-deactivation only.
    HookDispatcher.registerPreWrite("company-functions", companyFunctionMasterWriteHook);
    HookDispatcher.registerPreWrite("company-sub-functions", companySubFunctionMasterWriteHook);
    HookDispatcher.registerPreWrite("company-function-mappings", companyFunctionMappingWriteHook);
    HookDispatcher.registerPreWrite("associates", async (payload, mode, id, req) => {
        const nextPayload = await operatorAssociateCreatePreWriteHook(payload, mode, id, req);
        return associateGovernanceWriteHook(nextPayload, mode, id, req);
    });
    HookDispatcher.registerPreWrite("associate-companies", async (payload, mode, id, req) => {
        let nextPayload = await operatorCompanyCreatePreWriteHook(payload, mode, id, req);
        nextPayload = await associateCompanyPendingLabPreWriteHook(nextPayload, mode, id, req);
        return companyGovernanceWriteHook(nextPayload, mode, id, req);
    });
    HookDispatcher.registerPreWrite("operators", operatorMentorValidationHook);
    HookDispatcher.registerPreWrite("orders", async (payload, mode, id, req) => {
        let nextPayload = await orderNotificationPreWriteHook(payload, mode, id, req);
        nextPayload = await orderCommissionPreWriteHook(nextPayload, mode, id, req);
        return nextPayload;
    });
    HookDispatcher.registerPreRead("organization-reports", organizationReportPreReadHook);
    HookDispatcher.registerPreWrite("organization-reports", organizationReportPreWriteHook);
    HookDispatcher.registerPostWrite("orders", async (entityName: any, result: any, mode: any, req: any) => {
        await orderNotificationPostWriteHook(entityName, result, mode, req);
        await orderCommissionPostWriteHook(entityName, result, mode);
        await orderInventoryReservationHook(entityName, result, mode, req);
    });
    HookDispatcher.registerPostRead("company-functions", companyFunctionReadHook);
    HookDispatcher.registerPreWrite("inventories", async (payload, mode, id, req) => {
        let nextPayload = await inventoryNotificationPreWriteHook(payload, mode, id, req);
        nextPayload = await inventoryWarehouseSelectionHook(nextPayload, mode, id, req);
        return nextPayload;
    });
    HookDispatcher.registerPostWrite("inventories", async (entityName: any, result: any, mode: any, req: any) => {
        await inventoryNotificationPostWriteHook(entityName, result, mode, req);
        await inventoryVariantRateSyncHook(entityName, result, mode);
    });
    HookDispatcher.registerPreRead("inventory-reservations", inventoryReservationPreReadHook);
    HookDispatcher.registerPreWrite("inventory-reservations", inventoryReservationPreWriteHook);
    HookDispatcher.registerPostWrite("inventory-reservations", inventoryReservationNotificationPostWriteHook);
};
