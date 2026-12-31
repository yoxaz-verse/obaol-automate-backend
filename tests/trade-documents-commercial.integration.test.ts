import request from "supertest";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { describe, expect, it, vi } from "vitest";
import app from "../src/app";
import { AssociateCompanyModel } from "../src/database/models/associateCompany";
import { createAssociate } from "./helpers/authFixtures";

import * as objectStorage from "../src/services/objectStorageService";
import { sendTradeDocumentEmail, tradeDocumentSender } from "../src/utils/mailer";

vi.mock("../src/utils/mailer", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/utils/mailer")>(),
  sendTradeDocumentEmail: vi.fn(),
}));

const api = request(app);
const base = "/api/v1/web/trade-documents";

async function companyUser(label: string, referredByCompanyId?: mongoose.Types.ObjectId) {
  const company = await AssociateCompanyModel.create({ name: `${label} ${new mongoose.Types.ObjectId()}`, email: `${new mongoose.Types.ObjectId()}@example.com`, phone: "+919999100001", phoneSecondary: "+919999100002", address: "12 Market Road", registrationStatus: "APPROVED", isApproved: true, referredByCompanyId: referredByCompanyId || null });
  const associate = await createAssociate({ associateCompany: company._id });
  const token = jwt.sign({ id: String(associate._id), email: associate.email, role: "Associate" }, process.env.JWT_SECRET as string);
  return { company, associate, token };
}

describe("canonical standalone trade documents", () => {
  it("creates, issues, invites, accepts, converts, records partial payments and downloads PDF", async () => {
    const seller = await companyUser("Seller");
    const buyer = await companyUser("Buyer", seller.company._id);
    const customer = await api.post(`${base}/customers`).set("Authorization", `Bearer ${seller.token}`).send({ name: buyer.company.name, contactName: "Buyer Contact", email: buyer.company.email, billingAddress: buyer.company.address, linkedCompanyId: buyer.company._id });
    expect(customer.status).toBe(201);
    const quotation = await api.post(base).set("Authorization", `Bearer ${seller.token}`).send({ type: "QUOTATION", customerId: customer.body.data._id, currency: "INR", issueDate: "2026-10-23", validUntil: "2026-11-23", discountAmount: 10, items: [{ description: "Cardamom", quantity: 2, unit: "KG", unitPrice: 100, taxRate: 5 }], terms: "Net 15" });
    expect(quotation.status).toBe(201);
    expect(quotation.body.data.total).toBe(200);
    const id = quotation.body.data._id;
    expect((await api.post(`${base}/${id}/issue`).set("Authorization", `Bearer ${seller.token}`).send({})).status).toBe(200);
    const invitation = await api.post(`${base}/${id}/invite`).set("Authorization", `Bearer ${seller.token}`).send({ expiresInDays: 7, idempotencyKey: "quotation-share-1" });
    expect(invitation.status).toBe(200);
    expect(invitation.body.emailDelivery).toBe("notRequested");
    expect(invitation.body.data).not.toHaveProperty("inviteIdempotencyKey");
    expect(new Date(invitation.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 6 * 86400000);
    const repeatedInvitation = await api.post(`${base}/${id}/invite`).set("Authorization", `Bearer ${seller.token}`).send({ expiresInDays: 7, idempotencyKey: "quotation-share-1" });
    expect(repeatedInvitation.body.reused).toBe(true);
    expect(repeatedInvitation.body.inviteUrl).toBe(invitation.body.inviteUrl);
    const inviteToken = String(invitation.body.inviteUrl).split("/").pop();
    const shared = await api.get(`${base}/share/${inviteToken}`);
    expect(shared.status).toBe(200);
    expect(shared.body.data).not.toHaveProperty("customerId");
    expect(shared.body.data).not.toHaveProperty("activityTimeline");
    expect(shared.body.data.buyer).not.toHaveProperty("companyId");
    const sharedPdf = await api.get(`${base}/share/${inviteToken}/pdf`);
    expect(sharedPdf.status).toBe(200);
    const activity = await api.get(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`);
    expect(activity.body.data.viewCount).toBe(1);
    expect(activity.body.data.downloadCount).toBe(1);
    expect(activity.body.data.activityTimeline.some((event: any) => event.action === "RECIPIENT_VIEWED")).toBe(true);
    expect(activity.body.data.activityTimeline.every((event: any) => !("actorId" in event))).toBe(true);
    const accepted = await api.post(`${base}/share/${inviteToken}/decision`).set("Authorization", `Bearer ${buyer.token}`).send({ decision: "ACCEPTED" });
    expect(accepted.body.data.status).toBe("ACCEPTED");
    const invoice = await api.post(`${base}/${id}/to-invoice`).set("Authorization", `Bearer ${seller.token}`).send({ dueDate: "2026-12-01" });
    expect(invoice.status).toBe(201);
    const duplicate = await api.post(`${base}/${id}/to-invoice`).set("Authorization", `Bearer ${seller.token}`).send({});
    expect(duplicate.body.data._id).toBe(invoice.body.data._id);
    const invoiceId = invoice.body.data._id;
    const convertedQuotation = await api.get(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`);
    expect(convertedQuotation.body.data.convertedInvoice).toMatchObject({
      id: invoiceId,
      documentNumber: invoice.body.data.documentNumber,
      status: "DRAFT",
      route: `/dashboard/documentation/${invoiceId}`,
    });
    await api.post(`${base}/${invoiceId}/issue`).set("Authorization", `Bearer ${seller.token}`).send({});
    const payment = await api.post(`${base}/${invoiceId}/payments`).set("Authorization", `Bearer ${seller.token}`).send({ amount: 75, reference: "BANK-75" });
    expect(payment.body.data.paymentStatus).toBe("PARTIALLY_PAID");
    expect(payment.body.data.balanceDue).toBe(125);
    const pdf = await api.get(`${base}/${invoiceId}/pdf`).set("Authorization", `Bearer ${seller.token}`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    expect((await api.post(`${base}/${invoiceId}/email`).set("Authorization", `Bearer ${seller.token}`).send({})).status).toBe(400);
  });

  it("emails an issued invoice through OBAOL without a company mailbox", async () => {
    const seller = await companyUser("Invoice issuer");
    const buyer = await companyUser("Invoice recipient", seller.company._id);
    const customer = await api.post(`${base}/customers`).set("Authorization", `Bearer ${seller.token}`).send({
      name: buyer.company.name,
      contactName: buyer.associate.name,
      email: buyer.company.email,
      linkedCompanyId: buyer.company._id,
      billingAddress: buyer.company.address,
    });
    expect(customer.status).toBe(201);
    const created = await api.post(base).set("Authorization", `Bearer ${seller.token}`).send({
      type: "INVOICE",
      customerId: customer.body.data._id,
      items: [{ description: "Cardamom", quantity: 2, unit: "KG", unitPrice: 100, taxRate: 5 }],
    });
    expect(created.status).toBe(201);
    const id = created.body.data._id;
    let finalizedPdf: Buffer;
    vi.spyOn(objectStorage, "putObject").mockImplementationOnce(async ({ body, originalName, mimeType }) => {
      finalizedPdf = body;
      return { storageProvider: "s3", bucket: "test", objectKey: "finalized/invoice.pdf", checksum: "test-checksum", size: body.length, mimeType, originalName };
    });
    vi.spyOn(objectStorage, "getObjectBuffer").mockImplementationOnce(async () => finalizedPdf);
    const issue = await api.post(`${base}/${id}/issue`).set("Authorization", `Bearer ${seller.token}`).send({});
    expect(issue.status).toBe(200);

    const send = vi.mocked(sendTradeDocumentEmail);
    send.mockClear().mockResolvedValueOnce({ messageId: "obaol-invoice-1" });
    const payload = { idempotencyKey: "obaol-invoice", cc: ["accounts@example.com"], message: "Please review before Friday." };
    const sendInvoice = () => api.post(`${base}/${id}/email`).set("Authorization", `Bearer ${seller.token}`).send(payload);
    const sent = await sendInvoice();
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ provider: "OBAOL", sender: tradeDocumentSender(), status: "SENT", providerMessageId: "obaol-invoice-1" });
    expect(send).toHaveBeenCalledTimes(1);
    const [to, subject, html, text, options] = send.mock.calls[0];
    expect(to).toBe(buyer.company.email);
    expect(subject).toContain("Invoice");
    for (const body of [html, text]) {
      expect(body).toContain(`${seller.associate.name} from ${seller.company.name}`);
      expect(body).toContain("Please review before Friday.");
      expect(body).toContain(sent.body.inviteUrl);
      expect(body).toContain("Learn more about OBAOL");
    }
    expect(options?.cc).toEqual(payload.cc);
    expect(options?.attachments?.[0]?.filename).toMatch(/\.pdf$/);
    expect((options?.attachments?.[0]?.content as Buffer).subarray(0, 5).toString()).toBe("%PDF-");

    const token = String(sent.body.inviteUrl).split("/").pop();
    const review = await api.get(`${base}/share/${token}`).set("Authorization", `Bearer ${buyer.token}`);
    expect(review.status).toBe(200);
    expect((await sendInvoice()).body.reused).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const history = await api.get(`${base}/${id}/email-deliveries`).set("Authorization", `Bearer ${seller.token}`);
    expect(history.body.data).toMatchObject([{ _id: sent.body.data._id, status: "SENT" }]);
  });

  it("saves repeated edits to the same draft but rejects issue transitions through the update endpoint", async () => {
    const seller = await companyUser("Draft owner");
    const customer = await api.post(`${base}/customers`).set("Authorization", `Bearer ${seller.token}`).send({ name: "External Buyer", contactName: "Buyer", email: "draft-buyer@example.com", billingAddress: "External Road" });
    const created = await api.post(base).set("Authorization", `Bearer ${seller.token}`).send({ type: "INVOICE", customerId: customer.body.data._id, items: [{ description: "Cardamom", quantity: 2, unit: "KG", unitPrice: 100, taxRate: 5 }] });
    const id = created.body.data._id;
    const savedDraft = await api.patch(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`).send({ terms: "Net 15", deliveryTerms: "Ex works", items: [{ description: "Cardamom", quantity: 3, unit: "KG", unitPrice: 100, taxRate: 5 }] });
    expect(savedDraft.status).toBe(200);
    expect(savedDraft.body.data.status).toBe("DRAFT");
    const firstReload = await api.get(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`);
    expect(firstReload.headers["cache-control"]).toContain("private");
    expect(firstReload.headers["cache-control"]).toContain("no-store");
    expect(firstReload.body.data).toMatchObject({ status: "DRAFT", terms: { paymentTerms: "Net 15", deliveryTerms: "Ex works" } });
    expect(firstReload.body.data.items[0].quantity).toBe(3);

    const savedAgain = await api.patch(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`).send({ terms: "Net 45", deliveryTerms: "Delivered", items: [{ description: "Cardamom", quantity: 4, unit: "KG", unitPrice: 100, taxRate: 5 }] });
    expect(savedAgain.status).toBe(200);
    expect(savedAgain.body.data).toMatchObject({ status: "DRAFT", terms: { paymentTerms: "Net 45", deliveryTerms: "Delivered" } });
    const secondReload = await api.get(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`);
    expect(secondReload.body.data).toMatchObject({ status: "DRAFT", terms: { paymentTerms: "Net 45", deliveryTerms: "Delivered" } });
    expect(secondReload.body.data.items[0].quantity).toBe(4);
    const bypassedIssue = await api.patch(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`).send({ status: "SENT" });
    expect(bypassedIssue.status).toBe(409);
    expect(bypassedIssue.body.code).toBe("SENSITIVE_ACTION_ENDPOINT_REQUIRED");
  });

  it("only exposes direct referrals and supports all Document Studio formats", async () => {
    const owner = await companyUser("Owner");
    const referred = await companyUser("Referred", owner.company._id);
    const unrelated = await companyUser("Unrelated");
    const directory = await api.get(`${base}/recipient-directory`).set("Authorization", `Bearer ${owner.token}`);
    expect(directory.body.data.map((row: any) => String(row.id))).toContain(String(referred.company._id));
    expect(directory.body.data.map((row: any) => String(row.id))).not.toContain(String(unrelated.company._id));
    expect(directory.body.data[0]).not.toHaveProperty("referralCode");
    const blocked = await api.post(`${base}/customers`).set("Authorization", `Bearer ${owner.token}`).send({ name: unrelated.company.name, contactName: "No", email: unrelated.company.email, billingAddress: unrelated.company.address, linkedCompanyId: unrelated.company._id });
    expect(blocked.status).toBe(400);
    const customer = await api.post(`${base}/customers`).set("Authorization", `Bearer ${owner.token}`).send({ name: referred.company.name, contactName: "Recipient", email: referred.company.email, billingAddress: referred.company.address, linkedCompanyId: referred.company._id });
    const common = { customerId: customer.body.data._id, items: [{ description: "Cardamom", quantity: 1, unit: "KG", unitPrice: 10, taxRate: 0 }] };
    for (const type of ["LOI", "QUOTATION", "PROFORMA_INVOICE", "INVOICE", "PURCHASE_ORDER", "SALES_CONTRACT"]) {
      expect((await api.post(base).set("Authorization", `Bearer ${owner.token}`).send({ ...common, type })).status).toBe(201);
    }
    expect((await api.post(base).set("Authorization", `Bearer ${owner.token}`).send({ type: "PACKING_LIST", customerId: common.customerId, documentData: { shipmentReference: "SHIP-1", packages: [{ description: "Spice cartons", packageType: "Carton", packageCount: 2, grossWeight: 22, netWeight: 20 }] } })).status).toBe(201);
    expect((await api.post(base).set("Authorization", `Bearer ${owner.token}`).send({ type: "QUALITY_CERTIFICATE", customerId: common.customerId, documentData: { commodity: "Cardamom", sampleId: "S-1", batchLot: "B-1", tests: [{ parameter: "Moisture", result: "8", unit: "%" }] } })).status).toBe(201);
    const bol = await api.post(base).set("Authorization", `Bearer ${owner.token}`).send({ ...common, type: "BILL_OF_LADING", documentData: { shipper: owner.company.name, consignee: referred.company.name, billNumber: "BL-100", carrier: "Ocean Line", vessel: "MV Trade / 12", portOfLoading: "Cochin", portOfDischarge: "Dubai", freightTerms: "Freight prepaid", cargoDescription: "Bagged cardamom", totalGrossWeight: 1200, packages: [{ description: "Cardamom", packageType: "Bag", packageCount: 40, grossWeight: 1200, netWeight: 1160 }], issuePlace: "Cochin", transportIssueDate: "2026-11-04", authorizedSignatory: "Carrier Agent" } });
    expect(bol.status).toBe(201);
    expect(bol.body.data.authorityLabel).toBe("OBAOL draft");
    expect((await api.post(`${base}/${bol.body.data._id}/issue`).set("Authorization", `Bearer ${owner.token}`).send({})).status).toBe(409);
  });

  it("keeps issued documents immutable and allows seller-recorded external decisions", async () => {
    const seller = await companyUser("Seller");
    const customer = await api.post(`${base}/customers`).set("Authorization", `Bearer ${seller.token}`).send({ name: "External Buyer", contactName: "Buyer", email: "external@example.com", billingAddress: "External Road" });
    const created = await api.post(base).set("Authorization", `Bearer ${seller.token}`).send({ type: "QUOTATION", customerId: customer.body.data._id, items: [{ description: "Pepper", quantity: 1, unit: "KG", unitPrice: 100, taxRate: 0 }] });
    const id = created.body.data._id;
    await api.post(`${base}/${id}/issue`).set("Authorization", `Bearer ${seller.token}`).send({});
    expect((await api.patch(`${base}/${id}`).set("Authorization", `Bearer ${seller.token}`).send({ items: [{ description: "Changed", quantity: 1, unit: "KG", unitPrice: 1 }] })).status).toBe(403);
    const decision = await api.post(`${base}/${id}/decision`).set("Authorization", `Bearer ${seller.token}`).send({ decision: "ACCEPTED", reference: "SIGNED-PDF-1", notes: "Signed copy held externally" });
    expect(decision.body.data.decisionSource).toBe("SELLER_RECORDED");
  });
});
