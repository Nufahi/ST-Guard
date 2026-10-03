/* ============================================================
 * ST-Guard — entry point.
 * Static security scanner + leftover cleaner for SillyTavern extensions.
 * Loaded by SillyTavern as an ES module.
 * ============================================================ */
import { LOG_PREFIX, EXT_PATH } from './modules/constants.js';
import { i18nLoad, t, i18nApplyDom } from './modules/i18n.js';
import { initSettings, save } from './modules/settings.js';
import { runScan, runOrphanScan, runClean, runRestore, setOrphanFilter, initOrphanFilter } from './modules/report.js';
import { initChatBackups } from './modules/chat-backups.js';

jQuery(async function () {
    'use strict';

    await i18nLoad();

    // Prevent double initialization (e.g. hot-reload)
    if (window.__stGuardInitialized) {
        console.warn(`${LOG_PREFIX} Already initialized, disposing previous instance.`);
        if (typeof window.__stGuardDispose === 'function') {
            try { window.__stGuardDispose(); } catch (e) { console.error(`${LOG_PREFIX} Dispose error:`, e); }
        }
    }
    window.__stGuardInitialized = true;

    const context = SillyTavern.getContext();
    const settings = initSettings(context);
    const chatBackups = initChatBackups(context);

    // -----------------------------------------------------------------
    // Settings panel injection
    // -----------------------------------------------------------------
    function wirePanel() {
        const $root = $('#stg_settings_root');
        if (!$root.length) return false;
        chatBackups.wirePanel();

        // Tabs
        $root.find('.stg-tab').off('click.stg').on('click.stg', function () {
            const tab = this.getAttribute('data-tab');
            $root.find('.stg-tab').removeClass('is-active');
            $(this).addClass('is-active');
            $root.find('.stg-tab-page').hide();
            $root.find(`.stg-tab-page[data-page="${tab}"]`).show();
        });

        // Options
        $('#stg_autoscan').prop('checked', settings.autoScanOnStart).off('change.stg').on('change.stg', function () {
            settings.autoScanOnStart = this.checked; save();
        });
        $('#stg_alert_high').prop('checked', settings.alertOnHighRisk).off('change.stg').on('change.stg', function () {
            settings.alertOnHighRisk = this.checked; save();
        });

        // Actions
        $('#stg_scan_btn').off('click.stg').on('click.stg', () => runScan());
        $('#stg_orphans_btn').off('click.stg').on('click.stg', () => runOrphanScan());
        $('#stg_clean_btn').off('click.stg').on('click.stg', () => runClean());
        $('#stg_restore_btn').off('click.stg').on('click.stg', () => runRestore());

        // Leftovers filter (segmented control)
        initOrphanFilter();
        $root.find('.stg-seg-btn').off('click.stg').on('click.stg', function () {
            setOrphanFilter(this.getAttribute('data-filter'));
        });

        return true;
    }

    let wireTimer = null;
    (async function injectSettings() {
        let html = '';
        try { html = await $.get('/' + EXT_PATH + '/settings.html'); } catch (e) { html = ''; }
        if (html) {
            const $html = $(html);
            i18nApplyDom($html);
            const rp = $('#extensions_settings2');
            const lp = $('#extensions_settings');
            if (rp.length) rp.append($html);
            else if (lp.length) lp.append($html);
        }
        let tries = 0;
        wireTimer = setInterval(() => {
            if (wirePanel() || ++tries > 20) clearInterval(wireTimer);
        }, 300);
    })();

    // -----------------------------------------------------------------
    // Auto scan on start (optional) — wait for APP_READY so the extension
    // list and settings are fully loaded.
    // -----------------------------------------------------------------
    let autoScanTimer = null;
    if (settings.autoScanOnStart) {
        const eventSource = context.eventSource;
        const eventTypes = context.eventTypes || context.event_types || {};
        const kick = () => {
            // small delay so we don't compete with ST's own startup work
            autoScanTimer = setTimeout(() => { runScan(); }, 4000);
        };
        if (eventSource && eventTypes.APP_READY) {
            eventSource.on(eventTypes.APP_READY, kick);
        } else {
            kick();
        }
    }

    console.log(`${LOG_PREFIX} initialized.`);

    // -----------------------------------------------------------------
    // Dispose (for hot-reload)
    // -----------------------------------------------------------------
    window.__stGuardDispose = function () {
        chatBackups.dispose();
        clearInterval(wireTimer);
        clearTimeout(autoScanTimer);
        $('.st-guard-settings').remove();
        window.__stGuardInitialized = false;
    };
});
