/* Shared constants for ST-Guard. */
export const MODULE_NAME = 'ST-Guard';
export const LOG_PREFIX = '[ST-Guard]';

// Resolve the extension's server-relative path from THIS module's URL so the
// extension keeps working even if the containing folder is renamed.
function resolveExtPath() {
    try {
        const url = new URL(import.meta.url);
        let p = url.pathname.replace(/\/modules\/constants\.js.*$/, '');
        p = p.replace(/^\/+/, '');
        if (p) return p;
    } catch (e) { /* fall through */ }
    return `scripts/extensions/third-party/${MODULE_NAME}`;
}

export const EXT_PATH = resolveExtPath();

// Risk levels, ordered.
export const RISK = {
    NONE: 0,
    LOW: 1,
    MEDIUM: 2,
    HIGH: 3,
    CRITICAL: 4,
};

export const RISK_NAMES = ['none', 'low', 'medium', 'high', 'critical'];

/** Map a numeric score to a risk level. Thresholds are deliberately
 *  conservative: a single medium finding should not paint an extension red. */
export function scoreToRisk(score) {
    if (score >= 40) return RISK.CRITICAL;
    if (score >= 20) return RISK.HIGH;
    if (score >= 8) return RISK.MEDIUM;
    if (score >= 1) return RISK.LOW;
    return RISK.NONE;
}

// HTML escaping for safe rendering in the panel.
export function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function uid() {
    return 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
