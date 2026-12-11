import { DocumentConversionRuleModel } from "../database/models/documentConversionRule";

export const ensureDefaultDocumentConversionRules = async () => {
  const defaults = [
    {
      seedKey: "accepted-quotation-to-proforma-invoice",
      name: "Create proforma invoice from accepted quotation",
      sourceType: "QUOTATION",
      sourceStatuses: ["ACCEPTED"],
      targetKind: "DOCUMENT",
      targetDocumentType: "PROFORMA_INVOICE",
      tradeType: "BOTH",
      requiresConfirmation: true,
      displayOrder: 10,
      isActive: true,
      isDeleted: false,
    },
    {
      seedKey: "published-proforma-invoice-to-invoice",
      name: "Create invoice from published proforma invoice",
      sourceType: "PROFORMA_INVOICE",
      sourceStatuses: ["SENT"],
      targetKind: "DOCUMENT",
      targetDocumentType: "INVOICE",
      tradeType: "BOTH",
      requiresConfirmation: true,
      displayOrder: 20,
      isActive: true,
      isDeleted: false,
    },
    {
      seedKey: "accepted-quotation-to-order",
      name: "Create order from accepted quotation",
      sourceType: "QUOTATION",
      sourceStatuses: ["ACCEPTED"],
      targetKind: "ORDER",
      targetDocumentType: null,
      tradeType: "BOTH",
      requiresConfirmation: true,
      displayOrder: 30,
      isActive: true,
      isDeleted: false,
    },
  ];
  await Promise.all(defaults.map((rule) => DocumentConversionRuleModel.updateOne(
    { seedKey: rule.seedKey },
    { $setOnInsert: rule },
    { upsert: true }
  )));
};

