'use strict';

let baileysJidNormalizedUser = null;
try {
    ({ jidNormalizedUser: baileysJidNormalizedUser } = require('@whiskeysockets/baileys'));
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

let configHelpers = null;
try {
    const config = require('../../config');
    configHelpers = config && config.helpers ? config.helpers : null;
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND' || !String(err.message).includes("'dotenv'")) {
        throw err;
    }
}

function jidNormalizedUser(jid) {
    if (!jid) return '';
    if (typeof baileysJidNormalizedUser === 'function') {
        const normalized = baileysJidNormalizedUser(jid);
        if (normalized) return normalized;
    }
    const str = String(jid);
    const atIdx = str.indexOf('@');
    if (atIdx === -1) return str;
    const userPart = str.slice(0, atIdx).split(':')[0];
    let server = str.slice(atIdx + 1);
    if (server === 'c.us') server = 's.whatsapp.net';
    return `${userPart}@${server}`;
}

function normalizeNumber(number) {
    if (configHelpers && typeof configHelpers.normalizeNumber === 'function') {
        return configHelpers.normalizeNumber(number);
    }
    let result = String(number || '').replace(/\D/g, '');
    if (result.startsWith('0')) result = '62' + result.slice(1);
    return result;
}

function isValidNumber(number) {
    if (configHelpers && typeof configHelpers.isValidNumber === 'function') {
        return configHelpers.isValidNumber(number);
    }
    return /^\d{8,15}$/.test(String(number || ''));
}

function extractRawId(jid) {
    if (!jid) return '';
    const str = String(jid);
    const normalized = jidNormalizedUser(str) || str;
    return normalized.split('@')[0].split(':')[0];
}

function getParticipantIdSet(p) {
    const ids = new Set();
    for (const raw of [p?.id, p?.jid, p?.phoneNumber, p?.pn]) {
        const clean = extractRawId(raw);
        if (clean) ids.add(clean);
    }
    return ids;
}

// ================= CACHES =================
const groupCache = new Map();
const GROUP_CACHE_TTL = 15 * 60 * 1000; // 15 menit

const pnCache = new Map();
const PN_CACHE_TTL = 6 * 3600 * 1000; // 6 jam

async function getCachedGroupMetadata(sock, jid, forceRefresh = false) {
    if (!forceRefresh && groupCache.has(jid)) {
        const cached = groupCache.get(jid);
        if (Date.now() - cached.timestamp < GROUP_CACHE_TTL) {
            return cached.data;
        }
    }
    const data = await sock.groupMetadata(jid);
    groupCache.set(jid, { data, timestamp: Date.now() });
    return data;
}

// ================= @lid <-> PN RESOLUTION =================
async function resolvePNForLID(sock, lidJid) {
    if (!lidJid) return null;
    const normLid = jidNormalizedUser(lidJid);
    const cached = pnCache.get(normLid);
    if (cached && typeof cached === 'object' && Date.now() - cached.ts < PN_CACHE_TTL) {
        return cached.jid;
    }
    try {
        const pn = await sock?.signalRepository?.lidMapping?.getPNForLID(normLid);
        if (pn) {
            const normPn = jidNormalizedUser(pn);
            pnCache.set(normLid, { jid: normPn, ts: Date.now() });
            return normPn;
        }
    } catch (e) { /* Abaikan jika lidMapping gagal */ }
    return null;
}

async function resolveLIDForPN(sock, pnOrJid) {
    if (!pnOrJid) return null;
    const str = String(pnOrJid);
    const pnJid = str.includes('@') ? jidNormalizedUser(str) : `${normalizeNumber(str)}@s.whatsapp.net`;
    try {
        const lid = await sock?.signalRepository?.lidMapping?.getLIDForPN(pnJid);
        if (lid) return jidNormalizedUser(lid);
    } catch (e) { /* Abaikan jika lidMapping gagal */ }
    return null;
}

async function resolveSenderIdentity(sock, msg, isGroup) {
    const senderJid = isGroup ? msg?.key?.participant : msg?.key?.remoteJid;
    const senderId = extractRawId(senderJid);

    const altJids = [
        msg?.key?.participantAlt,
        msg?.key?.remoteJidAlt,
        msg?.key?.senderPn,
        msg?.key?.participantPn
    ]
        .filter(Boolean)
        .map((j) => jidNormalizedUser(j));

    let pnJid = altJids.find((j) => j.endsWith('@s.whatsapp.net')) || null;
    if (!pnJid && senderJid && senderJid.endsWith('@s.whatsapp.net')) {
        pnJid = jidNormalizedUser(senderJid);
    }

    if (!pnJid && senderJid && senderJid.endsWith('@lid')) {
        pnJid = await resolvePNForLID(sock, senderJid);
    }

    const unifiedId = pnJid ? extractRawId(pnJid) : senderId;

    const possibleIds = new Set();
    if (senderId) possibleIds.add(senderId);
    if (unifiedId) possibleIds.add(unifiedId);
    for (const j of altJids) {
        const rawAlt = extractRawId(j);
        if (rawAlt) possibleIds.add(rawAlt);
    }

    return {
        senderJid,
        senderId,
        altJids,
        pnJid,
        unifiedId,
        possibleIds
    };
}

// ================= GROUP CONTEXT =================
async function getGroupContext(sock, groupJid, targetIds = new Set(), options = {}) {
    const botNumber = options.botNumber || extractRawId(sock?.user?.id) || '';
    let botLid = options.botLid || extractRawId(sock?.user?.lid) || null;

    if (!botLid && botNumber) {
        try {
            const lid = await sock?.signalRepository?.lidMapping?.getLIDForPN(botNumber + '@s.whatsapp.net');
            if (lid) {
                botLid = extractRawId(lid);
                if (typeof options.onBotLidResolved === 'function') {
                    options.onBotLidResolved(botLid);
                }
            }
        } catch (e) { /* Abaikan */ }
    }

    const botIds = new Set([
        botNumber,
        botLid,
        extractRawId(sock?.user?.id),
        extractRawId(sock?.user?.lid)
    ].filter(Boolean));

    const targetIdSet = targetIds instanceof Set ? targetIds : new Set(targetIds || []);

    const analyze = async (meta) => {
        const participants = meta?.participants || [];
        let botIsAdmin = false;
        let targetIsAdmin = false;
        let targetParticipantJid = null;
        const groupAdmins = [];

        for (const p of participants) {
            const pIds = getParticipantIdSet(p);

            // Jika participant masih pakai @lid yang belum punya phoneNumber, coba resolve ke PN
            if (p.id && p.id.endsWith('@lid') && pIds.size === 1) {
                const cachedPn = pnCache.get(jidNormalizedUser(p.id));
                if (cachedPn && typeof cachedPn === 'object' && cachedPn.jid) {
                    pIds.add(extractRawId(cachedPn.jid));
                } else {
                    try {
                        const pn = await sock?.signalRepository?.lidMapping?.getPNForLID(p.id);
                        if (pn) {
                            const normPn = jidNormalizedUser(pn);
                            pnCache.set(jidNormalizedUser(p.id), { jid: normPn, ts: Date.now() });
                            pIds.add(extractRawId(normPn));
                        }
                    } catch (e) { /* Abaikan */ }
                }
            }

            if (p.admin) {
                groupAdmins.push(p.id);
                for (const id of pIds) {
                    if (botIds.has(id)) botIsAdmin = true;
                    if (targetIdSet.has(id)) targetIsAdmin = true;
                }
            }

            if (!targetParticipantJid) {
                for (const id of pIds) {
                    if (targetIdSet.has(id)) {
                        targetParticipantJid = p.id;
                        break;
                    }
                }
            }
        }

        return { meta, participants, botIsAdmin, targetIsAdmin, targetParticipantJid, groupAdmins, botLid };
    };

    let meta = await getCachedGroupMetadata(sock, groupJid, false);
    let res = await analyze(meta);

    // Jika cache bilang bot/target bukan admin, paksa refresh sekali dari server WA
    if (!res.botIsAdmin || (targetIdSet.size > 0 && !res.targetIsAdmin)) {
        try {
            meta = await getCachedGroupMetadata(sock, groupJid, true);
            res = await analyze(meta);
        } catch (e) { /* Abaikan */ }
    }

    return res;
}

function pruneGroupCaches(now = Date.now()) {
    for (const [k, v] of groupCache) {
        if (now - v.timestamp > GROUP_CACHE_TTL) groupCache.delete(k);
    }
    for (const [k, v] of pnCache) {
        if (v && typeof v === 'object' && now - v.ts > PN_CACHE_TTL) pnCache.delete(k);
    }
}

module.exports = {
    jidNormalizedUser,
    normalizeNumber,
    isValidNumber,
    extractRawId,
    getParticipantIdSet,
    groupCache,
    GROUP_CACHE_TTL,
    pnCache,
    PN_CACHE_TTL,
    getCachedGroupMetadata,
    resolvePNForLID,
    resolveLIDForPN,
    resolveSenderIdentity,
    getGroupContext,
    pruneGroupCaches
};
