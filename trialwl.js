'use strict';

// trialwl.js — Trial and Waitlist Timer for the TUFC Member Hub.
//
//   Waitlist Timer     : someone who wants to join the club (kind "wl")
//   Admin Trial Timer  : someone on trial for an admin role   (kind "trial")
//
// Timers are saved on the Railway volume (trial_wl_timers.json), so they survive restarts.
// A checker runs every 30 seconds; when a timer ends, TUFCBOT posts a Yes/No confirmation for
// the admins. The answer updates the perm sheet. Waitlist timers are mirrored to the
// "WAITLIST TIMER" tab in the same Google Sheet.

const fs = require('fs');
const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder,
    ModalBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder,
} = require('discord.js');
const { statePath } = require('./storage');
const sheets = require('./googlesheets');

// ───────────── Settings ─────────────
// Reset reasons AND "trial ended" confirmations are posted here.
const LOG_CHANNEL_ID = '1362660256987086929';
// Tagged when a timer is reset (the bot detects whether this ID is a role or a person).
const RESET_TAG_ID = '1544920737754906726';
// Tagged when a timer ends and an admin has to confirm Yes / No.
const END_TAG_ID = '1362655882558574742';

// Admin roles offered in the Admin Trial dropdown.
// NOTE: your list had 1362657226971676814 twice. Put the fifth role's ID here when you have it.
const ADMIN_ROLE_IDS = [
    '1362655882558574742',
    '1362657032745779230',
    '1362670817565212683',
    '1362657226971676814',
];
// Role used for a confirmed WL member, and for an admin trial that is declined.
const MEMBER_ROLE_ID = '1362657797090705539';
// A WL member who is declined is removed from the perm sheet only if the sheet shows this role.
const WAITLIST_ROLE_ID = '1362658862980927600';

const DURATIONS = [
    { key: '1d', label: '1 Day', ms: 1 * 24 * 60 * 60 * 1000 },
    { key: '3d', label: '3 Days', ms: 3 * 24 * 60 * 60 * 1000 },
    { key: '7d', label: '7 Days', ms: 7 * 24 * 60 * 60 * 1000 },
];
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
// Custom durations an admin can type in. Minutes go up to 365 days' worth.
const CUSTOM_UNITS = {
    days: { ms: DAY_MS, max: 365, one: 'Day', many: 'Days', title: 'Custom days', field: 'Number of days' },
    minutes: { ms: MINUTE_MS, max: 365 * 24 * 60, one: 'Minute', many: 'Minutes', title: 'Custom minutes', field: 'Number of minutes' },
};
const customLabel = (unit, n) => `${n} ${n === 1 ? CUSTOM_UNITS[unit].one : CUSTOM_UNITS[unit].many}`;
const KINDS = {
    wl: { label: 'Waitlist Timer', short: 'Waitlist', emoji: '⏳' },
    trial: { label: 'Admin Trial Timer', short: 'Admin Trial', emoji: '🛡️' },
};

const STATE_FILE = 'trial_wl_timers.json';
const CHECK_INTERVAL_MS = 30 * 1000;
const RETRY_AFTER_MS = 5 * 60 * 1000;
const DRAFT_TTL_MS = 10 * 60 * 1000;

// ───────────── State ─────────────
let db = { timers: [] };

function load() {
    try {
        const data = JSON.parse(fs.readFileSync(statePath(STATE_FILE), 'utf8'));
        db.timers = Array.isArray(data.timers) ? data.timers : [];
    } catch (_) {
        db.timers = [];
    }
    // A restart in the middle of a confirmation puts the timer back to "waiting for an admin".
    for (const t of db.timers) if (t.status === 'deciding') t.status = 'pending';
}
function save() {
    try {
        fs.writeFileSync(statePath(STATE_FILE), JSON.stringify(db, null, 2));
    } catch (error) {
        console.error('[TRIAL/WL] Failed to save state:', error);
    }
}
load();

const norm = value => String(value || '').normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
const findTimer = (kind, ign) => db.timers.find(t => t.kind === kind && norm(t.ign) === norm(ign));
const ts = (ms, style = 'F') => `<t:${Math.floor(ms / 1000)}:${style}>`;

// A mention for an ID that may be a role or a person, plus the matching allowedMentions.
async function mentionFor(guild, id) {
    const role = guild?.roles.cache.get(id) || (guild ? await guild.roles.fetch(id).catch(() => null) : null);
    if (role) return { text: `<@&${id}>`, allowedMentions: { roles: [id] } };
    return { text: `<@${id}>`, allowedMentions: { users: [id] } };
}

async function roleNameOf(guild, id) {
    const role = guild.roles.cache.get(id) || await guild.roles.fetch(id).catch(() => null);
    return role ? role.name : null;
}

// ───────────── Drafts (IGN is typed first, then the dropdowns) ─────────────
const drafts = new Map();
function cleanupDrafts() {
    const cutoff = Date.now() - DRAFT_TTL_MS;
    for (const [id, draft] of drafts) if (draft.createdAt < cutoff) drafts.delete(id);
}
const newDraftId = userId => `${userId}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// ───────────── Sheet helpers ─────────────
async function findSheetMember(ign) {
    const rows = await sheets.getMembers();
    const headers = rows[0] || [];
    const ignIndex = headers.findIndex(h => norm(h) === 'ign');
    const roleIndex = headers.findIndex(h => ['role', 'tag', 'club role'].includes(norm(h)));
    if (ignIndex === -1) throw new Error('IGN column could not be found.');
    const row = rows.slice(1).find(r => norm(r[ignIndex]) === norm(ign));
    return row ? { role: roleIndex >= 0 ? String(row[roleIndex] || '') : '' } : null;
}

async function setSheetRole(ign, roleName) {
    const existing = await findSheetMember(ign);
    if (existing) {
        await sheets.updateMemberRole(ign, roleName);
        return `📄 Perm sheet: **${ign}** role set to **${roleName}**.`;
    }
    await sheets.addMemberWithRole(ign, roleName);
    return `📄 Perm sheet: **${ign}** added as **${roleName}**.`;
}

// The Waitlist Timer tab only lists people whose timer is still running.
// Once a timer ends or is deleted, the person's row is removed.
async function removeFromWaitlistSheet(t) {
    if (t.kind !== 'wl') return null;
    try {
        await sheets.deleteWaitlistRow(t.ign);
        return null;
    } catch (error) {
        console.error('[TRIAL/WL] Waitlist sheet cleanup failed:', error.message);
        return '⚠️ I could not remove them from the **Waitlist Timer** sheet.';
    }
}

async function mirrorWaitlist(t) {
    if (t.kind !== 'wl') return null;
    try {
        await sheets.upsertWaitlistRow({
            ign: t.ign,
            duration: t.durationLabel,
            startAt: t.startAt,
            endAt: t.endAt,
            status: 'ACTIVE',
            resets: t.resetCount || 0,
            lastReason: t.lastReset ? t.lastReset.reason : '',
            addedBy: t.createdByTag || '',
        });
        return null;
    } catch (error) {
        console.error('[TRIAL/WL] Waitlist sheet update failed:', error.message);
        return '⚠️ The timer is saved, but the **Waitlist Timer** sheet could not be updated.';
    }
}

// ───────────── Menu ─────────────
function menuPayload() {
    const embed = new EmbedBuilder()
        .setTitle('⏳ Trial and Waitlist Timer')
        .setDescription([
            '**Waitlist Timer** — someone who wants to join the club.',
            '**Admin Trial Timer** — someone on trial for an admin role.',
            '',
            'When a timer ends, TUFCBOT asks the admins to confirm **Yes / No** and updates the perm sheet.',
            '**Reset** restarts a timer. **Delete** cancels it completely (no notification afterwards).',
        ].join('\n'));

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('tufc_tw_start:wl').setLabel('Start Waitlist Timer').setEmoji('⏳').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId('tufc_tw_reset:wl').setLabel('Reset Waitlist Timer').setEmoji('🔄').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId('tufc_tw_delete:wl').setLabel('Delete Waitlist Timer').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
            ),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('tufc_tw_start:trial').setLabel('Start Admin Trial').setEmoji('🛡️').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId('tufc_tw_reset:trial').setLabel('Reset Admin Trial').setEmoji('🔄').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId('tufc_tw_delete:trial').setLabel('Delete Admin Trial').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
            ),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('tufc_tw_lookup').setLabel('Lookup WL and Admin Trial').setEmoji('🔎').setStyle(ButtonStyle.Primary),
            ),
        ],
    };
}

function lookupEmbed() {
    const line = t => {
        const state = t.status === 'active'
            ? `ends ${ts(t.endAt, 'R')} (${ts(t.endAt, 'f')})`
            : '⌛ ended — waiting for an admin to confirm';
        const role = t.kind === 'trial' && t.roleId ? ` · <@&${t.roleId}>` : '';
        const resets = t.resetCount ? ` · reset ×${t.resetCount}` : '';
        const by = t.createdBy ? ` · by <@${t.createdBy}>` : '';
        return `• **${t.ign}**${role} — ${state}${resets}${by}`;
    };
    const section = kind => {
        const list = db.timers.filter(t => t.kind === kind).sort((a, b) => a.endAt - b.endAt);
        if (!list.length) return 'None right now.';
        let text = '';
        let shown = 0;
        for (const t of list) {
            const next = `${line(t)}\n`;
            if (text.length + next.length > 950) break;
            text += next;
            shown++;
        }
        if (shown < list.length) text += `…and ${list.length - shown} more.`;
        return text.trim();
    };
    return new EmbedBuilder()
        .setTitle('🔎 Waitlist and Admin Trial timers')
        .addFields(
            { name: `${KINDS.wl.emoji} Waitlist (${db.timers.filter(t => t.kind === 'wl').length})`, value: section('wl') },
            { name: `${KINDS.trial.emoji} Admin Trial (${db.timers.filter(t => t.kind === 'trial').length})`, value: section('trial') },
        );
}

// The dropdown, with "Custom days" and "Custom minutes" buttons underneath it.
function durationRows(draftId) {
    return [
        new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId(`tufc_tw_dur:${draftId}`)
                .setPlaceholder('Select duration')
                .addOptions(DURATIONS.map(d => ({ label: d.label, value: d.key }))),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`tufc_tw_custom:days:${draftId}`).setLabel('Custom days').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`tufc_tw_custom:minutes:${draftId}`).setLabel('Custom minutes').setEmoji('⏲️').setStyle(ButtonStyle.Secondary),
        ),
    ];
}

async function roleSelect(guild, draftId) {
    const options = [];
    for (const id of ADMIN_ROLE_IDS) {
        const name = await roleNameOf(guild, id);
        options.push({ label: (name || `Unknown role (${id})`).slice(0, 100), value: id });
    }
    return new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId(`tufc_tw_role:${draftId}`)
            .setPlaceholder('Select admin role')
            .addOptions(options),
    );
}

// ───────────── Creating a timer ─────────────
async function createTimer(interaction, draft, duration, roleId) {
    const now = Date.now();
    const timer = {
        id: `${draft.kind}-${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        kind: draft.kind,
        ign: draft.ign,
        roleId: draft.kind === 'trial' ? roleId : null,
        durationMs: duration.ms,
        durationLabel: duration.label,
        startAt: now,
        endAt: now + duration.ms,
        createdBy: interaction.user.id,
        createdByTag: interaction.user.tag,
        status: 'active',
        resetCount: 0,
        lastReset: null,
    };
    db.timers.push(timer);
    save();
    const warning = await mirrorWaitlist(timer);

    // Everyone can see when a timer starts and who started it. Nobody is pinged.
    let posted = true;
    try {
        const channel = await interaction.client.channels.fetch(LOG_CHANNEL_ID);
        const trialLine = timer.kind === 'trial' ? `\n🛡️ **Role on trial:** <@&${timer.roleId}>` : '';
        await channel.send({
            content: [
                `${KINDS[timer.kind].emoji} **${KINDS[timer.kind].label} started** for **${timer.ign}**${trialLine}`,
                `👤 **Created by:** <@${timer.createdBy}>`,
                `⏱️ **Duration:** ${timer.durationLabel}`,
                `🕒 **Started:** ${ts(timer.startAt)} · **Ends:** ${ts(timer.endAt)} (${ts(timer.endAt, 'R')})`,
            ].join('\n'),
            allowedMentions: { parse: [] },
        });
    } catch (error) {
        posted = false;
        console.error('[TRIAL/WL] Could not post the timer start:', error);
    }

    const roleLine = timer.kind === 'trial' ? `\n🛡️ Role on trial: <@&${timer.roleId}>` : '';
    return [
        `✅ **${KINDS[timer.kind].label}** started for **${timer.ign}**.${roleLine}`,
        `⏱️ **${timer.durationLabel}** — ends ${ts(timer.endAt)} (${ts(timer.endAt, 'R')}).`,
        posted ? `📢 Posted in <#${LOG_CHANNEL_ID}>.` : `⚠️ The timer is running, but I could not post it in <#${LOG_CHANNEL_ID}>. Check my permissions there.`,
        warning,
    ].filter(Boolean).join('\n');
}

// ───────────── Resetting a timer ─────────────
async function resetTimer(interaction, kind, ign, reason) {
    const timer = findTimer(kind, ign);
    if (!timer || timer.status === 'deciding') {
        return `❌ There is no ${KINDS[kind].label.toLowerCase()} running for **${ign}**. Use **Lookup** to check the exact name.`;
    }

    const now = Date.now();
    timer.startAt = now;
    timer.endAt = now + timer.durationMs;
    timer.status = 'active';
    timer.retryAt = 0;
    timer.messageId = null;
    timer.resetCount = (timer.resetCount || 0) + 1;
    timer.lastReset = { reason, by: interaction.user.id, at: new Date(now).toISOString() };
    save();
    const warning = await mirrorWaitlist(timer);

    // Everyone sees why the timer was reset.
    let posted = true;
    try {
        const channel = await interaction.client.channels.fetch(LOG_CHANNEL_ID);
        const tag = await mentionFor(channel.guild, RESET_TAG_ID);
        const roleLine = timer.kind === 'trial' && timer.roleId ? `\n🛡️ **Role on trial:** <@&${timer.roleId}>` : '';
        await channel.send({
            content: [
                `${tag.text} 🔄 **${KINDS[kind].label} reset** for **${timer.ign}**${roleLine}`,
                timer.createdBy ? `👤 **Created by:** <@${timer.createdBy}>` : null,
                `🔁 **Reset by:** <@${interaction.user.id}>`,
                `📝 **Reason:** ${reason}`,
                `⏱️ **New end:** ${ts(timer.endAt)} (${ts(timer.endAt, 'R')})`,
            ].filter(Boolean).join('\n'),
            allowedMentions: tag.allowedMentions,
        });
    } catch (error) {
        posted = false;
        console.error('[TRIAL/WL] Could not post reset reason:', error);
    }

    return [
        `🔄 **${timer.ign}** timer reset to **${timer.durationLabel}** — ends ${ts(timer.endAt)} (${ts(timer.endAt, 'R')}).`,
        posted ? `📝 Reason posted in <#${LOG_CHANNEL_ID}>.` : `⚠️ The timer was reset, but I could not post the reason in <#${LOG_CHANNEL_ID}>. Check my permissions there.`,
        warning,
    ].filter(Boolean).join('\n');
}

// ───────────── Deleting a timer (cancels it completely) ─────────────
async function deleteTimer(interaction, kind, ign, reason) {
    const timer = findTimer(kind, ign);
    if (!timer) {
        return `❌ There is no ${KINDS[kind].label.toLowerCase()} running for **${ign}**. Use **Lookup** to check the exact name.`;
    }
    if (timer.status === 'deciding') {
        return `⚠️ **${timer.ign}** is being confirmed by an admin right now. Try again in a moment.`;
    }

    db.timers = db.timers.filter(t => t !== timer);
    save();
    const warning = await removeFromWaitlistSheet(timer);

    let posted = true;
    try {
        const channel = await interaction.client.channels.fetch(LOG_CHANNEL_ID);
        const tag = await mentionFor(channel.guild, RESET_TAG_ID);
        const roleLine = timer.kind === 'trial' && timer.roleId ? `\n🛡️ **Role on trial:** <@&${timer.roleId}>` : '';
        await channel.send({
            content: [
                `${tag.text} 🗑️ **${KINDS[kind].label} deleted** for **${timer.ign}**${roleLine}`,
                timer.createdBy ? `👤 **Created by:** <@${timer.createdBy}>` : null,
                `🧹 **Deleted by:** <@${interaction.user.id}>`,
                `📝 **Reason:** ${reason}`,
            ].filter(Boolean).join('\n'),
            allowedMentions: tag.allowedMentions,
        });

        // If the timer had already ended, switch off its old Yes / No buttons.
        if (timer.messageId) {
            const old = await channel.messages.fetch(timer.messageId).catch(() => null);
            if (old) await old.edit({ components: [] }).catch(() => {});
        }
    } catch (error) {
        posted = false;
        console.error('[TRIAL/WL] Could not post the deletion:', error);
    }

    return [
        `🗑️ **${timer.ign}** ${KINDS[kind].label.toLowerCase()} deleted. No notification will be sent for it.`,
        posted ? `📝 Reason posted in <#${LOG_CHANNEL_ID}>.` : `⚠️ It was deleted, but I could not post the reason in <#${LOG_CHANNEL_ID}>. Check my permissions there.`,
        warning,
    ].filter(Boolean).join('\n');
}

// ───────────── Timer ended → ask the admins ─────────────
async function notifyExpired(client, timer) {
    const channel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
    if (!channel || typeof channel.send !== 'function') throw new Error(`Cannot access channel ${LOG_CHANNEL_ID}`);

    const tag = await mentionFor(channel.guild, END_TAG_ID);
    const roleLine = timer.kind === 'trial' && timer.roleId ? `\n🛡️ **Role on trial:** <@&${timer.roleId}>` : '';
    const question = timer.kind === 'trial'
        ? 'Confirm this admin trial? **Yes** puts them in the perm sheet with the trial role. **No** sets them as a regular member.'
        : 'Confirm this waitlist member? **Yes** adds them to the perm sheet. **No** removes them from the perm sheet if they are listed as waitlist.';

    const sent = await channel.send({
        content: [
            `${tag.text} ⏰ **${KINDS[timer.kind].short} ended** for **${timer.ign}**${roleLine}`,
            timer.createdBy ? `👤 **Created by:** <@${timer.createdBy}>` : null,
            `🕒 Started ${ts(timer.startAt)} · ended ${ts(timer.endAt)}`,
            question,
        ].filter(Boolean).join('\n'),
        allowedMentions: tag.allowedMentions,
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`tufc_tw_decide:${timer.id}:yes`).setLabel('Yes').setEmoji('✅').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`tufc_tw_decide:${timer.id}:no`).setLabel('No').setEmoji('❌').setStyle(ButtonStyle.Danger),
        )],
    });
    timer.messageId = sent.id;
    save();
}

let checking = false;
async function checkExpired(client) {
    if (checking) return;
    checking = true;
    try {
        const now = Date.now();
        const due = db.timers.filter(t => t.status === 'active' && t.endAt <= now && (t.retryAt || 0) <= now);
        for (const timer of due) {
            timer.status = 'pending'; // set before any await so it can never be announced twice
            save();
            try {
                await notifyExpired(client, timer);
                await removeFromWaitlistSheet(timer); // ended, so no longer an active waitlister
            } catch (error) {
                console.error(`[TRIAL/WL] Could not announce the end of ${timer.ign}'s timer:`, error);
                timer.status = 'active';
                timer.retryAt = Date.now() + RETRY_AFTER_MS;
                save();
            }
        }
    } finally {
        checking = false;
    }
}

let monitorStarted = false;
function startTrialWlMonitor(client) {
    if (monitorStarted) return;
    monitorStarted = true;
    const tick = () => checkExpired(client).catch(error => console.error('[TRIAL/WL] Check failed:', error));
    // Tidy up: waitlisters whose timer already ended should not be on the sheet.
    for (const t of db.timers.filter(x => x.kind === 'wl' && x.status !== 'active')) void removeFromWaitlistSheet(t);
    tick();
    const interval = setInterval(tick, CHECK_INTERVAL_MS);
    if (interval.unref) interval.unref();
    console.log(`⏳ Trial and Waitlist timers ready (${db.timers.length} saved).`);
}

// ───────────── Yes / No decision ─────────────
async function applyDecision(guild, timer, yes) {
    const memberRole = await roleNameOf(guild, MEMBER_ROLE_ID);
    if (!memberRole) throw new Error('I could not find the member role in Discord.');

    if (timer.kind === 'trial') {
        const target = yes ? await roleNameOf(guild, timer.roleId) : memberRole;
        if (!target) throw new Error('I could not find the trial role in Discord.');
        return setSheetRole(timer.ign, target);
    }

    // Waitlist
    if (yes) return setSheetRole(timer.ign, memberRole);

    const waitlistRole = await roleNameOf(guild, WAITLIST_ROLE_ID);
    const existing = await findSheetMember(timer.ign);
    if (!existing) return `ℹ️ **${timer.ign}** is not in the perm sheet, so nothing was changed.`;
    if (waitlistRole && norm(existing.role) === norm(waitlistRole)) {
        await sheets.deleteMember(timer.ign);
        return `🗑️ Perm sheet: row for **${timer.ign}** deleted (they were listed as **${existing.role}**).`;
    }
    return `ℹ️ **${timer.ign}** is in the perm sheet as **${existing.role || 'no role'}**, so the row was left alone.`;
}

async function decide(interaction, timerId, answer) {
    const timer = db.timers.find(t => t.id === timerId);
    if (!timer || timer.status !== 'pending') {
        await interaction.reply({ flags: 64, content: '⚠️ This was already confirmed, or the timer has been reset since.' });
        return;
    }
    const yes = answer === 'yes';
    timer.status = 'deciding'; // lock before any await so two admins cannot both confirm
    save();
    await interaction.deferUpdate();

    let summary;
    try {
        summary = await applyDecision(interaction.guild, timer, yes);
    } catch (error) {
        console.error('[TRIAL/WL] Decision failed:', error);
        timer.status = 'pending';
        save();
        await interaction.followUp({ flags: 64, content: `❌ The perm sheet update failed (${error.message}). Nothing was finalised, so you can press Yes or No again.` });
        return;
    }

    db.timers = db.timers.filter(t => t !== timer);
    save();

    const sheetWarning = await removeFromWaitlistSheet(timer);
    if (sheetWarning) summary += `\n${sheetWarning}`;

    await interaction.editReply({
        content: `${interaction.message.content}\n\n${yes ? '✅ **Confirmed: YES**' : '❌ **Confirmed: NO**'} by <@${interaction.user.id}>\n${summary}`,
        components: [],
        allowedMentions: { parse: [] },
    });
}

// ───────────── Interaction handlers (return true when handled) ─────────────
const modalField = (id, label, placeholder, style = TextInputStyle.Short, max = 100) =>
    new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setPlaceholder(placeholder).setMaxLength(max).setRequired(true));

async function handleButton(interaction, isAuthorized) {
    const id = interaction.customId;
    if (id !== 'tufc_hub_trialwl' && !id.startsWith('tufc_tw_')) return false;

    if (!(await isAuthorized(interaction))) {
        await interaction.reply({ flags: 64, content: '❌ Only authorized TUFC management roles can use Trial and Waitlist timers.' });
        return true;
    }

    if (id === 'tufc_hub_trialwl') { await interaction.reply({ flags: 64, ...menuPayload() }); return true; }

    const [head, arg, arg2] = id.split(':');
    if (head === 'tufc_tw_lookup') { await interaction.reply({ flags: 64, embeds: [lookupEmbed()] }); return true; }

    if (head === 'tufc_tw_decide') { await decide(interaction, arg, arg2); return true; }

    if (head === 'tufc_tw_custom') {
        const unit = CUSTOM_UNITS[arg];
        if (!unit) return true;
        cleanupDrafts();
        const draft = drafts.get(arg2);
        if (!draft) { await interaction.update({ content: '❌ This setup expired. Please start again from the hub.', components: [] }); return true; }
        if (draft.userId !== interaction.user.id) { await interaction.reply({ flags: 64, content: '❌ Only the person who started this can answer it.' }); return true; }
        await interaction.showModal(new ModalBuilder()
            .setCustomId(`tufc_modal_tw_custom:${arg}:${arg2}`)
            .setTitle(unit.title)
            .addComponents(modalField('amount', unit.field, `Whole number, 1 to ${unit.max}`, TextInputStyle.Short, String(unit.max).length)));
        return true;
    }

    if (!KINDS[arg]) return true;
    if (head === 'tufc_tw_start') {
        await interaction.showModal(new ModalBuilder()
            .setCustomId(`tufc_modal_tw_start:${arg}`)
            .setTitle(`Start ${KINDS[arg].label}`)
            .addComponents(modalField('ign', 'In-Game Name', 'Enter the In-Game Name')));
        return true;
    }
    if (head === 'tufc_tw_delete') {
        await interaction.showModal(new ModalBuilder()
            .setCustomId(`tufc_modal_tw_delete:${arg}`)
            .setTitle(`Delete ${KINDS[arg].label}`)
            .addComponents(
                modalField('ign', 'In-Game Name', 'Exactly as entered on the timer'),
                modalField('reason', 'Reason for deleting', 'Everyone will see this', TextInputStyle.Paragraph, 500),
            ));
        return true;
    }
    if (head === 'tufc_tw_reset') {
        await interaction.showModal(new ModalBuilder()
            .setCustomId(`tufc_modal_tw_reset:${arg}`)
            .setTitle(`Reset ${KINDS[arg].label}`)
            .addComponents(
                modalField('ign', 'In-Game Name', 'Exactly as entered on the timer'),
                modalField('reason', 'Reason for reset', 'Everyone will see this', TextInputStyle.Paragraph, 500),
            ));
        return true;
    }
    return true;
}

async function handleModal(interaction, isAuthorized) {
    const id = interaction.customId;
    if (!id.startsWith('tufc_modal_tw_')) return false;

    if (!(await isAuthorized(interaction))) {
        await interaction.reply({ flags: 64, content: '❌ Only authorized TUFC management roles can use Trial and Waitlist timers.' });
        return true;
    }

    const [head, kind, extra] = id.split(':');

    if (head === 'tufc_modal_tw_custom') {
        const unitKey = kind; // "days" or "minutes"
        const unit = CUSTOM_UNITS[unitKey];
        if (!unit) return true;
        cleanupDrafts();
        const draftId = extra;
        const draft = drafts.get(draftId);
        const respond = payload => (interaction.isFromMessage && interaction.isFromMessage())
            ? interaction.update(payload) : interaction.reply({ flags: 64, ...payload });
        if (!draft) { await respond({ content: '❌ This setup expired. Please start again from the hub.', components: [] }); return true; }
        if (draft.userId !== interaction.user.id) { await interaction.reply({ flags: 64, content: '❌ Only the person who started this can answer it.' }); return true; }

        const raw = interaction.fields.getTextInputValue('amount').trim();
        const amount = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(amount) || amount < 1 || amount > unit.max) {
            await interaction.reply({ flags: 64, content: `❌ Please enter a whole number of ${unit.many.toLowerCase()} from 1 to ${unit.max}. Press **${unit.title}** to try again.` });
            return true;
        }
        const duration = { label: customLabel(unitKey, amount), ms: amount * unit.ms };

        if (draft.kind === 'wl') {
            drafts.delete(draftId);
            await respond({ content: '⏳ Starting the timer…', components: [] });
            await interaction.editReply({ content: await createTimer(interaction, draft, duration, null), components: [] });
            return true;
        }
        draft.duration = duration;
        await respond({
            content: `🛡️ **${KINDS.trial.label}** for **${draft.ign}** (${duration.label}) — now choose the admin role they are trialling for.`,
            components: [await roleSelect(interaction.guild, draftId)],
        });
        return true;
    }

    if (!KINDS[kind]) return true;
    const ign = interaction.fields.getTextInputValue('ign').trim();
    if (!ign) { await interaction.reply({ flags: 64, content: '❌ Please enter an In-Game Name.' }); return true; }

    if (head === 'tufc_modal_tw_start') {
        const existing = findTimer(kind, ign);
        if (existing) {
            await interaction.reply({ flags: 64, content: `⚠️ **${existing.ign}** already has a ${KINDS[kind].label.toLowerCase()} (ends ${ts(existing.endAt, 'R')}). Use **Reset** if it needs to start over.` });
            return true;
        }
        cleanupDrafts();
        const draftId = newDraftId(interaction.user.id);
        drafts.set(draftId, { userId: interaction.user.id, kind, ign, createdAt: Date.now() });
        await interaction.reply({
            flags: 64,
            content: `${KINDS[kind].emoji} **${KINDS[kind].label}** for **${ign}** — choose how long it runs.`,
            components: durationRows(draftId),
        });
        return true;
    }

    if (head === 'tufc_modal_tw_delete') {
        const reason = interaction.fields.getTextInputValue('reason').trim();
        if (!reason) { await interaction.reply({ flags: 64, content: '❌ A reason is required.' }); return true; }
        await interaction.deferReply({ flags: 64 });
        await interaction.editReply(await deleteTimer(interaction, kind, ign, reason));
        return true;
    }

    if (head === 'tufc_modal_tw_reset') {
        const reason = interaction.fields.getTextInputValue('reason').trim();
        if (!reason) { await interaction.reply({ flags: 64, content: '❌ A reason is required.' }); return true; }
        await interaction.deferReply({ flags: 64 });
        await interaction.editReply(await resetTimer(interaction, kind, ign, reason));
        return true;
    }
    return true;
}

async function handleSelect(interaction, isAuthorized) {
    const id = interaction.customId;
    if (!id.startsWith('tufc_tw_')) return false;
    const [head, draftId] = id.split(':');
    if (head !== 'tufc_tw_dur' && head !== 'tufc_tw_role') return false;

    if (!(await isAuthorized(interaction))) {
        await interaction.reply({ flags: 64, content: '❌ Only authorized TUFC management roles can use Trial and Waitlist timers.' });
        return true;
    }

    cleanupDrafts();
    const draft = drafts.get(draftId);
    if (!draft) { await interaction.update({ content: '❌ This setup expired. Please start again from the hub.', components: [] }); return true; }
    if (draft.userId !== interaction.user.id) { await interaction.reply({ flags: 64, content: '❌ Only the person who started this can answer it.' }); return true; }

    if (head === 'tufc_tw_dur') {
        const duration = DURATIONS.find(d => d.key === interaction.values[0]);
        if (!duration) return true;
        if (draft.kind === 'wl') {
            drafts.delete(draftId);
            await interaction.update({ content: '⏳ Starting the timer…', components: [] });
            await interaction.editReply({ content: await createTimer(interaction, draft, duration, null), components: [] });
            return true;
        }
        draft.duration = duration;
        await interaction.update({
            content: `🛡️ **${KINDS.trial.label}** for **${draft.ign}** — now choose the admin role they are trialling for.`,
            components: [await roleSelect(interaction.guild, draftId)],
        });
        return true;
    }

    // tufc_tw_role
    const roleId = interaction.values[0];
    if (!ADMIN_ROLE_IDS.includes(roleId) || !draft.duration) return true;
    drafts.delete(draftId);
    await interaction.update({ content: '⏳ Starting the timer…', components: [] });
    await interaction.editReply({ content: await createTimer(interaction, draft, draft.duration, roleId), components: [] });
    return true;
}

module.exports = { startTrialWlMonitor, handleButton, handleModal, handleSelect };
