'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const {
    refundQuota: coreRefundQuota,
    refundQuotaOnly: coreRefundQuotaOnly
} = require('../core/quota');
const { withTimeout, fetchWithTimeout, isSafePublicHttpsUrl, sanitizeText, log } = require('../core/limiter');
const { generateFileName } = require('../services/media');

let Tiktok = null;
try {
    Tiktok = require('@tobyg74/tiktok-api-dl');
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

function loadAppConfig() {
    try {
        return require('../../config');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes("'dotenv'")) {
            const rawPrefix = String(process.env.BOT_PREFIX || '').trim();
            return { prefix: (!rawPrefix || rawPrefix.startsWith('/') || /com\.termux/i.test(rawPrefix)) ? '.' : rawPrefix };
        }
        throw err;
    }
}

const config = loadAppConfig();
const TIKTOK_REGEX = /^(https?:\/\/)?(www\.)?(vt\.|vm\.)?tiktok\.com\/.+/i;
const YT_URL_REGEX = /^(https?:\/\/)?(www\.|m\.)?(youtube\.com|youtu\.be)\/.+/i;

function sanitizeUrlForLog(rawUrl) {
    const clean = sanitizeText(String(rawUrl || '')).trim();
    if (!clean) return '-';
    try {
        const u = new URL(clean);
        return `${u.origin}${u.pathname}`;
    } catch {
        return clean.slice(0, 120);
    }
}

function formatLaguTelemetry({
    provider,
    mode,
    sourceUrl = '-',
    bytes = 0,
    trackDurationSec = null,
    audioDurationSec = null,
    elapsedMs = null,
    fallbackReason = ''
}) {
    const parts = [
        `[lagu] provider=${provider}`,
        `mode=${mode}`,
        `source=${sanitizeUrlForLog(sourceUrl)}`,
        `bytes=${Number(bytes) || 0}`
    ];
    if (trackDurationSec !== null && trackDurationSec !== undefined) {
        parts.push(`trackDuration=${trackDurationSec}s`);
    }
    if (audioDurationSec !== null && audioDurationSec !== undefined) {
        parts.push(`audioDuration=${audioDurationSec}s`);
    }
    if (elapsedMs !== null && elapsedMs !== undefined) {
        parts.push(`elapsed=${elapsedMs}ms`);
    }
    if (fallbackReason) {
        parts.push(`fallbackReason=${sanitizeText(fallbackReason).replace(/\s+/g, ' ').trim().slice(0, 140)}`);
    }
    return parts.join(' | ');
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

async function handleYouTubeCommand(ctx, isAudioMode) {
    const { sock, msg, sender, args, prefix = config.prefix, quotaFooter = '' } = ctx;
    const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

    const queryOrUrl = args.join(' ').trim();
    if (!queryOrUrl) {
        doRefundOnly();
        await sock.sendMessage(sender, { text: `Format:\n• *${prefix}yt <link youtube>*\n• *${prefix}ytmp3 <link atau judul>*` }, { quoted: msg });
        return;
    }

    const isYtUrl = YT_URL_REGEX.test(queryOrUrl);
    if (!isAudioMode && !isYtUrl) {
        doRefundOnly();
        await sock.sendMessage(sender, { text: '❌ Masukkan link YouTube yang valid untuk download video.' }, { quoted: msg });
        return;
    }

    const targetInput = isYtUrl ? queryOrUrl : `ytsearch1:${queryOrUrl}`;
    const tmpOut = generateFileName(isAudioMode ? 'mp3' : 'mp4');
    try {
        await fs.promises.mkdir(path.dirname(tmpOut), { recursive: true });
        await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
        const ytArgs = isAudioMode
            ? ['--no-playlist', '--no-warnings', '--force-overwrites', '--max-filesize', '25M', '-x', '--audio-format', 'mp3', '--audio-quality', '128K', '-o', tmpOut, targetInput]
            : ['--no-playlist', '--no-warnings', '--force-overwrites', '--max-filesize', '35M', '-f', 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best[ext=mp4]/best', '--merge-output-format', 'mp4', '-o', tmpOut, targetInput];

        await execFileAsync('yt-dlp', ytArgs, { timeout: 90000, killSignal: 'SIGKILL' });
        if (!fs.existsSync(tmpOut)) throw new Error('File tidak dihasilkan (kemungkinan melebihi batas ukuran)');
        const mediaBuf = await fs.promises.readFile(tmpOut);

        if (isAudioMode) {
            await sock.sendMessage(sender, { audio: mediaBuf, mimetype: 'audio/mpeg' }, { quoted: msg });
        } else {
            await sock.sendMessage(sender, { video: mediaBuf, caption: '🎬 *YouTube Downloader*' + quotaFooter }, { quoted: msg });
        }
        await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
    } catch (err) {
        doRefund();
        await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
        log.error(`YT Error: ${err.message}`);
        sock.sendMessage(sender, { text: '❌ Gagal mengunduh dari YouTube (pastikan link publik & durasi tidak terlalu panjang).' }, { quoted: msg }).catch(() => {});
    } finally {
        await fs.promises.unlink(tmpOut).catch(() => {});
    }
}

const commands = [
    {
        name: 'tiktok',
        aliases: ['tt'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, sender, isGroup, args, quotaFooter = '' } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            if (!args[0]) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: 'Format: .tiktok <link>' }, { quoted: msg });
                return;
            }
            if (!TIKTOK_REGEX.test(args[0])) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Link TikTok tidak valid.' }, { quoted: msg });
                return;
            }

            await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
            if (!isGroup) await sock.sendMessage(sender, { text: '⏳ Mengunduh TikTok...' }, { quoted: msg });

            try {
                if (!Tiktok || typeof Tiktok.Downloader !== 'function') {
                    throw new Error('@tobyg74/tiktok-api-dl unavailable');
                }
                const result = await withTimeout(Tiktok.Downloader(args[0], { version: 'v1' }), 30000);
                if (result.status !== 'success' || !result.result || !result.result.video) {
                    throw new Error('Gagal ambil data');
                }
                const vData = result.result;
                let videoUrl = Array.isArray(vData.video.playAddr)
                    ? vData.video.playAddr[0]
                    : (vData.video.playAddr || vData.video.downloadAddr);
                if (Array.isArray(videoUrl)) videoUrl = videoUrl[0];
                if (!isSafePublicHttpsUrl(videoUrl)) throw new Error('URL video tidak valid');

                try {
                    const headRes = await fetchWithTimeout(videoUrl, { method: 'HEAD' }, 8000);
                    const contentLen = Number(headRes.headers.get('content-length') || 0);
                    if (contentLen > 25 * 1024 * 1024) {
                        doRefundOnly();
                        await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                        await sock.sendMessage(sender, { text: '❌ Ukuran video TikTok terlalu besar (Maksimal 25MB).' }, { quoted: msg });
                        return;
                    }
                } catch (e) { /* Lanjut jika server CDN menolak HEAD */ }

                await withTimeout(
                    sock.sendMessage(sender, {
                        video: { url: videoUrl },
                        caption: `🎬 *TikTok Downloader*\n\n📌 *Author:* @${vData.author?.unique_id || 'Unknown'}\n📝 *Desc:* ${vData.desc || '-'}` + quotaFooter
                    }, { quoted: msg }),
                    45000
                );
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                log.error(`TikTok Error: ${err.message}`);
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                sock.sendMessage(sender, { text: '❌ Gagal download TikTok.' }, { quoted: msg }).catch(() => {});
            }
        }
    },
    {
        name: 'ttmp3',
        aliases: [],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'main',
        async execute(ctx) {
            const { sock, msg, sender, args, prefix = config.prefix } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            if (!args[0]) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Format: *${prefix}ttmp3 <link tiktok>*` }, { quoted: msg });
                return;
            }
            if (!TIKTOK_REGEX.test(args[0])) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: '❌ Link TikTok tidak valid.' }, { quoted: msg });
                return;
            }

            let tmpVid;
            let tmpMp3;
            try {
                if (!Tiktok || typeof Tiktok.Downloader !== 'function') {
                    throw new Error('@tobyg74/tiktok-api-dl unavailable');
                }
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const result = await withTimeout(Tiktok.Downloader(args[0], { version: 'v1' }), 30000);
                if (result.status !== 'success' || !result.result) throw new Error('Data TikTok kosong');
                const vData = result.result;

                let musicUrl = Array.isArray(vData.music?.playUrl)
                    ? vData.music.playUrl[0]
                    : (vData.music?.playUrl || vData.music?.play_url);
                if (Array.isArray(musicUrl)) musicUrl = musicUrl[0];

                let audioBuffer = null;
                if (isSafePublicHttpsUrl(musicUrl)) {
                    try {
                        const mRes = await fetchWithTimeout(musicUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 25000);
                        if (mRes.ok) {
                            const buf = Buffer.from(await mRes.arrayBuffer());
                            if (buf.length > 2048 && buf.length <= 25 * 1024 * 1024) audioBuffer = buf;
                        }
                    } catch (e) {}
                }

                if (!audioBuffer && vData.video) {
                    let videoUrl = Array.isArray(vData.video.playAddr)
                        ? vData.video.playAddr[0]
                        : (vData.video.playAddr || vData.video.downloadAddr);
                    if (Array.isArray(videoUrl)) videoUrl = videoUrl[0];
                    if (isSafePublicHttpsUrl(videoUrl)) {
                        const vRes = await fetchWithTimeout(videoUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 30000);
                        if (vRes.ok) {
                            tmpVid = generateFileName('mp4');
                            tmpMp3 = generateFileName('mp3');
                            await fs.promises.mkdir(path.dirname(tmpVid), { recursive: true });
                            await fs.promises.writeFile(tmpVid, Buffer.from(await vRes.arrayBuffer()));
                            await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', tmpVid, '-vn', '-acodec', 'libmp3lame', '-ab', '128k', tmpMp3], { timeout: 30000, killSignal: 'SIGKILL' });
                            audioBuffer = await fs.promises.readFile(tmpMp3);
                        }
                    }
                }

                if (!audioBuffer) throw new Error('Audio TikTok tidak tersedia');
                await sock.sendMessage(sender, { audio: audioBuffer, mimetype: 'audio/mpeg' }, { quoted: msg });
                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                log.error(`TTMP3 Error: ${err.message}`);
                sock.sendMessage(sender, { text: '❌ Gagal mengambil audio TikTok.' }, { quoted: msg }).catch(() => {});
            } finally {
                if (tmpVid) await fs.promises.unlink(tmpVid).catch(() => {});
                if (tmpMp3) await fs.promises.unlink(tmpMp3).catch(() => {});
            }
        }
    },
    {
        name: 'yt',
        aliases: ['ytmp4'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'yt',
        async execute(ctx) {
            return handleYouTubeCommand(ctx, false);
        }
    },
    {
        name: 'ytmp3',
        aliases: ['yta'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'yt',
        async execute(ctx) {
            return handleYouTubeCommand(ctx, true);
        }
    },
    {
        name: 'lagu',
        aliases: ['play', 'deezer'],
        ownerOnly: false,
        groupOnly: false,
        adminOnly: false,
        botAdminOnly: false,
        quotaType: 'yt',
        async execute(ctx) {
            const { sock, msg, sender, args, prefix = config.prefix, quotaFooter = '' } = ctx;
            const { doRefund, doRefundOnly } = resolveRefundFns(ctx);

            const q = args.join(' ').trim();
            if (!q) {
                doRefundOnly();
                await sock.sendMessage(sender, { text: `Format: *${prefix}lagu <judul lagu - artis>*` }, { quoted: msg });
                return;
            }

            const tmpSong = generateFileName('mp3');
            try {
                await fs.promises.mkdir(path.dirname(tmpSong), { recursive: true });
                await sock.sendMessage(sender, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                const dzRes = await fetchWithTimeout(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=5`, {}, 15000);
                const dzJson = await dzRes.json();
                const tracks = dzJson?.data || [];
                if (tracks.length === 0) {
                    doRefundOnly();
                    await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                    await sock.sendMessage(sender, { text: `❌ Lagu *${q}* tidak ditemukan di katalog.` }, { quoted: msg });
                    return;
                }

                const top = tracks[0];
                const fmtDur = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
                const otherList = tracks.slice(1, 4).map((t, idx) => `${idx + 2}. ${t.artist?.name} - ${t.title} (${fmtDur(t.duration || 0)})`).join('\n');
                const infoCaption = `🎵 *${top.title}*\n👤 *Artis:* ${top.artist?.name || '-'}\n💿 *Album:* ${top.album?.title || '-'}\n⏱️ *Durasi:* ${fmtDur(top.duration || 0)}${otherList ? `\n\n📋 *Hasil Terkait:*\n${otherList}` : ''}` + quotaFooter;

                if (isSafePublicHttpsUrl(top.album?.cover_medium)) {
                    await sock.sendMessage(sender, { image: { url: top.album.cover_medium }, caption: infoCaption }, { quoted: msg });
                } else {
                    await sock.sendMessage(sender, { text: infoCaption }, { quoted: msg });
                }

                let sentFull = false;
                let sentPreview = false;
                let ytFallbackReason = '';
                const trackDurationSec = Number.isFinite(Number(top.duration)) ? Number(top.duration) : null;
                const searchTerm = `ytsearch1:${top.artist?.name || ''} - ${top.title} audio`;
                const ytStart = Date.now();
                try {
                    await execFileAsync(
                        'yt-dlp',
                        ['--no-playlist', '--no-warnings', '--force-overwrites', '--max-filesize', '25M', '-x', '--audio-format', 'mp3', '--audio-quality', '128K', '-o', tmpSong, searchTerm],
                        { timeout: 60000, killSignal: 'SIGKILL' }
                    );
                    if (fs.existsSync(tmpSong)) {
                        const songBuf = await fs.promises.readFile(tmpSong);
                        log.info(formatLaguTelemetry({
                            provider: 'yt-dlp',
                            mode: 'full_audio',
                            sourceUrl: searchTerm,
                            bytes: songBuf.length,
                            trackDurationSec,
                            elapsedMs: Date.now() - ytStart
                        }));
                        await sock.sendMessage(sender, { audio: songBuf, mimetype: 'audio/mpeg' }, { quoted: msg });
                        sentFull = true;
                    } else {
                        ytFallbackReason = 'yt-dlp output file missing';
                    }
                } catch (e) {
                    ytFallbackReason = e?.message || 'yt-dlp failed';
                }

                if (!sentFull && isSafePublicHttpsUrl(top.preview)) {
                    const prevStart = Date.now();
                    const prevRes = await fetchWithTimeout(top.preview, {}, 15000);
                    if (prevRes.ok) {
                        const prevBuf = Buffer.from(await prevRes.arrayBuffer());
                        log.info(formatLaguTelemetry({
                            provider: 'deezer',
                            mode: 'preview_fallback',
                            sourceUrl: top.preview,
                            bytes: prevBuf.length,
                            trackDurationSec,
                            audioDurationSec: 30,
                            elapsedMs: Date.now() - prevStart,
                            fallbackReason: ytFallbackReason
                        }));
                        await sock.sendMessage(sender, { audio: prevBuf, mimetype: 'audio/mpeg' }, { quoted: msg });
                        sentPreview = true;
                    }
                }

                if (!sentFull && !sentPreview) {
                    log.info(formatLaguTelemetry({
                        provider: 'none',
                        mode: 'info_only',
                        sourceUrl: top.preview || '-',
                        bytes: 0,
                        trackDurationSec,
                        elapsedMs: Date.now() - ytStart,
                        fallbackReason: ytFallbackReason || 'preview unavailable'
                    }));
                }

                await sock.sendMessage(sender, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                doRefund();
                await sock.sendMessage(sender, { react: { text: '❌', key: msg.key } }).catch(() => {});
                log.error(`Lagu/Deezer Error: ${err.message}`);
                sock.sendMessage(sender, { text: '❌ Gagal mencari atau mengunduh lagu.' }, { quoted: msg }).catch(() => {});
            } finally {
                await fs.promises.unlink(tmpSong).catch(() => {});
            }
        }
    }
];

module.exports = {
    commands,
    sanitizeUrlForLog,
    formatLaguTelemetry
};
