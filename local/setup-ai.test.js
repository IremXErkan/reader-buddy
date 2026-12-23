'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectPlatform, parseArgs, setupAi, PI_PACKAGES } = require('./scripts/setup-ai');

function seedPiPackages(localDir) {
    for (const pkg of PI_PACKAGES) {
        const dir = path.join(localDir, 'node_modules', ...pkg.split('/'));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version: '1.10.0' }));
    }
}

test('detectPlatform selects Windows, Linux and macOS installers and rejects unknown OS', () => {
    const win = detectPlatform('win32', 'x64');
    assert.equal(win.binary, 'agy.exe');
    assert.match(win.url, /install\.ps1$/);

    const linux = detectPlatform('linux', 'arm64');
    assert.equal(linux.binary, 'agy');
    assert.match(linux.url, /install\.sh$/);

    const mac = detectPlatform('darwin', 'arm64');
    assert.equal(mac.binary, 'agy');
    assert.match(mac.url, /install\.sh$/);

    assert.throws(() => detectPlatform('freebsd', 'x64'), /Desteklenmeyen işletim sistemi/);
});

test('parseArgs handles --check, --force and --dir', () => {
    const parsed = parseArgs(['--check', '--force', '--dir', 'custom-tools']);
    assert.equal(parsed.check, true);
    assert.equal(parsed.force, true);
    assert.equal(parsed.toolsDir, path.resolve('custom-tools'));
});

test('setupAi installs agy into local/.tools on Windows via PowerShell --dir and verifies version', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-setup-win-'));
    try {
        seedPiPackages(tmp);
        const toolsDir = path.join(tmp, '.tools');
        const calls = [];
        const result = await setupAi(['--dir', toolsDir], {
            platform: 'win32',
            arch: 'x64',
            localDir: tmp,
            env: { PATH: '' },
            log: () => {},
            fetchImpl: async url => {
                assert.match(url, /install\.ps1$/);
                return { ok: true, status: 200, statusText: 'OK', text: async () => '# mock ps1\n' };
            },
            run: (cmd, args) => {
                calls.push({ cmd, args });
                if (cmd === 'pwsh' && args[0] === '--version') return { status: 0, stdout: '7.4.0' };
                if (cmd === 'pwsh' && args.includes('--dir')) {
                    const dirIdx = args.indexOf('--dir');
                    fs.writeFileSync(path.join(args[dirIdx + 1], 'agy.exe'), 'mock');
                    return { status: 0 };
                }
                if (cmd.endsWith('agy.exe') && args[0] === '--version') return { status: 0, stdout: 'agy 1.5.30\n' };
                return { status: 1 };
            }
        });
        assert.equal(result.ok, true);
        assert.equal(result.agy.installed, true);
        assert.equal(result.agy.version, 'agy 1.5.30');
        assert.equal(fs.existsSync(path.join(toolsDir, 'agy.exe')), true);
        assert.ok(calls.some(c => c.cmd === 'pwsh' && c.args.includes('--dir') && c.args.includes(toolsDir)));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('setupAi installs agy into local/.tools on Linux via bash --dir and installs missing Pi via npm', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-setup-linux-'));
    try {
        const toolsDir = path.join(tmp, '.tools');
        const calls = [];
        const result = await setupAi(['--dir', toolsDir], {
            platform: 'linux',
            arch: 'x64',
            localDir: tmp,
            env: { PATH: '' },
            log: () => {},
            fetchImpl: async url => {
                assert.match(url, /install\.sh$/);
                return { ok: true, status: 200, statusText: 'OK', text: async () => '#!/bin/bash\n' };
            },
            run: (cmd, args) => {
                calls.push({ cmd, args });
                if (cmd === 'npm' && args[0] === 'install') {
                    seedPiPackages(tmp);
                    return { status: 0 };
                }
                if (cmd === 'bash' && args.includes('--dir')) {
                    const dirIdx = args.indexOf('--dir');
                    fs.writeFileSync(path.join(args[dirIdx + 1], 'agy'), '#!/bin/sh\n');
                    return { status: 0 };
                }
                if (cmd.endsWith('agy') && args[0] === '--version') return { status: 0, stdout: 'agy 1.5.30\n' };
                return { status: 1 };
            }
        });
        assert.equal(result.ok, true);
        assert.equal(result.pi.installed, true);
        assert.equal(result.agy.installed, true);
        assert.ok(calls.some(c => c.cmd === 'npm' && c.args[0] === 'install'));
        assert.ok(calls.some(c => c.cmd === 'bash' && c.args.includes('--dir') && c.args.includes(toolsDir)));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('setupAi respects SKIP_AI_SETUP and --check without mutating disk', async () => {
    const skipped = await setupAi([], { env: { SKIP_AI_SETUP: '1' }, log: () => {} });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, true);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-setup-check-'));
    try {
        const toolsDir = path.join(tmp, '.tools');
        const checked = await setupAi(['--check', '--dir', toolsDir], {
            platform: 'linux',
            arch: 'x64',
            localDir: tmp,
            env: { PATH: '' },
            log: () => {},
            run: () => ({ status: 1 })
        });
        assert.equal(checked.ok, false);
        assert.equal(fs.existsSync(toolsDir), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
