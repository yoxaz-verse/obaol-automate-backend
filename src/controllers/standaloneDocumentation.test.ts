import type { Request, Response } from "express";
import { Types } from "mongoose";
import { describe, expect, it } from "vitest";
import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { DocumentConversionRuleModel } from "../database/models/documentConversionRule";
import { TradeDocumentModel } from "../database/models/tradeDocument";
import { ensureDefaultDocumentConversionRules } from "../utils/documentConversionRules";
import { TradeDocumentController } from "./tradeDocumentController";

describe("standalone documentation", () => {
  it("reuses one linked invoice from either path and records payments atomically", async () => {
    const companyId = new Types.ObjectId();
    const userId = new Types.ObjectId();
    await AssociateCompanyModel.collection.insertOne({ _id: companyId, name: "Standalone Company", registrationStatus: "APPROVED" });
    await AssociateModel.collection.insertOne({ _id: userId, email: "standalone@test.example", associateCompany: companyId });
    await TradeDocumentModel.createIndexes();
    await ensureDefaultDocumentConversionRules();
    const proformaRule = await DocumentConversionRuleModel.findOne({ seedKey: "accepted-quotation-to-proforma-invoice" }).orFail();
    const quotation = await TradeDocumentModel.create({
      ownerCompanyId: companyId,
      type: "QUOTATION",
      status: "ACCEPTED",
      documentNumber: "QUOTE-1",
      buyer: { name: "Customer" },
      seller: { name: "Standalone Company" },
      lineItems: [
        { description: "Manual product", quantity: 2, unitPrice: 30 },
        { description: "Manual service", quantity: 1, unitPrice: 40 },
      ],
      totals: { currency: "INR", grandTotal: 100 },
      terms: { paymentTerms: "Due in 15 days", deliveryTerms: "Delivery Friday" },
      finalizedObjectKey: "quotation-original",
      finalizedChecksum: "quotation-checksum",
      issuerSignatureSnapshot: { signerName: "Quote signer" },
    });

    const controller = new TradeDocumentController();
    async function call(method: "convert" | "toInvoice" | "addPayment", id: string, body: Record<string, unknown> = {}) {
      let status = 200;
      let result: any;
      const request = { user: { id: String(userId), role: "associate" }, params: { id, ruleId: String(proformaRule._id) }, body };
      const response = {
        status(code: number) { status = code; return this; },
        json(value: unknown) { result = value; },
      };
      await controller[method](request as unknown as Request, response as unknown as Response, error => { throw error; });
      return { status, data: result.data };
    }

    const proforma = await call("convert", String(quotation._id));
    expect(proforma.status).toBe(201);
    expect((await call("convert", String(quotation._id))).data._id).toEqual(proforma.data._id);
    await TradeDocumentModel.updateOne({ _id: proforma.data._id }, { status: "SENT" });
    const [direct, viaProforma] = await Promise.all([
      call("toInvoice", String(quotation._id)),
      call("toInvoice", String(proforma.data._id)),
    ]);
    expect([direct.status, viaProforma.status].sort()).toEqual([200, 201]);
    expect(direct.data._id).toEqual(viaProforma.data._id);
    expect(direct.data).toMatchObject({
      status: "DRAFT",
      sourceQuotationId: quotation._id,
      orderId: null,
      inventoryReservationId: null,
      finalizedChecksum: "",
      hasIssuerSignature: false,
      terms: { paymentTerms: "Due in 15 days", deliveryTerms: "Delivery Friday" },
    });
    expect(direct.data.lineItems).toHaveLength(2);
    expect((await TradeDocumentModel.findById(quotation._id))?.status).toBe("ACCEPTED");
    const invoiceId = String(direct.data._id);
    expect((await call("addPayment", invoiceId, { amount: 40 })).status).toBe(409);
    await TradeDocumentModel.updateOne({ _id: invoiceId }, { status: "SENT" });
    const [partial, retry] = await Promise.all([
      call("addPayment", invoiceId, { amount: 40, requestId: "partial" }),
      call("addPayment", invoiceId, { amount: 40, requestId: "partial" }),
    ]);
    for (const response of [partial, retry]) {
      expect(response.data).toMatchObject({ amountPaid: 40, balanceDue: 60, paymentStatus: "PARTIALLY_PAID" });
      expect(response.data.payments).toHaveLength(1);
    }
    const [first, second] = await Promise.all([
      call("addPayment", invoiceId, { amount: 60, requestId: "remaining-1" }),
      call("addPayment", invoiceId, { amount: 60, requestId: "remaining-2" }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect((first.data || second.data)).toMatchObject({ amountPaid: 100, balanceDue: 0, paymentStatus: "PAID" });
  });
});
