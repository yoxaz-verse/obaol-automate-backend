import type { Request, Response } from "express";
import { Types } from "mongoose";
import { describe, expect, it } from "vitest";
import { AssociateModel } from "../database/models/associate";
import { TradeDocumentModel } from "../database/models/tradeDocument";
import { TradeDocumentController } from "./tradeDocumentController";

describe("published documentation library", () => {
  it("filters before pagination and keeps the associate company scope", async () => {
    const userId = new Types.ObjectId();
    const companyId = new Types.ObjectId();
    const otherCompanyId = new Types.ObjectId();
    await AssociateModel.collection.insertOne({ _id: userId, email: "library@test.example", associateCompany: companyId });
    const records = [
      { ownerCompanyId: companyId, status: "DRAFT", documentNumber: "New draft", createdAt: new Date("2026-04-04") },
      { ownerCompanyId: companyId, status: "SENT", documentNumber: "Published", createdAt: new Date("2026-04-03") },
      { ownerCompanyId: companyId, status: "ACCEPTED", documentNumber: "Accepted", createdAt: new Date("2026-04-02") },
      { ownerCompanyId: companyId, status: "REJECTED", documentNumber: "Rejected", createdAt: new Date("2026-04-01") },
      { ownerCompanyId: otherCompanyId, status: "SENT", documentNumber: "Another company", createdAt: new Date("2026-04-05") },
      { ownerCompanyId: companyId, status: "SENT", documentNumber: "Removed", createdAt: new Date("2026-04-05"), isDeleted: true },
    ];
    await TradeDocumentModel.collection.insertMany(records.map(row => ({ ...row, type: "INVOICE" })));

    const controller = new TradeDocumentController();
    async function list(status: string, limit: string) {
      const req = { user: { id: String(userId), role: "associate" }, query: { status, limit } };
      let body: { data: { data: Array<{ documentNumber: string }> } } | undefined;
      const res = {
        setHeader() {},
        status(code: number) { expect(code).toBe(200); return this; },
        json(value: typeof body) { body = value; },
      };
      await controller.list(req as unknown as Request, res as unknown as Response, error => { throw error; });
      return body?.data.data.map(row => row.documentNumber);
    }

    expect(await list("PUBLISHED", "1")).toEqual(["Published"]);
    expect(await list("PUBLISHED", "20")).toEqual(["Published", "Accepted", "Rejected"]);
    expect(await list("SENT", "20")).toEqual(["Published"]);
  });
});
