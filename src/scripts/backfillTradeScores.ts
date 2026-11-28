import mongoose from "mongoose";
import dotenv from "dotenv";
import connectDB from "../database/connection";
import { ensureTradeScoreConfig, rebuildAllTradeScores } from "../services/tradeScoreService";

dotenv.config();
(async () => {
  try { await connectDB(); const config = await ensureTradeScoreConfig(); const count = await rebuildAllTradeScores(); console.info(`Trade Score v${config.version}: calculated ${count} companies.`); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally { await mongoose.disconnect(); }
})();
