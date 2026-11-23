import { CompanyFunctionModel } from "../database/models/companyFunction";
import { CompanySubFunctionModel } from "../database/models/companySubFunction";

const slugify = (value: string) =>
  String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

export const COMPANY_FUNCTION_SEED = [
  {
    name: "Buyer",
    slug: "buyer",
    description: "A company that purchases commodities or products.",
    subFunctions: [],
  },
  {
    name: "Seller",
    slug: "seller",
    description: "A company that sells or supplies commodities or products.",
    subFunctions: [],
  },
  {
    name: "Agritech Companies",
    slug: "agritech-companies",
    description: "Technology and data-enabled services for agricultural commodity trade.",
    availableIn: ["provided"],
    subFunctions: [],
  },
  {
    name: "Packaging",
    slug: "packaging",
    subFunctions: [],
  },
  {
    name: "Quality Testing & Labs",
    slug: "testing",
    subFunctions: [],
  },
  {
    name: "Warehouse / Storage",
    slug: "warehouse-storage",
    subFunctions: [],
  },
  {
    name: "Finance & Advisory",
    slug: "finance-risk",
    subFunctions: [],
  },
  {
    name: "Insurance",
    slug: "insurance-risk",
    description: "Providing trade-focused insurance, brokerage, and commercial risk coverage.",
    subFunctions: [],
  },
  {
    name: "Importing into India",
    slug: "importing-to-india",
    description: "Bringing products or commodities from another country into India.",
    subFunctions: [],
  },
  {
    name: "Exporting from India",
    slug: "exporting-from-india",
    description: "Sending products or commodities from India to another country.",
    subFunctions: [],
  },
  {
    name: "Freight Forwarding",
    slug: "freight-forwarding",
    subFunctions: [],
  },
  {
    name: "Inland Logistics",
    slug: "inland-logistics",
    subFunctions: [],
  },
];

export const seedCompanyFunctions = async () => {
  const allowedSlugs = COMPANY_FUNCTION_SEED.map((fn) => fn.slug);
  for (let i = 0; i < COMPANY_FUNCTION_SEED.length; i += 1) {
    const fn = COMPANY_FUNCTION_SEED[i];
    const functionDoc = await CompanyFunctionModel.findOneAndUpdate(
      { $or: [{ slug: fn.slug }, { name: fn.name }] },
      {
        $set: {
          name: fn.name,
          description: "description" in fn ? fn.description : "",
          availableIn: "availableIn" in fn ? fn.availableIn : ["provided", "sought"],
          isActive: true,
          orderIndex: i + 1,
          slug: fn.slug,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    for (let j = 0; j < fn.subFunctions.length; j += 1) {
      const subName = fn.subFunctions[j];
      await CompanySubFunctionModel.findOneAndUpdate(
        { functionId: functionDoc._id, slug: slugify(subName) },
        {
          $set: {
            name: subName,
            description: "",
            isActive: true,
            orderIndex: j + 1,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }
  }

  // These aliases predate the canonical Buyer/Seller taxonomy. Keep unrelated
  // custom functions intact while ensuring the legacy pair cannot reappear.
  await CompanyFunctionModel.updateMany(
    { slug: { $in: ["buy", "buying", "sell", "selling", "sourcing"] } },
    { $set: { isActive: false } }
  );

  return allowedSlugs;
};
