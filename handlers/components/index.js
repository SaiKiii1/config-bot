// handlers/components/index.js
import { InteractionResponseType, InteractionResponseFlags } from 'discord-interactions';
import { COLOR, DEFAULT_STAGGER_SEC } from '../../config/constants.js';
import { ephemeral } from '../../ui/primitives.js';
import { credentialInputModal } from '../../ui/modals.js';
import { ensureController, syncControllerSummary } from '../../services/controller.js';
import {
  startStaggeredRollout,
  stopAllRunnersForUser,
  stopRunner,
} from '../../services/runner.js';
import { purgeExpiredUser } from '../../services/access-cleanup.js';
import { clearStaggeredTimer } from '../../services/staggered.js';
import { stopUserClient } from '../../client-manager.js';
import { handleStoreAction } from './store-actions.js';
import { handleSetupWizardAction } from './setup-wizard.js';
import { handleConfirmDeleteAll, handlePipelineAction } from './pipeline-actions.js';

export { handleModalSubmit } from './modals.js';

const SETUP_ACTIONS = new Set(['set', 'cancel', 'confirm']);
const PIPELINE_ACTIONS = new Set(['edit', 'toggle', 'refresh', 'test', 'delete', 'delete_yes']);

export async function handleComponent(
  req,
  res,
  store,
  saveStore,
  lookup,
  modal,
  setupPanel,
  cardPanelArg,
  validate,
  parseDelay,
  refreshCard,
  editOriginal
) {
  const { data, token } = req.body;
  const user = req.body.member?.user ?? req.body.user;
  const guildId = req.body.guild_id;

  store.settings ??= {};
  store.settings.trialDurationDays ??= 7;
  const trialDays = store.settings.trialDurationDays;

  const ctx = {
    data,
    user,
    guildId,
    token,
    store,
    saveStore,
    lookup,
    modal,
    setupPanel,
    refreshCard,
    editOriginal,
    trialDays,
  };

  if (data.custom_id === 'share:disable') {
    store.users ??= {};
    store.users[`${guildId}:${user.id}`] ??= {};
    store.users[`${guildId}:${user.id}`].shareable = false;
    saveStore(store);

    return res.send({
      type: InteractionResponseType.UPDATE_MESSAGE,
      data: {
        embeds: [{
          color: COLOR.red,
          title: '🔴 TEMPLATE SHARING DISABLED',
          description: 'Template sharing has been successfully **revoked**. Other operators can no longer mirror your controller pipelines.',
          timestamp: new Date().toISOString(),
        }],
        components: [],
      },
    });
  }

  const handledStore = await handleStoreAction(req, res, ctx);
  if (handledStore !== false) return;

  const [action, ...p] = data.custom_id.split(':');

  if (action === 'confirm_delete_all') {
    return handleConfirmDeleteAll(req, res, ctx);
  }

  const ADMIN_ID = process.env.ADMIN_ID;
  const access = store.access[user.id];
  const now = Date.now();

  if (user.id !== ADMIN_ID) {
    if (!access || (access.expiresAt !== 'permanent' && now > access.expiresAt)) {
      if (access) {
        purgeExpiredUser(
          user.id,
          access,
          guildId,
          store,
          saveStore,
          stopRunner,
          'All registered account tokens, active pipelines, and controller channels have been purged.',
          clearStaggeredTimer
        ).catch(() => {});
      }
      return ephemeral(
        res,
        '🔐 Clearance Required: Your security clearance has expired or been revoked. You cannot interact with these controls.'
      );
    }
  }

  // One-click onboarding from trial / store embed
  if (data.custom_id === 'onboard:setup') {
    if (!guildId) {
      return ephemeral(res, '⚠️ Please click **Launch Setup** inside your AutomateX server.');
    }

    const existingTokens = Object.keys(store.credentials[user.id] || {});
    if (existingTokens.length === 0) {
      ensureController(guildId, user, store, saveStore).catch(() => {});
      return res.send(credentialInputModal());
    }

    res.send({
      type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: InteractionResponseFlags.EPHEMERAL },
    });

    try {
      const controllerId = await ensureController(guildId, user, store, saveStore);
      await editOriginal(token, {
        content:
          `✅ **Workspace Ready!**\n` +
          `• **Token Vault:** Registered (\`${existingTokens[0]}\`)\n` +
          `• **Command Center:** <#${controllerId}>\n\n` +
          `👉 Run \`/add-config name:MyPipeline\` to provision your next automation pipeline.`,
      });
    } catch {
      await editOriginal(token, {
        content: '⚠️ Could not initialize your Command Center channel. Please verify bot channel permissions.',
      }).catch(() => {});
    }
    return true;
  }

  // Pinned Command Center Overview Quick-Action Controls
  if (action === 'ctrl') {
    if (!guildId) return ephemeral(res, '⚠️ Command Center controls can only be used inside the server.');
    const sub = p[0];

    if (sub === 'start_staggered') {
      const hasToken = Object.keys(store.credentials[user.id] || {}).length > 0;
      if (!hasToken) {
        return ephemeral(res, '🔐 **Authorization Blocked**: Register a session token via `/add-token register` first.');
      }

      const rolloutKey = `${guildId}:${user.id}`;
      const existing = store.staggered?.[rolloutKey];
      if (existing && existing.status === 'active') {
        const nextUnix = Math.floor((existing.nextRunAt || Date.now()) / 1000);
        return ephemeral(
          res,
          `⚠️ A staggered rollout is already active (**${existing.currentRound}/${existing.totalRounds}**, next wave <t:${nextUnix}:R>).`
        );
      }

      const paused = Object.entries(store.configs || {}).filter(
        ([, c]) => c.userId === user.id && c.guildId === guildId && !c.running
      );
      if (!paused.length) {
        return ephemeral(res, 'ℹ️ All of your pipelines are already running or you have no paused configs.');
      }

      const configIds = paused.map(([cfgId]) => cfgId);
      for (let i = configIds.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [configIds[i], configIds[j]] = [configIds[j], configIds[i]];
      }

      const delaySecs = store.users?.[rolloutKey]?.staggerDelaySec || DEFAULT_STAGGER_SEC;
      startStaggeredRollout({
        guildId,
        userId: user.id,
        configIds,
        delaySeconds: delaySecs,
        store,
        saveStore,
        refreshCardCallback: refreshCard,
      });

      return ephemeral(
        res,
        `🚀 **Staggered Rollout Started**: Launching **${configIds.length}** pipeline(s) in randomized waves every **${delaySecs}s**.`
      );
    }

    if (sub === 'stop_all') {
      const rolloutKey = `${guildId}:${user.id}`;
      const hadRollout = store.staggered?.[rolloutKey]?.status === 'active';
      const stopped = stopAllRunnersForUser(guildId, user.id, store, saveStore);
      await Promise.allSettled(stopped.map(([cfgId]) => refreshCard(cfgId)));
      syncControllerSummary(guildId, user.id, store, saveStore).catch(() => {});

      return ephemeral(
        res,
        stopped.length || hadRollout
          ? `⏸️ **Emergency Halt**: Stopped **${stopped.length}** running pipeline(s)${hadRollout ? ' and cancelled the active rollout' : ''}.`
          : 'ℹ️ No pipelines were running.'
      );
    }

    if (sub === 'pause_errors') {
      const errored = Object.entries(store.configs || {}).filter(
        ([, c]) => c.userId === user.id && c.guildId === guildId && c.running && Boolean(c.lastError)
      );
      if (!errored.length) {
        return ephemeral(res, '✅ None of your currently running pipelines have errors.');
      }

      for (const [cfgId, c] of errored) {
        stopRunner(cfgId);
        c.running = false;
        c.startedAt = null;
        refreshCard(cfgId).catch(() => {});
      }
      saveStore(store);
      syncControllerSummary(guildId, user.id, store, saveStore).catch(() => {});

      return ephemeral(res, `⚠️ Paused **${errored.length}** failing pipeline(s).`);
    }

    if (sub === 'refresh_all') {
      await syncControllerSummary(guildId, user.id, store, saveStore);
      return ephemeral(res, '🔄 Command Center overview refreshed.');
    }
  }

  if (action === 'cred' && p[0] === 'remove') {
    const label = p[1];
    if (store.credentials[user.id]?.[label]) {
      stopUserClient(user.id);
      delete store.credentials[user.id][label];
      saveStore(store);
      if (guildId) syncControllerSummary(guildId, user.id, store, saveStore).catch(() => {});
      return res.send({
        type: InteractionResponseType.UPDATE_MESSAGE,
        data: {
          content: `🗑️ **Vault Updated**: Credential profile **${label}** successfully purged.`,
          embeds: [],
          components: [],
        },
      });
    }
    return ephemeral(res, '⚠️ Credential profile not found.');
  }

  if (action === 'delete_no') {
    return res.send({
      type: InteractionResponseType.UPDATE_MESSAGE,
      data: { content: '✨ Action cancelled safely.', embeds: [], components: [] },
    });
  }

  if (SETUP_ACTIONS.has(action)) {
    return handleSetupWizardAction(req, res, action, p, ctx);
  }

  if (PIPELINE_ACTIONS.has(action)) {
    return handlePipelineAction(req, res, action, p, ctx);
  }
}