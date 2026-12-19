import { VariantRateModel } from "../../database/models/variantRate";
import { ExecutionMode, HookFunction } from "../types";
import { evaluateVariantRateListingPolicy } from "../policies/variantRateListingPolicy";

const forbidden = (message: string) => {
  const error: any = new Error(message);
  error.status = 403;
  error.statusCode = 403;
  return error;
};

const isAdminActor = (req: any) =>
  String(req?.user?.role || "").toLowerCase() === "admin";

export const variantRateListingLockPreWriteHook: HookFunction = async (
  payload,
  mode,
  id,
  req,
) => {
  if (mode === ExecutionMode.CREATE) return payload;

  const listing = id
    ? await VariantRateModel.findById(id)
      .select("rate isLive createdAt firstLiveAt lastLiveAt lastLiveDate listingCycleStartedAt")
      .lean()
    : null;
  if (!listing) return payload;

  if (isAdminActor(req)) {
    (req as any).variantRateAdminAuditBefore = listing;
    return payload;
  }

  const policy = evaluateVariantRateListingPolicy(listing);

  if (mode === ExecutionMode.UPDATE) {
    const keys = Object.keys(payload || {});
    const protectedFields = new Set([
      "commission",
      "createdAt",
      "firstLiveAt",
      "isDeleted",
      "lastLiveAt",
      "lastLiveDate",
      "listingCycleStartedAt",
      "unpublishedAt",
      "updatedAt",
    ]);
    if (keys.some((key) => protectedFields.has(key))) {
      throw forbidden("Listing lifecycle and commission fields are managed by the system.");
    }
    if (policy.state === "DRAFT") return payload;
    if (keys.length === 1 && keys[0] === "isLive") return payload;
    if (keys.length === 1 && keys[0] === "rate" && policy.canEditRate) return payload;
    throw forbidden(
      policy.state === "PRICE_EDITABLE"
        ? "Only the base rate can be edited during the first hour of this listing cycle."
        : "The price is locked until this 24-hour listing cycle ends and a new live cycle begins.",
    );
  }

  if (mode === ExecutionMode.DELETE && !policy.canDelete) {
    throw forbidden(
      "Published listings cannot be deleted by sellers. Contact an administrator if removal is required.",
    );
  }

  return payload;
};
