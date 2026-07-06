/* ============================================================
 * Scanner — static analysis engine.
 *
 * Pipeline per extension:
 *   1. strip comments (so commented-out code doesn't trigger),
 *   2. run signature rules (signatures.js),
 *   3. extract network sinks with URL literals, classify hosts,
 *   4. apply combo logic (e.g. keylogger only scores high when the
 *      extension also talks to an unknown external host),
 *   5. compute total score -> risk level.
 *
 * A finding: { ruleId, category, severity, weight, file, line, excerpt }
 * A result:  { ext, manifest, risk, score, findings, files, errors }
 * ============================================================ */
import { RISK, scoreToRisk } from './constants.js';
import { RULES, SEVERITY_WEIGHT, BENIGN_HOSTS } from './signatures.js';
import { discoverExtensions, collectExtensionFiles } from './discovery.js';

/** Strip // line comments and block comments while PRESERVING line count
 *  (every removed char that is a newline stays a newline) so reported line
 *  numbers match the real file. String literals are respected well enough
 *  for signature purposes (this is a lexer-lite, not a full parser). */
export function stripComments(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    let mode = 'code'; // code | line | block | sq | dq | tpl
    while (i < n) {
        const c = src[i];
        const c2 = src[i + 1];
        if (mode === 'code') {
            if (c === '/' && c2 === '/') { mode = 'line'; i += 2; out += '  '; continue; }
            if (c === '/' && c2 === '*') { mode = 'block'; i += 2; out += '  '; continue; }
            if (c === '\'') { mode = 'sq'; out += c; i++; continue; }
            if (c === '"') { mode = 'dq'; out += c; i++; continue; }
            if (c === '`') { mode = 'tpl'; out += c; i++; continue; }
            out += c; i++; continue;
        }
        if (mode === 'line') {
            if (c === '\n') { mode = 'code'; out += '\n'; } else { out += ' '; }
            i++; continue;
        }
        if (mode === 'block') {
            if (c === '*' && c2 === '/') { mode = 'code'; out += '  '; i += 2; continue; }
            out += (c === '\n') ? '\n' : ' ';
            i++; continue;
        }
        // string modes
        if (c === '\\') { out += c + (c2 || ''); i += 2; continue; }
        if ((mode === 'sq' && c === '\'') || (mode === 'dq' && c === '"') || (mode === 'tpl' && c === '`')) {
            mode = 'code';
        }
        out += c; i++; continue;
    }
    return out;
}

function lineOf(src, index) {
    let line = 1;
    for (let i = 0; i < index && i < src.length; i++) {
        if (src[i] === '\n') line++;
    }
    return line;
}

function excerptAt(src, index, len = 90) {
    const start = src.lastIndexOf('\n', index) + 1;
    let end = src.indexOf('\n', index);
    if (end === -1) end = src.length;
    let text = src.slice(start, end).trim();
    if (text.length > len) text = text.slice(0, len) + '…';
    return text;
}

// ----------------------------------------------------------------------
// Network sink extraction
// ----------------------------------------------------------------------
const URL_LITERAL_RE = /['"`](https?:\/\/[^'"`\s]+|wss?:\/\/[^'"`\s]+)['"`]/g;
const SINK_NEAR_RE = /\b(fetch|XMLHttpRequest|WebSocket|sendBeacon|axios|\$\.(?:ajax|get|post))\b/;

function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch (e) { return null; }
}

function isBenignHost(host) {
    if (!host) return false;
    return BENIGN_HOSTS.some((b) => host === b || host.endsWith('.' + b));
}

/** Find external URL literals and classify them.
 *  Returns findings for the 'exfiltration' category. */
function scanNetwork(file, src) {
    const findings = [];
    let m;
    URL_LITERAL_RE.lastIndex = 0;
    while ((m = URL_LITERAL_RE.exec(src)) !== null) {
        const url = m[1];
        const host = hostOf(url);
        if (!host) continue;

        // Ignore homepage-style links that are clearly not network sinks:
        // check a window of surrounding code for an actual network API.
        const winStart = Math.max(0, m.index - 200);
        const winEnd = Math.min(src.length, m.index + 200);
        const windowSrc = src.slice(winStart, winEnd);
        const nearSink = SINK_NEAR_RE.test(windowSrc);
        const isWs = url.startsWith('ws');

        if (!nearSink && !isWs) continue;

        const benign = isBenignHost(host);
        findings.push({
            ruleId: benign ? 'external_url_known' : 'external_url_unknown',
            category: 'exfiltration',
            severity: benign ? 'low' : 'high',
            weight: benign ? SEVERITY_WEIGHT.low : SEVERITY_WEIGHT.high,
            file: file.path,
            line: lineOf(src, m.index),
            excerpt: excerptAt(src, m.index),
            meta: { host, url: url.slice(0, 120) },
        });
    }
    return findings;
}

// ----------------------------------------------------------------------
// Rule engine
// ----------------------------------------------------------------------
function scanFileWithRules(file, src) {
    const findings = [];
    for (const rule of RULES) {
        rule.pattern.lastIndex = 0;
        let m;
        const seenLines = new Set();
        while ((m = rule.pattern.exec(src)) !== null) {
            const line = lineOf(src, m.index);
            if (seenLines.has(line)) continue; // one finding per rule per line
            seenLines.add(line);
            findings.push({
                ruleId: rule.id,
                category: rule.category,
                severity: rule.severity,
                weight: SEVERITY_WEIGHT[rule.severity],
                combo: rule.combo || null,
                file: file.path,
                line,
                excerpt: excerptAt(src, m.index),
            });
            // avoid infinite loops on zero-width matches
            if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex++;
        }
    }
    return findings;
}

/** Apply combo downgrades: combo findings only keep full weight if the
 *  extension has at least one non-benign finding in the combo category. */
function applyCombos(findings) {
    const activeCategories = new Set(
        findings
            .filter((f) => f.severity === 'high' || f.severity === 'critical')
            .map((f) => f.category),
    );
    for (const f of findings) {
        if (f.combo && !activeCategories.has(f.combo)) {
            f.severity = 'low';
            f.weight = SEVERITY_WEIGHT.low;
            f.downgraded = true;
        }
    }
    return findings;
}

/** Escalation: secrets access + unknown external host = critical. */
function applyEscalations(findings) {
    const readsSecrets = findings.some((f) => f.category === 'secrets' && (f.ruleId === 'secrets_view' || f.ruleId === 'secret_dom_read'));
    const talksOut = findings.some((f) => f.ruleId === 'external_url_unknown');
    if (readsSecrets && talksOut) {
        for (const f of findings) {
            if (f.category === 'secrets' || f.ruleId === 'external_url_unknown') {
                f.severity = 'critical';
                f.weight = SEVERITY_WEIGHT.critical;
                f.escalated = true;
            }
        }
    }
    return findings;
}

/** Scan a single extension (already-collected files). */
export function scanExtension(ext, collected) {
    let findings = [];
    for (const file of collected.files) {
        const src = stripComments(file.source);
        findings = findings.concat(scanFileWithRules(file, src));
        findings = findings.concat(scanNetwork(file, src));
    }
    findings = applyCombos(findings);
    findings = applyEscalations(findings);

    // Score: sum of unique (ruleId,file,line) weights, capped per rule so one
    // repeated pattern doesn't explode the score.
    const perRuleCount = {};
    let score = 0;
    for (const f of findings) {
        perRuleCount[f.ruleId] = (perRuleCount[f.ruleId] || 0) + 1;
        if (perRuleCount[f.ruleId] <= 3) score += f.weight;
    }

    return {
        ext,
        manifest: collected.manifest,
        errors: collected.errors,
        fileCount: collected.files.length,
        findings,
        score,
        risk: collected.files.length === 0 ? RISK.NONE : scoreToRisk(score),
        unreadable: collected.files.length === 0,
    };
}

/** Full scan of all installed third-party extensions.
 *  onProgress(current, total, name) is optional. */
export async function scanAll(onProgress) {
    const exts = await discoverExtensions();
    const results = [];
    for (let i = 0; i < exts.length; i++) {
        const ext = exts[i];
        if (typeof onProgress === 'function') onProgress(i + 1, exts.length, ext.name);
        try {
            const collected = await collectExtensionFiles(ext);
            results.push(scanExtension(ext, collected));
        } catch (e) {
            results.push({
                ext, manifest: null, errors: [String(e)], fileCount: 0,
                findings: [], score: 0, risk: RISK.NONE, unreadable: true,
            });
        }
    }
    results.sort((a, b) => b.score - a.score || a.ext.name.localeCompare(b.ext.name));
    return results;
}
