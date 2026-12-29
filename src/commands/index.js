'use strict';

const ownerModule = require('./owner');
const groupModule = require('./group');
const mediaModule = require('./media');
const downloadModule = require('./download');
const aiInfoModule = require('./ai_info');
const confessModule = require('./confess');
const funModule = require('./fun');
const menuModule = require('./menu');

const VALID_QUOTA_TYPES = new Set(['none', 'light', 'main', 'yt', 'saudio', 'confess']);

function normalizeCommandEntry(raw) {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Command definition must be an object');
    }
    const name = String(raw.name || '').trim().toLowerCase();
    if (!name) {
        throw new Error('Command definition is missing a valid "name"');
    }
    if (typeof raw.execute !== 'function') {
        throw new Error(`Command "${name}" is missing an "execute" function`);
    }
    const aliases = Array.isArray(raw.aliases)
        ? raw.aliases.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean)
        : [];
    const quotaType = raw.quotaType || 'none';
    if (!VALID_QUOTA_TYPES.has(quotaType)) {
        throw new Error(`Command "${name}" has invalid quotaType "${quotaType}"`);
    }

    return {
        name,
        aliases,
        ownerOnly: Boolean(raw.ownerOnly),
        groupOnly: Boolean(raw.groupOnly),
        pmOnly: Boolean(raw.pmOnly),
        premiumOnly: Boolean(raw.premiumOnly),
        adminOnly: Boolean(raw.adminOnly),
        botAdminOnly: Boolean(raw.botAdminOnly),
        quotaType,
        execute: raw.execute
    };
}

function createRegistry(initialCommands = []) {
    const byKey = new Map();
    const primary = new Map();

    function registerCommand(rawCmd) {
        const entry = normalizeCommandEntry(rawCmd);
        const keysToRegister = [entry.name, ...entry.aliases];
        const seenLocal = new Set();

        for (const key of keysToRegister) {
            if (seenLocal.has(key)) {
                throw new Error(`Duplicate key "${key}" inside command "${entry.name}"`);
            }
            seenLocal.add(key);

            if (byKey.has(key)) {
                const existing = byKey.get(key);
                throw new Error(
                    `Duplicate command or alias "${key}" (attempted by "${entry.name}", already registered by "${existing.name}")`
                );
            }
        }

        primary.set(entry.name, entry);
        for (const key of keysToRegister) {
            byKey.set(key, entry);
        }
        return entry;
    }

    function getCommand(nameOrAlias) {
        if (!nameOrAlias) return null;
        return byKey.get(String(nameOrAlias).trim().toLowerCase()) || null;
    }

    function hasCommand(nameOrAlias) {
        return Boolean(getCommand(nameOrAlias));
    }

    function listCommands() {
        return [...primary.values()];
    }

    function allCommandKeys() {
        return [...byKey.keys()];
    }

    for (const cmd of initialCommands) {
        registerCommand(cmd);
    }

    return {
        byKey,
        primary,
        registerCommand,
        getCommand,
        hasCommand,
        listCommands,
        allCommandKeys
    };
}

const defaultCommandModules = [
    ownerModule,
    groupModule,
    mediaModule,
    downloadModule,
    aiInfoModule,
    confessModule,
    funModule,
    menuModule
];

const defaultCommands = defaultCommandModules.flatMap((mod) => mod.commands || []);
const registry = createRegistry(defaultCommands);

module.exports = {
    VALID_QUOTA_TYPES,
    createRegistry,
    registry,
    byKey: registry.byKey,
    primary: registry.primary,
    registerCommand: registry.registerCommand,
    getCommand: registry.getCommand,
    hasCommand: registry.hasCommand,
    listCommands: registry.listCommands,
    allCommandKeys: registry.allCommandKeys
};
