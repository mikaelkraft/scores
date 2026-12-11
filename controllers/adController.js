const express = require('express');
const router = express.Router();
const SiteSetting = require('../models/siteSetting');
const { optionalApiKeyAuth, PLAN_LIMITS } = require('../middleware/apiKeyAuth');

const FREE_EMBED_LEAGUES = ['eng.1', 'esp.1', 'nga.1'];

/**
 * Resolve authoritative server-side embed capabilities from an authenticated API key and offering mode.
 * - offering === 'full': Full Norra Scores app offering (all leagues, full telemetry) with mandatory
 *   Norra Scores attribution & branding (never white-labelled) and platform ads on free/unkeyed embeds.
 * - offering === 'tier' (default): Enforces subscription tier rules strictly:
 *     - free / unkeyed: shows platform ads, NO white-labelling, NO custom accent, 3 free leagues, summary telemetry
 *     - starter: ad-free, all 100+ leagues, custom theme/accent/compact, keeps Norra attribution, timeline & stats
 *     - pro: ad-free, all 100+ leagues, custom theme/accent/compact, keeps Norra attribution, full stats + AI hints
 *     - whitelabel / enterprise / admin: ad-free, all 100+ leagues, full white-labelling (custom brand & hide branding)
 */
function resolveEmbedCapabilities(apiKeyDoc = null, offering = 'tier') {
    const rawPlan = String(apiKeyDoc?.plan || 'free').toLowerCase().trim();
    const plan = PLAN_LIMITS[rawPlan] ? rawPlan : 'free';
    const isEnterprise = plan === 'whitelabel' || plan === 'enterprise' || plan === 'admin' || plan === 'internal';
    const isPro = plan === 'pro' || isEnterprise;
    const isStarterOrAbove = plan === 'starter' || isPro;
    const mode = String(offering || 'tier').toLowerCase() === 'full' ? 'full' : 'tier';

    if (mode === 'full') {
        return {
            plan,
            offering: 'full',
            showAds: !isStarterOrAbove,
            allowWhitelabel: false,
            allowHideBranding: false,
            allowCustomBrand: false,
            allowCustomAccent: false,
            allowHideHeader: false,
            allowAllLeagues: true,
            allowedLeagues: null,
            telemetryScope: 'full',
            attributionRequired: true
        };
    }

    return {
        plan,
        offering: 'tier',
        showAds: !isStarterOrAbove,
        allowWhitelabel: isEnterprise,
        allowHideBranding: isEnterprise,
        allowCustomBrand: isEnterprise,
        allowCustomAccent: isStarterOrAbove,
        allowHideHeader: isEnterprise,
        allowAllLeagues: isStarterOrAbove,
        allowedLeagues: isStarterOrAbove ? null : FREE_EMBED_LEAGUES,
        telemetryScope: isPro ? 'full' : (isStarterOrAbove ? 'stats' : 'summary'),
        attributionRequired: !isEnterprise
    };
}

/**
 * GET /api/v1/embed/config
 * Authoritative tier & ad configuration for /embed/scores and /widget.js.
 */
router.get('/api/v1/embed/config', optionalApiKeyAuth, async (req, res) => {
    res.set('Cache-Control', 'no-cache, must-revalidate');
    res.set('Access-Control-Allow-Origin', '*');

    try {
        const offering = req.query.offering || req.query.mode || 'tier';
        const caps = resolveEmbedCapabilities(req.apiKey || null, offering);
        const settings = await SiteSetting.getGlobalSettings().catch(() => ({}));

        const formatSlot = (slot) => {
            const raw = slot || {};
            const isEnabled = Boolean(raw.enabled || raw.isEnabled);
            return {
                enabled: isEnabled,
                label: raw.label || 'Sponsored',
                imageUrl: raw.imageUrl || '',
                customHtml: raw.customHtml || raw.htmlContent || '',
                targetUrl: raw.targetUrl || raw.linkUrl || '#'
            };
        };

        const activePromos = caps.showAds
            ? (settings.bookiePromos || []).filter(p => p && p.active !== false).slice(0, 3)
            : [];

        const activePartners = (settings.partnerAttributions || []).filter(p => p && p.active !== false);

        return res.json({
            ...caps,
            branding: {
                siteTitle: settings.siteTitle || 'Scores by Norra AI',
                siteUrl: 'https://scores.mynorra.xyz',
                headerLogoUrl: settings.headerLogoUrl || ''
            },
            ads: caps.showAds ? {
                header: formatSlot(settings.ads?.header),
                infeed: formatSlot(settings.ads?.infeed),
                footer: formatSlot(settings.ads?.footer),
                bookiePromos: activePromos
            } : {
                header: { enabled: false },
                infeed: { enabled: false },
                footer: { enabled: false },
                bookiePromos: []
            },
            partnerAttributions: caps.attributionRequired ? activePartners : []
        });
    } catch (err) {
        const caps = resolveEmbedCapabilities(req.apiKey || null, req.query.offering || req.query.mode || 'tier');
        return res.json({
            ...caps,
            branding: { siteTitle: 'Scores by Norra AI', siteUrl: 'https://scores.mynorra.xyz', headerLogoUrl: '' },
            ads: { header: { enabled: false }, infeed: { enabled: false }, footer: { enabled: false }, bookiePromos: [] },
            partnerAttributions: []
        });
    }
});

/**
 * Public endpoint to fetch active ads, promos, live infeed card and social links.
 * Automatically suppressed for ad slots if the client provides a valid paid API key.
 */
router.get(['/api/v1/ads', '/api/ads/active', '/api/v1/settings/public'], optionalApiKeyAuth, async (req, res) => {
    res.set('Cache-Control', 'public, max-age=30');

    try {
        const settings = await SiteSetting.getGlobalSettings();
        const activePromos = (settings.bookiePromos || []).filter(p => p.active !== false);

        const buildPartnerAttributions = () => {
            return (settings.partnerAttributions || []).filter(p => p && p.active !== false);
        };

        const resolvedPartnerAttributions = buildPartnerAttributions();
        const resolvedPartnerSectionTitle = (settings.partnerSectionTitle !== undefined && settings.partnerSectionTitle !== null)
            ? String(settings.partnerSectionTitle)
            : 'Supported & Sponsored';

        if (req.isAdFree) {
            return res.json({
                isAdFree: true,
                announcement: settings.announcementActive ? settings.announcement : '',
                branding: {
                    siteTitle: settings.siteTitle || 'Scores by Norra AI',
                    tagline: settings.tagline || 'Real-Time Global Football Scores, Stats & Commercial Sports API',
                    headerLogoUrl: settings.headerLogoUrl || '',
                    footerLogoUrl: settings.footerLogoUrl || '',
                    faviconUrl: settings.faviconUrl || ''
                },
                ads: {
                    header: { enabled: false, isEnabled: false },
                    infeed: { enabled: false, isEnabled: false },
                    inFeed: { enabled: false, isEnabled: false },
                    drawer: { enabled: false, isEnabled: false },
                    footer: { enabled: false, isEnabled: false }
                },
                infeedSettings: settings.infeedSettings || {},
                bookingSettings: settings.bookingSettings || { hookEnabled: true },
                plans: settings.plans || {},
                bookiePromos: [],
                bookmakerPromos: [],
                socialLinks: settings.socialLinks || {},
                appSettings: settings.appSettings || {},
                partnerSectionTitle: resolvedPartnerSectionTitle,
                partnerAttributions: resolvedPartnerAttributions,
                footerSettings: settings.footerSettings || {}
            });
        }

        const formatSlot = (slot) => {
            const raw = slot || {};
            const isEnabled = Boolean(raw.enabled || raw.isEnabled);
            const html = raw.customHtml || raw.htmlContent || '';
            const link = raw.targetUrl || raw.linkUrl || '#';
            return {
                ...raw,
                enabled: isEnabled,
                isEnabled,
                customHtml: html,
                htmlContent: html,
                targetUrl: link,
                linkUrl: link
            };
        };

        return res.json({
            isAdFree: false,
            announcement: settings.announcementActive ? settings.announcement : '',
            branding: {
                siteTitle: settings.siteTitle || 'Scores by Norra AI',
                tagline: settings.tagline || 'Real-Time Global Football Scores, Stats & Commercial Sports API',
                headerLogoUrl: settings.headerLogoUrl || '',
                footerLogoUrl: settings.footerLogoUrl || '',
                faviconUrl: settings.faviconUrl || ''
            },
            ads: {
                header: formatSlot(settings.ads?.header),
                infeed: formatSlot(settings.ads?.infeed),
                inFeed: formatSlot(settings.ads?.infeed),
                drawer: formatSlot(settings.ads?.drawer),
                footer: formatSlot(settings.ads?.footer)
            },
            infeedSettings: settings.infeedSettings || {},
            bookingSettings: settings.bookingSettings || { hookEnabled: true },
            plans: settings.plans || {},
            bookiePromos: activePromos,
            bookmakerPromos: activePromos.map(p => ({
                provider: p.bookmaker,
                badgeColor: p.badgeColor,
                headline: p.headline,
                promoCode: p.promoCode,
                ctaText: p.ctaText,
                ctaUrl: p.linkUrl,
                isActive: p.active !== false
            })),
            socialLinks: settings.socialLinks || {},
            appSettings: settings.appSettings || {},
            partnerSectionTitle: resolvedPartnerSectionTitle,
            partnerAttributions: resolvedPartnerAttributions,
            footerSettings: settings.footerSettings || {}
        });
    } catch (err) {
        console.error('Failed to load active settings/ads:', err.message);
        return res.json({
            isAdFree: false,
            ads: {},
            infeedSettings: {},
            bookiePromos: [],
            socialLinks: {}
        });
    }
});

const mountAdRoutes = app => {
    app.use(router);
};
mountAdRoutes.resolveEmbedCapabilities = resolveEmbedCapabilities;
mountAdRoutes.FREE_EMBED_LEAGUES = FREE_EMBED_LEAGUES;

module.exports = mountAdRoutes;
