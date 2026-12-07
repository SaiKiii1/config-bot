// utils/discord.js
import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';

const API = 'https://discord.com/api/v10';
const PROXY_URL = process.env.BOT_PROXY_URL || process.env.RESIDENTIAL_PROXY_URL;
const proxyAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : null;

const BOT_MIN_GAP_MS = 250;
let directGlobalBlockedUntil = 0;
let proxyGlobalBlockedUntil = 0;
let botQueueTail = Promise.resolve();
let lastBotRequestAt = 0;

function getActiveBotBlockRemainingSec() {
  const now = Date.now();
  if (now < directGlobalBlockedUntil) {
    if (!proxyAgent) return Math.ceil((directGlobalBlockedUntil - now) / 1000);
    if (now < proxyGlobalBlockedUntil) return Math.ceil((proxyGlobalBlockedUntil - now) / 1000);
  }
  return 0;
}

function scheduleBotRequest(endpoint, fn) {
  const blockedSec = getActiveBotBlockRemainingSec();
  if (blockedSec > 0) {
    const err = new Error(`Discord global rate limit cooldown active (${blockedSec}s remaining).`);
    err.status = 429;
    err.code = 0;
    err.isGlobalRateLimit = true;
    err.retry_after = blockedSec;
    return Promise.reject(err);
  }

  // Do not delay slash-command webhook responses
  if (endpoint.startsWith('webhooks/')) {
    return fn(Boolean(proxyAgent && Date.now() < directGlobalBlockedUntil));
  }

  const run = async () => {
    const remainingSec = getActiveBotBlockRemainingSec();
    if (remainingSec > 0) {
      const err = new Error(`Discord global rate limit cooldown active (${remainingSec}s remaining).`);
      err.status = 429;
      err.code = 0;
      err.isGlobalRateLimit = true;
      err.retry_after = remainingSec;
      throw err;
    }

    const waitMs = Math.max(0, lastBotRequestAt + BOT_MIN_GAP_MS - Date.now());
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    lastBotRequestAt = Date.now();
    const useProxy = Boolean(proxyAgent && Date.now() < directGlobalBlockedUntil);
    return fn(useProxy);
  };

  const next = botQueueTail.then(run, run);
  botQueueTail = next.catch(() => {});
  return next;
}

export async function DiscordRequest(endpoint, { method = 'GET', body, token } = {}, retries = 3) {
  const isUserToken = token && !token.startsWith('Bot ');
  const authHeader = token ? token : `Bot ${process.env.DISCORD_TOKEN}`;

  const headers = {
    Authorization: authHeader,
    'Content-Type': 'application/json',
  };

  if (isUserToken) {
    headers['User-Agent'] =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9015 Chrome/120.0.6099.291 Electron/28.2.5 Safari/537.36';
    headers['X-Super-Properties'] = Buffer.from(
      JSON.stringify({
        os: 'Windows',
        browser: 'Discord Client',
        release_channel: 'stable',
        client_version: '1.0.9015',
        os_version: '10.0.19045',
        os_arch: 'x64',
        system_locale: 'en-US',
      })
    ).toString('base64');
    headers['Sec-Fetch-Dest'] = 'empty';
    headers['Sec-Fetch-Mode'] = 'cors';
    headers['Sec-Fetch-Site'] = 'same-origin';
  }

  const executeFetch = async (useProxy = isUserToken) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    const fetchOptions = {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      ...(useProxy && proxyAgent ? { agent: proxyAgent } : {}),
      signal: controller.signal,
    };

    try {
      const res = await fetch(`${API}/${endpoint}`, fetchOptions);
      clearTimeout(timeout);

      if (res.status === 429) {
        const data = await res.json().catch(() => ({}));
        const retryAfterHeader = Number(res.headers.get('retry-after') || 0);
        const isGlobalHeader = res.headers.get('x-ratelimit-global') === 'true';
        const msgLower = String(data?.message || '').toLowerCase();

        // Error 30046 = Maximum edits to messages older than 1 hour reached (never retry)
        if (data?.code === 30046 || msgLower.includes('older than 1 hour')) {
          const err = new Error(`Discord 429 ${method} ${endpoint}: ${JSON.stringify(data)}`);
          err.status = 429;
          err.code = 30046;
          throw err;
        }

        // Global rate limit block
        const isGlobal =
          isGlobalHeader ||
          data?.global === true ||
          data?.code === 0 ||
          msgLower.includes('global rate limit') ||
          msgLower.includes('blocked from accessing our api');

        if (isGlobal) {
          const blockSec = Math.max(Number(data?.retry_after || retryAfterHeader || 15), 15);
          if (!isUserToken) {
            if (!useProxy) {
              directGlobalBlockedUntil = Math.max(directGlobalBlockedUntil, Date.now() + Math.ceil(blockSec * 1000));
              if (proxyAgent && Date.now() >= proxyGlobalBlockedUntil) {
                console.warn(`[API Global Block] Render shared IP blocked (${blockSec}s). Failing over bot calls to proxy...`);
                return executeFetch(true);
              }
            } else {
              proxyGlobalBlockedUntil = Math.max(proxyGlobalBlockedUntil, Date.now() + Math.ceil(blockSec * 1000));
            }
          }
          console.error(`[API Global Block] ${endpoint} hit global rate limit. Pausing bot calls for ${blockSec}s.`);
          const err = new Error(`Discord 429 ${method} ${endpoint}: ${JSON.stringify(data)}`);
          err.status = 429;
          err.code = 0;
          err.isGlobalRateLimit = true;
          err.retry_after = blockSec;
          throw err;
        }

        if (retries > 0) {
          const retrySec = Math.max(Number(data?.retry_after || retryAfterHeader || 1), 1);
          const retryAfterMs = Math.ceil(retrySec * 1000);
          console.warn(`[API Rate Limit] ${endpoint} hit 429. Retrying in ${retryAfterMs}ms...`);
          await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
          return DiscordRequest(endpoint, { method, body, token }, retries - 1);
        }

        const err = new Error(`Discord 429 ${method} ${endpoint}: ${JSON.stringify(data)}`);
        err.status = 429;
        err.retry_after = data.retry_after || retryAfterHeader;
        throw err;
      }

      if (!res.ok) {
        const text = await res.text();
        const err = new Error(`Discord ${res.status} ${method} ${endpoint}: ${text}`);
        err.status = res.status;
        throw err;
      }
      return res.status === 204 ? null : res.json();
    } catch (err) {
      clearTimeout(timeout);
      throw err;
    }
  };

  return isUserToken ? executeFetch(true) : scheduleBotRequest(endpoint, executeFetch);
}

export const editOriginal = (token, body) =>
  DiscordRequest(`webhooks/${process.env.APP_ID}/${token}/messages/@original`, { method: 'PATCH', body });

export async function sendDM(userId, messageBody) {
  try {
    const ch = await DiscordRequest('users/@me/channels', { method: 'POST', body: { recipient_id: userId } });
    await DiscordRequest(`channels/${ch.id}/messages`, { method: 'POST', body: messageBody });
  } catch (err) {
    console.error(`Failed to send DM to ${userId}:`, err.message);
  }
}

export async function manageRole(guildId, userId, roleId, action = 'PUT') {
  if (!roleId) return;
  try {
    await DiscordRequest(`guilds/${guildId}/members/${userId}/roles/${roleId}`, { method: action });
  } catch (err) {
    console.error(`Failed to ${action} role ${roleId} for ${userId}:`, err.message);
  }
}

const VIEW_CHANNEL = 1n << 10n;
const SEND_MESSAGES = 1n << 11n;
const READ_HISTORY = 1n << 16n;

export function privateOverwrites(guildId, userId) {
  const overwrites = [
    { id: guildId, type: 0, allow: '0', deny: String(VIEW_CHANNEL) },
    { id: userId, type: 1, allow: String(VIEW_CHANNEL | READ_HISTORY | SEND_MESSAGES), deny: '0' },
    {
      id: process.env.APP_ID,
      type: 1,
      allow: String(VIEW_CHANNEL | SEND_MESSAGES | READ_HISTORY),
      deny: '0',
    },
  ];

  if (process.env.ADMIN_ID && process.env.ADMIN_ID !== userId) {
    overwrites.push({
      id: process.env.ADMIN_ID,
      type: 1,
      allow: String(VIEW_CHANNEL | READ_HISTORY | SEND_MESSAGES),
      deny: '0',
    });
  }

  return overwrites;
}