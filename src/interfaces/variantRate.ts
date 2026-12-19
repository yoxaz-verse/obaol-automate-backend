import mongoose, { Document, Types } from "mongoose";

export interface IVariantRate extends Document {
  rate: number;
  selected?: boolean;
  productVariant: Types.ObjectId;
  associate: Types.ObjectId;
  duration?: number;
  commission?: number;
  associateCompany?: Types.ObjectId;
  locationSource?: "WAREHOUSE" | "OFFICE_ADDRESS";
  warehouseId?: Types.ObjectId | null;
  officeAddress?: string;
  isLive: boolean;
  tags?: Types.ObjectId[];
  state: mongoose.Schema.Types.ObjectId;
  district: mongoose.Schema.Types.ObjectId;
  division?: mongoose.Schema.Types.ObjectId;
  pincodeEntry?: mongoose.Schema.Types.ObjectId;
  sourceInventory?: Types.ObjectId | null;
  createdAt?: Date;
  updatedAt?: Date;
  lastLiveAt?: Date;
  lastLiveDate?: Date;
  firstLiveAt?: Date;
  listingCycleStartedAt?: Date;
  unpublishedAt?: Date | null;

  // ✅ NEW FIELDS
  lastEditTime?: Date; // Timestamp of last allowed edit
  coolingStartTime?: Date; // Timestamp when cooldown started
  hiddenDraftOf?: Types.ObjectId; // If this is a draft, link to original live rate
  unit?: string; // KG, MT, Quintal
  isDemo?: boolean;
  demoTag?: string;
  demoCreatedBy?: Types.ObjectId | null;
  isConventional?: boolean;
  isNatural?: boolean;
  isOrganic?: boolean;
  isIpmQuality?: boolean;
  isOrganicCertified?: boolean;
  organicCertificationBody?: string;
  organicCertificationBodyOther?: string;
  organicCertificateNumber?: string;
  organicCertificateValidFrom?: Date | null;
  organicCertificateValidTo?: Date | null;
  organicCertifiedQuantity?: number;
  organicCertifiedQuantityUnit?: "KG" | "MT" | "Quintal";
  organicCertificationScope?: "NPOP" | "PGS-India" | "NOP" | "EU" | "Other";
  organicCertificateDocumentUrl?: string;
  isGiTagged?: boolean;
  giName?: string;
  giCertificateNumber?: string;
  giDocumentUrl?: string;
  approvalStatus?: "DRAFT" | "PENDING_REVIEW" | "APPROVED" | "REJECTED";
  createdByAssociate?: Types.ObjectId;
  createdByCompany?: Types.ObjectId;
}

export interface ICreateVariantRate {
  rate: number;
  productVariant: Types.ObjectId;
  selected?: boolean;
  commission?: number;
  duration?: number;
  isLive?: boolean;
  associate: Types.ObjectId;
  locationSource?: "WAREHOUSE" | "OFFICE_ADDRESS";
  warehouseId?: Types.ObjectId | null;
  officeAddress?: string;
  state: mongoose.Schema.Types.ObjectId;
  district: mongoose.Schema.Types.ObjectId;
  division?: mongoose.Schema.Types.ObjectId;
  pincodeEntry?: mongoose.Schema.Types.ObjectId;
  // Optional new fields (for draft creation, testing, or internal use)
  lastEditTime?: Date;
  coolingStartTime?: Date;
  hiddenDraftOf?: Types.ObjectId;
  lastLiveAt?: Date;
  lastLiveDate?: Date;
  firstLiveAt?: Date;
  listingCycleStartedAt?: Date;
  unpublishedAt?: Date | null;
  unit?: string;
  sourceInventory?: Types.ObjectId | null;
  isDemo?: boolean;
  demoTag?: string;
  demoCreatedBy?: Types.ObjectId | null;
  isConventional?: boolean;
  isNatural?: boolean;
  isOrganic?: boolean;
  isIpmQuality?: boolean;
  isOrganicCertified?: boolean;
  organicCertificationBody?: string;
  organicCertificationBodyOther?: string;
  organicCertificateNumber?: string;
  organicCertificateValidFrom?: Date | null;
  organicCertificateValidTo?: Date | null;
  organicCertifiedQuantity?: number;
  organicCertifiedQuantityUnit?: "KG" | "MT" | "Quintal";
  organicCertificationScope?: "NPOP" | "PGS-India" | "NOP" | "EU" | "Other";
  organicCertificateDocumentUrl?: string;
  isGiTagged?: boolean;
  giName?: string;
  giCertificateNumber?: string;
  giDocumentUrl?: string;
}

export interface IUpdateVariantRate {
  rate?: number;
  productVariant?: Types.ObjectId;
  selected?: boolean;
  commission?: number;
  duration?: number;
  isLive?: boolean;
  associate?: Types.ObjectId;
  locationSource?: "WAREHOUSE" | "OFFICE_ADDRESS";
  warehouseId?: Types.ObjectId | null;
  officeAddress?: string;
  state?: mongoose.Schema.Types.ObjectId;
  district?: mongoose.Schema.Types.ObjectId;
  division?: mongoose.Schema.Types.ObjectId;
  pincodeEntry?: mongoose.Schema.Types.ObjectId;
  // Optional new fields (used internally in service logic)
  lastEditTime?: Date;
  coolingStartTime?: Date;
  hiddenDraftOf?: Types.ObjectId;
  lastLiveAt?: Date;
  lastLiveDate?: Date;
  firstLiveAt?: Date;
  listingCycleStartedAt?: Date;
  unpublishedAt?: Date | null;
  unit?: string;
  isDemo?: boolean;
  demoTag?: string;
  demoCreatedBy?: Types.ObjectId | null;
  isConventional?: boolean;
  isNatural?: boolean;
  isOrganic?: boolean;
  isIpmQuality?: boolean;
  isOrganicCertified?: boolean;
  organicCertificationBody?: string;
  organicCertificationBodyOther?: string;
  organicCertificateNumber?: string;
  organicCertificateValidFrom?: Date | null;
  organicCertificateValidTo?: Date | null;
  organicCertifiedQuantity?: number;
  organicCertifiedQuantityUnit?: "KG" | "MT" | "Quintal";
  organicCertificationScope?: "NPOP" | "PGS-India" | "NOP" | "EU" | "Other";
  organicCertificateDocumentUrl?: string;
  isGiTagged?: boolean;
  giName?: string;
  giCertificateNumber?: string;
  giDocumentUrl?: string;
}
