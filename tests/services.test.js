'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const trap = require('../src/services/trap');
const media = require('../src/services/media');

// ================= 1. TRAP SERVICE TESTS =================
test('trap: selectTrapAudioTarget accepts embedded sticker audio and bypasses direct ptt:true Voice Notes', () => {
    // Embedded audio inside an audioStickerMessage (even when ptt: true) MUST be scanned
    const embeddedObj = { ptt: true, fileLength: 42000, mimetype: 'audio/ogg; codecs=opus' };
    const stickerWrappedMsg = {
        audioStickerMessage: {
            message: {
                stickerMessage: {
                    isAnimated: false,
                    audioMessage: embeddedObj
                }
            }
        }
    };
    const stickerRes = trap.selectTrapAudioTarget(stickerWrappedMsg);
    assert.equal(stickerRes.isVoiceNote, false);
    assert.equal(stickerRes.embeddedAudio, embeddedObj);
    assert.equal(stickerRes.targetAudio, embeddedObj);

    // Direct ptt: true Voice Note MUST be bypassed
    const directVnMsg = {
        audioMessage: { ptt: true, fileLength: 31000, mimetype: 'audio/ogg; codecs=opus' }
    };
    const vnRes = trap.selectTrapAudioTarget(directVnMsg);
    assert.equal(vnRes.isVoiceNote, true);
    assert.equal(vnRes.embeddedAudio, null);
    assert.equal(vnRes.targetAudio, null);

    // Direct non-PTT audio file (ptt: false) MUST remain eligible
    const directAudioObj = { ptt: false, fileLength: 55000, mimetype: 'audio/mpeg' };
    const audioRes = trap.selectTrapAudioTarget({ audioMessage: directAudioObj });
    assert.equal(audioRes.isVoiceNote, false);
    assert.equal(audioRes.targetAudio, directAudioObj);
});

test('trap: constants, fingerprint, and acoustic PCM detection match bot.js thresholds', () => {
    assert.equal(trap.TRAP_WARN_MAX, 3);
    assert.equal(trap.TRAP_BAN_DURATION, 24 * 3600 * 1000);

    // Deterministic 32-hex-char SHA-256 fingerprint
    const sampleBuf = Buffer.from('trap-audio-pcm-test');
    const fp1 = trap.getAudioFingerprint(sampleBuf);
    const fp2 = trap.getAudioFingerprint(sampleBuf);
    assert.equal(fp1, fp2);
    assert.match(fp1, /^[0-9a-f]{32}$/);

    // Synthetic earrape PCM (1.0s @ 16kHz, full-scale +/-32767 square wave -> ~0dB, activeRatio = 1.0)
    const earrapePcm = Buffer.alloc(16000 * 2);
    for (let i = 0; i < 16000; i++) {
        earrapePcm.writeInt16LE(i % 2 === 0 ? 32767 : -32767, i * 2);
    }
    const earrapeRes = trap.analyzeAcousticPcm(earrapePcm);
    assert.equal(earrapeRes.trapped, true);
    assert.equal(earrapeRes.isEarrape, true);

    // Synthetic quiet normal audio (1.0s @ 16kHz, low amplitude sine wave)
    const quietPcm = Buffer.alloc(16000 * 2);
    for (let i = 0; i < 16000; i++) {
        quietPcm.writeInt16LE(Math.round(Math.sin(i * 0.15) * 400), i * 2);
    }
    const quietRes = trap.analyzeAcousticPcm(quietPcm);
    assert.equal(quietRes.trapped, false);
});

// ================= 2. MEDIA & BRAT SERVICE TESTS =================
test('media: parseBratArgs handles default white, -g green, -b black, lowercase normalization, and rejects empty / >150 chars', () => {
    // Default white + lowercase + whitespace collapse
    const defRes = media.parseBratArgs(['  Malas', '  MENANGGAPI  ']);
    assert.equal(defRes.ok, true);
    assert.equal(defRes.bgColor, '#FFFFFF');
    assert.equal(defRes.fgColor, '#000000');
    assert.equal(defRes.text, 'malas menanggapi');
    assert.equal(defRes.blurSigma, '1.4');

    // Green flags (-g / --green / --hijau)
    for (const flag of ['-g', '--green', '--hijau']) {
        const gRes = media.parseBratArgs([flag, 'Brat', 'Summer']);
        assert.equal(gRes.ok, true);
        assert.equal(gRes.bgColor, '#8ACE00');
        assert.equal(gRes.fgColor, '#000000');
        assert.equal(gRes.text, 'brat summer');
        assert.equal(gRes.blurSigma, '1.85'); // length 11 <= 14
    }

    // Black flags (-b / --black / --hitam)
    for (const flag of ['-b', '--black', '--hitam']) {
        const bRes = media.parseBratArgs([flag, 'Dark', 'Mode']);
        assert.equal(bRes.ok, true);
        assert.equal(bRes.bgColor, '#000000');
        assert.equal(bRes.fgColor, '#FFFFFF');
        assert.equal(bRes.text, 'dark mode');
    }

    // Reject empty input (including flag-only)
    assert.equal(media.parseBratArgs([]).ok, false);
    assert.equal(media.parseBratArgs([]).error, 'empty');
    assert.equal(media.parseBratArgs(['-g']).ok, false);
    assert.equal(media.parseBratArgs(['-g']).error, 'empty');
    assert.equal(media.parseBratArgs(['   ']).ok, false);

    // Accept exact 150 chars (blurSigma '1.0') and reject >150 chars
    const max150 = media.parseBratArgs(['a'.repeat(150)]);
    assert.equal(max150.ok, true);
    assert.equal(max150.blurSigma, '1.0');

    const over150 = media.parseBratArgs(['a'.repeat(151)]);
    assert.equal(over150.ok, false);
    assert.equal(over150.error, 'too_long');
});

test('media: constants, audioSessions lifecycle, and cross-OS brat font discovery work safely', () => {
    assert.equal(media.AUDIO_LIMIT_SEC, 25);
    assert.equal(media.VIDEO_STICKER_LIMIT_SEC, 10);

    // Cross-OS font discovery should find moved assets/fonts/LiberationSansNarrow-Regular.ttf without crashing on missing Termux paths
    const fontInfo = media.resolveBratFont({ forceRefresh: true });
    assert.ok(fontInfo.path, 'should resolve a font path');
    assert.equal(
        path.basename(fontInfo.path).toLowerCase(),
        'liberationsansnarrow-regular.ttf'
    );
    assert.equal(fontInfo.isCondensed, true);

    // 2-step .saudio session helper clears timer and deletes key
    const timer = setTimeout(() => {}, 60_000);
    media.audioSessions.set('chat:user', { sticker: Buffer.alloc(1), animated: false, timer });
    assert.equal(media.audioSessions.has('chat:user'), true);
    media.endSession('chat:user');
    assert.equal(media.audioSessions.has('chat:user'), false);
});
