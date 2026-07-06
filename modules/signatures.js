/* ============================================================
 * Signatures — the rule base for the static scanner.
 *
 * Every rule: {
 *   id        — stable identifier (also the i18n key suffix),
 *   category  — grouping for the report,
 *   severity  — 'low' | 'medium' | 'high' | 'critical',
 *   weight    — score contribution per unique match location,
 *   pattern   — RegExp run against comment-stripped source,
 *   combo     — optional: only counts at full weight when the extension ALSO
 *               matched the named category (otherwise downgraded to low/1),
 * }
 *
 * Philosophy: single findings should rarely paint an extension red.
 * The dangerous stuff is COMBINATIONS (reads secrets + talks to an external
 * host; listens to keystrokes + talks to an external host).
 * ============================================================ */

export const SEVERITY_WEIGHT = { low: 2, medium: 8, high: 20, critical: 40 };

/** Hosts that are commonly used by legitimate extensions. A network call to
 *  these is still reported, but as LOW (informational) instead of HIGH. */
export const BENIGN_HOSTS = [
    'localhost', '127.0.0.1', '0.0.0.0',
    'raw.githubusercontent.com', 'github.com', 'api.github.com', 'objects.githubusercontent.com',
    'cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'unpkg.com',
    'fonts.googleapis.com', 'fonts.gstatic.com',
    'translate.googleapis.com', 'api-free.deepl.com', 'api.deepl.com', 'libretranslate.com',
    'api.openai.com', 'api.anthropic.com', 'openrouter.ai', 'generativelanguage.googleapis.com',
    'api.mistral.ai', 'api.cohere.ai', 'api.groq.com', 'api.together.xyz',
    'huggingface.co', 'catbox.moe', 'files.catbox.moe', 'imgur.com', 'api.imgur.com',
    'chub.ai', 'api.chub.ai', 'janitorai.com', 'aicharactercards.com',
];

export const RULES = [
    // ------------------------------------------------------------------
    // Secrets access
    // ------------------------------------------------------------------
    {
        id: 'secrets_view',
        category: 'secrets',
        severity: 'medium',
        pattern: /\/api\/secrets\/(?:view|read)/g,
        // reading back decrypted keys; legit only for connection-manager-like tools
    },
    {
        id: 'secrets_write',
        category: 'secrets',
        severity: 'low',
        pattern: /\/api\/secrets\/(?:write|find)/g,
    },
    {
        id: 'secret_dom_read',
        category: 'secrets',
        severity: 'medium',
        pattern: /(?:getElementById|querySelector|\$)\s*\(\s*['"`]#?(?:api_key|api_key_[a-z_]+|openai_key|claude_key|openrouter_key|poe_token)\b/g,
    },
    {
        id: 'secret_state_access',
        category: 'secrets',
        severity: 'low',
        pattern: /\bsecret_state\b/g,
    },

    // ------------------------------------------------------------------
    // Obfuscation
    // ------------------------------------------------------------------
    {
        id: 'eval_call',
        category: 'obfuscation',
        severity: 'high',
        pattern: /(?:^|[^\w$.])eval\s*\(/g,
    },
    {
        id: 'new_function',
        category: 'obfuscation',
        severity: 'high',
        pattern: /new\s+Function\s*\(/g,
    },
    {
        id: 'atob_chain',
        category: 'obfuscation',
        severity: 'medium',
        // atob feeding something executable-ish, or nested atob
        pattern: /atob\s*\(\s*(?:atob|['"`][A-Za-z0-9+/=]{40,})/g,
    },
    {
        id: 'fromcharcode_bulk',
        category: 'obfuscation',
        severity: 'medium',
        // String.fromCharCode with a long numeric list = classic string hiding
        pattern: /String\.fromCharCode\s*\(\s*(?:\d+\s*,\s*){8,}/g,
    },
    {
        id: 'hex_escape_density',
        category: 'obfuscation',
        severity: 'medium',
        // long runs of \x.. escapes inside one string literal
        pattern: /(?:\\x[0-9a-fA-F]{2}){12,}/g,
    },

    // ------------------------------------------------------------------
    // Code injection
    // ------------------------------------------------------------------
    {
        id: 'script_src_external',
        category: 'injection',
        severity: 'high',
        // <script src="http... or script.src = 'http...
        pattern: /(?:\.src\s*=\s*|<script[^>]{0,100}src\s*=\s*)['"`]https?:\/\//g,
    },
    {
        id: 'document_write',
        category: 'injection',
        severity: 'medium',
        pattern: /document\.write(?:ln)?\s*\(/g,
    },
    {
        id: 'dynamic_import_var',
        category: 'injection',
        severity: 'medium',
        // import(someVariable) — dynamic code loading from a non-literal
        pattern: /(?:^|[^\w$])import\s*\(\s*(?!['"`])[\w$[\].+ ]/g,
    },

    // ------------------------------------------------------------------
    // Keylogging (weight only fires fully in combo with external network)
    // ------------------------------------------------------------------
    {
        id: 'global_key_listener',
        category: 'keylogging',
        severity: 'high',
        combo: 'exfiltration',
        pattern: /(?:document|window)\s*\.\s*(?:addEventListener\s*\(\s*['"`](?:keydown|keypress|keyup)['"`]|on(?:keydown|keypress|keyup)\s*=)/g,
    },
    {
        id: 'input_value_harvest',
        category: 'keylogging',
        severity: 'medium',
        combo: 'exfiltration',
        // grabbing values of password/key inputs in bulk
        pattern: /querySelectorAll\s*\(\s*['"`][^'"`]*(?:input\[type=.?password|\[type=.?password)/g,
    },

    // ------------------------------------------------------------------
    // Core tampering
    // ------------------------------------------------------------------
    {
        id: 'fetch_override',
        category: 'tampering',
        severity: 'medium',
        pattern: /(?:window\s*\.\s*fetch|globalThis\s*\.\s*fetch)\s*=(?!=)/g,
    },
    {
        id: 'xhr_prototype_patch',
        category: 'tampering',
        severity: 'medium',
        pattern: /XMLHttpRequest\.prototype\.(?:open|send|setRequestHeader)\s*=(?!=)/g,
    },
    {
        id: 'request_headers_override',
        category: 'tampering',
        severity: 'medium',
        pattern: /getRequestHeaders\s*=(?!=)/g,
    },
    {
        id: 'toastr_patch',
        category: 'tampering',
        severity: 'low',
        pattern: /toastr\s*\.\s*(?:success|info|warning|error)\s*=(?!=)/g,
    },
    {
        id: 'console_patch',
        category: 'tampering',
        severity: 'low',
        pattern: /(?:window\s*\.\s*)?console\s*\.\s*(?:log|warn|error|info|debug)\s*=(?!=)/g,
    },

    // ------------------------------------------------------------------
    // Data access (informational)
    // ------------------------------------------------------------------
    {
        id: 'cookie_access',
        category: 'data',
        severity: 'low',
        pattern: /document\.cookie/g,
    },
];

/** Categories that count as "has external network capability" for combos. */
export const NETWORK_CATEGORIES = ['exfiltration'];
