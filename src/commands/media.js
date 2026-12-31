'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const {
    checkSaudioQuota,
    deductSaudioQuota,
    refundQuota: coreRefundQuota,
    refundQuotaOnly: coreRefundQuotaOnly
} = require('../core/quota');
const { withTimeout, fetchWithTimeout, isSafePublicHttpsUrl, log } = require('../core/limiter');
const { isAudioTrap, handleTrapViolation } = require('../services/trap');
const {
    VIDEO_STICKER_LIMIT_SEC,
    SESSION_TTL_SEC,
    MAX_AUDIO_MEDIA_BYTES,
    SCALE_FILTER,
    audioSessions,
    endSession,
    generateFileName,
    toBytes,
    extractMedia,
    videoToWebp,
    addExif,
    buildAudioSticker,
    buildVoiceNote,
    parseBratArgs,
    renderBratSticker
} = require('../services/media');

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

let Jimp = null;
try {
    Jimp = require('jimp');
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

function loadAppConfig() {
    try {
        return require('../../config');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes("'dotenv'")) {
            const rootDir = path.resolve(__dirname, '..', '..');
            const botDisplayName = String(process.env.BOT_DISPLAY_NAME || '').trim() || 'WA Bot';
            const rawPrefix = String(process.env.BOT_PREFIX || '').trim();
            return {
                prefix: (!rawPrefix || rawPrefix.startsWith('/') || /com\.termux/i.test(rawPrefix)) ? '.' : rawPrefix,
                stickerPack: process.env.STICKER_PACK !== undefined ? String(process.env.STICKER_PACK).trim() : '',
                stickerAuthor: String(process.env.STICKER_AUTHOR || '').trim() || botDisplayName,
                paths: {
                    rootDir,
                    fontsDir: path.join(rootDir, 'assets', 'fonts')
                },
                api: {
                    removebgApiKey: String(process.env.REMOVEBG_API_KEY || '').trim()
                }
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

function resolveRefundFns(ctx) {
    const doRefund = typeof ctx.refundQuota === 'function'
        ? ctx.refundQuota
        : () => coreRefundQuota(ctx.tx);
    const doRefundOnly = typeof ctx.refundQuotaOnly === 'function'
        ? ctx.refundQuotaOnly
        : () => coreRefundQuotaOnly(ctx.tx);
    return { doRefund, doRefundOnly };
}

function resolveMemeFontPath() {
    const fontsDir = (config.paths && config.paths.fontsDir) || path.resolve(__dirname, '../../assets/fonts');
    const candidates = [
        path.resolve(__dirname, '../../assets/meme.ttf'),
        path.join(fontsDir, 'meme.ttf'),
        '/system/fonts/Roboto-Black.ttf',
        '/system/fonts/Roboto-Bold.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
    ];
    if (process.platform === 'win32') {
        const winFonts = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
        candidates.push(path.join(winFonts, 'impact.ttf'), path.join(winFonts, 'arialbd.ttf'));
    }
    return candidates.find((f) => {
        try {
            return fs.existsSync(f);
        } catch {
            return false;
        }
    }) || '';
}

function getQuotedOrSelfMediaTarget(content, msg, sender) {
    const quote = content.extendedTextMessage?.contextInfo;
    const target = quote && quote.quotedMessage
        ? { message: quote.quotedMessage, key: { remoteJid: sender, id: quote.stanzaId, participant: quote.participant || sender } }
        : { message: content, key: msg.key };

    const docMime = target.message.documentMessage?.mimetype || '';
    const isQuotedSticker = Boolean(target.message.stickerMessage || docMime === 'image/webp');
    const isStaticSticker = Boolean((target.message.stickerMessage && !target.message.stickerMessage.isAnimated) || docMime === 'image/webp');
    const isImage = Boolean(target.message.imageMessage || (docMime.startsWith('image') && docMime !== 'image/gif'));
    const isVideo = Boolean(target.message.videoMessage || docMime.startsWith('video') || docMime === 'image/gif');
    const mediaObj = target.message.imageMessage || target.message.videoMessage || target.message.stickerMessage || target.message.documentMessage;

    return { target, isQuotedSticker, isStaticSticker, isImage, isVideo, mediaObj };
}

function getSilentLogger() {
    return typeof pinoFactory === 'function' ? pinoFactory({ level: 'silent' }) : undefined;
}

function wrapMemeLines(str, maxChars) {
    if (!str) return '';
    const words = str.split(/\s+/);
    const lines = [];
    let cur = '';
    for (const w of words) {
        if (!cur) {
            cur = w;
        } else if ((cur + ' ' + w).length <= maxChars) {
            cur += ' ' + w;
        } else {
            lines.push(cur);
            cur = w;
        }
    }
    if (cur) lines.push(cur);
    return lines.join('\n');
}

const commands = [
    {
        name: 'saudio',
        aliases: ['audiosticker'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'saudio',
        async execute(ctx) {
            const {
                sock, msg, sender, senderJid, unifiedId, possibleIds, isGroup, isOwner, isPremium,
                command, args, prefix = config.prefix, tx, sendAudioSticker, groupContextOptions
            } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            const sessionKey = `${sender}:${unifiedId}`;
            const activeSession = audioSessions.get(sessionKey);
            const cmdName = `${prefix}${command}`;

            if (/^(cancel|stop)$/i.test(args.join(' '))) {
                doRefund();
                if (!activeSession) {
                    await sock.sendMessage(sender, { text: 'Tidak ada sesi Audio Sticker yang aktif.' }, { quoted: msg });
                    return;
                }
                endSession(sessionKey);
                await sock.sendMessage(sender, { text: 'Sesi Audio Sticker dibatalkan.' }, { quoted: msg });
                return;
            }

            const extractMediaFn = typeof ctx.extractMedia === 'function' ? ctx.extractMedia : extractMedia;
            const media = extractMediaFn(sock, msg, {
                downloadMediaMessage: ctx.downloadMediaMessage,
                normalizeMessageContent: ctx.normalizeMessageContent
            });
            if (!media) {
                doRefundOnly();
                await sock.sendMessage(sender, {
                    text: `Kirim/reply video/foto/stiker dengan *${cmdName}*\n\n` +
                          `• Video: langsung jadi stiker bersuara\n` +
                          `• Foto/Stiker: reply dengan audio/VN *${cmdName}* (dalam ${SESSION_TTL_SEC} detik)\n` +
                          `• Pack info: *${cmdName} Pack|Author*\n` +
                          `• Batal: *${cmdName} cancel*`
                }, { quoted: msg });
                return;
            }

            if (media.bytes > MAX_AUDIO_MEDIA_BYTES) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ File terlalu besar (Maksimal 15MB).' }, { quoted: msg });
                return;
            }

            if (activeSession && (media.kind === 'audio' || media.kind === 'video')) {
                try {
                    await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
                    const rawAudio = await media.download();
                    const ext = media.kind === 'video' ? 'mp4' : 'ogg';

                    const trapCheck = !isOwner ? await isAudioTrap(rawAudio, ext) : { trapped: false };
                    if (trapCheck.trapped) {
                        await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                        endSession(sessionKey);
                        await handleTrapViolation(
                            sock, sender, senderJid, unifiedId, possibleIds, msg, isGroup,
                            `audio trap (${trapCheck.reason}) di .saudio`,
                            { groupContextOptions }
                        );
                        return;
                    }

                    const voice = await buildVoiceNote(sock, rawAudio, ext, media.seconds, {
                        prepareWAMessageMedia: ctx.prepareWAMessageMedia
                    });
                    if (typeof sendAudioSticker !== 'function') {
                        throw new Error('sendAudioSticker belum tersedia di runtime.');
                    }
                    await sendAudioSticker(sock, sender, activeSession.sticker, activeSession.animated, voice);
                    endSession(sessionKey);
                    await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } });
                } catch (e) {
                    log.error(`[saudio] Gagal gabung: ${e.message}`);
                    await sock.sendMessage(sender, { text: `❌ Gagal menggabungkan audio: ${e.message}` }, { quoted: msg });
                }
                return;
            }

            if (media.kind === 'audio') {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Kirim foto/stiker dulu dengan *${cmdName}*, lalu reply audionya.` }, { quoted: msg });
                return;
            }

            const saudioPreCheck = checkSaudioQuota({ userId: unifiedId, isOwner, isPremium });
            if (!saudioPreCheck.allowed) {
                doRefundOnly();
                await sock.sendMessage(sender, {
                    text: `❌ *Limit Audio Sticker Habis!*\nMaksimal *${saudioPreCheck.limit}x per hari* (${isPremium ? 'Premium' : 'Free User'}).\nReset pukul 00:00 WIB.`
                }, { quoted: msg });
                return;
            }

            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
                let [pack, author] = args.join(' ').split('|').map((v) => v.trim());
                pack = pack || config.stickerPack;
                author = author || config.stickerAuthor;
                const original = await media.download();
                const isAnimated = media.kind === 'video' || (media.kind === 'sticker' && media.animated);
                const buildAudioStickerFn = typeof ctx.buildAudioSticker === 'function'
                    ? ctx.buildAudioSticker
                    : buildAudioSticker;
                const stickerBuf = await buildAudioStickerFn(original, media.kind, pack, author, isAnimated);

                const saudioCheck = deductSaudioQuota({ userId: unifiedId, isOwner, isPremium, tx });

                if (media.kind === 'video') {
                    try {
                        const trapCheck = !isOwner ? await isAudioTrap(original, 'mp4') : { trapped: false };
                        if (trapCheck.trapped) {
                            await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } });
                            doRefund();
                            await handleTrapViolation(
                                sock, sender, senderJid, unifiedId, possibleIds, msg, isGroup,
                                `video trap (${trapCheck.reason}) di .saudio`,
                                { groupContextOptions }
                            );
                            return;
                        }

                        const voice = await buildVoiceNote(sock, original, 'mp4', media.seconds, {
                            prepareWAMessageMedia: ctx.prepareWAMessageMedia
                        });
                        if (typeof sendAudioSticker !== 'function') {
                            throw new Error('sendAudioSticker belum tersedia di runtime.');
                        }
                        await sendAudioSticker(sock, sender, stickerBuf, true, voice);
                        await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } });
                        return;
                    } catch (e) {
                        log.error(`[saudio] Video tidak punya audio, buka sesi: ${e.message}`);
                    }
                }

                endSession(sessionKey);
                const timer = setTimeout(() => {
                    if (audioSessions.delete(sessionKey)) {
                        sock.sendMessage(sender, { text: '⏰ Sesi Audio Sticker kedaluwarsa. Kirim ulang fotonya.' }, { quoted: msg }).catch(() => {});
                    }
                }, SESSION_TTL_SEC * 1000);
                audioSessions.set(sessionKey, { sticker: stickerBuf, animated: isAnimated, timer });
                await sock.sendMessage(sender, {
                    text: `*Sesi Audio Sticker dimulai* (${SESSION_TTL_SEC} detik)\n\n` +
                          `Sekarang reply voice note/audio/video dengan *${cmdName}*\n` +
                          `Batal: *${cmdName} cancel*` + saudioCheck.footer
                }, { quoted: msg });
            } catch (e) {
                doRefund();
                log.error(`[saudio] Error: ${e.message}`);
                await sock.sendMessage(sender, { text: `❌ Error: ${e.message}` }, { quoted: msg });
            }
        }
    },
    {
        name: 'sticker',
        aliases: ['stiker', 's'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, content, sender, prefix = config.prefix } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);
            const { target, isImage, isVideo, mediaObj } = getQuotedOrSelfMediaTarget(content, msg, sender);

            if (mediaObj && toBytes(mediaObj.fileLength) > MAX_AUDIO_MEDIA_BYTES) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ File terlalu besar (Maksimal 15MB).' }, { quoted: msg });
                return;
            }
            if (!isImage && !isVideo) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Kirim/reply gambar atau video dengan caption *${prefix}sticker*` }, { quoted: msg });
                return;
            }

            let tmpIn;
            let tmpOut;
            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const downloadMediaMessage = ctx.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
                const buffer = await withTimeout(
                    downloadMediaMessage(target, 'buffer', {}, { logger: getSilentLogger() }),
                    60000
                );

                if (isVideo) {
                    const webpBuf = await videoToWebp(buffer, VIDEO_STICKER_LIMIT_SEC);
                    const finalStickerBuffer = await addExif(webpBuf, config.stickerPack, config.stickerAuthor);
                    await sock.sendMessage(sender, { sticker: finalStickerBuffer }, { quoted: msg });
                } else {
                    tmpIn = generateFileName('jpg');
                    tmpOut = generateFileName('webp');
                    await fs.promises.mkdir(path.dirname(tmpIn), { recursive: true });
                    await fs.promises.writeFile(tmpIn, buffer);

                    await execFileAsync(
                        'ffmpeg',
                        ['-y', '-threads', '1', '-i', tmpIn, '-vf', SCALE_FILTER, '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '60', '-preset', 'default', '-compression_level', '3', '-loop', '0', '-an', tmpOut],
                        { timeout: 30000, killSignal: 'SIGKILL' }
                    );
                    const outBuffer = await fs.promises.readFile(tmpOut);
                    const finalStickerBuffer = await addExif(outBuffer, config.stickerPack, config.stickerAuthor);
                    await sock.sendMessage(sender, { sticker: finalStickerBuffer }, { quoted: msg });
                }
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                log.error(`Gagal buat stiker: ${err.message}`);
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal buat stiker.' }, { quoted: msg }).catch(() => {});
            } finally {
                if (tmpIn) await fs.promises.unlink(tmpIn).catch(() => {});
                if (tmpOut) await fs.promises.unlink(tmpOut).catch(() => {});
            }
        }
    },
    {
        name: 'smeme',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, content, sender, args, prefix = config.prefix } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);
            const { target, isImage, isStaticSticker } = getQuotedOrSelfMediaTarget(content, msg, sender);
            const rawText = args.join(' ').trim();

            if ((!isImage && !isStaticSticker) || !rawText) {
                doRefundOnly();
                await sock.sendMessage(sender, {
                    text: `Kirim/reply gambar atau stiker diam dengan caption:\n• *${prefix}smeme teks bawah*\n• *${prefix}smeme teks atas | teks bawah*`
                }, { quoted: msg });
                return;
            }

            let topText = '';
            let bottomText = '';
            if (rawText.includes('|')) {
                const [tPart, ...bParts] = rawText.split('|');
                topText = tPart.trim().toUpperCase();
                bottomText = bParts.join('|').trim().toUpperCase();
            } else {
                bottomText = rawText.toUpperCase();
            }

            const activeFont = resolveMemeFontPath();
            const escapedFont = activeFont.replace(/\\/g, '/').replace(/:/g, '\\:');

            let tmpIn;
            let tmpTopTxt;
            let tmpBotTxt;
            let tmpPng;
            let tmpWebp;
            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const downloadMediaMessage = ctx.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
                const buffer = await withTimeout(
                    downloadMediaMessage(target, 'buffer', {}, { logger: getSilentLogger() }),
                    60000
                );

                tmpIn = generateFileName(isStaticSticker ? 'webp' : 'jpg');
                tmpWebp = generateFileName('webp');
                await fs.promises.mkdir(path.dirname(tmpIn), { recursive: true });
                await fs.promises.writeFile(tmpIn, buffer);

                const calcFontSize = (len) => (len <= 12 ? 64 : len <= 24 ? 52 : len <= 40 ? 42 : 34);
                const calcWrapCols = (len) => (len <= 12 ? 13 : len <= 24 ? 16 : 20);

                const vfChain = ["crop='min(iw,ih)':'min(iw,ih)'", 'scale=512:512'];
                const fontOpt = escapedFont ? `fontfile='${escapedFont}':` : '';

                if (topText) {
                    const fSize = calcFontSize(topText.length);
                    const wrappedTop = wrapMemeLines(topText, calcWrapCols(topText.length));
                    tmpTopTxt = generateFileName('txt');
                    await fs.promises.writeFile(tmpTopTxt, wrappedTop, 'utf8');
                    const escTop = tmpTopTxt.replace(/\\/g, '/').replace(/:/g, '\\:');
                    vfChain.push(`drawtext=${fontOpt}textfile='${escTop}':fontcolor=white:borderw=5:bordercolor=black:fontsize=${fSize}:line_spacing=4:x=(w-text_w)/2:y=16`);
                }

                if (bottomText) {
                    const fSize = calcFontSize(bottomText.length);
                    const wrappedBot = wrapMemeLines(bottomText, calcWrapCols(bottomText.length));
                    tmpBotTxt = generateFileName('txt');
                    await fs.promises.writeFile(tmpBotTxt, wrappedBot, 'utf8');
                    const escBot = tmpBotTxt.replace(/\\/g, '/').replace(/:/g, '\\:');
                    vfChain.push(`drawtext=${fontOpt}textfile='${escBot}':fontcolor=white:borderw=5:bordercolor=black:fontsize=${fSize}:line_spacing=4:x=(w-text_w)/2:y=h-text_h-20`);
                }

                try {
                    await execFileAsync(
                        'ffmpeg',
                        ['-y', '-threads', '1', '-i', tmpIn, '-vf', vfChain.join(','), '-vframes', '1', '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '80', '-preset', 'default', '-loop', '0', '-an', tmpWebp],
                        { timeout: 30000, killSignal: 'SIGKILL' }
                    );
                } catch (ffErr) {
                    if (!Jimp) throw ffErr;
                    tmpPng = generateFileName('png');
                    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', tmpIn, '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=512:512", '-vframes', '1', tmpPng], { timeout: 20000, killSignal: 'SIGKILL' });
                    const jImg = await Jimp.read(tmpPng);
                    const fWhite = await Jimp.loadFont(Jimp.FONT_SANS_64_WHITE);
                    const fBlack = await Jimp.loadFont(Jimp.FONT_SANS_64_BLACK);
                    const drawFallback = (txt, isTop) => {
                        if (!txt) return;
                        const y = isTop ? 16 : 380;
                        for (const [ox, oy] of [[-3, 0], [3, 0], [0, -3], [0, 3], [-2, -2], [2, -2], [-2, 2], [2, 2]]) {
                            jImg.print(fBlack, 16 + ox, y + oy, { text: txt, alignmentX: Jimp.HORIZONTAL_ALIGN_CENTER }, 480, 130);
                        }
                        jImg.print(fWhite, 16, y, { text: txt, alignmentX: Jimp.HORIZONTAL_ALIGN_CENTER }, 480, 130);
                    };
                    drawFallback(topText, true);
                    drawFallback(bottomText, false);
                    await jImg.writeAsync(tmpPng);
                    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', tmpPng, '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '80', '-loop', '0', '-an', tmpWebp], { timeout: 20000, killSignal: 'SIGKILL' });
                }

                const finalSticker = await addExif(await fs.promises.readFile(tmpWebp), config.stickerPack, config.stickerAuthor);
                await sock.sendMessage(sender, { sticker: finalSticker }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                log.error(`Gagal smeme: ${err.message}`);
                sock.sendMessage(sender, { text: '❌ Gagal membuat stiker meme.' }, { quoted: msg }).catch(() => {});
            } finally {
                for (const f of [tmpIn, tmpTopTxt, tmpBotTxt, tmpPng, tmpWebp]) {
                    if (f) await fs.promises.unlink(f).catch(() => {});
                }
            }
        }
    },
    {
        name: 'brat',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, sender, args } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            const parsed = parseBratArgs(args);
            if (!parsed.ok) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: parsed.message }, { quoted: msg });
                return;
            }

            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const finalSticker = await renderBratSticker(parsed, {
                    packname: config.stickerPack,
                    author: config.stickerAuthor
                });
                await sock.sendMessage(sender, { sticker: finalSticker }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                log.error('Gagal brat: ' + err.message);
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal membuat sticker brat.' }, { quoted: msg }).catch(() => {});
            }
        }
    },
    {
        name: 'toimage',
        aliases: ['toimg'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, content, sender, prefix = config.prefix, quotaFooter = '' } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);
            const { target, isQuotedSticker, mediaObj } = getQuotedOrSelfMediaTarget(content, msg, sender);

            if (mediaObj && toBytes(mediaObj.fileLength) > MAX_AUDIO_MEDIA_BYTES) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ File terlalu besar (Maksimal 15MB).' }, { quoted: msg });
                return;
            }
            if (!isQuotedSticker) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Reply stiker dengan caption *${prefix}toimage*` }, { quoted: msg });
                return;
            }

            let tmpIn;
            let tmpOut;
            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const downloadMediaMessage = ctx.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
                const buffer = await withTimeout(
                    downloadMediaMessage(target, 'buffer', {}, { logger: getSilentLogger() }),
                    60000
                );
                if (!buffer || buffer.length === 0) throw new Error('Gagal unduh.');
                tmpIn = generateFileName('webp');
                tmpOut = generateFileName('png');
                await fs.promises.mkdir(path.dirname(tmpIn), { recursive: true });
                await fs.promises.writeFile(tmpIn, buffer);
                await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', tmpIn, '-vframes', '1', tmpOut], { timeout: 30000, killSignal: 'SIGKILL' });
                const outBuffer = await fs.promises.readFile(tmpOut);
                await sock.sendMessage(sender, { image: outBuffer, caption: '🖼️ Berhasil diubah ke gambar.' + quotaFooter }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                log.error(`Gagal toimage: ${err.message}`);
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal convert stiker.' }, { quoted: msg }).catch(() => {});
            } finally {
                if (tmpIn) await fs.promises.unlink(tmpIn).catch(() => {});
                if (tmpOut) await fs.promises.unlink(tmpOut).catch(() => {});
            }
        }
    },
    {
        name: 'removebg',
        aliases: ['rbg'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, content, sender, isGroup, command, prefix = config.prefix, quotaFooter = '' } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);
            const { target, isImage, mediaObj } = getQuotedOrSelfMediaTarget(content, msg, sender);

            if (mediaObj && toBytes(mediaObj.fileLength) > MAX_AUDIO_MEDIA_BYTES) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ File terlalu besar (Maksimal 15MB).' }, { quoted: msg });
                return;
            }
            if (!isImage) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Reply gambar dengan caption *${prefix}${command}*` }, { quoted: msg });
                return;
            }

            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                if (!isGroup) await sock.sendMessage(sender, { text: '⏳ Sedang memproses gambar...' }, { quoted: msg });

                const downloadMediaMessage = ctx.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
                const buffer = await withTimeout(
                    downloadMediaMessage(target, 'buffer', {}, { logger: getSilentLogger() }),
                    60000
                );

                let resultBuffer = null;
                let resultUrl = null;
                let modeNote = '';

                const apiKey = (config.api && config.api.removebgApiKey) || process.env.REMOVEBG_API_KEY || '';
                if (apiKey) {
                    try {
                        const rbgForm = new FormData();
                        rbgForm.append('image_file', new Blob([buffer], { type: 'image/jpeg' }), 'image.jpg');
                        rbgForm.append('size', 'auto');
                        const rbgRes = await fetchWithTimeout('https://api.remove.bg/v1.0/removebg', {
                            method: 'POST',
                            headers: { 'X-Api-Key': apiKey },
                            body: rbgForm
                        }, 25000);
                        if (rbgRes.ok) {
                            resultBuffer = Buffer.from(await rbgRes.arrayBuffer());
                        }
                    } catch (e) {}
                }

                if (!resultBuffer) {
                    let imgUrl = null;
                    try {
                        const formData = new FormData();
                        formData.append('file', new Blob([buffer], { type: 'image/jpeg' }), 'image.jpg');
                        const uploadRes = await fetchWithTimeout('https://tmpfiles.org/api/v1/upload', { method: 'POST', body: formData }, 10000);
                        const uploadData = await uploadRes.json();
                        if (uploadData?.status === 'success' && uploadData?.data?.url) {
                            imgUrl = uploadData.data.url.replace(/^http:\/\//i, 'https://').replace('tmpfiles.org/', 'tmpfiles.org/dl/');
                        }
                    } catch (e) {}

                    if (!imgUrl) {
                        try {
                            const uguuForm = new FormData();
                            uguuForm.append('files[]', new Blob([buffer], { type: 'image/jpeg' }), 'image.jpg');
                            const uguuRes = await fetchWithTimeout('https://uguu.se/upload', { method: 'POST', body: uguuForm }, 10000);
                            const uguuData = await uguuRes.json();
                            const uUrl = uguuData?.files?.[0]?.url;
                            if (isSafePublicHttpsUrl(uUrl)) imgUrl = uUrl;
                        } catch (e) {}
                    }

                    if (imgUrl) {
                        const enc = encodeURIComponent(imgUrl);
                        const publicApis = [
                            `https://api.siputzx.my.id/api/iloveimg/removebg?image=${enc}`,
                            `https://api.ryzumi.vip/api/ai/removebg?url=${enc}`,
                            `https://api.vreden.my.id/api/removebg?url=${enc}`
                        ];
                        for (const api of publicApis) {
                            try {
                                const res = await fetchWithTimeout(api, {}, 10000);
                                if (!res.ok) continue;
                                const cType = (res.headers.get('content-type') || '').toLowerCase();
                                if (cType.startsWith('image/')) {
                                    const bufOut = Buffer.from(await res.arrayBuffer());
                                    if (bufOut.length > 1024) {
                                        resultBuffer = bufOut;
                                        break;
                                    }
                                } else {
                                    const data = await res.json();
                                    const candidate = data?.result?.url || (typeof data?.result === 'string' ? data.result : null) || data?.data?.url || data?.url;
                                    if (isSafePublicHttpsUrl(candidate)) {
                                        resultUrl = candidate;
                                        break;
                                    }
                                }
                            } catch (e) {}
                        }
                    }
                }

                if (!resultBuffer && !resultUrl && Jimp) {
                    const jImg = await Jimp.read(buffer);
                    const w = jImg.bitmap.width;
                    const h = jImg.bitmap.height;
                    const data = jImg.bitmap.data;
                    const getPx = (x, y) => {
                        const i = (y * w + x) * 4;
                        return [data[i], data[i + 1], data[i + 2]];
                    };
                    const dist = (c1, c2) => Math.hypot(c1[0] - c2[0], c1[1] - c2[1], c1[2] - c2[2]);
                    const corners = [getPx(0, 0), getPx(w - 1, 0), getPx(0, h - 1), getPx(w - 1, h - 1)];
                    const avgBg = [
                        Math.round((corners[0][0] + corners[1][0] + corners[2][0] + corners[3][0]) / 4),
                        Math.round((corners[0][1] + corners[1][1] + corners[2][1] + corners[3][1]) / 4),
                        Math.round((corners[0][2] + corners[1][2] + corners[2][2] + corners[3][2]) / 4)
                    ];
                    const maxCornerSpread = Math.max(...corners.map((c) => dist(c, avgBg)));

                    if (maxCornerSpread <= 45) {
                        const visited = new Uint8Array(w * h);
                        const queue = new Int32Array(w * h);
                        let head = 0;
                        let tail = 0;
                        const pushSeed = (x, y) => {
                            const p = y * w + x;
                            if (!visited[p] && dist(getPx(x, y), avgBg) <= 48) {
                                visited[p] = 1;
                                queue[tail++] = p;
                            }
                        };
                        for (let x = 0; x < w; x++) { pushSeed(x, 0); pushSeed(x, h - 1); }
                        for (let y = 0; y < h; y++) { pushSeed(0, y); pushSeed(w - 1, y); }

                        while (head < tail) {
                            const p = queue[head++];
                            const x = p % w;
                            const y = (p - x) / w;
                            const i = p * 4;
                            const d = dist([data[i], data[i + 1], data[i + 2]], avgBg);
                            data[i + 3] = d > 34 ? Math.min(255, Math.round(((d - 34) / 14) * 255)) : 0;

                            if (x > 0) pushSeed(x - 1, y);
                            if (x + 1 < w) pushSeed(x + 1, y);
                            if (y > 0) pushSeed(x, y - 1);
                            if (y + 1 < h) pushSeed(x, y + 1);
                        }
                        resultBuffer = await jImg.getBufferAsync(Jimp.MIME_PNG);
                        modeNote = ' (Mode Lokal Background Polos)';
                    }
                }

                if (!resultBuffer && !resultUrl) {
                    doRefundOnly();
                    await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                    await sock.sendMessage(sender, {
                        text: '❌ Server AI RemoveBG publik sedang down & background foto terlalu kompleks untuk mode lokal.\n_Tip: Tambahkan REMOVEBG_API_KEY gratis di .env untuk hasil AI akurat._'
                    }, { quoted: msg });
                    return;
                }

                const captionText = `✅ Background berhasil dihapus${modeNote}!` + quotaFooter;
                const mediaPayload = resultBuffer
                    ? { document: resultBuffer, mimetype: 'image/png', fileName: 'removebg.png', caption: captionText }
                    : { image: { url: resultUrl }, caption: captionText };
                await sock.sendMessage(sender, mediaPayload, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                log.error(`Gagal ${command}: ${err.message}`);
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal memproses gambar.' }, { quoted: msg }).catch(() => {});
            }
        }
    },
    {
        name: 'hd',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, content, sender, isGroup, prefix = config.prefix, quotaFooter = '' } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);
            const { target, isImage, mediaObj } = getQuotedOrSelfMediaTarget(content, msg, sender);

            if (mediaObj && toBytes(mediaObj.fileLength) > MAX_AUDIO_MEDIA_BYTES) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ File terlalu besar (Maksimal 15MB).' }, { quoted: msg });
                return;
            }
            if (!isImage) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Reply gambar dengan caption *${prefix}hd*` }, { quoted: msg });
                return;
            }

            let tmpHdIn;
            let tmpHdOut;
            try {
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                if (!isGroup) await sock.sendMessage(sender, { text: '⏳ Sedang memproses gambar...' }, { quoted: msg });

                const downloadMediaMessage = ctx.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
                const buffer = await withTimeout(
                    downloadMediaMessage(target, 'buffer', {}, { logger: getSilentLogger() }),
                    60000
                );

                let hdBuffer = null;
                try {
                    tmpHdIn = generateFileName('jpg');
                    tmpHdOut = generateFileName('jpg');
                    await fs.promises.mkdir(path.dirname(tmpHdIn), { recursive: true });
                    await fs.promises.writeFile(tmpHdIn, buffer);
                    await execFileAsync(
                        'ffmpeg',
                        [
                            '-y', '-threads', '2', '-i', tmpHdIn,
                            '-vf', "scale='min(iw*2,2560)':-2:flags=lanczos,hqdn3d=1.2:1.2:4:4,unsharp=5:5:0.75:3:3:0.35",
                            '-q:v', '2',
                            tmpHdOut
                        ],
                        { timeout: 30000, killSignal: 'SIGKILL' }
                    );
                    hdBuffer = await fs.promises.readFile(tmpHdOut);
                } catch (ffErr) {
                    if (!Jimp) throw ffErr;
                    const jImg = await Jimp.read(buffer);
                    const targetW = Math.min(jImg.bitmap.width * 2, 2048);
                    jImg.resize(targetW, Jimp.AUTO, Jimp.RESIZE_BICUBIC)
                        .contrast(0.08)
                        .convolute([[0, -0.5, 0], [-0.5, 3, -0.5], [0, -0.5, 0]]);
                    hdBuffer = await jImg.getBufferAsync(Jimp.MIME_JPEG);
                }

                await sock.sendMessage(sender, {
                    image: hdBuffer,
                    caption: '✅ Berhasil ditingkatkan ke HD!' + quotaFooter
                }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                log.error(`Gagal hd: ${err.message}`);
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal memproses gambar.' }, { quoted: msg }).catch(() => {});
            } finally {
                if (tmpHdIn) await fs.promises.unlink(tmpHdIn).catch(() => {});
                if (tmpHdOut) await fs.promises.unlink(tmpHdOut).catch(() => {});
            }
        }
    },
    {
        name: 'leak',
        aliases: ['wow', 'rvo'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        premiumOnly: true,
        quotaType: 'main',
        async execute(ctx) {
            const {
                sock, msg, content, sender, isGroup, isOwner, isPremium,
                prefix = config.prefix, quotaFooter = '', messageCache
            } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            if (!isPremium && !isOwner) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ *Fitur Khusus Premium!*\n\nFitur ini hanya tersedia untuk pengguna Premium & Owner.' }, { quoted: msg });
                return;
            }

            const quote = content.extendedTextMessage?.contextInfo;
            if (!quote || !quote.quotedMessage) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Reply foto/video/VN *sekali lihat* dengan caption *${prefix}leak*` }, { quoted: msg });
                return;
            }

            const cachedEntry = (quote.stanzaId && messageCache)
                ? messageCache.get(getMessageCacheKey(sender, quote.stanzaId))
                : null;
            let quotedMsg = cachedEntry?.content || quote.quotedMessage;
            const targetKey = cachedEntry?.key || {
                remoteJid: sender,
                id: quote.stanzaId,
                participant: quote.participant || sender
            };

            let isViewOnce = Boolean(cachedEntry);
            const wrapperKeys = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
            let unwrapped = true;
            while (unwrapped && quotedMsg) {
                unwrapped = false;
                for (const key of wrapperKeys) {
                    if (quotedMsg[key]?.message) {
                        if (key.startsWith('viewOnce')) isViewOnce = true;
                        quotedMsg = quotedMsg[key].message;
                        unwrapped = true;
                        break;
                    }
                }
            }
            const normalizeMessageContent = ctx.normalizeMessageContent || baileysHelpers.normalizeMessageContent;
            if (typeof normalizeMessageContent === 'function' && quotedMsg) {
                quotedMsg = normalizeMessageContent(quotedMsg) || quotedMsg;
            }

            if (!quotedMsg || quotedMsg.messageStubType || quotedMsg.messageStubParameters) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ *Gagal Membuka Media*\n\nServer WhatsApp tidak mengirimkan isi media sekali lihat ini ke perangkat tertaut.' }, { quoted: msg });
                return;
            }

            let mediaType = null;
            let mediaObj = null;
            if (quotedMsg.imageMessage) { mediaType = 'image'; mediaObj = quotedMsg.imageMessage; isViewOnce = true; }
            else if (quotedMsg.videoMessage) { mediaType = 'video'; mediaObj = quotedMsg.videoMessage; isViewOnce = true; }
            else if (quotedMsg.ptvMessage) { mediaType = 'video'; mediaObj = quotedMsg.ptvMessage; isViewOnce = true; }
            else if (quotedMsg.audioMessage) { mediaType = 'audio'; mediaObj = quotedMsg.audioMessage; isViewOnce = true; }

            if (!isViewOnce || !mediaType || !mediaObj) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Media yang di-reply bukan foto/video/VN sekali lihat yang valid.' }, { quoted: msg });
                return;
            }

            const fileLength = toBytes(mediaObj.fileLength);
            if (fileLength > MAX_AUDIO_MEDIA_BYTES) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Media terlalu besar (Maksimal 15MB).' }, { quoted: msg });
                return;
            }

            if (!mediaObj.url && !mediaObj.directPath) {
                const thumb = mediaObj.jpegThumbnail;
                if (thumb && thumb.length > 0) {
                    const thumbBuf = Buffer.isBuffer(thumb) ? thumb : Buffer.from(thumb);
                    await sock.sendMessage(sender, {
                        image: thumbBuf,
                        caption: '⚠️ *Hanya Pratinjau (Thumbnail)*\n\nServer WhatsApp memblokir unduhan resolusi penuh untuk View-Once ini di perangkat tertaut, jadi hanya thumbnail-nya yang berhasil diekstrak.' + quotaFooter
                    }, { quoted: msg });
                } else {
                    doRefundOnly();
                    await sock.sendMessage(sender, {
                        text: '❌ *Diblokir Server WhatsApp*\n\nPengirim mengirim View-Once dari aplikasi HP terbaru yang menahan *mediaKey* & *directPath* dari perangkat tertaut (Web/Desktop), sehingga media tidak bisa diunduh.'
                    }, { quoted: msg });
                }
                return;
            }

            if (!isGroup) await sock.sendMessage(sender, { text: '🕵️‍♂️ *Misi Rahasia...* Sedang membuka media sekali lihat...' }, { quoted: msg });

            try {
                const downloadMediaMessage = ctx.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
                const buffer = await withTimeout(
                    downloadMediaMessage(
                        { message: quotedMsg, key: targetKey },
                        'buffer',
                        {},
                        { logger: getSilentLogger(), reuploadRequest: sock.updateMediaMessage }
                    ),
                    60000
                );
                if (!buffer || buffer.length === 0) throw new Error('Buffer media kosong.');

                const caption = '✅ *Misi Berhasil!*\n\n_Tuh kan, ini isi aslinya. Jangan bilang-bilang siapa yang bocorin ya._ 😎' + quotaFooter;
                if (mediaType === 'image') await sock.sendMessage(sender, { image: buffer, caption }, { quoted: msg });
                else if (mediaType === 'video') await sock.sendMessage(sender, { video: buffer, caption }, { quoted: msg });
                else await sock.sendMessage(sender, { audio: buffer, mimetype: mediaObj.mimetype || 'audio/ogg; codecs=opus', ptt: Boolean(mediaObj.ptt) }, { quoted: msg });
            } catch (err) {
                doRefund();
                log.error(`Gagal leak view-once: ${err.message}`);
                sock.sendMessage(sender, { text: '❌ Gagal mengunduh media. Kemungkinan sudah kadaluarsa atau format tidak didukung.' }, { quoted: msg }).catch(() => {});
            }
        }
    }
];

module.exports = {
    commands,
    resolveMemeFontPath
};
