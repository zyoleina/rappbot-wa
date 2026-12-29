'use strict';

const { getTodayDate } = require('./limiter');
const db = require('./db');

function parseIntEnv(value, fallback, min = 0) {
    if (value === undefined || value === null || String(value).trim() === '') return fallback;
    const parsed = Number.parseInt(String(value).trim(), 10);
    if (!Number.isFinite(parsed) || parsed < min) return fallback;
    return parsed;
}

function loadAppConfig() {
    try {
        return require('../../config');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes("'dotenv'")) {
            return {
                quotas: {
                    free: parseIntEnv(process.env.MAX_FREE_QUOTA, 10, 0),
                    premium: parseIntEnv(process.env.MAX_PREMIUM_QUOTA, 40, 0),
                    owner: 9999,
                    freeYt: parseIntEnv(process.env.MAX_FREE_YT, 10, 0),
                    premiumYt: parseIntEnv(process.env.MAX_PREMIUM_YT, 25, 0),
                    ownerYt: 9999,
                    freeSaudio: parseIntEnv(process.env.MAX_FREE_SAUDIO, 5, 0),
                    premiumSaudio: parseIntEnv(process.env.MAX_PREMIUM_SAUDIO, 30, 0),
                    ownerSaudio: 9999,
                    freeConfess: 0,
                    premiumConfess: 5,
                    ownerConfess: 9999
                }
            };
        }
        throw err;
    }
}

const config = loadAppConfig();
const quotasCfg = config.quotas || {};

// ================= COOLDOWN & QUOTA CONSTANTS =================
const COOLDOWN_FREE = 45000;
const COOLDOWN_PREMIUM = 15000;
const COOLDOWN_OWNER = 2000;
const COOLDOWN_LIGHT = 3000;

const MAX_FREE_QUOTA = typeof quotasCfg.free === 'number' ? quotasCfg.free : 10;
const MAX_PREMIUM_QUOTA = typeof quotasCfg.premium === 'number' ? quotasCfg.premium : 40;
const MAX_OWNER_QUOTA = typeof quotasCfg.owner === 'number' ? quotasCfg.owner : 9999;

const MAX_FREE_SAUDIO = typeof quotasCfg.freeSaudio === 'number' ? quotasCfg.freeSaudio : 5;
const MAX_PREMIUM_SAUDIO = typeof quotasCfg.premiumSaudio === 'number' ? quotasCfg.premiumSaudio : 30;
const MAX_OWNER_SAUDIO = typeof quotasCfg.ownerSaudio === 'number' ? quotasCfg.ownerSaudio : 9999;

const MAX_FREE_YT = typeof quotasCfg.freeYt === 'number' ? quotasCfg.freeYt : 10;
const MAX_PREMIUM_YT = typeof quotasCfg.premiumYt === 'number' ? quotasCfg.premiumYt : 25;
const MAX_OWNER_YT = typeof quotasCfg.ownerYt === 'number' ? quotasCfg.ownerYt : 9999;

const MAX_FREE_CONFESS = typeof quotasCfg.freeConfess === 'number' ? quotasCfg.freeConfess : 0;
const MAX_PREMIUM_CONFESS = typeof quotasCfg.premiumConfess === 'number' ? quotasCfg.premiumConfess : 5;
const MAX_OWNER_CONFESS = typeof quotasCfg.ownerConfess === 'number' ? quotasCfg.ownerConfess : 9999;

const limitConfess = Object.freeze({
    free: MAX_FREE_CONFESS,
    premium: MAX_PREMIUM_CONFESS,
    owner: MAX_OWNER_CONFESS
});

// ================= COMMAND CATEGORIES =================
const ytCommands = new Set(['yt', 'ytmp4', 'ytmp3', 'yta', 'lagu', 'play', 'deezer']);

const quotaCommands = new Set([
    'ai', 'chatgpt', 'sticker', 'stiker', 's', 'toimage', 'toimg', 'brat', 'smeme',
    'tiktok', 'tt', 'ttmp3', 'removebg', 'rbg', 'hd', 'wow', 'rvo', 'leak'
]);

const spamCommands = new Set([
    'ai', 'chatgpt', 'sticker', 'stiker', 's', 'toimage', 'toimg', 'brat', 'smeme',
    'tiktok', 'tt', 'ttmp3', 'yt', 'ytmp4', 'ytmp3', 'yta', 'lagu', 'play', 'deezer',
    'removebg', 'rbg', 'lirik', 'waifu', 'meme', 'cekkhodam', 'khodam', 'jodoh',
    'quote', 'quotes', 'hd', 'wow', 'rvo', 'leak',
    'confess', 'anonim', 'menfess', 'saudio', 'audiosticker'
]);

const lightCommands = new Set([
    'menu', 'help', 'allmenu', 'menuall', 'ping', 'info', 'myid', 'id',
    'owner', 'instruksi', 'tutor', 'cara', 'panduan', 'limit', 'ceklimit', 'cekkuota',
    'balas', 'stop', 'block', 'tolakanonim', 'lapor'
]);

const heavyCommands = new Set([
    'ai', 'chatgpt', 'sticker', 'stiker', 's', 'toimage', 'toimg', 'brat', 'smeme',
    'tiktok', 'tt', 'ttmp3', 'yt', 'ytmp4', 'ytmp3', 'yta', 'lagu', 'play', 'deezer',
    'removebg', 'rbg', 'hd', 'lirik', 'wow', 'rvo', 'leak',
    'saudio', 'audiosticker'
]);

// ================= COOLDOWN STATE =================
const cooldowns = new Map();
const cooldownWarned = new Map();

// ================= ROLE LIMIT HELPERS =================
function getMainLimit({ isOwner = false, isPremium = false } = {}) {
    return isOwner ? MAX_OWNER_QUOTA : (isPremium ? MAX_PREMIUM_QUOTA : MAX_FREE_QUOTA);
}

function getYtLimit({ isOwner = false, isPremium = false } = {}) {
    return isOwner ? MAX_OWNER_YT : (isPremium ? MAX_PREMIUM_YT : MAX_FREE_YT);
}

function getSaudioLimit({ isOwner = false, isPremium = false } = {}) {
    return isOwner ? MAX_OWNER_SAUDIO : (isPremium ? MAX_PREMIUM_SAUDIO : MAX_FREE_SAUDIO);
}

function getConfessLimit({ isOwner = false, isPremium = false } = {}) {
    return isOwner ? limitConfess.owner : (isPremium ? limitConfess.premium : limitConfess.free);
}

function getCooldownDuration({ isOwner = false, isPremium = false } = {}) {
    return isOwner ? COOLDOWN_OWNER : (isPremium ? COOLDOWN_PREMIUM : COOLDOWN_FREE);
}

// ================= DAILY RESET HELPERS =================
function ensureTodayQuota(dailyLimits, userId, today = getTodayDate()) {
    const existing = dailyLimits[userId];
    if (!existing || existing.date !== today) {
        const fresh = { count: 0, confessCount: 0, saudioCount: 0, ytCount: 0, date: today };
        dailyLimits[userId] = fresh;
        return { record: fresh, wasReset: Boolean(existing) };
    }
    return { record: existing, wasReset: false };
}

function pruneStaleDailyLimits(dailyLimits, today = getTodayDate()) {
    let pruned = false;
    for (const id in dailyLimits) {
        if (dailyLimits[id]?.date !== today) {
            delete dailyLimits[id];
            pruned = true;
        }
    }
    return pruned;
}

function pruneCooldowns(now = Date.now()) {
    for (const [k, exp] of cooldowns) {
        if (now > exp) cooldowns.delete(k);
    }
    for (const [k, exp] of cooldownWarned) {
        if (now > exp) cooldownWarned.delete(k);
    }
}

// ================= REFUND LOGIC (IDEMPOTENT & CLAMPED >= 0) =================
function refundQuota(tx) {
    if (!tx) return false;
    const dailyLimits = tx.dailyLimits || db.state.dailyLimits;
    const saveDB = tx.saveDB || db.saveDB;
    const userRecord = dailyLimits[tx.userId];
    let dbChanged = false;

    if (tx.quotaDeducted && userRecord) {
        userRecord.count = Math.max(0, (userRecord.count || 0) - 1);
        dbChanged = true;
    }
    if (tx.saudioDeducted && userRecord) {
        userRecord.saudioCount = Math.max(0, (userRecord.saudioCount || 0) - 1);
        dbChanged = true;
    }
    if (tx.ytDeducted && userRecord) {
        userRecord.ytCount = Math.max(0, (userRecord.ytCount || 0) - 1);
        dbChanged = true;
    }
    if (tx.confessDeducted && userRecord) {
        userRecord.confessCount = Math.max(0, (userRecord.confessCount || 0) - 1);
        dbChanged = true;
    }

    tx.quotaDeducted = false;
    tx.saudioDeducted = false;
    tx.ytDeducted = false;
    tx.confessDeducted = false;

    if (dbChanged) saveDB();

    const cdMap = tx.cooldowns || cooldowns;
    if (tx.appliedCooldown && cdMap.get(tx.cooldownKey) === tx.appliedCooldown) {
        cdMap.delete(tx.cooldownKey);
    }
    tx.appliedCooldown = 0;

    return dbChanged;
}

function refundQuotaOnly(tx, now = Date.now()) {
    if (!tx) return false;
    const dailyLimits = tx.dailyLimits || db.state.dailyLimits;
    const saveDB = tx.saveDB || db.saveDB;
    const userRecord = dailyLimits[tx.userId];
    let dbChanged = false;

    if (tx.quotaDeducted && userRecord) {
        userRecord.count = Math.max(0, (userRecord.count || 0) - 1);
        dbChanged = true;
    }
    if (tx.ytDeducted && userRecord) {
        userRecord.ytCount = Math.max(0, (userRecord.ytCount || 0) - 1);
        dbChanged = true;
    }

    tx.quotaDeducted = false;
    tx.ytDeducted = false;

    if (dbChanged) saveDB();

    const cdMap = tx.cooldowns || cooldowns;
    const short = now + 5000;
    if (tx.appliedCooldown && cdMap.get(tx.cooldownKey) === tx.appliedCooldown && tx.appliedCooldown > short) {
        cdMap.set(tx.cooldownKey, short);
        tx.appliedCooldown = short;
    }

    return dbChanged;
}

// ================= DEDUCTION FLOW =================
function checkAndDeductQuota({
    command,
    userId,
    isOwner = false,
    isPremium = false,
    isAudioFollowUp = false,
    dailyLimits = db.state.dailyLimits,
    saveDB = db.saveDB,
    cooldownMap = cooldowns,
    cooldownWarnedMap = cooldownWarned,
    now = Date.now(),
    today = getTodayDate()
}) {
    const cooldownKey = userId;

    // 1. Light command cooldown
    if (lightCommands.has(command)) {
        const lk = `${userId}:light`;
        if (now < (cooldownMap.get(lk) || 0)) {
            return { allowed: false, reason: 'light_cooldown', silent: true };
        }
        if (!isOwner) cooldownMap.set(lk, now + COOLDOWN_LIGHT);
    }

    // 2. Spam command cooldown
    const userCooldown = cooldownMap.get(cooldownKey) || 0;
    if (spamCommands.has(command) && !isAudioFollowUp && now < userCooldown) {
        if (cooldownWarnedMap.get(cooldownKey) === userCooldown) {
            return { allowed: false, reason: 'cooldown', silent: true };
        }
        cooldownWarnedMap.set(cooldownKey, userCooldown);
        const timeLeft = ((userCooldown - now) / 1000).toFixed(1);
        return { allowed: false, reason: 'cooldown', silent: false, timeLeft };
    }

    const currentLimit = getMainLimit({ isOwner, isPremium });
    const currentYtLimit = getYtLimit({ isOwner, isPremium });

    let quotaData = dailyLimits[userId] || { count: 0, confessCount: 0, saudioCount: 0, ytCount: 0, date: today };
    let quotaDeducted = false;
    let ytDeducted = false;

    // 3. Main quota check & deduction
    if (quotaCommands.has(command)) {
        if (quotaData.date !== today) {
            quotaData = { count: 0, confessCount: 0, saudioCount: 0, ytCount: 0, date: today };
            dailyLimits[userId] = quotaData;
        }
        if ((quotaData.count || 0) >= currentLimit) {
            return { allowed: false, reason: 'quota_exceeded', limit: currentLimit };
        }
        quotaData.count = (quotaData.count || 0) + 1;
        dailyLimits[userId] = quotaData;
        saveDB();
        quotaDeducted = true;
    }

    // 4. YouTube / Music quota check & deduction
    if (ytCommands.has(command)) {
        if (quotaData.date !== today) {
            quotaData = { count: 0, confessCount: 0, saudioCount: 0, ytCount: 0, date: today };
            dailyLimits[userId] = quotaData;
        }
        if ((quotaData.ytCount || 0) >= currentYtLimit) {
            return {
                allowed: false,
                reason: 'yt_quota_exceeded',
                limit: currentYtLimit,
                maxPremiumYt: MAX_PREMIUM_YT
            };
        }
        quotaData.ytCount = (quotaData.ytCount || 0) + 1;
        dailyLimits[userId] = quotaData;
        saveDB();
        ytDeducted = true;
    }

    // 5. Apply spam cooldown
    let appliedCooldown = 0;
    if (spamCommands.has(command) && !isAudioFollowUp) {
        const duration = getCooldownDuration({ isOwner, isPremium });
        appliedCooldown = now + duration;
        cooldownMap.set(cooldownKey, appliedCooldown);
    }

    const quotaFooter = (quotaCommands.has(command) && !isOwner && quotaDeducted)
        ? `\n\n_📊 Sisa kuota kamu: ${Math.max(0, currentLimit - quotaData.count)}/${currentLimit}_`
        : '';

    const tx = {
        allowed: true,
        userId,
        cooldownKey,
        dailyLimits,
        saveDB,
        cooldowns: cooldownMap,
        quotaData,
        currentLimit,
        currentYtLimit,
        quotaDeducted,
        ytDeducted,
        saudioDeducted: false,
        confessDeducted: false,
        appliedCooldown,
        quotaFooter,
        refundQuota() {
            return refundQuota(tx);
        },
        refundQuotaOnly(refundNow) {
            return refundQuotaOnly(tx, refundNow);
        }
    };

    return tx;
}

function checkSaudioQuota({
    userId,
    isOwner = false,
    isPremium = false,
    dailyLimits = db.state.dailyLimits,
    today = getTodayDate()
}) {
    const limit = getSaudioLimit({ isOwner, isPremium });
    const existing = dailyLimits[userId];
    const used = (existing && existing.date === today) ? (existing.saudioCount || 0) : 0;
    const remaining = Math.max(0, limit - used);
    return { allowed: used < limit, limit, used, remaining };
}

function deductSaudioQuota({
    userId,
    isOwner = false,
    isPremium = false,
    dailyLimits = db.state.dailyLimits,
    saveDB = db.saveDB,
    tx = null,
    today = getTodayDate()
}) {
    const limit = getSaudioLimit({ isOwner, isPremium });
    const { record } = ensureTodayQuota(dailyLimits, userId, today);
    if ((record.saudioCount || 0) >= limit) {
        return { allowed: false, limit, remaining: 0 };
    }
    record.saudioCount = (record.saudioCount || 0) + 1;
    dailyLimits[userId] = record;
    saveDB();
    if (tx) tx.saudioDeducted = true;
    const remaining = Math.max(0, limit - record.saudioCount);
    const footer = !isOwner ? `\n\n_📊 Sisa limit Audio Sticker kamu: ${remaining}/${limit}_` : '';
    return { allowed: true, limit, used: record.saudioCount, remaining, footer };
}

function deductConfessQuota({
    userId,
    isOwner = false,
    isPremium = false,
    dailyLimits = db.state.dailyLimits,
    saveDB = db.saveDB,
    tx = null,
    today = getTodayDate()
}) {
    const limit = getConfessLimit({ isOwner, isPremium });
    const { record } = ensureTodayQuota(dailyLimits, userId, today);
    if ((record.confessCount || 0) >= limit) {
        return { allowed: false, limit, remaining: 0 };
    }
    record.confessCount = (record.confessCount || 0) + 1;
    dailyLimits[userId] = record;
    saveDB();
    if (tx) tx.confessDeducted = true;
    const remaining = Math.max(0, limit - record.confessCount);
    return { allowed: true, limit, used: record.confessCount, remaining };
}

module.exports = {
    COOLDOWN_FREE,
    COOLDOWN_PREMIUM,
    COOLDOWN_OWNER,
    COOLDOWN_LIGHT,
    MAX_FREE_QUOTA,
    MAX_PREMIUM_QUOTA,
    MAX_OWNER_QUOTA,
    MAX_FREE_SAUDIO,
    MAX_PREMIUM_SAUDIO,
    MAX_OWNER_SAUDIO,
    MAX_FREE_YT,
    MAX_PREMIUM_YT,
    MAX_OWNER_YT,
    MAX_FREE_CONFESS,
    MAX_PREMIUM_CONFESS,
    MAX_OWNER_CONFESS,
    limitConfess,
    ytCommands,
    quotaCommands,
    spamCommands,
    lightCommands,
    heavyCommands,
    cooldowns,
    cooldownWarned,
    getTodayDate,
    getMainLimit,
    getYtLimit,
    getSaudioLimit,
    getConfessLimit,
    getCooldownDuration,
    ensureTodayQuota,
    pruneStaleDailyLimits,
    pruneCooldowns,
    checkAndDeductQuota,
    checkSaudioQuota,
    deductSaudioQuota,
    deductConfessQuota,
    refundQuota,
    refundQuotaOnly
};
