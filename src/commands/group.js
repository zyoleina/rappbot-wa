'use strict';

const { state } = require('../core/db');
const {
    getGroupContext,
    resolvePNForLID,
    getParticipantIdSet,
    extractRawId,
    normalizeNumber,
    isValidNumber
} = require('../core/group');
const { log } = require('../core/limiter');

function loadAppConfig() {
    try {
        return require('../../config');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes("'dotenv'")) {
            const rawPrefix = String(process.env.BOT_PREFIX || '').trim();
            return {
                ownerNumber: normalizeNumber(process.env.OWNER_NUMBER),
                prefix: (!rawPrefix || rawPrefix.startsWith('/') || /com\.termux/i.test(rawPrefix)) ? '.' : rawPrefix
            };
        }
        throw err;
    }
}

const config = loadAppConfig();

async function handleTagCommand(ctx, isTagAll) {
    const { sock, msg, sender, isGroup, isOwner, possibleIds, args, groupContextOptions, groupInfo } = ctx;
    if (!isGroup) return;
    try {
        const gInfo = groupInfo || await getGroupContext(sock, sender, possibleIds, groupContextOptions);
        if (!gInfo.targetIsAdmin && !isOwner) {
            await sock.sendMessage(sender, { text: '❌ Khusus Admin!' }, { quoted: msg });
            return;
        }
        const participants = gInfo.participants.map((p) => p.id);
        const text = args.join(' ') || 'Tag All';
        let finalText = isTagAll ? `*📢 TAG ALL*\n\n${text}\n\n` : text;
        if (isTagAll) {
            for (const mem of participants) finalText += `@${extractRawId(mem)}\n`;
        }
        await sock.sendMessage(sender, { text: finalText, mentions: participants }, { quoted: msg });
    } catch (err) {
        sock.sendMessage(sender, { text: '❌ Gagal ambil data grup.' }, { quoted: msg }).catch(() => {});
    }
}

const commands = [
    {
        name: 'kick',
        aliases: [],
        ownerOnly: false,
        groupOnly: true,
        adminOnly: true,
        botAdminOnly: true,
        quotaType: 'none',
        async execute({
            sock, msg, content, sender, isGroup, isOwner, possibleIds, args,
            prefix = config.prefix, botNumber = '', botLid = null, ownerLid = null, groupContextOptions, groupInfo
        }) {
            if (!isGroup) return;
            try {
                const gInfo = groupInfo || await getGroupContext(sock, sender, possibleIds, groupContextOptions);
                if (!gInfo.targetIsAdmin && !isOwner) {
                    await sock.sendMessage(sender, { text: '❌ Khusus Admin Grup!' }, { quoted: msg });
                    return;
                }
                if (!gInfo.botIsAdmin) {
                    await sock.sendMessage(sender, { text: '❌ Jadikan bot sebagai Admin grup dulu!' }, { quoted: msg });
                    return;
                }

                const ctxInfo = content.extendedTextMessage?.contextInfo;
                const rawTargets = [];
                if (Array.isArray(ctxInfo?.mentionedJid) && ctxInfo.mentionedJid.length > 0) {
                    rawTargets.push(...ctxInfo.mentionedJid);
                } else if (ctxInfo?.participant) {
                    rawTargets.push(ctxInfo.participant);
                } else if (args[0]) {
                    const num = normalizeNumber(args[0]);
                    if (isValidNumber(num)) rawTargets.push(num);
                }

                if (rawTargets.length === 0) {
                    await sock.sendMessage(sender, {
                        text: `Format: tag *@user*, reply pesan target, atau ketik *${prefix}kick 628xxx*`
                    }, { quoted: msg });
                    return;
                }

                const botSelfIds = new Set([
                    botNumber,
                    botLid,
                    gInfo.botLid,
                    extractRawId(sock.user?.id),
                    extractRawId(sock.user?.lid)
                ].filter(Boolean));

                const ownerSafeIds = new Set([
                    config.ownerNumber,
                    ownerLid,
                    ...state.addedOwners
                ].filter(Boolean));

                const toKickJids = [];
                for (const t of rawTargets) {
                    const tIds = new Set([extractRawId(t)].filter(Boolean));
                    if (String(t).endsWith('@lid')) {
                        const pn = await resolvePNForLID(sock, t);
                        if (pn) tIds.add(extractRawId(pn));
                    }

                    const matched = gInfo.participants.find((p) => {
                        const pSet = getParticipantIdSet(p);
                        for (const id of tIds) {
                            if (pSet.has(id)) return true;
                        }
                        return false;
                    });

                    if (!matched) continue;
                    const mSet = getParticipantIdSet(matched);

                    let isSelfOrOwner = false;
                    for (const id of mSet) {
                        if (botSelfIds.has(id) || ownerSafeIds.has(id)) isSelfOrOwner = true;
                    }
                    if (isSelfOrOwner) continue;
                    if (matched.admin && !isOwner) continue;

                    if (!toKickJids.includes(matched.id)) {
                        toKickJids.push(matched.id);
                    }
                }

                if (toKickJids.length === 0) {
                    await sock.sendMessage(sender, {
                        text: '❌ Target tidak ditemukan di grup atau dilindungi (Admin/Owner/Bot).'
                    }, { quoted: msg });
                    return;
                }

                await sock.groupParticipantsUpdate(sender, toKickJids, 'remove');
                const tags = toKickJids.map((j) => '@' + extractRawId(j)).join(', ');
                await sock.sendMessage(sender, {
                    text: `👢 Berhasil mengeluarkan ${tags} dari grup.`,
                    mentions: toKickJids
                }, { quoted: msg });
            } catch (err) {
                log.error('[Kick] Gagal kick member: ' + err.message);
                await sock.sendMessage(sender, { text: '❌ Gagal mengeluarkan member: ' + err.message }, { quoted: msg });
            }
        }
    },
    {
        name: 'tagall',
        aliases: [],
        ownerOnly: false,
        groupOnly: true,
        adminOnly: true,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleTagCommand(ctx, true);
        }
    },
    {
        name: 'hidetag',
        aliases: [],
        ownerOnly: false,
        groupOnly: true,
        adminOnly: true,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleTagCommand(ctx, false);
        }
    }
];

module.exports = { commands };
