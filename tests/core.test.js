'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createDatabase, CONFESS_MSG_MAP_LIMIT } = require('../src/core/db');
const quota = require('../src/core/quota');
const group = require('../src/core/group');
const limiter = require('../src/core/limiter');

// ================= 1. DB TESTS =================
test('db: atomic write creates target file without leaving .tmp and preserves all keys across round-trip', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wabot-db-test-'));
    try {
        const nestedDbPath = path.join(tmpRoot, 'nested', 'data', 'database.json');
        const db1 = createDatabase({ dbPath: nestedDbPath, debounceMs: 50 });

        const now = Date.now();
        const today = limiter.getTodayDate();

        db1.state.premiumUsers.push('628111111111');
        db1.state.addedOwners.push('628222222222');
        db1.state.dailyLimits['628111111111'] = { count: 3, confessCount: 1, saudioCount: 2, ytCount: 4, date: today };
        db1.state.toxicGroups.push('120363000001@g.us');
        db1.state.blacklistedGroups.push('120363000002@g.us');
        db1.state.blacklistedUsers.push('628333333333');
        db1.state.trapOffGroups.push('120363000003@g.us');
        db1.state.trapWarnings.set('120363000001@g.us:628444444444', { count: 2, lastAt: now });
        db1.state.trapHashes.add('abcdef0123456789abcdef0123456789');
        db1.state.trapBanned.set('628555555555', now + 3600_000);
        db1.state.confessOptOut.add('628666666666');
        db1.state.confessBlocks.set('628777777777', new Set(['628888888888', '628999999999']));
        db1.state.activeConfess.set('conf_1', {
            sender: '628111111111',
            target: '628777777777',
            timestamp: now,
            targetReplied: true,
            lastSenderSend: now,
            lastTargetSend: now
        });
        db1.state.confessMsgMap.set('MSG_001', 'conf_1');
        db1.state.settings.private = true;
        db1.state.settings.antiDelete = false;
        db1.state.settings.trapDetector = false;
        db1.state.settings.logGroup = '120363000099@g.us';

        db1.flushDB();

        assert.equal(fs.existsSync(nestedDbPath), true, 'target database.json should exist');
        assert.equal(fs.existsSync(`${nestedDbPath}.tmp`), false, 'atomic rename should not leave .tmp behind');

        const rawJson = JSON.parse(fs.readFileSync(nestedDbPath, 'utf8'));
        const expectedTopKeys = [
            'premium', 'owners', 'limits', 'toxicGroups', 'blacklistedGroups',
            'blacklistedUsers', 'trapWarnings', 'trapHashes', 'trapBanned',
            'confessOptOut', 'confessBlocks', 'activeConfess', 'confessMsgMap',
            'trapOffGroups', 'settings'
        ].sort();
        assert.deepEqual(Object.keys(rawJson).sort(), expectedTopKeys);
        assert.deepEqual(
            Object.keys(rawJson.settings).sort(),
            ['antiDelete', 'logGroup', 'private', 'trapDetector']
        );

        // Round-trip into a fresh DB instance
        const db2 = createDatabase({ dbPath: nestedDbPath, debounceMs: 50 });
        db2.loadDB(now, today);

        assert.deepEqual(db2.state.premiumUsers, ['628111111111']);
        assert.deepEqual(db2.state.addedOwners, ['628222222222']);
        assert.deepEqual(db2.state.dailyLimits['628111111111'], { count: 3, confessCount: 1, saudioCount: 2, ytCount: 4, date: today });
        assert.deepEqual(db2.state.toxicGroups, ['120363000001@g.us']);
        assert.deepEqual(db2.state.blacklistedGroups, ['120363000002@g.us']);
        assert.deepEqual(db2.state.blacklistedUsers, ['628333333333']);
        assert.deepEqual(db2.state.trapOffGroups, ['120363000003@g.us']);
        assert.deepEqual(db2.state.trapWarnings.get('120363000001@g.us:628444444444'), { count: 2, lastAt: now });
        assert.equal(db2.state.trapHashes.has('abcdef0123456789abcdef0123456789'), true);
        assert.equal(db2.state.trapBanned.get('628555555555'), now + 3600_000);
        assert.equal(db2.state.confessOptOut.has('628666666666'), true);
        assert.deepEqual([...db2.state.confessBlocks.get('628777777777')].sort(), ['628888888888', '628999999999']);
        assert.equal(db2.state.activeConfess.get('conf_1').targetReplied, true);
        assert.equal(db2.state.confessMsgMap.get('MSG_001'), 'conf_1');
        assert.deepEqual(db2.state.settings, {
            private: true,
            antiDelete: false,
            trapDetector: false,
            logGroup: '120363000099@g.us'
        });

        db1.cancelSave();
        db2.cancelSave();
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('db: confessMsgMap caps to last 1000 entries on serialization and saveDB debounces writes', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wabot-db-cap-'));
    try {
        const dbPath = path.join(tmpRoot, 'database.json');
        const db = createDatabase({ dbPath, debounceMs: 40 });
        for (let i = 1; i <= 1050; i++) {
            db.state.confessMsgMap.set(`msg_${i}`, 'conf_1');
        }
        const serialized = db.dbData();
        const keys = Object.keys(serialized.confessMsgMap);
        assert.equal(keys.length, CONFESS_MSG_MAP_LIMIT);
        assert.equal(keys[0], 'msg_51');
        assert.equal(keys[keys.length - 1], 'msg_1050');

        db.saveDB();
        assert.equal(fs.existsSync(dbPath), false, 'debounced write should not run synchronously');
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(fs.existsSync(dbPath), true, 'debounced write should complete after delay');
        assert.equal(fs.existsSync(`${dbPath}.tmp`), false);
        db.cancelSave();
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

// ================= 2. QUOTA TESTS =================
test('quota: defaults match config (MAX_FREE_YT=10, main/saudio/confess limits)', () => {
    assert.equal(quota.MAX_FREE_QUOTA, 10);
    assert.equal(quota.MAX_PREMIUM_QUOTA, 40);
    assert.equal(quota.MAX_OWNER_QUOTA, 9999);
    assert.equal(quota.MAX_FREE_YT, 10);
    assert.equal(quota.MAX_PREMIUM_YT, 25);
    assert.equal(quota.MAX_OWNER_YT, 9999);
    assert.equal(quota.MAX_FREE_SAUDIO, 5);
    assert.equal(quota.MAX_PREMIUM_SAUDIO, 30);
    assert.equal(quota.MAX_OWNER_SAUDIO, 9999);
    assert.equal(quota.getConfessLimit({ isOwner: false, isPremium: false }), 0);
    assert.equal(quota.getConfessLimit({ isOwner: false, isPremium: true }), 5);
    assert.equal(quota.getConfessLimit({ isOwner: true, isPremium: false }), 9999);
});

test('quota: daily reset clears stale date entries and deducts cleanly', () => {
    const dailyLimits = {
        userA: { count: 10, ytCount: 10, saudioCount: 5, confessCount: 5, date: '2020-01-01' },
        userB: { count: 2, ytCount: 1, saudioCount: 0, confessCount: 0, date: '2026-12-29' }
    };
    const localCooldowns = new Map();
    const localWarned = new Map();
    let saves = 0;

    const tx = quota.checkAndDeductQuota({
        command: 'sticker',
        userId: 'userA',
        isOwner: false,
        isPremium: false,
        dailyLimits,
        saveDB: () => { saves++; },
        cooldownMap: localCooldowns,
        cooldownWarnedMap: localWarned,
        now: 100000,
        today: '2026-12-29'
    });

    assert.equal(tx.allowed, true);
    assert.equal(dailyLimits.userA.date, '2026-12-29');
    assert.equal(dailyLimits.userA.count, 1);
    assert.equal(dailyLimits.userA.ytCount, 0);
    assert.equal(saves, 1);

    // Prune stale dates across entire map
    dailyLimits.staleUser = { count: 5, date: '2020-01-01' };
    const pruned = quota.pruneStaleDailyLimits(dailyLimits, '2026-12-29');
    assert.equal(pruned, true);
    assert.equal(dailyLimits.staleUser, undefined);
    assert.ok(dailyLimits.userB);
});

test('quota: refundQuota and refundQuotaOnly are idempotent and never drop counters below 0', () => {
    const dailyLimits = {
        u1: { count: 0, ytCount: 0, saudioCount: 0, confessCount: 0, date: '2026-12-29' }
    };
    const localCooldowns = new Map();
    const localWarned = new Map();
    let saves = 0;
    const saveDB = () => { saves++; };

    const tx = quota.checkAndDeductQuota({
        command: 'yt',
        userId: 'u1',
        dailyLimits,
        saveDB,
        cooldownMap: localCooldowns,
        cooldownWarnedMap: localWarned,
        now: 50000,
        today: '2026-12-29'
    });

    assert.equal(tx.allowed, true);
    assert.equal(dailyLimits.u1.ytCount, 1);
    assert.equal(localCooldowns.has('u1'), true);

    // First refund restores counter to 0 and clears cooldown
    tx.refundQuota();
    assert.equal(dailyLimits.u1.ytCount, 0);
    assert.equal(localCooldowns.has('u1'), false);

    // Second refund MUST be a no-op (no double-refund, never < 0)
    const savesBefore = saves;
    tx.refundQuota();
    assert.equal(dailyLimits.u1.ytCount, 0);
    assert.equal(saves, savesBefore);

    // Even if counter was externally reset to 0 before refunding, clamp at 0
    const tx2 = quota.checkAndDeductQuota({
        command: 'brat',
        userId: 'u1',
        dailyLimits,
        saveDB,
        cooldownMap: localCooldowns,
        cooldownWarnedMap: localWarned,
        now: 60000,
        today: '2026-12-29'
    });
    dailyLimits.u1.count = 0;
    tx2.refundQuotaOnly(60000);
    assert.equal(dailyLimits.u1.count, 0);
    assert.equal(localCooldowns.get('u1'), 65000);
    tx2.refundQuotaOnly(60000);
    assert.equal(dailyLimits.u1.count, 0);
});

// ================= 3. GROUP & LID TESTS =================
test('group: extractRawId and getParticipantIdSet handle @s.whatsapp.net and @lid inputs cleanly', () => {
    assert.equal(group.extractRawId('6281234567890@s.whatsapp.net'), '6281234567890');
    assert.equal(group.extractRawId('6281234567890:12@s.whatsapp.net'), '6281234567890');
    assert.equal(group.extractRawId('184567890123456@lid'), '184567890123456');
    assert.equal(group.extractRawId('184567890123456:4@lid'), '184567890123456');
    assert.equal(group.extractRawId('6281234567890'), '6281234567890');
    assert.equal(group.extractRawId(''), '');
    assert.equal(group.extractRawId(null), '');

    const pSet = group.getParticipantIdSet({
        id: '184567890123456:2@lid',
        jid: '6281234567890@s.whatsapp.net',
        phoneNumber: '6281234567890:0@s.whatsapp.net',
        pn: '6281234567890@s.whatsapp.net'
    });
    assert.deepEqual([...pSet].sort(), ['184567890123456', '6281234567890']);

    assert.equal(group.normalizeNumber('0812-3456-7890'), '6281234567890');
    assert.equal(group.isValidNumber('6281234567890'), true);
    assert.equal(group.isValidNumber('12345'), false);
});

test('group: getGroupContext preserves @lid <-> PN fallback resolution via signalRepository.lidMapping', async () => {
    group.groupCache.clear();
    group.pnCache.clear();

    let metadataCalls = 0;
    const mockSock = {
        user: { id: '628999000111:1@s.whatsapp.net' },
        signalRepository: {
            lidMapping: {
                async getLIDForPN(pnJid) {
                    if (pnJid === '628999000111@s.whatsapp.net') return '999000111@lid';
                    return null;
                },
                async getPNForLID(lidJid) {
                    if (lidJid === '777888999@lid') return '628777888999@s.whatsapp.net';
                    return null;
                }
            }
        },
        async groupMetadata() {
            metadataCalls++;
            return {
                id: '120363999@g.us',
                participants: [
                    { id: '999000111@lid', admin: 'admin' },
                    { id: '777888999@lid', admin: 'superadmin' }
                ]
            };
        }
    };

    const ctx = await group.getGroupContext(mockSock, '120363999@g.us', new Set(['628777888999']), {
        botNumber: '628999000111'
    });

    assert.equal(metadataCalls, 1);
    assert.equal(ctx.botIsAdmin, true);
    assert.equal(ctx.targetIsAdmin, true);
    assert.equal(ctx.targetParticipantJid, '777888999@lid');
    assert.equal(ctx.botLid, '999000111');
    assert.equal(group.pnCache.get('777888999@lid')?.jid, '628777888999@s.whatsapp.net');

    group.groupCache.clear();
    group.pnCache.clear();
});

// ================= 4. LIMITER TESTS =================
test('limiter: checkChatRate enforces 15 msgs/window and withTimeout/sanitizeText/runInTrapQueue work', async () => {
    limiter.chatRate.clear();
    const jid = '120363111@g.us';
    const baseNow = 1_000_000;

    for (let i = 1; i < limiter.CHAT_MSG_LIMIT_GROUP; i++) {
        const res = limiter.checkChatRate(jid, baseNow + i);
        assert.equal(res.allowed, true);
        assert.equal(Boolean(res.justBlocked), false);
    }

    const trigger = limiter.checkChatRate(jid, baseNow + 15);
    assert.equal(trigger.allowed, true);
    assert.equal(trigger.justBlocked, true);

    const blocked = limiter.checkChatRate(jid, baseNow + 16);
    assert.equal(blocked.allowed, false);

    // sanitizeText strips ANSI escape codes
    assert.equal(limiter.sanitizeText('\x1b[31mERROR\x1b[0m hello'), 'ERROR hello');

    // withTimeout resolves fast & rejects slow
    assert.equal(await limiter.withTimeout(Promise.resolve('ok'), 200), 'ok');
    await assert.rejects(
        limiter.withTimeout(new Promise((r) => setTimeout(r, 200)), 25),
        /Timeout/
    );

    // runInTrapQueue serializes tasks (max concurrency 1)
    let concurrent = 0;
    let peak = 0;
    const makeTask = (val) => () => new Promise((resolve) => {
        concurrent++;
        peak = Math.max(peak, concurrent);
        setTimeout(() => {
            concurrent--;
            resolve(val);
        }, 15);
    });
    const results = await Promise.all([
        limiter.runInTrapQueue(makeTask('a')),
        limiter.runInTrapQueue(makeTask('b')),
        limiter.runInTrapQueue(makeTask('c'))
    ]);
    assert.equal(peak, 1);
    assert.deepEqual(results, ['a', 'b', 'c']);

    limiter.chatRate.clear();
});
