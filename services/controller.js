// services/controller.js
import { DiscordRequest, privateOverwrites } from '../utils/discord.js';
import { slug } from '../utils/validators.js';
import { cardPanel, controllerSummaryPanel } from '../ui/panels.js';

const controllerLocks = new Map();
const summaryLocks = new Map();
const summaryLastSyncAt = new Map();
const summaryDebounceTimers = new Map();

const SUMMARY_MAX_AGE_MS = 50 * 60 * 1000; // Rotate summary embed before Discord's 1h 30046 edit cap
const SUMMARY_DEBOUNCE_MS = 3000; // Coalesce rapid summary updates within 3 seconds
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function performSummarySync(guildId, userId, store, save) {
  if (!guildId || !userId) return;
  const key = `${guildId}:${userId}`;
  const userMeta = store.users?.[key];
  const controllerId = userMeta?.controllerChannelId;
  if (!controllerId) return;

  if (summaryLocks.has(key)) {
    return summaryLocks.get(key);
  }

  const task = (async () => {
    const payload = controllerSummaryPanel(guildId, userId, store);

    if (userMeta.summaryMessageId) {
      const isExpired =
        userMeta.summaryCreatedAt && Date.now() - userMeta.summaryCreatedAt >= SUMMARY_MAX_AGE_MS;

      if (isExpired) {
        const oldId = userMeta.summaryMessageId;
        userMeta.summaryMessageId = null;
        userMeta.summaryCreatedAt = null;
        DiscordRequest(`channels/${controllerId}/messages/${oldId}`, { method: 'DELETE' }).catch(() => {});
      } else {
        try {
          await DiscordRequest(`channels/${controllerId}/messages/${userMeta.summaryMessageId}`, {
            method: 'PATCH',
            body: payload,
          });
          if (!userMeta.summaryCreatedAt) {
            userMeta.summaryCreatedAt = Date.now();
            if (save) save();
          }
          summaryLastSyncAt.set(key, Date.now());
          return userMeta.summaryMessageId;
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
          const missing = err?.status === 404 || code === 10008 || msgText.includes('10008');

          if (isGlobal) {
            console.warn(`[Controller Summary] Skipped summary update for ${key} during global rate limit.`);
            return userMeta.summaryMessageId;
          }

          if (!missing && !hitEditLimit) {
            console.warn(`[Controller Summary] Failed to PATCH summary for ${key}:`, msgText);
            return userMeta.summaryMessageId;
          }

          if (hitEditLimit) {
            const oldId = userMeta.summaryMessageId;
            DiscordRequest(`channels/${controllerId}/messages/${oldId}`, { method: 'DELETE' }).catch(() => {});
          }
          userMeta.summaryMessageId = null;
          userMeta.summaryCreatedAt = null;
        }
      }
    }

    try {
      const created = await DiscordRequest(`channels/${controllerId}/messages`, {
        method: 'POST',
        body: payload,
      });
      userMeta.summaryMessageId = created.id;
      userMeta.summaryCreatedAt = Date.now();
      summaryLastSyncAt.set(key, Date.now());
      if (save) save();
      await DiscordRequest(`channels/${controllerId}/pins/${created.id}`, {
        method: 'PUT',
      }).catch(() => {});
      return created.id;
    } catch (err) {
      console.warn(`[Controller Summary] Failed to create summary for ${key}:`, err.message);
      return null;
    }
  })();

  summaryLocks.set(key, task);
  try {
    return await task;
  } finally {
    summaryLocks.delete(key);
  }
}

export async function syncControllerSummary(guildId, userId, store, save) {
  if (!guildId || !userId) return;
  const key = `${guildId}:${userId}`;
  const elapsed = Date.now() - (summaryLastSyncAt.get(key) || 0);

  if (elapsed >= SUMMARY_DEBOUNCE_MS && !summaryDebounceTimers.has(key)) {
    return performSummarySync(guildId, userId, store, save);
  }

  if (!summaryDebounceTimers.has(key)) {
    const waitMs = Math.max(500, SUMMARY_DEBOUNCE_MS - elapsed);
    const timer = setTimeout(() => {
      summaryDebounceTimers.delete(key);
      performSummarySync(guildId, userId, store, save).catch(() => {});
    }, waitMs);
    if (timer.unref) timer.unref();
    summaryDebounceTimers.set(key, timer);
  }
}

export async function ensureController(guildId, userIdOrUser, store, save) {
  const user = typeof userIdOrUser === 'string' ? { id: userIdOrUser, username: 'user' } : userIdOrUser;
  const key = `${guildId}:${user.id}`;

  if (controllerLocks.has(key)) {
    return controllerLocks.get(key);
  }

  const task = (async () => {
    const existing = store.users[key]?.controllerChannelId;
    if (existing) {
      try {
        await DiscordRequest(`channels/${existing}`);
        await syncControllerSummary(guildId, user.id, store, save);
        return existing;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }

    const configWithController = Object.entries(store.configs || {}).find(
      ([, c]) => c.userId === user.id && c.guildId === guildId && c.controllerChannelId
    );
    if (configWithController) {
      const recoveredId = configWithController[1].controllerChannelId;
      try {
        await DiscordRequest(`channels/${recoveredId}`);
        store.users[key] = { ...(store.users[key] || {}), controllerChannelId: recoveredId };
        save();
        await syncControllerSummary(guildId, user.id, store, save);
        return recoveredId;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }

    const expectedName = `controller-${slug(user.username)}`;
    try {
      const guildChannels = await DiscordRequest(`guilds/${guildId}/channels`);
      const match = guildChannels.find(
        (ch) =>
          ch.type === 0 &&
          ch.parent_id === process.env.CONTROLLER_CATEGORY_ID &&
          ch.name === expectedName &&
          Array.isArray(ch.permission_overwrites) &&
          ch.permission_overwrites.some((ow) => ow.id === user.id)
      );
      if (match) {
        store.users[key] = { ...(store.users[key] || {}), controllerChannelId: match.id };
        save();
        await syncControllerSummary(guildId, user.id, store, save);
        return match.id;
      }
    } catch (e) {
      console.warn('Could not scan guild channels for existing controller:', e.message);
    }

    const ch = await DiscordRequest(`guilds/${guildId}/channels`, {
      method: 'POST',
      body: {
        name: expectedName,
        type: 0,
        parent_id: process.env.CONTROLLER_CATEGORY_ID,
        topic: '🔒 Secured Command Center',
        permission_overwrites: privateOverwrites(guildId, user.id),
      },
    });
    store.users[key] = { ...(store.users[key] || {}), controllerChannelId: ch.id };
    save();
    await syncControllerSummary(guildId, user.id, store, save);
    return ch.id;
  })();

  controllerLocks.set(key, task);
  try {
    return await task;
  } finally {
    controllerLocks.delete(key);
  }
}

export async function repostCards(guildId, userId, controllerId, store, save) {
  await syncControllerSummary(guildId, userId, store, save);

  let restored = 0;
  const mine = Object.entries(store.configs || {}).filter(
    ([, c]) => c.userId === userId && c.guildId === guildId
  );

  for (const [id, c] of mine) {
    let ok = c.controllerChannelId === controllerId && c.cardMessageId;
    if (ok) {
      try {
        await DiscordRequest(`channels/${controllerId}/messages/${c.cardMessageId}`);
      } catch (e) {
        if (e.status === 404) ok = false;
        else throw e;
      }
    }
    if (!ok) {
      if (restored > 0) await sleep(1100);
      c.controllerChannelId = controllerId;
      try {
        const msg = await DiscordRequest(`channels/${controllerId}/messages`, {
          method: 'POST',
          body: cardPanel(id, c),
        });
        c.cardMessageId = msg.id;
        c.cardCreatedAt = Date.now();
        restored++;
      } catch (err) {
        console.error('Failed to restore card UI:', err.message);
      }
    }
  }
  if (restored) save();
  return restored;
}