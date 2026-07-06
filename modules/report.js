/* ============================================================
 * Report — UI: renders scan results and the orphans tab inside the
 * settings panel (settings.html provides the static shell).
 * ============================================================ */
import { RISK, RISK_NAMES, escapeHtml, LOG_PREFIX } from './constants.js';
import { t } from './i18n.js';
import { getSettings, save } from './settings.js';
import { scanAll } from './scanner.js';
import { detectOrphans, detectStaleCaches, buildBackup, downloadBackup, cleanOrphans } from './orphans.js';

let lastResults = [];
let lastOrphans = null;

function riskBadge(risk) {
    const name = RISK_NAMES[risk] || 'none';
    return `<span class="stg-badge stg-risk-${name}">${escapeHtml(t('risk.' + name))}</span>`;
}

function sevBadge(sev) {
    return `<span class="stg-badge stg-sev stg-risk-${escapeHtml(sev)}">${escapeHtml(t('sev.' + sev))}</span>`;
}

// ----------------------------------------------------------------------
// Scanner tab
// ----------------------------------------------------------------------

function renderFinding(f) {
    const relFile = f.file.replace(/^scripts\/extensions\/third-party\//, '');
    const ruleText = t('rule.' + f.ruleId);
    const meta = f.meta?.host ? ` <code class="stg-host">${escapeHtml(f.meta.host)}</code>` : '';
    const flags = [
        f.downgraded ? `<span class="stg-flag" title="${escapeHtml(t('finding.downgradedTip'))}">${escapeHtml(t('finding.downgraded'))}</span>` : '',
        f.escalated ? `<span class="stg-flag stg-flag-esc" title="${escapeHtml(t('finding.escalatedTip'))}">${escapeHtml(t('finding.escalated'))}</span>` : '',
    ].join('');
    return `
        <div class="stg-finding">
            <div class="stg-finding-head">
                ${sevBadge(f.severity)}
                <span class="stg-rule">${escapeHtml(ruleText)}</span>${meta}${flags}
            </div>
            <div class="stg-finding-loc"><code>${escapeHtml(relFile)}:${f.line}</code></div>
            <pre class="stg-excerpt">${escapeHtml(f.excerpt)}</pre>
        </div>`;
}

function renderResult(r) {
    const settings = getSettings();
    const trusted = settings.trusted.includes(r.ext.name);
    const findingsSorted = [...r.findings].sort((a, b) => b.weight - a.weight);
    const shown = findingsSorted.slice(0, 50);
    const more = findingsSorted.length - shown.length;
    const body = r.unreadable
        ? `<div class="stg-note">${escapeHtml(t('scan.unreadable'))}</div>`
        : (shown.length
            ? shown.map(renderFinding).join('') + (more > 0 ? `<div class="stg-note">${escapeHtml(t('scan.moreFindings', { n: more }))}</div>` : '')
            : `<div class="stg-note">${escapeHtml(t('scan.clean'))}</div>`);
    return `
        <details class="stg-result" data-ext="${escapeHtml(r.ext.name)}">
            <summary class="stg-result-head">
                ${riskBadge(r.risk)}
                <span class="stg-ext-name">${escapeHtml(r.ext.name)}</span>
                <span class="stg-ext-meta">${r.fileCount} ${escapeHtml(t('scan.files'))} · ${r.findings.length} ${escapeHtml(t('scan.findings'))}</span>
                <label class="stg-trust" title="${escapeHtml(t('scan.trustTip'))}">
                    <input type="checkbox" class="stg-trust-cb" data-ext="${escapeHtml(r.ext.name)}" ${trusted ? 'checked' : ''}>
                    <span>${escapeHtml(t('scan.trust'))}</span>
                </label>
            </summary>
            <div class="stg-result-body">${body}</div>
        </details>`;
}

export function renderResults(results) {
    lastResults = results;
    const $list = $('#stg_scan_results');
    if (!$list.length) return;
    if (!results.length) {
        $list.html(`<div class="stg-note">${escapeHtml(t('scan.none'))}</div>`);
        return;
    }
    $list.html(results.map(renderResult).join(''));
    $list.find('.stg-trust-cb').off('change.stg').on('change.stg', function () {
        const name = this.getAttribute('data-ext');
        const s = getSettings();
        if (this.checked) {
            if (!s.trusted.includes(name)) s.trusted.push(name);
        } else {
            s.trusted = s.trusted.filter((n) => n !== name);
        }
        save();
    });
}

export async function runScan(original) {
    const $btn = $('#stg_scan_btn');
    const $status = $('#stg_scan_status');
    $btn.prop('disabled', true);
    try {
        const results = await scanAll((cur, total, name) => {
            $status.text(t('scan.progress', { cur, total, name }));
        });
        renderResults(results);
        const s = getSettings();
        s.lastScanTime = Date.now();
        save();
        $status.text(t('scan.done', { n: results.length }));

        if (s.alertOnHighRisk) {
            const risky = results.filter((r) => r.risk >= RISK.HIGH && !s.trusted.includes(r.ext.name));
            if (risky.length && typeof toastr !== 'undefined') {
                const fn = (original && original.warning) || toastr.warning;
                fn.call(toastr, t('alert.highRisk', { names: risky.map((r) => r.ext.name).join(', ') }), t('app'), { timeOut: 10000 });
            }
        }
        return results;
    } catch (e) {
        console.error(`${LOG_PREFIX} scan failed`, e);
        $status.text(t('scan.failed'));
        return [];
    } finally {
        $btn.prop('disabled', false);
    }
}

// ----------------------------------------------------------------------
// Orphans tab
// ----------------------------------------------------------------------

function orphanRow(kind, key, size, preview) {
    const sizeText = size >= 1024 ? (size / 1024).toFixed(1) + ' KB' : size + ' B';
    return `
        <label class="stg-orphan">
            <input type="checkbox" class="stg-orphan-cb" data-kind="${kind}" data-key="${escapeHtml(key)}" checked>
            <span class="stg-orphan-key"><code>${escapeHtml(key)}</code></span>
            <span class="stg-orphan-size">${sizeText}</span>
            <details class="stg-orphan-preview"><summary>${escapeHtml(t('orphans.preview'))}</summary><pre>${escapeHtml(preview)}</pre></details>
        </label>`;
}

export function renderOrphans(data, staleCaches) {
    lastOrphans = data;
    const $box = $('#stg_orphans_results');
    if (!$box.length) return;

    const parts = [];

    if (data.settingsOrphans.length) {
        parts.push(`<div class="stg-group-title">${escapeHtml(t('orphans.settingsTitle'))}</div>`);
        parts.push(data.settingsOrphans.map((o) => orphanRow('settings', o.key, o.size, o.preview)).join(''));
    }
    if (data.localOrphans.length) {
        parts.push(`<div class="stg-group-title">${escapeHtml(t('orphans.localTitle'))}</div>`);
        parts.push(data.localOrphans.map((o) => orphanRow('local', o.key, o.size, o.preview)).join(''));
    }
    if (data.disabledOrphans.length) {
        parts.push(`<div class="stg-group-title">${escapeHtml(t('orphans.disabledTitle'))}</div>`);
        parts.push(data.disabledOrphans.map((n) => orphanRow('disabled', n, 0, n)).join(''));
    }
    if (data.artifacts.length) {
        parts.push(`<div class="stg-group-title">${escapeHtml(t('orphans.artifactsTitle'))}</div>`);
        parts.push(`<div class="stg-note">${escapeHtml(t('orphans.artifactsNote'))}</div>`);
        parts.push(data.artifacts.map((a) =>
            `<div class="stg-artifact"><code>${escapeHtml(a.type)}</code> ${escapeHtml(a.name)} <span class="stg-ext-meta">(${escapeHtml(t('orphans.artifactHint', { hint: a.hint }))})</span></div>`,
        ).join(''));
    }
    if (Array.isArray(staleCaches) && staleCaches.length) {
        parts.push(`<div class="stg-group-title">${escapeHtml(t('orphans.staleTitle'))}</div>`);
        parts.push(`<div class="stg-note">${escapeHtml(t('orphans.staleNote', { names: staleCaches.join(', ') }))}</div>`);
    }

    const hasCleanable = data.settingsOrphans.length || data.localOrphans.length || data.disabledOrphans.length;
    if (!parts.length) {
        $box.html(`<div class="stg-note">${escapeHtml(t('orphans.none'))}</div>`);
    } else {
        $box.html(parts.join(''));
    }
    $('#stg_clean_btn').prop('disabled', !hasCleanable).toggle(!!hasCleanable);
}

function collectSelection() {
    const selection = { settingsKeys: [], localKeys: [], disabledNames: [] };
    $('#stg_orphans_results .stg-orphan-cb:checked').each(function () {
        const kind = this.getAttribute('data-kind');
        const key = this.getAttribute('data-key');
        if (kind === 'settings') selection.settingsKeys.push(key);
        else if (kind === 'local') selection.localKeys.push(key);
        else if (kind === 'disabled') selection.disabledNames.push(key);
    });
    return selection;
}

export async function runOrphanScan() {
    const $btn = $('#stg_orphans_btn');
    const $status = $('#stg_orphans_status');
    $btn.prop('disabled', true);
    $status.text(t('orphans.scanning'));
    try {
        const [data, stale] = await Promise.all([detectOrphans(), detectStaleCaches()]);
        renderOrphans(data, stale);
        $status.text('');
    } catch (e) {
        console.error(`${LOG_PREFIX} orphan scan failed`, e);
        $status.text(t('orphans.failed'));
    } finally {
        $btn.prop('disabled', false);
    }
}

export async function runClean(original) {
    const selection = collectSelection();
    const total = selection.settingsKeys.length + selection.localKeys.length + selection.disabledNames.length;
    if (!total) return;

    // Confirm via ST popup when available.
    let confirmed = false;
    try {
        const c = SillyTavern.getContext();
        if (c.Popup?.show?.confirm) {
            confirmed = await c.Popup.show.confirm(t('orphans.confirmTitle'), t('orphans.confirmText', { n: total }));
        } else {
            confirmed = window.confirm(t('orphans.confirmText', { n: total }));
        }
    } catch (e) {
        confirmed = window.confirm(t('orphans.confirmText', { n: total }));
    }
    if (!confirmed) return;

    // Backup FIRST, always.
    const backup = buildBackup(selection);
    downloadBackup(backup);

    const res = cleanOrphans(selection);
    const msg = t('orphans.cleaned', {
        s: res.removedSettings, l: res.removedLocal, d: res.removedDisabled,
    });
    if (typeof toastr !== 'undefined') {
        const fn = (original && original.success) || toastr.success;
        fn.call(toastr, msg, t('app'));
    }
    // refresh the list
    await runOrphanScan();
}
