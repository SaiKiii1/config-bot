// client-manager.js
import { Client } from 'discord.js-selfbot-v13';
import { ProxyAgent } from 'undici';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { DiscordRequest } from './utils/discord.js';

const activeClients = new Map();
const loginLocks = new Map();
const BASE_PROXY_URL = process.env.RESIDENTIAL_PROXY_URL;
const LOGIN_TIMEOUT_MS = 20000;
let sweeperInterval = null;

function getUserProxy(userId) {
  if (!BASE_PROXY_URL) return undefined;
  try {
    const url = new URL(BASE_PROXY_URL);
    if (url.username && !url.username.includes('-session-')) {
      url.username = `${url.username}-session-${userId}`;
    }
    return url.toString();
  } catch (e) {
    console.error('Invalid Proxy URL configuration:', e.message);
    return BASE_PROXY_URL;
  }
}

function isTokenRejectedError(err) {
  const status = err?.status || err?.httpStatus;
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

function normalizeDiscordRestError(err) {
  const raw = String(err?.message || '');
  const jsonStart = raw.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart));
      if (parsed?.code && !err.code) err.code = parsed.code;
      if (parsed?.retry_after && !err.retry_after) err.retry_after = parsed.retry_after;
      if (parsed?.message) err.message = parsed.message;
    } catch {}
  }
  return err;
}

function createRestFallbackClient(userId, token) {
  const channelCache = new Map();

  const restCall = async (endpoint, options) => {
    try {
      return await DiscordRequest(endpoint, { ...options, token });
    } catch (err) {
      throw normalizeDiscordRestError(err);
    }
  };

  return {
    user: null,
    isReady: () => true,
    destroy: async () => {
      channelCache.clear();
    },
    channels: {
      cache: channelCache,
      fetch: async (channelId) => {
        const cached = channelCache.get(channelId);
        const info = cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000
          ? cached.data
          : await restCall(`channels/${channelId}`, { method: 'GET' });

        if (!info?.id) throw new Error('Target channel inaccessible.');
        channelCache.set(channelId, { data: info, fetchedAt: Date.now() });

        const mappedType = info.type === 5 ? 'GUILD_NEWS' : info.type === 0 ? 'GUILD_TEXT' : info.type;

        return {
          id: info.id,
          type: mappedType,
          guildId: info.guild_id || null,
          guild: info.guild_id ? { id: info.guild_id, name: null } : null,
          sendTyping: () => restCall(`channels/${channelId}/typing`, { method: 'POST' }),
          send: (payload) =>
            restCall(`channels/${channelId}/messages`, {
              method: 'POST',
              body: typeof payload === 'string' ? { content: payload } : payload,
            }),
        };
      },
    },
  };
}

async function createUserSession(userId, token) {
  const userProxy = getUserProxy(userId);

  const client = new Client({
    checkUpdate: false,
    presence: {
      status: 'invisible',
    },
    rest: {
      agent: userProxy ? new ProxyAgent(userProxy) : undefined,
    },
    ws: {
      agent: userProxy ? new HttpsProxyAgent(userProxy) : undefined,
    },
  });

  client.on('error', (err) => console.error(`[User ${userId}] WebSocket Error:`, err.message));

  let timeoutHandle;
  try {
    console.log(`[ClientManager] Connecting user ${userId} session...`);
    await Promise.race([
      client.login(token),
      new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error(`Gateway login timed out after ${LOGIN_TIMEOUT_MS}ms`));
        }, LOGIN_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timeoutHandle);

    try {
      await client.user?.setStatus('invisible');
    } catch {}

    console.log(`[ClientManager] User ${userId} gateway connected.`);
    activeClients.set(userId, { client, token, lastUsed: Date.now() });
    return client;
  } catch (err) {
    clearTimeout(timeoutHandle);
    try {
      await client.destroy();
    } catch {}
    activeClients.delete(userId);

    if (isTokenRejectedError(err)) {
      throw new Error(`Failed to login user token: ${err.message}`);
    }

    // If the residential proxy stalls WebSocket connections, use REST over the proxy directly
    console.warn(`[ClientManager] Gateway unavailable for user ${userId} (${err.message}); using REST proxy mode.`);
    const restClient = createRestFallbackClient(userId, token);
    activeClients.set(userId, { client: restClient, token, lastUsed: Date.now() });
    return restClient;
  }
}

export async function getUserClient(userId, token) {
  if (!token) throw new Error('Token was unavailable to the client.');

  const existingSession = activeClients.get(userId);

  if (existingSession) {
    if (existingSession.token !== token) {
      try {
        await existingSession.client.destroy();
      } catch {}
      activeClients.delete(userId);
    } else if (existingSession.client.isReady && existingSession.client.isReady()) {
      existingSession.lastUsed = Date.now();
      return existingSession.client;
    } else {
      try {
        await existingSession.client.destroy();
      } catch {}
      activeClients.delete(userId);
    }
  }

  if (loginLocks.has(userId)) {
    return loginLocks.get(userId);
  }

  const loginPromise = createUserSession(userId, token).finally(() => {
    loginLocks.delete(userId);
  });
  loginLocks.set(userId, loginPromise);
  return loginPromise;
}

export function stopUserClient(userId) {
  loginLocks.delete(userId);
  const session = activeClients.get(userId);
  if (session) {
    try {
      session.client.destroy();
    } catch {}
    activeClients.delete(userId);
  }
}

export function startIdleClientSweeper(store, idleMs = 15 * 60 * 1000) {
  if (sweeperInterval) return;
  sweeperInterval = setInterval(() => {
    const now = Date.now();
    for (const [userId, session] of activeClients.entries()) {
      const hasRunningConfig = Object.values(store.configs || {}).some(
        (c) => c.userId === userId && c.running
      );
      if (!hasRunningConfig && now - (session.lastUsed || 0) > idleMs) {
        stopUserClient(userId);
      }
    }
  }, 5 * 60 * 1000);
  if (sweeperInterval.unref) sweeperInterval.unref();
}