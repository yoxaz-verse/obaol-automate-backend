const buyOrderTypes = new Set(["DOMESTIC", "IMPORT", "EXPORT"]);
const buyerMarkets = new Set(["DOMESTIC_BUYER", "INTERNATIONAL_BUYER"]);

export const normalizeBuyTradeInput = (trade: any, route: any) => {
  const orderType = String(trade?.orderType || "").toUpperCase();
  const buyerMarket = String(trade?.buyerMarket || "").toUpperCase();
  const destination = String(route?.to || "").trim();
  const notes = String(route?.notes || "").trim();

  if (!buyOrderTypes.has(orderType)) return { error: "Domestic, Import, or Export is required for a buying requirement." };
  if (["IMPORT", "EXPORT"].includes(orderType) && !destination) return { error: "A destination is required for Import and Export requirements." };
  if (orderType === "EXPORT" && !buyerMarkets.has(buyerMarket)) return { error: "Domestic buyer or International buyer is required for an Export requirement." };
  if (orderType !== "EXPORT" && buyerMarket) return { error: "Buyer market only applies to Export requirements." };

  return {
    error: "",
    trade: { orderType, buyerMarket: orderType === "EXPORT" ? buyerMarket : "" },
    route: { to: destination, notes },
  };
};
