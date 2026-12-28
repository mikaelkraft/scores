/**
 * runtimeSettingsService.js
 * Hydrates server-side runtime environment & service configs (IPcraze Proxy, Flutterwave v3, PayPal)
 * from MongoDB SiteSetting so Admin Panel updates immediately reflect in process.env & active services
 * without requiring an Azure Portal restart.
 */

const mongoose = require('../database');
const { config } = require('../config/env');
const proxyManager = require('./proxyManager');
const flutterwaveService = require('./flutterwaveService');
const paypalService = require('./paypalService');
const SiteSetting = require('../models/siteSetting');

let hydrationListenerAttached = false;

function maskSecret(val) {
    const s = String(val || '').trim();
    if (!s) return '';
    if (s.length <= 8) return '••••••••';
    return `${s.slice(0, 4)}••••••••${s.slice(-4)}`;
}

function isMaskedPlaceholder(val) {
    const s = String(val || '').trim();
    return !s || s.includes('••••') || /^\*+$/.test(s);
}

/**
 * Apply SiteSetting proxySettings & paymentSettings into process.env, config, and live singletons.
 */
function applyRuntimeSettings(settingsDoc) {
    if (!settingsDoc) return;
    const raw = typeof settingsDoc.toObject === 'function' ? settingsDoc.toObject() : settingsDoc;

    // 1. IPcraze Rotating Proxy & Static SCRAPER_PROXIES
    const ps = raw.proxySettings || {};
    const effectiveIpcrazeKey = String(ps.ipcrazeApiKey || '').trim() || String(process.env.IPCRAZE_API_KEY || '').trim();
    const rawStoredBase = String(ps.ipcrazeApiBase || '').trim();
    const migratedBase = /^https?:\/\/ipcraze\.onrender\.com(?:\/api\/v1)?\/?$/i.test(rawStoredBase)
        ? 'https://ipcraze.mynorra.xyz/api/v1'
        : rawStoredBase;
    const effectiveIpcrazeBase = migratedBase || String(process.env.IPCRAZE_API_BASE || 'https://ipcraze.mynorra.xyz/api/v1').trim();
    const effectiveIpcrazeMode = String(ps.ipcrazeMode || process.env.IPCRAZE_MODE || 'fallback').trim().toLowerCase();
    const effectiveIpcrazeCountry = String(ps.ipcrazeCountry ?? process.env.IPCRAZE_COUNTRY ?? '').trim().toUpperCase();

    // Respect explicit Admin toggle ONLY when Admin has explicitly configured proxySettings;
    // never let Mongoose schema default (ipcrazeEnabled: false) wipe a server-side process.env.IPCRAZE_API_KEY!
    const explicitlyDisabledByAdmin = Boolean(ps.ipcrazeUserToggled && ps.ipcrazeEnabled === false);
    const shouldEnableIpcraze = !explicitlyDisabledByAdmin && Boolean(
        (ps.ipcrazeEnabled === true && effectiveIpcrazeKey) ||
        (!ps.ipcrazeUserToggled && effectiveIpcrazeKey)
    );

    if (shouldEnableIpcraze) {
        process.env.IPCRAZE_API_BASE = effectiveIpcrazeBase;
        process.env.IPCRAZE_API_KEY = effectiveIpcrazeKey;
        process.env.IPCRAZE_MODE = effectiveIpcrazeMode;
        process.env.IPCRAZE_COUNTRY = effectiveIpcrazeCountry;
        config.IPCRAZE_API_BASE = effectiveIpcrazeBase;
        config.IPCRAZE_API_KEY = effectiveIpcrazeKey;
        config.IPCRAZE_MODE = effectiveIpcrazeMode;
        config.IPCRAZE_COUNTRY = effectiveIpcrazeCountry;
        proxyManager.configureIPcraze({
            apiBase: effectiveIpcrazeBase,
            apiKey: effectiveIpcrazeKey,
            mode: effectiveIpcrazeMode,
            country: effectiveIpcrazeCountry
        });
    } else if (explicitlyDisabledByAdmin) {
        proxyManager.configureIPcraze({});
    }

    if (typeof ps.scraperProxies === 'string' && ps.scraperProxies.trim()) {
        process.env.SCRAPER_PROXIES = ps.scraperProxies.trim();
        proxyManager.setProxies(ps.scraperProxies.split(',').map(p => p.trim()).filter(Boolean));
    }

    // 2. Payment Gateways (Flutterwave v3 & PayPal)
    const pay = raw.paymentSettings || {};
    const setEnvIfPresent = (envKey, cfgKey, val) => {
        const clean = String(val || '').trim();
        if (clean && !isMaskedPlaceholder(clean)) {
            process.env[envKey] = clean;
            if (cfgKey) config[cfgKey] = clean;
        }
    };

    setEnvIfPresent('FLUTTERWAVE_PUBLIC_KEY', 'FLUTTERWAVE_PUBLIC_KEY', pay.flutterwavePublicKey);
    setEnvIfPresent('FLUTTERWAVE_SECRET_KEY', 'FLUTTERWAVE_SECRET_KEY', pay.flutterwaveSecretKey);
    setEnvIfPresent('FLUTTERWAVE_ENCRYPTION_KEY', 'FLUTTERWAVE_ENCRYPTION_KEY', pay.flutterwaveEncryptionKey);
    setEnvIfPresent('FLUTTERWAVE_SECRET_HASH', 'FLUTTERWAVE_SECRET_HASH', pay.flutterwaveSecretHash);
    if (pay.flutterwaveSecretHash && !isMaskedPlaceholder(pay.flutterwaveSecretHash)) {
        process.env.FLUTTERWAVE_WEBHOOK_HASH = String(pay.flutterwaveSecretHash).trim();
    }
    setEnvIfPresent('FLUTTERWAVE_MODE', 'FLUTTERWAVE_MODE', pay.flutterwaveMode);
    setEnvIfPresent('FLUTTERWAVE_BASE_URL', 'FLUTTERWAVE_BASE_URL', pay.flutterwaveBaseUrl);

    setEnvIfPresent('PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_ID', pay.paypalClientId);
    setEnvIfPresent('PAYPAL_CLIENT_SECRET', 'PAYPAL_CLIENT_SECRET', pay.paypalClientSecret);
    setEnvIfPresent('PAYPAL_MODE', 'PAYPAL_MODE', pay.paypalMode);

    if (typeof flutterwaveService.reloadConfig === 'function') flutterwaveService.reloadConfig();
    if (typeof paypalService.reloadConfig === 'function') paypalService.reloadConfig();
}

async function hydrateRuntimeSettingsFromDb() {
    try {
        if (mongoose.connection.readyState !== 1) {
            return null;
        }
        const settings = await SiteSetting.findOne({ key: 'global' }).lean();
        if (settings) {
            applyRuntimeSettings(settings);
        }
        return settings;
    } catch (err) {
        console.warn('[RuntimeSettings] DB hydration skipped:', err.message);
        return null;
    }
}

function attachRuntimeSettingsHydration() {
    if (hydrationListenerAttached) return;
    hydrationListenerAttached = true;
    mongoose.connection.on('connected', () => {
        hydrateRuntimeSettingsFromDb().catch(() => {});
    });
    if (mongoose.connection.readyState === 1) {
        hydrateRuntimeSettingsFromDb().catch(() => {});
    }
}

/**
 * Returns a safe Admin-view copy of SiteSetting where secrets are masked (never returned plaintext)
 * alongside live runtime status for IPcraze, Flutterwave v3, and PayPal.
 */
function sanitizeSettingsForAdmin(settingsDoc) {
    const obj = typeof settingsDoc?.toObject === 'function'
        ? settingsDoc.toObject()
        : JSON.parse(JSON.stringify(settingsDoc || {}));

    const ps = obj.proxySettings || {};
    const storedIpcrazeKey = String(ps.ipcrazeApiKey || '').trim();
    const envIpcrazeKey = String(process.env.IPCRAZE_API_KEY || '').trim();
    const rawAdminBase = String(ps.ipcrazeApiBase || '').trim();
    const migratedAdminBase = /^https?:\/\/ipcraze\.onrender\.com(?:\/api\/v1)?\/?$/i.test(rawAdminBase)
        ? 'https://ipcraze.mynorra.xyz/api/v1'
        : rawAdminBase;
    obj.proxySettings = {
        ipcrazeEnabled: ps.ipcrazeUserToggled ? Boolean(ps.ipcrazeEnabled) : Boolean(storedIpcrazeKey || envIpcrazeKey),
        ipcrazeApiBase: migratedAdminBase || process.env.IPCRAZE_API_BASE || 'https://ipcraze.mynorra.xyz/api/v1',
        ipcrazeApiKey: '', // Never send raw secret to browser
        ipcrazeApiKeyMasked: maskSecret(storedIpcrazeKey || envIpcrazeKey),
        hasIpcrazeApiKey: Boolean(storedIpcrazeKey || envIpcrazeKey),
        ipcrazeKeySource: storedIpcrazeKey ? 'admin_db' : (envIpcrazeKey ? 'server_env' : 'none'),
        ipcrazeMode: ps.ipcrazeMode || process.env.IPCRAZE_MODE || 'fallback',
        ipcrazeCountry: ps.ipcrazeCountry || process.env.IPCRAZE_COUNTRY || '',
        scraperProxies: ps.scraperProxies || ''
    };

    const pay = obj.paymentSettings || {};
    const effFlwPub = String(pay.flutterwavePublicKey || process.env.FLUTTERWAVE_PUBLIC_KEY || '').trim();
    const effFlwSec = String(pay.flutterwaveSecretKey || process.env.FLUTTERWAVE_SECRET_KEY || '').trim();
    const effFlwEnc = String(pay.flutterwaveEncryptionKey || process.env.FLUTTERWAVE_ENCRYPTION_KEY || '').trim();
    const effFlwHash = String(pay.flutterwaveSecretHash || process.env.FLUTTERWAVE_SECRET_HASH || process.env.FLUTTERWAVE_WEBHOOK_HASH || '').trim();
    const effPpId = String(pay.paypalClientId || process.env.PAYPAL_CLIENT_ID || '').trim();
    const effPpSec = String(pay.paypalClientSecret || process.env.PAYPAL_CLIENT_SECRET || '').trim();

    obj.paymentSettings = {
        flutterwaveEnabled: pay.flutterwaveEnabled !== false,
        paypalEnabled: pay.paypalEnabled !== false,
        baseCurrency: pay.baseCurrency || 'USD',
        flutterwavePublicKey: effFlwPub,
        flutterwaveSecretKey: '',
        flutterwaveSecretKeyMasked: maskSecret(effFlwSec),
        hasFlutterwaveSecretKey: Boolean(effFlwSec),
        flutterwaveEncryptionKey: '',
        flutterwaveEncryptionKeyMasked: maskSecret(effFlwEnc),
        hasFlutterwaveEncryptionKey: Boolean(effFlwEnc),
        flutterwaveSecretHash: '',
        flutterwaveSecretHashMasked: maskSecret(effFlwHash),
        hasFlutterwaveSecretHash: Boolean(effFlwHash),
        flutterwaveMode: pay.flutterwaveMode || process.env.FLUTTERWAVE_MODE || 'live',
        flutterwaveBaseUrl: pay.flutterwaveBaseUrl || process.env.FLUTTERWAVE_BASE_URL || '',
        paypalClientId: effPpId,
        paypalClientSecret: '',
        paypalClientSecretMasked: maskSecret(effPpSec),
        hasPaypalClientSecret: Boolean(effPpSec),
        paypalMode: pay.paypalMode || process.env.PAYPAL_MODE || 'live'
    };

    if (obj.smtpSettings) {
        const hasPass = Boolean(obj.smtpSettings.pass);
        obj.smtpSettings = {
            ...obj.smtpSettings,
            pass: '',
            hasPass
        };
    }

    return {
        settings: obj,
        runtimeStatus: {
            proxy: proxyManager.getStats(),
            gateways: {
                flutterwaveConfigured: typeof flutterwaveService.isConfigured === 'function' ? flutterwaveService.isConfigured() : false,
                flutterwaveMode: (typeof flutterwaveService.getMode === 'function' ? flutterwaveService.getMode() : (process.env.FLUTTERWAVE_MODE || 'live')),
                paypalConfigured: typeof paypalService.isConfigured === 'function' ? paypalService.isConfigured() : false,
                paypalMode: (typeof paypalService.getMode === 'function' ? paypalService.getMode() : (process.env.PAYPAL_MODE || 'sandbox'))
            }
        }
    };
}

module.exports = {
    applyRuntimeSettings,
    hydrateRuntimeSettingsFromDb,
    attachRuntimeSettingsHydration,
    sanitizeSettingsForAdmin,
    maskSecret,
    isMaskedPlaceholder
};
