import cron from "node-cron";
import logger from "./utils/logger";
import { requeueUnavailableSupportChats } from "./services/supportChatService";
import { synchronizeAllProductBiddingLifecycles } from "./services/productBiddingService";
import { synchronizeServiceRequirements } from "./services/serviceMarketplaceService";
import { reconcileActiveEWayBills } from "./services/eWayBillService";
import { rebuildAllTradeScores } from "./services/tradeScoreService";
import { processWhatsappNotificationQueue } from "./services/whatsappNotificationService";
import { expireStaleVariantRates } from "./services/variantRateFreshnessService";

type ScheduledTask = ReturnType<typeof cron.schedule>;

let scheduledTasks: ScheduledTask[] = [];

export const startCronJobs = async () => {
  if (scheduledTasks.length > 0) return;

  // Return chats to the waiting queue when an assigned support agent has been unavailable for five minutes.
  const supportChatRequeueTask = cron.schedule("* * * * *", async () => {
    try {
      const count = await requeueUnavailableSupportChats();
      if (count > 0) logger.info(`Requeued ${count} customer support conversation(s).`);
    } catch (err) {
      logger.error("Customer support requeue cron error:", err);
    }
  });

  const productBiddingLifecycleTask = cron.schedule("* * * * *", async () => {
    try {
      await synchronizeAllProductBiddingLifecycles();
    } catch (err) {
      logger.error("Product bidding lifecycle cron error:", err);
    }
  });

  const variantRateExpiryTask = cron.schedule("* * * * *", async () => {
    try {
      const count = await expireStaleVariantRates();
      if (count > 0) logger.info(`Expired ${count} stale live product listing(s).`);
    } catch (err) {
      logger.error("Product listing expiry cron error:", err);
    }
  });

  const serviceMarketplaceLifecycleTask = cron.schedule("* * * * *", async () => {
    try { await synchronizeServiceRequirements("PACKAGING"); }
    catch (err) { logger.error("Service marketplace lifecycle cron error:", err); }
  });
  const eWayBillReconciliationTask = cron.schedule("*/15 * * * *", async () => {
    try { await reconcileActiveEWayBills(); }
    catch (err) { logger.error("E-way bill reconciliation cron error:", err); }
  });
  const tradeScoreRebuildTask = cron.schedule("15 2 * * *", async () => {
    try { logger.info(`Recalculated Trade Scores for ${await rebuildAllTradeScores()} company(s).`); }
    catch (err) { logger.error("Trade Score rebuild cron error:", err); }
  });
  const whatsappNotificationTask = cron.schedule("* * * * *", async () => {
    try {
      const count = await processWhatsappNotificationQueue();
      if (count > 0) logger.info(`Processed ${count} WhatsApp notification delivery attempt(s).`);
    } catch (err) {
      logger.error("WhatsApp notification delivery cron error:", err);
    }
  });

  scheduledTasks = [supportChatRequeueTask, productBiddingLifecycleTask, variantRateExpiryTask, serviceMarketplaceLifecycleTask, eWayBillReconciliationTask, tradeScoreRebuildTask, whatsappNotificationTask];
  logger.info(`Started ${scheduledTasks.length} scheduled background jobs.`);
};

export const stopCronJobs = () => {
  for (const task of scheduledTasks) task.stop();
  scheduledTasks = [];
};
