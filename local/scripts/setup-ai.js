'use strict';

// Cross-platform (Windows / Linux / macOS) AI runtime setup for Ink Reader:
// 1. Detects OS & architecture first.
// 2. Ensures Pi packages (@earendil-works/pi-ai, @earendil-works/pi-coding-agent) exist in local/node_modules.
// 3. Installs the official Antigravity CLI (`agy` / `agy.exe`) directly into local/.tools/ and verifies it.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LOCAL_DIR = path.resolve(__dirname, '..');
const DEFAULT_TOOLS_DIR = path.join(LOCAL_DIR, '.tools');
const PI_PACKAGES = ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent'];
const INSTALLERS = Object.freeze({
    win32: {
        label: 'Windows',
        binary: 'agy.exe',
        url: 'https://antigravity.google/cli/install.ps1',
        scriptName: 'install-agy.ps1'
    },
    linux: {
        label: 'Linux',
        binary: 'agy',
        url: 'https://antigravity.google/cli/install.sh',
        scriptName: 'install-agy.sh'
    },
    darwin: {
        label: 'macOS',
        binary: 'agy',
        url: 'https://antigravity.google/cli/install.sh',
        scriptName: 'install-agy.sh'
    }
});

function detectPlatform(platform = process.platform, arch = process.arch) {
    const spec = INSTALLERS[platform];
    if (!spec) {
        throw new Error(`Desteklenmeyen işletim sistemi: ${platform} (${arch}). Yalnız Windows, Linux ve macOS desteklenir.`);
    }
    return { platform, arch, ...spec };
}

function parseArgs(argv = process.argv.slice(2)) {
    const options = { check: false, force: false, help: false, toolsDir: DEFAULT_TOOLS_DIR };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--check') options.check = true;
        else if (arg === '--force') options.force = true;
        else if (arg === '-h' || arg === '--help') options.help = true;
        else if (arg === '--dir' || arg === '-d') {
            const next = argv[++i];
            if (!next) throw new Error('--dir parametresi için bir klasör yolu verilmelidir.');
            options.toolsDir = path.resolve(next);
        } else if (arg.startsWith('--dir=')) {
            options.toolsDir = path.resolve(arg.slice('--dir='.length));
        } else {
            throw new Error(`Bilinmeyen parametre: ${arg}`);
        }
    }
    return options;
}

function readPiVersions(localDir = LOCAL_DIR) {
    const versions = {};
    for (const pkg of PI_PACKAGES) {
        const pkgPath = path.join(localDir, 'node_modules', ...pkg.split('/'), 'package.json');
        try {
            const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            versions[pkg] = parsed.version || 'installed';
        } catch {
            versions[pkg] = null;
        }
    }
    return versions;
}

function findInPath(binaryName, envPath = process.env.PATH || '') {
    for (const dir of String(envPath).split(path.delimiter).filter(path.isAbsolute)) {
        const candidate = path.join(dir, binaryName);
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

function pickWindowsShell(run = spawnSync) {
    const pwsh = run('pwsh', ['--version'], { stdio: 'ignore', windowsHide: true });
    if (!pwsh.error && pwsh.status === 0) return 'pwsh';
    return 'powershell.exe';
}

function defaultRun(command, args, opts = {}) {
    const result = spawnSync(command, args, {
        encoding: 'utf8',
        windowsHide: true,
        ...opts
    });
    return result;
}

function ensurePiInstalled({ localDir, platform, check, run, log }) {
    let versions = readPiVersions(localDir);
    const missing = PI_PACKAGES.filter(pkg => !versions[pkg]);
    if (!missing.length) {
        log(`[Pi] Hazır: ${PI_PACKAGES.map(pkg => `${pkg}@${versions[pkg]}`).join(', ')}`);
        return { ok: true, installed: false, versions };
    }
    if (check) {
        log(`[Pi] Eksik paketler: ${missing.join(', ')}`);
        return { ok: false, installed: false, versions };
    }
    log(`[Pi] Eksik paketler (${missing.join(', ')}) local/node_modules içine kuruluyor...`);
    const isWin = platform === 'win32';
    const npmCmd = isWin ? 'npm.cmd' : 'npm';
    const res = run(npmCmd, ['install'], {
        cwd: localDir,
        stdio: 'inherit',
        shell: isWin
    });
    if (res.error || res.status !== 0) {
        throw new Error(`Pi paketleri kurulamadı (${res.error?.message || `çıkış kodu ${res.status}`}).`);
    }
    versions = readPiVersions(localDir);
    const stillMissing = PI_PACKAGES.filter(pkg => !versions[pkg]);
    if (stillMissing.length) {
        throw new Error(`npm install sonrası eksik Pi paketleri: ${stillMissing.join(', ')}`);
    }
    log(`[Pi] Kuruldu: ${PI_PACKAGES.map(pkg => `${pkg}@${versions[pkg]}`).join(', ')}`);
    return { ok: true, installed: true, versions };
}

function verifyAgyBinary(binaryPath, run = defaultRun) {
    const res = run(binaryPath, ['--version'], {
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1', NO_COLOR: '1' }
    });
    if (res.error || res.status !== 0) return null;
    return String(res.stdout || res.stderr || '').trim() || 'installed';
}

async function downloadInstaller(url, fetchImpl = globalThis.fetch) {
    if (typeof fetchImpl !== 'function') {
        throw new Error('Bu Node.js sürümünde yerleşik fetch() bulunamadı (Node 22+ gerekli).');
    }
    const response = await fetchImpl(url, { redirect: 'follow' });
    if (!response.ok) {
        throw new Error(`agy kurulum betiği indirilemedi (${response.status} ${response.statusText}).`);
    }
    const text = await response.text();
    if (!text.trim()) throw new Error('İndirilen agy kurulum betiği boş.');
    return text;
}

async function ensureAgyInstalled({ info, toolsDir, check, force, run, fetchImpl, log, envPath }) {
    const targetPath = path.join(toolsDir, info.binary);
    const existsInTools = fs.existsSync(targetPath);

    if (existsInTools && !force) {
        const version = verifyAgyBinary(targetPath, run);
        if (version) {
            log(`[agy] Proje klasöründe hazır: ${targetPath} (${version})`);
            return { ok: true, installed: false, path: targetPath, version };
        }
        if (check) {
            log(`[agy] Dosya var ama çalıştırılamadı: ${targetPath}`);
            return { ok: false, installed: false, path: targetPath, version: null };
        }
        log(`[agy] Mevcut dosya doğrulanamadı, yeniden kuruluyor: ${targetPath}`);
    }

    if (check) {
        const onPath = findInPath(info.binary, envPath);
        if (onPath) {
            const version = verifyAgyBinary(onPath, run);
            log(`[agy] Proje klasöründe yok; sistem PATH'inde bulundu: ${onPath} (${version || '?'})`);
            return { ok: Boolean(version), installed: false, path: onPath, version, inTools: false };
        }
        log(`[agy] Bulunamadı (${targetPath} veya PATH). Kurmak için: npm --prefix local run ai:setup`);
        return { ok: false, installed: false, path: null, version: null, inTools: false };
    }

    await fsp.mkdir(toolsDir, { recursive: true });
    if (force && fs.existsSync(targetPath)) {
        await fsp.rm(targetPath, { force: true });
    }

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reader-agy-setup-'));
    const scriptPath = path.join(tmpDir, info.scriptName);
    try {
        log(`[agy] ${info.label} (${info.arch}) için resmi kurulum betiği indiriliyor...`);
        const scriptContent = await downloadInstaller(info.url, fetchImpl);
        await fsp.writeFile(scriptPath, scriptContent, { encoding: 'utf8', mode: 0o700 });

        log(`[agy] ${toolsDir} klasörüne kuruluyor...`);
        let res;
        if (info.platform === 'win32') {
            const ps = pickWindowsShell(run);
            res = run(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '--dir', toolsDir], {
                stdio: 'inherit'
            });
        } else {
            res = run('bash', [scriptPath, '--dir', toolsDir], {
                stdio: 'inherit'
            });
        }
        if (res.error || res.status !== 0) {
            throw new Error(`agy kurulumu başarısız oldu (${res.error?.message || `çıkış kodu ${res.status}`}).`);
        }
        if (info.platform !== 'win32' && fs.existsSync(targetPath)) {
            await fsp.chmod(targetPath, 0o755).catch(() => {});
        }
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    if (!fs.existsSync(targetPath)) {
        throw new Error(`Kurulum tamamlandı ama beklenen dosya bulunamadı: ${targetPath}`);
    }
    const version = verifyAgyBinary(targetPath, run);
    if (!version) {
        throw new Error(`Kurulan agy doğrulanamadı: ${targetPath}`);
    }
    log(`[agy] Kuruldu ve doğrulandı: ${targetPath} (${version})`);
    return { ok: true, installed: true, path: targetPath, version };
}

async function setupAi(argv = process.argv.slice(2), deps = {}) {
    const env = deps.env || process.env;
    const log = deps.log || console.log;
    const options = parseArgs(argv);

    if (options.help) {
        log('Kullanım: node local/scripts/setup-ai.js [--check] [--force] [--dir <klasör>]');
        log('  --check   Kurulum yapmadan Pi ve agy durumunu kontrol eder.');
        log('  --force   local/.tools içindeki agy ikilisini yeniden indirip kurar.');
        log('  --dir     agy kurulum klasörünü değiştirir (varsayılan: local/.tools).');
        return { ok: true, help: true };
    }
    if (env.SKIP_AI_SETUP === '1' || env.SKIP_AI_SETUP === 'true') {
        log('[AI Setup] SKIP_AI_SETUP etkin, kurulum atlandı.');
        return { ok: true, skipped: true };
    }

    const info = detectPlatform(deps.platform, deps.arch);
    log(`[AI Setup] İşletim sistemi: ${info.label} (${info.platform}/${info.arch})`);

    const run = deps.run || defaultRun;
    const localDir = deps.localDir || LOCAL_DIR;
    const pi = ensurePiInstalled({ localDir, platform: info.platform, check: options.check, run, log });
    const agy = await ensureAgyInstalled({
        info,
        toolsDir: options.toolsDir,
        check: options.check,
        force: options.force,
        run,
        fetchImpl: deps.fetchImpl || globalThis.fetch,
        log,
        envPath: env.PATH
    });

    const ok = pi.ok && agy.ok;
    if (ok) log('[AI Setup] Tüm AI araçları (Pi + agy) hazır.');
    return { ok, platform: info, pi, agy };
}

if (require.main === module) {
    setupAi().then(result => {
        if (!result.ok) process.exit(1);
    }).catch(error => {
        console.error('[AI Setup] Hata:', error.message);
        process.exit(1);
    });
}

module.exports = {
    detectPlatform,
    parseArgs,
    readPiVersions,
    pickWindowsShell,
    setupAi,
    INSTALLERS,
    PI_PACKAGES,
    DEFAULT_TOOLS_DIR
};
