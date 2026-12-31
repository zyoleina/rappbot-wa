'use strict';

try {
    require('dotenv').config();
} catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}
const fs = require('fs');
const path = require('path');

// Original author credit (intentionally hardcoded & immutable; not overridable via .env)
const authorCredit = Object.freeze({
    name: 'Raffasya Tsaqif A. (zyoleina)',
    handle: 'zyoleina',
    githubUrl: 'https://github.com/zyoleina',
    shortCredit: 'Base by zyoleina',
    creditLine: 'Base by zyoleina • https://github.com/zyoleina',
    creditBlock: '_Base by zyoleina_\nhttps://github.com/zyoleina'
});

const PLACEHOLDER_OWNER_NUMBER = '6281234567890';

function normalizeNumber(value) {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.startsWith('0')) digits = '62' + digits.slice(1);
    return digits;
}

function isValidNumber(value) {
    return /^\d{8,15}$/.test(String(value || ''));
}

function parseIntEnv(value, fallback, min = 0) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return fallback;
    }
    const parsed = Number.parseInt(String(value).trim(), 10);
    if (!Number.isFinite(parsed) || parsed < min) return fallback;
    return parsed;
}

function parseBoolEnv(value, fallback = false) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return fallback;
    }
    const normalized = String(value).trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
    return fallback;
}

function resolveBotPrefix(value) {
    const trimmed = String(value === undefined || value === null ? '' : value).trim();
    if (!trimmed) return '.';
    if (trimmed.startsWith('/') || /com\.termux/i.test(trimmed)) return '.';
    return trimmed;
}

function resolveProjectPath(envValue, ...defaultSegments) {
    const trimmed = String(envValue || '').trim();
    if (!trimmed) return path.join(__dirname, ...defaultSegments);
    return path.isAbsolute(trimmed) ? trimmed : path.resolve(__dirname, trimmed);
}

function resolveOptionalPath(envValue, baseDir = __dirname) {
    const trimmed = String(envValue || '').trim();
    if (!trimmed) return '';
    return path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
}

function defaultIsSafePublicHttpsUrl(rawUrl) {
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

function formatEnvValue(value) {
    const str = String(value === undefined || value === null ? '' : value);
    if (!str) return '';
    if (!/[\s#"'=\r\n]/.test(str)) return str;
    if (!str.includes("'") && !/[\r\n]/.test(str)) {
        return `'${str}'`;
    }
    const escaped = str
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
    return `"${escaped}"`;
}

function upsertEnvContent(existingContent, updates = {}) {
    const entries = Object.entries(updates);
    const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
    const lines = existingContent ? existingContent.split(/\r?\n/) : [];
    const remaining = new Map(entries);

    const updatedLines = lines.map((line) => {
        for (const [key, val] of remaining) {
            const keyRe = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
            if (keyRe.test(line)) {
                remaining.delete(key);
                return `${key}=${formatEnvValue(val)}`;
            }
        }
        return line;
    });

    if (remaining.size > 0) {
        if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] !== '') {
            updatedLines.push('');
        }
        for (const [key, val] of remaining) {
            updatedLines.push(`${key}=${formatEnvValue(val)}`);
        }
    }

    let result = updatedLines.join(eol);
    if (result && !result.endsWith(eol)) result += eol;
    return result;
}

function upsertEnvFile(envPath, updates = {}, templatePath = '') {
    let base = '';
    if (fs.existsSync(envPath)) {
        base = fs.readFileSync(envPath, 'utf8');
    } else if (templatePath && fs.existsSync(templatePath)) {
        base = fs.readFileSync(templatePath, 'utf8');
    }
    const nextContent = upsertEnvContent(base, updates);
    fs.mkdirSync(path.dirname(envPath), { recursive: true });
    fs.writeFileSync(envPath, nextContent, 'utf8');
    return nextContent;
}

function shouldRunSetupWizard({
    isTTY = Boolean(process.stdin && process.stdin.isTTY),
    envExists = fs.existsSync(path.join(__dirname, '.env')),
    ownerNumber = ''
} = {}) {
    if (!isTTY) return false;
    const normalized = normalizeNumber(ownerNumber);
    const hasValidOwner = Boolean(normalized)
        && isValidNumber(normalized)
        && normalized !== PLACEHOLDER_OWNER_NUMBER;
    return !envExists || !hasValidOwner;
}

function classifyMenuImageInput(rawInput, options = {}) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) {
        return { ok: true, kind: 'skip', menuImageUrl: '', menuImagePath: '' };
    }

    let cleaned = trimmed;
    if (
        (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2)
        || (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
    ) {
        cleaned = cleaned.slice(1, -1).trim();
    }
    if (!cleaned) {
        return { ok: true, kind: 'skip', menuImageUrl: '', menuImagePath: '' };
    }

    if (/^https?:\/\//i.test(cleaned)) {
        const checkUrl = typeof options.isSafeUrl === 'function' ? options.isSafeUrl : defaultIsSafePublicHttpsUrl;
        if (!checkUrl(cleaned)) {
            return {
                ok: false,
                error: 'URL tidak valid. Gunakan URL publik https://... atau tekan Enter untuk lewati.'
            };
        }
        return { ok: true, kind: 'url', menuImageUrl: cleaned, menuImagePath: '' };
    }

    const existsFn = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
    const statFn = typeof options.statSync === 'function' ? options.statSync : fs.statSync;
    const baseDir = options.baseDir || __dirname;
    const resolved = path.isAbsolute(cleaned) ? cleaned : path.resolve(baseDir, cleaned);

    try {
        if (existsFn(resolved) && statFn(resolved).isFile()) {
            return { ok: true, kind: 'file', menuImageUrl: '', menuImagePath: cleaned };
        }
    } catch {}

    return {
        ok: false,
        error: 'File tidak ditemukan atau bukan file. Cek kembali path-nya, atau tekan Enter untuk lewati.'
    };
}

const dataDir = resolveProjectPath(process.env.DATA_DIR, 'data');
const authDir = resolveProjectPath(process.env.AUTH_DIR, 'data', 'auth_info');
const tmpDir = resolveProjectPath(process.env.TMP_DIR, 'tmp');
const fontsDir = path.join(__dirname, 'assets', 'fonts');
const yamnetScript = path.join(__dirname, 'scripts', 'yamnet_check.py');
const menuImagePath = resolveOptionalPath(process.env.MENU_IMAGE_PATH);

const botDisplayName = String(process.env.BOT_DISPLAY_NAME || '').trim() || 'WA Bot';
const pythonBin = String(process.env.PYTHON_BIN || '').trim() || 'python3';

const config = {
    authorCredit,
    ownerNumber: normalizeNumber(process.env.OWNER_NUMBER),
    botNumber: normalizeNumber(process.env.BOT_NUMBER),
    prefix: resolveBotPrefix(process.env.BOT_PREFIX),
    botDisplayName,
    ownerDisplayName: `Owner ${botDisplayName}`,
    stickerPack: process.env.STICKER_PACK !== undefined ? String(process.env.STICKER_PACK).trim() : '',
    stickerAuthor: String(process.env.STICKER_AUTHOR || '').trim() || botDisplayName,
    stickerPackId: 'com.wabot.sticker',
    pythonBin,

    paths: {
        rootDir: __dirname,
        dataDir,
        dbFile: path.join(dataDir, 'database.json'),
        dbTmpFile: path.join(dataDir, 'database.json.tmp'),
        authDir,
        tmpDir,
        fontsDir,
        yamnetScript,
        menuImagePath
    },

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
    },

    features: {
        debugKey: parseBoolEnv(process.env.DEBUG_KEY, false)
    },

    api: {
        removebgApiKey: String(process.env.REMOVEBG_API_KEY || '').trim(),
        menuImageUrl: String(process.env.MENU_IMAGE_URL || '').trim()
    },

    helpers: {
        normalizeNumber,
        isValidNumber,
        resolveBotPrefix,
        formatEnvValue,
        upsertEnvContent,
        upsertEnvFile,
        shouldRunSetupWizard,
        classifyMenuImageInput
    },

    applyRuntimeOverrides(updates = {}) {
        for (const [key, value] of Object.entries(updates)) {
            process.env[key] = value === undefined || value === null ? '' : String(value);
        }

        if (Object.prototype.hasOwnProperty.call(updates, 'OWNER_NUMBER')) {
            config.ownerNumber = normalizeNumber(updates.OWNER_NUMBER);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'BOT_NUMBER')) {
            config.botNumber = normalizeNumber(updates.BOT_NUMBER);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'BOT_PREFIX')) {
            config.prefix = resolveBotPrefix(updates.BOT_PREFIX);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'BOT_DISPLAY_NAME')) {
            const nextName = String(updates.BOT_DISPLAY_NAME || '').trim() || 'WA Bot';
            config.botDisplayName = nextName;
            config.ownerDisplayName = `Owner ${nextName}`;
            if (!String(process.env.STICKER_AUTHOR || '').trim()) {
                config.stickerAuthor = nextName;
            }
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'STICKER_AUTHOR')) {
            config.stickerAuthor = String(updates.STICKER_AUTHOR || '').trim() || config.botDisplayName;
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'MENU_IMAGE_PATH')) {
            config.paths.menuImagePath = resolveOptionalPath(updates.MENU_IMAGE_PATH);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'MENU_IMAGE_URL')) {
            config.api.menuImageUrl = String(updates.MENU_IMAGE_URL || '').trim();
        }
        return config;
    },

    validate() {
        const errors = [];
        if (!config.ownerNumber) {
            errors.push('OWNER_NUMBER is required in .env');
        } else if (!isValidNumber(config.ownerNumber)) {
            errors.push('OWNER_NUMBER must contain 8-15 digits');
        }
        if (config.botNumber && !isValidNumber(config.botNumber)) {
            errors.push('BOT_NUMBER must contain 8-15 digits when set');
        }
        return { valid: errors.length === 0, errors };
    }
};

module.exports = config;
