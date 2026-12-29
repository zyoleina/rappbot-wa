'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const commandsIndex = require('../src/commands');

const ROOT = path.resolve(__dirname, '..');

function walkJsFiles(dir, out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkJsFiles(full, out);
        else if (ent.name.endsWith('.js')) out.push(full);
    }
    return out;
}

function resolveRelativeModule(fromFile, spec) {
    const base = path.resolve(path.dirname(fromFile), spec);
    const candidates = [
        base,
        `${base}.js`,
        `${base}.json`,
        path.join(base, 'index.js')
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
}

test('parity: every relative require() across index.js, config.js, and src/** resolves to an existing file with zero circular deps', () => {
    const targetFiles = [
        path.join(ROOT, 'index.js'),
        path.join(ROOT, 'config.js'),
        ...walkJsFiles(path.join(ROOT, 'src')).sort()
    ];

    const graph = {};
    for (const file of targetFiles) {
        const rel = path.relative(ROOT, file);
        const src = fs.readFileSync(file, 'utf8');
        const specs = [...src.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((m) => m[1]);
        graph[rel] = [];

        for (const spec of specs) {
            const resolved = resolveRelativeModule(file, spec);
            assert.ok(resolved, `Unresolved relative require("${spec}") in ${rel}`);
            graph[rel].push(path.relative(ROOT, resolved));
        }
    }

    // Verify acyclic graph across index.js, config.js, and src/**
    const visiting = new Set();
    const visited = new Set();
    const cycles = [];
    function dfs(node, stack) {
        visiting.add(node);
        for (const next of graph[node] || []) {
            if (visiting.has(next)) {
                cycles.push([...stack, next]);
            } else if (!visited.has(next)) {
                dfs(next, [...stack, next]);
            }
        }
        visiting.delete(node);
        visited.add(node);
    }
    for (const node of Object.keys(graph)) {
        if (!visited.has(node)) dfs(node, [node]);
    }

    assert.equal(cycles.length, 0, `Circular dependencies found: ${JSON.stringify(cycles)}`);
});

test('parity: all command === literals in bot.legacy.js are registered in src/commands/index.js', (t) => {
    const legacyPath = path.join(ROOT, 'bot.legacy.js');
    const fallbackBotPath = path.join(ROOT, 'bot.js');
    const targetPath = fs.existsSync(legacyPath)
        ? legacyPath
        : (fs.existsSync(fallbackBotPath) ? fallbackBotPath : null);

    if (!targetPath) {
        t.skip('bot.legacy.js and bot.js are absent (legacy monolith removed)');
        return;
    }

    const legacySrc = fs.readFileSync(targetPath, 'utf8');
    const legacyCommands = new Set();

    for (const m of legacySrc.matchAll(/\bcommand\s*===\s*['"]([a-z0-9]+)['"]/g)) {
        legacyCommands.add(m[1]);
    }
    for (const m of legacySrc.matchAll(/\[([^\]]+)\]\.includes\(command\)/g)) {
        for (const s of m[1].matchAll(/['"]([a-z0-9]+)['"]/g)) {
            legacyCommands.add(s[1]);
        }
    }

    const registeredKeys = new Set(commandsIndex.allCommandKeys());
    const missing = [...legacyCommands].filter((cmd) => !registeredKeys.has(cmd)).sort();
    const extra = [...registeredKeys].filter((cmd) => !legacyCommands.has(cmd)).sort();

    assert.deepEqual(missing, [], `Commands missing from registry: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `Unexpected extra commands in registry: ${extra.join(', ')}`);
});

test('parity: scripts/yamnet.tflite sits next to scripts/yamnet_check.py and index.js wires required hooks', () => {
    const yamnetPy = path.join(ROOT, 'scripts', 'yamnet_check.py');
    const yamnetModel = path.join(ROOT, 'scripts', 'yamnet.tflite');
    assert.equal(fs.existsSync(yamnetPy), true, 'scripts/yamnet_check.py should exist');
    assert.equal(fs.existsSync(yamnetModel), true, 'scripts/yamnet.tflite should sit next to scripts/yamnet_check.py');
    assert.ok(fs.statSync(yamnetModel).size > 0, 'scripts/yamnet.tflite should be non-empty');

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.main, 'index.js');
    assert.equal(pkg.scripts.start, 'node index.js');

    const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const requiredTokens = [
        'loadDB',
        'flushDB',
        'blacklistedGroups',
        'blacklistedUsers',
        'trapOffGroups',
        'scanGroupMessageForTrap',
        'getCommand',
        'wrapSendMessageWithRateLimit',
        'SIGINT',
        'SIGTERM'
    ];
    for (const token of requiredTokens) {
        assert.ok(
            indexSrc.includes(token),
            `index.js is missing required reference: ${token}`
        );
    }
});
