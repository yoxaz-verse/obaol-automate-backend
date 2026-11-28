export const normalizeDocumentStatus = (value: unknown) => String(value || "").trim().toUpperCase();

export const effectiveDocumentStatus = (requestedStatus: unknown, existingStatus: unknown) =>
  normalizeDocumentStatus(requestedStatus ?? existingStatus);
