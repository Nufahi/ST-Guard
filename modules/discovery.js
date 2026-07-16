/* ============================================================
 * Discovery — find installed extensions and collect their source files.
 *
 * ST server endpoint: GET /api/extensions/discover
 *   -> [{ type: 'system'|'local'|'global', name: 'third-party/<dir>'|'<dir>' }]
 * Third-party extensions are served from:
 *   /scripts/extensions/third-party/<dir>/...
 *
 * We fetch each extension's manifest.json, take its entry `js`, then follow
 * relative static/dynamic imports recursively to collect every JS file the
 * extension ships. Same-origin fetch only — files come from disk via the ST
 * server, so a malicious extension cannot fake them at runtime.
 * ============================================================ */
import { LOG_PREFIX } from './constants.js';

const THIRD_PARTY_BASE = 'scripts/extensions/third-party';
const MAX_FILES_PER_EXT = 80;      // safety valve against import cycles / huge trees
const MAX_FILE_SIZE = 2 * 1024 * 1024; // skip files bigger than 2 MB (likely bundled libs)

function ctx() { return SillyTavern.getContext(); }

function headers() {
    try {
        const c = ctx();
        if (typeof c.getRequestHeaders === 'function') return c.getRequestHeaders();
    } catch (e) { /* ignore */ }
    return { 'Content-Type': 'application/json' };
}

/** List installed third-party extensions.
 *  Returns [{ name, dir, type, baseUrl }]. */
export async function discoverExtensions() {
    let list = null;
    try {
        const res = await fetch('/api/extensions/discover', { headers: headers() });
        if (res.ok) list = await res.json();
    } catch (e) {
        console.warn(`${LOG_PREFIX} /api/extensions/discover failed`, e);
    }

    // Fallback: extensionNames from context (available after extensions load).
    if (!Array.isArray(list)) {
        try {
            const names = ctx().extensionNames || [];
            list = names.map((n) => ({ type: 'unknown', name: n }));
        } catch (e) {
            list = [];
        }
    }

    return list
        .filter((x) => x && typeof x.name === 'string' && x.name.startsWith('third-party/'))
        .map((x) => {
            const dir = x.name.replace(/^third-party\//, '');
            return {
                name: dir,
                dir,
                type: x.type || 'local',
                baseUrl: `${THIRD_PARTY_BASE}/${dir}`,
            };
        });
}

/** Read an installed extension's manifest.json (or null). */
export async function readManifest(ext) {
    try {
        const res = await fetch('/' + ext.baseUrl + '/manifest.json', { cache: 'no-cache' });
        if (res.ok) return await res.json();
    } catch (e) { /* ignore */ }
    return null;
}

/**
 * Collect every name an installed extension could plausibly use as its
 * settings / localStorage key. Folder name is often NOT the settings key,
 * so we also mine the manifest (display_name, js entry filename, homePage
 * repo name) which is what authors typically base their key on.
 * Returns an array of raw name strings (to be normalised by the caller).
 */
export async function collectExtensionNameHints(ext) {
    const hints = [ext.dir];
    const manifest = await readManifest(ext);
    if (manifest && typeof manifest === 'object') {
        if (typeof manifest.display_name === 'string') hints.push(manifest.display_name);
        if (typeof manifest.js === 'string') {
            // e.g. "index.js" -> "index" (rarely useful) but also "myExt.js" -> "myExt"
            hints.push(manifest.js.replace(/^\.?\//, '').replace(/\.(m?js|cjs)$/i, ''));
        }
        if (typeof manifest.homePage === 'string') {
            const repo = manifest.homePage.replace(/\/+$/, '').split('/').pop();
            if (repo) hints.push(repo);
        }
    }
    return hints.filter(Boolean);
}

/** Fetch a same-origin text file; returns null on any failure. */
async function fetchText(url) {
    try {
        const res = await fetch('/' + url.replace(/^\/+/, ''), { cache: 'no-cache' });
        if (!res.ok) return null;
        const len = Number(res.headers.get('content-length') || 0);
        if (len && len > MAX_FILE_SIZE) return null;
        const text = await res.text();
        if (text.length > MAX_FILE_SIZE) return null;
        return text;
    } catch (e) {
        return null;
    }
}

/** Extract relative import specifiers from JS source.
 *  Covers: import ... from './x.js'; export ... from './x.js';
 *          import('./x.js'); new URL('./x.js', import.meta.url) */
export function extractRelativeImports(source) {
    const specs = new Set();
    const patterns = [
        // static import/export ... from '...'
        /(?:^|[^\w$])(?:import|export)\s+[^'"()]*?from\s*['"]([^'"]+)['"]/g,
        // bare side-effect import: import './x.js'
        /(?:^|[^\w$])import\s*['"]([^'"]+)['"]/g,
        // dynamic import('...')
        /(?:^|[^\w$])import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        // worker/url constructions
        /new\s+URL\s*\(\s*['"]([^'"]+)['"]/g,
    ];
    for (const re of patterns) {
        let m;
        while ((m = re.exec(source)) !== null) {
            const spec = m[1];
            if (spec && (spec.startsWith('./') || spec.startsWith('../'))) specs.add(spec);
        }
    }
    return [...specs];
}

/** Resolve a relative specifier against a base path (both server-relative). */
export function resolvePath(baseFile, spec) {
    const baseDir = baseFile.split('/').slice(0, -1);
    const parts = spec.split('/');
    const stack = [...baseDir];
    for (const p of parts) {
        if (p === '.' || p === '') continue;
        if (p === '..') { stack.pop(); continue; }
        stack.push(p);
    }
    return stack.join('/');
}

/**
 * Collect all JS source files of one extension.
 * Returns { manifest, files: [{ path, source }], errors: [] }.
 */
export async function collectExtensionFiles(ext) {
    const errors = [];
    let manifest = null;
    try {
        const res = await fetch('/' + ext.baseUrl + '/manifest.json', { cache: 'no-cache' });
        if (res.ok) manifest = await res.json();
    } catch (e) { /* ignore */ }
    if (!manifest) errors.push('manifest_unreadable');

    const entry = manifest && typeof manifest.js === 'string' ? manifest.js : 'index.js';
    const entryPath = `${ext.baseUrl}/${entry.replace(/^\.?\//, '')}`;

    const files = [];
    const visited = new Set();
    const queue = [entryPath];

    while (queue.length && files.length < MAX_FILES_PER_EXT) {
        const path = queue.shift();
        if (visited.has(path)) continue;
        visited.add(path);

        // Only scan files that live inside the extension's own directory.
        if (!path.startsWith(ext.baseUrl + '/')) continue;
        // Only JS-ish files.
        if (!/\.(js|mjs|cjs)$/i.test(path)) continue;

        const source = await fetchText(path);
        if (source === null) {
            errors.push(`unreadable:${path}`);
            continue;
        }
        files.push({ path, source });

        for (const spec of extractRelativeImports(source)) {
            const resolved = resolvePath(path, spec);
            if (!visited.has(resolved)) queue.push(resolved);
        }
    }

    return { manifest, files, errors };
}
