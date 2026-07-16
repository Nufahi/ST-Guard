/* ============================================================
 * Orphans — detect (and optionally clean) leftovers from removed extensions.
 *
 * What survives after an extension is deleted:
 *   1. extensionSettings['<module key>'] in settings.json  — cleanable
 *   2. localStorage keys the extension created              — cleanable
 *   3. stale names in extensionSettings.disabledExtensions  — cleanable
 *   4. stale browser HTTP cache of extension modules        — detect + hint
 *   5. artifacts in other stores (regex scripts, QR sets,
 *      chat_metadata)                                       — DETECT ONLY
 *
 * IMPORTANT: a module key in extensionSettings does not have to equal the
 * extension's folder name. We therefore match by normalized name and mark
 * everything as "probable" — the user always confirms, and we export a JSON
 * backup before deleting anything.
 * ============================================================ */
import { LOG_PREFIX } from './constants.js';
import { discoverExtensions, collectExtensionNameHints } from './discovery.js';

function ctx() { return SillyTavern.getContext(); }

/** extension_settings keys owned by SillyTavern CORE and built-in extensions.
 *  These must never be reported as orphans. */
export const BUILTIN_KEYS = new Set([
    // core plumbing
    'apiUrl', 'apiKey', 'autoConnect', 'notifyUpdates', 'disabledExtensions',
    'expressionOverrides',
    // built-in extensions / features
    'memory', 'note', 'caption', 'expressions', 'connectionManager', 'dice',
    'regex', 'regex_presets', 'character_allowed_regex', 'preset_allowed_regex',
    'tts', 'sd', 'chromadb', 'translate', 'objective', 'quickReply',
    'quickReplyV2', 'randomizer', 'speech_recognition', 'rvc', 'hypebot',
    'vectors', 'variables', 'attachments', 'character_attachments',
    'disabled_attachments', 'gallery', 'assets', 'idle', 'cfg', 'blip',
    'emulatorjs', 'duplicate_finder', 'screen_share', 'websearch', 'timelines',
]);

/** Normalize a name for fuzzy matching: lowercase, alphanumerics only. */
export function normalizeName(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Common folder-name prefixes that authors drop in their settings keys. */
function nameVariants(name) {
    const v = new Set();
    const n = normalizeName(name);
    v.add(n);
    v.add(n.replace(/^st/, ''));
    v.add(n.replace(/^sillytavern/, ''));
    v.add(n.replace(/^extension/, ''));
    v.delete('');
    return v;
}

/** Build a combined variant set from several name hints for one extension. */
function variantsFromHints(hints) {
    const set = new Set();
    for (const h of hints) for (const v of nameVariants(h)) set.add(v);
    return set;
}

// Minimum token length before we allow a fuzzy substring match. Short tokens
// (e.g. "note", "sd", "tts") collide far too easily, so those require an exact
// variant match only.
const FUZZY_MIN_LEN = 5;

/** True if the key plausibly belongs to one of the installed extensions.
 *  Matching is deliberately GENEROUS: it is far safer to keep a real leftover
 *  in the list unmatched-by-mistake than to flag data of an INSTALLED
 *  extension as "removed" and auto-select it for deletion. */
function matchesInstalled(key, installedVariantSets) {
    const keyVariants = nameVariants(key);
    for (const instSet of installedVariantSets) {
        for (const kv of keyVariants) {
            if (instSet.has(kv)) return true;
            // Substring match for reasonably long tokens in either direction:
            // e.g. key "worldInfoDrawerSettings" vs installed "worldInfoDrawer".
            if (kv.length >= FUZZY_MIN_LEN) {
                for (const iv of instSet) {
                    if (iv.length >= FUZZY_MIN_LEN && (iv.includes(kv) || kv.includes(iv))) {
                        return true;
                    }
                }
            }
        }
    }
    return false;
}

/**
 * Detect orphaned data.
 * Returns {
 *   settingsOrphans:     [{ key, size, preview }],   // REMOVED ext -> settings.json
 *   localOrphans:        [{ key, size, preview }],   // REMOVED ext -> localStorage
 *   disabledOrphans:     [name],                     // REMOVED ext still in disabledExtensions
 *   disabledDataSettings:[{ key, size, preview, ext }], // INSTALLED-but-disabled ext -> settings.json
 *   disabledDataLocal:   [{ key, size, preview, ext }], // INSTALLED-but-disabled ext -> localStorage
 *   artifacts:           [{ type, name, hint }],     // detect-only
 * }
 *
 * IMPORTANT distinction:
 *   - "orphan*" data belongs to a REMOVED extension  -> safe to delete (auto-checked).
 *   - "disabledData*" belongs to an extension that is STILL INSTALLED but disabled
 *     -> NOT safe to blindly delete (never auto-checked); shown for awareness only.
 */
export async function detectOrphans() {
    const c = ctx();
    const installed = await discoverExtensions();
    // Build a rich variant set per extension from folder name + manifest hints
    // (display_name / entry / repo), since the settings key rarely equals the
    // folder name.
    const hintSets = await Promise.all(installed.map((e) => collectExtensionNameHints(e)));
    const installedVariantSets = hintSets.map((hints) => variantsFromHints(hints));
    const extensionSettings = c.extensionSettings || {};

    // Set of installed extensions that are currently DISABLED (installed on disk
    // but listed in disabledExtensions). Each entry keeps its variant set so we
    // can attribute settings/localStorage keys back to a specific extension.
    const disabledList = Array.isArray(extensionSettings.disabledExtensions)
        ? extensionSettings.disabledExtensions : [];
    const disabledBare = new Set(disabledList.map((n) => String(n).replace(/^third-party\//, '')));
    const installedDisabled = installed
        .map((e, i) => ({ e, variants: installedVariantSets[i] }))
        .filter(({ e }) => disabledBare.has(e.dir))
        .map(({ e, variants }) => ({ dir: e.dir, variants }));

    function matchDisabledExt(key) {
        const kv = nameVariants(key);
        for (const d of installedDisabled) {
            for (const v of d.variants) {
                if (kv.has(v)) return d.dir;
                if (v.length >= FUZZY_MIN_LEN) {
                    for (const k of kv) {
                        if (k.length >= FUZZY_MIN_LEN && (k.includes(v) || v.includes(k))) return d.dir;
                    }
                }
            }
        }
        return null;
    }

    function previewOf(value) {
        const str = typeof value === 'string' ? value : (() => {
            try { return JSON.stringify(value); } catch (e) { return '(unserializable)'; }
        })();
        return { size: str.length, preview: str.length > 300 ? str.slice(0, 300) + '…' : str };
    }

    // ---- 1. extensionSettings: split orphans vs disabled-but-installed ----
    const settingsOrphans = [];
    const disabledDataSettings = [];
    for (const key of Object.keys(extensionSettings)) {
        if (BUILTIN_KEYS.has(key)) continue;
        if (matchesInstalled(key, installedVariantSets)) {
            // Belongs to an installed extension. Only surface it if that
            // extension is currently disabled (awareness only).
            const ext = matchDisabledExt(key);
            if (ext) {
                const { size, preview } = previewOf(extensionSettings[key]);
                disabledDataSettings.push({ key, size, preview, ext });
            }
            continue;
        }
        const { size, preview } = previewOf(extensionSettings[key]);
        settingsOrphans.push({ key, size, preview });
    }

    // ---- 2. localStorage: split orphans vs disabled-but-installed ----------
    const localOrphans = [];
    const disabledDataLocal = [];
    const LS_EXT_HINT = /^(st[-_]|sillytavern|ext[-_]|extension[-_])/i;
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key) continue;
            // ST core's own keys
            if (['language', 'accountStorage'].includes(key)) continue;
            if (key.startsWith('SillyTavern.')) continue; // core namespaced
            if (!LS_EXT_HINT.test(key)) continue;
            const value = localStorage.getItem(key) || '';
            const { size, preview } = previewOf(value);
            if (matchesInstalled(key, installedVariantSets)) {
                const ext = matchDisabledExt(key);
                if (ext) disabledDataLocal.push({ key, size, preview, ext });
                continue;
            }
            localOrphans.push({ key, size, preview });
        }
    } catch (e) {
        console.warn(`${LOG_PREFIX} localStorage inspection failed`, e);
    }

    // ---- 3. disabledExtensions orphans --------------------------------
    const disabledOrphans = [];
    const disabled = disabledList;
    const installedFullNames = new Set();
    for (const e of installed) {
        installedFullNames.add(e.dir);
        installedFullNames.add('third-party/' + e.dir);
    }
    for (const name of disabled) {
        const bare = String(name).replace(/^third-party\//, '');
        // built-in extensions also appear here by bare name; only flag
        // third-party-looking entries that are not installed.
        const isThirdPartyStyle = name.startsWith('third-party/') || /^st[-_]|^sillytavern/i.test(bare);
        if (!isThirdPartyStyle) continue;
        if (installedFullNames.has(name) || installedFullNames.has(bare)) continue;
        disabledOrphans.push(name);
    }

    // ---- 4. artifacts in other stores (DETECT ONLY) --------------------
    const artifacts = [];
    const orphanTokens = new Set();
    for (const o of settingsOrphans) for (const v of nameVariants(o.key)) if (v.length >= 5) orphanTokens.add(v);
    try {
        const regexScripts = Array.isArray(extensionSettings.regex) ? extensionSettings.regex : [];
        for (const rs of regexScripts) {
            const n = normalizeName(rs?.scriptName);
            for (const tok of orphanTokens) {
                if (n.includes(tok)) {
                    artifacts.push({ type: 'regex', name: rs.scriptName, hint: tok });
                    break;
                }
            }
        }
    } catch (e) { /* ignore */ }

    return {
        settingsOrphans, localOrphans, disabledOrphans,
        disabledDataSettings, disabledDataLocal,
        artifacts,
    };
}

// ----------------------------------------------------------------------
// Cleanup (explicit user action only). Always returns the removed payload
// so the caller can offer a backup download BEFORE committing.
// ----------------------------------------------------------------------

/** Build a JSON backup object of everything about to be deleted. */
export function buildBackup(selection) {
    const c = ctx();
    const backup = {
        createdAt: new Date().toISOString(),
        tool: 'ST-Guard',
        extensionSettings: {},
        localStorage: {},
        disabledExtensions: [],
    };
    for (const key of selection.settingsKeys || []) {
        backup.extensionSettings[key] = c.extensionSettings?.[key];
    }
    for (const key of selection.localKeys || []) {
        try { backup.localStorage[key] = localStorage.getItem(key); } catch (e) { /* ignore */ }
    }
    backup.disabledExtensions = [...(selection.disabledNames || [])];
    return backup;
}

/** Trigger a browser download of the backup JSON. */
export function downloadBackup(backup) {
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `st-guard-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Perform the cleanup. selection = { settingsKeys, localKeys, disabledNames }.
 *  Returns { removedSettings, removedLocal, removedDisabled }. */
export function cleanOrphans(selection) {
    const c = ctx();
    let removedSettings = 0;
    let removedLocal = 0;
    let removedDisabled = 0;

    for (const key of selection.settingsKeys || []) {
        if (BUILTIN_KEYS.has(key)) continue; // hard safety
        if (c.extensionSettings && Object.prototype.hasOwnProperty.call(c.extensionSettings, key)) {
            delete c.extensionSettings[key];
            removedSettings++;
        }
    }

    for (const key of selection.localKeys || []) {
        try {
            if (localStorage.getItem(key) !== null) {
                localStorage.removeItem(key);
                removedLocal++;
            }
        } catch (e) { /* ignore */ }
    }

    const names = new Set(selection.disabledNames || []);
    if (names.size && Array.isArray(c.extensionSettings?.disabledExtensions)) {
        const before = c.extensionSettings.disabledExtensions.length;
        c.extensionSettings.disabledExtensions =
            c.extensionSettings.disabledExtensions.filter((n) => !names.has(n));
        removedDisabled = before - c.extensionSettings.disabledExtensions.length;
    }

    if (removedSettings || removedDisabled) {
        try { c.saveSettingsDebounced(); } catch (e) { console.error(`${LOG_PREFIX} save failed`, e); }
    }
    return { removedSettings, removedLocal, removedDisabled };
}

/**
 * Restore data from a backup object previously produced by buildBackup().
 * Re-writes extensionSettings entries, localStorage keys and re-adds
 * disabledExtensions names. Existing values are overwritten.
 * Returns { restoredSettings, restoredLocal, restoredDisabled } or throws
 * if the object is not a recognisable ST-Guard backup.
 */
export function restoreBackup(backup) {
    if (!backup || typeof backup !== 'object') {
        throw new Error('invalid backup: not an object');
    }
    const hasKnownShape =
        backup.extensionSettings || backup.localStorage || backup.disabledExtensions;
    if (!hasKnownShape) {
        throw new Error('invalid backup: missing expected fields');
    }

    const c = ctx();
    let restoredSettings = 0;
    let restoredLocal = 0;
    let restoredDisabled = 0;

    // extensionSettings
    const es = backup.extensionSettings;
    if (es && typeof es === 'object' && c.extensionSettings) {
        for (const key of Object.keys(es)) {
            if (es[key] === undefined) continue;
            c.extensionSettings[key] = es[key];
            restoredSettings++;
        }
    }

    // localStorage
    const ls = backup.localStorage;
    if (ls && typeof ls === 'object') {
        for (const key of Object.keys(ls)) {
            const val = ls[key];
            if (val === null || val === undefined) continue;
            try { localStorage.setItem(key, String(val)); restoredLocal++; } catch (e) { /* ignore */ }
        }
    }

    // disabledExtensions (merge without duplicates)
    const dis = backup.disabledExtensions;
    if (Array.isArray(dis) && dis.length && c.extensionSettings) {
        if (!Array.isArray(c.extensionSettings.disabledExtensions)) {
            c.extensionSettings.disabledExtensions = [];
        }
        const set = new Set(c.extensionSettings.disabledExtensions);
        for (const name of dis) {
            if (!set.has(name)) {
                c.extensionSettings.disabledExtensions.push(name);
                set.add(name);
                restoredDisabled++;
            }
        }
    }

    if (restoredSettings || restoredDisabled) {
        try { c.saveSettingsDebounced(); } catch (e) { console.error(`${LOG_PREFIX} save failed`, e); }
    }
    return { restoredSettings, restoredLocal, restoredDisabled };
}

// ----------------------------------------------------------------------
// Stale HTTP cache detection
// ----------------------------------------------------------------------

/** Compare the cached copy of an extension's entry file with a fresh one.
 *  Returns true when the browser cache is STALE (differs from disk). */
export async function isCacheStale(ext) {
    const manifest = await fetch('/' + ext.baseUrl + '/manifest.json', { cache: 'reload' })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const entry = manifest && typeof manifest.js === 'string' ? manifest.js : 'index.js';
    const url = '/' + ext.baseUrl + '/' + entry.replace(/^\.?\//, '');
    try {
        const [cached, fresh] = await Promise.all([
            fetch(url, { cache: 'force-cache' }).then((r) => (r.ok ? r.text() : null)),
            fetch(url, { cache: 'reload' }).then((r) => (r.ok ? r.text() : null)),
        ]);
        if (cached === null || fresh === null) return false;
        return cached !== fresh;
    } catch (e) {
        return false;
    }
}

/** Check all installed extensions for stale cache. Returns [extName]. */
export async function detectStaleCaches() {
    const installed = await discoverExtensions();
    const stale = [];
    for (const ext of installed) {
        if (await isCacheStale(ext)) stale.push(ext.name);
    }
    return stale;
}
