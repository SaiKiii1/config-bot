// handlers/components/modals.js
import { InteractionResponseType, InteractionResponseFlags } from 'discord-interactions';
import { MAX_PIPELINES_PER_CHANNEL } from '../../config/constants.js';
import { ephemeral, notYours } from '../../ui/primitives.js';
import { cardPanel } from '../../ui/panels.js';
import { editOriginal } from '../../utils/discord.js';
import { encryptCredential, redactToken } from '../../utils/crypto.js';
import { startRunner } from '../../services/runner.js';
import { ensureController, syncControllerSummary } from '../../services/controller.js';
import { stopUserClient } from '../../client-manager.js';

export async function handleModalSubmit(req, res, store, saveStore, lookup, validate, parseDelay, refreshCard, setupPanel) {
  const { data, token } = req.body;
  const user = req.body.member?.user ?? req.body.user;
  const guildId = req.body.guild_id;

  const ADMIN_ID = process.env.ADMIN_ID;
  const access = store.access[user.id];
  const now = Date.now();

  if (user.id !== ADMIN_ID) {
    if (!access || (access.expiresAt !== 'permanent' && now > access.expiresAt)) {
      return ephemeral(res, '🔒 Clearance Required: Your security clearance has expired or been revoked.');
    }
  }

  if (data.custom_id === 'modal:add-token:save') {
    if (Object.keys(store.credentials[user.id] || {}).length >= 1) {
      return ephemeral(res, '⚠️ Limit exceeded: You can only register 1 token profile at a time.');
    }
    const values = Object.fromEntries(data.components.flatMap((r) => r.components).map((c) => [c.custom_id, c.value ?? '']));
    const label = (values.label_name || 'default').trim();
    const rawToken = (values.token_value || '').trim().replace(/^["']+|["']+$/g, '');
    if (!rawToken) return ephemeral(res, '⚠️ Credential payload cannot be blank.');

    res.send({
      type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: InteractionResponseFlags.EPHEMERAL },
    });

    stopUserClient(user.id);
    store.credentials[user.id] = {
      [label]: { encrypted: encryptCredential(rawToken), redacted: redactToken(rawToken), createdAt: Date.now() },
    };
    saveStore(store);

    let controllerNote = '';
    if (guildId) {
      try {
        const controllerId = await ensureController(guildId, user, store, saveStore);
        controllerNote = `\n📋 **Command Center Ready:** <#${controllerId}>\n👉 Run \`/add-config name:MyPipeline\` next to create your first post!`;
      } catch {}
    }

    return editOriginal(token, {
      content: `✅ **Credential Secured (1/1 Limit Reached)**: Profile **${label}** encrypted at rest.${controllerNote}`,
    }).catch(() => {});
  }

  const [, mode, id, field] = data.custom_id.split(':');
  const target = lookup(mode, id);
  if (!target || target.userId !== user.id) return notYours(res);

  const values = Object.fromEntries(data.components.flatMap((r) => r.components).map((c) => [c.custom_id, c.value ?? '']));
  const result =
    field === 'delay'
      ? parseDelay(values)
      : await validate(field, (values.value ?? '').trim(), target.guildId, user.id, store);
  if (result.error) return ephemeral(res, `⚠️ ${result.error}`);

  if (field === 'channelId') {
    const existingOnChannel = Object.entries(store.configs || {}).filter(
      ([cfgId, c]) =>
        c.userId === user.id &&
        c.guildId === target.guildId &&
        c.channelId === result.value &&
        !(mode === 'cfg' && cfgId === id)
    ).length;

    if (existingOnChannel >= MAX_PIPELINES_PER_CHANNEL) {
      return ephemeral(
        res,
        `⚠️ **Channel Limit Reached**: You already have **${existingOnChannel}/${MAX_PIPELINES_PER_CHANNEL}** pipeline(s) targeting <#${result.value}>.`
      );
    }
  }

  target[field] = result.value;
  if (field === 'channelId') {
    target.targetGuildId = result.targetGuildId || null;
    target.targetGuildName = result.targetGuildName || null;
  }
  saveStore(store);

  if (mode === 'draft') {
    return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: setupPanel(id, target) });
  }
  if (field === 'delay' && target.running) startRunner(id, false, store, saveStore, refreshCard);
  if (field === 'channelId') {
    target.lastError = null;
    syncControllerSummary(target.guildId, user.id, store, saveStore).catch(() => {});
  }
  return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: cardPanel(id, target) });
}