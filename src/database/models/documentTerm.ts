import mongoose, { Schema } from "mongoose";

export const DOCUMENT_TERM_FIELDS = ["paymentTerms", "deliveryTerms", "termsAndConditions"] as const;
export const DOCUMENT_TERM_MAX_LENGTH = 8000;

const DocumentTermSchema = new Schema({
  ownerCompanyId: { type: Schema.Types.ObjectId, ref: "AssociateCompany", required: true },
  field: { type: String, enum: DOCUMENT_TERM_FIELDS, required: true },
  text: { type: String, required: true, maxlength: DOCUMENT_TERM_MAX_LENGTH },
  textDigest: { type: String, required: true },
}, { timestamps: true });

DocumentTermSchema.index({ ownerCompanyId: 1, field: 1, textDigest: 1 }, { unique: true });
DocumentTermSchema.index({ ownerCompanyId: 1, field: 1, createdAt: -1 });

export const DocumentTermModel = mongoose.model("DocumentTerm", DocumentTermSchema);
