require("dotenv").config({ quiet: true });
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const mongoose = require("mongoose");

const sortById = { _id: 1 };
const ids = (rows) => rows.map((row) => row._id);
const buckets = ["requirements", "productbiddingevents", "productbidoffers", "notifications"];
const notificationTypes = /^(PRODUCT_BID_(SUBMITTED|UPDATED)$|PRODUCT_BIDDING_)/;

async function inventory(db, before, session) {
  const find = (collection, query, projection) =>
    db.collection(collection).find(query, { session, projection, sort: sortById }).toArray();
  const requirements = await find("requirements", {
    journeyType: "BUY_PRODUCT",
    createdAt: { $lt: before },
  }, { reference: 1, title: 1, status: 1, updatedAt: 1, "items.linkedEntityId": 1, legacy: 1 });
  const productbiddingevents = await find("productbiddingevents", {
    requestKey: { $exists: false },
    createdAt: { $lt: before },
  }, { title: 1, status: 1, updatedAt: 1, draftEnquiry: 1, winningOffer: 1 });
  const eventIds = ids(productbiddingevents);
  const productbidoffers = await find("productbidoffers", { event: { $in: eventIds } }, { event: 1, status: 1, updatedAt: 1 });
  const notifications = await find("notifications", {
    entityType: "SYSTEM",
    entityId: { $in: [...eventIds, ...eventIds.map(String)] },
    type: notificationTypes,
  }, { entityId: 1, type: 1, updatedAt: 1 });
  const linkedEnquiries = await find("inquiries", {
    $or: [
      { _id: { $in: productbiddingevents.map((event) => event.draftEnquiry).filter(Boolean) } },
      { biddingEventId: { $in: eventIds } },
      { biddingOfferId: { $in: ids(productbidoffers) } },
    ],
  }, { status: 1, biddingEventId: 1, biddingOfferId: 1 });
  const linkedOrders = await find("orders", { enquiry: { $in: ids(linkedEnquiries) } }, { enquiry: 1, status: 1 });
  const linkedRequirements = requirements.filter((row) => row.legacy?.id || row.items?.some((item) => item.linkedEntityId));
  const records = { requirements, productbiddingevents, productbidoffers, notifications };
  const blockers = {
    linkedEnquiries,
    linkedOrders,
    linkedRequirements: ids(linkedRequirements),
    eventsWithEnquiry: ids(productbiddingevents.filter((event) => event.draftEnquiry)),
  };
  const counts = Object.fromEntries(buckets.map((collection) => [collection, records[collection].length]));
  const report = { database: db.databaseName, before: before.toISOString(), counts, records, blockers };
  const approval = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  return { ...report, approval };
}

async function main() {
  const [mode, input, approvedFingerprint, ...extra] = process.argv.slice(2);
  const applying = mode === "--apply";
  if (extra.length || (!applying && (mode !== "--before" || approvedFingerprint)) ||
      (applying && !/^[a-f0-9]{64}$/.test(approvedFingerprint || "")) || !input) {
    throw new Error("Usage: cleanup-dummy-purchases.cjs --before <ISO cutover> or --apply <reviewed inventory JSON> <approved fingerprint>");
  }
  const approved = applying ? JSON.parse(readFileSync(input, "utf8")) : null;
  const before = new Date(applying ? approved.before : input);
  if (!Number.isFinite(before.getTime()) || before > new Date()) throw new Error("Choose a valid cutoff in the past.");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required.");
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  const db = mongoose.connection.db;
  if (!applying) {
    process.stdout.write(JSON.stringify(await inventory(db, before), null, 2) + "\n");
    return;
  }

  const session = await mongoose.startSession();
  try {
    const counts = await session.withTransaction(async () => {
      const current = await inventory(db, before, session);
      if (current.approval !== approvedFingerprint || approved.approval !== approvedFingerprint) {
        throw new Error("Inventory changed. Run a fresh dry run and review it before applying.");
      }
      if (Object.values(current.blockers).some((rows) => rows.length)) {
        throw new Error("Linked enquiries, orders, or requirements must be resolved before applying the cleanup.");
      }
      for (const collection of [...buckets].reverse()) {
        const recordIds = ids(current.records[collection]);
        if (!recordIds.length) continue;
        const result = await db.collection(collection).deleteMany({ _id: { $in: recordIds } }, { session });
        if (result.deletedCount !== recordIds.length) throw new Error(`Deletion count changed for ${collection}.`);
      }
      return current.counts;
    });
    process.stdout.write(JSON.stringify({ deleted: counts }, null, 2) + "\n");
  } finally {
    await session.endSession();
  }
}

main().catch((error) => {
  // Driver errors may include details about the configured deployment.
  const message = error.name === "MongooseServerSelectionError" ? "Could not connect to the configured MongoDB deployment." : error.message;
  process.stderr.write(message + "\n");
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
