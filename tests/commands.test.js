'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../config');
const commandsIndex = require('../src/commands');
const { computeJodoh } = require('../src/commands/fun');
const { resolveMemeFontPath } = require('../src/commands/media');
const { resolveMenuImage, buildMenuButtons, buildMenuFooter } = require('../src/commands/menu');
const { sanitizeUrlForLog, formatLaguTelemetry } = require('../src/commands/download');
const quota = require('../src/core/quota');
const db = require('../src/core/db');

const EXPECTED_COMMAND_MAP = {
    // owner.js (23 primary, 37 keys)
    setlog: [],
    update: ['changelog'],
    private: [],
    antidel: ['antidelete'],
    antitrap: ['trap', 'stikertrap', 'trapalert'],
    antitoxic: [],
    blgc: ['blacklistgc', 'bangc'],
    unblgc: ['unblacklistgc', 'unbangc'],
    listblgc: ['listblacklistgc'],
    bl: ['blacklist'],
    unbl: ['unblacklist'],
    listbl: ['listblacklist'],
    addtrap: [],
    deltrap: [],
    testtrap: [],
    resetwarn: ['resetperingatan'],
    resetlimit: [],
    addowner: [],
    delowner: [],
    listowner: [],
    addpremium: [],
    delpremium: [],
    listpremium: [],

    // group.js (3 primary, 3 keys)
    kick: [],
    tagall: [],
    hidetag: [],

    // media.js (8 primary, 15 keys)
    saudio: ['audiosticker'],
    sticker: ['stiker', 's'],
    smeme: [],
    brat: [],
    toimage: ['toimg'],
    removebg: ['rbg'],
    hd: [],
    leak: ['wow', 'rvo'],

    // download.js (5 primary, 10 keys)
    tiktok: ['tt'],
    ttmp3: [],
    yt: ['ytmp4'],
    ytmp3: ['yta'],
    lagu: ['play', 'deezer'],

    // ai_info.js (5 primary, 7 keys)
    ai: ['chatgpt'],
    lirik: [],
    ping: [],
    info: [],
    myid: ['id'],

    // confess.js (6 primary, 8 keys)
    confess: ['anonim', 'menfess'],
    balas: [],
    stop: [],
    block: [],
    tolakanonim: [],
    lapor: [],

    // fun.js (7 primary, 9 keys)
    meme: [],
    waifu: [],
    quote: ['quotes'],
    cekkhodam: ['khodam'],
    jodoh: [],
    tebak: [],
    jawab: [],

    // menu.js (5 primary, 13 keys)
    menu: ['help'],
    allmenu: ['menuall'],
    owner: [],
    instruksi: ['tutor', 'cara', 'panduan'],
    limit: ['ceklimit', 'cekkuota', 'listlimit']
};

test('registry: loads all 62 primary commands / 102 unique keys with zero duplicates and 100% bot.js parity', () => {
    const primaryList = commandsIndex.listCommands();
    const allKeys = commandsIndex.allCommandKeys();

    assert.equal(primaryList.length, 62);
    assert.equal(allKeys.length, 102);

    // Every expected primary command and every alias resolves to the canonical entry
    for (const [primaryName, aliases] of Object.entries(EXPECTED_COMMAND_MAP)) {
        const entry = commandsIndex.getCommand(primaryName);
        assert.ok(entry, `Missing primary command: ${primaryName}`);
        assert.equal(entry.name, primaryName);
        assert.equal(typeof entry.execute, 'function');
        assert.equal(typeof entry.ownerOnly, 'boolean');
        assert.equal(typeof entry.groupOnly, 'boolean');
        assert.equal(typeof entry.adminOnly, 'boolean');
        assert.equal(typeof entry.botAdminOnly, 'boolean');
        assert.ok(commandsIndex.VALID_QUOTA_TYPES.has(entry.quotaType));

        for (const alias of aliases) {
            const resolved = commandsIndex.getCommand(alias);
            assert.equal(resolved, entry, `Alias "${alias}" did not resolve to "${primaryName}"`);
        }
    }

    // Programmatic parity check against bot.legacy.js (when still present)
    const legacyPath = path.resolve(__dirname, '../bot.legacy.js');
    const botPath = fs.existsSync(legacyPath) ? legacyPath : path.resolve(__dirname, '../bot.js');
    if (fs.existsSync(botPath)) {
        const botSrc = fs.readFileSync(botPath, 'utf8');
        const botCommands = new Set();
        for (const m of botSrc.matchAll(/\bcommand\s*===\s*['"]([a-z0-9]+)['"]/g)) botCommands.add(m[1]);
        for (const m of botSrc.matchAll(/\[([^\]]+)\]\.includes\(command\)/g)) {
            for (const s of m[1].matchAll(/['"]([a-z0-9]+)['"]/g)) botCommands.add(s[1]);
        }
        assert.deepEqual([...allKeys].sort(), [...botCommands].sort());
    }
});

test('registry: throws fail-fast on duplicate command names or alias collisions', () => {
    const noop = async () => {};

    // Duplicate primary name
    assert.throws(
        () => commandsIndex.createRegistry([
            { name: 'ping', aliases: [], execute: noop },
            { name: 'ping', aliases: [], execute: noop }
        ]),
        /Duplicate command or alias "ping"/
    );

    // Alias colliding with existing primary name
    assert.throws(
        () => commandsIndex.createRegistry([
            { name: 'help', aliases: [], execute: noop },
            { name: 'menu', aliases: ['help'], execute: noop }
        ]),
        /Duplicate command or alias "help"/
    );

    // Alias colliding with another command's alias
    assert.throws(
        () => commandsIndex.createRegistry([
            { name: 'sticker', aliases: ['s'], execute: noop },
            { name: 'search', aliases: ['s'], execute: noop }
        ]),
        /Duplicate command or alias "s"/
    );

    // Self-duplicate alias inside same command
    assert.throws(
        () => commandsIndex.createRegistry([
            { name: 'foo', aliases: ['bar', 'bar'], execute: noop }
        ]),
        /Duplicate key "bar"/
    );
});

test('fun.jodoh: option (a) strips all owner symbol overrides and always uses pure RNG', async () => {
    const fixedRng = () => 0.41; // Math.floor(0.41 * 100) + 1 === 42

    // Even with trailing ~100, ^99, or --, computeJodoh uses pure RNG without forcing 92-100 or 1-12
    assert.equal(computeJodoh(['Alice', '&', 'Bob', '~100'], fixedRng).persen, 42);
    assert.equal(computeJodoh(['Alice', '&', 'Bob', '^99'], fixedRng).persen, 42);
    assert.equal(computeJodoh(['Alice', '&', 'Bob', '--'], fixedRng).persen, 42);

    // Execute command directly as isOwner: true and verify pure RNG output
    const sentMessages = [];
    const mockSock = {
        async sendMessage(jid, payload) {
            sentMessages.push({ jid, payload });
        }
    };
    const jodohCmd = commandsIndex.getCommand('jodoh');
    await jodohCmd.execute({
        sock: mockSock,
        msg: { key: { id: 'm1' } },
        sender: '6281234567890@s.whatsapp.net',
        isOwner: true,
        args: ['Alice', '&', 'Bob', '~100'],
        rng: fixedRng
    });
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].payload.text, /Persentase: \*42%\*/);
});

test('menu & media: instruksi/limit interpolate live quota constants and smeme resolves absolute font path', async () => {
    const sent = [];
    const mockSock = {
        async sendMessage(jid, payload) {
            sent.push(payload.text);
        }
    };

    const instruksiCmd = commandsIndex.getCommand('instruksi');
    await instruksiCmd.execute({
        sock: mockSock,
        msg: { key: { id: 'm2' } },
        sender: '6281234567890@s.whatsapp.net',
        prefix: '.'
    });
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0], /Audio Sticker: 2x/);
    assert.match(sent[0], new RegExp(`${quota.MAX_FREE_SAUDIO}x Audio Sticker`));
    assert.match(sent[0], new RegExp(`${quota.MAX_FREE_QUOTA}x Utama`));

    const limitCmd = commandsIndex.getCommand('limit');
    await limitCmd.execute({
        sock: mockSock,
        msg: { key: { id: 'm3' } },
        content: {},
        sender: '6281234567890@s.whatsapp.net',
        senderJid: '6281234567890@s.whatsapp.net',
        unifiedId: '6281234567890',
        isOwner: false,
        isPremium: false
    });
    assert.equal(sent.length, 2);
    assert.match(sent[1], new RegExp(`${quota.MAX_FREE_YT}x Free \\| ${quota.MAX_PREMIUM_YT}x Prem`));
    assert.match(sent[1], new RegExp(`${quota.MAX_FREE_SAUDIO}x Free \\| ${quota.MAX_PREMIUM_SAUDIO}x Prem`));

    const memeFont = resolveMemeFontPath();
    assert.ok(memeFont, 'should resolve meme font path');
    assert.equal(path.isAbsolute(memeFont), true, 'meme font path must be absolute, not CWD-relative');
    assert.equal(path.basename(memeFont).toLowerCase(), 'meme.ttf');
});

test('regression (Drift #4): .saudio does not increment saudioCount on buildAudioSticker error and rejects when exhausted', async () => {
    const saudioCmd = commandsIndex.getCommand('saudio');
    const today = quota.getTodayDate();
    const userId = '628000000999';
    const sender = `${userId}@s.whatsapp.net`;
    const sent = [];
    const mockSock = {
        async sendMessage(_jid, payload) {
            if (payload && payload.text) sent.push(payload.text);
        }
    };

    try {
        // Case 1: buildAudioSticker throws mid-build -> saudioCount stays 0
        db.state.dailyLimits[userId] = { count: 0, confessCount: 0, saudioCount: 0, ytCount: 0, date: today };
        let refundCalled = 0;
        await saudioCmd.execute({
            sock: mockSock,
            msg: { key: { id: 'sa1', remoteJid: sender } },
            sender,
            senderJid: sender,
            unifiedId: userId,
            possibleIds: new Set([userId]),
            isGroup: false,
            isOwner: false,
            isPremium: false,
            command: 'saudio',
            args: [],
            prefix: '.',
            refundQuota: () => { refundCalled++; },
            refundQuotaOnly: () => {},
            extractMedia: () => ({
                kind: 'image',
                seconds: 0,
                bytes: 1024,
                animated: false,
                download: async () => Buffer.from('fake-img')
            }),
            buildAudioSticker: async () => {
                throw new Error('ffmpeg crashed');
            }
        });
        assert.equal(db.state.dailyLimits[userId].saudioCount, 0, 'saudioCount must not increment when build fails');
        assert.equal(refundCalled, 1);

        // Case 2: saudioCount already at MAX_FREE_SAUDIO -> rejects before download/build
        db.state.dailyLimits[userId] = {
            count: 0,
            confessCount: 0,
            saudioCount: quota.MAX_FREE_SAUDIO,
            ytCount: 0,
            date: today
        };
        let downloadCalled = false;
        let buildCalled = false;
        let refundOnlyCalled = 0;
        await saudioCmd.execute({
            sock: mockSock,
            msg: { key: { id: 'sa2', remoteJid: sender } },
            sender,
            senderJid: sender,
            unifiedId: userId,
            possibleIds: new Set([userId]),
            isGroup: false,
            isOwner: false,
            isPremium: false,
            command: 'saudio',
            args: [],
            prefix: '.',
            refundQuota: () => {},
            refundQuotaOnly: () => { refundOnlyCalled++; },
            extractMedia: () => ({
                kind: 'image',
                seconds: 0,
                bytes: 1024,
                animated: false,
                download: async () => { downloadCalled = true; return Buffer.from('fake-img'); }
            }),
            buildAudioSticker: async () => {
                buildCalled = true;
                return Buffer.alloc(0);
            }
        });
        assert.equal(downloadCalled, false);
        assert.equal(buildCalled, false);
        assert.equal(refundOnlyCalled, 1);
        assert.equal(db.state.dailyLimits[userId].saudioCount, quota.MAX_FREE_SAUDIO);
        assert.match(sent[sent.length - 1], /Limit Audio Sticker Habis/);
    } finally {
        delete db.state.dailyLimits[userId];
        db.cancelSave();
    }
});

test('regression (Drift #1): group commands reuse ctx.groupInfo without calling getGroupContext a second time', async () => {
    let groupMetadataCalls = 0;
    const sent = [];
    const kicked = [];
    const mockSock = {
        user: { id: '628999000111:1@s.whatsapp.net' },
        async groupMetadata() {
            groupMetadataCalls++;
            throw new Error('groupMetadata should not be called when ctx.groupInfo is provided');
        },
        async sendMessage(_jid, payload) {
            sent.push(payload);
        },
        async groupParticipantsUpdate(_jid, targets, action) {
            kicked.push({ targets, action });
        }
    };

    const preFetchedGroupInfo = {
        meta: { id: '120363000123@g.us' },
        participants: [
            { id: '628999000111@s.whatsapp.net', admin: 'admin' },
            { id: '628111222333@s.whatsapp.net', admin: 'admin' },
            { id: '628444555666@s.whatsapp.net', admin: null }
        ],
        botIsAdmin: true,
        targetIsAdmin: true,
        targetParticipantJid: '628111222333@s.whatsapp.net',
        groupAdmins: ['628999000111@s.whatsapp.net', '628111222333@s.whatsapp.net'],
        botLid: null
    };

    const baseCtx = {
        sock: mockSock,
        msg: { key: { id: 'g1' } },
        content: {
            extendedTextMessage: {
                contextInfo: { mentionedJid: ['628444555666@s.whatsapp.net'] }
            }
        },
        sender: '120363000123@g.us',
        isGroup: true,
        isOwner: false,
        possibleIds: new Set(['628111222333']),
        args: ['halo'],
        prefix: '.',
        botNumber: '628999000111',
        groupInfo: preFetchedGroupInfo
    };

    await commandsIndex.getCommand('tagall').execute(baseCtx);
    await commandsIndex.getCommand('hidetag').execute(baseCtx);
    await commandsIndex.getCommand('kick').execute(baseCtx);

    assert.equal(groupMetadataCalls, 0);
    assert.equal(sent.length, 3);
    assert.deepEqual(kicked, [{ targets: ['628444555666@s.whatsapp.net'], action: 'remove' }]);
});

test('regression (Drift #2): .confess custom premium message is reachable and applies 5s short cooldown without deducting quota', async () => {
    const indexSrc = fs.readFileSync(path.resolve(__dirname, '../index.js'), 'utf8');
    assert.match(indexSrc, /cmdEntry\.premiumOnly && !isPremium && !isOwner && cmdEntry\.name !== 'confess'/);

    const userId = '628123000456';
    const localDaily = {};
    const localCd = new Map();
    const localWarned = new Map();
    const now = 500_000;

    const tx = quota.checkAndDeductQuota({
        command: 'confess',
        userId,
        isOwner: false,
        isPremium: false,
        dailyLimits: localDaily,
        saveDB: () => {},
        cooldownMap: localCd,
        cooldownWarnedMap: localWarned,
        now,
        today: '2026-12-29'
    });
    assert.equal(tx.allowed, true);
    assert.equal(localDaily[userId], undefined, 'confess check must not deduct main/yt quota');

    const sent = [];
    const mockSock = {
        async sendMessage(_jid, payload) {
            sent.push(payload.text);
        }
    };

    await commandsIndex.getCommand('confess').execute({
        sock: mockSock,
        msg: { key: { id: 'c1' } },
        sender: `${userId}@s.whatsapp.net`,
        unifiedId: userId,
        isGroup: false,
        isOwner: false,
        isPremium: false,
        args: ['628999888777', 'hai'],
        prefix: '.',
        tx,
        refundQuota: tx.refundQuota,
        refundQuotaOnly: () => tx.refundQuotaOnly(now)
    });

    assert.equal(sent.length, 1);
    assert.match(sent[0], /Fitur Anonim \(Two-Way Chat\) hanya tersedia untuk pengguna Premium & Owner/);
    assert.equal(localCd.get(userId), now + 5000, 'rejected free-user confess must enforce 5s short cooldown');
});

test('author credit, menu image fallback, and GitHub cta_url button layout', async () => {
    // 1. config.authorCredit is defined and frozen/immutable
    assert.ok(config.authorCredit);
    assert.equal(config.authorCredit.name, 'Raffasya Tsaqif A. (zyoleina)');
    assert.equal(config.authorCredit.githubUrl, 'https://github.com/zyoleina');
    assert.equal(Object.isFrozen(config.authorCredit), true);
    assert.throws(() => {
        config.authorCredit.githubUrl = 'https://example.com';
    }, TypeError);

    // 2. Missing MENU_IMAGE_PATH falls back cleanly without throwing
    const missingLocal = resolveMenuImage({
        menuImagePath: path.join(__dirname, 'does-not-exist-menu.jpg'),
        menuImageUrl: ''
    });
    assert.equal(missingLocal, null);

    const fallbackToUrl = resolveMenuImage({
        menuImagePath: path.join(__dirname, 'does-not-exist-menu.jpg'),
        menuImageUrl: 'https://example.com/banner.jpg'
    });
    assert.deepEqual(fallbackToUrl, { image: { url: 'https://example.com/banner.jpg' }, source: 'url' });

    // 3. GitHub cta_url button appears directly after Chat Owner, valid JSON, <= 3 CTAs, no quick_reply mixing
    const buttons = buildMenuButtons({
        prefix: '.',
        ownerNumber: '6281234567890',
        authorCredit: config.authorCredit
    });
    assert.equal(buttons.some((b) => b.name === 'quick_reply'), false);
    const ctaButtons = buttons.filter((b) => b.name === 'cta_url');
    assert.equal(ctaButtons.length, 2);
    assert.ok(ctaButtons.length <= 3);

    const ownerBtnIdx = buttons.findIndex((b) => b.name === 'cta_url' && b.buttonParamsJson.includes('wa.me/6281234567890'));
    const ghBtnIdx = buttons.findIndex((b) => b.name === 'cta_url' && b.buttonParamsJson.includes('github.com/zyoleina'));
    assert.ok(ownerBtnIdx >= 0);
    assert.equal(ghBtnIdx, ownerBtnIdx + 1, 'GitHub cta_url button should appear right after Chat Owner');

    const ghParams = JSON.parse(buttons[ghBtnIdx].buttonParamsJson);
    assert.equal(ghParams.url, 'https://github.com/zyoleina');
    assert.equal(ghParams.merchant_url, 'https://github.com/zyoleina');

    // 4. Plain-text .menu fallback, .owner, and .info include author GitHub credit
    const sent = [];
    const mockSock = {
        async sendMessage(_jid, payload) {
            sent.push(payload.text || payload.caption || '');
        }
    };
    const common = {
        sock: mockSock,
        msg: { key: { id: 'credit1' } },
        sender: '6281234567890@s.whatsapp.net',
        isPrimaryOwner: false,
        isAddedOwner: false,
        isPremium: false,
        prefix: '.'
    };
    await commandsIndex.getCommand('menu').execute(common);
    await commandsIndex.getCommand('owner').execute(common);
    await commandsIndex.getCommand('info').execute(common);

    assert.equal(sent.length, 3);
    for (const msgText of sent) {
        assert.ok(
            msgText.includes('_Base by zyoleina_\nhttps://github.com/zyoleina'),
            `Expected 2-line credit block in output, got: ${msgText}`
        );
    }

    // 5. Interactive .menu card footer is single-line without raw URL (GitHub button is right below)
    const footer = buildMenuFooter(config.authorCredit);
    assert.equal(footer, 'Pilih Kategori Menu • Base by zyoleina');
    assert.equal(footer.includes('https://'), false);
});

test('setup wizard helpers: .env upsert, wizard trigger, menu image classifier, and live runtime overrides', () => {
    const {
        formatEnvValue,
        upsertEnvContent,
        upsertEnvFile,
        shouldRunSetupWizard,
        classifyMenuImageInput
    } = config.helpers;

    // 1. formatEnvValue quotes paths with spaces using single quotes without escaping Windows backslashes
    assert.equal(formatEnvValue('6281299990000'), '6281299990000');
    assert.equal(
        formatEnvValue('C:\\Users\\My Name\\menu banner.jpg'),
        "'C:\\Users\\My Name\\menu banner.jpg'"
    );
    assert.equal(formatEnvValue("Rapp's Bot"), '"Rapp\'s Bot"');

    // 2. upsertEnvContent preserves unrelated keys & comments while updating/appending target keys
    const initial = [
        '# Bot config',
        'OWNER_NUMBER=6281234567890',
        'BOT_PREFIX=!',
        'REMOVEBG_API_KEY=keep-me',
        ''
    ].join('\n');
    const updated = upsertEnvContent(initial, {
        OWNER_NUMBER: '6281299990000',
        BOT_DISPLAY_NAME: 'My Custom Bot',
        MENU_IMAGE_PATH: 'C:\\Users\\My Name\\banner.jpg',
        MENU_IMAGE_URL: ''
    });
    assert.match(updated, /^# Bot config/m);
    assert.match(updated, /^OWNER_NUMBER=6281299990000$/m);
    assert.match(updated, /^BOT_PREFIX=!$/m);
    assert.match(updated, /^REMOVEBG_API_KEY=keep-me$/m);
    assert.match(updated, /^BOT_DISPLAY_NAME='My Custom Bot'$/m);
    assert.match(updated, /^MENU_IMAGE_PATH='C:\\Users\\My Name\\banner\.jpg'$/m);
    assert.match(updated, /^MENU_IMAGE_URL=$/m);

    // 3. upsertEnvFile creates cleanly in a temp dir (from template or scratch) and preserves existing keys
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wabot-env-test-'));
    try {
        const tmplPath = path.join(tmpDir, '.env.example');
        const envPath = path.join(tmpDir, '.env');
        const imgPath = path.join(tmpDir, 'my banner.png');
        fs.writeFileSync(tmplPath, '# Template\nOWNER_NUMBER=6281234567890\nMAX_FREE_YT=10\n', 'utf8');
        fs.writeFileSync(imgPath, Buffer.from('fake-png'));

        upsertEnvFile(envPath, { OWNER_NUMBER: '628111222333', BOT_DISPLAY_NAME: 'Test Bot' }, tmplPath);
        const created = fs.readFileSync(envPath, 'utf8');
        assert.match(created, /^# Template/m);
        assert.match(created, /^OWNER_NUMBER=628111222333$/m);
        assert.match(created, /^MAX_FREE_YT=10$/m);
        assert.match(created, /^BOT_DISPLAY_NAME='Test Bot'$/m);

        // 4. classifyMenuImageInput: URL, quoted local file, invalid inputs, empty skip
        assert.deepEqual(classifyMenuImageInput(''), {
            ok: true,
            kind: 'skip',
            menuImageUrl: '',
            menuImagePath: ''
        });
        assert.deepEqual(classifyMenuImageInput('https://example.com/banner.jpg'), {
            ok: true,
            kind: 'url',
            menuImageUrl: 'https://example.com/banner.jpg',
            menuImagePath: ''
        });
        assert.equal(classifyMenuImageInput('http://example.com/banner.jpg').ok, false);
        assert.equal(classifyMenuImageInput('https://localhost/banner.jpg').ok, false);

        const quotedDouble = classifyMenuImageInput(`"${imgPath}"`);
        assert.deepEqual(quotedDouble, {
            ok: true,
            kind: 'file',
            menuImageUrl: '',
            menuImagePath: imgPath
        });
        const quotedSingle = classifyMenuImageInput(`'${imgPath}'`);
        assert.deepEqual(quotedSingle, {
            ok: true,
            kind: 'file',
            menuImageUrl: '',
            menuImagePath: imgPath
        });
        assert.equal(classifyMenuImageInput(path.join(tmpDir, 'missing.png')).ok, false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5. shouldRunSetupWizard gating (TTY + missing .env or empty/placeholder owner)
    assert.equal(shouldRunSetupWizard({ isTTY: false, envExists: false, ownerNumber: '' }), false);
    assert.equal(shouldRunSetupWizard({ isTTY: true, envExists: false, ownerNumber: '628111222333' }), true);
    assert.equal(shouldRunSetupWizard({ isTTY: true, envExists: true, ownerNumber: '' }), true);
    assert.equal(shouldRunSetupWizard({ isTTY: true, envExists: true, ownerNumber: '6281234567890' }), true);
    assert.equal(shouldRunSetupWizard({ isTTY: true, envExists: true, ownerNumber: '628111222333' }), false);

    // 6. applyRuntimeOverrides updates live config while keeping authorCredit frozen & immutable
    const envKeys = ['OWNER_NUMBER', 'BOT_DISPLAY_NAME', 'MENU_IMAGE_URL', 'MENU_IMAGE_PATH'];
    const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const prevCfg = {
        ownerNumber: config.ownerNumber,
        botDisplayName: config.botDisplayName,
        ownerDisplayName: config.ownerDisplayName,
        stickerAuthor: config.stickerAuthor,
        menuImageUrl: config.api.menuImageUrl,
        menuImagePath: config.paths.menuImagePath
    };
    try {
        config.applyRuntimeOverrides({
            OWNER_NUMBER: '081299990000',
            BOT_DISPLAY_NAME: 'Live Override Bot',
            MENU_IMAGE_URL: 'https://example.com/live.jpg',
            MENU_IMAGE_PATH: ''
        });
        assert.equal(config.ownerNumber, '6281299990000');
        assert.equal(config.botDisplayName, 'Live Override Bot');
        assert.equal(config.ownerDisplayName, 'Owner Live Override Bot');
        assert.equal(config.api.menuImageUrl, 'https://example.com/live.jpg');
        assert.equal(config.paths.menuImagePath, '');
        assert.equal(config.authorCredit.githubUrl, 'https://github.com/zyoleina');
        assert.equal(Object.isFrozen(config.authorCredit), true);
    } finally {
        for (const k of envKeys) {
            if (prevEnv[k] === undefined) delete process.env[k];
            else process.env[k] = prevEnv[k];
        }
        config.ownerNumber = prevCfg.ownerNumber;
        config.botDisplayName = prevCfg.botDisplayName;
        config.ownerDisplayName = prevCfg.ownerDisplayName;
        config.stickerAuthor = prevCfg.stickerAuthor;
        config.api.menuImageUrl = prevCfg.menuImageUrl;
        config.paths.menuImagePath = prevCfg.menuImagePath;
    }
});

test('download.lagu: telemetry formatter sanitizes preview URL tokens and includes provider, bytes, and duration', () => {
    const cleanUrl = sanitizeUrlForLog('https://cdnt-preview.dzcdn.net/api/1/1/a/b/c.mp3?hdnea=exp=999~hmac=secret123#frag');
    assert.equal(cleanUrl, 'https://cdnt-preview.dzcdn.net/api/1/1/a/b/c.mp3');
    assert.doesNotMatch(cleanUrl, /secret123|hdnea|frag/);

    const line = formatLaguTelemetry({
        provider: 'deezer',
        mode: 'preview_fallback',
        sourceUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/a/b/c.mp3?hdnea=secret',
        bytes: 481200,
        trackDurationSec: 214,
        audioDurationSec: 30,
        elapsedMs: 620,
        fallbackReason: '\x1b[31myt-dlp timeout\x1b[0m'
    });
    assert.match(line, /provider=deezer/);
    assert.match(line, /mode=preview_fallback/);
    assert.match(line, /source=https:\/\/cdnt-preview\.dzcdn\.net\/api\/1\/1\/a\/b\/c\.mp3\b/);
    assert.doesNotMatch(line, /secret/);
    assert.match(line, /bytes=481200/);
    assert.match(line, /trackDuration=214s/);
    assert.match(line, /audioDuration=30s/);
    assert.match(line, /elapsed=620ms/);
    assert.match(line, /fallbackReason=yt-dlp timeout/);
});
