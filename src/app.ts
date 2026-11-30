import express from "express";
import helmet from "helmet";
import { errorHandler } from "./utils/errorHandler";
import { responseFormatter } from "./utils/responseFormatter";
import cors from "cors";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import compression from "compression";
import { localizationMiddleware } from "./middlewares/localizationMiddleware";
import routes from "./routes";
import path from "path";
import apiLogger from "./middlewares/apiLogger";
import { registerAllHooks } from "./core/hooks"; // Ensure this path is correct
import mongoose from "mongoose";
import { requestContext } from "./middlewares/requestContext";
import { workflowRealtime } from "./middlewares/workflowRealtime";

const app = express();
app.use(requestContext);

export const buildVersion = String(
  process.env.APP_BUILD_SHA ||
    process.env.GIT_COMMIT_SHA ||
    process.env.SOURCE_VERSION ||
    process.env.npm_package_version ||
    "development"
).slice(0, 64);

app.use((_req, res, next) => {
  res.setHeader("X-OBAOL-Backend-Build", buildVersion);
  next();
});

export const getReadinessStatus = (mongoReadyState: number) => {
  const ready = mongoReadyState === 1;
  return {
    ready,
    body: {
      status: ready ? "ready" : "not_ready",
      build: buildVersion,
      dependencies: { mongodb: ready ? "connected" : "disconnected" },
    },
  };
};

// Register Hooks
registerAllHooks();

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: false,
  })
);

// Compress API payloads before they are written to the response. Registration
// bootstrap data includes the location hierarchy and benefits significantly.
app.use(compression());

// Parse JSON
app.use(express.json({ verify: (req: any, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));

// If you need to parse form data, uncomment:
// app.use(express.urlencoded({ extended: true }));

// Apply response formatter (if you need it before anything else)
app.use(responseFormatter);

// CORS middleware
const allowOrigin = (origin?: string) => {
  if (!origin) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  if (/^https?:\/\/([a-z0-9-]+\.)*obaol\.com$/i.test(origin)) return true;
  return false;
};

const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    if (allowOrigin(origin)) return callback(null, true);
    return callback(new Error("Not allowed by CORS"));
  },
  credentials: true, // <--- Needed for cross-site cookie usage
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));
app.use((req, res, next) => {
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  return next();
});

// Logger
app.use(apiLogger);
const shouldUseMorgan = process.env.NODE_ENV !== "production" || process.env.ENABLE_HTTP_ACCESS_LOGS === "true";
if (shouldUseMorgan) {
  app.use(morgan("common"));
}

// Cookie parsing
app.use(cookieParser());

// Localization
app.use(localizationMiddleware);

// Serve static uploads if needed
app.use(
  "/uploads",
  express.static(path.join(__dirname, "../uploads"), {
    extensions: ["jpg", "jpeg", "png", "gif"],
    index: false,
  })
);

// Main API routes
app.use("/api", workflowRealtime, routes);

// Process health is intentionally outside the versioned API and authentication.
app.get("/health/live", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.get("/health/ready", (_req, res) => {
  const readiness = getReadinessStatus(mongoose.connection.readyState);
  res.status(readiness.ready ? 200 : 503).json(readiness.body);
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    status: 404,
    code: "NOT_FOUND",
    message: "Resource not found",
    requestId: req.requestId,
  });
});

// Error handler
app.use(errorHandler);

export default app;
