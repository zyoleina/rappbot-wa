'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    getContentType,
    Browsers,
    fetchLatestBaileysVersion,
    proto,
    prepareWAMessageMedia,
    normalizeMessageContent,
    generateMessageIDV2
} = require('@whiskeysockets/baileys');
const pino = require('pino');

const config = require('./config');
const {
    TRAP_WARN_TTL,
    CONFESS_TTL,
    state,
    loadDB,
    saveDB,
    flushDB,
    endConfessSession
} = require('./src/core/db');
const {
    heavyCommands,
    cooldowns,
    cooldownWarned,
    checkAndDeductQuota,
    pruneStaleDailyLimits,
    pruneCooldowns
} = require('./src/core/quota');
const {
    normalizeNumber,
    isValidNumber,
    extractRawId,
    groupCache,
    getCachedGroupMetadata,
    getGroupContext,
    resolveLIDForPN,
    resolveSenderIdentity,
    pruneGroupCaches
} = require('./src/core/group');
const {
    getTime,
    getTodayDate,
    sanitizeText,
    log,
    sendBotLog,
    withTimeout,
    isSafePublicHttpsUrl,
    wrapSendMessageWithRateLimit,
    acquireHeavySlot,
    pruneChatRate
} = require('./src/core/limiter');
const { scanGroupMessageForTrap } = require('./src/services/trap');
const {
    audioSessions,
    cleanTempFiles,
    toBytes
} = require('./src/services/media');
const { getCommand } = require('./src/commands');
const {
    relayConfess,
    badWordRegex,
    normalizeLeet
} = require('./src/commands/confess');
const { quizState } = require('./src/commands/fun');

// ================= RUNTIME STATE =================
let BOT_NUMBER = config.botNumber || '';
let BOT_LID = null;
let OWNER_LID = null;
let bootNotifSent = false;
let isReconnecting = false;
let reconnectAttempts = 0;

const messageCache = new Map();
const CACHE_TTL = 4 * 60 * 60 * 1000; // 4 jam
const MAX_CACHE_SIZE = 500;

const toxicWarned = new Map();
const TOXIC_WARN_COOLDOWN = 60000;

const MESSAGE_FRESHNESS_SEC = 60;
const BOT_SENT_ID_TTL = 5 * 60 * 1000;
const PROCESSED_MSG_TTL = 5 * 60 * 1000;
const MAX_TRACKED_MSG_IDS = 2000;

const botSentMessageIds = new Map();
const processedMessageIds = new Map();

function markBotSentMessage(msgId, now = Date.now()) {
    if (!msgId || typeof msgId !== 'string') return;
    if (botSentMessageIds.size >= MAX_TRACKED_MSG_IDS) {
        const firstKey = botSentMessageIds.keys().next().value;
        botSentMessageIds.delete(firstKey);
    }
    botSentMessageIds.set(msgId, now + BOT_SENT_ID_TTL);
}

function isBotSentMessage(msgId, now = Date.now()) {
    if (!msgId) return false;
    const exp = botSentMessageIds.get(msgId);
    if (!exp) return false;
    if (now > exp) {
        botSentMessageIds.delete(msgId);
        return false;
    }
    return true;
}

function markMessageProcessed(dedupeKey, now = Date.now()) {
    if (!dedupeKey) return;
    if (processedMessageIds.size >= MAX_TRACKED_MSG_IDS) {
        const firstKey = processedMessageIds.keys().next().value;
        processedMessageIds.delete(firstKey);
    }
    processedMessageIds.set(dedupeKey, now + PROCESSED_MSG_TTL);
}

function isMessageProcessed(dedupeKey, now = Date.now()) {
    if (!dedupeKey) return false;
    const exp = processedMessageIds.get(dedupeKey);
    if (!exp) return false;
    if (now > exp) {
        processedMessageIds.delete(dedupeKey);
        return false;
    }
    return true;
}

function pruneTrackedMessageIds(now = Date.now()) {
    for (const [id, exp] of botSentMessageIds) {
        if (now > exp) botSentMessageIds.delete(id);
    }
    for (const [key, exp] of processedMessageIds) {
        if (now > exp) processedMessageIds.delete(key);
    }
}

function getMessageTimestampSec(msg) {
    const rawTs = msg?.messageTimestamp;
    if (typeof rawTs === 'number') return rawTs;
    if (rawTs && typeof rawTs.toNumber === 'function') return rawTs.toNumber();
    return Number(rawTs) || 0;
}

function wrapSockForAntiLoop(sock) {
    if (typeof sock.relayMessage === 'function') {
        const origRelay = sock.relayMessage.bind(sock);
        sock.relayMessage = async (jid, message, opts = {}) => {
            const preId = opts?.messageId || (typeof generateMessageIDV2 === 'function' ? generateMessageIDV2(sock.user?.id) : '');
            if (preId) markBotSentMessage(preId);
            const nextOpts = (preId && !opts?.messageId) ? { ...opts, messageId: preId } : opts;
            const msgId = await origRelay(jid, message, nextOpts);
            if (typeof msgId === 'string' && msgId) markBotSentMessage(msgId);
            return msgId;
        };
    }

    if (typeof sock.sendMessage === 'function') {
        const origSend = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, opts = {}) => {
            const preId = opts?.messageId || (typeof generateMessageIDV2 === 'function' ? generateMessageIDV2(sock.user?.id) : '');
            if (preId) markBotSentMessage(preId);
            const nextOpts = (preId && !opts?.messageId) ? { ...opts, messageId: preId } : opts;
            const result = await origSend(jid, content, nextOpts);
            if (result?.key?.id) markBotSentMessage(result.key.id);
            return result;
        };
    }

    return sock;
}

function shouldProcessUpsertMessage(mType, msg, { nowMs = Date.now(), prefix = config.prefix } = {}) {
    if (mType !== 'notify' && mType !== 'append') return false;
    if (!msg || !msg.message || !msg.key) return false;

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || remoteJid === 'status@broadcast') return false;

    if (mType === 'notify') return true;

    // mType === 'append': izinkan HANYA pesan fromMe yang masih fresh (<= 60 detik), bukan balasan bot, dan merupakan command
    if (!msg.key.fromMe) return false;
    if (msg.key.id && isBotSentMessage(msg.key.id, nowMs)) return false;

    const msgTs = getMessageTimestampSec(msg);
    if (!msgTs || (nowMs / 1000) - msgTs > MESSAGE_FRESHNESS_SEC) return false;

    const content = unwrapMessageContent(msg.message);
    if (!content) return false;
    const type = getContentType(content);
    const text = extractMessageText(content, type);
    if (!text || !text.startsWith(prefix)) return false;

    const command = text.slice(prefix.length).trim().split(/ +/).shift().toLowerCase();
    return Boolean(command && getCommand(command));
}

const activeTimers = [];
let reconnectTimer = null;
let isShuttingDown = false;

function getMessageCacheKey(jid, id) {
    if (!jid || !id) return null;
    return `${jid}:${id}`;
}

function ensureRuntimeDirs() {
    fs.mkdirSync(config.paths.dataDir, { recursive: true });
    fs.mkdirSync(config.paths.authDir, { recursive: true });
    fs.mkdirSync(config.paths.tmpDir, { recursive: true });
}

// ================= AUDIO STICKER PROTOBUF PATCH =================
function scanUnknownFields(buf, onField) {
    let pos = 0;
    while (pos < buf.length) {
        let tag = 0;
        let shift = 0;
        while (pos < buf.length) {
            const b = buf[pos++];
            tag |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
        }
        const fieldNo = tag >>> 3;
        const wireType = tag & 7;
        if (!fieldNo) break;
        if (wireType === 0) {
            while (pos < buf.length && (buf[pos++] & 0x80) !== 0) {}
        } else if (wireType === 1) {
            pos += 8;
        } else if (wireType === 2) {
            let len = 0;
            let lShift = 0;
            while (pos < buf.length) {
                const b = buf[pos++];
                len |= (b & 0x7f) << lShift;
                if ((b & 0x80) === 0) break;
                lShift += 7;
            }
            if (len < 0 || pos + len > buf.length) break;
            onField(fieldNo, buf.subarray(pos, pos + len));
            pos += len;
        } else if (wireType === 5) {
            pos += 4;
        } else {
            break;
        }
    }
}

function patchProtobuf(protoRoot) {
    const Msg = protoRoot?.Message;
    if (!Msg || Msg.__audioStickerPatched) return;

    if (Msg.StickerMessage) {
        const origStickerEncode = Msg.StickerMessage.encode;
        Msg.StickerMessage.encode = function (message, writer) {
            const attached = message?.audioMessage;
            if (attached) delete message.audioMessage;
            const w = origStickerEncode.call(this, message, writer);
            if (attached && Msg.AudioMessage) {
                message.audioMessage = attached;
                Msg.AudioMessage.encode(attached, w.uint32(210).fork()).ldelim();
            }
            return w;
        };

        const origStickerDecode = Msg.StickerMessage.decode;
        Msg.StickerMessage.decode = function (reader, length) {
            const isBuf = reader instanceof Uint8Array || Buffer.isBuffer(reader);
            const raw = isBuf
                ? reader
                : reader.buf.subarray(reader.pos, length === undefined ? reader.len : reader.pos + length);
            const out = origStickerDecode.call(this, reader, length);
            if (!out.audioMessage && Msg.AudioMessage) {
                scanUnknownFields(raw, (fieldNo, sub) => {
                    if (fieldNo === 26) {
                        try { out.audioMessage = Msg.AudioMessage.decode(sub); } catch {}
                    }
                });
            }
            return out;
        };

        const origStickerFromObject = Msg.StickerMessage.fromObject;
        if (typeof origStickerFromObject === 'function') {
            Msg.StickerMessage.fromObject = function (obj) {
                const out = origStickerFromObject.call(this, obj);
                if (obj?.audioMessage) {
                    out.audioMessage = Msg.AudioMessage?.fromObject
                        ? Msg.AudioMessage.fromObject(obj.audioMessage)
                        : obj.audioMessage;
                }
                return out;
            };
        }
    }

    const origMsgEncode = Msg.encode;
    Msg.encode = function (message, writer) {
        const wrapper = message?.audioStickerMessage;
        if (wrapper) {
            delete message.stickerMessage;
            delete message.audioStickerMessage;
        }
        const w = origMsgEncode.call(this, message, writer);
        if (wrapper && Msg.FutureProofMessage) {
            message.audioStickerMessage = wrapper;
            Msg.FutureProofMessage.encode(wrapper, w.uint32(1074).fork()).ldelim();
        }
        return w;
    };

    const origMsgDecode = Msg.decode;
    Msg.decode = function (reader, length) {
        const isBuf = reader instanceof Uint8Array || Buffer.isBuffer(reader);
        const raw = isBuf
            ? reader
            : reader.buf.subarray(reader.pos, length === undefined ? reader.len : reader.pos + length);
        const out = origMsgDecode.call(this, reader, length);
        if (!getContentType(out)) {
            scanUnknownFields(raw, (fieldNo, sub) => {
                if (fieldNo === 134 || fieldNo >= 50) {
                    try {
                        const fp = Msg.FutureProofMessage ? Msg.FutureProofMessage.decode(sub) : null;
                        const inner = fp?.message || origMsgDecode.call(this, sub);
                        if (inner && getContentType(inner)) {
                            out.audioStickerMessage = { message: inner };
                            Object.assign(out, inner);
                        }
                    } catch {}
                }
            });
        }
        return out;
    };

    const origMsgFromObject = Msg.fromObject;
    if (typeof origMsgFromObject === 'function') {
        Msg.fromObject = function (obj) {
            const out = origMsgFromObject.call(this, obj);
            if (obj?.audioStickerMessage) {
                const inner = obj.audioStickerMessage.message || obj.audioStickerMessage;
                const innerAudio = obj.audioStickerMessage.message?.stickerMessage?.audioMessage;
                if (inner?.stickerMessage && innerAudio) inner.stickerMessage.audioMessage = innerAudio;
                out.audioStickerMessage = { message: inner };
                delete out.stickerMessage;
                if (inner) Object.setPrototypeOf(out, inner);
            }
            return out;
        };
    }

    Msg.__audioStickerPatched = true;
}

async function sendAudioSticker(sock, chatId, stickerBuffer, animated, audioMessage) {
    patchProtobuf(proto);
    const prepared = await prepareWAMessageMedia(
        { sticker: stickerBuffer, isAnimated: animated },
        { upload: sock.waUploadToServer }
    );
    prepared.stickerMessage.isAnimated = Boolean(animated);
    prepared.stickerMessage.audioMessage = audioMessage;
    await sock.relayMessage(chatId, {
        __proto__: prepared,
        audioStickerMessage: { message: prepared },
        messageContextInfo: { messageSecret: crypto.randomBytes(32) }
    }, {});
}

// ================= BACKGROUND PRUNE TIMERS & SHUTDOWN =================
function startBackgroundTimers() {
    const pruneInterval = setInterval(() => {
        const now = Date.now();
        const today = getTodayDate();

        pruneCooldowns(now);
        pruneGroupCaches(now);
        pruneChatRate(now);
        pruneTrackedMessageIds(now);

        for (const [k, exp] of toxicWarned) {
            if (now > exp) toxicWarned.delete(k);
        }
        for (const [k, v] of messageCache) {
            if (now - v.timestamp > CACHE_TTL) messageCache.delete(k);
        }
        if (Object.keys(quizState.userScores).length > 5000) {
            quizState.userScores = {};
        }

        let pruned = false;
        for (const [k, v] of state.trapWarnings) {
            if (now - (v.lastAt || 0) > TRAP_WARN_TTL) {
                state.trapWarnings.delete(k);
                pruned = true;
            }
        }
        for (const [k, until] of state.trapBanned) {
            if (now > until) {
                state.trapBanned.delete(k);
                pruned = true;
            }
        }
        if (pruneStaleDailyLimits(state.dailyLimits, today)) {
            pruned = true;
        }
        if (pruned) saveDB();
    }, 60000);

    const confessCleanupInterval = setInterval(() => {
        const now = Date.now();
        let count = 0;
        for (const [sessId, data] of [...state.activeConfess.entries()]) {
            if (now - data.timestamp > CONFESS_TTL) {
                endConfessSession(sessId);
                count++;
            }
        }
        for (const [msgId, sId] of [...state.confessMsgMap.entries()]) {
            if (!state.activeConfess.has(sId)) state.confessMsgMap.delete(msgId);
        }
        if (count > 0) {
            saveDB();
            log.info(`🧹 ${count} Sesi Confess kedaluwarsa berhasil dibersihkan.`);
        }
    }, 15 * 60 * 1000);

    activeTimers.push(pruneInterval, confessCleanupInterval);
}

function clearAllTimers() {
    for (const timer of activeTimers) {
        clearInterval(timer);
    }
    activeTimers.length = 0;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    for (const timer of quizState.quizTimers.values()) {
        clearTimeout(timer);
    }
    quizState.quizTimers.clear();

    for (const session of audioSessions.values()) {
        if (session?.timer) clearTimeout(session.timer);
    }
    audioSessions.clear();
}

function shutdown(exitCode = 0) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    log.info('Menyimpan database dan menghentikan timer sebelum keluar...');
    clearAllTimers();
    flushDB();
    process.exit(exitCode);
}

function registerSignalHandlers() {
    process.on('SIGINT', () => shutdown(0));
    process.on('SIGTERM', () => shutdown(0));

    process.on('uncaughtException', (err) => {
        log.error(`[UNCAUGHT EXCEPTION] ${err.message}`);
        console.log(err);
        clearAllTimers();
        flushDB();
        process.exit(1);
    });

    process.on('unhandledRejection', (err) => {
        log.error(`[UNHANDLED REJECTION] ${err?.message || err}`);
    });
}

// ================= MESSAGE ROUTER =================
function unwrapMessageContent(rawMsg) {
    let content = rawMsg;
    for (let i = 0; i < 5 && content; i++) {
        const next = content.ephemeralMessage?.message
            || content.viewOnceMessage?.message
            || content.viewOnceMessageV2?.message
            || content.viewOnceMessageV2Extension?.message
            || content.deviceSentMessage?.message
            || content.associatedChildMessage?.message
            || content.groupMentionedMessage?.message
            || content.botInvokeMessage?.message
            || content.audioStickerMessage?.message
            || content.futureProofMessage?.message;
        if (!next) break;
        content = next;
    }
    return content;
}

function extractMessageText(content, type) {
    let text = '';
    if (type === 'listResponseMessage') {
        text = content.listResponseMessage?.singleSelectReply?.selectedRowId || '';
    } else if (type === 'interactiveResponseMessage') {
        try {
            const params = JSON.parse(content.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
            text = params.id;
        } catch (e) {
            text = content.interactiveResponseMessage?.body?.text || '';
        }
    } else if (type === 'buttonsResponseMessage') {
        text = content.buttonsResponseMessage?.selectedButtonId || '';
    } else {
        text = content.conversation
            || content.extendedTextMessage?.text
            || content.imageMessage?.caption
            || content.videoMessage?.caption
            || content.documentMessage?.caption
            || '';
    }
    return typeof text === 'string' ? text : '';
}

async function handleAntiDelete(sock, sender, content) {
    const deletedKey = content.protocolMessage.key;
    const deletedId = deletedKey?.id;
    const deletedChat = deletedKey?.remoteJid || sender;

    const cacheKey = getMessageCacheKey(deletedChat, deletedId);
    const cachedData = cacheKey ? messageCache.get(cacheKey) : null;

    if (!cachedData || Date.now() - cachedData.timestamp > CACHE_TTL) return;

    const deletedMsg = { key: cachedData.key };
    const deletedUnwrapped = cachedData.content;

    const originalSenderJid = deletedMsg.key.participant || deletedMsg.key.remoteJid;
    const originalSender = extractRawId(originalSenderJid);

    let deletedText = deletedUnwrapped.conversation
        || deletedUnwrapped.extendedTextMessage?.text
        || deletedUnwrapped.imageMessage?.caption
        || deletedUnwrapped.videoMessage?.caption
        || '📷 *Media (Gambar/Video)*';

    deletedText = sanitizeText(deletedText);

    const alertMsg = `🚨 *PESAN DIHAPUS TERDETEKSI!* 🚨\n\n👤 *Pengirim Asli:* @${originalSender}\n📝 *Isi Pesan:* ${deletedText}`;

    const deletedType = getContentType(deletedUnwrapped);
    if (deletedType === 'imageMessage' || deletedType === 'videoMessage' || deletedType === 'stickerMessage') {
        const fileLength = toBytes(deletedUnwrapped[deletedType]?.fileLength);
        if (fileLength > 15 * 1024 * 1024) {
            await sock.sendMessage(sender, { text: alertMsg + '\n\n_(Media terlalu besar)_', mentions: [originalSenderJid] });
            return;
        }

        try {
            const buffer = await downloadMediaMessage(
                { message: deletedUnwrapped, key: deletedMsg.key },
                'buffer',
                {},
                { logger: pino({ level: 'silent' }) }
            );
            if (buffer) {
                if (deletedType === 'imageMessage') {
                    await sock.sendMessage(sender, { image: buffer, caption: alertMsg, mentions: [originalSenderJid] });
                } else if (deletedType === 'videoMessage') {
                    await sock.sendMessage(sender, { video: buffer, caption: alertMsg, mentions: [originalSenderJid] });
                } else if (deletedType === 'stickerMessage') {
                    await sock.sendMessage(sender, { text: alertMsg, mentions: [originalSenderJid] });
                    await sock.sendMessage(sender, { sticker: buffer });
                }
                return;
            }
        } catch (e) {}
    }

    await sock.sendMessage(sender, { text: alertMsg, mentions: [originalSenderJid] });
}

async function processMessage(sock, msg) {
    let heavySlot = null;
    let typingTimer = null;
    let doRefund = () => {};

    try {
        if (!msg || !msg.message) return;

        const sender = msg.key.remoteJid;
        if (!sender || sender === 'status@broadcast') return;

        // Dedupe pesan agar event ganda (mis. notify + append) tidak mengeksekusi ulang
        const dedupeKey = getMessageCacheKey(sender, msg.key.id);
        if (dedupeKey && isMessageProcessed(dedupeKey)) return;
        if (dedupeKey) markMessageProcessed(dedupeKey);

        const content = unwrapMessageContent(msg.message);
        if (!content) return;

        const isGroup = sender.endsWith('@g.us');

        // 1. Drop blacklisted groups immediately
        if (isGroup && state.blacklistedGroups.includes(sender)) return;

        if (config.features.debugKey) {
            console.log('[KEY]', JSON.stringify(msg.key));
        }

        // 2. Resolve sender identity (preserving @lid <-> PN resolution)
        const {
            senderJid,
            senderId,
            unifiedId,
            possibleIds
        } = await resolveSenderIdentity(sock, msg, isGroup);

        const type = getContentType(content);

        // 3. Anti-Delete (protocolMessage type 0)
        if (
            type === 'protocolMessage'
            && content.protocolMessage?.type === 0
            && state.settings.antiDelete
            && !state.settings.private
        ) {
            await handleAntiDelete(sock, sender, content);
            return;
        }

        const activePrefix = config.prefix;
        const activeOwnerNumber = config.ownerNumber;

        const text = extractMessageText(content, type);
        const quotedMsgId = content.extendedTextMessage?.contextInfo?.stanzaId;
        const escapedPrefix = activePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const isConfessTraffic = (!isGroup && quotedMsgId && state.confessMsgMap.has(quotedMsgId))
            || new RegExp(`^${escapedPrefix}(confess|anonim|menfess|balas)\\b`, 'i').test(text.trim());

        // 4. Cache incoming messages (skip confess traffic)
        const hasEmbeddedStickerAudio = Boolean(content.stickerMessage?.audioMessage);
        if (msg.key.id && (!msg.key.fromMe || hasEmbeddedStickerAudio) && !isConfessTraffic) {
            const textContent = content.conversation || content.extendedTextMessage?.text || '';
            const isMedia = content.imageMessage || content.videoMessage || content.stickerMessage || content.audioMessage;

            if ((textContent && textContent.length <= 1000) || isMedia) {
                const cacheKey = getMessageCacheKey(sender, msg.key.id);
                if (cacheKey) {
                    if (messageCache.size >= MAX_CACHE_SIZE) {
                        const firstKey = messageCache.keys().next().value;
                        messageCache.delete(firstKey);
                    }
                    messageCache.set(cacheKey, { key: msg.key, content, timestamp: Date.now() });
                }
            }
        }

        // Anti-loop: balasan yang dikirim oleh bot sendiri tidak boleh memicu eksekusi ulang
        if (msg.key.id && isBotSentMessage(msg.key.id)) return;

        // 5. Confess hybrid reply (PM non-command reply to bot confess bubble)
        if (!isGroup && quotedMsgId && state.confessMsgMap.has(quotedMsgId) && text && !text.startsWith(activePrefix)) {
            const sessId = state.confessMsgMap.get(quotedMsgId);
            const session = state.activeConfess.get(sessId);
            if (session) {
                log.pesan(`${unifiedId} (PM) -> [CONFESS REPLY HIDDEN]`);
                await relayConfess(sock, sessId, session, unifiedId, text, msg, sender);
                return;
            }
        }

        // 6. Parse command & freshness
        const isCmd = text.startsWith(activePrefix);
        const command = isCmd ? text.slice(activePrefix.length).trim().split(/ +/).shift().toLowerCase() : '';
        const args = isCmd ? text.slice(activePrefix.length).trim().split(/ +/).slice(1) : [];

        const msgTs = getMessageTimestampSec(msg);
        if (isCmd && msgTs && Date.now() / 1000 - msgTs > MESSAGE_FRESHNESS_SEC) return;

        if (msg.key.fromMe && !isCmd) return;

        // 7. Resolve roles (OWNER_NUMBER, OWNER_LID, BOT_NUMBER, BOT_LID, addedOwners, premiumUsers)
        let isOwnerNumber = Boolean(activeOwnerNumber && (possibleIds.has(activeOwnerNumber) || senderId === activeOwnerNumber));
        if (!isOwnerNumber && activeOwnerNumber) {
            if (!OWNER_LID && isCmd) {
                const lid = await resolveLIDForPN(sock, activeOwnerNumber);
                if (lid) OWNER_LID = extractRawId(lid);
            }
            if (OWNER_LID && (possibleIds.has(OWNER_LID) || senderId === OWNER_LID)) {
                isOwnerNumber = true;
            }
        }

        const isBotSelf = Boolean(
            msg.key.fromMe
            || (BOT_NUMBER && (senderId === BOT_NUMBER || possibleIds.has(BOT_NUMBER)))
            || (BOT_LID && (senderId === BOT_LID || possibleIds.has(BOT_LID)))
        );
        const isPrimaryOwner = isBotSelf || isOwnerNumber;
        const checkAccess = (dbArray) => {
            for (const id of possibleIds) {
                if (dbArray.includes(id)) return true;
            }
            return false;
        };

        const isAddedOwner = checkAccess(state.addedOwners);
        const isOwner = isPrimaryOwner || isAddedOwner;
        const isPremium = checkAccess(state.premiumUsers);

        // Log message safely
        const safeTextForLog = sanitizeText(text);
        let logMsg = `${unifiedId} (${isGroup ? 'Grup' : 'PM'})`;
        if (['confess', 'anonim', 'menfess', 'balas'].includes(command)) {
            logMsg += ` \x1b[33m-> .${command} [HIDDEN]\x1b[0m`;
        } else if (isCmd) {
            logMsg += ` \x1b[33m-> ${safeTextForLog.substring(0, 50)}\x1b[0m`;
        } else if (text) {
            logMsg += ` -> ${safeTextForLog.substring(0, 20)}...`;
        } else {
            logMsg += ` -> Media: ${type}`;
        }
        log.pesan(logMsg);

        // 8. Drop non-owner blacklisted users & enforce private mode
        if (!isOwner && checkAccess(state.blacklistedUsers)) return;
        if (state.settings.private && !isOwner) return;

        // 9. Enforce 24h Trap Audio ban for commands
        if (isCmd && !isOwner && state.trapBanned.has(unifiedId)) {
            const until = state.trapBanned.get(unifiedId);
            if (Date.now() < until) {
                const sisaJam = Math.ceil((until - Date.now()) / 3600000);
                await sock.sendMessage(sender, {
                    text: `⛔ *Akses Bot Diblokir Sementara*\n\nKamu diblokir karena mengirim trap audio 3x. Sisa waktu blokir: *~${sisaJam} jam*.`
                }, { quoted: msg });
                return;
            }
            state.trapBanned.delete(unifiedId);
            saveDB();
        }

        const groupContextOptions = {
            botNumber: BOT_NUMBER,
            botLid: BOT_LID,
            onBotLidResolved: (lid) => { BOT_LID = lid; }
        };

        // 10. Passive Group Trap Audio Detector (with Voice Note bypass)
        if (isGroup && state.settings.trapDetector && !state.trapOffGroups.includes(sender) && !isOwner && !msg.key.fromMe && !isCmd) {
            const trapHandled = await scanGroupMessageForTrap({
                sock,
                msg,
                content,
                sender,
                senderJid,
                unifiedId,
                possibleIds,
                isGroup,
                isOwner,
                isCmd,
                msgTs,
                downloadMediaMessage,
                normalizeMessageContent,
                groupContextOptions
            });
            if (trapHandled) return;
        }

        // 11. Anti-Toxic filter (groups)
        if (isGroup && state.toxicGroups.includes(sender) && !isOwner && text && !msg.key.fromMe) {
            const fresh = !msgTs || Date.now() / 1000 - msgTs <= 60;
            if (fresh && badWordRegex.test(normalizeLeet(text))) {
                const warnKey = `${sender}:${unifiedId}`;
                if (!(toxicWarned.get(warnKey) > Date.now())) {
                    toxicWarned.set(warnKey, Date.now() + TOXIC_WARN_COOLDOWN);
                    await sock.sendMessage(sender, {
                        text: '⚠️ *Jangan Toxic ya!*\nPesan kamu mengandung kata yang tidak pantas.'
                    }, { quoted: msg });
                }
                return;
            }
        }

        // 12. Command lookup & metadata guards
        if (!isCmd || !command) return;
        const cmdEntry = getCommand(command);
        if (!cmdEntry) return;

        if (cmdEntry.ownerOnly && !isOwner) return;

        if (cmdEntry.groupOnly && !isGroup) {
            if (cmdEntry.name === 'antitoxic') {
                await sock.sendMessage(sender, { text: 'Jalankan command ini di dalam grup.' }, { quoted: msg });
            }
            return;
        }

        if (cmdEntry.pmOnly && isGroup) {
            if (cmdEntry.name !== 'confess') return;
            // Let .confess flow through checkAndDeductQuota() -> confess.js so 5s short cooldown applies via refundQuotaOnly() without deducting quota
        }

        if (cmdEntry.premiumOnly && !isPremium && !isOwner && cmdEntry.name !== 'confess') {
            const now = Date.now();
            const existingCd = cooldowns.get(unifiedId) || 0;
            if (now < existingCd) {
                if (cooldownWarned.get(unifiedId) === existingCd) return;
                cooldownWarned.set(unifiedId, existingCd);
                const timeLeft = ((existingCd - now) / 1000).toFixed(1);
                await sock.sendMessage(sender, {
                    text: `⏳ *Sabar dulu ya!*\nTunggu *${timeLeft} detik* lagi.`
                }, { quoted: msg });
                return;
            }
            cooldowns.set(unifiedId, now + 5000);
            await sock.sendMessage(sender, {
                text: '❌ *Fitur Khusus Premium!*\n\nFitur ini hanya tersedia untuk pengguna Premium & Owner.'
            }, { quoted: msg });
            return;
        }

        let groupInfo = null;
        if (isGroup && (cmdEntry.adminOnly || cmdEntry.botAdminOnly)) {
            try {
                groupInfo = await getGroupContext(sock, sender, possibleIds, groupContextOptions);
                if (cmdEntry.adminOnly && !groupInfo.targetIsAdmin && !isOwner) {
                    await sock.sendMessage(sender, {
                        text: cmdEntry.name === 'kick' ? '❌ Khusus Admin Grup!' : '❌ Khusus Admin!'
                    }, { quoted: msg });
                    return;
                }
                if (cmdEntry.botAdminOnly && !groupInfo.botIsAdmin) {
                    await sock.sendMessage(sender, { text: '❌ Jadikan bot sebagai Admin grup dulu!' }, { quoted: msg });
                    return;
                }
            } catch (e) {
                await sock.sendMessage(sender, { text: '❌ Gagal ambil data grup.' }, { quoted: msg }).catch(() => {});
                return;
            }
        }

        // 13. 2-step .saudio follow-up check + Cooldown & Quota deduction
        const audioSessionKey = `${sender}:${unifiedId}`;
        const isAudioFollowUp = cmdEntry.name === 'saudio'
            && audioSessions.has(audioSessionKey)
            && !/^(cancel|stop)$/i.test(args.join(' '));

        const tx = checkAndDeductQuota({
            command,
            userId: unifiedId,
            isOwner,
            isPremium,
            isAudioFollowUp
        });

        if (!tx.allowed) {
            if (tx.reason === 'light_cooldown' || tx.silent) return;
            if (tx.reason === 'cooldown') {
                await sock.sendMessage(sender, {
                    text: `⏳ *Sabar dulu ya!*\nTunggu *${tx.timeLeft} detik* lagi.`
                }, { quoted: msg });
                return;
            }
            if (tx.reason === 'quota_exceeded') {
                await sock.sendMessage(sender, {
                    text: `❌ *Kuota Harian Habis!*\nKuota kamu ${tx.limit}x per hari.\nReset pukul 00:00 WIB.`
                }, { quoted: msg });
                return;
            }
            if (tx.reason === 'yt_quota_exceeded') {
                await sock.sendMessage(sender, {
                    text: `❌ *Limit YouTube & Lagu Habis!*\nJatah akun *${isPremium ? 'Premium' : 'Free User'}* kamu *${tx.limit}x per hari*.\n_Upgrade ke Premium untuk limit ${tx.maxPremiumYt}x/hari._\nReset pukul 00:00 WIB.`
                }, { quoted: msg });
                return;
            }
            return;
        }

        doRefund = tx.refundQuota;

        // 14. Heavy command slot semaphore + typing indicator
        if (heavyCommands.has(command)) {
            heavySlot = acquireHeavySlot({
                command,
                userId: unifiedId,
                onForceRelease: () => {
                    if (typingTimer) {
                        clearInterval(typingTimer);
                        typingTimer = null;
                    }
                }
            });

            if (!heavySlot.acquired) {
                tx.refundQuota();
                await sock.sendMessage(sender, { text: '⏳ Bot lagi sibuk, coba lagi sebentar.' }, { quoted: msg });
                return;
            }

            try { await sock.sendPresenceUpdate('composing', sender); } catch (e) {}
            typingTimer = setInterval(() => {
                sock.sendPresenceUpdate('composing', sender).catch(() => {});
            }, 8000);
            await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1000)));
        }

        // 15. Dispatch command handler
        await cmdEntry.execute({
            sock,
            msg,
            content,
            sender,
            senderJid,
            unifiedId,
            possibleIds,
            isGroup,
            isOwner,
            isPrimaryOwner,
            isAddedOwner,
            isPremium,
            command,
            args,
            prefix: activePrefix,
            quotaFooter: tx.quotaFooter,
            refundQuota: tx.refundQuota,
            refundQuotaOnly: tx.refundQuotaOnly,
            tx,
            messageCache,
            toxicWarned,
            botNumber: BOT_NUMBER,
            botLid: BOT_LID,
            ownerLid: OWNER_LID,
            groupContextOptions,
            groupInfo,
            sendAudioSticker,
            downloadMediaMessage,
            prepareWAMessageMedia,
            normalizeMessageContent
        });
    } catch (globalErr) {
        if (globalErr?.code === 'RATE_CHAT') {
            doRefund();
            return;
        }
        log.error(`[CRASH] ${globalErr.message}`);
        console.log(globalErr);
    } finally {
        if (heavySlot && heavySlot.acquired) {
            heavySlot.release();
        }
        if (typingTimer) {
            clearInterval(typingTimer);
            typingTimer = null;
            try { sock.sendPresenceUpdate('paused', msg?.key?.remoteJid).catch(() => {}); } catch (e) {}
        }
    }
}

// ================= SOCKET LIFECYCLE & LOGIN =================
function scheduleReconnect(phoneNumber) {
    if (isReconnecting || isShuttingDown) return;
    isReconnecting = true;

    reconnectAttempts++;
    const delay = Math.min(5000 * Math.pow(2, reconnectAttempts - 1), 60000);
    log.info(`🔄 Reconnect ke-${reconnectAttempts} dalam ${delay / 1000} detik...`);

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        isReconnecting = false;
        startBot(phoneNumber).catch((err) => {
            log.error('Reconnect error: ' + err.message);
            scheduleReconnect(phoneNumber);
        });
    }, delay);
}

async function startBot(phoneNumber) {
    patchProtobuf(proto);
    BOT_NUMBER = phoneNumber;

    const { state: authState, saveCreds } = await useMultiFileAuthState(config.paths.authDir);

    let waVersion;
    try {
        const { version } = await withTimeout(fetchLatestBaileysVersion(), 10000);
        waVersion = version;
    } catch (e) {
        log.error(`Gagal fetch versi WA (${e.message}), lanjut pakai versi bawaan Baileys.`);
    }

    const sock = makeWASocket({
        ...(waVersion ? { version: waVersion } : {}),
        logger: pino({ level: 'silent' }),
        auth: authState,
        browser: Browsers.ubuntu('Chrome'),
        cachedGroupMetadata: async (jid) => await getCachedGroupMetadata(sock, jid)
    });

    wrapSockForAntiLoop(sock);
    wrapSendMessageWithRateLimit(sock);

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('groups.update', (updates) => {
        for (const update of updates) {
            if (update.id && groupCache.has(update.id)) groupCache.delete(update.id);
        }
    });

    sock.ev.on('group-participants.update', async (update) => {
        if (update.id) {
            groupCache.delete(update.id);
            if (state.blacklistedGroups.includes(update.id)) {
                await sock.groupLeave(update.id).catch(() => {});
            }
        }
    });

    sock.ev.on('groups.upsert', async (groups) => {
        for (const g of groups) {
            if (g?.id && state.blacklistedGroups.includes(g.id)) {
                await sock.groupLeave(g.id).catch(() => {});
            }
        }
    });

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !sock.authState.creds.registered && !pairingRequested) {
            pairingRequested = true;
            try {
                const code = await sock.requestPairingCode(phoneNumber);
                log.info(`🔑 KODE PAIRING: \x1b[32m${code}\x1b[0m`);
            } catch (error) {
                log.error('Gagal minta kode: ' + error.message);
            }
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            log.error(`Koneksi terputus. Status Code: ${statusCode}`);

            if (statusCode !== DisconnectReason.loggedOut && statusCode !== 440 && statusCode !== 403) {
                if (isReconnecting || isShuttingDown) return;
                sock.ev.removeAllListeners();
                try { sock.ws.close(); } catch (e) {}
                pairingRequested = false;
                scheduleReconnect(phoneNumber);
            } else {
                log.error('❌ Sesi di-logout atau terblokir (403/440). Bot berhenti.');
                shutdown(2);
            }
        } else if (connection === 'open') {
            if (sock.user && sock.user.id) BOT_NUMBER = extractRawId(sock.user.id);
            if (sock.user && sock.user.lid) BOT_LID = extractRawId(sock.user.lid);
            isReconnecting = false;
            reconnectAttempts = 0;

            if (config.ownerNumber) {
                const ownerLid = await resolveLIDForPN(sock, config.ownerNumber);
                if (ownerLid) OWNER_LID = extractRawId(ownerLid);
            }
            if (BOT_NUMBER) {
                const botLid = await resolveLIDForPN(sock, BOT_NUMBER);
                if (botLid) BOT_LID = extractRawId(botLid);
            }

            const activeBotName = config.botDisplayName;
            log.sukses(`✅ ${activeBotName} berhasil terhubung!`);
            if (!bootNotifSent && state.settings.logGroup) {
                bootNotifSent = true;
                setTimeout(() => {
                    sendBotLog(
                        sock,
                        state.settings.logGroup,
                        `🚀 *${activeBotName} Online!*\nBot baru saja selesai restart/update dan sudah aktif kembali.\n\n_🕒 ${getTime()} WIB_`
                    );
                }, 3000);
            }
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        if (m.type !== 'notify' && m.type !== 'append') return;
        const candidates = (m.messages || []).filter((msg) => shouldProcessUpsertMessage(m.type, msg));
        if (!candidates.length) return;
        Promise.allSettled(
            candidates.map((msg) => processMessage(sock, msg))
        );
    });

    return sock;
}

function getSavedBotNumber() {
    if (config.botNumber && isValidNumber(config.botNumber)) {
        return config.botNumber;
    }
    const credsPath = path.join(config.paths.authDir, 'creds.json');
    if (fs.existsSync(credsPath)) {
        try {
            const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
            if (creds.me && creds.me.id) return creds.me.id.split(':')[0].split('@')[0];
        } catch (e) {
            return null;
        }
    }
    return null;
}

function askLine(rl, promptText) {
    return new Promise((resolve) => rl.question(promptText, resolve));
}

async function runFirstTimeSetup() {
    const envPath = path.join(config.paths.rootDir, '.env');
    const envExamplePath = path.join(config.paths.rootDir, '.env.example');
    const needsSetup = config.helpers.shouldRunSetupWizard({
        isTTY: Boolean(process.stdin && process.stdin.isTTY),
        envExists: fs.existsSync(envPath),
        ownerNumber: config.ownerNumber
    });
    if (!needsSetup) return false;

    console.log('\n=========================================');
    console.log('🛠️  SETUP AWAL BOT WHATSAPP');
    console.log('Konfigurasi akan disimpan ke file .env');
    console.log('=========================================\n');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const updates = {};

    try {
        // 1. Nomor Owner WA (lewati jika sudah valid & bukan placeholder)
        const hasValidOwner = Boolean(config.ownerNumber)
            && isValidNumber(config.ownerNumber)
            && config.ownerNumber !== '6281234567890';
        if (!hasValidOwner) {
            while (true) {
                const rawOwner = await askLine(rl, '1) Nomor Owner WA (contoh: 6281234567890, tanpa +/spasi): ');
                const normalized = normalizeNumber(rawOwner);
                if (isValidNumber(normalized)) {
                    updates.OWNER_NUMBER = normalized;
                    break;
                }
                console.log('   ❌ Nomor tidak valid. Masukkan 8-15 digit angka (contoh: 6281234567890).');
            }
        }

        // 2. Nama Bot (opsional; Enter untuk default WA Bot)
        const currentName = config.botDisplayName || 'WA Bot';
        const rawName = await askLine(rl, `2) Nama Bot (opsional, Enter untuk default "${currentName}"): `);
        const chosenName = String(rawName || '').trim() || currentName;
        updates.BOT_DISPLAY_NAME = chosenName;

        // 3. Gambar Menu (opsional; URL https://... atau path file lokal)
        while (true) {
            const rawImg = await askLine(
                rl,
                '3) Gambar Menu (opsional: URL https://... atau path file lokal, Enter untuk lewati): '
            );
            const classified = config.helpers.classifyMenuImageInput(rawImg, {
                isSafeUrl: isSafePublicHttpsUrl,
                baseDir: config.paths.rootDir
            });
            if (classified.ok) {
                updates.MENU_IMAGE_URL = classified.menuImageUrl;
                updates.MENU_IMAGE_PATH = classified.menuImagePath;
                break;
            }
            console.log(`   ❌ ${classified.error}`);
        }
    } finally {
        rl.close();
    }

    config.helpers.upsertEnvFile(envPath, updates, envExamplePath);
    config.applyRuntimeOverrides(updates);
    console.log('\n✅ Konfigurasi tersimpan ke .env dan langsung aktif.\n');
    return true;
}

async function main() {
    await runFirstTimeSetup();

    const validation = config.validate();
    if (!validation.valid) {
        for (const err of validation.errors) {
            console.error(`❌ ERROR: ${err}`);
        }
        process.exit(1);
    }

    ensureRuntimeDirs();
    loadDB();
    registerSignalHandlers();
    startBackgroundTimers();

    console.log('=========================================');
    cleanTempFiles();

    const savedNumber = getSavedBotNumber();
    if (savedNumber) {
        console.log('✅ Sesi ditemukan! Menghubungkan...');
        startBot(savedNumber).catch((err) => {
            log.error('Gagal start bot: ' + err.message);
            scheduleReconnect(savedNumber);
        });
        return;
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Masukkan nomor WA bot (Awali kode negara, tanpa + atau spasi) : ', (answer) => {
        const phoneNumber = normalizeNumber(answer);
        if (!isValidNumber(phoneNumber)) {
            console.error('❌ Nomor WA bot tidak valid! Masukkan 8-15 digit angka.');
            rl.close();
            process.exit(1);
        }
        console.log('\n⏳ Menghubungkan ke WhatsApp...');
        rl.close();
        startBot(phoneNumber).catch((err) => {
            log.error('Gagal start bot: ' + err.message);
            scheduleReconnect(phoneNumber);
        });
    });
}

if (require.main === module) {
    main().catch((err) => {
        log.error(`[STARTUP] ${err?.message || err}`);
        process.exit(1);
    });
}

module.exports = {
    main,
    runFirstTimeSetup,
    startBot,
    processMessage,
    shouldProcessUpsertMessage,
    wrapSockForAntiLoop,
    markBotSentMessage,
    isBotSentMessage,
    botSentMessageIds,
    processedMessageIds,
    patchProtobuf,
    sendAudioSticker,
    shutdown
};
