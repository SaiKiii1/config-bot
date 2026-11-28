// handlers/commands/diagnostics.js
import { COLOR } from '../../config/constants.js';
import { reply, ephemeral, notice, fmtDelay, unix, clip } from '../../ui/primitives.js';
import { helpEmbed, adminHelpEmbed } from '../../ui/panels.js';
import { DiscordRequest } from '../../utils/discord.js';
import { previewSpintax } from '../../utils/validators.js';
import { syncControllerSummary } from '../../services/controller.js';

export function handleHelp(res, ctx) {
  return reply(res, { embeds: [helpEmbed(ctx.trialDays)] });
}

export function handleAdminHelp(req, res, ctx) {
  if (ctx.user.id !== ctx.ADMIN_ID) {
    return ephemeral(res, '🔑 Access Denied: Administrator privileges required.');
  }
  return reply(res, { embeds: [adminHelpEmbed(ctx.trialDays)] });
}

export function handleInspectConfig(req, res, ctx) {
  const { user, guildId, options, mineOf } = ctx;
  const query = options.find((o) => o.name === 'source')?.value?.trim();
  if (!query) {
    return ephemeral(res, '⚠️ Please provide a Config ID or exact Config Name.');
  }

  const matched = mineOf(guildId, user.id).find(
    ([cfgId, c]) =>
      cfgId === query ||
      cfgId.startsWith(query) ||
      c.name.toLowerCase() === query.toLowerCase()
  );

  if (!matched) {
    return notice(
      res,
      COLOR.amber,
      '🔍 Configuration Not Found',
      `Could not find any pipeline matching \`${query}\`. Check the 6-character ID on your card or run \`/list-configs\`.`
    );
  }

  const [cfgId, c] = matched;
  const sent = c.sent ?? 0;
  const failed = c.failed ?? 0;
  const totalAttempts = sent + failed;
  const successRate = totalAttempts > 0 ? `${((sent / totalAttempts) * 100).toFixed(1)}%` : 'N/A';

  const statusText = c.running
    ? `🟢 **Running** (Started ${c.startedAt ? `<t:${unix(c.startedAt)}:R>` : 'recently'})`
    : '🔴 **Paused**';

  const serverInfo = c.targetGuildName
    ? `${c.targetGuildName} (\`${c.targetGuildId}\`)`
    : c.targetGuildId
      ? `Server \`${c.targetGuildId}\``
      : 'Not resolved yet';

  const history = Array.isArray(c.errorHistory) ? c.errorHistory : [];
  let errorSection = '✅ No recent dispatch errors recorded.';
  if (history.length > 0) {
    errorSection = history
      .slice(0, 3)
      .map((entry) => `• <t:${unix(entry.at)}:R> — ${entry.reason}`)
      .join('\n');
  } else if (c.lastError) {
    errorSection = `• Current alert — ${c.lastError}`;
  }

  const sampleOutput = previewSpintax(c.text || '');
  const lineCount = c.text ? c.text.split('\n').length : 0;

  return reply(res, {
    embeds: [{
      color: c.lastError ? COLOR.amber : c.running ? COLOR.green : COLOR.blurple,
      title: `🔍 Pipeline Inspector — ${c.name}`,
      description: `**Config ID:** \`${cfgId}\` (Card ID: \`${cfgId.slice(0, 6)}\`)\n**State:** ${statusText}`,
      fields: [
        { name: '📍 Target Channel', value: `<#${c.channelId}>`, inline: true },
        { name: '🌐 Target Server', value: serverInfo, inline: true },
        { name: '⏱️ Cadence', value: `Every ${fmtDelay(c.delay)} (+4–8s jitter)`, inline: true },
        { name: '📨 Delivery Metrics', value: `Sent: **${sent}** · Failed: **${failed}** · Rate: **${successRate}**`, inline: true },
        { name: '🕒 Last Dispatch', value: c.lastSentAt ? `<t:${unix(c.lastSentAt)}:R>` : 'Never', inline: true },
        { name: '📝 Template Size', value: `${lineCount} line(s) · ${(c.text || '').length} chars`, inline: true },
        { name: '⚠️ Recent Error History (Last 3)', value: clip(errorSection, 1000), inline: false },
        { name: '🎲 Live Spintax Sample', value: `> ${clip(sampleOutput, 400)}`, inline: false },
      ],
      footer: { text: 'AutomateX Telemetry Inspector • Read-Only Diagnostics' },
      timestamp: new Date().toISOString(),
    }],
  });
}

export async function handleDiagnose(req, res, ctx) {
  const { user, guildId, store, mineOf, ADMIN_ID } = ctx;
  const mine = mineOf(guildId, user.id);
  const credEntries = Object.entries(store.credentials[user.id] || {});
  const hasToken = credEntries.length > 0;
  const tokenProfile = hasToken
    ? `${credEntries[0][0]} (\`${credEntries[0][1].redacted}\`)`
    : '❌ None registered';

  const access = store.access[user.id];
  let clearanceText = '❌ No active clearance';
  if (user.id === ADMIN_ID) {
    clearanceText = '🛡️ Administrator (Unlimited)';
  } else if (access) {
    clearanceText =
      access.expiresAt === 'permanent'
        ? `🟢 ${access.durationLabel} (Never expires)`
        : `🟢 ${access.durationLabel} (Expires <t:${Math.floor(access.expiresAt / 1000)}:R>)`;
  }

  const ctrlId = store.users?.[`${guildId}:${user.id}`]?.controllerChannelId;
  let ctrlStatus = '⚠️ Not initialized (Run `/controller`)';
  if (ctrlId) {
    try {
      await DiscordRequest(`channels/${ctrlId}`);
      ctrlStatus = `✅ Active (<#${ctrlId}>)`;
    } catch {
      ctrlStatus = '❌ Missing / Deleted in Discord (Run `/controller` to rebuild)';
    }
  }

  const runningConfigs = mine.filter(([, c]) => c.running);
  const errorConfigs = mine.filter(([, c]) => Boolean(c.lastError));
  const activeRollout = store.staggered?.[`${guildId}:${user.id}`];

  const fields = [
    { name: '🔐 Credential Vault', value: tokenProfile, inline: false },
    { name: '🛡️ Security Clearance', value: clearanceText, inline: true },
    { name: '📂 Command Center', value: ctrlStatus, inline: true },
    {
      name: '📊 Pipeline Summary',
      value: `Total: **${mine.length}** · Running: **${runningConfigs.length}** · Paused: **${mine.length - runningConfigs.length}** · With Errors: **${errorConfigs.length}**`,
      inline: false,
    },
  ];

  if (activeRollout && activeRollout.status === 'active') {
    const nextUnix = Math.floor((activeRollout.nextRunAt || Date.now()) / 1000);
    fields.push({
      name: '🚀 Staggered Rollout Status',
      value: `Active (**${activeRollout.currentRound}/${activeRollout.totalRounds}** launched, next <t:${nextUnix}:R>)`,
      inline: false,
    });
  }

  if (errorConfigs.length > 0) {
    const errorList = errorConfigs
      .slice(0, 6)
      .map(([cfgId, c]) => `• **${c.name}** (\`${cfgId}\`) — ${String(c.lastError).slice(0, 85)}`)
      .join('\n');
    const extra = errorConfigs.length > 6 ? `\n*...and ${errorConfigs.length - 6} more. Check your controller cards.*` : '';
    fields.push({
      name: '⚠️ Pipelines Reporting Errors',
      value: `${errorList}${extra}`,
      inline: false,
    });
  }

  return reply(res, {
    embeds: [{
      color: errorConfigs.length > 0 || !hasToken ? COLOR.amber : COLOR.green,
      title: '🩺 AutomateX System Diagnostics',
      description: hasToken
        ? 'Diagnostic snapshot of your session, controller channel, and pipeline health:'
        : '⚠️ **Action Needed:** Register a token with `/add-token register` before starting pipelines.',
      fields,
      footer: { text: 'AutomateX Diagnostics • Read-Only Check' },
      timestamp: new Date().toISOString(),
    }],
  });
}

export function handleStatus(req, res, ctx) {
  const { user, guildId, store, mineOf, ADMIN_ID } = ctx;
  const mine = mineOf(guildId, user.id);
  const hasToken = Boolean(Object.keys(store.credentials[user.id] || {}).length);
  const clearance = store.access[user.id] || (user.id === ADMIN_ID ? { durationLabel: 'Admin Overwrite' } : null);
  const runningCount = mine.filter(([, c]) => c.running).length;
  const rollout = store.staggered?.[`${guildId}:${user.id}`];

  const fields = [
    { name: '🔒 Credential Vault', value: hasToken ? '✅ Provisioned' : '❌ Unregistered', inline: true },
    { name: '🛡️ Clearance', value: clearance ? clearance.durationLabel : '❌ Revoked', inline: true },
    { name: '⚡ Active Runners', value: `${runningCount}/${mine.length}`, inline: true },
  ];

  if (rollout && rollout.status === 'active') {
    const nextUnix = Math.floor((rollout.nextRunAt || Date.now()) / 1000);
    const gapSec = Math.round((rollout.delayMs || 20000) / 1000);
    fields.push({
      name: '🚀 Active Staggered Rollout',
      value: `Launched **${rollout.currentRound}/${rollout.totalRounds}** pipeline(s) · Next launch <t:${nextUnix}:R> *(every ${gapSec}s)*`,
      inline: false,
    });
  }

  return reply(res, {
    embeds: [{
      color: COLOR.green,
      title: '🟢 System Telemetry & Status',
      fields,
    }],
  });
}

export async function handleController(req, res, ctx) {
  const { user, guildId, token, store, saveStore, ensureController, repostCards, editOriginal } = ctx;
  res.send({
    type: 5, // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
    data: { flags: 64 },
  });
  try {
    const controllerId = await ensureController(guildId, user, store, saveStore);
    const restored = await repostCards(guildId, user.id, controllerId);
    await syncControllerSummary(guildId, user.id, store, saveStore);
    await editOriginal(token, {
      content:
        `📂 **Command Center Established**: <#${controllerId}>` +
        (restored ? `\n🔧 *Restored ${restored} missing telemetry card(s).*` : ''),
    });
  } catch {
    await editOriginal(token, {
      content: '⚠️ **Initialization Error**: Unable to open controller channel. Verify role permissions.',
    }).catch(() => {});
  }
}