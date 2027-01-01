// admin.js - Norra Scores Admin Console Client

let adminToken = localStorage.getItem('norra_admin_token') || localStorage.getItem('admin_token') || localStorage.getItem('norra_user_token') || '';
let globalSettings = null;

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
window.escapeHtml = escapeHtml;

function togglePasswordVisibility(inputId, btnEl) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const isPw = input.type === 'password';
    input.type = isPw ? 'text' : 'password';
    if (btnEl) btnEl.textContent = isPw ? '🙈' : '👁️';
}
window.togglePasswordVisibility = togglePasswordVisibility;

function setButtonLoading(btn, isLoading, loadingText = 'Saving…') {
    const target = btn || (typeof window !== 'undefined' && window.event ? (window.event.currentTarget || window.event.target?.closest?.('button')) : null);
    if (!target) return null;
    if (isLoading) {
        if (!target.dataset.origHtml) target.dataset.origHtml = target.innerHTML;
        target.disabled = true;
        target.classList.add('is-loading');
        target.setAttribute('aria-busy', 'true');
        target.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${escapeHtml(loadingText)}</span>`;
    } else {
        target.disabled = false;
        target.classList.remove('is-loading');
        target.removeAttribute('aria-busy');
        if (target.dataset.origHtml !== undefined) {
            target.innerHTML = target.dataset.origHtml;
            delete target.dataset.origHtml;
        }
    }
    return target;
}
window.setButtonLoading = setButtonLoading;

function checkAuth() {
    const authOverlay = document.getElementById('auth-overlay');
    if (!adminToken) {
        authOverlay.style.display = 'grid';
    } else {
        authOverlay.style.display = 'none';
        loadDashboardData();
    }
}

async function handleAdminLogin(event) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    const usernameInput = document.getElementById('login-username');
    const passwordInput = document.getElementById('login-password');
    const username = (usernameInput?.value || '').trim();
    const password = passwordInput?.value || '';
    const errorEl = document.getElementById('login-error');

    if (errorEl) errorEl.style.display = 'none';
    try {
        const res = await fetch('/api/admin/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        const data = await res.json();
        if (res.ok && data.token) {
            adminToken = data.token;
            localStorage.setItem('norra_admin_token', adminToken);
            localStorage.setItem('admin_token', adminToken);
            document.getElementById('auth-overlay').style.display = 'none';
            loadDashboardData();
        } else {
            if (errorEl) {
                errorEl.textContent = data.error || 'Invalid username or password.';
                errorEl.style.display = 'block';
            }
        }
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = 'Connection error. Please try again.';
            errorEl.style.display = 'block';
        }
    }
}

function handleLogout() {
    adminToken = '';
    localStorage.removeItem('norra_admin_token');
    localStorage.removeItem('admin_token');
    localStorage.removeItem('norra_user_token');
    document.getElementById('auth-overlay').style.display = 'grid';
}

function switchAdminTab(tabName) {
    document.querySelectorAll('.admin-tab-btn').forEach(btn => btn.classList.remove('active'));
    document.querySelectorAll('.admin-tab-content').forEach(el => el.style.display = 'none');

    const targetTab = document.getElementById(`tab-${tabName}`);
    if (targetTab) targetTab.style.display = 'block';

    const activeBtn = Array.from(document.querySelectorAll('.admin-tab-btn'))
        .find(b => b.getAttribute('onclick')?.includes(tabName));
    if (activeBtn) activeBtn.classList.add('active');

    if (tabName === 'keys') loadApiKeysAndUsers();
    if (tabName === 'transactions') loadTransactions();
}

async function loadDashboardData() {
    try {
        await Promise.allSettled([loadStats(), loadSettings(), loadApiKeysAndUsers(), loadTransactions()]);
    } catch (err) {
        console.error('Dashboard load error:', err);
        const keysBody = document.getElementById('api-keys-body');
        const usersBody = document.getElementById('users-body');
        if (keysBody && keysBody.textContent.includes('Loading')) {
            keysBody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#ef4444;">Failed to load keys. <button class="btn-secondary" style="margin-left:8px; padding:2px 8px; font-size:11px;" onclick="loadApiKeysAndUsers()">Retry</button></td></tr>`;
        }
        if (usersBody && usersBody.textContent.includes('Loading')) {
            usersBody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#ef4444;">Failed to load users. <button class="btn-secondary" style="margin-left:8px; padding:2px 8px; font-size:11px;" onclick="loadApiKeysAndUsers()">Retry</button></td></tr>`;
        }
    }
}

async function loadStats() {
    try {
        const res = await fetch('/api/admin/stats', {
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        if (res.status === 401 || res.status === 403) return handleLogout();
        const data = await res.json();
        if (data.stats) {
            document.getElementById('stat-leagues').textContent = data.stats.activeLeagues ?? 0;
            document.getElementById('stat-matches').textContent = data.stats.storedMatches ?? 0;
            document.getElementById('stat-keys').textContent = data.stats.activeApiKeys ?? 0;
            document.getElementById('stat-users').textContent = data.stats.totalUsers ?? 0;
        }

        const txBody = document.getElementById('recent-transactions-body');
        if (data.recentTransactions && data.recentTransactions.length) {
            txBody.innerHTML = data.recentTransactions.map(tx => `
                <tr>
                    <td>${new Date(tx.createdAt).toLocaleDateString()}</td>
                    <td><code>${tx.tx_ref}</code></td>
                    <td>${tx.customer_email}</td>
                    <td><strong style="text-transform: capitalize;">${tx.plan}</strong></td>
                    <td>$${tx.amount} ${tx.currency}</td>
                    <td>${tx.gateway}</td>
                    <td><span style="color: ${tx.status === 'successful' ? '#16a34a' : '#ea580c'}; font-weight: 600;">${tx.status}</span></td>
                </tr>
            `).join('');
        } else {
            txBody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted);">No subscription transactions recorded yet.</td></tr>';
        }
    } catch (err) {
        console.error('Failed to load stats:', err);
    }
}

async function loadSettings() {
    try {
        const res = await fetch('/api/admin/settings', {
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        const data = await res.json();
        if (!data.settings) return;
        globalSettings = data.settings;

        // Branding
        document.getElementById('setting-site-title').value = globalSettings.siteTitle || '';
        document.getElementById('setting-tagline').value = globalSettings.tagline || '';
        document.getElementById('setting-announcement-active').checked = Boolean(globalSettings.announcementActive);
        document.getElementById('setting-announcement').value = globalSettings.announcement || '';
        const partnerTitleEl = document.getElementById('setting-partner-section-title');
        if (partnerTitleEl) partnerTitleEl.value = (globalSettings.partnerSectionTitle !== undefined && globalSettings.partnerSectionTitle !== null) ? globalSettings.partnerSectionTitle : 'Supported & Sponsored';
        const apkUrlEl = document.getElementById('setting-apk-url');
        if (apkUrlEl) apkUrlEl.value = globalSettings.appSettings?.apkUrl || '';
        if (typeof renderPartnersEditor === 'function') {
            renderPartnersEditor(globalSettings.partnerAttributions || []);
        }
        // Footer Credit, Brand Copy & Page Links
        const fs = globalSettings.footerSettings || {};
        const fDesc = document.getElementById('setting-footer-desc');
        if (fDesc) fDesc.value = fs.brandDescription || 'Real-time global football scores, fixtures, live tables, and high-throughput commercial sports APIs. Powered by the Norra AI analytics engine.';
        const fCtaLabel = document.getElementById('setting-footer-cta-label');
        if (fCtaLabel) fCtaLabel.value = fs.ctaLabel || 'Visit Norra AI →';
        const fCtaUrl = document.getElementById('setting-footer-cta-url');
        if (fCtaUrl) fCtaUrl.value = fs.ctaUrl || 'https://mynorra.xyz';
        const fCopy = document.getElementById('setting-footer-copyright');
        if (fCopy) fCopy.value = fs.copyrightText || '© {year} Norra AI (scores.mynorra.xyz). All rights reserved.';
        renderFooterLinksEditor('footer-platform-links-editor', Array.isArray(fs.platformLinks) && fs.platformLinks.length ? fs.platformLinks : [
            { label: 'API Documentation', url: '/docs', newTab: false },
            { label: 'Swagger Console ↗', url: '/api-docs/', newTab: true },
            { label: 'Developer Portal & Keys', url: '/account', newTab: false },
            { label: 'Terms of Service', url: '/terms', newTab: false },
            { label: 'Privacy Policy', url: '/privacy', newTab: false }
        ]);
        renderFooterLinksEditor('footer-bottom-links-editor', Array.isArray(fs.bottomLinks) && fs.bottomLinks.length ? fs.bottomLinks : [
            { label: 'Terms', url: '/terms', newTab: false },
            { label: 'Privacy', url: '/privacy', newTab: false },
            { label: 'Pricing', url: '/pricing', newTab: false },
            { label: 'Docs', url: '/docs', newTab: false },
            { label: 'Norra AI', url: 'https://mynorra.xyz', newTab: true }
        ]);
        if (globalSettings.headerLogoUrl) {
            document.getElementById('preview-header-logo').src = globalSettings.headerLogoUrl;
        }
        if (globalSettings.footerLogoUrl) {
            document.getElementById('preview-footer-logo').src = globalSettings.footerLogoUrl;
        }
        if (globalSettings.faviconUrl && document.getElementById('preview-favicon')) {
            document.getElementById('preview-favicon').src = globalSettings.faviconUrl;
        }

        // Pricing
        const plans = globalSettings.plans || {};
        document.getElementById('plan-starter-price').value = plans.starter?.priceUsd || 19;
        document.getElementById('plan-starter-limit').value = plans.starter?.rateLimitPerMinute || 500;
        document.getElementById('plan-pro-price').value = plans.pro?.priceUsd || 49;
        document.getElementById('plan-pro-limit').value = plans.pro?.rateLimitPerMinute || 1500;
        document.getElementById('plan-whitelabel-price').value = plans.whitelabel?.priceUsd || 99;
        document.getElementById('plan-whitelabel-limit').value = plans.whitelabel?.rateLimitPerMinute || 5000;

        // Gateways (Flutterwave v3 & PayPal)
        const pay = globalSettings.paymentSettings || {};
        document.getElementById('setting-flw-enabled').checked = pay.flutterwaveEnabled !== false;
        document.getElementById('setting-pp-enabled').checked = pay.paypalEnabled !== false;
        if (document.getElementById('setting-flw-public-key')) document.getElementById('setting-flw-public-key').value = pay.flutterwavePublicKey || '';
        if (document.getElementById('setting-flw-secret-key')) {
            document.getElementById('setting-flw-secret-key').value = '';
            document.getElementById('setting-flw-secret-key').placeholder = pay.hasFlutterwaveSecretKey ? `Stored (${pay.flutterwaveSecretKeyMasked || '••••'}) — leave blank to keep` : 'FLWSECK-...';
        }
        if (document.getElementById('setting-flw-encryption-key')) {
            document.getElementById('setting-flw-encryption-key').value = '';
            document.getElementById('setting-flw-encryption-key').placeholder = pay.hasFlutterwaveEncryptionKey ? `Stored (${pay.flutterwaveEncryptionKeyMasked || '••••'}) — leave blank to keep` : 'FLWSECK_TEST / Encryption key';
        }
        if (document.getElementById('setting-flw-secret-hash')) {
            document.getElementById('setting-flw-secret-hash').value = '';
            document.getElementById('setting-flw-secret-hash').placeholder = pay.hasFlutterwaveSecretHash ? `Stored (${pay.flutterwaveSecretHashMasked || '••••'}) — leave blank to keep` : 'Webhook verif-hash';
        }
        if (document.getElementById('setting-flw-mode')) document.getElementById('setting-flw-mode').value = pay.flutterwaveMode || 'live';
        if (document.getElementById('setting-pp-client-id')) document.getElementById('setting-pp-client-id').value = pay.paypalClientId || '';
        if (document.getElementById('setting-pp-client-secret')) {
            document.getElementById('setting-pp-client-secret').value = '';
            document.getElementById('setting-pp-client-secret').placeholder = pay.hasPaypalClientSecret ? `Stored (${pay.paypalClientSecretMasked || '••••'}) — leave blank to keep` : 'PayPal REST Secret';
        }
        if (document.getElementById('setting-pp-mode')) document.getElementById('setting-pp-mode').value = pay.paypalMode || 'live';

        // IPcraze Proxy Control Plane
        const proxyCfg = globalSettings.proxySettings || {};
        if (document.getElementById('setting-ipcraze-enabled')) document.getElementById('setting-ipcraze-enabled').checked = Boolean(proxyCfg.ipcrazeEnabled);
        if (document.getElementById('setting-ipcraze-base')) document.getElementById('setting-ipcraze-base').value = proxyCfg.ipcrazeApiBase || 'https://ipcraze.mynorra.xyz/api/v1';
        if (document.getElementById('setting-ipcraze-key')) {
            document.getElementById('setting-ipcraze-key').value = '';
            document.getElementById('setting-ipcraze-key').placeholder = proxyCfg.hasIpcrazeApiKey
                ? `Stored via ${proxyCfg.ipcrazeKeySource || 'env'} (${proxyCfg.ipcrazeApiKeyMasked || '••••'}) — leave blank to keep`
                : 'ipa_your_scoped_bearer_key';
        }
        if (document.getElementById('setting-ipcraze-mode')) document.getElementById('setting-ipcraze-mode').value = proxyCfg.ipcrazeMode || 'fallback';
        if (document.getElementById('setting-ipcraze-country')) document.getElementById('setting-ipcraze-country').value = proxyCfg.ipcrazeCountry || '';
        if (document.getElementById('setting-scraper-proxies')) document.getElementById('setting-scraper-proxies').value = proxyCfg.scraperProxies || '';

        // Live runtime badges
        const rt = data.runtimeStatus || {};
        const flwBadge = document.getElementById('flw-runtime-badge');
        if (flwBadge) {
            const ok = Boolean(rt.gateways?.flutterwaveConfigured);
            flwBadge.textContent = ok ? `Live Active (${rt.gateways.flutterwaveMode || 'live'})` : 'Not Configured (Mock in dev)';
            flwBadge.style.background = ok ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)';
            flwBadge.style.color = ok ? '#10b981' : '#f59e0b';
        }
        const ppBadge = document.getElementById('pp-runtime-badge');
        if (ppBadge) {
            const ok = Boolean(rt.gateways?.paypalConfigured);
            ppBadge.textContent = ok ? `Active (${rt.gateways.paypalMode || 'live'})` : 'Not Configured';
            ppBadge.style.background = ok ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)';
            ppBadge.style.color = ok ? '#10b981' : '#f59e0b';
        }
        const ipBadge = document.getElementById('ipcraze-runtime-badge');
        if (ipBadge) {
            const ipc = rt.proxy?.ipcraze || {};
            const ok = Boolean(ipc.configured && ipc.available);
            ipBadge.textContent = ok
                ? `Active (${ipc.mode || 'fallback'} · ${ipc.successes || 0} ok · ${ipc.evictions || 0} evicted)`
                : (ipc.configured ? 'Backoff / Paused' : 'Not Configured');
            ipBadge.style.background = ok ? 'rgba(16,185,129,0.16)' : 'rgba(148,163,184,0.16)';
            ipBadge.style.color = ok ? '#10b981' : 'var(--text-muted)';
        }

        // Booking hook
        document.getElementById('setting-booking-hook-enabled').checked = globalSettings.bookingSettings?.hookEnabled !== false;
        document.getElementById('setting-booking-referral').value = globalSettings.bookingSettings?.referralCode || 'NORRA_AI';

        // Auth & Email
        const auth = globalSettings.authSettings || {};
        const smtp = globalSettings.smtpSettings || {};
        const googleIdEl = document.getElementById('setting-google-client-id');
        if (googleIdEl) googleIdEl.value = auth.googleClientId || '';
        const reqVerifEl = document.getElementById('setting-require-verification');
        if (reqVerifEl) reqVerifEl.checked = auth.requireEmailVerification !== false;

        const smtpEnEl = document.getElementById('setting-smtp-enabled');
        if (smtpEnEl) smtpEnEl.checked = Boolean(smtp.enabled);
        const smtpHostEl = document.getElementById('setting-smtp-host');
        if (smtpHostEl) smtpHostEl.value = smtp.host || '';
        const smtpPortEl = document.getElementById('setting-smtp-port');
        if (smtpPortEl) smtpPortEl.value = smtp.port || 587;
        const smtpUserEl = document.getElementById('setting-smtp-user');
        if (smtpUserEl) smtpUserEl.value = smtp.user || '';
        const smtpPassEl = document.getElementById('setting-smtp-pass');
        if (smtpPassEl) smtpPassEl.value = smtp.pass || '';
        const smtpFromEl = document.getElementById('setting-smtp-from');
        if (smtpFromEl) smtpFromEl.value = smtp.fromEmail || '';

        // Social Links
        const social = globalSettings.socialLinks || {};
        if (document.getElementById('setting-social-twitter')) document.getElementById('setting-social-twitter').value = social.twitter || '';
        if (document.getElementById('setting-social-telegram')) document.getElementById('setting-social-telegram').value = social.telegram || '';
        if (document.getElementById('setting-social-discord')) document.getElementById('setting-social-discord').value = social.discord || '';
        if (document.getElementById('setting-social-github')) document.getElementById('setting-social-github').value = social.github || '';
        if (document.getElementById('setting-social-facebook')) document.getElementById('setting-social-facebook').value = social.facebook || '';
        if (document.getElementById('setting-social-instagram')) document.getElementById('setting-social-instagram').value = social.instagram || '';
        if (document.getElementById('setting-social-youtube')) document.getElementById('setting-social-youtube').value = social.youtube || '';
        if (document.getElementById('setting-social-linkedin')) document.getElementById('setting-social-linkedin').value = social.linkedin || '';

        // Live Infeed Settings
        const infeed = globalSettings.infeedSettings || {};
        const infeedCard = infeed.infeedCard || {};
        if (document.getElementById('setting-infeed-autosync')) document.getElementById('setting-infeed-autosync').checked = infeed.autoSyncEnabled !== false;
        if (document.getElementById('setting-infeed-interval')) document.getElementById('setting-infeed-interval').value = infeed.syncIntervalSeconds || 45;
        if (document.getElementById('setting-infeed-card-enabled')) document.getElementById('setting-infeed-card-enabled').checked = infeedCard.enabled !== false;
        if (document.getElementById('setting-infeed-card-badge')) document.getElementById('setting-infeed-card-badge').value = infeedCard.badgeText || 'LIVE INFEED';
        if (document.getElementById('setting-infeed-card-color')) document.getElementById('setting-infeed-card-color').value = infeedCard.badgeColor || '#2563eb';
        if (document.getElementById('setting-infeed-card-headline')) document.getElementById('setting-infeed-card-headline').value = infeedCard.headline || '';
        if (document.getElementById('setting-infeed-card-subtext')) document.getElementById('setting-infeed-card-subtext').value = infeedCard.subtext || '';
        if (document.getElementById('setting-infeed-card-cta-text')) document.getElementById('setting-infeed-card-cta-text').value = infeedCard.ctaText || 'Get API Access';
        if (document.getElementById('setting-infeed-card-cta-url')) document.getElementById('setting-infeed-card-cta-url').value = infeedCard.ctaUrl || '/pricing';
        if (document.getElementById('setting-infeed-card-html')) document.getElementById('setting-infeed-card-html').value = infeedCard.customHtml || '';

        // Render Promos and Ads
        renderBookiePromos(globalSettings.bookiePromos || []);
        renderAdSlots(globalSettings.ads || {});
    } catch (err) {
        console.error('Failed to load settings:', err);
    }
}

// Logo upload helper
async function uploadLogoFile(type, inputEl) {
    if (!inputEl.files || !inputEl.files[0]) return;
    const file = inputEl.files[0];
    const formData = new FormData();
    formData.append('logo', file);
    formData.append('logoType', type);

    try {
        const res = await fetch('/api/admin/upload-logo', {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` },
            body: formData
        });
        const data = await res.json();
        if (res.ok && data.url) {
            const labelMap = { header: 'Header logo', footer: 'Footer logo', favicon: 'Favicon' };
            alert(`${labelMap[type] || 'Logo'} uploaded successfully!`);
            const previewEl = document.getElementById(type === 'favicon' ? 'preview-favicon' : `preview-${type}-logo`);
            if (previewEl) previewEl.src = data.url;
        } else {
            alert(data.error || 'Failed to upload logo.');
        }
    } catch (err) {
        alert('Upload failed. Please check file size and format.');
    }
}

function renderBookiePromos(promos) {
    const container = document.getElementById('bookie-promos-container');
    // Ensure 3 default slots
    const items = [...promos];
    while (items.length < 3) {
        items.push({ bookmaker: 'Sponsor', headline: 'Special Bonus Offer', promoCode: 'CODE', linkUrl: '#', active: true });
    }

    container.innerHTML = items.slice(0, 3).map((p, idx) => `
        <div style="border: 1px solid var(--border-subtle); border-radius: 8px; padding: 16px; margin-bottom: 12px; background: var(--bg-canvas);">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
                <strong>Card #${idx + 1}: ${p.bookmaker || 'Sponsor'}</strong>
                <label class="toggle-switch">
                    <input type="checkbox" id="promo-active-${idx}" ${p.active !== false ? 'checked' : ''}>
                    <span>Active</span>
                </label>
            </div>
            <div class="form-grid">
                <div class="form-group">
                    <label>Bookmaker / Sponsor Name</label>
                    <input type="text" id="promo-name-${idx}" value="${p.bookmaker || ''}">
                </div>
                <div class="form-group">
                    <label>Badge Color (HEX)</label>
                    <input type="text" id="promo-color-${idx}" value="${p.badgeColor || '#2563eb'}">
                </div>
                <div class="form-group">
                    <label>Headline / Bonus Offer</label>
                    <input type="text" id="promo-headline-${idx}" value="${p.headline || ''}">
                </div>
                <div class="form-group">
                    <label>Promo Code</label>
                    <input type="text" id="promo-code-${idx}" value="${p.promoCode || ''}">
                </div>
                <div class="form-group">
                    <label>CTA Button Text</label>
                    <input type="text" id="promo-cta-${idx}" value="${p.ctaText || 'Claim Bonus'}">
                </div>
                <div class="form-group">
                    <label>Affiliate Destination URL</label>
                    <input type="text" id="promo-url-${idx}" value="${p.linkUrl || '#'}">
                </div>
            </div>
        </div>
    `).join('');
}

function renderAdSlots(ads) {
    const slots = [
        { key: 'header', label: 'Top Header Leaderboard (728x90)' },
        { key: 'infeed', label: 'In-Feed Match List Separator' },
        { key: 'drawer', label: 'Match Center Modal / Drawer Sponsor' },
        { key: 'footer', label: 'Bottom Footer Banner' }
    ];

    const container = document.getElementById('ad-slots-container');
    container.innerHTML = slots.map(slot => {
        const ad = ads[slot.key] || {};
        return `
            <div style="border: 1px solid var(--border-subtle); border-radius: 8px; padding: 16px; margin-bottom: 14px; background: var(--bg-canvas);">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
                    <strong>${slot.label}</strong>
                    <label class="toggle-switch">
                        <input type="checkbox" id="ad-enabled-${slot.key}" ${ad.enabled ? 'checked' : ''}>
                        <span>Slot Enabled</span>
                    </label>
                </div>
                <div class="form-grid">
                    <div class="form-group">
                        <label>Format</label>
                        <select id="ad-type-${slot.key}">
                            <option value="html" ${ad.type !== 'image' ? 'selected' : ''}>Custom HTML / AdSense Script</option>
                            <option value="image" ${ad.type === 'image' ? 'selected' : ''}>Banner Image with Link</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Image URL (If Image Format)</label>
                        <input type="text" id="ad-img-${slot.key}" value="${ad.imageUrl || ''}" placeholder="https://...">
                    </div>
                    <div class="form-group">
                        <label>Click URL (If Image Format)</label>
                        <input type="text" id="ad-link-${slot.key}" value="${ad.linkUrl || ''}" placeholder="https://...">
                    </div>
                </div>
                <div class="form-group" style="margin-top: 10px;">
                    <label>HTML Code / Ad Tag Snippet</label>
                    <textarea id="ad-html-${slot.key}" rows="3" placeholder="<script>...</script>">${ad.htmlContent || ''}</textarea>
                </div>
            </div>
        `;
    }).join('');
}


function collectPartnerAttributionsFromEditor() {
    const rows = document.querySelectorAll('#partners-editor-list .partner-row');
    const list = [];
    rows.forEach(row => {
        list.push({
            active: row.querySelector('.partner-active')?.checked !== false,
            category: row.querySelector('.partner-category')?.value.trim() || 'Supported',
            label: row.querySelector('.partner-label')?.value.trim() || '',
            html: row.querySelector('.partner-html')?.value || '',
            imageUrl: row.querySelector('.partner-image')?.value.trim() || '',
            linkUrl: row.querySelector('.partner-link')?.value.trim() || '',
            linkTitle: row.querySelector('.partner-title')?.value.trim() || '',
            width: Number(row.querySelector('.partner-width')?.value) || 28,
            height: Number(row.querySelector('.partner-height')?.value) || 28,
            rel: row.querySelector('.partner-rel')?.value.trim() || 'dofollow',
            openInNewTab: row.querySelector('.partner-newtab')?.checked !== false
        });
    });
    return list;
}

function renderPartnersEditor(items) {
    const host = document.getElementById('partners-editor-list');
    if (!host) return;
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
        host.innerHTML = '<p style="color:var(--text-muted);font-size:12.5px;margin:0 0 8px;">No custom footer attributions configured. Click "+ Add Brand / Sponsor Logo" below to add one.</p>';
        return;
    }
    host.innerHTML = list.map((p) => {
        const esc = (s) => String(s || '').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
        const cat = p.category || 'Supported';
        return `<div class="partner-row" style="border:1px solid var(--border-subtle);border-radius:8px;padding:12px;margin-bottom:10px;background:var(--bg-canvas);">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                <label class="toggle-switch" style="margin:0;"><input type="checkbox" class="partner-active" ${p.active !== false ? 'checked' : ''}><span>Active</span></label>
                <button type="button" class="btn-secondary" onclick="this.closest('.partner-row').remove()">Remove</button>
            </div>
            <div class="form-grid">
                <div class="form-group"><label>Brand Label / Name</label><input class="partner-label" placeholder="e.g. Nike, SportyBet, Norra AI" value="${esc(p.label)}"></div>
                <div class="form-group"><label>Type / Badge</label>
                    <select class="partner-category">
                        <option value="Supported" ${cat === 'Supported' ? 'selected' : ''}>Supported Brand</option>
                        <option value="Sponsored" ${cat === 'Sponsored' ? 'selected' : ''}>Sponsored Brand</option>
                        <option value="Partner" ${cat === 'Partner' ? 'selected' : ''}>Official Partner</option>
                        <option value="Attribution" ${cat === 'Attribution' ? 'selected' : ''}>Data Attribution</option>
                    </select>
                </div>
                <div class="form-group"><label>Click URL</label><input class="partner-link" placeholder="https://..." value="${esc(p.linkUrl)}"></div>
                <div class="form-group"><label>Hover Title / aria-label</label><input class="partner-title" placeholder="e.g. Powered by..." value="${esc(p.linkTitle)}"></div>
                <div class="form-group" style="grid-column: span 2;">
                    <label>Thumbnail / Logo URL (shown alongside name in footer)</label>
                    <div style="display:flex;align-items:center;gap:8px;">
                        <img class="partner-thumb-preview" src="${esc(p.imageUrl)}" alt="" style="width:28px;height:28px;object-fit:contain;border-radius:6px;border:1px solid var(--border-subtle);background:var(--bg-surface);flex-shrink:0;${p.imageUrl ? '' : 'display:none;'}" onerror="this.style.display='none'">
                        <input class="partner-image" placeholder="https://... or upload a thumbnail" value="${esc(p.imageUrl)}" oninput="updatePartnerThumbPreview(this)" style="flex:1;min-width:0;">
                        <label class="btn-secondary" style="margin:0;cursor:pointer;white-space:nowrap;padding:7px 11px;font-size:12px;">
                            Upload
                            <input type="file" accept="image/*" style="display:none;" onchange="uploadPartnerThumbnail(this)">
                        </label>
                    </div>
                </div>
                <div class="form-group"><label>Width (px)</label><input class="partner-width" type="number" min="12" max="250" value="${Number(p.width) || 28}"></div>
                <div class="form-group"><label>Height (px)</label><input class="partner-height" type="number" min="12" max="150" value="${Number(p.height) || 28}"></div>
                <div class="form-group"><label>rel attribute</label><input class="partner-rel" placeholder="dofollow or nofollow sponsored" value="${esc(p.rel || 'dofollow')}"></div>
                <div class="form-group"><label class="toggle-switch"><input type="checkbox" class="partner-newtab" ${p.openInNewTab !== false ? 'checked' : ''}><span>Open in new tab</span></label></div>
            </div>
            <div class="form-group" style="margin-top:8px;"><label>Custom HTML (optional, overrides thumbnail &amp; name e.g. for SVG / SS badge)</label>
                <textarea class="partner-html" rows="2">${esc(p.html)}</textarea>
            </div>
        </div>`;
    }).join('');
}

function updatePartnerThumbPreview(inputEl) {
    const row = inputEl?.closest('.partner-row');
    const preview = row?.querySelector('.partner-thumb-preview');
    if (!preview) return;
    const url = String(inputEl.value || '').trim();
    if (url) {
        preview.src = url;
        preview.style.display = 'block';
    } else {
        preview.removeAttribute('src');
        preview.style.display = 'none';
    }
}

async function uploadPartnerThumbnail(fileInput) {
    const file = fileInput?.files?.[0];
    if (!file) return;
    const row = fileInput.closest('.partner-row');
    const urlInput = row?.querySelector('.partner-image');
    const formData = new FormData();
    formData.append('image', file);
    try {
        const res = await fetch('/api/admin/upload-partner-image', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${adminToken}` },
            body: formData
        });
        const data = await res.json();
        if (res.ok && data.url) {
            if (urlInput) {
                urlInput.value = data.url;
                updatePartnerThumbPreview(urlInput);
            }
        } else {
            alert(data.error || 'Failed to upload thumbnail.');
        }
    } catch (err) {
        alert('Thumbnail upload failed: ' + (err.message || err));
    } finally {
        fileInput.value = '';
    }
}

function addPartnerRow() {
    const current = collectPartnerAttributionsFromEditor();
    current.push({ active: true, category: 'Sponsored', label: '', html: '', imageUrl: '', linkUrl: '', linkTitle: '', width: 28, height: 28, rel: 'nofollow sponsored', openInNewTab: true });
    renderPartnersEditor(current);
}

function renderFooterLinksEditor(containerId, items = []) {
    const host = document.getElementById(containerId);
    if (!host) return;
    host.innerHTML = '';
    (items || []).forEach(item => addFooterLinkRow(containerId, item));
}

function addFooterLinkRow(containerId, item = {}) {
    const host = document.getElementById(containerId);
    if (!host) return;
    const row = document.createElement('div');
    row.className = 'footer-link-editor-row';
    row.style.cssText = 'display:flex; flex-direction:column; gap:8px; padding:10px; border:1px solid var(--border-subtle); border-radius:8px; background:var(--bg-canvas); margin-bottom:10px; width:100%; box-sizing:border-box; max-width:100%; overflow:hidden;';
    row.innerHTML = `
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:8px; width:100%; min-width:0;">
            <input type="text" class="fl-label" style="width:100%; min-width:0; box-sizing:border-box;" placeholder="Link label (e.g. Terms)" value="${escapeHtml(item.label || '')}">
            <input type="text" class="fl-url" style="width:100%; min-width:0; box-sizing:border-box;" placeholder="URL (e.g. /terms or https://...)" value="${escapeHtml(item.url || '')}">
        </div>
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <label style="display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--text-muted); margin:0;">
                <input type="checkbox" class="fl-newtab" ${item.newTab ? 'checked' : ''}> Open in new tab
            </label>
            <button type="button" class="btn-secondary" style="color:#ef4444; padding:4px 10px; font-size:12px;" onclick="this.closest('.footer-link-editor-row').remove()">✕ Remove</button>
        </div>
    `;
    host.appendChild(row);
}

function collectFooterLinksFromEditor(containerId) {
    const host = document.getElementById(containerId);
    if (!host) return [];
    const out = [];
    host.querySelectorAll('.footer-link-editor-row').forEach(row => {
        const label = row.querySelector('.fl-label')?.value.trim() || '';
        const url = row.querySelector('.fl-url')?.value.trim() || '';
        const newTab = Boolean(row.querySelector('.fl-newtab')?.checked);
        if (label && url) out.push({ label, url, newTab });
    });
    return out;
}

async function saveBrandingSettings(btnEl) {
    const apkUrl = document.getElementById('setting-apk-url')?.value.trim() || '';
    const payload = {
        siteTitle: document.getElementById('setting-site-title').value.trim(),
        tagline: document.getElementById('setting-tagline').value.trim(),
        announcementActive: document.getElementById('setting-announcement-active').checked,
        announcement: document.getElementById('setting-announcement').value.trim(),
        appSettings: {
            apkUrl,
            pwaEnabled: true
        },
        partnerSectionTitle: document.getElementById('setting-partner-section-title')?.value.trim() || '',
        partnerAttributions: collectPartnerAttributionsFromEditor(),
        footerSettings: {
            brandDescription: document.getElementById('setting-footer-desc')?.value.trim() || '',
            ctaLabel: document.getElementById('setting-footer-cta-label')?.value.trim() || '',
            ctaUrl: document.getElementById('setting-footer-cta-url')?.value.trim() || '',
            copyrightText: document.getElementById('setting-footer-copyright')?.value.trim() || '',
            platformLinks: collectFooterLinksFromEditor('footer-platform-links-editor'),
            bottomLinks: collectFooterLinksFromEditor('footer-bottom-links-editor')
        }
    };
    await updateSettingsPayload(payload, 'Branding, footer & partner settings saved!', btnEl, 'Saving Branding…');
}

async function saveSocialSettings(btnEl) {
    const socialLinks = {
        twitter: document.getElementById('setting-social-twitter')?.value.trim() || '',
        telegram: document.getElementById('setting-social-telegram')?.value.trim() || '',
        discord: document.getElementById('setting-social-discord')?.value.trim() || '',
        github: document.getElementById('setting-social-github')?.value.trim() || '',
        facebook: document.getElementById('setting-social-facebook')?.value.trim() || '',
        instagram: document.getElementById('setting-social-instagram')?.value.trim() || '',
        youtube: document.getElementById('setting-social-youtube')?.value.trim() || '',
        linkedin: document.getElementById('setting-social-linkedin')?.value.trim() || ''
    };
    await updateSettingsPayload({ socialLinks }, 'Social media links saved successfully!', btnEl, 'Saving Links…');
}

async function saveInfeedSettings(btnEl) {
    const infeedSettings = {
        autoSyncEnabled: document.getElementById('setting-infeed-autosync')?.checked !== false,
        syncIntervalSeconds: Number(document.getElementById('setting-infeed-interval')?.value) || 45,
        providers: {
            espn: true,
            livescore: true
        },
        infeedCard: {
            enabled: document.getElementById('setting-infeed-card-enabled')?.checked !== false,
            badgeText: document.getElementById('setting-infeed-card-badge')?.value.trim() || 'LIVE INFEED',
            badgeColor: document.getElementById('setting-infeed-card-color')?.value.trim() || '#2563eb',
            headline: document.getElementById('setting-infeed-card-headline')?.value.trim() || '',
            subtext: document.getElementById('setting-infeed-card-subtext')?.value.trim() || '',
            ctaText: document.getElementById('setting-infeed-card-cta-text')?.value.trim() || 'Get API Access',
            ctaUrl: document.getElementById('setting-infeed-card-cta-url')?.value.trim() || '/pricing',
            customHtml: document.getElementById('setting-infeed-card-html')?.value.trim() || ''
        }
    };
    await updateSettingsPayload({ infeedSettings }, 'Live infeed settings saved successfully!', btnEl, 'Saving In-Feed…');
}

async function triggerInfeedSync(type = 'infeed') {
    const indicator = document.getElementById('sync-status-indicator');
    const btnInfeed = document.getElementById('btn-sync-infeed');
    const btnStats = document.getElementById('btn-sync-stats');
    const btnAll = document.getElementById('btn-sync-all');

    if (indicator) {
        indicator.style.display = 'block';
        indicator.style.background = 'rgba(37, 99, 235, 0.1)';
        indicator.style.color = 'var(--color-primary)';
        indicator.style.border = '1px solid rgba(37, 99, 235, 0.3)';
        if (type === 'stats') {
            indicator.innerHTML = '<span class="loader" style="display:inline-block; width:14px; height:14px; margin-right:8px; vertical-align:middle;"></span> Ingesting rich in-game telemetry, xG & incidents for Norra AI sports predictor...';
        } else if (type === 'all') {
            indicator.innerHTML = '<span class="loader" style="display:inline-block; width:14px; height:14px; margin-right:8px; vertical-align:middle;"></span> Executing global multiverse sync & triggering Norra AI predictor retrain pipeline...';
        } else {
            indicator.innerHTML = '<span class="loader" style="display:inline-block; width:14px; height:14px; margin-right:8px; vertical-align:middle;"></span> Synchronizing live in-play telemetry & scoreboards across worldwide feeds for Norra AI...';
        }
    }
    if (btnInfeed) btnInfeed.disabled = true;
    if (btnStats) btnStats.disabled = true;
    if (btnAll) btnAll.disabled = true;

    try {
        const res = await fetch('/api/admin/sync', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${adminToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ type })
        });
        const data = await res.json();
        if (res.ok) {
            if (indicator) {
                indicator.style.background = 'rgba(16, 185, 129, 0.1)';
                indicator.style.color = '#10b981';
                indicator.style.border = '1px solid rgba(16, 185, 129, 0.3)';
                const webhookBadge = data.stats?.norraWebhookDispatched !== false ? '<span style="color:#10b981; font-weight:700;">✓ Dispatched to Norra AI Predictor</span>' : '<span style="color:#f59e0b;">Pending Webhook</span>';
                indicator.innerHTML = `<div>✓ <strong>${data.message}</strong></div><div style="font-size:12px; margin-top:6px; opacity:0.95;">Total Matches: <strong>${data.stats?.matchesCount || 0}</strong> &bull; With Telemetry/Stats: <strong>${data.stats?.withStatsCount || 0}</strong> &bull; In-Play Live: <strong>${data.stats?.inPlayCount || 0}</strong> &bull; Competitions: <strong>${data.stats?.leaguesCount || 0}</strong> &bull; Rich Training Samples: <strong>${data.stats?.trainingSamplesCount || data.stats?.withStatsCount || 0}</strong> &bull; ${webhookBadge}</div>`;
            }
            loadStats();
        } else {
            if (indicator) {
                indicator.style.background = 'rgba(239, 68, 68, 0.1)';
                indicator.style.color = '#ef4444';
                indicator.style.border = '1px solid rgba(239, 68, 68, 0.3)';
                indicator.innerHTML = `⚠️ ${data.error || 'Sync encountered an error.'}`;
            }
        }
    } catch (err) {
        if (indicator) {
            indicator.style.background = 'rgba(239, 68, 68, 0.1)';
            indicator.style.color = '#ef4444';
            indicator.style.border = '1px solid rgba(239, 68, 68, 0.3)';
            indicator.innerHTML = `⚠️ Network error while initiating sync: ${err.message}`;
        }
    } finally {
        if (btnInfeed) btnInfeed.disabled = false;
        if (btnStats) btnStats.disabled = false;
        if (btnAll) btnAll.disabled = false;
    }
}

async function saveBookiePromos(btnEl) {
    const promos = [];
    for (let i = 0; i < 3; i++) {
        promos.push({
            bookmaker: document.getElementById(`promo-name-${i}`)?.value.trim() || 'Sponsor',
            badgeColor: document.getElementById(`promo-color-${i}`)?.value.trim() || '#2563eb',
            headline: document.getElementById(`promo-headline-${i}`)?.value.trim() || '',
            promoCode: document.getElementById(`promo-code-${i}`)?.value.trim() || '',
            ctaText: document.getElementById(`promo-cta-${i}`)?.value.trim() || 'Claim Bonus',
            linkUrl: document.getElementById(`promo-url-${i}`)?.value.trim() || '#',
            active: document.getElementById(`promo-active-${i}`)?.checked !== false
        });
    }
    await updateSettingsPayload({ bookiePromos: promos }, 'Bookmaker sponsor promos saved!', btnEl, 'Saving Promos…');
}

async function saveAdSettings(btnEl) {
    const slotKeys = ['header', 'infeed', 'drawer', 'footer'];
    const ads = {};
    slotKeys.forEach(k => {
        ads[k] = {
            enabled: document.getElementById(`ad-enabled-${k}`)?.checked || false,
            type: document.getElementById(`ad-type-${k}`)?.value || 'html',
            imageUrl: document.getElementById(`ad-img-${k}`)?.value.trim() || '',
            linkUrl: document.getElementById(`ad-link-${k}`)?.value.trim() || '',
            htmlContent: document.getElementById(`ad-html-${k}`)?.value.trim() || ''
        };
    });
    await updateSettingsPayload({ ads }, 'Ad slot settings saved!', btnEl, 'Saving Ad Slots…');
}

async function savePlanSettings(btnEl) {
    const plans = {
        starter: {
            priceUsd: Number(document.getElementById('plan-starter-price').value) || 19,
            rateLimitPerMinute: Number(document.getElementById('plan-starter-limit').value) || 500
        },
        pro: {
            priceUsd: Number(document.getElementById('plan-pro-price').value) || 49,
            rateLimitPerMinute: Number(document.getElementById('plan-pro-limit').value) || 1500
        },
        whitelabel: {
            priceUsd: Number(document.getElementById('plan-whitelabel-price').value) || 99,
            rateLimitPerMinute: Number(document.getElementById('plan-whitelabel-limit').value) || 5000
        }
    };
    await updateSettingsPayload({ plans }, 'Plan pricing updated successfully!', btnEl, 'Updating Pricing…');
}

async function saveGatewaySettings(btnEl) {
    const paymentSettings = {
        flutterwaveEnabled: document.getElementById('setting-flw-enabled').checked,
        paypalEnabled: document.getElementById('setting-pp-enabled').checked,
        baseCurrency: 'USD',
        flutterwavePublicKey: (document.getElementById('setting-flw-public-key')?.value || '').trim(),
        flutterwaveMode: document.getElementById('setting-flw-mode')?.value || 'live',
        paypalClientId: (document.getElementById('setting-pp-client-id')?.value || '').trim(),
        paypalMode: document.getElementById('setting-pp-mode')?.value || 'live'
    };
    const flwSec = (document.getElementById('setting-flw-secret-key')?.value || '').trim();
    const flwEnc = (document.getElementById('setting-flw-encryption-key')?.value || '').trim();
    const flwHash = (document.getElementById('setting-flw-secret-hash')?.value || '').trim();
    const ppSec = (document.getElementById('setting-pp-client-secret')?.value || '').trim();
    if (flwSec) paymentSettings.flutterwaveSecretKey = flwSec;
    if (flwEnc) paymentSettings.flutterwaveEncryptionKey = flwEnc;
    if (flwHash) paymentSettings.flutterwaveSecretHash = flwHash;
    if (ppSec) paymentSettings.paypalClientSecret = ppSec;

    await updateSettingsPayload({ paymentSettings }, 'Payment gateway settings saved and applied live!', btnEl, 'Saving Gateways…');
}

async function testPaymentGateways(btnEl) {
    const out = document.getElementById('test-gateways-result');
    const activeBtn = setButtonLoading(btnEl, true, 'Verifying Gateways…');
    if (out) out.innerHTML = '<span style="color:var(--text-muted);">Checking Flutterwave v3 & PayPal OAuth…</span>';
    try {
        const res = await fetch('/api/admin/test-gateways', {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' }
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Gateway check failed');
        const flwTxt = data.flutterwave?.configured
            ? `✅ Flutterwave v3 (${data.flutterwave.mode}${data.flutterwave.webhookHashSet ? ', webhook hash set' : ''})`
            : '⚠️ Flutterwave key missing';
        const ppTxt = data.paypal?.oauthVerified
            ? `✅ PayPal OAuth OK (${data.paypal.mode})`
            : (data.paypal?.configured ? `❌ PayPal OAuth failed (${data.paypal.error || 'check secret'})` : '⚠️ PayPal creds missing');
        if (out) out.innerHTML = `<span style="color:var(--text-main);">${flwTxt} &nbsp;|&nbsp; ${ppTxt}</span>`;
    } catch (err) {
        if (out) out.innerHTML = `<span style="color:#ef4444;">❌ ${err.message}</span>`;
    } finally {
        setButtonLoading(activeBtn, false);
    }
}

async function saveProxySettings(btnEl) {
    const proxySettings = {
        ipcrazeEnabled: Boolean(document.getElementById('setting-ipcraze-enabled')?.checked),
        ipcrazeApiBase: (document.getElementById('setting-ipcraze-base')?.value || 'https://ipcraze.mynorra.xyz/api/v1').trim(),
        ipcrazeMode: document.getElementById('setting-ipcraze-mode')?.value || 'fallback',
        ipcrazeCountry: (document.getElementById('setting-ipcraze-country')?.value || '').trim().toUpperCase(),
        scraperProxies: (document.getElementById('setting-scraper-proxies')?.value || '').trim()
    };
    const keyVal = (document.getElementById('setting-ipcraze-key')?.value || '').trim();
    if (keyVal) proxySettings.ipcrazeApiKey = keyVal;

    await updateSettingsPayload({ proxySettings }, 'IPcraze proxy settings saved and applied to server runtime immediately!', btnEl, 'Applying Proxy…');
}

async function testIPcrazeConnection(btnEl) {
    const out = document.getElementById('test-ipcraze-result');
    const activeBtn = setButtonLoading(btnEl, true, 'Testing /pool…');
    if (out) out.innerHTML = '<span style="color:var(--text-muted);">Querying IPcraze /pool…</span>';
    try {
        const res = await fetch('/api/admin/test-ipcraze', {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ipcrazeApiBase: (document.getElementById('setting-ipcraze-base')?.value || '').trim(),
                ipcrazeApiKey: (document.getElementById('setting-ipcraze-key')?.value || '').trim(),
                ipcrazeMode: document.getElementById('setting-ipcraze-mode')?.value || 'fallback',
                ipcrazeCountry: (document.getElementById('setting-ipcraze-country')?.value || '').trim()
            })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Connection failed');
        if (out) {
            out.innerHTML = `<span style="color:#10b981;">✅ ${data.message} · median ${data.medianLatencyMs || 0}ms</span>`;
        }
    } catch (err) {
        if (out) out.innerHTML = `<span style="color:#ef4444;">❌ ${err.message}</span>`;
    } finally {
        setButtonLoading(activeBtn, false);
    }
}

async function saveBookingSettings(btnEl) {
    const bookingSettings = {
        hookEnabled: document.getElementById('setting-booking-hook-enabled').checked,
        referralCode: document.getElementById('setting-booking-referral').value.trim() || 'NORRA_AI'
    };
    await updateSettingsPayload({ bookingSettings }, 'Betting hook settings saved!', btnEl, 'Saving Settings…');
}

async function updateSettingsPayload(payload, successMsg, triggerBtn = null, loadingLabel = 'Saving…') {
    const activeBtn = setButtonLoading(triggerBtn, true, loadingLabel);
    try {
        const res = await fetch('/api/admin/settings', {
            method: 'PUT',
            headers: {
                Authorization: `Bearer ${adminToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (res.ok) {
            alert(successMsg || 'Settings saved successfully!');
            loadSettings();
        } else {
            alert(data.error || 'Failed to save settings.');
        }
    } catch (err) {
        alert('Network error while saving settings.');
    } finally {
        setButtonLoading(activeBtn, false);
    }
}

async function loadApiKeysAndUsers() {
    const keysBody = document.getElementById('api-keys-body');
    const usersBody = document.getElementById('users-body');
    if (keysBody) keysBody.innerHTML = '<tr><td colspan="8" style="text-align:center;">Loading API keys...</td></tr>';
    if (usersBody) usersBody.innerHTML = '<tr><td colspan="5" style="text-align:center;">Loading users...</td></tr>';

    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 25000);

        const [keysRes, usersRes] = await Promise.all([
            fetch('/api/admin/keys', { headers: { Authorization: `Bearer ${adminToken}` }, signal: controller.signal }),
            fetch('/api/admin/users', { headers: { Authorization: `Bearer ${adminToken}` }, signal: controller.signal })
        ]);
        clearTimeout(timeoutId);

        if (keysRes.status === 401 || keysRes.status === 403 || usersRes.status === 401 || usersRes.status === 403) {
            alert('Your admin session has expired. Please sign in again.');
            return handleLogout();
        }

        const keysData = await keysRes.json().catch(() => ({ keys: [] }));
        const usersData = await usersRes.json().catch(() => ({ users: [] }));

        if (keysBody) {
            if (keysData.keys && keysData.keys.length) {
                keysBody.innerHTML = keysData.keys.map(k => `
                    <tr>
                        <td><code>${escapeHtml(k.keyMasked || k.key || '••••••••')}</code></td>
                        <td><strong>${escapeHtml(k.name || 'API Client')}</strong><br><small style="color:var(--text-muted);">${escapeHtml(k.email || '')}</small></td>
                        <td><span style="text-transform:uppercase; font-weight:600;">${escapeHtml(k.plan || 'pro')}</span></td>
                        <td>${(!k.rateLimitPerMinute || Number(k.rateLimitPerMinute) <= 0 || k.plan === 'admin' || k.plan === 'internal') ? '<span style="color:#10b981;font-weight:700;">∞ Unlimited</span>' : `${k.rateLimitPerMinute} req/m`}</td>
                        <td>${k.isAdFree ? '✅ Yes' : '❌ No'}</td>
                        <td>${k.totalRequests || 0}</td>
                        <td>${k.expiresAt ? new Date(k.expiresAt).toLocaleDateString() : 'Never'}</td>
                        <td>
                            <button class="btn-secondary" style="color: #ef4444; padding: 4px 8px; font-size: 11px;" onclick="deleteApiKey('${k._id}')">🗑️ Delete</button>
                        </td>
                    </tr>
                `).join('');
            } else if (keysData.error) {
                keysBody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#ef4444;">${escapeHtml(keysData.error)} <button class="btn-secondary" style="margin-left:8px; padding:2px 8px; font-size:11px;" onclick="loadApiKeysAndUsers()">Retry</button></td></tr>`;
            } else {
                keysBody.innerHTML = '<tr><td colspan="8" style="text-align:center;">No API keys issued yet.</td></tr>';
            }
        }

        if (usersBody) {
            if (usersData.users && usersData.users.length) {
                usersBody.innerHTML = usersData.users.map(u => `
                    <tr>
                        <td><strong>${escapeHtml(u.email || '')}</strong></td>
                        <td>${escapeHtml(u.fullName || '—')} ${u.companyName ? `(${escapeHtml(u.companyName)})` : ''}</td>
                        <td><span style="text-transform:uppercase; font-weight:600;">${escapeHtml(u.plan || 'free')}</span></td>
                        <td>${new Date(u.createdAt || u.created_at || Date.now()).toLocaleDateString()}</td>
                        <td>${escapeHtml(u.role || 'user')}</td>
                    </tr>
                `).join('');
            } else if (usersData.error) {
                usersBody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#ef4444;">${escapeHtml(usersData.error)} <button class="btn-secondary" style="margin-left:8px; padding:2px 8px; font-size:11px;" onclick="loadApiKeysAndUsers()">Retry</button></td></tr>`;
            } else {
                usersBody.innerHTML = '<tr><td colspan="5" style="text-align:center;">No developer accounts registered yet.</td></tr>';
            }
        }
    } catch (err) {
        console.error('Failed to load keys & users:', err);
        if (keysBody) {
            keysBody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#ef4444;">Failed to load API keys: ${escapeHtml(err.message || 'Request timeout')} <button class="btn-secondary" style="margin-left:8px; padding:2px 8px; font-size:11px;" onclick="loadApiKeysAndUsers()">Retry</button></td></tr>`;
        }
        if (usersBody) {
            usersBody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#ef4444;">Failed to load developers: ${escapeHtml(err.message || 'Request timeout')} <button class="btn-secondary" style="margin-left:8px; padding:2px 8px; font-size:11px;" onclick="loadApiKeysAndUsers()">Retry</button></td></tr>`;
        }
    }
}

let currentTxPage = 1;
let currentTxStatus = 'all';
let currentTxSearch = '';

async function loadTransactions(page = 1) {
    currentTxPage = page;
    const body = document.getElementById('tx-management-body');
    if (body) body.innerHTML = '<tr><td colspan="8" style="text-align:center;">Loading transactions...</td></tr>';

    try {
        const statusSelect = document.getElementById('tx-filter-status');
        const searchInput = document.getElementById('tx-search-input');
        if (statusSelect) currentTxStatus = statusSelect.value;
        if (searchInput) currentTxSearch = searchInput.value.trim();

        let url = `/api/admin/transactions?page=${page}&limit=25`;
        if (currentTxStatus && currentTxStatus !== 'all') url += `&status=${encodeURIComponent(currentTxStatus)}`;
        if (currentTxSearch) url += `&search=${encodeURIComponent(currentTxSearch)}`;

        const res = await fetch(url, { headers: { Authorization: `Bearer ${adminToken}` } });
        if (res.status === 401 || res.status === 403) return handleLogout();

        const data = await res.json();
        const summary = data.summary || {};
        if (document.getElementById('tx-summary-volume')) document.getElementById('tx-summary-volume').textContent = `$${(summary.totalVolume || 0).toLocaleString()}`;
        if (document.getElementById('tx-summary-successful')) document.getElementById('tx-summary-successful').textContent = summary.successfulCount || 0;
        if (document.getElementById('tx-summary-pending')) document.getElementById('tx-summary-pending').textContent = summary.pendingCount || 0;
        if (document.getElementById('tx-summary-failed')) document.getElementById('tx-summary-failed').textContent = summary.failedCount || 0;

        if (body) {
            const list = data.transactions || [];
            if (list.length) {
                body.innerHTML = list.map(tx => {
                    const statusColor = tx.status === 'successful' ? '#16a34a' : (tx.status === 'pending' ? '#ea580c' : '#ef4444');
                    const statusBg = tx.status === 'successful' ? 'rgba(22, 163, 74, 0.1)' : (tx.status === 'pending' ? 'rgba(234, 88, 12, 0.1)' : 'rgba(239, 68, 68, 0.1)');
                    const hasKey = Boolean(tx.api_key_issued);
                    return `
                        <tr>
                            <td><span style="font-size:12px; color:var(--text-muted);">${new Date(tx.createdAt || tx.created_at || Date.now()).toLocaleString()}</span></td>
                            <td><code>${escapeHtml(tx.tx_ref || '')}</code></td>
                            <td><strong>${escapeHtml(tx.customer_email || '')}</strong>${tx.customer_name ? `<br><small style="color:var(--text-muted);">${escapeHtml(tx.customer_name)}</small>` : ''}</td>
                            <td><span style="text-transform:uppercase; font-weight:700; font-size:11px; padding:2px 6px; border-radius:4px; background:var(--bg-canvas); border:1px solid var(--border-subtle);">${escapeHtml(tx.plan || 'starter')}</span></td>
                            <td><strong>$${tx.amount} ${escapeHtml(tx.currency || 'USD')}</strong><br><small style="color:var(--text-muted);">${escapeHtml(tx.gateway || 'direct')}</small></td>
                            <td><span style="color:${statusColor}; background:${statusBg}; padding:3px 8px; border-radius:12px; font-weight:700; font-size:11px; text-transform:uppercase;">${escapeHtml(tx.status || 'pending')}</span></td>
                            <td>${hasKey ? `<code style="font-size:10px;">${escapeHtml(tx.api_key_issued.slice(0, 14))}...</code>` : '<span style="color:var(--text-muted); font-size:11px;">None</span>'}</td>
                            <td>
                                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                                    ${tx.status !== 'successful' ? `<button class="btn-primary" style="padding:3px 8px; font-size:11px;" onclick="updateTxStatus('${tx._id}', 'successful')">Approve</button>` : ''}
                                    ${!hasKey ? `<button class="btn-secondary" style="padding:3px 8px; font-size:11px;" onclick="issueTxKey('${tx._id}')">Issue Key</button>` : ''}
                                    ${tx.status !== 'cancelled' ? `<button class="btn-secondary" style="padding:3px 8px; font-size:11px; color:#ef4444;" onclick="updateTxStatus('${tx._id}', 'cancelled')">Cancel</button>` : ''}
                                </div>
                            </td>
                        </tr>
                    `;
                }).join('');
            } else {
                body.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px;">No transactions found matching criteria.</td></tr>';
            }
        }
    } catch (err) {
        if (body) body.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#ef4444;">Error loading transactions: ${escapeHtml(err.message)} <button class="btn-secondary" onclick="loadTransactions()">Retry</button></td></tr>`;
    }
}

async function updateTxStatus(id, newStatus) {
    if (!confirm(`Are you sure you want to change transaction status to "${newStatus}"?`)) return;
    try {
        const res = await fetch(`/api/admin/transactions/${id}/status`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ status: newStatus })
        });
        const data = await res.json();
        if (res.ok) {
            alert(data.message || 'Transaction updated.');
            loadTransactions(currentTxPage);
            loadDashboardData();
        } else {
            alert(data.error || 'Failed to update transaction.');
        }
    } catch (err) {
        alert('Network error while updating transaction.');
    }
}

async function issueTxKey(id) {
    if (!confirm('Generate and bind a new API key for this transaction?')) return;
    try {
        const res = await fetch(`/api/admin/transactions/${id}/issue-key`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        const data = await res.json();
        if (res.ok) {
            alert(`Key Generated Successfully:\n${data.key}\n\n(Key bound to customer account)`);
            loadTransactions(currentTxPage);
            loadApiKeysAndUsers();
        } else {
            alert(data.error || 'Failed to issue key.');
        }
    } catch (err) {
        alert('Network error while issuing key.');
    }
}

async function deleteApiKey(id) {
    if (!confirm('Are you sure you want to permanently delete this API key?')) return;
    try {
        const res = await fetch(`/api/admin/keys/${id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
            alert(data.message || 'API key deleted successfully.');
            loadApiKeysAndUsers();
        } else {
            alert(data.error || 'Failed to delete API key.');
        }
    } catch (err) {
        alert('Failed to delete API key.');
    }
}
window.deleteApiKey = deleteApiKey;
window.revokeKey = deleteApiKey;

function toggleIssueKeyPanel(show) {
    const panel = document.getElementById('admin-issue-key-panel');
    if (!panel) return;
    if (typeof show === 'boolean') {
        panel.style.display = show ? 'block' : 'none';
    } else {
        panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
    }
    if (panel.style.display === 'block') {
        panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        const emailInput = document.getElementById('admin-key-email');
        if (emailInput) emailInput.focus();
    }
}

async function submitAdminIssueKey(event) {
    event.preventDefault();
    const email = document.getElementById('admin-key-email').value.trim();
    const name = document.getElementById('admin-key-name').value.trim();
    const plan = document.getElementById('admin-key-plan').value;
    const daysValid = parseInt(document.getElementById('admin-key-days').value, 10) || 0;
    const errorEl = document.getElementById('admin-issue-key-error');
    const submitBtn = document.getElementById('btn-admin-submit-key');

    if (errorEl) errorEl.style.display = 'none';
    setButtonLoading(submitBtn, true, 'Generating Key…');

    try {
        const payload = {
            email,
            plan,
            name: name || `${plan.toUpperCase()} Enterprise Partner`,
            daysValid
        };

        const res = await fetch('/api/admin/keys', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${adminToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        const data = await res.json();

        if (res.ok && data.rawKey) {
            // Reveal secret raw key in prominent info box (no modal, no prompt!)
            const revealBox = document.getElementById('admin-new-key-reveal-box');
            const rawInput = document.getElementById('admin-reveal-raw-key-input');
            const copyLabel = document.getElementById('admin-copy-btn-label');
            const copyFeedback = document.getElementById('admin-copy-feedback-text');

            if (rawInput) rawInput.value = data.rawKey;
            if (copyLabel) copyLabel.textContent = 'Copy Key';
            if (copyFeedback) copyFeedback.style.display = 'none';

            if (revealBox) {
                revealBox.style.display = 'block';
                revealBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }

            toggleIssueKeyPanel(false);
            document.getElementById('admin-issue-key-form').reset();
            loadApiKeysAndUsers();
        } else {
            if (errorEl) {
                errorEl.textContent = data.error || 'Failed to issue API key.';
                errorEl.style.display = 'block';
            }
        }
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = 'Connection error issuing API key.';
            errorEl.style.display = 'block';
        }
    } finally {
        setButtonLoading(submitBtn, false);
    }
}

function copyAdminRevealedKey() {
    const input = document.getElementById('admin-reveal-raw-key-input');
    if (!input || !input.value) return;
    navigator.clipboard.writeText(input.value).then(() => {
        const label = document.getElementById('admin-copy-btn-label');
        if (label) label.textContent = 'Copied! ✅';
        const feedback = document.getElementById('admin-copy-feedback-text');
        if (feedback) feedback.style.display = 'inline-block';
        setTimeout(() => {
            if (label) label.textContent = 'Copy Key';
        }, 3500);
    }).catch(() => {
        input.select();
        document.execCommand('copy');
        const feedback = document.getElementById('admin-copy-feedback-text');
        if (feedback) feedback.style.display = 'inline-block';
    });
}

function dismissAdminKeyRevealBox() {
    const box = document.getElementById('admin-new-key-reveal-box');
    const input = document.getElementById('admin-reveal-raw-key-input');
    if (box) box.style.display = 'none';
    if (input) input.value = '';
}

function openIssueKeyModal() {
    toggleIssueKeyPanel(true);
}

async function saveAuthAndEmailSettings(btnEl) {
    const authSettings = {
        googleClientId: document.getElementById('setting-google-client-id').value.trim(),
        requireEmailVerification: document.getElementById('setting-require-verification').checked
    };

    const smtpUserVal = document.getElementById('setting-smtp-user').value.trim();
    const smtpFromInput = document.getElementById('setting-smtp-from').value.trim();
    const smtpSettings = {
        enabled: document.getElementById('setting-smtp-enabled').checked,
        host: document.getElementById('setting-smtp-host').value.trim(),
        port: parseInt(document.getElementById('setting-smtp-port').value) || 587,
        user: smtpUserVal,
        fromEmail: smtpFromInput || (smtpUserVal.includes('@') ? `Norra AI <${smtpUserVal}>` : '')
    };
    // Only send password when the field was edited — empty would wipe stored app password
    const passVal = document.getElementById('setting-smtp-pass').value;
    if (passVal && passVal.trim()) smtpSettings.pass = passVal.replace(/\s+/g, '');

    const activeBtn = setButtonLoading(btnEl, true, 'Saving Auth & Email…');
    try {
        const res = await fetch('/api/admin/settings', {
            method: 'PUT',
            headers: {
                Authorization: `Bearer ${adminToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ authSettings, smtpSettings })
        });
        const data = await res.json();
        if (res.ok) {
            alert('Authentication & Email settings saved successfully!');
        } else {
            alert(data.error || 'Failed to save settings.');
        }
    } catch (err) {
        alert('Connection error saving settings.');
    } finally {
        setButtonLoading(activeBtn, false);
    }
}

async function sendTestSmtpEmail() {
    const resEl = document.getElementById('test-smtp-result');
    const btn = document.getElementById('btn-test-smtp');
    const testToInput = document.getElementById('setting-smtp-test-to')?.value?.trim() || '';
    const smtpUserInput = document.getElementById('setting-smtp-user')?.value?.trim() || '';
    const toEmail = testToInput || (smtpUserInput.includes('@') ? smtpUserInput : '');
    if (resEl) resEl.innerHTML = '<span style="color:var(--text-muted);">Dispatching test email...</span>';
    setButtonLoading(btn, true, 'Sending Test Email…');

    try {
        const res = await fetch('/api/admin/test-smtp', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${adminToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(toEmail ? { toEmail } : {})
        });
        const data = await res.json();
        if (res.ok && data.success) {
            if (resEl) resEl.innerHTML = `<span style="color:#10b981; font-weight:600;">✅ ${escapeHtml(data.message || 'Test email dispatched successfully!')}</span>`;
        } else {
            if (resEl) resEl.innerHTML = `<span style="color:#ef4444; font-weight:600;">❌ ${escapeHtml(data.error || 'Failed to send test email')}</span>`;
        }
    } catch (err) {
        if (resEl) resEl.innerHTML = `<span style="color:#ef4444;">Network error: ${escapeHtml(err.message)}</span>`;
    } finally {
        setButtonLoading(btn, false);
    }
}

function toggleTheme() {
    if (typeof window.toggleTheme === 'function') {
        window.toggleTheme();
    }
}

// Initial boot
document.addEventListener('DOMContentLoaded', () => {
    const savedTheme = localStorage.getItem('norra_theme') || 'dark';
    if (savedTheme === 'light') {
        document.body.classList.remove('theme-dark');
        document.body.setAttribute('data-theme', 'light');
    }
    checkAuth();
});
