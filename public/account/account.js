// account.js - Customer Account & Developer Portal with Google Sign-In and Email Confirmation

let userToken = localStorage.getItem('norra_user_token') || localStorage.getItem('norra_admin_token') || localStorage.getItem('admin_token') || '';
let currentUser = null;
let currentKey = null;
let isRegisterMode = false;
let authConfig = { googleClientId: '', googleAuthEnabled: false };

// Currency conversion rate estimates relative to 1 USD
const CURRENCY_RATES = {
    USD: { symbol: '$', rate: 1 },
    NGN: { symbol: '₦', rate: 1600 },
    GHS: { symbol: 'GH₵', rate: 15.5 },
    KES: { symbol: 'KSh', rate: 130 },
    ZAR: { symbol: 'R', rate: 18.2 },
    EUR: { symbol: '€', rate: 0.92 },
    GBP: { symbol: '£', rate: 0.77 }
};

function setButtonLoading(btn, isLoading, loadingText = 'Saving…') {
    if (!btn) return null;
    if (isLoading) {
        if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.classList.add('is-loading');
        btn.setAttribute('aria-busy', 'true');
        btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${String(loadingText).replace(/[<>&]/g, '')}</span>`;
    } else {
        btn.disabled = false;
        btn.classList.remove('is-loading');
        btn.removeAttribute('aria-busy');
        if (btn.dataset.origHtml !== undefined) {
            btn.innerHTML = btn.dataset.origHtml;
            delete btn.dataset.origHtml;
        }
    }
    return btn;
}

function detectUserCurrency() {
    const locale = navigator.language || 'en-US';
    if (locale.includes('NG')) return 'NGN';
    if (locale.includes('GH')) return 'GHS';
    if (locale.includes('KE')) return 'KES';
    if (locale.includes('ZA')) return 'ZAR';
    if (locale.includes('GB')) return 'GBP';
    if (locale.includes('DE') || locale.includes('FR') || locale.includes('ES') || locale.includes('IT')) return 'EUR';
    return 'USD';
}

function toggleAuthMode() {
    isRegisterMode = !isRegisterMode;
    const title = document.getElementById('auth-title');
    const nameGroup = document.getElementById('name-group');
    const submitBtn = document.getElementById('auth-submit-btn');
    const switchPrompt = document.getElementById('auth-switch-prompt');
    const switchLink = document.getElementById('auth-switch-link');
    const errorEl = document.getElementById('auth-error');
    const googleBtnText = document.getElementById('google-btn-text');

    errorEl.style.display = 'none';

    if (isRegisterMode) {
        title.textContent = 'Create Developer Account';
        nameGroup.style.display = 'block';
        submitBtn.textContent = 'Register & Get API Key';
        switchPrompt.textContent = 'Already have an account?';
        switchLink.textContent = 'Sign In';
        if (googleBtnText) googleBtnText.textContent = 'Sign up with Google';
    } else {
        title.textContent = 'Sign In to Developer Portal';
        nameGroup.style.display = 'none';
        submitBtn.textContent = 'Sign In';
        switchPrompt.textContent = "Don't have an account?";
        switchLink.textContent = 'Create Free Account';
        if (googleBtnText) googleBtnText.textContent = 'Continue with Google';
    }
}

function togglePasswordVisibility(inputId, btnEl) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const isPw = input.type === 'password';
    input.type = isPw ? 'text' : 'password';
    if (btnEl) btnEl.textContent = isPw ? '🙈' : '👁️';
}
window.togglePasswordVisibility = togglePasswordVisibility;

async function handleAuthSubmit(event) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    const emailInput = document.getElementById('auth-email');
    const passwordInput = document.getElementById('auth-password');
    const nameInput = document.getElementById('auth-name');

    const email = (emailInput?.value || '').trim();
    const password = passwordInput?.value || '';
    const fullName = (nameInput?.value || '').trim();
    const errorEl = document.getElementById('auth-error');

    if (errorEl) errorEl.style.display = 'none';
    const endpoint = isRegisterMode ? '/api/account/register' : '/api/account/login';
    const payload = isRegisterMode ? { email, password, fullName } : { email, password };

    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (res.ok && data.token) {
            if (data.isAdmin || data.redirectUrl === '/admin' || data.user?.role === 'admin') {
                localStorage.setItem('norra_admin_token', data.token);
                localStorage.setItem('admin_token', data.token);
                localStorage.setItem('norra_user_token', data.token);
                window.location.assign(data.redirectUrl || '/admin');
                return;
            }
            userToken = data.token;
            localStorage.setItem('norra_user_token', userToken);
            if (isRegisterMode && data.requiresEmailVerification) {
                alert('Account registered! We sent a confirmation link to your email. Please verify your address.');
            }
            loadPortalData();
        } else {
            if (errorEl) {
                errorEl.textContent = data.error || 'Authentication failed.';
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

// Google Sign-In Setup & Callback
async function initGoogleAuth() {
    try {
        const res = await fetch('/api/account/auth-config');
        authConfig = await res.json();

        if (authConfig.googleAuthEnabled && authConfig.googleClientId) {
            const checkGoogleReady = setInterval(() => {
                if (window.google && window.google.accounts && window.google.accounts.id) {
                    clearInterval(checkGoogleReady);
                    try {
                        const isMobileDevice = /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '');
                        google.accounts.id.initialize({
                            client_id: authConfig.googleClientId,
                            callback: handleGoogleCredentialResponse,
                            auto_select: false,
                            ux_mode: isMobileDevice ? 'redirect' : 'popup',
                            login_uri: isMobileDevice ? `${window.location.origin}/api/account/google/callback` : undefined
                        });

                        const btnContainer = document.getElementById('google-signin-btn');
                        if (btnContainer) {
                            google.accounts.id.renderButton(btnContainer, {
                                theme: 'filled_black',
                                size: 'large',
                                width: '320',
                                text: 'continue_with',
                                shape: 'rectangular'
                            });
                            // Hide the fallback button if the official Google button rendered
                            const fallbackBtn = document.getElementById('google-fallback-btn');
                            if (fallbackBtn) fallbackBtn.style.display = 'none';
                        }
                    } catch (e) {
                        console.warn('Google button render warning:', e);
                    }
                }
            }, 100);

            setTimeout(() => clearInterval(checkGoogleReady), 6000);
        }
    } catch (err) {
        console.warn('Google auth config lookup failed:', err);
    }
}

function triggerGoogleSignIn() {
    if (!authConfig.googleAuthEnabled || !authConfig.googleClientId) {
        const errorEl = document.getElementById('auth-error');
        if (errorEl) {
            errorEl.style.color = '#38bdf8';
            errorEl.textContent = 'Google Sign-In is ready for client activation in Admin Console. You can sign in or register with your email below:';
            errorEl.style.display = 'block';
        }
        const emailInput = document.getElementById('auth-email');
        if (emailInput) emailInput.focus();
        return;
    }

    // On mobile devices or browsers that restrict popups, direct standard OAuth redirect avoids white popup screens
    const isMobile = /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '');
    if (isMobile) {
        window.location.assign('/api/account/google/login');
        return;
    }

    if (window.google && window.google.accounts && window.google.accounts.id) {
        try {
            google.accounts.id.prompt((notification) => {
                if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
                    window.location.assign('/api/account/google/login');
                }
            });
        } catch (_) {
            window.location.assign('/api/account/google/login');
        }
    } else {
        window.location.assign('/api/account/google/login');
    }
}

async function handleGoogleCredentialResponse(response) {
    if (!response || !response.credential) return;
    const errorEl = document.getElementById('auth-error');
    if (errorEl) errorEl.style.display = 'none';

    try {
        const res = await fetch('/api/account/google', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential: response.credential })
        });
        const data = await res.json();
        if (res.ok && data.token) {
            userToken = data.token;
            localStorage.setItem('norra_user_token', userToken);

            if (data.isAdmin || data.redirectUrl === '/admin' || data.user?.role === 'admin') {
                localStorage.setItem('norra_admin_token', userToken);
                localStorage.setItem('admin_token', userToken);
                window.location.assign(data.redirectUrl || '/admin');
                return;
            }

            loadPortalData();
        } else {
            if (errorEl) {
                errorEl.textContent = data.error || 'Google Sign-In failed.';
                errorEl.style.display = 'block';
            }
        }
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = 'Failed to connect to Google Auth endpoint: ' + (err.message || 'Network error');
            errorEl.style.display = 'block';
        }
    }
}
window.handleGoogleCredentialResponse = handleGoogleCredentialResponse;

// Email Verification Flow
async function verifyEmailToken(token) {
    try {
        const res = await fetch('/api/account/verify-email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token })
        });
        const data = await res.json();

        // Clean query param from URL without reload
        const newUrl = window.location.pathname;
        window.history.replaceState({}, document.title, newUrl);

        if (res.ok) {
            alert('🎉 ' + (data.message || 'Email verified successfully! Full access unlocked.'));
            if (currentUser) {
                currentUser.isEmailVerified = true;
                updateEmailBanner();
            }
        } else {
            alert('⚠️ ' + (data.error || 'Verification token is invalid or expired.'));
        }
    } catch (err) {
        console.error('Email verification error:', err);
    }
}

async function resendVerificationEmail() {
    const btn = document.getElementById('resend-verification-btn');
    if (btn) btn.disabled = true;

    try {
        const res = await fetch('/api/account/resend-verification', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${userToken}`
            },
            body: JSON.stringify({ email: currentUser?.email })
        });
        const data = await res.json();
        if (res.ok) {
            alert('✉️ ' + (data.message || 'Confirmation link sent to your email!'));
            if (btn) btn.textContent = 'Sent! Check Inbox';
        } else {
            alert('⚠️ ' + (data.error || 'Failed to resend confirmation email.'));
            if (btn) btn.disabled = false;
        }
    } catch (err) {
        alert('Connection error resending verification email.');
        if (btn) btn.disabled = false;
    }
}

function updateEmailBanner() {
    const banner = document.getElementById('email-verification-banner');
    const verifiedAlert = document.getElementById('email-verified-alert');
    const emailSpan = document.getElementById('user-unverified-email');

    if (!currentUser) return;

    if (!currentUser.isEmailVerified) {
        if (banner) {
            banner.style.display = 'flex';
            if (emailSpan) emailSpan.textContent = currentUser.email;
        }
        if (verifiedAlert) verifiedAlert.style.display = 'none';
    } else {
        if (banner) banner.style.display = 'none';
        if (verifiedAlert) verifiedAlert.style.display = 'flex';
        // Auto-hide the verified badge after 6 seconds
        setTimeout(() => {
            if (verifiedAlert) verifiedAlert.style.display = 'none';
        }, 6000);
    }
}

function handleUserLogout() {
    userToken = '';
    localStorage.removeItem('norra_user_token');
    localStorage.removeItem('norra_admin_token');
    localStorage.removeItem('admin_token');
    document.getElementById('portal-view').style.display = 'none';
    document.getElementById('auth-view').style.display = 'block';
}

function switchPortalTab(tabName) {
    document.querySelectorAll('.portal-tab-btn').forEach(btn => btn.classList.remove('active'));
    document.querySelectorAll('.portal-tab-content').forEach(el => el.style.display = 'none');

    const targetTab = document.getElementById(`portal-tab-${tabName}`);
    if (targetTab) targetTab.style.display = 'block';

    const activeBtn = Array.from(document.querySelectorAll('.portal-tab-btn'))
        .find(b => b.dataset?.portalTab === tabName || b.getAttribute('onclick')?.includes(`'${tabName}'`));
    if (activeBtn) activeBtn.classList.add('active');

    if (tabName === 'profile') populateProfileTab();
    if (tabName === 'upgrade') loadUpgradePlans();
    if (tabName === 'webhooks') syncAccountTierUi();
    if (tabName === 'whitelabel') { syncAccountTierUi(); loadWhitelabelSnippets(); }
    if (tabName === 'invoices') loadInvoices();
    if (tabName === 'sdks') { syncAccountTierUi(); updateSdkCodeSnippet(); }
}

function populateProfileTab() {
    if (!currentUser) return;
    const nameEl = document.getElementById('profile-display-name');
    const usernameEl = document.getElementById('profile-display-username');
    const sinceEl = document.getElementById('profile-member-since');
    const badgeEl = document.getElementById('profile-verification-badge');
    const avatarImg = document.getElementById('profile-avatar-img');

    if (nameEl) nameEl.textContent = currentUser.fullName || currentUser.username || 'Developer';
    if (usernameEl) usernameEl.textContent = `@${currentUser.username || 'user'}`;
    if (sinceEl) {
        const dateStr = currentUser.createdAt ? new Date(currentUser.createdAt).toLocaleDateString() : '';
        sinceEl.textContent = dateStr ? `Member since ${dateStr}` : 'Active Member';
    }
    if (avatarImg && currentUser.avatarUrl) {
        avatarImg.src = currentUser.avatarUrl;
    }
    if (badgeEl) {
        if (currentUser.isEmailVerified) {
            badgeEl.textContent = '✅ Verified Account';
            badgeEl.style.background = 'rgba(16, 185, 129, 0.15)';
            badgeEl.style.color = '#34d399';
        } else {
            badgeEl.textContent = '⚠️ Unverified Email';
            badgeEl.style.background = 'rgba(234, 179, 8, 0.15)';
            badgeEl.style.color = '#fde047';
        }
    }

    const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.value = val || '';
    };

    setVal('profile-fullname', currentUser.fullName);
    setVal('profile-username', currentUser.username);
    setVal('profile-email', currentUser.email);
    setVal('profile-company', currentUser.companyName);
    setVal('profile-phone', currentUser.phone);
    setVal('profile-website', currentUser.website);
    setVal('profile-location', currentUser.location);
    setVal('profile-bio', currentUser.bio);

    const groupCurrentPassword = document.getElementById('group-current-password');
    if (groupCurrentPassword) {
        if (currentUser.authProvider === 'google' && !currentUser.hasPassword) {
            groupCurrentPassword.style.display = 'none';
        } else {
            groupCurrentPassword.style.display = 'block';
        }
    }
}

async function saveProfileChanges(event) {
    event.preventDefault();
    const successAlert = document.getElementById('profile-success-alert');
    const errorAlert = document.getElementById('profile-error-alert');
    const btn = document.getElementById('btn-save-profile');

    if (successAlert) successAlert.style.display = 'none';
    if (errorAlert) errorAlert.style.display = 'none';
    setButtonLoading(btn, true, 'Saving Changes…');

    const payload = {
        fullName: document.getElementById('profile-fullname').value.trim(),
        username: document.getElementById('profile-username').value.trim(),
        companyName: document.getElementById('profile-company').value.trim(),
        phone: document.getElementById('profile-phone').value.trim(),
        website: document.getElementById('profile-website').value.trim(),
        location: document.getElementById('profile-location').value.trim(),
        bio: document.getElementById('profile-bio').value.trim()
    };

    try {
        const res = await fetch('/api/account/profile', {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${userToken}`
            },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (res.ok && data.user) {
            currentUser = { ...currentUser, ...data.user };
            populateProfileTab();
            if (successAlert) {
                successAlert.textContent = '✅ Profile updated successfully!';
                successAlert.style.display = 'block';
                setTimeout(() => { successAlert.style.display = 'none'; }, 4000);
            }
        } else {
            if (errorAlert) {
                errorAlert.textContent = data.error || 'Failed to update profile.';
                errorAlert.style.display = 'block';
            }
        }
    } catch (err) {
        if (errorAlert) {
            errorAlert.textContent = 'Connection error saving profile.';
            errorAlert.style.display = 'block';
        }
    } finally {
        setButtonLoading(btn, false);
    }
}

async function uploadProfileAvatar(input) {
    if (!input.files || !input.files[0]) return;
    const file = input.files[0];
    const formData = new FormData();
    formData.append('avatar', file);

    const errorAlert = document.getElementById('profile-error-alert');
    const successAlert = document.getElementById('profile-success-alert');
    if (errorAlert) errorAlert.style.display = 'none';

    try {
        const res = await fetch('/api/account/avatar', {
            method: 'POST',
            headers: { Authorization: `Bearer ${userToken}` },
            body: formData
        });
        const data = await res.json();
        if (res.ok && data.avatarUrl) {
            currentUser.avatarUrl = data.avatarUrl;
            const img = document.getElementById('profile-avatar-img');
            if (img) img.src = data.avatarUrl;
            if (successAlert) {
                successAlert.textContent = '✅ Avatar photo uploaded successfully!';
                successAlert.style.display = 'block';
                setTimeout(() => { successAlert.style.display = 'none'; }, 4000);
            }
        } else {
            if (errorAlert) {
                errorAlert.textContent = data.error || 'Failed to upload avatar.';
                errorAlert.style.display = 'block';
            }
        }
    } catch (err) {
        if (errorAlert) {
            errorAlert.textContent = 'Connection error uploading avatar.';
            errorAlert.style.display = 'block';
        }
    }
}

async function changeAccountPassword(event) {
    event.preventDefault();
    const successAlert = document.getElementById('password-success-alert');
    const errorAlert = document.getElementById('password-error-alert');
    const btn = document.getElementById('btn-change-password');
    const currentPassword = document.getElementById('input-current-password').value;
    const newPassword = document.getElementById('input-new-password').value;
    const confirmPassword = document.getElementById('input-confirm-password').value;

    if (successAlert) successAlert.style.display = 'none';
    if (errorAlert) errorAlert.style.display = 'none';

    if (newPassword !== confirmPassword) {
        if (errorAlert) {
            errorAlert.textContent = 'New passwords do not match.';
            errorAlert.style.display = 'block';
        }
        return;
    }
    if (newPassword.length < 6) {
        if (errorAlert) {
            errorAlert.textContent = 'Password must be at least 6 characters.';
            errorAlert.style.display = 'block';
        }
        return;
    }

    setButtonLoading(btn, true, 'Updating Password…');

    try {
        const res = await fetch('/api/account/change-password', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${userToken}`
            },
            body: JSON.stringify({ currentPassword, newPassword })
        });
        const data = await res.json();
        if (res.ok) {
            if (successAlert) {
                successAlert.textContent = '✅ ' + (data.message || 'Password updated successfully!');
                successAlert.style.display = 'block';
                setTimeout(() => { successAlert.style.display = 'none'; }, 5000);
            }
            document.getElementById('password-change-form').reset();
            if (currentUser) currentUser.hasPassword = true;
            const groupCurrentPassword = document.getElementById('group-current-password');
            if (groupCurrentPassword) groupCurrentPassword.style.display = 'block';
        } else {
            if (errorAlert) {
                errorAlert.textContent = data.error || 'Failed to update password.';
                errorAlert.style.display = 'block';
            }
        }
    } catch (err) {
        if (errorAlert) {
            errorAlert.textContent = 'Connection error changing password.';
            errorAlert.style.display = 'block';
        }
    } finally {
        setButtonLoading(btn, false);
    }
}

async function loadPortalData() {
    try {
        const meRes = await fetch('/api/account/me', {
            headers: { Authorization: `Bearer ${userToken}` }
        });
        if (!meRes.ok) return handleUserLogout();

        const meData = await meRes.json();
        currentUser = meData.user;

        // Unified account routing: if user is admin, sync admin tokens and route to /admin unless developer view is explicitly requested
        if (currentUser.role === 'admin') {
            localStorage.setItem('norra_admin_token', userToken);
            localStorage.setItem('admin_token', userToken);
            const adminBanner = document.getElementById('admin-shortcut-banner');
            if (adminBanner) adminBanner.style.display = 'flex';

            const urlParams = new URLSearchParams(window.location.search);
            if (!urlParams.get('view')) {
                window.location.assign('/admin');
                return;
            }
        }

        document.getElementById('auth-view').style.display = 'none';
        document.getElementById('portal-view').style.display = 'block';
        const planUpper = (currentUser.plan || 'free').toUpperCase();
        document.getElementById('badge-user-plan').textContent = `${planUpper} PLAN`;

        updateEmailBanner();
        populateProfileTab();
        switchPortalTab('profile');
        await loadKeys();
    } catch (err) {
        handleUserLogout();
    }
}

async function loadKeys() {
    try {
        const res = await fetch('/api/account/keys', {
            headers: { Authorization: `Bearer ${userToken}` }
        });
        const data = await res.json();
        const activeKeyCard = document.getElementById('active-key-card');
        const btnGenerate = document.getElementById('btn-generate-api-key');
        const btnRevoke = document.getElementById('btn-revoke-api-key');

        if (currentUser) {
            const emailEl = document.getElementById('tier-locked-email');
            if (emailEl) emailEl.textContent = currentUser.email || 'developer';
        }

        if (data.keys && data.keys.length) {
            currentKey = data.keys[0];
            const displayKeyEl = document.getElementById('display-api-key');
            if (displayKeyEl) displayKeyEl.textContent = currentKey.keyMasked || currentKey.key;

            const statRate = document.getElementById('stat-rate-limit');
            if (statRate) statRate.textContent = `${currentKey.rateLimitPerMinute} req/min`;

            const statAd = document.getElementById('stat-ad-free');
            if (statAd) statAd.textContent = currentKey.isAdFree ? '100% Ad-Free' : 'Ad-Supported';

            const statCalls = document.getElementById('stat-total-calls');
            if (statCalls) statCalls.textContent = currentKey.totalRequests || 0;

            const statScope = document.getElementById('stat-league-scope');
            if (statScope) {
                const plan = (currentKey.plan || currentUser?.plan || 'free').toLowerCase();
                statScope.textContent = (plan === 'whitelabel' || plan === 'enterprise') ? 'All 100+ World Leagues · Webhooks · Whitelabel Embeds' :
                                       (plan === 'pro' ? 'All 100+ World Leagues · H2H · AI Predictions · ML Feed' :
                                       (plan === 'starter' ? 'All 100+ World Leagues · Play-by-Play · Booking Hook' : '3 Free Leagues (eng.1, esp.1, nga.1) · Summary & Standings'));
            }

            if (activeKeyCard) activeKeyCard.style.display = 'block';
            if (btnRevoke) btnRevoke.style.display = 'inline-flex';
            if (btnGenerate) btnGenerate.innerHTML = '<svg class="ph-icon" width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M240,56v48a8,8,0,0,1-8,8H184a8,8,0,0,1,0-16H211.4L184.81,71.64l-.25-.24a80,80,0,1,0-1.67,114.78,8,8,0,0,1,11,11.63A95.44,95.44,0,0,1,128,224h-1.32A96,96,0,1,1,195.75,60L224,85.8V56a8,8,0,1,1,16,0Z"/></svg> Regenerate Key';
        } else {
            currentKey = null;
            if (activeKeyCard) activeKeyCard.style.display = 'none';
            if (btnRevoke) btnRevoke.style.display = 'none';
            if (btnGenerate) btnGenerate.textContent = '🔑 Generate API Key';
        }
        syncAccountTierUi();
        updateSdkCodeSnippet();
    } catch (err) {
        console.error('Failed to load keys:', err);
    }
}

async function generateApiKeyForUser(triggerBtn = null) {
    const btn = triggerBtn || document.getElementById('btn-generate-api-key');
    setButtonLoading(btn, true, 'Generating Key…');

    try {
        const res = await fetch('/api/account/keys/generate', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${userToken}`
            }
        });
        const data = await res.json();
        if (res.ok && data.rawKey) {
            const revealBox = document.getElementById('new-key-reveal-box');
            const rawInput = document.getElementById('reveal-raw-key-input');
            const copyLabel = document.getElementById('copy-btn-label');
            const copyFeedback = document.getElementById('copy-feedback-text');

            if (rawInput) rawInput.value = data.rawKey;
            if (copyLabel) copyLabel.textContent = 'Copy Key';
            if (copyFeedback) copyFeedback.style.display = 'none';
            if (revealBox) {
                revealBox.style.display = 'block';
                revealBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }

            await loadKeys();
        } else {
            alert(data.error || 'Failed to generate API key.');
        }
    } catch (err) {
        alert('Connection error generating API key.');
    } finally {
        setButtonLoading(btn, false);
    }
}

function copyRevealedApiKey() {
    const input = document.getElementById('reveal-raw-key-input');
    if (!input || !input.value) return;
    navigator.clipboard.writeText(input.value).then(() => {
        const label = document.getElementById('copy-btn-label');
        if (label) label.textContent = 'Copied! ✅';
        const feedback = document.getElementById('copy-feedback-text');
        if (feedback) feedback.style.display = 'inline-block';
        setTimeout(() => {
            if (label) label.textContent = 'Copy Key';
        }, 3500);
    }).catch(() => {
        input.select();
        document.execCommand('copy');
        const feedback = document.getElementById('copy-feedback-text');
        if (feedback) feedback.style.display = 'inline-block';
    });
}

function dismissKeyRevealBox() {
    const box = document.getElementById('new-key-reveal-box');
    const input = document.getElementById('reveal-raw-key-input');
    if (box) box.style.display = 'none';
    if (input) input.value = '';
}

async function revokeApiKeyForUser() {
    if (!confirm('Are you sure you want to revoke your API key? All applications using this key will immediately receive 401 Unauthorized.')) return;
    const btn = document.getElementById('btn-revoke-api-key');
    setButtonLoading(btn, true, 'Revoking Key…');
    try {
        const res = await fetch('/api/account/keys/revoke', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${userToken}`
            },
            body: JSON.stringify({ keyId: currentKey?._id })
        });
        const data = await res.json();
        if (res.ok) {
            dismissKeyRevealBox();
            currentKey = null;
            await loadKeys();
            alert('API key revoked successfully.');
        } else {
            alert(data.error || 'Failed to revoke API key.');
        }
    } catch (err) {
        alert('Connection error revoking API key.');
    } finally {
        setButtonLoading(btn, false);
    }
}

function copyApiKey() {
    if (!currentKey) return;
    const keyToCopy = currentKey.rawKey || currentKey.key;
    navigator.clipboard.writeText(keyToCopy).then(() => {
        alert('API Key copied to clipboard!');
    });
}

async function regenerateApiKey() {
    return generateApiKeyForUser(document.getElementById('btn-regenerate-api-key'));
}

async function loadUpgradePlans() {
    const grid = document.getElementById('upgrade-plans-grid');
    grid.innerHTML = '<div style="color:var(--text-muted);">Loading plans...</div>';

    try {
        const res = await fetch('/api/plans');
        const data = await res.json();
        const userCurr = detectUserCurrency();
        const currInfo = CURRENCY_RATES[userCurr] || CURRENCY_RATES.USD;

        grid.innerHTML = (data.plans || []).map(plan => {
            const isCurrent = currentUser && currentUser.plan === plan.id;
            const approxLocal = Math.round(plan.priceUsd * currInfo.rate);

            return `
                <div class="plan-card" style="${isCurrent ? 'border-color: var(--color-primary); box-shadow: 0 0 12px var(--color-primary-subtle);' : ''}">
                    <div>
                        <div style="display: flex; justify-content: space-between; align-items: baseline;">
                            <h4 style="margin: 0; font-size: 16px;">${escapeHtml(plan.name)}</h4>
                            ${isCurrent ? '<span style="font-size: 11px; color: var(--color-primary); font-weight: 700;">CURRENT</span>' : ''}
                        </div>
                        <div style="font-size: 26px; font-weight: 800; margin: 12px 0 4px;">
                            $${plan.priceUsd} <span style="font-size: 13px; font-weight: 400; color: var(--text-muted);">/ month</span>
                        </div>
                        ${userCurr !== 'USD' && plan.priceUsd > 0 ? `
                            <div style="font-size: 12px; color: var(--text-muted); margin-bottom: 12px;">
                                ≈ ${currInfo.symbol}${approxLocal.toLocaleString()} ${userCurr} / mo
                            </div>
                        ` : ''}
                        <ul style="padding-left: 18px; font-size: 13px; color: var(--text-muted); margin: 16px 0;">
                            ${(plan.features || []).map(f => `<li style="margin-bottom: 6px;">${escapeHtml(f)}</li>`).join('')}
                        </ul>
                    </div>
                    ${!isCurrent && plan.priceUsd > 0 ? `
                        <div style="display: flex; gap: 8px; margin-top: 15px;">
                            ${data.gateways?.flutterwave ? `
                                <button onclick="checkoutFlutterwave('${plan.id}')" class="btn-primary" style="flex: 1; padding: 8px 10px; font-size: 12px;">Pay Flutterwave</button>
                            ` : ''}
                            ${data.gateways?.paypal ? `
                                <button onclick="checkoutPayPal('${plan.id}')" class="btn-secondary" style="flex: 1; padding: 8px 10px; font-size: 12px;">PayPal</button>
                            ` : ''}
                        </div>
                    ` : (isCurrent ? '<button class="btn-secondary" style="width: 100%; margin-top: 15px;" disabled>Active Plan</button>' : '')}
                </div>
            `;
        }).join('');
    } catch (err) {
        grid.innerHTML = '<div style="color:#ef4444;">Failed to load pricing plans.</div>';
    }
}

async function checkoutFlutterwave(planId) {
    try {
        const res = await fetch('/api/payments/flutterwave/initialize', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${userToken}`
            },
            body: JSON.stringify({
                plan: planId,
                email: currentUser.email,
                name: currentUser.fullName
            })
        });
        const data = await res.json();
        if (data.paymentUrl) {
            window.location.href = data.paymentUrl;
        } else {
            alert(data.error || 'Could not initialize Flutterwave checkout.');
        }
    } catch (err) {
        alert('Checkout error.');
    }
}

async function checkoutPayPal(planId) {
    try {
        const res = await fetch('/api/payments/paypal/create-order', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${userToken}`
            },
            body: JSON.stringify({
                plan: planId,
                email: currentUser.email,
                name: currentUser.fullName
            })
        });
        const data = await res.json();
        if (data.approvalUrl) {
            window.location.href = data.approvalUrl;
            return;
        }
        if (data.orderId && data.mock) {
            // Non-production mock mode only: complete capture immediately
            const captureRes = await fetch('/api/payments/paypal/capture-order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId: data.orderId, tx_ref: data.tx_ref })
            });
            const capData = await captureRes.json();
            if (capData.status === 'success') {
                alert(`PayPal subscription activated! Your upgraded key: ${capData.apiKey || 'active in portal'}`);
                loadPortalData();
            } else {
                alert(capData.error || 'PayPal capture failed.');
            }
        } else {
            alert(data.error || 'Could not initialize PayPal approval checkout.');
        }
    } catch (err) {
        alert('PayPal checkout error.');
    }
}

let embedSnippetMeta = { apiKey: 'YOUR_API_KEY', isEnterprise: false, plan: 'free', defaultLeague: 'eng.1', capabilities: null };

async function loadWhitelabelSnippets() {
    try {
        const res = await fetch('/api/account/whitelabel-snippet', {
            headers: { Authorization: `Bearer ${userToken}` }
        });
        const data = await res.json();
        if (data) {
            embedSnippetMeta = {
                apiKey: data.apiKey || 'YOUR_API_KEY',
                isEnterprise: Boolean(data.isEnterprise),
                plan: data.plan || getActiveAccountPlan(),
                defaultLeague: data.defaultLeague || (getActiveAccountPlan() === 'free' ? 'eng.1' : 'all'),
                capabilities: data.capabilities || null
            };
            const leagueEl = document.getElementById('embed-opt-league');
            if (leagueEl && !leagueEl.dataset.userTouched) {
                leagueEl.value = embedSnippetMeta.defaultLeague;
            }
        }
    } catch (err) {
        console.error('Failed to load snippets:', err);
    }
    updateEmbedConfigurator();
}

function updateEmbedConfigurator() {
    const plan = String(embedSnippetMeta.plan || getActiveAccountPlan() || 'free').toLowerCase();
    const isEnterprise = Boolean(embedSnippetMeta.isEnterprise || plan === 'whitelabel' || plan === 'enterprise' || plan === 'admin');
    const isPaid = isEnterprise || plan === 'starter' || plan === 'pro';
    const offering = document.getElementById('embed-opt-offering')?.value === 'full' ? 'full' : 'tier';

    const allowAllLeagues = offering === 'full' || isPaid;
    const allowCustomAccent = offering === 'tier' && isPaid;
    const allowWhitelabel = offering === 'tier' && isEnterprise;
    const showAds = !isPaid;

    // Enforce control lock states matching server /api/v1/embed/config rules
    const offeringEl = document.getElementById('embed-opt-offering');
    const prevOffering = offeringEl?.dataset.prevOffering || '';
    const leagueEl = document.getElementById('embed-opt-league');
    if (leagueEl) {
        const freeLeagues = ['eng.1', 'esp.1', 'nga.1'];
        Array.from(leagueEl.options).forEach(opt => {
            const allowed = allowAllLeagues || freeLeagues.includes(opt.value);
            opt.disabled = !allowed;
        });
        if (!allowAllLeagues && !freeLeagues.includes(leagueEl.value)) {
            leagueEl.value = 'eng.1';
        } else if (offering === 'full' && prevOffering !== 'full' && freeLeagues.includes(leagueEl.value)) {
            // Auto-switch to All 100+ Competitions when user toggles Full Norra Scores Offering
            leagueEl.value = 'all';
        }
        leagueEl.dataset.userTouched = '1';
    }
    if (offeringEl) offeringEl.dataset.prevOffering = offering;
    const accentEl = document.getElementById('embed-opt-accent');
    if (accentEl) {
        accentEl.disabled = !allowCustomAccent;
        if (!allowCustomAccent) accentEl.value = '#3b82f6';
    }
    const hideBrandEl = document.getElementById('embed-opt-hide-branding');
    if (hideBrandEl) {
        hideBrandEl.disabled = !allowWhitelabel;
        if (!allowWhitelabel) hideBrandEl.checked = false;
    }
    const customBrandEl = document.getElementById('embed-opt-brand');
    if (customBrandEl) {
        customBrandEl.disabled = !allowWhitelabel;
        if (!allowWhitelabel) customBrandEl.value = '';
    }

    const policyBanner = document.getElementById('embed-policy-banner');
    if (policyBanner) {
        if (offering === 'full') {
            policyBanner.innerHTML = showAds
                ? '<strong>Full Norra Scores Offering (Ad-Supported):</strong> All 100+ leagues &amp; full telemetry · Displays Norra Scores ads &amp; keeps all Norra attribution.'
                : '<strong>Full Norra Scores Offering (Paid Ad-Free):</strong> All 100+ leagues &amp; full telemetry · Zero ads · Keeps full Norra Scores branding &amp; attribution.';
        } else if (isEnterprise) {
            policyBanner.innerHTML = '<strong>Enterprise White-Label Embed:</strong> Ad-free · All 100+ leagues · Full telemetry · Custom accent, custom brand title, and optional unbranded mode unlocked.';
        } else if (isPaid) {
            const scopeLbl = plan === 'pro' ? 'Full telemetry &amp; AI hints' : 'Live play-by-play &amp; stats';
            policyBanner.innerHTML = `<strong>${plan.toUpperCase()} Tier Custom Embed:</strong> Ad-free · All 100+ leagues · ${scopeLbl} · Custom theme &amp; accent unlocked · Keeps "Powered by Norra Scores" attribution.`;
        } else {
            policyBanner.innerHTML = '<strong>Free Tier Embed:</strong> Displays Norra Scores ads · 3 Free Leagues (EPL, La Liga, NPFL) · Scores &amp; Summary · No white-labelling. Switch to <em>Full Norra Scores Offering</em> for all leagues with full attribution, or upgrade for ad-free custom embeds.';
        }
    }

    const theme = document.getElementById('embed-opt-theme')?.value || 'dark';
    const league = leagueEl?.value || (allowAllLeagues ? 'all' : 'eng.1');
    const status = document.getElementById('embed-opt-status')?.value || 'all';
    const height = document.getElementById('embed-opt-height')?.value || '680';
    const accent = allowCustomAccent ? (accentEl?.value || '#3b82f6') : '#3b82f6';
    const compact = Boolean(document.getElementById('embed-opt-compact')?.checked);
    const hideBranding = Boolean(allowWhitelabel && hideBrandEl?.checked);
    const brand = allowWhitelabel ? (customBrandEl?.value || '').trim() : '';

    const origin = window.location.origin.startsWith('http') ? window.location.origin : 'https://scores.mynorra.xyz';
    const apiKey = embedSnippetMeta.apiKey || 'YOUR_API_KEY';

    const snippetParams = new URLSearchParams({ api_key: apiKey, offering, theme, league, status });
    if (allowCustomAccent && accent && accent.toLowerCase() !== '#3b82f6') snippetParams.set('accent', accent);
    if (compact) snippetParams.set('compact', 'true');
    if (brand) snippetParams.set('brand', brand);
    if (hideBranding) snippetParams.set('hideBranding', 'true');

    const snippetUrl = `${origin}/embed/scores?${snippetParams.toString()}`;
    const bgHex = theme === 'light' ? '#f8fafc' : '#0b1120';
    const borderCss = theme === 'light' ? 'rgba(15,23,42,0.12)' : 'rgba(148,163,184,0.2)';
    const iframeCode = `<iframe src="${snippetUrl}" width="100%" height="${height}" frameborder="0" loading="lazy" style="border: 1px solid ${borderCss}; border-radius: 12px; overflow: hidden; background: ${bgHex};" title="${brand || 'Scores by Norra AI'}"></iframe>`;

    const attrs = [
        `     data-api-key="${apiKey}"`,
        `     data-offering="${offering}"`,
        `     data-theme="${theme}"`,
        `     data-league="${league}"`,
        `     data-status="${status}"`,
        `     data-height="${height}"`
    ];
    if (allowCustomAccent && accent && accent.toLowerCase() !== '#3b82f6') attrs.push(`     data-accent="${accent}"`);
    if (compact) attrs.push(`     data-compact="true"`);
    if (brand) attrs.push(`     data-brand="${brand.replace(/"/g, '&quot;')}"`);
    if (hideBranding) attrs.push(`     data-hide-branding="true"`);

    const jsCode = `<!-- Norra Scores Live Football Widget -->\n<div class="norra-scores-widget"\n${attrs.join('\n')}></div>\n<script src="${origin}/widget.js" async></script>`;

    const iframeCodeEl = document.getElementById('iframe-snippet-code');
    const jsCodeEl = document.getElementById('js-snippet-code');
    if (iframeCodeEl) iframeCodeEl.textContent = iframeCode;
    if (jsCodeEl) jsCodeEl.textContent = jsCode;

    // Live interactive preview uses the exact same tier/offering params (including real api_key if active)
    const previewParams = new URLSearchParams({ offering, theme, league, status });
    if (apiKey && apiKey !== 'YOUR_API_KEY') previewParams.set('api_key', apiKey);
    if (allowCustomAccent && accent && accent.toLowerCase() !== '#3b82f6') previewParams.set('accent', accent);
    if (compact) previewParams.set('compact', 'true');
    if (brand) previewParams.set('brand', brand);
    if (hideBranding) previewParams.set('hideBranding', 'true');
    const previewUrl = `/embed/scores?${previewParams.toString()}`;

    const previewFrame = document.getElementById('embed-live-preview');
    if (previewFrame && previewFrame.getAttribute('src') !== previewUrl) {
        previewFrame.src = previewUrl;
        previewFrame.style.background = bgHex;
    }
    const openLink = document.getElementById('embed-open-standalone');
    if (openLink) openLink.href = previewUrl;
}
window.updateEmbedConfigurator = updateEmbedConfigurator;

function copySnippet(elementId, btnEl) {
    const el = document.getElementById(elementId);
    if (!el) return;
    navigator.clipboard.writeText(el.textContent || '').then(() => {
        if (btnEl) {
            const orig = btnEl.textContent;
            btnEl.textContent = '✓ Copied!';
            setTimeout(() => { btnEl.textContent = orig; }, 1800);
        } else {
            alert('Embed code copied to clipboard!');
        }
    });
}

async function loadInvoices() {
    const tbody = document.getElementById('invoices-body');
    try {
        const res = await fetch('/api/account/invoices', {
            headers: { Authorization: `Bearer ${userToken}` }
        });
        const data = await res.json();
        if (data.invoices && data.invoices.length) {
            tbody.innerHTML = data.invoices.map(inv => `
                <tr style="border-bottom: 1px solid var(--border-subtle);">
                    <td style="padding: 10px;">${new Date(inv.createdAt).toLocaleDateString()}</td>
                    <td style="padding: 10px; font-family: monospace;">${escapeHtml(inv.tx_ref)}</td>
                    <td style="padding: 10px; text-transform: uppercase; font-weight: 600;">${escapeHtml(inv.plan)}</td>
                    <td style="padding: 10px;">$${inv.amount} ${escapeHtml(inv.currency)}</td>
                    <td style="padding: 10px; text-transform: capitalize;">${escapeHtml(inv.gateway)}</td>
                    <td style="padding: 10px;">
                        <span style="padding: 3px 8px; border-radius: 4px; font-size: 11px; font-weight: 700; ${inv.status === 'successful' ? 'background: rgba(16, 185, 129, 0.15); color: #10b981;' : 'background: rgba(239, 68, 68, 0.15); color: #ef4444;'}">
                            ${escapeHtml(inv.status)}
                        </span>
                    </td>
                </tr>
            `).join('');
        } else {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 20px; color: var(--text-muted);">No payment invoices found.</td></tr>';
        }
    } catch (err) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 20px; color: #ef4444;">Failed to load invoices.</td></tr>';
    }
}

function toggleTheme() {
    if (typeof window.toggleTheme === 'function') {
        window.toggleTheme();
    }
}

function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Initial boot
document.addEventListener('DOMContentLoaded', () => {
    if (typeof window.applyTheme === 'function') {
        const savedTheme = localStorage.getItem('norra_theme') || localStorage.getItem('theme') || 'dark';
        window.applyTheme(savedTheme);
    }

    // Check for token from Google OAuth redirect or external callback
    const urlParams = new URLSearchParams(window.location.search);
    const incomingToken = urlParams.get('token') || urlParams.get('auth_token');
    if (incomingToken) {
        userToken = incomingToken;
        localStorage.setItem('norra_user_token', userToken);
        const viewParam = urlParams.get('view');
        const cleanUrl = window.location.pathname + (viewParam ? `?view=${viewParam}` : '');
        window.history.replaceState({}, document.title, cleanUrl);
    }

    const authError = urlParams.get('auth_error');
    if (authError) {
        const errorEl = document.getElementById('auth-error');
        if (errorEl) {
            errorEl.textContent = 'Authentication notice: ' + decodeURIComponent(authError);
            errorEl.style.display = 'block';
        }
    }

    // Handle cross-window message from Google Auth popup if opened in popup mode
    window.addEventListener('message', (event) => {
        if (event.data && event.data.type === 'GOOGLE_AUTH_SUCCESS' && event.data.token) {
            userToken = event.data.token;
            localStorage.setItem('norra_user_token', userToken);
            if (event.data.redirectUrl === '/admin') {
                window.location.assign('/admin');
            } else {
                loadPortalData();
            }
        }
    });

    // Initialize Google Auth
    initGoogleAuth();

    // Check email verification token in URL
    const verifyToken = urlParams.get('verify_token');
    if (verifyToken) {
        verifyEmailToken(verifyToken);
    }

    // Check payment callback (Flutterwave v3 & PayPal Orders v2)
    const paymentStatus = urlParams.get('payment_status');
    if (paymentStatus === 'flw_callback') {
        const tx_ref = urlParams.get('tx_ref');
        const transaction_id = urlParams.get('transaction_id');
        fetch('/api/payments/flutterwave/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tx_ref, transaction_id })
        })
        .then(r => r.json())
        .then(data => {
            if (data.status === 'success') {
                alert(data.apiKey ? `Payment successful! Your upgraded API key is: ${data.apiKey}` : (data.message || 'Payment verified!'));
                if (typeof loadPortalData === 'function' && userToken) loadPortalData();
            } else if (data.error) {
                alert(data.error);
            }
        })
        .catch(() => {});
    } else if (paymentStatus === 'pp_callback') {
        const orderId = urlParams.get('token') || urlParams.get('orderId');
        const tx_ref = urlParams.get('tx_ref');
        if (orderId) {
            fetch('/api/payments/paypal/capture-order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId, tx_ref })
            })
            .then(r => r.json())
            .then(data => {
                if (data.status === 'success') {
                    alert(data.apiKey ? `PayPal payment successful! Your upgraded API key is: ${data.apiKey}` : (data.message || 'PayPal subscription activated!'));
                    if (typeof loadPortalData === 'function' && userToken) loadPortalData();
                } else if (data.error) {
                    alert(data.error);
                }
            })
            .catch(() => {});
        }
    }

    if (userToken) {
        loadPortalData();
    }
});

let currentSdkLang = 'nodejs';

function selectSdkLang(lang) {
    currentSdkLang = lang;
    document.querySelectorAll('.sdk-lang-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.lang === lang);
    });
    updateSdkCodeSnippet();
}

const ACCOUNT_PLAN_RANK = { free: 0, starter: 1, pro: 2, whitelabel: 3, enterprise: 3, admin: 4, internal: 4 };

function getActiveAccountPlan() {
    const raw = (typeof currentKey !== 'undefined' && currentKey?.plan)
        || (typeof currentUser !== 'undefined' && currentUser?.plan)
        || 'free';
    return String(raw || 'free').toLowerCase();
}

function syncAccountTierUi() {
    const plan = getActiveAccountPlan();
    const rank = ACCOUNT_PLAN_RANK[plan] ?? 0;

    const scopeTextEl = document.getElementById('sdk-plan-scope-text');
    if (scopeTextEl) {
        const labels = {
            free: 'Active Tier: <strong style="color:var(--text-main);">Free Developer</strong> · 120 req/min · 3 Free Leagues: <code>eng.1</code>, <code>esp.1</code>, <code>nga.1</code>',
            starter: 'Active Tier: <strong style="color:#60a5fa;">Starter Plan</strong> · 500 req/min · All 100+ Leagues · Play-by-Play, Lineups, Stats &amp; Booking Converter',
            pro: 'Active Tier: <strong style="color:#34d399;">Pro Developer</strong> · 1,500 req/min · All 100+ Leagues · H2H, AI Predictions &amp; ML Training Data',
            whitelabel: 'Active Tier: <strong style="color:#fbbf24;">Enterprise Whitelabel</strong> · 5,000 req/min · Full Access · Webhooks &amp; Custom Embeds',
            enterprise: 'Active Tier: <strong style="color:#fbbf24;">Enterprise Whitelabel</strong> · 5,000 req/min · Full Access · Webhooks &amp; Custom Embeds',
            admin: 'Active Tier: <strong style="color:#fbbf24;">Administrator</strong> · Unlimited Access'
        };
        scopeTextEl.innerHTML = labels[plan] || labels.free;
    }

    const whNotice = document.getElementById('webhook-tier-notice');
    if (whNotice) whNotice.style.display = rank < 3 ? 'flex' : 'none';
    const wlNotice = document.getElementById('whitelabel-tier-notice');
    if (wlNotice) wlNotice.style.display = rank < 3 ? 'flex' : 'none';
}

function updateSdkCodeSnippet() {
    const endpointSelect = document.getElementById('sdk-endpoint-select');
    const endpoint = endpointSelect ? endpointSelect.value : 'live';
    const displayEl = document.getElementById('sdk-code-display');
    if (!displayEl) return;

    const plan = getActiveAccountPlan();
    const userRank = ACCOUNT_PLAN_RANK[plan] ?? 0;
    const isFree = userRank === 0;
    const apiKey = (typeof revealedRawKey !== 'undefined' && revealedRawKey) || (typeof currentKey !== 'undefined' && currentKey?.key) || 'YOUR_API_KEY';
    const baseUrl = 'https://scores.mynorra.xyz';

    // Show upgrade warning banner when the selected endpoint is above the user's active plan
    const reqPlanMap = { live: 'free', fixtures: 'free', standings: 'free', match_summary: 'free', booking: 'starter', h2h: 'pro', predictions: 'pro', training: 'pro' };
    const reqPlan = reqPlanMap[endpoint] || 'free';
    const reqRank = ACCOUNT_PLAN_RANK[reqPlan] ?? 0;
    const warnEl = document.getElementById('sdk-upgrade-warning');
    const warnTextEl = document.getElementById('sdk-upgrade-warning-text');
    if (warnEl) {
        if (userRank < reqRank) {
            const reqLabel = reqPlan === 'starter' ? 'Starter ($10/mo)' : 'Pro ($29/mo)';
            if (warnTextEl) {
                warnTextEl.innerHTML = `🔒 <strong>${reqLabel}+ required:</strong> Your current <strong>${plan}</strong> plan does not include this endpoint (requests return HTTP 403).`;
            }
            warnEl.style.display = 'flex';
        } else {
            warnEl.style.display = 'none';
        }
    }

    const liveUrl = isFree ? `${baseUrl}/api/v1/football/live?league=eng.1` : `${baseUrl}/api/v1/football/live`;
    const fixturesUrl = isFree ? `${baseUrl}/api/v1/football/fixtures?league=eng.1&date=today` : `${baseUrl}/api/v1/football/fixtures?date=today`;
    const freeNote = isFree ? ' (Free tier: eng.1, esp.1, nga.1)' : ' (All 100+ leagues)';

    let code = '';
    if (endpoint === 'live') {
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js (v18+) - Live Scores${freeNote}
const response = await fetch('${liveUrl}', {
  headers: {
    'x-api-key': '${apiKey}',
    'Accept': 'application/json'
  }
});

const data = await response.json();
console.log(\`Found \${data.live?.length || 0} active live games.\`);
data.live?.forEach(match => {
  console.log(\`[\${match.status?.clock || 'LIVE'}] \${match.home?.name} \${match.home?.score} - \${match.away?.score} \${match.away?.name}\`);
});`;
        } else if (currentSdkLang === 'python') {
            code = `# Python 3.8+ (requests) - Live Scores${freeNote}
import requests

url = "${liveUrl}"
headers = {
    "x-api-key": "${apiKey}",
    "Accept": "application/json"
}

response = requests.get(url, headers=headers)
data = response.json()

for match in data.get("live", []):
    home = match.get("home", {})
    away = match.get("away", {})
    print(f"[{match.get('status', {}).get('clock', 'LIVE')}] {home.get('name')} {home.get('score')} - {away.get('score')} {away.get('name')}")`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - Live Scores${freeNote}
curl -X GET "${liveUrl}" \\
  -H "x-api-key: ${apiKey}" \\
  -H "Accept: application/json"`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
// PHP cURL - Live Scores${freeNote}
$ch = curl_init("${liveUrl}");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, [
    "x-api-key: ${apiKey}",
    "Accept: application/json"
]);

$response = curl_exec($ch);
curl_close($ch);

$data = json_decode($response, true);
print_r($data);
?>`;
        }
    } else if (endpoint === 'fixtures') {
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js - Fixtures & Results${freeNote}
const response = await fetch('${fixturesUrl}', {
  headers: { 'x-api-key': '${apiKey}' }
});
const { matches } = await response.json();
console.log('Today fixtures:', matches);`;
        } else if (currentSdkLang === 'python') {
            code = `# Python - Fixtures & Results${freeNote}
import requests

res = requests.get(
    "${fixturesUrl}",
    headers={"x-api-key": "${apiKey}"}
)
matches = res.json().get("matches", [])
print(f"Retrieved {len(matches)} matches for today.")`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - Fixtures & Results${freeNote}
curl -X GET "${fixturesUrl}" \\
  -H "x-api-key: ${apiKey}"`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
// PHP - Fixtures & Results${freeNote}
$ch = curl_init("${fixturesUrl}");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, ["x-api-key: ${apiKey}"]);
$data = json_decode(curl_exec($ch), true);
curl_close($ch);
print_r($data['matches'] ?? []);
?>`;
        }
    } else if (endpoint === 'standings') {
        const standingsUrl = `${baseUrl}/api/v1/football/standings/eng.1`;
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js - League Standings${freeNote}
const response = await fetch('${standingsUrl}', {
  headers: { 'x-api-key': '${apiKey}' }
});
const data = await response.json();
console.log('Standings table:', data.standings);`;
        } else if (currentSdkLang === 'python') {
            code = `# Python - League Standings${freeNote}
import requests

res = requests.get("${standingsUrl}", headers={"x-api-key": "${apiKey}"})
print(res.json().get("standings", []))`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - League Standings${freeNote}
curl -X GET "${standingsUrl}" \\
  -H "x-api-key: ${apiKey}"`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
$ch = curl_init("${standingsUrl}");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, ["x-api-key: ${apiKey}"]);
$standings = json_decode(curl_exec($ch), true);
curl_close($ch);
print_r($standings);
?>`;
        }
    } else if (endpoint === 'match_summary') {
        const matchNote = isFree ? ' (Free: scores & summary; Starter+: plays, lineups & stats)' : ' (Full summary, plays, lineups & stats)';
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js - Match Summary${matchNote}
const eventId = '700812';
const response = await fetch(\`${baseUrl}/api/v1/football/matches/\${eventId}\`, {
  headers: { 'x-api-key': '${apiKey}' }
});
const data = await response.json();
console.log('Match:', data.match);`;
        } else if (currentSdkLang === 'python') {
            code = `# Python - Match Summary${matchNote}
import requests

res = requests.get("${baseUrl}/api/v1/football/matches/700812", headers={"x-api-key": "${apiKey}"})
print(res.json().get("match"))`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - Match Summary${matchNote}
curl -X GET "${baseUrl}/api/v1/football/matches/700812" \\
  -H "x-api-key: ${apiKey}"`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
$ch = curl_init("${baseUrl}/api/v1/football/matches/700812");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, ["x-api-key: ${apiKey}"]);
print_r(json_decode(curl_exec($ch), true));
curl_close($ch);
?>`;
        }
    } else if (endpoint === 'h2h') {
        const h2hUrl = `${baseUrl}/api/v1/football/h2h/arsenal/chelsea`;
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js - Head-to-Head History (Pro+ Plan)
const response = await fetch('${h2hUrl}', {
  headers: { 'x-api-key': '${apiKey}' }
});
const data = await response.json();
console.log('H2H Summary:', data.summary);`;
        } else if (currentSdkLang === 'python') {
            code = `# Python - Head-to-Head History (Pro+ Plan)
import requests

res = requests.get("${h2hUrl}", headers={"x-api-key": "${apiKey}"})
print(res.json().get("summary"))`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - Head-to-Head History (Pro+ Plan)
curl -X GET "${h2hUrl}" \\
  -H "x-api-key: ${apiKey}"`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
$ch = curl_init("${h2hUrl}");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, ["x-api-key: ${apiKey}"]);
print_r(json_decode(curl_exec($ch), true));
curl_close($ch);
?>`;
        }
    } else if (endpoint === 'training') {
        const tdUrl = `${baseUrl}/api/v1/football/training-data?league=eng.1&limit=100`;
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js - ML Training Data Feed (Pro+ Plan)
const response = await fetch('${tdUrl}', {
  headers: { 'x-api-key': '${apiKey}' }
});
const data = await response.json();
console.log('Samples:', data.samples?.length || 0);`;
        } else if (currentSdkLang === 'python') {
            code = `# Python - ML Training Data Feed (Pro+ Plan)
import requests

res = requests.get("${tdUrl}", headers={"x-api-key": "${apiKey}"})
print(len(res.json().get("samples", [])))`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - ML Training Data Feed (Pro+ Plan)
curl -X GET "${tdUrl}" \\
  -H "x-api-key: ${apiKey}"`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
$ch = curl_init("${tdUrl}");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, ["x-api-key: ${apiKey}"]);
print_r(json_decode(curl_exec($ch), true));
curl_close($ch);
?>`;
        }
    } else if (endpoint === 'predictions') {
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js - Norra AI Match Outcome Probability & Historical Telemetry (Pro+ Plan)
const eventId = '700812';
const response = await fetch(\`${baseUrl}/api/v1/football/predictions-context/\${eventId}\`, {
  headers: { 'x-api-key': '${apiKey}' }
});
const pred = await response.json();
console.log('Norra AI Hints:', pred.norraAiPredictionHints);`;
        } else if (currentSdkLang === 'python') {
            code = `# Python - Norra AI Predictions Context (Pro+ Plan)
import requests

event_id = "700812"
res = requests.get(
    f"${baseUrl}/api/v1/football/predictions-context/{event_id}",
    headers={"x-api-key": "${apiKey}"}
)
data = res.json()
print("Predicted probabilities:", data.get("norraAiPredictionHints"))`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - Norra AI Predictions Context (Pro+ Plan)
curl -X GET "${baseUrl}/api/v1/football/predictions-context/700812" \\
  -H "x-api-key: ${apiKey}"`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
$ch = curl_init("${baseUrl}/api/v1/football/predictions-context/700812");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, ["x-api-key: ${apiKey}"]);
$predictions = json_decode(curl_exec($ch), true);
curl_close($ch);
?>`;
        }
    } else if (endpoint === 'booking') {
        if (currentSdkLang === 'nodejs') {
            code = `// Node.js - Universal Bet Booking Code Converter (Starter+ Plan)
const response = await fetch('${baseUrl}/api/v1/booking/convert', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': '${apiKey}'
  },
  body: JSON.stringify({
    sourceCode: 'B9-1234567',
    fromBookmaker: 'bet9ja',
    toBookmaker: 'sportybet'
  })
});

const result = await response.json();
console.log('Converted Code:', result.convertedCode);
console.log('Direct Slip URL:', result.directUrl);`;
        } else if (currentSdkLang === 'python') {
            code = `# Python - Universal Bet Booking Code Converter (Starter+ Plan)
import requests

payload = {
    "sourceCode": "B9-1234567",
    "fromBookmaker": "bet9ja",
    "toBookmaker": "sportybet"
}

res = requests.post(
    "${baseUrl}/api/v1/booking/convert",
    headers={"x-api-key": "${apiKey}"},
    json=payload
)
print("Conversion result:", res.json())`;
        } else if (currentSdkLang === 'curl') {
            code = `# cURL - Universal Bet Booking Code Converter (Starter+ Plan)
curl -X POST "${baseUrl}/api/v1/booking/convert" \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: ${apiKey}" \\
  -d '{"sourceCode":"B9-1234567","fromBookmaker":"bet9ja","toBookmaker":"sportybet"}'`;
        } else if (currentSdkLang === 'php') {
            code = `<?php
$payload = json_encode([
    "sourceCode" => "B9-1234567",
    "fromBookmaker" => "bet9ja",
    "toBookmaker" => "sportybet"
]);

$ch = curl_init("${baseUrl}/api/v1/booking/convert");
curl_setopt($ch, CURLOPT_POST, true);
curl_setopt($ch, CURLOPT_POSTFIELDS, $payload);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HTTPHEADER, [
    "Content-Type: application/json",
    "x-api-key: ${apiKey}"
]);

$res = json_decode(curl_exec($ch), true);
curl_close($ch);
print_r($res);
?>`;
        }
    }

    displayEl.textContent = code;
}

function copySdkCodeSnippet() {
    const el = document.getElementById('sdk-code-display');
    if (!el) return;
    navigator.clipboard.writeText(el.textContent).then(() => {
        const btn = document.getElementById('sdk-copy-label');
        if (btn) {
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = 'Copy Code'; }, 2000);
        }
    });
}

async function sendTestWebhook() {
    const targetUrlInput = document.getElementById('webhook-target-url');
    const eventTypeSelect = document.getElementById('webhook-event-type');
    const secretInput = document.getElementById('webhook-secret-input');
    const btn = document.getElementById('btn-send-webhook-test');
    const label = document.getElementById('btn-webhook-label');
    const resultContainer = document.getElementById('webhook-result-container');
    const banner = document.getElementById('webhook-status-banner');
    const payloadPre = document.getElementById('webhook-response-payload');

    const targetUrl = targetUrlInput ? targetUrlInput.value.trim() : '';
    if (!targetUrl) {
        alert('Please enter a destination Webhook URL (e.g. https://webhook.site/...)');
        return;
    }

    const eventType = eventTypeSelect ? eventTypeSelect.value : 'match.goal';
    const secret = secretInput ? secretInput.value.trim() : '';

    setButtonLoading(btn, true, 'Sending Webhook…');

    try {
        const res = await fetch('/api/v1/football/webhooks/test', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...((typeof currentKey !== 'undefined' && currentKey?.key) ? { 'x-api-key': currentKey.key } : {})
            },
            body: JSON.stringify({ targetUrl, eventType, secret })
        });
        const data = await res.json();

        if (resultContainer) resultContainer.style.display = 'block';
        if (banner) {
            if (data.success) {
                banner.style.background = 'rgba(16, 185, 129, 0.15)';
                banner.style.border = '1px solid #10b981';
                banner.style.color = '#34d399';
                banner.textContent = `✅ Webhook Delivered Successfully — HTTP ${data.statusCode} in ${data.latencyMs}ms`;
            } else {
                banner.style.background = 'rgba(239, 68, 68, 0.15)';
                banner.style.border = '1px solid #ef4444';
                banner.style.color = '#f87171';
                banner.textContent = `❌ Webhook Delivery Notice — ${data.error || ('HTTP ' + data.statusCode)} (${data.latencyMs}ms)`;
            }
        }
        if (payloadPre) {
            payloadPre.textContent = JSON.stringify(data, null, 2);
        }
    } catch (err) {
        if (resultContainer) resultContainer.style.display = 'block';
        if (banner) {
            banner.style.background = 'rgba(239, 68, 68, 0.15)';
            banner.style.border = '1px solid #ef4444';
            banner.style.color = '#f87171';
            banner.textContent = `❌ Delivery Error: ${err.message}`;
        }
        if (payloadPre) {
            payloadPre.textContent = err.stack || err.message;
        }
    } finally {
        setButtonLoading(btn, false);
    }
}

// Sync custom branding into header
(async function syncAccountBranding() {
    try {
        const res = await fetch('/api/v1/ads').then(r => r.json()).catch(() => null);
        if (!res?.branding) return;
        const ballIcon = document.querySelector('.brand-icon');
        const brandTitle = document.querySelector('.brand-text strong');
        if (res.branding.headerLogoUrl && ballIcon) {
            ballIcon.innerHTML = `<img src="${res.branding.headerLogoUrl}" alt="Logo" style="width:26px; height:26px; object-fit:contain; border-radius:6px; display:block;">`;
            ballIcon.style.background = 'transparent';
            ballIcon.style.boxShadow = 'none';
        }
        if (res.branding.siteTitle && brandTitle) {
            brandTitle.textContent = res.branding.siteTitle;
        }
    } catch {}
})();
