// services/telemetry.js
import { AUTO_SYNC_INTERVAL_MS, TELEMETRY_EDIT_INTERVAL_MS } from '../config/constants.js';
import { DiscordRequest } from '../utils/discord.js';
import { cardPanel } from '../ui/panels.js';

const CARD_MAX_AGE_MS = 50 * 60 * 1000; // Rotate card messages before Discord's 1h 30046 edit cap
const MIN_EDIT_SPACING_MS = Math.max(Number(TELEMETRY_EDIT_INTERVAL_MS || 1200), 1200);

export function createTelemetry(store, save) {
  const lastCardEditAt = new Map();
  const lastInitialSendSyncedAt = new Map();
  const pendingForceIds = new Set();
  const telemetryQueue = [];
  const queuedCardIds = new Set();
  let isProcessingTelemetry = false;

  async function replaceCardMessage(id, c) {
    const oldMessageId = c.cardMessageId;
    const created = await DiscordRequest(`channels/${c.controllerChannelId}/messages`, {
      method: 'POST',
      body: cardPanel(id, c),
    });
    c.cardMessageId = created.id;
    c.cardCreatedAt = Date.now();
    lastCardEditAt.set(id, Date.now());
    if (save) save();

    if (oldMessageId && oldMessageId !== created.id) {
      DiscordRequest(`channels/${c.controllerChannelId}/messages/${oldMessageId}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    return created.id;
  }

  async function processTelemetryQueue() {
    if (isProcessingTelemetry) return;
    if (telemetryQueue.length === 0) return;

    isProcessingTelemetry = true;
    const id = telemetryQueue.shift();
    const isForced = pendingForceIds.has(id);
    pendingForceIds.delete(id);

    let nextDelay = MIN_EDIT_SPACING_MS;

    try {
      const c = store.configs[id];
      if (c?.cardMessageId && c?.controllerChannelId) {
        const lastEdit = lastCardEditAt.get(id) || 0;
        const withinThrottleWindow = !isForced && Date.now() - lastEdit < AUTO_SYNC_INTERVAL_MS;

        if (!withinThrottleWindow) {
          const isCardExpired = c.cardCreatedAt && Date.now() - c.cardCreatedAt >= CARD_MAX_AGE_MS;

          if (isCardExpired) {
            await replaceCardMessage(id, c);
            console.log(`[Telemetry] Rotated aged card ${id} to fresh message ${c.cardMessageId}.`);
          } else {
            try {
              await DiscordRequest(`channels/${c.controllerChannelId}/messages/${c.cardMessageId}`, {
                method: 'PATCH',
                body: cardPanel(id, c),
              });
              lastCardEditAt.set(id, Date.now());
              if (!c.cardCreatedAt) {
                c.cardCreatedAt = Date.now();
                if (save) save();
              }
            } catch (err) {
              const code = err?.code || err?.rawError?.code;
              const msgText = String(err?.message || '');
              const isGlobal =
                err?.isGlobalRateLimit ||
                code === 0 ||
                msgText.toLowerCase().includes('global rate limit') ||
                msgText.toLowerCase().includes('blocked from accessing our api');
              const hitEditLimit =
                code === 30046 || msgText.includes('30046') || msgText.includes('older than 1 hour');
              const missingMsg = err?.status === 404 || code === 10008 || msgText.includes('10008');

              if (isGlobal) {
                const retrySec = Number(err?.retry_after || 15);
                nextDelay = Math.max(15000, Math.ceil(retrySec * 1000));
                console.warn(`[Telemetry] Global rate limit active; pausing queue for ${nextDelay}ms.`);
              } else if (hitEditLimit || missingMsg) {
                try {
                  await replaceCardMessage(id, c);
                  console.log(`[Telemetry] Replaced card ${id} with fresh message ${c.cardMessageId} (30046/missing recovery).`);
                } catch (replaceErr) {
                  if (replaceErr?.status === 404 || replaceErr?.code === 10003) {
                    c.cardMessageId = null;
                    c.cardCreatedAt = null;
                    if (save) save();
                  }
                  console.warn(`[Telemetry] Failed to replace card ${id}:`, replaceErr.message);
                }
              } else if (err?.status === 429) {
                const retrySec = Number(err?.retry_after || err?.rawError?.retry_after || 5);
                nextDelay = Math.max(MIN_EDIT_SPACING_MS, Math.ceil(retrySec * 1000) + 500);
                console.warn(`[Telemetry] Rate limited on card ${id}; backing off ${nextDelay}ms.`);
              } else {
                console.error(`Failed to refresh telemetry card ${id}:`, msgText);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error(`[Telemetry] Update error for ${id}:`, err.message);
    } finally {
      queuedCardIds.delete(id);
      isProcessingTelemetry = false;
      if (telemetryQueue.length > 0) {
        setTimeout(processTelemetryQueue, nextDelay);
      }
    }
  }

  const refreshCard = async (id, { force = true } = {}) => {
    const c = store.configs[id];
    if (!c?.cardMessageId || !c?.controllerChannelId) return;

    const isFirstSendAfterStart =
      !force &&
      c.running &&
      c.startedAt &&
      c.lastSentAt &&
      c.lastSentAt >= c.startedAt &&
      lastInitialSendSyncedAt.get(id) !== c.startedAt;

    if (isFirstSendAfterStart) {
      lastInitialSendSyncedAt.set(id, c.startedAt);
      pendingForceIds.add(id);
    } else if (!force) {
      const lastEdit = lastCardEditAt.get(id) || 0;
      if (Date.now() - lastEdit < AUTO_SYNC_INTERVAL_MS) return;
    } else {
      pendingForceIds.add(id);
    }

    if (!queuedCardIds.has(id)) {
      queuedCardIds.add(id);
      telemetryQueue.push(id);
      processTelemetryQueue();
    }
  };

  return { refreshCard };
}