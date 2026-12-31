'use strict';

const crypto = require('crypto');

const { state, saveDB, endConfessSession } = require('../core/db');
const {
    deductConfessQuota,
    getConfessLimit,
    refundQuota: coreRefundQuota,
    refundQuotaOnly: coreRefundQuotaOnly,
    getTodayDate
} = require('../core/quota');
const { normalizeNumber, isValidNumber } = require('../core/group');
const { withTimeout, log } = require('../core/limiter');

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

// 🔒 Mode sembunyikan chat confess di sisi WA bot:
// true  = hapus seluruh ruang chat (aman jika bot pakai nomor khusus bot)
// false = hapus gelembung pesan confess saja (aman jika bot numpang di WA pribadi)
const HIDE_CONFESS_CHAT = true;

const badWords = ['anjing', 'kontol', 'memek', 'bangsat', 'tai', 'asu', 'babi', 'ngentot', 'peler', 'jembut', 'pepek'];
const badWordRegex = new RegExp(
    `(?<![a-z0-9])(?:${badWords.map((w) => `${w}${w.slice(-1)}*`).join('|')})(?![a-z0-9])`, 'i'
);
const normalizeLeet = (s) => String(s || '')
    .toLowerCase()
    .replace(/4/g, 'a').replace(/[1!|]/g, 'i').replace(/0/g, 'o')
    .replace(/3/g, 'e').replace(/[5$]/g, 's').replace(/7/g, 't')
    .replace(/[^a-z ]/g, ' ');

function resolveRefundFns(ctx) {
    const doRefund = typeof ctx.refundQuota === 'function'
        ? ctx.refundQuota
        : () => coreRefundQuota(ctx.tx);
    const doRefundOnly = typeof ctx.refundQuotaOnly === 'function'
        ? ctx.refundQuotaOnly
        : () => coreRefundQuotaOnly(ctx.tx);
    return { doRefund, doRefundOnly };
}

function hideConfessFromWA(sock, jid, key, timestamp) {
    if (!jid || !key?.id) return;
    const ts = typeof timestamp === 'number'
        ? timestamp
        : (timestamp?.toNumber ? timestamp.toNumber() : Number(timestamp) || Math.floor(Date.now() / 1000));

    setTimeout(async () => {
        try {
            if (HIDE_CONFESS_CHAT) {
                await sock.chatModify({
                    delete: true,
                    lastMessages: [{ key, messageTimestamp: ts }]
                }, jid);
            } else {
                await sock.chatModify({
                    deleteForMe: { deleteMedia: true, key, timestamp: ts }
                }, jid);
            }
        } catch (e) { /* Abaikan jika app-state WA belum sinkron */ }
    }, 1500);
}

async function relayConfess(sock, sessId, session, fromId, text, replyTo, chat) {
    const fromSender = fromId === session.sender;
    const fromTarget = fromId === session.target;
    if (!fromSender && !fromTarget) return;

    if (text.length > 1000) {
        await sock.sendMessage(chat, { text: '❌ Balasan terlalu panjang! Maksimal 1000 karakter.' }, { quoted: replyTo });
        return;
    }

    if (badWordRegex.test(normalizeLeet(text))) {
        await sock.sendMessage(chat, { text: '❌ Pesan ditolak: mengandung kata kasar.' }, { quoted: replyTo });
        return;
    }

    if (fromSender && !session.targetReplied) {
        await sock.sendMessage(chat, { text: '⏳ Tunggu dia membalas dulu sebelum mengirim lagi.' }, { quoted: replyTo });
        return;
    }

    const lastSend = fromSender ? (session.lastSenderSend || 0) : (session.lastTargetSend || 0);
    if (Date.now() - lastSend < 5000) {
        await sock.sendMessage(chat, { text: '⏳ Jeda 5 detik antar pesan untuk mencegah spam.' }, { quoted: replyTo });
        return;
    }

    const to = `${fromSender ? session.target : session.sender}@s.whatsapp.net`;

    try {
        const sent = await sock.sendMessage(to, {
            text: `🕵️‍♂️ *BALASAN ANONIM* 🕵️‍♂️\n\n${text}\n\n_Reply pesan ini atau ketik .balas <pesan>._\n_.stop akhiri | .block blokir | .tolakanonim berhenti menerima | .lapor laporkan_`
        });

        const now = Date.now();
        if (fromSender) session.lastSenderSend = now;
        else {
            session.lastTargetSend = now;
            session.targetReplied = true;
        }
        session.timestamp = now;

        if (sent?.key?.id) state.confessMsgMap.set(sent.key.id, sessId);
        saveDB();

        let confirmSent = null;
        try {
            confirmSent = await sock.sendMessage(chat, { text: '✅ Balasan terkirim secara anonim.' }, { quoted: replyTo });
        } catch (e) {}

        if (sent?.key) hideConfessFromWA(sock, to, sent.key, sent.messageTimestamp);
        if (HIDE_CONFESS_CHAT) {
            const latestKey = confirmSent?.key || replyTo?.key;
            const latestTs = confirmSent?.messageTimestamp || replyTo?.messageTimestamp;
            if (latestKey) hideConfessFromWA(sock, chat, latestKey, latestTs);
        } else {
            if (replyTo?.key) hideConfessFromWA(sock, chat, replyTo.key, replyTo.messageTimestamp);
            if (confirmSent?.key) hideConfessFromWA(sock, chat, confirmSent.key, confirmSent.messageTimestamp);
        }
    } catch (e) {
        if (e.code === 'RATE_CHAT') throw e;
        log.error(`Relay Confess Error: ${e.message}`);
        sock.sendMessage(chat, { text: '❌ Gagal mengirim balasan anonim.' }, { quoted: replyTo }).catch(() => {});
    }
}

const commands = [
    {
        name: 'confess',
        aliases: ['anonim', 'menfess'],
        ownerOnly: false,
        groupOnly: false,
        pmOnly: true,
        premiumOnly: true,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'confess',
        async execute(ctx) {
            const {
                sock, msg, sender, unifiedId, isGroup, isOwner, isPremium,
                args, prefix = config.prefix, botNumber = '', tx
            } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            if (isGroup) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Fitur Anonim hanya tersedia di Private Message (PM).' }, { quoted: msg });
                return;
            }

            if (!isPremium && !isOwner) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ *Fitur Khusus Premium!*\n\nFitur Anonim (Two-Way Chat) hanya tersedia untuk pengguna Premium & Owner.' }, { quoted: msg });
                return;
            }

            const targetNum = normalizeNumber(args[0]);
            const pmText = args.slice(1).join(' ').trim();

            if (!targetNum || !pmText) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Format: ${prefix}confess <nomor_tujuan> <pesan>\nContoh: ${prefix}confess 62812345678 Halo, apa kabar?` }, { quoted: msg });
                return;
            }
            if (!isValidNumber(targetNum)) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Format nomor tujuan tidak valid.' }, { quoted: msg });
                return;
            }
            if (targetNum === unifiedId || (botNumber && targetNum === botNumber)) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Kamu tidak bisa mengirim pesan anonim ke diri sendiri atau ke bot.' }, { quoted: msg });
                return;
            }
            if (pmText.length > 1000) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Pesan terlalu panjang! Maksimal 1000 karakter.' }, { quoted: msg });
                return;
            }
            if (badWordRegex.test(normalizeLeet(pmText))) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Pesan mengandung kata kasar dan tidak bisa dikirim.' }, { quoted: msg });
                return;
            }
            if (state.confessOptOut.has(targetNum) || state.confessBlocks.get(targetNum)?.has(unifiedId)) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Nomor ini tidak menerima pesan anonim.' }, { quoted: msg });
                return;
            }

            for (const s of state.activeConfess.values()) {
                if (s.sender === unifiedId && s.target === targetNum && !s.targetReplied) {
                    doRefundOnly();
                    await sock.sendMessage(sender, { text: '⏳ Tunggu dia membalas dulu sebelum mengirim lagi.' }, { quoted: msg });
                    return;
                }
            }

            // Pre-check confess quota before querying WhatsApp servers
            const limitConfess = getConfessLimit({ isOwner, isPremium });
            const todayStr = getTodayDate();
            const existing = state.dailyLimits[unifiedId];
            const usedToday = (existing && existing.date === todayStr) ? (existing.confessCount || 0) : 0;
            if (usedToday >= limitConfess) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `❌ *Limit Anonim Habis!*\nMaksimal *${limitConfess}x per hari*.` }, { quoted: msg });
                return;
            }

            let targetJid;
            try {
                const [wa] = await withTimeout(sock.onWhatsApp(`${targetNum}@s.whatsapp.net`), 10000);
                if (!wa?.exists) {
                    doRefundOnly();
                    await sock.sendMessage(sender, { text: '❌ Nomor itu tidak terdaftar di WhatsApp.' }, { quoted: msg });
                    return;
                }
                targetJid = wa.jid || `${targetNum}@s.whatsapp.net`;
            } catch (err) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Gagal memverifikasi nomor target (koneksi timeout). Coba lagi.' }, { quoted: msg });
                return;
            }

            const sessionId = `conf_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

            try {
                const botMsg = await sock.sendMessage(targetJid, {
                    text: `🕵️‍♂️ *PESAN ANONIM* 🕵️‍♂️\n\n${pmText}\n\n_Pesan ini dikirim oleh pengguna bot. Reply untuk membalas._\n_.stop akhiri | .block blokir pengirim | .tolakanonim berhenti menerima | .lapor laporkan_`
                });

                if (botMsg && botMsg.key && botMsg.key.id) {
                    const sendTime = Date.now();
                    state.activeConfess.set(sessionId, {
                        sender: unifiedId,
                        target: targetNum,
                        timestamp: sendTime,
                        targetReplied: false,
                        lastSenderSend: sendTime,
                        lastTargetSend: 0
                    });
                    state.confessMsgMap.set(botMsg.key.id, sessionId);

                    const deductRes = deductConfessQuota({ userId: unifiedId, isOwner, isPremium, tx });

                    let confirmMsg = null;
                    try {
                        confirmMsg = await sock.sendMessage(sender, {
                            text: `✅ Pesan anonim berhasil dikirim ke target.\n_Sisa limit anonim kamu: ${deductRes.remaining}x_`
                        });
                    } catch (e) {}

                    hideConfessFromWA(sock, targetJid, botMsg.key, botMsg.messageTimestamp);
                    if (HIDE_CONFESS_CHAT) {
                        const latestKey = confirmMsg?.key || msg?.key;
                        const latestTs = confirmMsg?.messageTimestamp || msg?.messageTimestamp;
                        if (latestKey) hideConfessFromWA(sock, sender, latestKey, latestTs);
                    } else {
                        if (msg?.key) hideConfessFromWA(sock, sender, msg.key, msg.messageTimestamp);
                        if (confirmMsg?.key) hideConfessFromWA(sock, sender, confirmMsg.key, confirmMsg.messageTimestamp);
                    }
                } else {
                    throw new Error('Gagal mendapatkan ID pesan bot.');
                }
            } catch (err) {
                if (err.code === 'RATE_CHAT') throw err;
                doRefund();
                log.error(`Confess gagal: ${err.message}`);
                sock.sendMessage(sender, { text: '❌ Gagal mengirim pesan anonim.' }, { quoted: msg }).catch(() => {});
            }
        }
    },
    {
        name: 'balas',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        pmOnly: true,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, unifiedId, isGroup, args, prefix = config.prefix }) {
            if (isGroup) return;
            const replyText = args.join(' ').trim();
            if (!replyText) {
                await sock.sendMessage(sender, { text: `Format: ${prefix}balas <pesan>` }, { quoted: msg });
                return;
            }

            let latestSessId = null;
            let latestTime = 0;
            for (const [sId, sess] of state.activeConfess) {
                if (sess.sender === unifiedId || sess.target === unifiedId) {
                    if (sess.timestamp > latestTime) {
                        latestTime = sess.timestamp;
                        latestSessId = sId;
                    }
                }
            }

            if (!latestSessId) {
                await sock.sendMessage(sender, { text: '❌ Tidak ada sesi anonim aktif untukmu.' }, { quoted: msg });
                return;
            }

            await relayConfess(sock, latestSessId, state.activeConfess.get(latestSessId), unifiedId, replyText, msg, sender);
        }
    },
    {
        name: 'stop',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        pmOnly: true,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, unifiedId, isGroup }) {
            if (isGroup) return;
            let stopped = false;
            for (const [sId, sess] of [...state.activeConfess.entries()]) {
                if (sess.sender === unifiedId || sess.target === unifiedId) {
                    endConfessSession(sId);
                    stopped = true;
                }
            }
            if (stopped) {
                saveDB();
                await sock.sendMessage(sender, { text: '✅ Semua sesi anonim aktif kamu telah dihentikan.' }, { quoted: msg });
            } else {
                await sock.sendMessage(sender, { text: '❌ Tidak ada sesi anonim aktif untuk dihentikan.' }, { quoted: msg });
            }
        }
    },
    {
        name: 'block',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        pmOnly: true,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, unifiedId, isGroup }) {
            if (isGroup) return;
            let n = 0;
            for (const [sId, sess] of [...state.activeConfess.entries()]) {
                if (sess.target === unifiedId) {
                    if (!state.confessBlocks.has(unifiedId)) state.confessBlocks.set(unifiedId, new Set());
                    state.confessBlocks.get(unifiedId).add(sess.sender);
                    endConfessSession(sId);
                    n++;
                }
            }
            if (n) saveDB();
            await sock.sendMessage(sender, { text: n ? '✅ Pengirim diblokir permanen.' : '❌ Tidak ada sesi untuk diblokir.' }, { quoted: msg });
        }
    },
    {
        name: 'tolakanonim',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        pmOnly: true,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, unifiedId, isGroup }) {
            if (isGroup) return;
            if (state.confessOptOut.has(unifiedId)) state.confessOptOut.delete(unifiedId);
            else state.confessOptOut.add(unifiedId);
            saveDB();
            await sock.sendMessage(sender, {
                text: state.confessOptOut.has(unifiedId)
                    ? '✅ Kamu tidak akan menerima pesan anonim lagi.'
                    : '✅ Kamu bisa menerima pesan anonim lagi.'
            }, { quoted: msg });
        }
    },
    {
        name: 'lapor',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        pmOnly: true,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'light',
        async execute({ sock, msg, sender, unifiedId, isGroup }) {
            if (isGroup) return;
            const s = [...state.activeConfess.entries()]
                .filter(([, v]) => v.target === unifiedId)
                .sort((a, b) => b[1].timestamp - a[1].timestamp)[0];
            if (!s) {
                await sock.sendMessage(sender, { text: '❌ Tidak ada sesi anonim untuk dilaporkan.' }, { quoted: msg });
                return;
            }
            if (!state.confessBlocks.has(unifiedId)) state.confessBlocks.set(unifiedId, new Set());
            state.confessBlocks.get(unifiedId).add(s[1].sender);
            endConfessSession(s[0]);
            saveDB();
            if (config.ownerNumber) {
                await sock.sendMessage(`${config.ownerNumber}@s.whatsapp.net`, {
                    text: `🚨 LAPORAN ANONIM\nPengirim: ${s[1].sender}\nTarget: ${s[1].target}\nSesi: ${s[0]}`
                });
            }
            await sock.sendMessage(sender, { text: '✅ Pengirim diblokir dan laporan diteruskan ke Owner.' }, { quoted: msg });
        }
    }
];

module.exports = {
    commands,
    HIDE_CONFESS_CHAT,
    badWords,
    badWordRegex,
    normalizeLeet,
    hideConfessFromWA,
    relayConfess
};
