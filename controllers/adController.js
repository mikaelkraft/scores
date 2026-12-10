const express = require('express');
const router = express.Router();
const SiteSetting = require('../models/siteSetting');
const { optionalApiKeyAuth } = require('../middleware/apiKeyAuth');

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

module.exports = app => {
    app.use(router);
};
