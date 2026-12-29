'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const { state, saveDB } = require('../core/db');
const { getGroupContext, extractRawId } = require('../core/group');
const { runInTrapQueue, withTimeout, log } = require('../core/limiter');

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
            const rootDir = path.resolve(__dirname, '..', '..');
            const envTmpDir = String(process.env.TMP_DIR || '').trim();
            const tmpDir = envTmpDir
                ? (path.isAbsolute(envTmpDir) ? envTmpDir : path.resolve(rootDir, envTmpDir))
                : path.join(rootDir, 'tmp');
            let ownerNumber = String(process.env.OWNER_NUMBER || '').replace(/\D/g, '');
            if (ownerNumber.startsWith('0')) ownerNumber = '62' + ownerNumber.slice(1);
            return {
                ownerNumber,
                pythonBin: String(process.env.PYTHON_BIN || '').trim() || 'python3',
                paths: {
                    tmpDir,
                    yamnetScript: path.join(__dirname, '../../scripts/yamnet_check.py')
                }
            };
        }
        throw err;
    }
}

const config = loadAppConfig();

// ================= CONSTANTS =================
const TRAP_WARN_MAX = 3;
const TRAP_BAN_DURATION = 24 * 3600 * 1000; // 24 jam ban dari fitur bot
const TRAP_MAX_AUDIO_BYTES = 5 * 1024 * 1024;

function getTmpDir() {
    return (config.paths && config.paths.tmpDir) || path.join(__dirname, '..', '..', 'tmp');
}

function getYamnetScriptPath() {
    return (config.paths && config.paths.yamnetScript) || path.join(__dirname, '../../scripts/yamnet_check.py');
}

function toBytes(val) {
    if (!val) return 0;
    if (typeof val === 'number') return val;
    if (typeof val === 'object' && typeof val.toNumber === 'function') return val.toNumber();
    return Number(val) || 0;
}

// ================= VOICE NOTE BYPASS & TARGET SELECTION =================
function selectTrapAudioTarget(rawMessage, fallbackContent = null, normalizeFn = baileysHelpers.normalizeMessageContent) {
    const norm = (typeof normalizeFn === 'function' && rawMessage ? normalizeFn(rawMessage) : null)
        || fallbackContent
        || rawMessage;
    const unwrapped = norm?.associatedChildMessage?.message
        || norm?.groupMentionedMessage?.message
        || norm?.botInvokeMessage?.message
        || norm?.audioStickerMessage?.message
        || norm?.futureProofMessage?.message
        || norm;
    const stPart = unwrapped?.stickerMessage;
    const embeddedAudio = stPart?.audioMessage || null;
    const directAudio = unwrapped?.audioMessage || null;
    const isVoiceNote = !embeddedAudio && Boolean(directAudio?.ptt);
    const targetAudio = isVoiceNote ? null : (embeddedAudio || directAudio);

    return {
        embeddedAudio,
        directAudio,
        isVoiceNote,
        targetAudio
    };
}

// ================= PCM EXTRACTION & FINGERPRINTING =================
async function extractPcm16k(buffer, ext = 'ogg') {
    const tmpDir = getTmpDir();
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const tag = crypto.randomBytes(6).toString('hex');
    const tmpPath = path.join(tmpDir, `aud_pcm_${tag}.${ext}`);
    try {
        await fs.promises.writeFile(tmpPath, buffer);
        const { stdout } = await execFileAsync(
            'ffmpeg',
            ['-v', 'error', '-i', tmpPath, '-vn', '-ac', '1', '-ar', '16000', '-t', '25', '-f', 's16le', 'pipe:1'],
            { encoding: 'buffer', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 }
        );
        return stdout;
    } finally {
        await fs.promises.unlink(tmpPath).catch(() => {});
    }
}

function getAudioFingerprint(pcmBuf) {
    return crypto.createHash('sha256').update(pcmBuf).digest('hex').slice(0, 32);
}

// ================= LAYER 3: ACOUSTIC PCM ANALYSIS =================
function analyzeAcousticPcm(pcm) {
    const totalSamples = Math.floor(pcm.length / 2);
    const frameSize = 320;
    const frameDbs = [];
    const frameZcrs = [];

    for (let i = 0; i + frameSize <= totalSamples; i += frameSize) {
        let sumSq = 0;
        let zeroCrossings = 0;
        let prev = pcm.readInt16LE(i * 2);

        for (let j = 0; j < frameSize; j++) {
            const s = pcm.readInt16LE((i + j) * 2);
            sumSq += s * s;
            if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) zeroCrossings++;
            prev = s;
        }

        const rms = Math.sqrt(sumSq / frameSize) / 32768;
        const db = rms > 1e-6 ? 20 * Math.log10(rms) : -99;
        frameDbs.push(db);
        frameZcrs.push(zeroCrossings / frameSize);
    }

    if (frameDbs.length < 40) return { trapped: false }; // < 0.8 detik

    const validDbs = frameDbs.filter((d) => d > -90);
    const maxDb = Math.max(...frameDbs);
    const meanDb = validDbs.length ? validDbs.reduce((a, b) => a + b, 0) / validDbs.length : -99;
    const dynamicJump = maxDb - meanDb;

    // Segmentasi pola napas & vokal berulang (desahan)
    let activeFrames = 0;
    let zcrSum = 0;
    let burstCount = 0;
    let currentBurst = 0;
    let currentPause = 0;

    for (let i = 0; i < frameDbs.length; i++) {
        const isVoiced = frameDbs[i] > -30;
        if (isVoiced) {
            activeFrames++;
            zcrSum += frameZcrs[i];
            if (currentBurst === 0 && (i === 0 || currentPause >= 6)) { // jeda napas >= 120ms
                burstCount++;
            }
            currentBurst++;
            currentPause = 0;
        } else {
            if (currentBurst > 0 && currentBurst < 15) {
                burstCount = Math.max(0, burstCount - 1);
            }
            currentBurst = 0;
            currentPause++;
        }
    }

    const activeRatio = activeFrames / frameDbs.length;
    const avgVoicedZcr = activeFrames > 0 ? zcrSum / activeFrames : 1;

    const durationSec = frameDbs.length * 0.02;
    const burstRate = durationSec > 0 ? burstCount / durationSec : 0;
    const isEarrape = maxDb >= -1.5 && meanDb > -13.5 && activeRatio > 0.85;
    const isJumpscare = maxDb >= -2.5 && meanDb <= -19.0 && dynamicJump >= 18.0;
    const isMoanPattern =
        durationSec >= 1.2 &&
        durationSec <= 14.0 &&
        maxDb >= -6.5 &&
        meanDb >= -18.5 &&
        avgVoicedZcr >= 0.022 &&
        avgVoicedZcr <= 0.075 &&
        activeRatio >= 0.30 &&
        activeRatio <= 0.78 &&
        burstCount >= 4 &&
        burstRate >= 0.55;

    if (isEarrape || isJumpscare || isMoanPattern) {
        const reason = isJumpscare
            ? 'Audio Jumpscare (Lonjakan Suara)'
            : (isEarrape ? 'Audio Earrape (Desibel Ekstrem)' : 'Pola Vokal/Desahan NSFW');
        return {
            trapped: true,
            reason,
            isEarrape,
            isJumpscare,
            isMoanPattern,
            metrics: { maxDb, meanDb, dynamicJump, activeRatio, avgVoicedZcr, burstCount, burstRate, durationSec }
        };
    }

    return { trapped: false };
}

function shouldFallbackToPython(err, primaryBin) {
    if (primaryBin !== 'python3') return false;
    const code = err && (err.code !== undefined ? err.code : err.status);
    return code === 'ENOENT' || code === 9009 || code === 49 || String(code) === '9009' || String(code) === '49';
}

async function runYamnetPython(pyScript, tmpPcm, primaryBin) {
    try {
        return await execFileAsync(primaryBin, [pyScript, tmpPcm], { timeout: 8000, killSignal: 'SIGKILL' });
    } catch (err) {
        if (shouldFallbackToPython(err, primaryBin)) {
            return await execFileAsync('python', [pyScript, tmpPcm], { timeout: 8000, killSignal: 'SIGKILL' });
        }
        throw err;
    }
}

// ================= 3-LAYER TRAP DETECTOR =================
async function isAudioTrap(buffer, ext = 'ogg', options = {}) {
    try {
        const pcm = await extractPcm16k(buffer, ext);
        if (!pcm || pcm.length < 16000) return { trapped: false }; // < 0.5 detik

        const hash = getAudioFingerprint(pcm);
        if (state.trapHashes.has(hash)) {
            log.info(`[TrapDetector] Cocok dengan Blacklist Hash (${hash})`);
            return { trapped: true, reason: 'Media Trap Terdaftar (Database Blacklist)', hash };
        }

        // Lapis 2: Cek via Python YAMNet lokal jika file yamnet_check.py tersedia
        const pyScript = options.yamnetScript || getYamnetScriptPath();
        if (pyScript && fs.existsSync(pyScript)) {
            const tmpDir = getTmpDir();
            await fs.promises.mkdir(tmpDir, { recursive: true });
            const tag = crypto.randomBytes(6).toString('hex');
            const tmpPcm = path.join(tmpDir, `yam_${tag}.pcm`);
            try {
                await fs.promises.writeFile(tmpPcm, pcm);
                const primaryBin = options.pythonBin || config.pythonBin || 'python3';
                const { stdout } = await runYamnetPython(pyScript, tmpPcm, primaryBin);
                const aiRes = JSON.parse(stdout.trim());
                if (aiRes?.trapped) {
                    state.trapHashes.add(hash);
                    saveDB();
                    log.info(`[TrapDetector] AI YAMNet deteksi ${aiRes.label} (${aiRes.score})`);
                    return { trapped: true, reason: `Konten Terlarang (AI YAMNet: ${aiRes.label})`, hash };
                }
            } catch (e) { /* Lanjut ke analisis akustik PCM jika python3/python/script gagal */ }
            finally {
                await fs.promises.unlink(tmpPcm).catch(() => {});
            }
        }

        // Lapis 3: Analisis Akustik Frame 20ms (320 sample @ 16kHz)
        const acoustic = analyzeAcousticPcm(pcm);
        if (acoustic.trapped) {
            if (acoustic.isEarrape || acoustic.isJumpscare) {
                state.trapHashes.add(hash);
                saveDB();
            }
            const m = acoustic.metrics;
            log.info(`[TrapDetector] ${acoustic.reason} ditolak! (Max: ${m.maxDb.toFixed(1)}dB, Mean: ${m.meanDb.toFixed(1)}dB, ZCR: ${m.avgVoicedZcr.toFixed(3)}, Burst: ${m.burstCount})`);
            return { trapped: true, reason: acoustic.reason, hash };
        }

        return { trapped: false };
    } catch (e) {
        return { trapped: false };
    }
}

// ================= VIOLATION ENFORCEMENT =================
async function handleTrapViolation(sock, sender, senderJid, unifiedId, possibleIds, msg, isGroup, reasonText, options = {}) {
    const warnKey = `${sender}:${unifiedId}`;
    const prev = state.trapWarnings.get(warnKey) || { count: 0, lastAt: 0 };
    const nextCount = prev.count + 1;
    state.trapWarnings.set(warnKey, { count: nextCount, lastAt: Date.now() });
    saveDB();

    const ownerNumber = options.ownerNumber || config.ownerNumber || '';
    let botIsAdmin = false;
    let groupAdmins = [];
    let targetParticipantJid = senderJid;

    if (isGroup) {
        try {
            const gInfo = await getGroupContext(sock, sender, possibleIds, options.groupContextOptions);
            botIsAdmin = gInfo.botIsAdmin;
            groupAdmins = gInfo.groupAdmins;
            if (gInfo.targetParticipantJid) {
                targetParticipantJid = gInfo.targetParticipantJid;
            }
        } catch (e) {
            log.error(`[TrapAction] Gagal cek metadata grup: ${e.message}`);
        }
    }

    log.info(`[TrapAction] Chat: ${sender} | Pelaku: ${unifiedId} | Peringatan: ${nextCount}/${TRAP_WARN_MAX} | BotAdmin: ${botIsAdmin}`);

    if (isGroup && botIsAdmin && msg?.key) {
        await sock.sendMessage(sender, { delete: msg.key }).catch((e) => {
            log.error(`[TrapAction] Gagal hapus pesan trap: ${e.message}`);
        });
    }

    const mentionJid = targetParticipantJid || senderJid || `${unifiedId}@s.whatsapp.net`;
    const mentionTag = extractRawId(mentionJid) || unifiedId;

    if (nextCount >= TRAP_WARN_MAX) {
        state.trapWarnings.delete(warnKey);
        saveDB();

        if (isGroup && botIsAdmin && targetParticipantJid) {
            await sock.sendMessage(sender, {
                text: `🚨 *PERINGATAN ${TRAP_WARN_MAX}/${TRAP_WARN_MAX} — BATAS TERLAMPAUI!*\n\n@${mentionTag} tetap mengirim ${reasonText} setelah diperingatkan ${TRAP_WARN_MAX} kali.\n_Mengeluarkan dari grup..._`,
                mentions: [mentionJid]
            }).catch((e) => log.error(`[TrapAction] Gagal kirim notif kick: ${e.message}`));

            await sock.groupParticipantsUpdate(sender, [targetParticipantJid], 'remove').catch((e) => {
                log.error(`[TrapAction] Gagal kick ${targetParticipantJid}: ${e.message}`);
            });
        } else if (isGroup) {
            state.trapBanned.set(unifiedId, Date.now() + TRAP_BAN_DURATION);
            saveDB();

            const adminTags = groupAdmins.map((a) => `@${extractRawId(a)}`).join(' ');
            const allMentions = [...new Set([mentionJid, ...groupAdmins])];

            try {
                await sock.sendMessage(sender, {
                    text: `🚨 *JANGAN DIKLIK / DIPUTAR! (PELANGGARAN ${TRAP_WARN_MAX}/${TRAP_WARN_MAX})*\n\n` +
                          `@${mentionTag} sudah ${TRAP_WARN_MAX}x mengirim ${reasonText}.\n` +
                          `⛔ *Sanksi Bot:* Akses bot diblokir selama 24 jam.\n\n` +
                          `👮‍♂️ *Lapor Admin Grup:* ${adminTags || 'Admin'}\n` +
                          `_Mohon admin hapus pesan ini atau tindak lanjuti pelakunya._`,
                    mentions: allMentions
                });
            } catch (e) {
                log.error(`[TrapAction] Gagal kirim laporan ke grup (kemungkinan grup dikunci admin): ${e.message}`);
                if (ownerNumber) {
                    await sock.sendMessage(ownerNumber + '@s.whatsapp.net', {
                        text: `🚨 *LAPORAN TRAP AUDIO (BOT BUKAN ADMIN)*\n\nPelaku: ${unifiedId}\nGrup: ${sender}\nJenis: ${reasonText}\nStatus: Akses bot diblokir 24 jam (bot gagal kirim peringatan karena grup dikunci).`
                    }).catch(() => {});
                }
            }
        } else {
            state.trapBanned.set(unifiedId, Date.now() + TRAP_BAN_DURATION);
            saveDB();
            await sock.sendMessage(sender, {
                text: `🚨 *PERINGATAN ${TRAP_WARN_MAX}/${TRAP_WARN_MAX} — BATAS TERLAMPAUI!*\n\nKamu sudah ${TRAP_WARN_MAX}x mengirim ${reasonText}. Akses bot diblokir selama 24 jam.`
            }).catch((e) => log.error(`[TrapAction] Gagal kirim notif ban PM: ${e.message}`));
        }
    } else {
        const headerWarning = (isGroup && !botIsAdmin)
            ? `⚠️ *JANGAN DIKLIK / DIPUTAR! — PERINGATAN (${nextCount}/${TRAP_WARN_MAX})*\n\n`
            : `⚠️ *PERINGATAN MEDIA TRAP (${nextCount}/${TRAP_WARN_MAX})*\n\n`;

        const penaltyNote = isGroup
            ? (botIsAdmin
                ? `_Pesan telah dihapus. Peringatan ke-${TRAP_WARN_MAX} akan otomatis di-kick dari grup._`
                : `_Peringatan ke-${TRAP_WARN_MAX} akan memblokir akses botmu 24 jam & men-tag semua admin grup._`)
            : `_Peringatan ke-${TRAP_WARN_MAX} akan memblokir akses botmu selama 24 jam._`;

        try {
            await sock.sendMessage(sender, {
                text: `${headerWarning}@${mentionTag}, pesanmu ditahan sistem keamanan grup!\n📌 *Alasan:* ${reasonText}\n\n${penaltyNote}`,
                mentions: [mentionJid]
            });
        } catch (e) {
            log.error(`[TrapAction] Gagal kirim peringatan ke ${sender}: ${e.message}`);
        }
    }
}

// ================= PASSIVE GROUP MESSAGE SCANNER =================
async function scanGroupMessageForTrap({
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
    downloadMediaMessage = baileysHelpers.downloadMediaMessage,
    normalizeMessageContent = baileysHelpers.normalizeMessageContent,
    groupContextOptions
}) {
    if (!isGroup || !state.settings.trapDetector || state.trapOffGroups.includes(sender) || isOwner || msg?.key?.fromMe || isCmd) {
        return false;
    }

    const fresh = !msgTs || Date.now() / 1000 - msgTs <= 60;
    if (!fresh) return false;

    const { embeddedAudio, targetAudio } = selectTrapAudioTarget(msg?.message, content, normalizeMessageContent);
    if (!targetAudio) return false;

    const aBytes = toBytes(targetAudio.fileLength);
    if (aBytes <= 0 || aBytes > TRAP_MAX_AUDIO_BYTES) return false;
    if (typeof downloadMediaMessage !== 'function') return false;

    let trapHandled = false;
    const silentLogger = typeof pinoFactory === 'function' ? pinoFactory({ level: 'silent' }) : undefined;

    await runInTrapQueue(async () => {
        try {
            const audioBuf = await withTimeout(
                downloadMediaMessage(
                    { message: { audioMessage: targetAudio }, key: msg.key },
                    'buffer',
                    {},
                    { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }
                ),
                20000
            );
            const trapCheck = audioBuf ? await isAudioTrap(audioBuf, 'ogg') : { trapped: false };
            if (trapCheck.trapped) {
                trapHandled = true;
                const label = embeddedAudio
                    ? `stiker bersuara tidak pantas (${trapCheck.reason})`
                    : `audio/VN tidak pantas (${trapCheck.reason})`;
                await handleTrapViolation(
                    sock,
                    sender,
                    senderJid,
                    unifiedId,
                    possibleIds,
                    msg,
                    isGroup,
                    label,
                    { groupContextOptions }
                );
            }
        } catch (e) {
            log.error(`[TrapDetector] Gagal unduh/proses audio: ${e.message}`);
        }
    });

    return trapHandled;
}

module.exports = {
    TRAP_WARN_MAX,
    TRAP_BAN_DURATION,
    TRAP_MAX_AUDIO_BYTES,
    selectTrapAudioTarget,
    extractPcm16k,
    getAudioFingerprint,
    analyzeAcousticPcm,
    isAudioTrap,
    handleTrapViolation,
    scanGroupMessageForTrap
};
