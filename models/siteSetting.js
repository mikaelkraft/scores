const mongoose = require('../database');

const SiteSettingSchema = new mongoose.Schema({
    key: {
        type: String,
        required: true,
        unique: true,
        default: 'global'
    },
    siteTitle: {
        type: String,
        default: 'Scores by Norra AI'
    },
    tagline: {
        type: String,
        default: 'Real-Time Global Football Scores, Stats & Commercial Sports API'
    },
    headerLogoUrl: {
        type: String,
        default: ''
    },
    footerLogoUrl: {
        type: String,
        default: ''
    },
    faviconUrl: {
        type: String,
        default: ''
    },
    announcement: {
        type: String,
        default: 'Welcome to Scores by Norra AI — Real-time live match telemetry and commercial sports API'
    },
    announcementActive: {
        type: Boolean,
        default: false
    },
    plans: {
        starter: {
            priceUsd: { type: Number, default: 10 },
            name: { type: String, default: 'Starter Plan' },
            rateLimitPerMinute: { type: Number, default: 500 },
            description: { type: String, default: 'Ideal for small apps and developer projects.' }
        },
        pro: {
            priceUsd: { type: Number, default: 29 },
            name: { type: String, default: 'Pro Developer' },
            rateLimitPerMinute: { type: Number, default: 1500 },
            description: { type: String, default: 'High throughput for growing sports media websites.' }
        },
        whitelabel: {
            priceUsd: { type: Number, default: 79 },
            name: { type: String, default: 'Whitelabel / Enterprise' },
            rateLimitPerMinute: { type: Number, default: 5000 },
            description: { type: String, default: 'Dedicated limits, custom branded embeds, and full commercial rights.' }
        }
    },
    bookiePromos: [{
        bookmaker: { type: String, default: 'SportyBet' },
        badgeColor: { type: String, default: '#dc2626' },
        headline: { type: String, default: '150% Welcome Bonus on First Deposit' },
        promoCode: { type: String, default: 'NORRA' },
        ctaText: { type: String, default: 'Claim Bonus' },
        linkUrl: { type: String, default: '#' },
        active: { type: Boolean, default: true }
    }],
    ads: {
        header: {
            enabled: { type: Boolean, default: false },
            type: { type: String, enum: ['html', 'image'], default: 'html' },
            htmlContent: { type: String, default: '' },
            imageUrl: { type: String, default: '' },
            linkUrl: { type: String, default: '' }
        },
        infeed: {
            enabled: { type: Boolean, default: false },
            type: { type: String, enum: ['html', 'image'], default: 'html' },
            htmlContent: { type: String, default: '' },
            imageUrl: { type: String, default: '' },
            linkUrl: { type: String, default: '' }
        },
        drawer: {
            enabled: { type: Boolean, default: false },
            type: { type: String, enum: ['html', 'image'], default: 'html' },
            htmlContent: { type: String, default: '' },
            imageUrl: { type: String, default: '' },
            linkUrl: { type: String, default: '' }
        },
        footer: {
            enabled: { type: Boolean, default: false },
            type: { type: String, enum: ['html', 'image'], default: 'html' },
            htmlContent: { type: String, default: '' },
            imageUrl: { type: String, default: '' },
            linkUrl: { type: String, default: '' }
        }
    },
    paymentSettings: {
        flutterwaveEnabled: { type: Boolean, default: true },
        paypalEnabled: { type: Boolean, default: true },
        baseCurrency: { type: String, default: 'USD' },
        flutterwavePublicKey: { type: String, default: '' },
        flutterwaveSecretKey: { type: String, default: '' },
        flutterwaveEncryptionKey: { type: String, default: '' },
        flutterwaveSecretHash: { type: String, default: '' },
        flutterwaveMode: { type: String, enum: ['live', 'sandbox'], default: 'live' },
        flutterwaveBaseUrl: { type: String, default: '' },
        paypalClientId: { type: String, default: '' },
        paypalClientSecret: { type: String, default: '' },
        paypalMode: { type: String, enum: ['live', 'sandbox'], default: 'live' }
    },
    proxySettings: {
        ipcrazeEnabled: { type: Boolean, default: false },
        ipcrazeUserToggled: { type: Boolean, default: false },
        ipcrazeApiBase: { type: String, default: 'https://ipcraze.onrender.com/api/v1' },
        ipcrazeApiKey: { type: String, default: '' },
        ipcrazeMode: { type: String, enum: ['fallback', 'lease', 'always', 'relay'], default: 'fallback' },
        ipcrazeCountry: { type: String, default: '' },
        scraperProxies: { type: String, default: '' }
    },
    featuredLeagues: [{
        type: String
    }],
    bookingSettings: {
        hookEnabled: { type: Boolean, default: true },
        referralCode: { type: String, default: 'NORRA_AI' }
    },
    authSettings: {
        googleClientId: { type: String, default: '' },
        requireEmailVerification: { type: Boolean, default: true }
    },
    smtpSettings: {
        enabled: { type: Boolean, default: false },
        host: { type: String, default: '' },
        port: { type: Number, default: 587 },
        secure: { type: Boolean, default: false },
        user: { type: String, default: '' },
        pass: { type: String, default: '' },
        fromEmail: { type: String, default: 'Norra AI <support@mynorra.xyz>' }
    },
    socialLinks: {
        twitter: { type: String, default: 'https://twitter.com/norra_ai' },
        telegram: { type: String, default: 'https://t.me/norra_ai' },
        discord: { type: String, default: 'https://discord.gg/norra' },
        github: { type: String, default: 'https://github.com/mikaelkraft/scores' },
        facebook: { type: String, default: '' },
        instagram: { type: String, default: '' },
        youtube: { type: String, default: '' },
        linkedin: { type: String, default: '' }
    },
    /**
     * Footer partner attributions & sponsored brand logos.
     * Each item can be raw HTML and/or an image+link with optional size.
     */
    partnerSectionTitle: { type: String, default: 'Supported & Sponsored' },
    footerSettings: {
        brandDescription: {
            type: String,
            default: 'Real-time global football scores, fixtures, live tables, and high-throughput commercial sports APIs. Powered by the Norra AI analytics engine.'
        },
        ctaLabel: { type: String, default: 'Visit Norra AI →' },
        ctaUrl: { type: String, default: 'https://mynorra.xyz' },
        copyrightText: { type: String, default: '© {year} Norra AI (scores.mynorra.xyz). All rights reserved.' },
        bottomLinks: {
            type: [{
                label: { type: String, default: '' },
                url: { type: String, default: '' },
                newTab: { type: Boolean, default: false }
            }],
            default: [
                { label: 'Terms', url: '/terms', newTab: false },
                { label: 'Privacy', url: '/privacy', newTab: false },
                { label: 'Pricing', url: '/pricing', newTab: false },
                { label: 'Docs', url: '/docs', newTab: false },
                { label: 'Norra AI', url: 'https://mynorra.xyz', newTab: true }
            ]
        },
        platformLinks: {
            type: [{
                label: { type: String, default: '' },
                url: { type: String, default: '' },
                newTab: { type: Boolean, default: false }
            }],
            default: [
                { label: 'API Documentation', url: '/docs', newTab: false },
                { label: 'Swagger Console ↗', url: '/api-docs/', newTab: true },
                { label: 'Developer Portal & Keys', url: '/account', newTab: false },
                { label: 'Terms of Service', url: '/terms', newTab: false },
                { label: 'Privacy Policy', url: '/privacy', newTab: false }
            ]
        }
    },
    partnerAttributions: [{
        active: { type: Boolean, default: true },
        category: { type: String, default: 'Supported' },
        label: { type: String, default: '' },
        html: { type: String, default: '' },
        imageUrl: { type: String, default: '' },
        linkUrl: { type: String, default: '' },
        linkTitle: { type: String, default: '' },
        width: { type: Number, default: 28 },
        height: { type: Number, default: 28 },
        rel: { type: String, default: 'dofollow' },
        openInNewTab: { type: Boolean, default: true }
    }],
    infeedSettings: {
        autoSyncEnabled: { type: Boolean, default: true },
        syncIntervalSeconds: { type: Number, default: 45 },
        providers: {
            espn: { type: Boolean, default: true },
            livescore: { type: Boolean, default: true },
            sportscore: { type: Boolean, default: true }
        },
        infeedCard: {
            enabled: { type: Boolean, default: true },
            headline: { type: String, default: 'Track Every Goal & Odds Shift in Real Time' },
            subtext: { type: String, default: 'Sub-second livescores, in-play pressure gauges, and betslip code conversion across 100+ world competitions.' },
            badgeText: { type: String, default: 'LIVE INFEED' },
            badgeColor: { type: String, default: '#2563eb' },
            ctaText: { type: String, default: 'Get API Access' },
            ctaUrl: { type: String, default: '/pricing' },
            customHtml: { type: String, default: '' }
        }
    },
    appSettings: {
        apkUrl: { type: String, default: '' },
        pwaEnabled: { type: Boolean, default: true }
    }
}, {
    collection: 'site_settings',
    timestamps: true,
    versionKey: false
});

// Singleton helper to fetch or create default settings
SiteSettingSchema.statics.getGlobalSettings = async function() {
    try {
        if (mongoose.connection.readyState !== 1) {
            return new this({ key: 'global' });
        }
        let settings = await this.findOne({ key: 'global' });
        if (!settings) {
            settings = await this.create({
                key: 'global',
                bookiePromos: [
                    {
                        bookmaker: 'SportyBet',
                        badgeColor: '#dc2626',
                        headline: '150% Welcome Bonus on First Deposit',
                        promoCode: 'NORRA',
                        ctaText: 'Claim Bonus',
                        linkUrl: 'https://www.sportybet.com/',
                        active: true
                    },
                    {
                        bookmaker: 'Bet9ja',
                        badgeColor: '#16a34a',
                        headline: '100% Match Bonus + 170% Multiple Boost',
                        promoCode: 'NORRABET',
                        ctaText: 'Play Now',
                        linkUrl: 'https://sports.bet9ja.com/',
                        active: true
                    },
                    {
                        bookmaker: 'MSport',
                        badgeColor: '#ea580c',
                        headline: 'Up to 500,000 NGN Welcome Voucher Pack',
                        promoCode: 'NORRAVIP',
                        ctaText: 'Get Voucher',
                        linkUrl: 'https://www.msport.com/',
                        active: true
                    }
                ],
                featuredLeagues: ['eng.1', 'esp.1', 'uefa.champions', 'ita.1', 'ger.1'],
                partnerAttributions: []
            });
        }
        return settings;
    } catch (err) {
        return new this({ key: 'global' });
    }
};

module.exports = mongoose.model('SiteSetting', SiteSettingSchema);
