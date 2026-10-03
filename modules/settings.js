/* Settings: defaults, deep merge, accessors. */
import { MODULE_NAME } from './constants.js';

export const defaultSettings = {
    // scan automatically shortly after ST finishes loading
    autoScanOnStart: false,
    // show a toastr alert when a scan finds HIGH/CRITICAL issues
    alertOnHighRisk: true,
    // Independent browser snapshots of the open chat.
    chatBackups: true,
    chatAutoRestore: true,
    // extension names (manifest folder names) the user explicitly trusts;
    // findings for them are still listed but never alerted
    trusted: [],
    // active leftovers filter: 'all' | 'disabled' | 'both'
    orphanFilter: 'both',
    // last scan results cache: { time, results: [...] } (not persisted heavily)
    lastScanTime: 0,
};

export function mergeSettings(defaults, saved) {
    const out = Array.isArray(defaults) ? [] : {};
    for (const k in defaults) {
        if (!Object.prototype.hasOwnProperty.call(defaults, k)) continue;
        const dv = defaults[k];
        const sv = saved ? saved[k] : undefined;
        if (dv && typeof dv === 'object' && !Array.isArray(dv)) {
            out[k] = mergeSettings(dv, (sv && typeof sv === 'object') ? sv : {});
        } else {
            out[k] = (sv !== undefined) ? sv : dv;
        }
    }
    if (saved && typeof saved === 'object' && !Array.isArray(saved) && !Array.isArray(defaults)) {
        for (const k in saved) {
            if (!Object.prototype.hasOwnProperty.call(out, k)) out[k] = saved[k];
        }
    }
    return out;
}

let _extensionSettings = null;
let _saveSettingsDebounced = null;
let _settings = null;

export function initSettings(context) {
    _extensionSettings = context.extensionSettings;
    _saveSettingsDebounced = context.saveSettingsDebounced;
    _settings = mergeSettings(defaultSettings, _extensionSettings[MODULE_NAME]);
    if (!Array.isArray(_settings.trusted)) _settings.trusted = [];
    if (typeof _settings.chatBackups !== 'boolean') _settings.chatBackups = true;
    if (typeof _settings.chatAutoRestore !== 'boolean') _settings.chatAutoRestore = true;
    _extensionSettings[MODULE_NAME] = _settings;
    return _settings;
}

export function getSettings() {
    if (!_settings) {
        _settings = mergeSettings(defaultSettings, _extensionSettings ? _extensionSettings[MODULE_NAME] : null);
        if (_extensionSettings) _extensionSettings[MODULE_NAME] = _settings;
    }
    return _settings;
}

export function save() {
    if (_saveSettingsDebounced) _saveSettingsDebounced();
}
