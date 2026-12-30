import type { Request, Response } from "express";
import { Types } from "mongoose";
import { describe, expect, it } from "vitest";
import { AssociateModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { DocumentTermModel } from "../database/models/documentTerm";
import { TradeDocumentModel } from "../database/models/tradeDocument";
import { TradeDocumentController } from "./tradeDocumentController";

const controller = new TradeDocumentController();

async function call(method: "listReusableTerms" | "saveReusableTerm", id: Types.ObjectId, input: Record<string, string>) {
  let status = 200;
  let body: unknown;
  const response = {
    status(value: number) { status = value; return this; },
    json(value: unknown) { body = value; return this; },
    set() { return this; },
  };
  const request = { user: { id: String(id), role: "associate" }, query: input, body: input };
  await controller[method](request as unknown as Request, response as unknown as Response, error => { throw error; });
  return { status, body };
}

describe("company reusable document terms", () => {
  it("shares saved terms and distinct recent owner terms only with company editors", async () => {
    const company = new Types.ObjectId();
    const otherCompany = new Types.ObjectId();
    const editor = new Types.ObjectId();
    const teammate = new Types.ObjectId();
    const viewer = new Types.ObjectId();
    const outsider = new Types.ObjectId();
    await AssociateCompanyModel.collection.insertMany([
      { _id: company, name: "Company A", registrationStatus: "APPROVED" },
      { _id: otherCompany, name: "Company B", registrationStatus: "APPROVED" },
    ]);
    await AssociateModel.collection.insertMany([
      { _id: editor, email: "editor@test.example", phone: "9000000001", associateCompany: company, companyRole: "MANAGER" },
      { _id: teammate, email: "teammate@test.example", phone: "9000000002", associateCompany: company, companyRole: "STAFF" },
      { _id: viewer, email: "viewer@test.example", phone: "9000000003", associateCompany: company, companyRole: "VIEWER" },
      { _id: outsider, email: "outsider@test.example", phone: "9000000004", associateCompany: otherCompany, companyRole: "MANAGER" },
    ]);
    await TradeDocumentModel.collection.insertMany([
      { ownerCompanyId: company, terms: { paymentTerms: "Due in 15 days" } },
      { ownerCompanyId: company, terms: { paymentTerms: " Due in 15 days " } },
      { ownerCompanyId: company, terms: { paymentTerms: "Advance payment" } },
      { ownerCompanyId: company, isDeleted: true, terms: { paymentTerms: "Deleted" } },
      { ownerCompanyId: otherCompany, buyer: { companyId: company }, terms: { paymentTerms: "Counterparty only" } },
    ]);
    await DocumentTermModel.createIndexes();
    const scope = { companyId: String(company), field: "paymentTerms" };
    const result = await Promise.all(
      Array.from({ length: 2 }, () => call("saveReusableTerm", editor, { ...scope, text: " Advance payment " })),
    );
    expect(result.map(response => response.status)).toEqual([200, 200]);
    expect(await DocumentTermModel.countDocuments({ ownerCompanyId: company })).toBe(1);
    expect(await call("listReusableTerms", teammate, scope)).toEqual({
      status: 200,
      body: { success: true, data: { saved: ["Advance payment"], recent: ["Due in 15 days"] } },
    });
    expect((await call("listReusableTerms", viewer, scope)).status).toBe(403);
    expect((await call("listReusableTerms", outsider, scope)).status).toBe(403);
    expect((await call("saveReusableTerm", outsider, { ...scope, text: "Intruding clause" })).status).toBe(403);
    expect((await call("listReusableTerms", teammate, { ...scope, field: "notes" })).status).toBe(400);
  });
});
