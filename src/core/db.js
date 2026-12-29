'use strict';

const fs = require('fs');
const path = require('path');
const { log, getTodayDate } = require('./limiter');

function loadAppConfig() {
    try {
        return require('../../config');
    } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes("'dotenv'")) {
            const rootDir = path.resolve(__dirname, '..', '..');
            const envDataDir = String(process.env.DATA_DIR || '').trim();
            const dataDir = envDataDir
                ? (path.isAbsolute(envDataDir) ? envDataDir : path.resolve(rootDir, envDataDir))
                : path.join(rootDir, 'data');
            return {
                paths: {
                    dataDir,
                    dbFile: path.join(dataDir, 'database.json'),
                    dbTmpFile: path.join(dataDir, 'database.json.tmp')
                }
            };
        }
        throw err;
    }
}

const config = loadAppConfig();

const SAVE_DEBOUNCE_MS = 2000;
const TRAP_WARN_TTL = 7 * 24 * 3600 * 1000;
const CONFESS_TTL = 24 * 60 * 60 * 1000;
const CONFESS_MSG_MAP_LIMIT = 1000;

function createDatabase(options = {}) {
    const defaultDbPath = config.dbPath || (config.paths && config.paths.dbFile) || path.join(__dirname, '..', '..', 'data', 'database.json');
    const dbPath = options.dbPath || defaultDbPath;
    const tmpDbPath = options.tmpDbPath || `${dbPath}.tmp`;
    const debounceMs = typeof options.debounceMs === 'number' ? options.debounceMs : SAVE_DEBOUNCE_MS;
    const trapWarnTtl = typeof options.trapWarnTtl === 'number' ? options.trapWarnTtl : TRAP_WARN_TTL;
    const confessTtl = typeof options.confessTtl === 'number' ? options.confessTtl : CONFESS_TTL;
    const logger = options.logger || log;

    const state = {
        premiumUsers: [],
        addedOwners: [],
        dailyLimits: {},
        toxicGroups: [],
        blacklistedGroups: [],
        blacklistedUsers: [],
        trapOffGroups: [],
        trapWarnings: new Map(),
        trapHashes: new Set(),
        trapBanned: new Map(),
        confessOptOut: new Set(),
        confessBlocks: new Map(),
        activeConfess: new Map(),
        confessMsgMap: new Map(),
        settings: {
            private: false,
            antiDelete: true,
            trapDetector: true,
            logGroup: null
        }
    };

    let saveTimeout = null;

    function resetState() {
        state.premiumUsers = [];
        state.addedOwners = [];
        state.dailyLimits = {};
        state.toxicGroups = [];
        state.blacklistedGroups = [];
        state.blacklistedUsers = [];
        state.trapOffGroups = [];
        state.trapWarnings.clear();
        state.trapHashes.clear();
        state.trapBanned.clear();
        state.confessOptOut.clear();
        state.confessBlocks.clear();
        state.activeConfess.clear();
        state.confessMsgMap.clear();
        state.settings.private = false;
        state.settings.antiDelete = true;
        state.settings.trapDetector = true;
        state.settings.logGroup = null;
    }

    function dbData() {
        return {
            premium: state.premiumUsers,
            owners: state.addedOwners,
            limits: state.dailyLimits,
            toxicGroups: state.toxicGroups,
            blacklistedGroups: state.blacklistedGroups,
            blacklistedUsers: state.blacklistedUsers,
            trapWarnings: Object.fromEntries(state.trapWarnings),
            trapHashes: [...state.trapHashes],
            trapBanned: Object.fromEntries(state.trapBanned),
            confessOptOut: [...state.confessOptOut],
            confessBlocks: Object.fromEntries([...state.confessBlocks].map(([k, v]) => [k, [...v]])),
            activeConfess: Object.fromEntries(state.activeConfess),
            confessMsgMap: Object.fromEntries([...state.confessMsgMap].slice(-CONFESS_MSG_MAP_LIMIT)),
            trapOffGroups: state.trapOffGroups,
            settings: {
                private: state.settings.private,
                antiDelete: state.settings.antiDelete,
                trapDetector: state.settings.trapDetector,
                logGroup: state.settings.logGroup
            }
        };
    }

    function writeAtomic() {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        fs.writeFileSync(tmpDbPath, JSON.stringify(dbData(), null, 2));
        fs.renameSync(tmpDbPath, dbPath);
    }

    function saveDB() {
        clearTimeout(saveTimeout);
        saveTimeout = setTimeout(() => {
            saveTimeout = null;
            try {
                writeAtomic();
            } catch (err) {
                logger.error('Gagal menyimpan database (Atomic Write): ' + err.message);
            }
        }, debounceMs);
    }

    function flushDB() {
        clearTimeout(saveTimeout);
        saveTimeout = null;
        try {
            writeAtomic();
        } catch (err) {
            logger.error('Gagal menyimpan database (Flush Atomic Write): ' + err.message);
        }
    }

    function cancelSave() {
        clearTimeout(saveTimeout);
        saveTimeout = null;
    }

    function endConfessSession(sessId) {
        state.activeConfess.delete(sessId);
        for (const [msgId, sId] of state.confessMsgMap) {
            if (sId === sessId) state.confessMsgMap.delete(msgId);
        }
    }

    function loadDB(now = Date.now(), today = getTodayDate()) {
        resetState();
        if (!fs.existsSync(dbPath)) return state;

        try {
            const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
            state.premiumUsers = Array.isArray(db.premium) ? db.premium : [];
            state.addedOwners = Array.isArray(db.owners) ? db.owners : [];
            state.dailyLimits = (typeof db.limits === 'object' && db.limits !== null && !Array.isArray(db.limits)) ? db.limits : {};

            state.toxicGroups = Array.isArray(db.toxicGroups) ? db.toxicGroups : [];
            state.blacklistedGroups = Array.isArray(db.blacklistedGroups) ? db.blacklistedGroups : [];
            state.blacklistedUsers = Array.isArray(db.blacklistedUsers) ? db.blacklistedUsers : [];
            if (Array.isArray(db.confessOptOut)) db.confessOptOut.forEach((x) => state.confessOptOut.add(x));
            if (db.confessBlocks && typeof db.confessBlocks === 'object') {
                for (const [k, v] of Object.entries(db.confessBlocks)) {
                    state.confessBlocks.set(k, new Set(Array.isArray(v) ? v : []));
                }
            }

            let changed = false;

            if (db.trapWarnings && typeof db.trapWarnings === 'object') {
                for (const [k, v] of Object.entries(db.trapWarnings)) {
                    if (v && typeof v.count === 'number' && now - (v.lastAt || 0) <= trapWarnTtl) {
                        state.trapWarnings.set(k, v);
                    } else {
                        changed = true;
                    }
                }
            }

            if (Array.isArray(db.trapHashes)) {
                db.trapHashes.forEach((h) => state.trapHashes.add(h));
            }

            if (db.trapBanned && typeof db.trapBanned === 'object') {
                for (const [k, until] of Object.entries(db.trapBanned)) {
                    if (typeof until === 'number' && until > now) {
                        state.trapBanned.set(k, until);
                    } else {
                        changed = true;
                    }
                }
            }

            if (db.activeConfess && typeof db.activeConfess === 'object') {
                for (const [k, v] of Object.entries(db.activeConfess)) {
                    if (v && now - v.timestamp <= confessTtl) {
                        state.activeConfess.set(k, v);
                    } else {
                        changed = true;
                    }
                }
            }

            if (db.confessMsgMap && typeof db.confessMsgMap === 'object') {
                for (const [msgId, sId] of Object.entries(db.confessMsgMap)) {
                    if (state.activeConfess.has(sId)) {
                        state.confessMsgMap.set(msgId, sId);
                    } else {
                        changed = true;
                    }
                }
            }

            const s = (db.settings && typeof db.settings === 'object') ? db.settings : {};
            if (typeof s.private === 'boolean') state.settings.private = s.private;
            if (typeof s.antiDelete === 'boolean') state.settings.antiDelete = s.antiDelete;
            if (typeof s.trapDetector === 'boolean') state.settings.trapDetector = s.trapDetector;
            state.trapOffGroups = Array.isArray(db.trapOffGroups) ? db.trapOffGroups : [];
            if (typeof s.logGroup === 'string' && s.logGroup.endsWith('@g.us')) {
                state.settings.logGroup = s.logGroup;
            }

            for (const id in state.dailyLimits) {
                if (state.dailyLimits[id]?.date !== today) {
                    delete state.dailyLimits[id];
                    changed = true;
                }
            }

            if (changed) saveDB();
        } catch (err) {
            try {
                fs.copyFileSync(dbPath, `${dbPath}.bak-${Date.now()}`);
            } catch {}
            logger.error('database.json rusak, disalin ke database.json.bak-*');
            resetState();
        }

        return state;
    }

    function pruneExpired(now = Date.now(), today = getTodayDate()) {
        let pruned = false;

        for (const [k, v] of state.trapWarnings) {
            if (now - (v.lastAt || 0) > trapWarnTtl) {
                state.trapWarnings.delete(k);
                pruned = true;
            }
        }
        for (const [k, until] of state.trapBanned) {
            if (now > until) {
                state.trapBanned.delete(k);
                pruned = true;
            }
        }
        for (const [sessId, data] of state.activeConfess) {
            if (now - data.timestamp > confessTtl) {
                endConfessSession(sessId);
                pruned = true;
            }
        }
        for (const [msgId, sId] of state.confessMsgMap) {
            if (!state.activeConfess.has(sId)) {
                state.confessMsgMap.delete(msgId);
                pruned = true;
            }
        }
        for (const id in state.dailyLimits) {
            if (state.dailyLimits[id]?.date !== today) {
                delete state.dailyLimits[id];
                pruned = true;
            }
        }

        if (pruned) saveDB();
        return pruned;
    }

    return {
        dbPath,
        tmpDbPath,
        state,
        dbData,
        loadDB,
        saveDB,
        flushDB,
        cancelSave,
        resetState,
        endConfessSession,
        pruneExpired
    };
}

const defaultDb = createDatabase();

module.exports = {
    SAVE_DEBOUNCE_MS,
    TRAP_WARN_TTL,
    CONFESS_TTL,
    CONFESS_MSG_MAP_LIMIT,
    createDatabase,
    dbPath: defaultDb.dbPath,
    tmpDbPath: defaultDb.tmpDbPath,
    state: defaultDb.state,
    dbData: defaultDb.dbData,
    loadDB: defaultDb.loadDB,
    saveDB: defaultDb.saveDB,
    flushDB: defaultDb.flushDB,
    cancelSave: defaultDb.cancelSave,
    resetState: defaultDb.resetState,
    endConfessSession: defaultDb.endConfessSession,
    pruneExpired: defaultDb.pruneExpired
};
