// handlers/components/setup-wizard.js
import { InteractionResponseType } from 'discord-interactions';
import { COLOR, MAX_PIPELINES_PER_CHANNEL, getMaxConfigs } from '../../config/constants.js';
import { ephemeral, notYours } from '../../ui/primitives.js';
import { cardPanel } from '../../ui/panels.js';
import { DiscordRequest } from '../../utils/discord.js';
import { ensureController, syncControllerSummary } from '../../services/controller.js';

export async function handleSetupWizardAction(req, res, action, p, ctx) {
  const { user, token, store, saveStore, lookup, modal, setupPanel, editOriginal } = ctx;

  if (action === 'set') {
    const [mode, id, field] = p;
    const target = lookup(mode, id);
    if (!target || target.userId !== user.id) return notYours(res);
    return res.send(modal(mode, id, field, target[field]));
  }

  if (action === 'cancel') {
    const [id] = p;
    const d = store.drafts[id];
    if (!d || d.userId !== user.id) return notYours(res);
    delete store.drafts[id];
    saveStore(store);
    res.send({
      type: InteractionResponseType.UPDATE_MESSAGE,
      data: {
        content: '',
        embeds: [{ color: COLOR.dark, title: '❌ Pipeline Aborted', description: 'Destroying setup channel in 5 seconds…' }],
        components: [],
      },
    });
    setTimeout(() => DiscordRequest(`channels/${id}`, { method: 'DELETE' }).catch(() => {}), 5000);
    return true;
  }

  if (action === 'confirm') {
    const [id] = p;
    const d = store.drafts[id];
    if (!d || d.userId !== user.id) return notYours(res);
    if (!(d.channelId && d.text && d.delay)) {
      return ephemeral(res, '⚠️ Incomplete telemetry: Fill all required parameters.');
    }

    const userConfigs = Object.values(store.configs || {}).filter(
      (c) => c.userId === user.id && c.guildId === d.guildId
    );
    const maxConfigs = getMaxConfigs(user.id, store);
    if (userConfigs.length >= maxConfigs) {
      return ephemeral(res, `⚠️ **Quota Exceeded**: You have reached your limit of **${maxConfigs}** configuration(s).`);
    }

    const sameChannelCount = userConfigs.filter((c) => c.channelId === d.channelId).length;
    if (sameChannelCount >= MAX_PIPELINES_PER_CHANNEL) {
      return ephemeral(
        res,
        `⚠️ **Channel Limit Reached**: You already have **${sameChannelCount}/${MAX_PIPELINES_PER_CHANNEL}** pipeline(s) targeting <#${d.channelId}>.`
      );
    }

    res.send({ type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE });
    try {
      const controllerId = await ensureController(
        d.guildId,
        { id: d.userId, username: d.username || user.username },
        store,
        saveStore
      );
      const cfg = {
        userId: d.userId,
        username: d.username || user.username,
        guildId: d.guildId,
        targetGuildId: d.targetGuildId || null,
        targetGuildName: d.targetGuildName || null,
        name: d.name,
        channelId: d.channelId,
        text: d.text,
        delay: d.delay,
        running: false,
        lastError: null,
        errorHistory: [],
        sent: 0,
        failed: 0,
        lastSentAt: null,
        startedAt: null,
        controllerChannelId: controllerId,
        cardMessageId: null,
        cardCreatedAt: Date.now(),
      };
      store.configs[id] = cfg;
      const msg = await DiscordRequest(`channels/${controllerId}/messages`, {
        method: 'POST',
        body: cardPanel(id, cfg),
      });
      cfg.cardMessageId = msg.id;
      delete store.drafts[id];
      saveStore(store);
      syncControllerSummary(d.guildId, d.userId, store, saveStore).catch(() => {});

      await editOriginal(token, {
        content: '',
        embeds: [{
          color: COLOR.green,
          title: `🚀 Task '${d.name}' Initialized!`,
          description: `Card registered in <#${controllerId}>.`,
        }],
        components: [],
      });
      setTimeout(() => DiscordRequest(`channels/${id}`, { method: 'DELETE' }).catch(() => {}), 5000);
    } catch (err) {
      console.error(`[Setup Confirm Fault] Pipeline ${id} (user ${d.userId}):`, err);
      delete store.configs[id];
      await editOriginal(token, {
        ...setupPanel(id, d),
        content: `⚠️ Initialization fault encountered: \`${String(err?.message || 'Unknown error').slice(0, 120)}\``,
      }).catch(() => {});
    }
    return true;
  }

  return false;
}