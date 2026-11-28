// services/runner.js
import { COLOR } from '../config/constants.js';
import { decryptCredential } from '../utils/crypto.js';
import { sendDM } from '../utils/discord.js';
import { getUserClient, stopUserClient } from '../client-manager.js';
import { syncControllerSummary } from './controller.js';
import { purgeExpiredUser, runCleanupExpiredAccess } from './access-cleanup.js';
import {
  startStaggeredRollout,
  cancelStaggeredRollout,
  recoverStaggeredRollouts,
  clearStaggeredTimer,
} from './staggered.js';

export { startStaggeredRollout, cancelStaggeredRollout, recoverStaggeredRollouts };

const timers = new Map();
const runnerGenerations = new Map();
const userNextDispatchAt = new Map();
const recentServerMuteAlerts = new Map();
const USER_DISPATCH_MIN_GAP_MS = 2000;

function recordPipelineError(cfg, reason) {
  if (!cfg) return;
  const cleanReason = String(reason || 'Unknown error').slice(0, 140);
  cfg.lastError = cleanReason;
  cfg.errorHistory = [
    { at: Date.now(), reason: cleanReason },
    ...(Array.isArray(cfg.errorHistory) ? cfg.errorHistory : []),
  ].slice(0, 3);
}

function resolveSpintax(text) {
  if (!text || typeof text !== 'string') return text;
  let resolved = text;
  const hasSpintax = /\{([^{}|]+(?:\|[^{}|]+)+)\}/;
  let passes = 0;
  while (hasSpintax.test(resolved) && passes < 10) {
    resolved = resolved.replace(/\{([^{}|]+(?:\|[^{}|]+)+)\}/g, (_, group) => {
      const choices = group.split('|');
      return choices[Math.floor(Math.random() * choices.length)];
    });
    passes++;
  }
  return resolved;
}

function isUnauthorizedError(err) {
  const status = err?.status || err?.httpStatus || err?.response?.status;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 401 ||
    msg.includes('401') ||
    msg.includes('unauthorized') ||
    msg.includes('token_invalid') ||
    msg.includes('incorrect login details') ||
    msg.includes('invalid token')
  );
}

function getServerMuteOrPermReason(err) {
  const status = err?.status || err?.httpStatus || err?.response?.status;
  const code = Number(err?.code || err?.rawError?.code || 0);
  const msg = String(err?.message || '');
  const lower = msg.toLowerCase();

  if (code === 10004 || msg.includes('Unknown Guild')) {
    return '🔒 Server Inaccessible (10004): Account is no longer in the target server.';
  }
  if (
    code === 50013 ||
    code === 50001 ||
    code === 20028 ||
    status === 403 ||
    lower.includes('missing permissions') ||
    lower.includes('missing access') ||
    lower.includes('cannot send messages') ||
    lower.includes('timed out') ||
    lower.includes('muted')
  ) {
    return '🔇 Muted / Unauthorized (403/50013): Account is muted, timed out, or lacks Send Messages permission in this server.';
  }
  return null;
}

function getSingleChannelFatalReason(err) {
  const code = Number(err?.code || err?.rawError?.code || 0);
  const msg = String(err?.message || '');

  if (code === 10003 || msg.includes('Unknown Channel')) {
    return '🔒 Channel Not Found (10003): Target channel was deleted or does not exist.';
  }
  if (msg === 'Target channel inaccessible.') {
    return '🔒 Channel Inaccessible: Target channel could not be accessed.';
  }
  return null;
}

export function stopRunner(id) {
  const handle = timers.get(id);
  if (handle) {
    clearTimeout(handle);
    timers.delete(id);
  }
  runnerGenerations.delete(id);
}

export function startRunner(id, immediate = true, store, saveStore, refreshCardCallback, initialDelaySeconds = null) {
  stopRunner(id);
  const c = store.configs[id];
  if (!c) return;

  const gen = (runnerGenerations.get(id) || 0) + 1;
  runnerGenerations.set(id, gen);

  const isStale = () => runnerGenerations.get(id) !== gen;

  const scheduleNext = (baseDelaySeconds, addJitter = true) => {
    if (isStale()) return;
    const currentConfig = store.configs[id];
    if (!currentConfig || !currentConfig.running) return stopRunner(id);

    // Positive-only jitter (+4s to +8s)
    const jitterSeconds = addJitter ? Math.floor(Math.random() * 5) + 4 : 0;
    const delayMs = Math.max(0, baseDelaySeconds + jitterSeconds) * 1000;
    timers.set(id, setTimeout(tick, delayMs));
  };

  const tick = async () => {
    if (isStale()) return;
    const currentConfig = store.configs[id];
    if (!currentConfig || !currentConfig.running) return stopRunner(id);

    const ADMIN_ID = process.env.ADMIN_ID;
    const access = store.access[currentConfig.userId];
    const now = Date.now();

    if (currentConfig.userId !== ADMIN_ID) {
      if (access && access.expiresAt !== 'permanent' && now > access.expiresAt) {
        userNextDispatchAt.delete(currentConfig.userId);
        await purgeExpiredUser(
          currentConfig.userId,
          access,
          currentConfig.guildId,
          store,
          saveStore,
          stopRunner,
          'All your account token data, posting configurations, and controller channels have been cleared from the database.',
          clearStaggeredTimer
        );
        return;
      } else if (!access) {
        currentConfig.running = false;
        currentConfig.startedAt = null;
        recordPipelineError(currentConfig, '⚠️ Access Denied: Security clearance not found.');
        saveStore(store);
        syncControllerSummary(currentConfig.guildId, currentConfig.userId, store, saveStore).catch(() => {});
        if (refreshCardCallback) refreshCardCallback(id, { force: true }).catch(() => {});
        return stopRunner(id);
      }
    }

    const userCreds = store.credentials[currentConfig.userId];
    const firstKey = userCreds ? Object.keys(userCreds)[0] : null;
    const activeToken = firstKey ? decryptCredential(userCreds[firstKey].encrypted) : null;

    if (!activeToken) {
      currentConfig.running = false;
      currentConfig.startedAt = null;
      recordPipelineError(
        currentConfig,
        'Authentication Failure: No valid session token found. Execute `/add-token register` to re-authenticate.'
      );
      saveStore(store);
      syncControllerSummary(currentConfig.guildId, currentConfig.userId, store, saveStore).catch(() => {});
      if (refreshCardCallback) refreshCardCallback(id, { force: true }).catch(() => {});
      return stopRunner(id);
    }

    let activeClient = null;
    let resolvedTargetGuildId = currentConfig.targetGuildId || null;
    let resolvedTargetGuildName = currentConfig.targetGuildName || null;

    try {
      const client = await getUserClient(currentConfig.userId, activeToken);
      if (isStale()) return;
      activeClient = client;

      const channel = await client.channels.fetch(currentConfig.channelId);
      if (isStale()) return;
      if (!channel) throw new Error('Target channel inaccessible.');

      resolvedTargetGuildId = channel.guildId || channel.guild?.id || resolvedTargetGuildId;
      resolvedTargetGuildName = channel.guild?.name || resolvedTargetGuildName;

      if (resolvedTargetGuildId && currentConfig.targetGuildId !== resolvedTargetGuildId) {
        currentConfig.targetGuildId = resolvedTargetGuildId;
      }
      if (resolvedTargetGuildName && currentConfig.targetGuildName !== resolvedTargetGuildName) {
        currentConfig.targetGuildName = resolvedTargetGuildName;
      }

      // Pre-flight check: detect Discord server timeout or missing send permissions immediately
      const disabledUntil = Number(channel.guild?.members?.me?.communicationDisabledUntilTimestamp || 0);
      if (disabledUntil > Date.now()) {
        const err = new Error('Account is currently timed out in this server.');
        err.status = 403;
        err.code = 50013;
        throw err;
      }

      try {
        if (client.user && typeof channel.permissionsFor === 'function') {
          const perms = channel.permissionsFor(client.user);
          if (perms && (!perms.has('VIEW_CHANNEL') || !perms.has('SEND_MESSAGES'))) {
            const err = new Error('Missing Permissions: Account is muted or lacks Send Messages permission.');
            err.status = 403;
            err.code = 50013;
            throw err;
          }
        }
      } catch (permCheckErr) {
        if (permCheckErr?.status === 403) throw permCheckErr;
      }

      // Enforce minimum 2s spacing between dispatches on the same user token
      const userId = currentConfig.userId;
      const nowMs = Date.now();
      const earliestDispatch = userNextDispatchAt.get(userId) || 0;
      const waitMs = Math.max(0, earliestDispatch - nowMs);
      userNextDispatchAt.set(userId, nowMs + waitMs + USER_DISPATCH_MIN_GAP_MS);
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        if (isStale() || !store.configs[id] || !store.configs[id].running) return stopRunner(id);
      }

      const outboundText = resolveSpintax(currentConfig.text);

      await channel.sendTyping().catch(() => {});
      const typingDuration = Math.min(Math.max(outboundText.length * 150, 1500), 6000);
      await new Promise((resolve) => setTimeout(resolve, typingDuration));

      if (isStale() || !store.configs[id] || !store.configs[id].running) return stopRunner(id);

      await channel.send({ content: outboundText, allowed_mentions: { parse: [] } });

      currentConfig.sent = (currentConfig.sent ?? 0) + 1;
      currentConfig.lastSentAt = Date.now();
      currentConfig.lastError = null;

      saveStore(store);
      if (refreshCardCallback) {
        refreshCardCallback(id, { force: false }).catch(() => {});
      }

      scheduleNext(currentConfig.delay, true);
    } catch (err) {
      if (isStale()) return;
      const errStatus = err.status || err.httpStatus || err.response?.status;
      const errCode = Number(err?.code || err?.rawError?.code || 0);

      // 1. Isolate 401 Unauthorized: halt all pipelines for this user & destroy client
      if (isUnauthorizedError(err)) {
        const targetUserId = currentConfig.userId;
        console.error(`[Auth] Pipeline ${id} (user ${targetUserId}) hit 401 Unauthorized. Halting pipelines for re-auth.`);

        stopUserClient(targetUserId);
        userNextDispatchAt.delete(targetUserId);

        for (const [rKey, rSched] of Object.entries(store.staggered || {})) {
          if (rSched?.userId === targetUserId) {
            clearStaggeredTimer(rKey);
            delete store.staggered[rKey];
          }
        }

        const haltedIds = [];
        for (const [cfgId, cfg] of Object.entries(store.configs)) {
          if (cfg.userId === targetUserId && (cfg.running || cfgId === id)) {
            stopRunner(cfgId);
            cfg.running = false;
            cfg.startedAt = null;
            recordPipelineError(
              cfg,
              '🔒 Session Expired (401): Token rejected by Discord. Run `/add-token remove` then `/add-token register`.'
            );
            haltedIds.push(cfgId);
          }
        }

        saveStore(store);
        syncControllerSummary(currentConfig.guildId, targetUserId, store, saveStore).catch(() => {});
        for (const cfgId of haltedIds) {
          if (refreshCardCallback) refreshCardCallback(cfgId, { force: true }).catch(() => {});
        }

        await sendDM(targetUserId, {
          embeds: [{
            color: COLOR.red,
            title: '🔒 SESSION TOKEN EXPIRED (401 UNAUTHORIZED)',
            description:
              `Discord rejected the authentication token linked to your pipelines (**${haltedIds.length}** pipeline(s) paused automatically).\n` +
              `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
              `**How to Fix:**\n` +
              `1. Run \`/add-token remove\` to clear the expired session token.\n` +
              `2. Run \`/add-token register\` with a fresh token.\n` +
              `3. Restart your pipelines from your Command Center or \`/start-staggered\`.`,
            timestamp: new Date().toISOString(),
          }],
        }).catch(() => {});

        return;
      }

      // 2. Server-wide Mute / Timeout / Unauthorized / Unknown Guild
      const serverMuteReason = getServerMuteOrPermReason(err);
      if (serverMuteReason) {
        const targetUserId = currentConfig.userId;
        const serverLabel = resolvedTargetGuildName
          ? `**${resolvedTargetGuildName}** (\`${resolvedTargetGuildId}\`)`
          : resolvedTargetGuildId
            ? `Server \`${resolvedTargetGuildId}\``
            : 'Target Server';
        const shortServerName = resolvedTargetGuildName || (resolvedTargetGuildId ? `Server ${resolvedTargetGuildId}` : 'Target Server');

        console.warn(
          `[Server Mute/Auth Guard] Pipeline ${id} (user ${targetUserId}) blocked in ${shortServerName}. Cascading pause to all sibling configs on this server.`
        );

        const pausedIds = [];
        for (const [cfgId, cfg] of Object.entries(store.configs)) {
          if (cfg.userId !== targetUserId) continue;

          if (!cfg.targetGuildId && activeClient) {
            const cachedCh = activeClient.channels?.cache?.get(cfg.channelId);
            if (cachedCh?.guildId) {
              cfg.targetGuildId = cachedCh.guildId;
              if (cachedCh.guild?.name) cfg.targetGuildName = cachedCh.guild.name;
            }
          }

          const sameServer =
            cfgId === id || (resolvedTargetGuildId && cfg.targetGuildId === resolvedTargetGuildId);

          if (sameServer && (cfg.running || cfgId === id)) {
            stopRunner(cfgId);
            cfg.running = false;
            cfg.startedAt = null;
            if (cfgId === id) {
              cfg.failed = (cfg.failed ?? 0) + 1;
              recordPipelineError(cfg, serverMuteReason);
            } else {
              recordPipelineError(
                cfg,
                `🔇 Auto-Paused (Muted/Unauthorized in ${shortServerName}): Triggered by \`${currentConfig.name}\`.`
              );
            }
            pausedIds.push(cfgId);
          }
        }

        // Also purge any pending staggered rollout items targeting the same muted server
        for (const [rKey, rSched] of Object.entries(store.staggered || {})) {
          if (rSched?.userId !== targetUserId || rSched.status !== 'active') continue;
          if (!resolvedTargetGuildId || !Array.isArray(rSched.pendingConfigIds)) continue;

          const keptPending = [];
          for (const pendingId of rSched.pendingConfigIds) {
            const pendingCfg = store.configs[pendingId];
            if (!pendingCfg) continue;

            if (!pendingCfg.targetGuildId && activeClient) {
              const cachedCh = activeClient.channels?.cache?.get(pendingCfg.channelId);
              if (cachedCh?.guildId) {
                pendingCfg.targetGuildId = cachedCh.guildId;
                if (cachedCh.guild?.name) pendingCfg.targetGuildName = cachedCh.guild.name;
              }
            }

            if (pendingCfg.targetGuildId === resolvedTargetGuildId) {
              recordPipelineError(
                pendingCfg,
                `🔇 Auto-Paused (Muted/Unauthorized in ${shortServerName}): Triggered by \`${currentConfig.name}\`.`
              );
              if (!pausedIds.includes(pendingId)) pausedIds.push(pendingId);
            } else {
              keptPending.push(pendingId);
            }
          }

          if (keptPending.length === 0) {
            clearStaggeredTimer(rKey);
            delete store.staggered[rKey];
          } else {
            rSched.pendingConfigIds = keptPending;
          }
        }

        saveStore(store);
        syncControllerSummary(currentConfig.guildId, targetUserId, store, saveStore).catch(() => {});

        for (const cfgId of pausedIds) {
          if (refreshCardCallback) refreshCardCallback(cfgId, { force: true }).catch(() => {});
        }

        const alertKey = `${targetUserId}:${resolvedTargetGuildId || id}`;
        const lastAlertAt = recentServerMuteAlerts.get(alertKey) || 0;
        if (Date.now() - lastAlertAt > 15000) {
          recentServerMuteAlerts.set(alertKey, Date.now());
          const extraPaused = Math.max(0, pausedIds.length - 1);

          await sendDM(targetUserId, {
            embeds: [{
              color: COLOR.red,
              title: '🔇 SERVER MUTE / PERMISSION BLOCK — ALL SERVER PIPELINES PAUSED',
              description:
                `Your pipeline **\`${currentConfig.name}\`** targeting <#${currentConfig.channelId}> in ${serverLabel} was blocked from sending messages.\n` +
                `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                `**Reason:** ${serverMuteReason}\n` +
                `**Action Taken:** Immediately paused **${pausedIds.length}** pipeline(s) on this server` +
                (extraPaused > 0 ? ` (**${extraPaused}** remaining sibling pipeline(s) halted proactively)` : '') +
                ` to protect your account from repeated failed dispatches.\n` +
                `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
                `*Wait until your mute/timeout expires or your server permissions are restored, then restart your pipelines.*`,
              timestamp: new Date().toISOString(),
            }],
          }).catch(() => {});
        }

        return;
      }

      // 3. Single-channel fatal error (e.g., 10003 deleted channel)
      const singleFatalReason = getSingleChannelFatalReason(err);
      if (singleFatalReason) {
        console.warn(`[Pipeline ${id}] Auto-paused due to deleted/inaccessible channel: ${singleFatalReason}`);
        stopRunner(id);
        currentConfig.running = false;
        currentConfig.startedAt = null;
        currentConfig.failed = (currentConfig.failed ?? 0) + 1;
        recordPipelineError(currentConfig, singleFatalReason);
        saveStore(store);
        syncControllerSummary(currentConfig.guildId, currentConfig.userId, store, saveStore).catch(() => {});

        if (refreshCardCallback) refreshCardCallback(id, { force: true }).catch(() => {});

        await sendDM(currentConfig.userId, {
          embeds: [{
            color: COLOR.red,
            title: '🛑 PIPELINE AUTO-PAUSED (TARGET CHANNEL ERROR)',
            description:
              `Your pipeline **\`${currentConfig.name}\`** targeting <#${currentConfig.channelId}> was **automatically paused**.\n` +
              `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
              `**Reason:** ${singleFatalReason}\n` +
              `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
              `*Update the Channel ID on your controller card before restarting this pipeline.*`,
            timestamp: new Date().toISOString(),
          }],
        }).catch(() => {});

        return;
      }

      // 4. Exact retry_after backoff on 429 rate limits / slowmode
      if (errStatus === 429 || errCode === 20016) {
        const retryAfter = Number(err?.retry_after || err?.rawError?.retry_after || 0);
        const backoffSec =
          retryAfter > 0
            ? Math.max(currentConfig.delay, Math.ceil(retryAfter) + 2)
            : currentConfig.delay * 2;
        console.warn(`Pipeline ${id}: Rate limited (429). Applying ${backoffSec}s backoff...`);
        scheduleNext(backoffSec, true);
        return;
      }

      // 5. Transient network timeouts
      const isNetworkTimeout =
        !errStatus &&
        (err.code === 'ETIMEDOUT' ||
          err.code === 'ENOTFOUND' ||
          err.code === 'ECONNRESET' ||
          err.message?.includes('fetch failed'));
      if (isNetworkTimeout) {
        console.warn(`Pipeline ${id}: Transient network delay skipped dispatch (${err.message})`);
        scheduleNext(currentConfig.delay, true);
        return;
      }

      // 6. Other recoverable dispatch errors
      console.error(`Pipeline ${id} dispatch error:`, err.message);

      const isCooldownOrSlowmode =
        err.message?.toLowerCase().includes('slowmode') ||
        err.message?.toLowerCase().includes('cooldown') ||
        err.message?.toLowerCase().includes('wait');

      const reasonTitle = isCooldownOrSlowmode
        ? '⏳ Channel Cooldown / Slowmode Active'
        : `Dispatch Failed: ${err.message}`;

      currentConfig.failed = (currentConfig.failed ?? 0) + 1;
      recordPipelineError(currentConfig, reasonTitle);
      saveStore(store);
      syncControllerSummary(currentConfig.guildId, currentConfig.userId, store, saveStore).catch(() => {});

      if (refreshCardCallback) refreshCardCallback(id, { force: false }).catch(() => {});

      await sendDM(currentConfig.userId, {
        embeds: [{
          color: COLOR.red,
          title: isCooldownOrSlowmode ? '⚠️ COOLDOWN DISPATCH WARNING' : '⚠️ AUTOMATEX DISPATCH NOTIFICATION',
          description:
            `Your pipeline **\`${currentConfig.name}\`** attempted to send a message to <#${currentConfig.channelId}> before the channel cooldown duration reset.\n` +
            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
            `**Reason:** \`${err.message}\`\n` +
            `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
            `*Note:* Your pipeline is **still running** and will retry automatically once the cooldown clears.`,
          timestamp: new Date().toISOString(),
        }],
      }).catch(() => {});

      scheduleNext(currentConfig.delay, true);
    }
  };

  if (initialDelaySeconds !== null) {
    scheduleNext(initialDelaySeconds, false);
  } else if (immediate) {
    tick();
  } else {
    scheduleNext(c.delay, true);
  }
}

export function stopAllRunnersForUser(guildId, userId, store, saveStore) {
  cancelStaggeredRollout(guildId, userId, store, saveStore);
  userNextDispatchAt.delete(userId);
  const mine = Object.entries(store.configs).filter(
    ([, c]) => c.userId === userId && c.guildId === guildId && c.running
  );
  for (const [id, c] of mine) {
    stopRunner(id);
    c.running = false;
    c.startedAt = null;
  }
  if (mine.length) saveStore(store);
  return mine;
}

export const cleanupExpiredAccess = (store, saveStore) =>
  runCleanupExpiredAccess(store, saveStore, stopRunner, clearStaggeredTimer);