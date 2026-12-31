'use strict';

const { state, saveDB, flushDB } = require('../core/db');
const { cooldowns, cooldownWarned } = require('../core/quota');
const {
    jidNormalizedUser,
    normalizeNumber,
    isValidNumber,
    extractRawId,
    resolvePNForLID,
    resolveLIDForPN
} = require('../core/group');
const { sendBotLog, getTime } = require('../core/limiter');
const { extractPcm16k, getAudioFingerprint, isAudioTrap } = require('../services/trap');

let baileysHelpers = {};
try {
    baileysHelpers = require('@whiskeysockets/baileys');
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

let pinoFactory = null;
try {
    pinoFactory = require('pino');
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

function loadAppConfig() {
    try {
        return require('../../config');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes("'dotenv'")) {
            const rawPrefix = String(process.env.BOT_PREFIX || '').trim();
            return {
                ownerNumber: normalizeNumber(process.env.OWNER_NUMBER),
                prefix: (!rawPrefix || rawPrefix.startsWith('/') || /com\.termux/i.test(rawPrefix)) ? '.' : rawPrefix,
                botDisplayName: String(process.env.BOT_DISPLAY_NAME || '').trim() || 'WA Bot'
            };
        }
        throw err;
    }
}

const config = loadAppConfig();

function getMessageCacheKey(jid, id) {
    if (!jid || !id) return null;
    return `${jid}:${id}`;
}

function unwrapQuotedMessage(m, normalizeMessageContent = baileysHelpers.normalizeMessageContent) {
    let cur = (typeof normalizeMessageContent === 'function' ? normalizeMessageContent(m) : null) || m;
    for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
        const next = cur.futureProofMessage?.message
            || cur.audioStickerMessage?.message
            || cur.associatedChildMessage?.message
            || cur.groupMentionedMessage?.message
            || cur.botInvokeMessage?.message
            || cur.ephemeralMessage?.message
            || cur.viewOnceMessage?.message
            || cur.viewOnceMessageV2?.message
            || cur.viewOnceMessageV2Extension?.message
            || cur.deviceSentMessage?.message;
        if (!next) break;
        cur = (typeof normalizeMessageContent === 'function' ? normalizeMessageContent(next) : null) || next;
    }
    return cur;
}

async function resolveGroupJidArg(sock, rawArg, sender, isGroup) {
    if (!rawArg && isGroup) return { targetGc: sender };
    if (rawArg.endsWith('@g.us')) return { targetGc: rawArg };
    if (rawArg.includes('chat.whatsapp.com/')) {
        const code = rawArg.split('chat.whatsapp.com/')[1]?.split(/[?\s/]/)[0];
        if (code) {
            try {
                const info = await sock.groupGetInviteInfo(code);
                if (info?.id) return { targetGc: info.id };
            } catch (e) {
                return { targetGc: '', inviteError: e };
            }
        }
    }
    return { targetGc: '' };
}

async function handleBlacklistUser(ctx, isAdd) {
    const {
        sock, msg, content, sender, senderJid, isGroup, isOwner, command, args,
        prefix = config.prefix, botNumber = '', botLid = null, ownerLid = null
    } = ctx;
    if (!isOwner) return;

    const ctxInfo = content.extendedTextMessage?.contextInfo;
    const mentioned = ctxInfo?.mentionedJid?.[0];
    const quotedUser = ctxInfo?.participant;
    const rawArg = (args[0] || '').trim();

    let targetInput = '';
    if (mentioned) {
        targetInput = mentioned;
    } else if (quotedUser) {
        targetInput = quotedUser;
    } else if (rawArg) {
        targetInput = rawArg.includes('@') ? rawArg : normalizeNumber(rawArg);
    } else if (!isGroup) {
        targetInput = senderJid;
    }

    if (!targetInput) {
        await sock.sendMessage(sender, {
            text: `Format: ketik *${prefix}${command}* di PM target, reply/tag user, atau *${prefix}${command} 628xxx*.`
        }, { quoted: msg });
        return;
    }

    const rawId = extractRawId(targetInput);
    if (!rawId) {
        await sock.sendMessage(sender, { text: '❌ Target user tidak valid.' }, { quoted: msg });
        return;
    }

    const idsToProcess = new Set([rawId]);
    if (targetInput.endsWith('@lid')) {
        const pn = await resolvePNForLID(sock, targetInput);
        if (pn) idsToProcess.add(extractRawId(pn));
    } else if (isValidNumber(rawId)) {
        const lid = await resolveLIDForPN(sock, rawId);
        if (lid) idsToProcess.add(extractRawId(lid));
    }

    const protectedIds = new Set([
        config.ownerNumber,
        ownerLid,
        botNumber,
        botLid,
        extractRawId(sock.user?.id),
        extractRawId(sock.user?.lid),
        ...state.addedOwners
    ].filter(Boolean));

    if (isAdd) {
        for (const id of idsToProcess) {
            if (protectedIds.has(id)) {
                await sock.sendMessage(sender, { text: '❌ Tidak bisa mem-blacklist Owner atau nomor bot sendiri.' }, { quoted: msg });
                return;
            }
        }
        let addedCount = 0;
        for (const id of idsToProcess) {
            if (!state.blacklistedUsers.includes(id)) {
                state.blacklistedUsers.push(id);
                addedCount++;
            }
        }
        flushDB();
        const displayJid = targetInput.includes('@') ? targetInput : `${rawId}@s.whatsapp.net`;
        await sock.sendMessage(sender, {
            text: addedCount > 0
                ? `⛔ User @${rawId} (${[...idsToProcess].join(' / ')}) masuk *Blacklist Permanen*. Bot akan mengabaikan semua chat & command darinya.`
                : `ℹ️ User @${rawId} sudah ada di daftar blacklist.`,
            mentions: [displayJid]
        }, { quoted: msg });
    } else {
        const beforeLen = state.blacklistedUsers.length;
        state.blacklistedUsers = state.blacklistedUsers.filter((id) => !idsToProcess.has(id));
        const removed = beforeLen - state.blacklistedUsers.length;
        flushDB();
        await sock.sendMessage(sender, {
            text: removed > 0
                ? `✅ User *${rawId}* berhasil dihapus dari daftar blacklist.`
                : `ℹ️ User *${rawId}* tidak ditemukan di daftar blacklist.`
        }, { quoted: msg });
    }
}

async function handleTrapBlacklistCommand(ctx, mode) {
    const {
        sock, msg, content, sender, isOwner, command, args,
        prefix = config.prefix, messageCache
    } = ctx;
    if (!isOwner) return;

    if (mode === 'del' && args[0]?.toLowerCase() === 'clear') {
        state.trapHashes.clear();
        saveDB();
        await sock.sendMessage(sender, { text: '✅ Semua database blacklist audio trap dihapus.' }, { quoted: msg });
        return;
    }

    const ctxInfo = content.extendedTextMessage?.contextInfo;
    const quote = ctxInfo?.quotedMessage;
    if (!quote) {
        await sock.sendMessage(sender, { text: `Reply stiker bersuara / VN / video trap dengan *${prefix}${command}*` }, { quoted: msg });
        return;
    }

    const unwrappedQ = unwrapQuotedMessage(quote, ctx.normalizeMessageContent);
    const cachedOrig = (ctxInfo.stanzaId && messageCache)
        ? unwrapQuotedMessage(messageCache.get(getMessageCacheKey(sender, ctxInfo.stanzaId))?.content, ctx.normalizeMessageContent)
        : null;

    const hasAudio = (obj) => obj?.stickerMessage?.audioMessage || obj?.audioMessage || obj?.videoMessage;
    const targetSource = hasAudio(unwrappedQ) ? unwrappedQ : (hasAudio(cachedOrig) ? cachedOrig : unwrappedQ);
    const targetMedia = hasAudio(targetSource);

    if (!targetMedia) {
        await sock.sendMessage(sender, { text: '❌ Pesan yang di-reply tidak mengandung audio.' }, { quoted: msg });
        return;
    }

    try {
        const downloadMediaMessage = ctx.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
        const silentLogger = typeof pinoFactory === 'function' ? pinoFactory({ level: 'silent' }) : undefined;
        const dlObj = targetSource?.stickerMessage?.audioMessage
            ? { audioMessage: targetSource.stickerMessage.audioMessage }
            : targetSource;
        const origKey = { remoteJid: sender, id: ctxInfo.stanzaId, participant: ctxInfo.participant || sender };
        const buf = await downloadMediaMessage(
            { message: dlObj, key: origKey },
            'buffer',
            {},
            { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }
        );

        const ext = targetSource?.videoMessage ? 'mp4' : 'ogg';
        if (mode === 'test') {
            const res = await isAudioTrap(buf, ext);
            const statusText = res.trapped
                ? `🚨 *TERDETEKSI TRAP!*\n• *Alasan:* ${res.reason}\n• *Hash:* \`${res.hash}\`\n_(Otomatis masuk blacklist. Reply ulang & ketik ${prefix}deltrap jika ingin hapus)_`
                : `✅ *AMAN (LOLOS DETEKSI)*\nAudio tidak terdeteksi sebagai trap oleh Blacklist, YAMNet, maupun analisis akustik.`;
            await sock.sendMessage(sender, { text: statusText }, { quoted: msg });
            return;
        }

        const pcm = await extractPcm16k(buf, ext);
        const hash = getAudioFingerprint(pcm);

        if (mode === 'add') {
            state.trapHashes.add(hash);
            saveDB();
            await sock.sendMessage(sender, { text: `✅ Sidik jari audio ditambahkan ke blacklist (\`${hash}\`).` }, { quoted: msg });
        } else {
            state.trapHashes.delete(hash);
            saveDB();
            await sock.sendMessage(sender, { text: `✅ Sidik jari audio dihapus dari blacklist (\`${hash}\`).` }, { quoted: msg });
        }
    } catch (e) {
        await sock.sendMessage(sender, { text: `❌ Gagal memproses audio: ${e.message}` }, { quoted: msg });
    }
}

async function handleRoleMutation(ctx, { isAdd, isOwnerList }) {
    const { sock, msg, sender, isOwner, command, args, prefix = config.prefix } = ctx;
    if (!isOwner) return;

    if (!args[0]) {
        await sock.sendMessage(sender, { text: `Format: ${prefix}${command} 628xxx` }, { quoted: msg });
        return;
    }
    const target = normalizeNumber(args[0]);
    if (!isValidNumber(target)) {
        await sock.sendMessage(sender, { text: '❌ Format nomor tidak valid.' }, { quoted: msg });
        return;
    }

    const arr = isOwnerList ? state.addedOwners : state.premiumUsers;
    const label = isOwnerList ? 'Owner' : 'Premium';

    if (isAdd) {
        if (arr.includes(target)) {
            await sock.sendMessage(sender, { text: '❌ Nomor sudah ada.' }, { quoted: msg });
            return;
        }
        arr.push(target);
        await sock.sendMessage(sender, { text: `✅ Berhasil menambah ${target} ke ${label}.` }, { quoted: msg });
    } else {
        if (!arr.includes(target)) {
            await sock.sendMessage(sender, { text: '❌ Nomor tidak ada.' }, { quoted: msg });
            return;
        }
        arr.splice(arr.indexOf(target), 1);
        await sock.sendMessage(sender, { text: `✅ Berhasil menghapus ${target} dari ${label}.` }, { quoted: msg });
    }
    saveDB();
}

const commands = [
    {
        name: 'setlog',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isGroup, isOwner, prefix = config.prefix }) {
            if (!isOwner) return;
            if (!isGroup) {
                await sock.sendMessage(sender, {
                    text: state.settings.logGroup
                        ? `📢 *Grup Log Aktif:* \`${state.settings.logGroup}\`\nJalankan *${prefix}setlog* di dalam grup target untuk mengganti atau menonaktifkan.`
                        : `ℹ️ Belum ada grup log yang diatur. Jalankan *${prefix}setlog* di dalam grup yang mau dijadikan channel log/update.`
                }, { quoted: msg });
                return;
            }
            if (state.settings.logGroup === sender) {
                state.settings.logGroup = null;
                saveDB();
                await sock.sendMessage(sender, { text: '✅ Grup ini dihapus dari daftar log & info update bot.' }, { quoted: msg });
            } else {
                state.settings.logGroup = sender;
                saveDB();
                await sock.sendMessage(sender, { text: `✅ Grup ini sekarang aktif sebagai channel log & info update *${config.botDisplayName}*!` }, { quoted: msg });
            }
        }
    },
    {
        name: 'update',
        aliases: ['changelog'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner, args, prefix = config.prefix }) {
            if (!isOwner) return;
            const infoText = args.join(' ').trim();
            if (!infoText) {
                await sock.sendMessage(sender, { text: `Format: *${prefix}update <catatan update>*` }, { quoted: msg });
                return;
            }
            if (!state.settings.logGroup) {
                await sock.sendMessage(sender, { text: `❌ Grup log belum di-set. Ketik *${prefix}setlog* dulu di grup tujuan.` }, { quoted: msg });
                return;
            }
            await sock.sendMessage(state.settings.logGroup, {
                text: `📢 *INFO UPDATE ${config.botDisplayName.toUpperCase()}*\n\n${infoText}\n\n_🕒 ${getTime()} WIB_`
            });
            if (sender !== state.settings.logGroup) {
                await sock.sendMessage(sender, { text: '✅ Info update berhasil dikirim ke grup log.' }, { quoted: msg });
            }
        }
    },
    {
        name: 'private',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner }) {
            if (!isOwner) return;
            state.settings.private = !state.settings.private;
            saveDB();
            await sock.sendMessage(sender, { text: `✅ Private Mode: *${state.settings.private ? 'ON' : 'OFF'}*` }, { quoted: msg });
            await sendBotLog(sock, state.settings.logGroup, `🔒 *LOG STATUS:* Private Mode diubah menjadi *${state.settings.private ? 'ON' : 'OFF'}*`, sender);
        }
    },
    {
        name: 'antidel',
        aliases: ['antidelete'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner }) {
            if (!isOwner) return;
            state.settings.antiDelete = !state.settings.antiDelete;
            saveDB();
            await sock.sendMessage(sender, { text: `✅ Anti-Delete: *${state.settings.antiDelete ? 'AKTIF' : 'NONAKTIF'}*` }, { quoted: msg });
            await sendBotLog(sock, state.settings.logGroup, `👁️ *LOG STATUS:* Anti-Delete diubah menjadi *${state.settings.antiDelete ? 'AKTIF' : 'NONAKTIF'}*`, sender);
        }
    },
    {
        name: 'antitrap',
        aliases: ['trap', 'stikertrap', 'trapalert'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isGroup, isOwner, args, prefix = config.prefix }) {
            if (!isOwner) return;
            const sub = (args[0] || '').toLowerCase();
            const sub2 = (args[1] || '').toLowerCase();

            if (sub === 'status' || sub === 'cek') {
                const gStatus = isGroup
                    ? (!state.settings.trapDetector ? 'NONAKTIF (mengikuti global)' : (state.trapOffGroups.includes(sender) ? 'NONAKTIF' : 'AKTIF'))
                    : '-';
                let teks = '🛡️ *STATUS PERINGATAN STIKER TRAP*\n\n';
                teks += `• Global: *${state.settings.trapDetector ? 'AKTIF' : 'NONAKTIF'}*\n`;
                if (isGroup) teks += `• Grup ini: *${gStatus}*\n`;
                teks += `• Grup dinonaktifkan manual: *${state.trapOffGroups.length}*`;
                await sock.sendMessage(sender, { text: teks }, { quoted: msg });
                return;
            }

            if (!isGroup || sub === 'global' || sub === 'all') {
                const mode = isGroup ? sub2 : sub;
                if (mode === 'on' || mode === 'aktif' || mode === '1') {
                    state.settings.trapDetector = true;
                } else if (mode === 'off' || mode === 'mati' || mode === 'nonaktif' || mode === '0') {
                    state.settings.trapDetector = false;
                } else {
                    state.settings.trapDetector = !state.settings.trapDetector;
                }
                flushDB();
                let teks = `✅ Peringatan stiker trap (GLOBAL): *${state.settings.trapDetector ? 'AKTIF' : 'NONAKTIF'}*`;
                if (state.settings.trapDetector && state.trapOffGroups.length > 0) {
                    teks += `\n_(${state.trapOffGroups.length} grup tetap nonaktif manual)_`;
                }
                await sock.sendMessage(sender, { text: teks }, { quoted: msg });
                return;
            }

            const idx = state.trapOffGroups.indexOf(sender);
            let turnOn;
            if (sub === 'on' || sub === 'aktif' || sub === '1') {
                if (idx >= 0) state.trapOffGroups.splice(idx, 1);
                turnOn = true;
            } else if (sub === 'off' || sub === 'mati' || sub === 'nonaktif' || sub === '0') {
                if (idx === -1) state.trapOffGroups.push(sender);
                turnOn = false;
            } else {
                if (idx >= 0) { state.trapOffGroups.splice(idx, 1); turnOn = true; }
                else { state.trapOffGroups.push(sender); turnOn = false; }
            }
            flushDB();
            let teks = `✅ Peringatan stiker trap grup ini: *${turnOn ? 'AKTIF' : 'NONAKTIF'}*`;
            if (turnOn && !state.settings.trapDetector) {
                teks += `\n⚠️ _Catatan: mode global masih NONAKTIF. Ketik ${prefix}antitrap global on untuk mengaktifkan._`;
            }
            await sock.sendMessage(sender, { text: teks }, { quoted: msg });
        }
    },
    {
        name: 'antitoxic',
        aliases: [],
        ownerOnly: true,
        groupOnly: true,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isGroup, isOwner }) {
            if (!isOwner) return;
            if (!isGroup) {
                await sock.sendMessage(sender, { text: 'Jalankan command ini di dalam grup.' }, { quoted: msg });
                return;
            }
            const idx = state.toxicGroups.indexOf(sender);
            if (idx >= 0) state.toxicGroups.splice(idx, 1);
            else state.toxicGroups.push(sender);
            saveDB();
            await sock.sendMessage(sender, { text: `✅ Anti-Toxic grup ini: *${idx >= 0 ? 'NONAKTIF' : 'AKTIF'}*` }, { quoted: msg });
        }
    },
    {
        name: 'blgc',
        aliases: ['blacklistgc', 'bangc'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isGroup, isOwner, args, prefix = config.prefix }) {
            if (!isOwner) return;
            const rawArg = (args[0] || '').trim();
            const { targetGc, inviteError } = await resolveGroupJidArg(sock, rawArg, sender, isGroup);
            if (inviteError) {
                await sock.sendMessage(sender, { text: `❌ Gagal membaca link invite grup: ${inviteError.message}` }, { quoted: msg });
                return;
            }
            if (!targetGc) {
                await sock.sendMessage(sender, {
                    text: `Format: ketik *${prefix}blgc* di dalam grup target, atau *${prefix}blgc <jid@g.us / link invite>* dari PM.`
                }, { quoted: msg });
                return;
            }

            if (!state.blacklistedGroups.includes(targetGc)) {
                state.blacklistedGroups.push(targetGc);
                flushDB();
            }

            if (isGroup && targetGc === sender) {
                await sock.sendMessage(sender, {
                    text: '⛔ *GRUP DI-BLACKLIST PERMANEN*\nBot akan keluar dan mengabaikan seluruh aktivitas di grup ini.'
                }, { quoted: msg }).catch(() => {});
                await new Promise((r) => setTimeout(r, 1200));
                await sock.groupLeave(targetGc).catch(() => {});
            } else {
                await sock.groupLeave(targetGc).catch(() => {});
                await sock.sendMessage(sender, {
                    text: `✅ Grup *${targetGc}* berhasil dimasukkan ke *Blacklist Permanen* (bot otomatis keluar & mengabaikan grup tersebut).`
                }, { quoted: msg });
            }
        }
    },
    {
        name: 'unblgc',
        aliases: ['unblacklistgc', 'unbangc'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isGroup, isOwner, args, prefix = config.prefix }) {
            if (!isOwner) return;
            const rawArg = (args[0] || '').trim();
            const { targetGc } = await resolveGroupJidArg(sock, rawArg, sender, isGroup);
            if (!targetGc) {
                await sock.sendMessage(sender, {
                    text: `Format: *${prefix}unblgc <jid@g.us / link invite>*`
                }, { quoted: msg });
                return;
            }
            const idx = state.blacklistedGroups.indexOf(targetGc);
            if (idx === -1) {
                await sock.sendMessage(sender, { text: `ℹ️ Grup *${targetGc}* tidak ada di daftar blacklist.` }, { quoted: msg });
                return;
            }
            state.blacklistedGroups.splice(idx, 1);
            flushDB();
            await sock.sendMessage(sender, { text: `✅ Grup *${targetGc}* dihapus dari daftar blacklist.` }, { quoted: msg });
        }
    },
    {
        name: 'listblgc',
        aliases: ['listblacklistgc'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner }) {
            if (!isOwner) return;
            if (!state.blacklistedGroups.length) {
                await sock.sendMessage(sender, { text: '📋 Daftar blacklist grup masih kosong.' }, { quoted: msg });
                return;
            }
            const listText = state.blacklistedGroups.map((jid, i) => `${i + 1}. ${jid}`).join('\n');
            await sock.sendMessage(sender, {
                text: `⛔ *DAFTAR BLACKLIST GRUP (${state.blacklistedGroups.length})*\n\n${listText}`
            }, { quoted: msg });
        }
    },
    {
        name: 'bl',
        aliases: ['blacklist'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleBlacklistUser(ctx, true);
        }
    },
    {
        name: 'unbl',
        aliases: ['unblacklist'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleBlacklistUser(ctx, false);
        }
    },
    {
        name: 'listbl',
        aliases: ['listblacklist'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner }) {
            if (!isOwner) return;
            if (!state.blacklistedUsers.length) {
                await sock.sendMessage(sender, { text: '📋 Daftar blacklist user masih kosong.' }, { quoted: msg });
                return;
            }
            const listText = state.blacklistedUsers.map((id, i) => `${i + 1}. ${id}`).join('\n');
            await sock.sendMessage(sender, {
                text: `⛔ *DAFTAR BLACKLIST USER (${state.blacklistedUsers.length})*\n\n${listText}`
            }, { quoted: msg });
        }
    },
    {
        name: 'addtrap',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleTrapBlacklistCommand(ctx, 'add');
        }
    },
    {
        name: 'deltrap',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleTrapBlacklistCommand(ctx, 'del');
        }
    },
    {
        name: 'testtrap',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleTrapBlacklistCommand(ctx, 'test');
        }
    },
    {
        name: 'resetwarn',
        aliases: ['resetperingatan'],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, content, sender, isGroup, isOwner, args, prefix = config.prefix, toxicWarned }) {
            if (!isOwner) return;
            if (args[0]?.toLowerCase() === 'all') {
                state.trapWarnings.clear();
                state.trapBanned.clear();
                if (toxicWarned && typeof toxicWarned.clear === 'function') toxicWarned.clear();
                saveDB();
                await sock.sendMessage(sender, { text: '✅ Semua data peringatan & blokir trap berhasil di-reset.' }, { quoted: msg });
                return;
            }

            const ctxInfo = content.extendedTextMessage?.contextInfo;
            const mentioned = ctxInfo?.mentionedJid?.[0];
            const quotedParticipant = ctxInfo?.quotedMessage ? (ctxInfo.participant || (!isGroup ? sender : null)) : null;
            const rawTargetJid = mentioned || quotedParticipant;

            const targetIds = new Set();
            let displayLabel = '';

            if (rawTargetJid) {
                const normJid = jidNormalizedUser(rawTargetJid);
                const rawNum = extractRawId(normJid);
                if (rawNum) targetIds.add(rawNum);
                displayLabel = rawNum;

                if (normJid.endsWith('@lid')) {
                    const pn = await resolvePNForLID(sock, normJid);
                    if (pn) {
                        const pnNum = extractRawId(pn);
                        if (pnNum) {
                            targetIds.add(pnNum);
                            displayLabel = pnNum;
                        }
                    }
                }
            } else if (args[0]) {
                const target = normalizeNumber(args[0]);
                if (!isValidNumber(target)) {
                    await sock.sendMessage(sender, { text: '❌ Format nomor tidak valid. Gunakan: *.resetwarn 628xxx*, reply/tag user, atau *.resetwarn all*' }, { quoted: msg });
                    return;
                }
                targetIds.add(target);
                displayLabel = target;
            } else {
                await sock.sendMessage(sender, { text: `Format: *${prefix}resetwarn <nomor / @tag / reply / all>*` }, { quoted: msg });
                return;
            }

            let warnCleared = false;
            let banCleared = false;

            for (const tid of targetIds) {
                for (const key of [...state.trapWarnings.keys()]) {
                    if (key.endsWith(':' + tid)) {
                        state.trapWarnings.delete(key);
                        warnCleared = true;
                    }
                }
                if (toxicWarned && typeof toxicWarned.keys === 'function') {
                    for (const key of [...toxicWarned.keys()]) {
                        if (key.endsWith(':' + tid)) {
                            toxicWarned.delete(key);
                            warnCleared = true;
                        }
                    }
                }
                if (state.trapBanned.delete(tid)) {
                    banCleared = true;
                }
            }

            if (warnCleared || banCleared) {
                saveDB();
                await sock.sendMessage(sender, { text: `✅ Peringatan & status blokir trap untuk *${displayLabel}* berhasil di-reset.` }, { quoted: msg });
            } else {
                await sock.sendMessage(sender, { text: `ℹ️ User *${displayLabel}* tidak memiliki catatan peringatan atau blokir trap.` }, { quoted: msg });
            }
        }
    },
    {
        name: 'resetlimit',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner, args, toxicWarned }) {
            if (!isOwner) return;
            if (!args[0]) {
                await sock.sendMessage(sender, { text: 'Format: .resetlimit 628xxx' }, { quoted: msg });
                return;
            }
            const target = normalizeNumber(args[0]);
            if (!isValidNumber(target)) {
                await sock.sendMessage(sender, { text: '❌ Format nomor tidak valid.' }, { quoted: msg });
                return;
            }

            cooldowns.delete(target);
            cooldowns.delete(`${target}:light`);
            cooldownWarned.delete(target);

            let warnCleared = false;
            for (const key of [...state.trapWarnings.keys()]) {
                if (key.endsWith(':' + target)) {
                    state.trapWarnings.delete(key);
                    warnCleared = true;
                }
            }
            if (toxicWarned && typeof toxicWarned.keys === 'function') {
                for (const key of [...toxicWarned.keys()]) {
                    if (key.endsWith(':' + target)) {
                        toxicWarned.delete(key);
                    }
                }
            }
            const banCleared = state.trapBanned.delete(target);

            if (state.dailyLimits[target] || warnCleared || banCleared) {
                delete state.dailyLimits[target];
                saveDB();
                await sock.sendMessage(sender, { text: `✅ Kuota, cooldown, peringatan & blokir ${target} berhasil di-reset.` }, { quoted: msg });
            } else {
                await sock.sendMessage(sender, { text: `✅ Cooldown ${target} di-reset. (Belum ada kuota terpakai hari ini.)` }, { quoted: msg });
            }
        }
    },
    {
        name: 'addowner',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleRoleMutation(ctx, { isAdd: true, isOwnerList: true });
        }
    },
    {
        name: 'delowner',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleRoleMutation(ctx, { isAdd: false, isOwnerList: true });
        }
    },
    {
        name: 'listowner',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner }) {
            if (!isOwner) return;
            let teks = '📋 *DAFTAR OWNER*\n\n';
            state.addedOwners.forEach((u, i) => { teks += `${i + 1}. ${u}\n`; });
            if (state.addedOwners.length === 0) teks += 'Kosong.';
            await sock.sendMessage(sender, { text: teks }, { quoted: msg });
        }
    },
    {
        name: 'addpremium',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleRoleMutation(ctx, { isAdd: true, isOwnerList: false });
        }
    },
    {
        name: 'delpremium',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute(ctx) {
            return handleRoleMutation(ctx, { isAdd: false, isOwnerList: false });
        }
    },
    {
        name: 'listpremium',
        aliases: [],
        ownerOnly: true,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'none',
        async execute({ sock, msg, sender, isOwner }) {
            if (!isOwner) return;
            let teks = '📋 *DAFTAR PREMIUM*\n\n';
            state.premiumUsers.forEach((u, i) => { teks += `${i + 1}. ${u}\n`; });
            if (state.premiumUsers.length === 0) teks += 'Kosong.';
            await sock.sendMessage(sender, { text: teks }, { quoted: msg });
        }
    }
];

module.exports = { commands };
