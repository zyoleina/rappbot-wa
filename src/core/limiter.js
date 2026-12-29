'use strict';

// ================= TIME, TEXT & LOGGER HELPERS =================
const getTime = () => new Date().toLocaleTimeString('id-ID', { hour12: false });

const getTodayDate = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });

const sanitizeText = (text) => (
    text
        ? String(text).replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '')
        : ''
);

const log = {
    info: (msg) => console.log(`\x1b[90m[${getTime()}]\x1b[0m \x1b[36m[INFO]\x1b[0m ${msg}`),
    pesan: (msg) => console.log(`\x1b[90m[${getTime()}]\x1b[0m \x1b[34m[PESAN]\x1b[0m ${msg}`),
    sukses: (msg) => console.log(`\x1b[90m[${getTime()}]\x1b[0m \x1b[32m[SUKSES]\x1b[0m ${msg}`),
    error: (msg) => console.log(`\x1b[90m[${getTime()}]\x1b[0m \x1b[31m[ERROR]\x1b[0m ${msg}`)
};

async function sendBotLog(sock, logGroupJid, text, skipChat = null) {
    if (!logGroupJid || logGroupJid === skipChat) return;
    try {
        await sock.sendMessage(logGroupJid, { text });
    } catch (e) {
        log.error(`[BotLog] Gagal kirim ke grup log: ${e.message}`);
    }
}

// ================= TIMEOUT & NETWORK SAFETY =================
const withTimeout = (promise, ms) => {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Timeout')), ms);
        })
    ]).finally(() => clearTimeout(timer));
};

async function fetchWithTimeout(url, options = {}, timeout = 15000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    let onExternalAbort;
    if (options.signal) {
        if (options.signal.aborted) {
            controller.abort();
        } else if (typeof AbortSignal.any !== 'function') {
            onExternalAbort = () => controller.abort();
            options.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
    }

    const signal = (options.signal && typeof AbortSignal.any === 'function')
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;

    try {
        const response = await fetch(url, {
            ...options,
            signal
        });
        if (!response.ok) throw new Error(`HTTP Error ${response.status}`);

        const wrapBody = (fn) => async () => {
            let bodyTimer;
            try {
                return await Promise.race([
                    fn(),
                    new Promise((_, reject) => {
                        bodyTimer = setTimeout(() => {
                            controller.abort();
                            reject(new Error('Body timeout'));
                        }, timeout);
                    })
                ]);
            } finally {
                clearTimeout(bodyTimer);
            }
        };
        response.json = wrapBody(response.json.bind(response));
        response.text = wrapBody(response.text.bind(response));

        return response;
    } catch (error) {
        if (error.name === 'AbortError' || error.message === 'Body timeout') {
            throw new Error('Koneksi API timeout.');
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
        if (options.signal && onExternalAbort) {
            options.signal.removeEventListener('abort', onExternalAbort);
        }
    }
}

function isSafePublicHttpsUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || ''));
        if (u.protocol !== 'https:') return false;
        const h = u.hostname.toLowerCase();
        if (
            h === 'localhost' ||
            h === '0.0.0.0' ||
            h === '::1' ||
            h === '[::1]' ||
            h.endsWith('.local') ||
            /^127\./.test(h) ||
            /^10\./.test(h) ||
            /^192\.168\./.test(h) ||
            /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) ||
            /^169\.254\./.test(h)
        ) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

// ================= CHAT-LEVEL RATE LIMITER =================
const CHAT_MSG_LIMIT = 15;
const CHAT_MSG_LIMIT_GROUP = 15;
const CHAT_MSG_WINDOW = 60 * 1000;
const CHAT_COOLDOWN = 30 * 1000;
const chatRate = new Map();

function checkChatRate(jid, now = Date.now()) {
    const limit = String(jid || '').endsWith('@g.us') ? CHAT_MSG_LIMIT_GROUP : CHAT_MSG_LIMIT;
    let data = chatRate.get(jid);
    if (!data) {
        data = { count: 0, windowStart: now, blockedUntil: 0 };
    }

    if (now < data.blockedUntil) {
        return { allowed: false, until: data.blockedUntil };
    }

    if (now - data.windowStart > CHAT_MSG_WINDOW) {
        data.count = 0;
        data.windowStart = now;
        data.blockedUntil = 0;
    }

    data.count++;

    if (data.count >= limit) {
        data.blockedUntil = now + CHAT_COOLDOWN;
        data.count = 0;
        data.windowStart = now + CHAT_COOLDOWN;
        chatRate.set(jid, data);
        return { allowed: true, justBlocked: true, until: data.blockedUntil };
    }

    chatRate.set(jid, data);
    return { allowed: true };
}

function pruneChatRate(now = Date.now()) {
    for (const [jid, data] of chatRate) {
        if (now >= data.blockedUntil && (now - data.windowStart) > CHAT_MSG_WINDOW) {
            chatRate.delete(jid);
        }
    }
}

function wrapSendMessageWithRateLimit(sock) {
    const originalSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, opts) => {
        const check = checkChatRate(jid);

        if (!check.allowed) {
            const left = Math.ceil((check.until - Date.now()) / 1000);
            log.info(`[RATE-CHAT] Drop → ${jid} (cooldown ${left}s)`);
            const err = new Error('RATE_CHAT');
            err.code = 'RATE_CHAT';
            throw err;
        }

        const result = await originalSend(jid, content, opts);

        if (check.justBlocked) {
            log.info(`[RATE-CHAT] ${jid} kena batas`);
            originalSend(jid, {
                text: `⏳ *Bot cooldown 30 detik*\n\nChat ini sudah menerima banyak pesan dari bot dalam 1 menit terakhir.\nBot istirahat sebentar biar nomor bot gak di-flag spam WhatsApp.\n\n_Coba lagi dalam 30 detik._`
            }).catch(() => {});
        }

        return result;
    };
    return sock;
}

// ================= HEAVY & TRAP CPU QUEUES =================
let activeHeavy = 0;
const MAX_HEAVY = 2;
const HEAVY_WATCHDOG_MS = 120000;

function acquireHeavySlot({ command = '', userId = '', watchdogMs = HEAVY_WATCHDOG_MS, onForceRelease = null } = {}) {
    if (activeHeavy >= MAX_HEAVY) {
        return { acquired: false, release: () => {} };
    }

    activeHeavy++;
    let released = false;

    const release = () => {
        if (released) return;
        released = true;
        clearTimeout(watchdogTimer);
        activeHeavy = Math.max(0, activeHeavy - 1);
    };

    const watchdogTimer = setTimeout(() => {
        if (!released) {
            release();
            log.error(`Slot heavy dilepas paksa (${command}, ${userId}).`);
            if (typeof onForceRelease === 'function') onForceRelease();
        }
    }, watchdogMs);

    return { acquired: true, release };
}

function getActiveHeavy() {
    return activeHeavy;
}

let activeTrapScans = 0;
const MAX_TRAP_SCANS = 1;
const MAX_TRAP_QUEUE = 3;
const trapScanQueue = [];

function runInTrapQueue(task) {
    if (activeTrapScans < MAX_TRAP_SCANS) {
        activeTrapScans++;
        return Promise.resolve()
            .then(task)
            .finally(() => {
                activeTrapScans--;
                const next = trapScanQueue.shift();
                if (next) next();
            });
    }
    if (trapScanQueue.length >= MAX_TRAP_QUEUE) return Promise.resolve();
    return new Promise((resolve, reject) => {
        trapScanQueue.push(() => {
            activeTrapScans++;
            Promise.resolve()
                .then(task)
                .then(resolve, reject)
                .finally(() => {
                    activeTrapScans--;
                    const next = trapScanQueue.shift();
                    if (next) next();
                });
        });
    });
}

function getTrapQueueState() {
    return {
        activeTrapScans,
        queued: trapScanQueue.length,
        maxTrapScans: MAX_TRAP_SCANS,
        maxTrapQueue: MAX_TRAP_QUEUE
    };
}

module.exports = {
    getTime,
    getTodayDate,
    sanitizeText,
    log,
    sendBotLog,
    withTimeout,
    fetchWithTimeout,
    isSafePublicHttpsUrl,
    CHAT_MSG_LIMIT,
    CHAT_MSG_LIMIT_GROUP,
    CHAT_MSG_WINDOW,
    CHAT_COOLDOWN,
    chatRate,
    checkChatRate,
    pruneChatRate,
    wrapSendMessageWithRateLimit,
    MAX_HEAVY,
    HEAVY_WATCHDOG_MS,
    acquireHeavySlot,
    getActiveHeavy,
    MAX_TRAP_SCANS,
    MAX_TRAP_QUEUE,
    runInTrapQueue,
    getTrapQueueState
};
