'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const { withTimeout, log } = require('../core/limiter');

let WebpImage = null;
try {
    ({ Image: WebpImage } = require('node-webpmux'));
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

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
            const botDisplayName = String(process.env.BOT_DISPLAY_NAME || '').trim() || 'WA Bot';
            return {
                stickerPack: process.env.STICKER_PACK !== undefined ? String(process.env.STICKER_PACK).trim() : '',
                stickerAuthor: String(process.env.STICKER_AUTHOR || '').trim() || botDisplayName,
                stickerPackId: 'com.wabot.sticker',
                paths: {
                    rootDir,
                    tmpDir,
                    fontsDir: path.join(rootDir, 'assets', 'fonts')
                }
            };
        }
        throw err;
    }
}

const config = loadAppConfig();

// ================= CONSTANTS =================
const AUDIO_LIMIT_SEC = 25;
const VIDEO_STICKER_LIMIT_SEC = 10;
const SESSION_TTL_SEC = 60;
const MAX_STICKER_BYTES = 880 * 1024;
const MAX_AUDIO_MEDIA_BYTES = 15 * 1024 * 1024;
const BRAT_MAX_CHARS = 150;

const MEDIA_TYPES = {
    stickerMessage: 'sticker',
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio'
};

// Smart Hybrid Filter: Rasio wajar tetap anti-crop, rasio ekstrem (>1.55 atau <0.65) auto center-crop 1:1
const SCALE_FILTER =
    "crop='if(gt(iw/ih,1.55),ih,iw)':'if(lt(iw/ih,0.65),iw,ih)'," +
    'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,' +
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1';

// ================= TEMP FILE HELPERS =================
function getTmpDir() {
    return (config.paths && config.paths.tmpDir) || path.join(__dirname, '..', '..', 'tmp');
}

function getFontsDir() {
    return (config.paths && config.paths.fontsDir) || path.join(__dirname, '..', '..', 'assets', 'fonts');
}

function generateFileName(ext) {
    return path.join(getTmpDir(), `tmp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`);
}

function cleanTempFiles() {
    const tmpDir = getTmpDir();
    try {
        if (!fs.existsSync(tmpDir)) return 0;
        const files = fs.readdirSync(tmpDir);
        let count = 0;
        files.forEach((file) => {
            if (file.startsWith('tmp_') || file.startsWith('aud_') || file.startsWith('yam_')) {
                fs.unlinkSync(path.join(tmpDir, file));
                count++;
            }
        });
        if (count > 0) log.info(`🧹 ${count} File sampah sementara berhasil dibersihkan.`);
        return count;
    } catch (e) {
        return 0;
    }
}

function toBytes(val) {
    if (!val) return 0;
    if (typeof val === 'number') return val;
    if (typeof val === 'object' && typeof val.toNumber === 'function') return val.toNumber();
    return Number(val) || 0;
}

// ================= 2-STEP AUDIO STICKER SESSIONS =================
const audioSessions = (globalThis.__audioStickerSessions ||= new Map());

function endSession(key) {
    const session = audioSessions.get(key);
    if (session) clearTimeout(session.timer);
    audioSessions.delete(key);
}

// ================= MEDIA EXTRACTION =================
function describeMedia(content, download) {
    if (!content) return null;
    for (const [field, kind] of Object.entries(MEDIA_TYPES)) {
        const part = content[field];
        if (part) {
            return {
                kind,
                seconds: Number(part.seconds || 0),
                bytes: toBytes(part.fileLength),
                animated: Boolean(part.isAnimated),
                download
            };
        }
    }
    return null;
}

function extractMedia(sock, msg, options = {}) {
    const downloadMediaMessage = options.downloadMediaMessage || baileysHelpers.downloadMediaMessage;
    const normalizeMessageContent = options.normalizeMessageContent || baileysHelpers.normalizeMessageContent;
    const silentLogger = typeof pinoFactory === 'function' ? pinoFactory({ level: 'silent' }) : undefined;

    const fetchBuffer = (m) => withTimeout(
        downloadMediaMessage(m, 'buffer', {}, { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }),
        60000
    );
    const content = typeof normalizeMessageContent === 'function' ? normalizeMessageContent(msg.message) : msg.message;
    const direct = describeMedia(content, () => fetchBuffer(msg));
    if (direct) return direct;
    const ctxInfo = content?.extendedTextMessage?.contextInfo;
    if (!ctxInfo?.quotedMessage) return null;
    const quotedNormalized = typeof normalizeMessageContent === 'function'
        ? normalizeMessageContent(ctxInfo.quotedMessage)
        : ctxInfo.quotedMessage;
    return describeMedia(
        quotedNormalized,
        () => fetchBuffer({
            key: { remoteJid: msg.key.remoteJid, id: ctxInfo.stanzaId, participant: ctxInfo.participant },
            message: ctxInfo.quotedMessage
        })
    );
}

// ================= FFMPEG & STICKER EXIF =================
async function runFfmpeg(inputBuffer, inExt, outExt, args) {
    const tmpDir = getTmpDir();
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const tag = crypto.randomBytes(6).toString('hex');
    const src = path.join(tmpDir, `aud_${tag}.${inExt}`);
    const dst = path.join(tmpDir, `aud_${tag}_out.${outExt}`);
    try {
        await fs.promises.writeFile(src, inputBuffer);
        const { stderr } = await execFileAsync(
            'ffmpeg',
            ['-y', '-threads', '1', '-i', src, ...args, dst],
            { timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 }
        );
        return { data: await fs.promises.readFile(dst), stderr };
    } catch (err) {
        const lines = String(err.stderr || err.message || '').trim().split('\n');
        throw new Error(lines.slice(-3).join(' | '));
    } finally {
        await fs.promises.unlink(src).catch(() => {});
        await fs.promises.unlink(dst).catch(() => {});
    }
}

async function videoToWebp(buffer, maxSec = AUDIO_LIMIT_SEC) {
    const attempts = [[20, 42], [15, 35], [12, 28], [8, 20]];
    let result = null;
    for (const [fps, quality] of attempts) {
        const { data } = await runFfmpeg(buffer, 'mp4', 'webp', [
            '-t', String(maxSec), '-vf', `fps=${fps},${SCALE_FILTER}`,
            '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '5',
            '-q:v', String(quality), '-loop', '0', '-preset', 'picture', '-an'
        ]);
        result = data;
        if (data.length <= MAX_STICKER_BYTES) break;
    }
    return result;
}

async function imageToWebp(buffer) {
    const { data } = await runFfmpeg(buffer, 'jpg', 'webp', [
        '-vf', SCALE_FILTER, '-c:v', 'libwebp', '-lossless', '0', '-q:v', '80', '-an'
    ]);
    return data;
}

async function stickerToAntiCropWebp(buffer) {
    const { data } = await runFfmpeg(buffer, 'webp', 'webp', [
        '-vf', SCALE_FILTER, '-c:v', 'libwebp', '-lossless', '0', '-q:v', '80', '-loop', '0', '-an'
    ]);
    return data;
}

function getWebpImageClass() {
    if (!WebpImage) {
        ({ Image: WebpImage } = require('node-webpmux'));
    }
    return WebpImage;
}

async function addExif(webpSticker, packname = config.stickerPack, author = config.stickerAuthor) {
    const Image = getWebpImageClass();
    const img = new Image();
    const stickerPackId = config.stickerPackId || 'com.wabot.sticker';
    const json = {
        'sticker-pack-id': stickerPackId,
        'sticker-pack-name': packname,
        'sticker-pack-publisher': author,
        emojis: ['🤖']
    };
    const exifAttr = Buffer.from([
        0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
        0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
    const exif = Buffer.concat([exifAttr, jsonBuffer]);
    exif.writeUIntLE(jsonBuffer.length, 14, 4);
    await img.load(webpSticker);
    img.exif = exif;
    return await img.save(null);
}

function buildAudioStickerExif(pack, author) {
    const meta = {
        'sticker-pack-id': `audio.sticker.${crypto.randomBytes(4).toString('hex')}`,
        'sticker-pack-name': pack,
        'sticker-pack-publisher': author,
        emojis: ['']
    };
    const header = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
        0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const json = Buffer.from(JSON.stringify(meta), 'utf-8');
    const exif = Buffer.concat([header, json]);
    exif.writeUIntLE(json.length, 14, 4);
    return exif;
}

async function buildAudioSticker(buffer, kind, pack = config.stickerPack, author = config.stickerAuthor, animated = false) {
    let webpData = buffer;
    if (kind === 'video') webpData = await videoToWebp(buffer);
    else if (kind === 'image') webpData = await imageToWebp(buffer);
    else if (kind === 'sticker' && !animated) {
        try { webpData = await stickerToAntiCropWebp(buffer); } catch (e) { webpData = buffer; }
    }
    const Image = getWebpImageClass();
    const img = new Image();
    await img.load(webpData);
    img.exif = buildAudioStickerExif(pack, author);
    return img.save(null);
}

async function buildVoiceNote(sock, buffer, ext, fallbackSec = 0, options = {}) {
    const prepareWAMessageMedia = options.prepareWAMessageMedia || baileysHelpers.prepareWAMessageMedia;
    const { data, stderr } = await runFfmpeg(buffer, ext, 'ogg', [
        '-vn', '-map', '0:a:0', '-t', String(AUDIO_LIMIT_SEC),
        '-af', 'aresample=48000:async=1:first_pts=0',
        '-c:a', 'libopus', '-b:a', '64k', '-ac', '1', '-ar', '48000',
        '-avoid_negative_ts', 'make_zero', '-f', 'ogg'
    ]);
    if (data.length < 200) throw new Error('Audio kosong atau terlalu pendek.');
    const lastTime = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
    const measured = lastTime ? +lastTime[1] * 3600 + +lastTime[2] * 60 + +lastTime[3] : 0;
    const { audioMessage } = await prepareWAMessageMedia(
        { audio: data, mimetype: 'audio/ogg; codecs=opus', ptt: true },
        { upload: sock.waUploadToServer }
    );
    audioMessage.seconds = Math.max(1, Math.min(AUDIO_LIMIT_SEC, Math.round(measured || fallbackSec || 5)));
    audioMessage.ptt = true;
    audioMessage.mimetype = 'audio/ogg; codecs=opus';
    if (!audioMessage.waveform?.length) {
        audioMessage.waveform = Buffer.from(
            Array.from({ length: 64 }, (_, i) => 18 + (data[(i * 19 + 7) % data.length] % 76))
        );
    }
    return audioMessage;
}

// ================= BRAT MVG v3 RENDERER =================
function parseBratArgs(args) {
    const rawArgs = Array.isArray(args)
        ? [...args]
        : String(args || '').trim().split(/\s+/).filter(Boolean);

    let bgColor = '#FFFFFF';
    let fgColor = '#000000';
    const flag = (rawArgs[0] || '').toLowerCase();

    if (['-g', '--green', '--hijau'].includes(flag)) {
        bgColor = '#8ACE00';
        fgColor = '#000000';
        rawArgs.shift();
    } else if (['-b', '--black', '--hitam'].includes(flag)) {
        bgColor = '#000000';
        fgColor = '#FFFFFF';
        rawArgs.shift();
    }

    const text = rawArgs.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!text) {
        return {
            ok: false,
            error: 'empty',
            message: 'Kirim teksnya. Contoh:\n• *.brat malas menanggapi* (putih)\n• *.brat -g malas menanggapi* (hijau)\n• *.brat -b malas menanggapi* (hitam)'
        };
    }
    if (text.length > BRAT_MAX_CHARS) {
        return {
            ok: false,
            error: 'too_long',
            maxChars: BRAT_MAX_CHARS,
            message: `❌ Teks terlalu panjang! Maksimal ${BRAT_MAX_CHARS} karakter.`
        };
    }

    const blurSigma = text.length <= 14 ? '1.85' : (text.length <= 42 ? '1.4' : '1.0');
    return {
        ok: true,
        bgColor,
        fgColor,
        text,
        blurSigma
    };
}

function scanFonts(dir, depth = 0, out = []) {
    if (depth > 3 || !dir || !fs.existsSync(dir)) return out;
    try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) scanFonts(full, depth + 1, out);
            else if (/\.(ttf|otf)$/i.test(ent.name)) out.push({ name: ent.name.toLowerCase(), path: full });
        }
    } catch {}
    return out;
}

function getSystemFontDirs() {
    const dirs = [
        '/data/data/com.termux/files/usr/share/fonts',
        '/system/fonts',
        '/usr/share/fonts',
        '/usr/local/share/fonts',
        '/System/Library/Fonts',
        '/Library/Fonts'
    ];
    if (process.platform === 'win32') {
        const winDir = process.env.WINDIR || 'C:\\Windows';
        dirs.push(path.join(winDir, 'Fonts'));
    }
    return dirs.filter((d) => {
        try {
            return fs.existsSync(d);
        } catch {
            return false;
        }
    });
}

function resolveBratFont(options = {}) {
    if (!options.forceRefresh && !options.fontsDir && global.__bratFontCache) {
        return global.__bratFontCache;
    }

    const sortFn = (a, b) => a.name.localeCompare(b.name);
    const primaryDir = options.fontsDir || getFontsDir();
    const localFonts = scanFonts(primaryDir).sort(sortFn);

    const sysDirs = options.systemDirs || getSystemFontDirs();
    const sysFonts = sysDirs.flatMap((d) => scanFonts(d)).sort(sortFn);

    const badStrict = /italic|oblique|thin|light|hairline|extralight|medium|semibold|extrabold|bold|black|heavy|mono|serif|emoji|arabic|hebrew|thai|khmer|cjk|bengali|devanagari|tamil|telugu|kannada|malayalam|myanmar|sinhala|tibetan|symbols|-vf|vf\./;
    const pickBy = (list, pats) => {
        for (const p of pats) {
            const found = list.find((f) => f.name.includes(p));
            if (found) return found.path;
        }
        return null;
    };

    const narrowPats = ['arialnarrow', 'arial-narrow', 'arialn', 'liberationsansnarrow', 'archivonarrow', 'narrow', 'condensed'];
    const regPats = ['arimo-regular', 'liberationsans-regular', 'arial.ttf', 'roboto-regular', 'robotostatic-regular', 'notosans-regular', 'dejavusans.ttf', 'droidsans.ttf'];

    const localNarrow = pickBy(localFonts, narrowPats);
    const localAny = localFonts[0]?.path || null;
    const sysClean = sysFonts.filter((f) => !badStrict.test(f.name));
    const sysNarrow = pickBy(sysClean, narrowPats);
    const sysReg = pickBy(sysClean, regPats) || sysClean[0]?.path || null;

    let resolved;
    if (localNarrow) resolved = { path: localNarrow, isCondensed: true };
    else if (localAny) resolved = { path: localAny, isCondensed: /narrow|condensed|arialn/i.test(localAny) };
    else if (sysNarrow) resolved = { path: sysNarrow, isCondensed: true };
    else resolved = { path: sysReg, isCondensed: false };

    if (!options.fontsDir) {
        global.__bratFontCache = resolved;
    }
    return resolved;
}

async function renderBratSticker(argsOrParsed, options = {}) {
    const parsed = (argsOrParsed && typeof argsOrParsed === 'object' && !Array.isArray(argsOrParsed) && typeof argsOrParsed.ok === 'boolean')
        ? argsOrParsed
        : parseBratArgs(argsOrParsed);

    if (!parsed.ok) {
        const err = new Error(parsed.message);
        err.code = parsed.error;
        throw err;
    }

    const { bgColor, fgColor, text: bratText, blurSigma } = parsed;
    const fontInfo = options.fontInfo || resolveBratFont();
    const scaleX = fontInfo.isCondensed ? 0.90 : 0.69;
    const innerSize = 448;
    const renderW = Math.round(innerSize / scaleX);
    const renderH = innerSize;
    const words = bratText.split(' ').filter(Boolean);
    const uniqueWords = [...new Set(words)];
    const escapeImLabel = (v) => v.replace(/\\/g, '\\\\').replace(/%/g, '%%');
    const escapeMvgText = (v) => v.replace(/[\r\n\t]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    const wordW = new Map();
    let baseSpace = 23;
    try {
        const measureArgs = [
            ...(fontInfo.path ? ['-font', fontInfo.path] : []),
            '-pointsize', '100',
            '-background', 'white',
            '-fill', 'black',
            'label:M M',
            'label:MM',
            ...uniqueWords.map((w) => 'label:M' + escapeImLabel(w) + 'M'),
            '-format', '%w\n',
            'info:'
        ];
        const { stdout } = await execFileAsync('magick', measureArgs, { timeout: 15000, killSignal: 'SIGKILL' });
        const ws = stdout.trim().split(/\r?\n/).map(Number);
        if (ws.length === uniqueWords.length + 2 && ws.every((n) => Number.isFinite(n) && n > 0)) {
            baseSpace = Math.max(15, ws[0] - ws[1]);
            uniqueWords.forEach((w, i) => wordW.set(w, Math.max(8, ws[i + 2] - ws[1])));
        }
    } catch {}

    if (wordW.size !== uniqueWords.length) {
        baseSpace = 24;
        for (const w of uniqueWords) wordW.set(w, Math.max(20, w.length * 40));
    }

    const wrapAt = (pt) => {
        const sc = pt / 100;
        const sp = baseSpace * sc;
        const lines = [];
        let cur = [];
        let curW = 0;
        let wordFits = true;
        for (const w of words) {
            const ww = (wordW.get(w) || 35) * sc;
            if (ww > renderW * 1.01) wordFits = false;
            if (cur.length === 0) {
                cur.push(w);
                curW = ww;
            } else if (curW + sp + ww <= renderW) {
                cur.push(w);
                curW += sp + ww;
            } else {
                lines.push(cur);
                cur = [w];
                curW = ww;
            }
        }
        if (cur.length) lines.push(cur);
        const lineH = pt * 1.02;
        const totalH = (lines.length - 1) * lineH + pt * 0.96;
        return { ok: wordFits && totalH <= renderH, lines, lineH };
    };

    let lo = 16;
    let hi = 190;
    let bestPt = lo;
    let bestWrap = wrapAt(lo);
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const res = wrapAt(mid);
        if (res.ok) {
            bestPt = mid;
            bestWrap = res;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }

    const sc = bestPt / 100;
    const spaceW = baseSpace * sc;
    const lines = bestWrap.lines;
    const lineH = bestWrap.lineH;
    const pad = 32;
    const canvasW = renderW + pad * 2;
    const canvasH = Math.ceil((lines.length + 1.4) * lineH) + pad * 2;
    const mvgLines = [];

    for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        const y = pad + Math.round(bestPt * 1.05 + i * lineH);
        const sumW = ln.reduce((acc, w) => acc + (wordW.get(w) || 35) * sc, 0);
        const naturalW = sumW + (ln.length - 1) * spaceW;
        const isLast = i === lines.length - 1;
        let curX = pad;
        let gap = spaceW;
        if (ln.length >= 2 && (!isLast || naturalW >= renderW * 0.85)) {
            gap = Math.max(spaceW * 0.75, (renderW - sumW) / (ln.length - 1));
        }
        for (const w of ln) {
            mvgLines.push('text ' + Math.round(curX) + ',' + y + ' "' + escapeMvgText(w) + '"');
            curX += (wordW.get(w) || 35) * sc + gap;
        }
    }

    const tmpDir = getTmpDir();
    await fs.promises.mkdir(tmpDir, { recursive: true });

    let tmpMvg;
    let tmpPng;
    let tmpWebp;
    try {
        tmpMvg = generateFileName('mvg');
        tmpPng = generateFileName('png');
        tmpWebp = generateFileName('webp');
        await fs.promises.writeFile(tmpMvg, mvgLines.join('\n'), 'utf8');

        await execFileAsync('magick', [
            '-size', canvasW + 'x' + canvasH,
            'xc:' + bgColor,
            ...(fontInfo.path ? ['-font', fontInfo.path] : []),
            '-pointsize', String(bestPt),
            '-fill', fgColor,
            '-gravity', 'NorthWest',
            '-draw', '@' + tmpMvg,
            '-trim', '+repage',
            '-resize', Math.round(scaleX * 100) + '%x100%!',
            '-resize', innerSize + 'x' + innerSize + '>',
            '-gravity', 'Center',
            '-background', bgColor,
            '-extent', '512x512',
            '-alpha', 'off',
            '-blur', '0x' + blurSigma,
            tmpPng
        ], { timeout: 20000, killSignal: 'SIGKILL' });

        await execFileAsync(
            'ffmpeg',
            ['-y', '-threads', '1', '-i', tmpPng, tmpWebp],
            { timeout: 30000, killSignal: 'SIGKILL' }
        );

        const webpBuf = await fs.promises.readFile(tmpWebp);
        const packname = options.packname !== undefined ? options.packname : config.stickerPack;
        const author = options.author !== undefined ? options.author : config.stickerAuthor;
        return await addExif(webpBuf, packname, author);
    } finally {
        if (tmpMvg) await fs.promises.unlink(tmpMvg).catch(() => {});
        if (tmpPng) await fs.promises.unlink(tmpPng).catch(() => {});
        if (tmpWebp) await fs.promises.unlink(tmpWebp).catch(() => {});
    }
}

module.exports = {
    AUDIO_LIMIT_SEC,
    VIDEO_STICKER_LIMIT_SEC,
    SESSION_TTL_SEC,
    MAX_STICKER_BYTES,
    MAX_AUDIO_MEDIA_BYTES,
    BRAT_MAX_CHARS,
    MEDIA_TYPES,
    SCALE_FILTER,
    audioSessions,
    endSession,
    generateFileName,
    cleanTempFiles,
    toBytes,
    describeMedia,
    extractMedia,
    runFfmpeg,
    videoToWebp,
    imageToWebp,
    stickerToAntiCropWebp,
    addExif,
    buildAudioStickerExif,
    buildAudioSticker,
    buildVoiceNote,
    parseBratArgs,
    scanFonts,
    getSystemFontDirs,
    resolveBratFont,
    renderBratSticker
};
