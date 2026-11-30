# ---------- Builder stage ----------
FROM node:24-alpine AS builder

WORKDIR /app

# Install dependencies
COPY package.json package-lock.json ./
RUN npm ci

# Copy source & tsconfig
COPY tsconfig.json ./
COPY src ./src

# Build TypeScript → dist
RUN npm run build


# ---------- Runtime stage ----------
FROM node:24-alpine

WORKDIR /app
ARG APP_BUILD_SHA=unknown
ENV NODE_ENV=production
ENV APP_BUILD_SHA=$APP_BUILD_SHA
ENV CHROMIUM_PATH=/usr/bin/chromium-browser

# Canonical document preview/PDF renderer. puppeteer-core does not download a
# browser, so the same pinned application image supplies Chromium at runtime.
RUN apk add --no-cache chromium nss freetype harfbuzz ca-certificates ttf-freefont

# Copy only runtime artifacts
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# CapRover internal port
EXPOSE 5001


# Repair lab-profile search indexes and bring the canonical company-function
# taxonomy forward before accepting traffic. Both migrations are idempotent
# and safe to run again on every deployment or container restart.
CMD ["sh", "-c", "node dist/scripts/repairLabProfileIndexes.js --apply && node dist/scripts/migrateCompanyCapabilityProfiles.js && node dist/index.js"]
