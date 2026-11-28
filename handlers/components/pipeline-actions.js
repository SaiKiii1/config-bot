// handlers/components/pipeline-actions.js
import { InteractionResponseType, InteractionResponseFlags } from 'discord-interactions';
import { row, btn, reply, ephemeral, notYours } from '../../ui/primitives.js';
import { cardPanel } from '../../ui/panels.js';
import { DiscordRequest } from '../../utils/discord.js';
import { decryptCredential } from '../../utils/crypto.js';
import { previewSpintax } from '../../utils/validators.js';
import { startRunner, stopRunner, cancelStaggeredRollout } from '../../services/runner.js';
import { syncControllerSummary } from '../../services/controller.js';
import { getUserClient } from '../../client-manager.js';

export async function handleConfirmDeleteAll(req, res, ctx) {
  const { user, guildId, token, store, saveStore } = ctx;
  await res.send({ type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE });

  cancelStaggeredRollout(guildId, user.id, store, saveStore);

  const mine = Object.entries(store.configs).filter(([, c]) => c.userId === user.id && c.guildId === guildId);
  let deletedCount = 0;
  const deletePromises = [];

  for (const [cfgId, cfg] of mine) {
    if (cfg.running) stopRunner(cfgId);
    if (cfg.controllerChannelId && cfg.cardMessageId) {
      deletePromises.push(
        DiscordRequest(`channels/${cfg.controllerChannelId}/messages/${cfg.cardMessageId}`, { method: 'DELETE' }).catch(() => {})
      );
    }
    delete store.configs[cfgId];
    deletedCount++;
  }

  if (deletedCount > 0) {
    saveStore(store);
    syncControllerSummary(guildId, user.id, store, saveStore).catch(() => {});
  }

  await Promise.allSettled(deletePromises);

  return DiscordRequest(`webhooks/${process.env.APP_ID}/${token}/messages/@original`, {
    method: 'PATCH',
    body: {
      content: `🗑️ **Workspace Cleared**: Successfully purged **${deletedCount}** configuration pipeline(s) and removed their controller cards.`,
      embeds: [],
      components: [],
    },
  });
}

export async function handlePipelineAction(req, res, action, p, ctx) {
  const { user, token, store, saveStore, refreshCard, editOriginal } = ctx;
  const cfgId = p[0];
  const cfg = store.configs[cfgId];
  if (!cfg || cfg.userId !== user.id) return notYours(res);

  if (action === 'edit') {
    const panel = cardPanel(cfgId, cfg);
    panel.components = [
      row(
        btn(`set:cfg:${cfgId}:name`, 'Rename', 2),
        btn(`set:cfg:${cfgId}:channelId`, 'Target ID', 2),
        btn(`set:cfg:${cfgId}:text`, 'Message Text', 2),
        btn(`set:cfg:${cfgId}:delay`, 'Timer', 2),
        btn(`refresh:${cfgId}`, '🔄 Cancel', 4)
      ),
    ];
    return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: panel });
  }

  if (action === 'toggle') {
    if (!cfg.running) {
      const userCreds = store.credentials[user.id];
      const firstKey = userCreds ? Object.keys(userCreds)[0] : null;
      const activeToken = firstKey ? decryptCredential(userCreds[firstKey].encrypted) : null;
      if (!activeToken) {
        return ephemeral(
          res,
          '🔒 **Authorization Blocked**: Register a session token via `/add-token register` before executing this pipeline.'
        );
      }
    }

    cfg.running = !cfg.running;
    cfg.lastError = null;
    cfg.startedAt = cfg.running ? Date.now() : null;
    saveStore(store);
    res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: cardPanel(cfgId, cfg) });
    syncControllerSummary(cfg.guildId, user.id, store, saveStore).catch(() => {});
    if (cfg.running) startRunner(cfgId, true, store, saveStore, refreshCard);
    else stopRunner(cfgId);
    return true;
  }

  if (action === 'refresh') {
    return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: cardPanel(cfgId, cfg) });
  }

  if (action === 'test') {
    if (cfg.running) {
      return ephemeral(
        res,
        '⚠️ **Test Blocked**: This pipeline is currently **running**. Pause it first before sending a test dispatch to prevent duplicate messages.'
      );
    }

    res.send({
      type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: InteractionResponseFlags.EPHEMERAL },
    });
    try {
      const userCreds = store.credentials[user.id];
      const firstKey = userCreds ? Object.keys(userCreds)[0] : null;
      const activeToken = firstKey ? decryptCredential(userCreds[firstKey].encrypted) : null;
      if (!activeToken) {
        await editOriginal(token, { content: '⚠️ Authentication missing. Register a token via `/add-token register`.' });
        return true;
      }

      const client = await getUserClient(user.id, activeToken);
      const channel = await client.channels.fetch(cfg.channelId);
      const resolvedText = previewSpintax(cfg.text);
      await channel.send({ content: resolvedText, allowed_mentions: { parse: [] } });

      await editOriginal(token, { content: `🧪 **Test Dispatch Successful**: Message transmitted to <#${cfg.channelId}>.` });
    } catch (err) {
      console.error('TEST ERROR:', err);
      await editOriginal(token, { content: `⚠️ **Dispatch Rejected**: ${err.message}` }).catch(() => {});
    }
    return true;
  }

  if (action === 'delete') {
    return reply(res, {
      content: `🗑️ **Confirm Deletion**: Permanently delete **${cfg.name}**?`,
      components: [row(btn(`delete_yes:${cfgId}`, 'Confirm Deletion', 4), btn('delete_no', 'Abort'))],
    });
  }

  if (action === 'delete_yes') {
    const targetGuild = cfg.guildId;
    stopRunner(cfgId);
    delete store.configs[cfgId];
    saveStore(store);
    syncControllerSummary(targetGuild, user.id, store, saveStore).catch(() => {});
    res.send({
      type: InteractionResponseType.UPDATE_MESSAGE,
      data: { content: `🗑️ Task **${cfg.name}** permanently purged.`, embeds: [], components: [] },
    });
    DiscordRequest(`channels/${cfg.controllerChannelId}/messages/${cfg.cardMessageId}`, { method: 'DELETE' }).catch(() => {});
    return true;
  }

  return false;
}