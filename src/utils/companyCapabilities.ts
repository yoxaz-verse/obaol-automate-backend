const ALIAS_TO_CANONICAL: Record<string, string> = {
  QUALITY_TESTING_PARTNER: "QUALITY_TESTING",
  TESTING: "QUALITY_TESTING",
  PACKAGING_PARTNER: "PACKAGING",
  PACKAGING: "PACKAGING",
  PROCUREMENT_PARTNER: "PROCUREMENT",
  SOURCING: "PROCUREMENT",
  LOGISTICS_PARTNER: "TRANSPORTATION",
  LOGISTICS_SERVICE: "TRANSPORTATION",
  SHIPPING_PARTNER: "TRANSPORTATION",
  TRANSPORT_PARTNER: "TRANSPORTATION",
  INLAND_TRANSPORTATION: "TRANSPORTATION",
  INLAND_TRANSPORT: "TRANSPORTATION",
  INLAND_LOGISTICS: "TRANSPORTATION",
  SHIPPING: "TRANSPORTATION",
  OCEAN_FREIGHT: "TRANSPORTATION",
  AIR_FREIGHT: "TRANSPORTATION",
  SEA_FREIGHT_FORWARDING: "TRANSPORTATION",
  AIR_FREIGHT_FORWARDING: "TRANSPORTATION",
  FREIGHT_FORWARDING: "TRANSPORTATION",
  WAREHOUSING: "WAREHOUSING",
  WAREHOUSE_STORAGE: "WAREHOUSING",
  CONSOLIDATION_LCL: "TRANSPORTATION",
  PROJECT_CARGO: "TRANSPORTATION",
  CUSTOMS: "CUSTOMS_CLEARANCE",
};

const REQUEST_TYPE_ALIAS_MAP: Record<string, string[]> = {
  PROCUREMENT: ["PROCUREMENT"],
  QUALITY_TESTING: ["QUALITY_TESTING", "CERTIFICATION"],
  CERTIFICATION: ["QUALITY_TESTING", "CERTIFICATION"],
  PACKAGING: ["PACKAGING"],
  TRANSPORTATION: ["TRANSPORTATION"],
  SHIPPING: ["TRANSPORTATION"],
  CUSTOMS_CLEARANCE: ["CUSTOMS_CLEARANCE"],
  WAREHOUSING: ["WAREHOUSING"],
  WAREHOUSE: ["WAREHOUSING"],
};

const REQUIREMENT_TYPE_TO_COMPANY_FUNCTIONS: Record<string, string[]> = {
  PROCUREMENT: ["seller"],
  QUALITY_TESTING: ["testing"],
  CERTIFICATION: ["testing"],
  PACKAGING: ["packaging"],
  WAREHOUSE: ["warehouse-storage"],
  WAREHOUSING: ["warehouse-storage"],
  TRANSPORTATION: ["inland-logistics"],
  SHIPPING: ["freight-forwarding"],
  FREIGHT_FORWARDING: ["freight-forwarding"],
};

const normalizeToken = (value: unknown): string =>
  String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^A-Z0-9_]/g, "");

export const CANONICAL_COMPANY_FUNCTION_SLUGS = [
  "buyer",
  "seller",
  "agritech-companies",
  "packaging",
  "testing",
  "warehouse-storage",
  "finance-risk",
  "insurance-risk",
  "importing-to-india",
  "exporting-from-india",
  "freight-forwarding",
  "inland-logistics",
] as const;

export const PAUSED_COMPANY_FUNCTION_SLUGS = ["finance-risk", "insurance-risk"];
export const RETIRED_COMPANY_FUNCTION_SLUGS = ["exporting-from-india"];
export const UNAVAILABLE_COMPANY_FUNCTION_SLUGS = [
  ...PAUSED_COMPANY_FUNCTION_SLUGS,
  ...RETIRED_COMPANY_FUNCTION_SLUGS,
];
export const SELECTABLE_COMPANY_FUNCTION_SLUGS = CANONICAL_COMPANY_FUNCTION_SLUGS.filter(
  (slug) => !UNAVAILABLE_COMPANY_FUNCTION_SLUGS.includes(slug)
);
export const COMPANY_FUNCTION_TAXONOMY_VERSION = 5;

const TAXONOMY_SLUG_ALIASES: Record<string, string> = {
  buy: "buyer",
  buying: "buyer",
  sell: "seller",
  selling: "seller",
};

export const canonicalizeCompanyFunctionTaxonomySlug = (value: unknown): string => {
  const slug = String(value || "").trim().toLowerCase().replace(/_/g, "-");
  return TAXONOMY_SLUG_ALIASES[slug] || slug;
};

const LEGACY_TO_COMPANY_FUNCTION: Record<string, string> = {
  BUYER: "buyer",
  SELLER: "seller",
  PACKAGING: "packaging",
  PACKAGING_PARTNER: "packaging",
  CERTIFICATION: "testing",
  QUALITY_TESTING: "testing",
  QUALITY_TESTING_PARTNER: "testing",
  TESTING: "testing",
  WAREHOUSING: "warehouse-storage",
  WAREHOUSE_STORAGE: "warehouse-storage",
  FINANCE_RISK: "finance-risk",
  INSURANCE_RISK: "insurance-risk",
  IMPORTING_DISTRIBUTION: "importing-to-india",
  IMPORTING_TO_INDIA: "importing-to-india",
  EXPORTING_FROM_INDIA: "exporting-from-india",
  TRANSPORTATION: "inland-logistics",
  SHIPPING: "freight-forwarding",
  OCEAN_FREIGHT: "freight-forwarding",
  AIR_FREIGHT: "freight-forwarding",
  SEA_FREIGHT_FORWARDING: "freight-forwarding",
  AIR_FREIGHT_FORWARDING: "freight-forwarding",
  FREIGHT_FORWARDING: "freight-forwarding",
  INLAND_TRANSPORTATION: "inland-logistics",
  INLAND_TRANSPORT: "inland-logistics",
  INLAND_LOGISTICS: "inland-logistics",
  CUSTOMS_CLEARANCE: "importing-to-india",
  CONSOLIDATION_LCL: "freight-forwarding",
  PROJECT_CARGO: "freight-forwarding",
};

export type CompanyFunctionPerspective = "provided" | "sought";

export const normalizeCompanyFunctionSlug = (
  value: unknown,
  perspective: CompanyFunctionPerspective = "provided"
): string => {
  const token = normalizeToken(value);
  if (!token) return "";
  const direct = token.toLowerCase().replace(/_/g, "-");
  if ((CANONICAL_COMPANY_FUNCTION_SLUGS as readonly string[]).includes(direct)) return direct;
  if (token === "BUY" || token === "BUYING") return perspective === "sought" ? "seller" : "buyer";
  if (token === "SELL" || token === "SELLING") return perspective === "sought" ? "buyer" : "seller";
  return LEGACY_TO_COMPANY_FUNCTION[token] || "";
};

export const normalizeCompanyFunctionSlugs = (
  values: unknown,
  perspective: CompanyFunctionPerspective = "provided"
): string[] => {
  if (!Array.isArray(values)) return [];
  return Array.from(new Set(values.map((value) => normalizeCompanyFunctionSlug(value, perspective)).filter(Boolean)));
};

export const normalizeSelectableCompanyFunctionSlugs = (
  values: unknown,
  perspective: CompanyFunctionPerspective = "provided"
): string[] => normalizeCompanyFunctionSlugs(values, perspective)
  .filter((slug) => !UNAVAILABLE_COMPANY_FUNCTION_SLUGS.includes(slug));

export const normalizeCapability = (value: unknown): string => {
  const token = normalizeToken(value);
  if (!token) return "";
  return ALIAS_TO_CANONICAL[token] || token;
};

export const normalizeCapabilities = (values: unknown): string[] => {
  if (!Array.isArray(values)) return [];
  return Array.from(
    new Set(
      values
        .map((value) => normalizeCapability(value))
        .filter(Boolean)
    )
  );
};

export const requestTypeToCapabilityAliases = (requestType: unknown): string[] => {
  const key = normalizeToken(requestType);
  const aliases = REQUEST_TYPE_ALIAS_MAP[key] || [];
  return Array.from(new Set(aliases.map((value) => normalizeCapability(value)).filter(Boolean)));
};

export const matchesRequestTypeByCapabilities = (requestType: unknown, capabilities: unknown): boolean => {
  const accepted = new Set(requestTypeToCapabilityAliases(requestType));
  if (!accepted.size) return false;
  return normalizeCapabilities(capabilities).some((capability) => accepted.has(capability));
};

export const supportedRequestTypesForCapabilities = (capabilities: unknown): string[] => {
  const normalized = normalizeCapabilities(capabilities);
  if (!normalized.length) return [];
  return Object.keys(REQUEST_TYPE_ALIAS_MAP).filter((requestType) =>
    matchesRequestTypeByCapabilities(requestType, normalized)
  );
};

/** Maps requirement item types to the canonical company-function taxonomy. */
export const requirementTypeToCompanyFunctionSlugs = (requestType: unknown): string[] => {
  const key = normalizeToken(requestType);
  return Array.from(new Set(REQUIREMENT_TYPE_TO_COMPANY_FUNCTIONS[key] || []));
};

export const matchesRequirementTypeByCompanyFunctions = (
  requestType: unknown,
  providedCapabilities: unknown
): boolean => {
  const accepted = new Set(requirementTypeToCompanyFunctionSlugs(requestType));
  if (!accepted.size) return false;
  return normalizeCompanyFunctionSlugs(providedCapabilities, "provided").some((slug) => accepted.has(slug));
};
