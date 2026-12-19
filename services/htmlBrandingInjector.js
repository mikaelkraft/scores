/**
 * htmlBrandingInjector.js
 * Server-side zero-flash branding injector for all HTML pages (/, /pricing, /docs, /account, /admin, /privacy, /terms, SEO pages).
 * Injects the Admin-uploaded header logo, footer logo, favicon, and site title directly into initial HTML
 * so browsers NEVER flash legacy text logos while waiting for client-side JS fetches.
 */

const fs = require('fs');
const SiteSetting = require('../models/siteSetting');

let brandingCache = {
    data: null,
    expiresAt: 0
};
const CACHE_TTL_MS = 60 * 1000;

function escapeAttr(val) {
    return String(val || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function invalidateBrandingCache() {
    brandingCache = { data: null, expiresAt: 0 };
}

async function getCachedBranding() {
    const now = Date.now();
    if (brandingCache.data && now < brandingCache.expiresAt) {
        return brandingCache.data;
    }
    try {
        const settings = await SiteSetting.getGlobalSettings();
        const data = {
            siteTitle: String(settings?.siteTitle || 'Norrascores').trim() || 'Norrascores',
            headerLogoUrl: String(settings?.headerLogoUrl || '').trim(),
            footerLogoUrl: String(settings?.footerLogoUrl || settings?.headerLogoUrl || '').trim(),
            faviconUrl: String(settings?.faviconUrl || '').trim()
        };
        brandingCache = { data, expiresAt: now + CACHE_TTL_MS };
        return data;
    } catch (_) {
        return brandingCache.data || {
            siteTitle: 'Norrascores',
            headerLogoUrl: '',
            footerLogoUrl: '',
            faviconUrl: ''
        };
    }
}

/**
 * Synchronously inject branding into an HTML string using the provided branding object.
 */
function applyBrandingToHtml(html, branding = {}) {
    if (typeof html !== 'string' || !html) return html;
    const siteTitle = escapeAttr(branding.siteTitle || 'Norra Scores');
    const headerLogo = String(branding.headerLogoUrl || '').trim();
    const footerLogo = String(branding.footerLogoUrl || headerLogo || '').trim();
    const favicon = String(branding.faviconUrl || '').trim();

    let out = html;

    if (headerLogo) {
        const safeSrc = escapeAttr(headerLogo);
        out = out.replace(
            /<img\b[^>]*\bid="header-logo-img"[^>]*>/i,
            `<img id="header-logo-img" class="brand-logo-img" src="${safeSrc}" alt="${siteTitle}">`
        );
        out = out.replace(
            /<div\b([^>]*\bid="header-brand-fallback"[^>]*)>/i,
            (match, attrs) => {
                let clean = attrs
                    .replace(/\s+hidden\b/gi, '')
                    .replace(/\s+style="[^"]*"/gi, '');
                return `<div${clean} hidden style="display:none;">`;
            }
        );
    }

    if (footerLogo) {
        const safeSrc = escapeAttr(footerLogo);
        out = out.replace(
            /<img\b[^>]*\bid="footer-logo-img"[^>]*>/i,
            `<img id="footer-logo-img" class="footer-logo-img" src="${safeSrc}" alt="${siteTitle}">`
        );
        out = out.replace(
            /<span\b([^>]*\bid="footer-brand-text"[^>]*)>/i,
            (match, attrs) => {
                let clean = attrs
                    .replace(/\s+hidden\b/gi, '')
                    .replace(/\s+style="[^"]*"/gi, '');
                return `<span${clean} hidden style="display:none;">`;
            }
        );
    }

    if (favicon) {
        const safeFav = escapeAttr(favicon);
        out = out.replace(
            /<link\b([^>]*\bid="site-favicon"[^>]*)>/i,
            `<link id="site-favicon" rel="icon" href="${safeFav}">`
        );
        out = out.replace(
            /<link\b([^>]*\brel="apple-touch-icon"[^>]*)>/i,
            `<link rel="apple-touch-icon" href="${safeFav}">`
        );
    }

    return out;
}

async function injectBrandingIntoHtml(html) {
    const branding = await getCachedBranding();
    return applyBrandingToHtml(html, branding);
}

async function sendBrandedHtmlFile(res, filePath, { cacheControl = 'no-cache' } = {}) {
    try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        const branded = await injectBrandingIntoHtml(raw);
        res.type('html');
        if (cacheControl) res.set('Cache-Control', cacheControl);
        return res.send(branded);
    } catch (err) {
        return res.sendFile(filePath);
    }
}

module.exports = {
    getCachedBranding,
    invalidateBrandingCache,
    applyBrandingToHtml,
    injectBrandingIntoHtml,
    sendBrandedHtmlFile
};
