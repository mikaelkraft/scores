const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const User = require('../models/user');
const ApiKey = require('../models/apiKey');
const Transaction = require('../models/transaction');
const SiteSetting = require('../models/siteSetting');
const emailService = require('../services/emailService');
const googleAuthService = require('../services/googleAuthService');

// Per-user rate limit for API key minting (abuse protection)
const keyActionHits = new Map();
function keyActionRateLimit(userId, maxPerHour = 5) {
    const id = String(userId || '');
    const now = Date.now();
    const windowMs = 60 * 60 * 1000;
    let hits = keyActionHits.get(id) || [];
    hits = hits.filter(t => now - t < windowMs);
    if (hits.length >= maxPerHour) return false;
    hits.push(now);
    keyActionHits.set(id, hits);
    return true;
}


const { requireUser, JWT_SECRET } = require('../middleware/auth');
const { keyCache, PLAN_LIMITS } = require('../middleware/apiKeyAuth');
const { config } = require('../config/env');

function maskApiKey(key) {
    if (!key || typeof key !== 'string') return '';
    if (key.length <= 12) return key.slice(0, 4) + '••••••••';
    const prefix = key.slice(0, 10);
    const suffix = key.slice(-4);
    return `${prefix}••••••••••••••••${suffix}`;
}

// Configure disk storage for user avatar uploads
const avatarStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        const dest = path.join(__dirname, '..', 'public', 'uploads', 'avatars');
        fs.mkdirSync(dest, { recursive: true });
        cb(null, dest);
    },
    filename: (req, file, cb) => {
        const userId = req.user ? String(req.user._id) : 'guest';
        const ext = path.extname(file.originalname).toLowerCase() || '.png';
        cb(null, `avatar-${userId}-${Date.now()}${ext}`);
    }
});

const avatarUpload = multer({
    storage: avatarStorage,
    limits: { fileSize: 4 * 1024 * 1024 }, // 4MB
    fileFilter: (req, file, cb) => {
        // Disallow SVG/HTML to prevent same-origin stored XSS; require BOTH valid MIME and extension
        const allowedMime = /^image\/(jpeg|jpg|png|webp|gif)$/i;
        const allowedExt = /^(jpeg|jpg|png|webp|gif)$/i;
        const mimeValid = allowedMime.test(String(file.mimetype || ''));
        const extValid = allowedExt.test(path.extname(file.originalname || '').toLowerCase().replace('.', ''));
        if (mimeValid && extValid) return cb(null, true);
        cb(new Error('Only raster image files (PNG, JPG, WebP, GIF) are allowed.'));
    }
});

/**
 * GET /api/account/auth-config
 * Exposes public client IDs for frontend initialization (e.g. Google Sign-In)
 */
router.get('/api/account/auth-config', async (req, res) => {
    try {
        const googleClientId = await googleAuthService.getClientId();
        return res.json({
            googleClientId,
            googleAuthEnabled: Boolean(googleClientId)
        });
    } catch {
        return res.json({
            googleClientId: config.GOOGLE_CLIENT_ID || '',
            googleAuthEnabled: Boolean(config.GOOGLE_CLIENT_ID)
        });
    }
});

/**
 * POST /api/account/register
 * Normal signup with Name, Email, Password, and Email Confirmation Token
 */
router.post('/api/account/register', async (req, res) => {
    try {
        const { email, password, fullName, companyName } = req.body;
        if (!email || !password) {
            return res.status(400).json({ error: 'Email and password are required.' });
        }
        if (password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
        }

        const normalizedEmail = email.toLowerCase().trim();
        const existing = await User.findOne({ email: normalizedEmail });
        if (existing) {
            return res.status(400).json({ error: 'An account with this email already exists.' });
        }

        const passwordHash = await User.hashPassword(password);
        const verificationToken = crypto.randomBytes(32).toString('hex');
        const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

        const user = await User.create({
            email: normalizedEmail,
            passwordHash,
            fullName: fullName || '',
            companyName: companyName || '',
            authProvider: 'local',
            isEmailVerified: false,
            emailVerificationToken: verificationToken,
            emailVerificationExpires: verificationExpires,
            plan: 'free'
        });

        // Automatically issue an initial free API key
        const keyString = ApiKey.generateKey();
        const apiKey = await ApiKey.create({
            key: keyString,
            user: user._id,
            name: `${user.companyName || user.fullName || 'Default'} Free Key`,
            email: user.email,
            plan: 'free',
            rateLimitPerMinute: 120,
            isAdFree: false
        });

        // Dispatch verification email in background
        const siteUrl = config.PUBLIC_SITE_URL || `${req.protocol}://${req.get('host')}`;
        emailService.sendVerificationEmail({
            email: user.email,
            name: user.fullName,
            token: verificationToken,
            siteUrl
        }).catch(err => console.error('Verification email dispatch failed:', err.message));

        const token = jwt.sign(
            { userId: user._id, email: user.email, role: user.role },
            JWT_SECRET,
            { expiresIn: '30d' }
        );

        return res.status(201).json({
            status: 'success',
            message: 'Account registered! A confirmation link has been sent to your email.',
            token,
            user: {
                id: user._id,
                email: user.email,
                fullName: user.fullName,
                plan: user.plan,
                isEmailVerified: user.isEmailVerified,
                authProvider: user.authProvider
            },
            apiKey: apiKey.key,
            requiresEmailVerification: true
        });
    } catch (err) {
        console.error('Account register error:', err.message);
        return res.status(500).json({ error: 'Registration failed. Please try again.' });
    }
});

/**
 * POST /api/account/verify-email
 * Verifies email via token
 */
router.post('/api/account/verify-email', async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) {
            return res.status(400).json({ error: 'Verification token is required.' });
        }

        const user = await User.findOne({
            emailVerificationToken: token,
            emailVerificationExpires: { $gt: new Date() }
        });

        if (!user) {
            return res.status(400).json({ error: 'Verification token is invalid or has expired. Please request a new one.' });
        }

        user.isEmailVerified = true;
        user.emailVerificationToken = null;
        user.emailVerificationExpires = null;
        await user.save();

        return res.json({
            status: 'success',
            message: 'Email confirmed successfully! Your developer account is verified.'
        });
    } catch (err) {
        console.error('Verify email error:', err.message);
        return res.status(500).json({ error: 'Failed to verify email address.' });
    }
});

/**
 * GET /api/account/verify-email
 * Route alias supporting GET with query param ?token=...
 */
router.get('/api/account/verify-email', async (req, res) => {
    try {
        const { token } = req.query;
        if (!token) {
            return res.status(400).json({ error: 'Verification token is required.' });
        }

        const user = await User.findOne({
            emailVerificationToken: token,
            emailVerificationExpires: { $gt: new Date() }
        });

        if (!user) {
            return res.status(400).json({ error: 'Verification link is invalid or has expired.' });
        }

        user.isEmailVerified = true;
        user.emailVerificationToken = null;
        user.emailVerificationExpires = null;
        await user.save();

        return res.json({
            status: 'success',
            message: 'Email confirmed successfully!'
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to verify email.' });
    }
});

/**
 * POST /api/account/resend-verification
 * Resends a fresh email confirmation link
 */
router.post('/api/account/resend-verification', async (req, res) => {
    try {
        let email = req.body.email;
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            try {
                const decoded = jwt.verify(authHeader.substring(7).trim(), JWT_SECRET);
                if (decoded && decoded.email) email = decoded.email;
            } catch {}
        }

        if (!email) {
            return res.status(400).json({ error: 'Email address is required.' });
        }

        const user = await User.findOne({ email: email.toLowerCase().trim() });
        if (!user) {
            return res.status(404).json({ error: 'Account not found with this email.' });
        }

        if (user.isEmailVerified) {
            return res.json({ status: 'success', message: 'Your email address is already verified!' });
        }

        const verificationToken = crypto.randomBytes(32).toString('hex');
        user.emailVerificationToken = verificationToken;
        user.emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await user.save();

        const siteUrl = config.PUBLIC_SITE_URL || `${req.protocol}://${req.get('host')}`;
        await emailService.sendVerificationEmail({
            email: user.email,
            name: user.fullName,
            token: verificationToken,
            siteUrl
        });

        return res.json({
            status: 'success',
            message: 'Verification link has been sent to your email address.'
        });
    } catch (err) {
        console.error('Resend verification error:', err.message);
        return res.status(500).json({ error: 'Failed to resend confirmation email.' });
    }
});

/**
 * Process verified Google credential to authenticate or register user
 */
async function authenticateGoogleCredential(credential) {
    if (!credential) {
        throw new Error('Google authentication credential is required.');
    }

    const googleProfile = await googleAuthService.verifyIdToken(credential);
    const { googleId, email, name, avatarUrl } = googleProfile;

    // Check if user exists by googleId or email
    let user = await User.findOne({
        $or: [{ googleId }, { email }]
    });

    // Determine if user qualifies for admin role (strict allowlist — never match arbitrary admin@* domains)
    const adminEmail = (config.ADMIN_EMAIL || '').toLowerCase().trim();
    const isAdmin = (adminEmail && email === adminEmail) ||
                    email === 'admin@mynorra.xyz' ||
                    (user && user.role === 'admin');

    let isNewUser = false;
    if (user) {
        // Existing user: Link Google ID and mark email verified
        if (!user.googleId) user.googleId = googleId;
        user.isEmailVerified = true;
        if (!user.avatarUrl && avatarUrl) user.avatarUrl = avatarUrl;
        if (!user.fullName && name) user.fullName = name;
        if (isAdmin && user.role !== 'admin') user.role = 'admin';
        await user.save();
    } else {
        // New user registration via Google
        isNewUser = true;
        const baseName = String(name || email.split('@')[0] || 'user')
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-zA-Z0-9]+/g, '')
            .slice(0, 24) || 'user';
        let username = baseName.toLowerCase();
        // Ensure unique username
        let n = 0;
        while (await User.findOne({ username }).select('_id').lean()) {
            n += 1;
            username = `${baseName.toLowerCase().slice(0, 20)}${n}`;
        }
        user = await User.create({
            email,
            fullName: name || '',
            username,
            googleId,
            avatarUrl,
            authProvider: 'google',
            isEmailVerified: true, // Google already verified this email
            role: isAdmin ? 'admin' : 'user',
            plan: isAdmin ? 'whitelabel' : 'free'
        });

        // Automatically issue API key
        const keyString = ApiKey.generateKey();
        await ApiKey.create({
            key: keyString,
            user: user._id,
            name: `${user.fullName || 'Google'} ${isAdmin ? 'Admin' : 'Free'} Key`,
            email: user.email,
            plan: isAdmin ? 'whitelabel' : 'free',
            rateLimitPerMinute: isAdmin ? 5000 : 120,
            isAdFree: Boolean(isAdmin)
        });
    }

    // Fetch user's active API key
    const apiKey = await ApiKey.findOne({
        $or: [{ user: user._id }, { email: user.email }],
        active: true
    }).lean();

    const token = jwt.sign(
        { userId: user._id, email: user.email, role: user.role, username: user.username || user.email.split('@')[0] },
        JWT_SECRET,
        { expiresIn: '30d' }
    );

    return {
        user,
        apiKey,
        token,
        isAdmin: user.role === 'admin',
        redirectUrl: user.role === 'admin' ? '/admin' : '/account',
        isNewUser
    };
}

function renderGoogleAuthBridge(res, token, redirectUrl = '/account', isAdmin = false) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Authenticating with Norra Scores...</title>
    <style>
        body { background: #0b1329; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; }
        .card { background: #111d38; border: 1px solid rgba(255,255,255,0.1); border-radius: 12px; padding: 32px 24px; text-align: center; max-width: 380px; width: 100%; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
        .spinner { width: 40px; height: 40px; border: 3px solid rgba(56,189,248,0.2); border-top-color: #38bdf8; border-radius: 50%; animation: spin 0.8s linear infinite; margin: 0 auto 16px; }
        @keyframes spin { to { transform: rotate(360deg); } }
    </style>
</head>
<body>
    <div class="card">
        <div class="spinner"></div>
        <h3 style="margin: 0 0 8px; font-size: 18px;">Signing you in...</h3>
        <p style="margin: 0; font-size: 13px; color: #94a3b8;">Authenticating your Google account with Norra Scores.</p>
    </div>
    <script>
        (function() {
            var token = ${JSON.stringify(token)};
            var redirectUrl = ${JSON.stringify(redirectUrl)};
            var isAdmin = ${Boolean(isAdmin)};
            try {
                localStorage.setItem('norra_user_token', token);
                if (isAdmin) {
                    localStorage.setItem('norra_admin_token', token);
                    localStorage.setItem('admin_token', token);
                }
            } catch(e) {}
            var finalUrl = redirectUrl + (redirectUrl.indexOf('?') === -1 ? '?token=' : '&token=') + encodeURIComponent(token);
            var targetOrigin = window.location.origin;
            if (window.opener && !window.opener.closed) {
                try {
                    window.opener.postMessage({ type: 'GOOGLE_AUTH_SUCCESS', token: token, redirectUrl: redirectUrl }, targetOrigin);
                } catch(e) {}
                setTimeout(function() {
                    try { window.close(); } catch(e) {}
                    window.location.replace(finalUrl);
                }, 300);
            } else {
                window.location.replace(finalUrl);
            }
        })();
    </script>
</body>
</html>`);
}

/**
 * POST /api/account/google
 * Google Sign-In & Sign-Up endpoint
 */
router.post('/api/account/google', async (req, res) => {
    try {
        const { credential } = req.body;
        if (!credential) {
            return res.status(400).json({ error: 'Google authentication credential is required.' });
        }

        const authResult = await authenticateGoogleCredential(credential);
        const { user, token, isAdmin, redirectUrl, isNewUser, apiKey } = authResult;

        return res.json({
            status: 'success',
            message: isNewUser ? 'Account registered successfully with Google!' : 'Welcome back!',
            token,
            isAdmin,
            redirectUrl,
            user: {
                id: user._id,
                email: user.email,
                fullName: user.fullName,
                avatarUrl: user.avatarUrl,
                plan: user.plan,
                role: user.role,
                isEmailVerified: user.isEmailVerified,
                authProvider: user.authProvider
            },
            apiKey: apiKey ? apiKey.key : null
        });
    } catch (err) {
        console.error('Google auth error:', err.message);
        return res.status(400).json({ error: err.message || 'Google authentication failed.' });
    }
});

/**
 * POST /api/account/login
 */
router.post('/api/account/login', async (req, res) => {
    try {
        const identifier = String(req.body.email || req.body.username || '').trim();
        const password = String(req.body.password || '');
        if (!identifier || !password) {
            return res.status(400).json({ error: 'Email or Username and password are required.' });
        }

        // Check if admin credentials from .env match
        const cleanUser = identifier.toLowerCase();
        const envUser = String(config.ADMIN_USERNAME || 'admin').trim().toLowerCase();
        if ((cleanUser === envUser || cleanUser === 'admin') && password === config.ADMIN_PASSWORD) {
            const token = jwt.sign(
                { username: config.ADMIN_USERNAME || 'admin', role: 'admin' },
                JWT_SECRET,
                { expiresIn: '7d' }
            );
            return res.json({
                status: 'success',
                isAdmin: true,
                redirectUrl: '/admin',
                token,
                message: 'Admin credentials recognized. Redirecting to Admin Console...'
            });
        }

        const user = await User.findOne({
            $or: [
                { email: cleanUser },
                { username: cleanUser }
            ]
        });
        if (!user || !user.active) {
            return res.status(401).json({ error: 'Invalid email or password.' });
        }

        if (user.authProvider === 'google' && !user.passwordHash) {
            return res.status(400).json({ error: 'This account was created with Google. Please use Google Sign-In.' });
        }

        const isValid = await user.verifyPassword(password);
        if (!isValid) {
            return res.status(401).json({ error: 'Invalid email or password.' });
        }

        const token = jwt.sign(
            { userId: user._id, email: user.email, role: user.role, username: user.username || user.email.split('@')[0] },
            JWT_SECRET,
            { expiresIn: '30d' }
        );

        return res.json({
            status: 'success',
            token,
            isAdmin: user.role === 'admin',
            redirectUrl: user.role === 'admin' ? '/admin' : '/account',
            user: {
                id: user._id,
                email: user.email,
                username: user.username || '',
                fullName: user.fullName || '',
                companyName: user.companyName || '',
                avatarUrl: user.avatarUrl || '',
                phone: user.phone || '',
                bio: user.bio || '',
                website: user.website || '',
                location: user.location || '',
                plan: user.plan || 'free',
                planExpiresAt: user.planExpiresAt,
                role: user.role,
                isEmailVerified: Boolean(user.isEmailVerified),
                authProvider: user.authProvider,
                hasPassword: Boolean(user.passwordHash)
            }
        });
    } catch (err) {
        console.error('Account login error:', err.message);
        return res.status(500).json({ error: 'Login failed.' });
    }
});

/**
 * GET /api/account/me
 */
router.get('/api/account/me', requireUser, async (req, res) => {
    const user = req.user;
    return res.json({
        user: {
            id: user._id,
            email: user.email,
            username: user.username || '',
            fullName: user.fullName || '',
            companyName: user.companyName || '',
            avatarUrl: user.avatarUrl || '',
            phone: user.phone || '',
            bio: user.bio || '',
            website: user.website || '',
            location: user.location || '',
            plan: user.plan || 'free',
            planExpiresAt: user.planExpiresAt,
            role: user.role || 'user',
            isEmailVerified: Boolean(user.isEmailVerified),
            authProvider: user.authProvider,
            hasPassword: Boolean(user.passwordHash),
            createdAt: user.createdAt || user.created_at
        }
    });
});

/**
 * GET /api/account/google/login
 * Initiates standard Google OAuth2 authorization redirect for mobile & web clients
 */
router.get('/api/account/google/login', async (req, res) => {
    try {
        const clientId = await googleAuthService.getClientId();
        if (!clientId) {
            return res.redirect('/account?auth_error=Google+Sign-In+is+not+configured+yet');
        }

        const host = req.get('x-forwarded-host') || req.get('host');
        const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
        const callbackUrl = `${proto}://${host}/api/account/google/callback`;

        // Signed short-lived OAuth2 state token to prevent Login CSRF attacks
        const oauthState = jwt.sign(
            { purpose: 'google_oauth_state', nonce: crypto.randomBytes(16).toString('hex') },
            JWT_SECRET,
            { expiresIn: '10m' }
        );
        res.cookie?.('norra_oauth_state', oauthState, {
            httpOnly: true,
            sameSite: 'lax',
            secure: proto === 'https',
            maxAge: 10 * 60 * 1000
        });

        const googleAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
            `client_id=${encodeURIComponent(clientId)}&` +
            `redirect_uri=${encodeURIComponent(callbackUrl)}&` +
            `response_type=code&` +
            `scope=${encodeURIComponent('openid email profile')}&` +
            `state=${encodeURIComponent(oauthState)}&` +
            `access_type=online&` +
            `prompt=select_account`;

        return res.redirect(googleAuthUrl);
    } catch (err) {
        console.error('Google login initiation error:', err);
        return res.redirect(`/account?auth_error=${encodeURIComponent(err.message)}`);
    }
});

/**
 * POST /api/account/google/callback
 * Handles Google Identity Services redirect mode callback (form POST with credential)
 */
router.post('/api/account/google/callback', async (req, res) => {
    try {
        const credential = req.body?.credential || req.body?.id_token;
        if (!credential) {
            const error = req.body?.error || req.query?.error || 'No credential provided';
            return res.redirect(`/account?auth_error=${encodeURIComponent(error)}`);
        }

        const authResult = await authenticateGoogleCredential(credential);
        return renderGoogleAuthBridge(res, authResult.token, authResult.redirectUrl, authResult.isAdmin);
    } catch (err) {
        console.error('Google POST callback error:', err);
        return res.redirect(`/account?auth_error=${encodeURIComponent(err.message)}`);
    }
});

/**
 * GET /api/account/google/callback
 * Handles standard OAuth2 authorization code redirects from Google
 */
router.get('/api/account/google/callback', async (req, res) => {
    try {
        const { error, error_description, code, credential } = req.query;
        if (error) {
            return res.redirect(`/account?auth_error=${encodeURIComponent(error_description || error)}`);
        }

        if (credential) {
            const authResult = await authenticateGoogleCredential(credential);
            return renderGoogleAuthBridge(res, authResult.token, authResult.redirectUrl, authResult.isAdmin);
        }

        if (code) {
            const { state } = req.query;
            if (!state) {
                return res.redirect('/account?auth_error=Missing+OAuth+state+parameter.+Please+try+signing+in+again.');
            }
            try {
                const decodedState = jwt.verify(String(state), JWT_SECRET);
                if (!decodedState || decodedState.purpose !== 'google_oauth_state') {
                    throw new Error('Invalid OAuth state');
                }
            } catch (_) {
                return res.redirect('/account?auth_error=Invalid+or+expired+OAuth+session.+Please+try+signing+in+again.');
            }

            const host = req.get('x-forwarded-host') || req.get('host');
            const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
            const callbackUrl = `${proto}://${host}/api/account/google/callback`;

            const tokenData = await googleAuthService.exchangeCodeForTokens(code, callbackUrl);
            const idToken = tokenData.id_token;
            if (!idToken) {
                throw new Error('Google did not return an id_token for authentication.');
            }

            const authResult = await authenticateGoogleCredential(idToken);
            return renderGoogleAuthBridge(res, authResult.token, authResult.redirectUrl, authResult.isAdmin);
        }

        return res.redirect('/account');
    } catch (err) {
        console.error('Google GET callback error:', err);
        return res.redirect(`/account?auth_error=${encodeURIComponent(err.message)}`);
    }
});

/**
 * PUT & POST /api/account/profile
 * Comprehensive profile editing: full name, username, company, phone, bio, website, location, avatar
 */
async function handleProfileUpdate(req, res) {
    try {
        const { fullName, username, companyName, phone, bio, website, location, avatarUrl } = req.body;
        const user = await User.findById(req.user._id);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        if (username !== undefined) {
            const cleanUser = String(username).trim().toLowerCase();
            if (cleanUser && cleanUser !== user.username) {
                if (!/^[a-z0-9_.-]{3,30}$/.test(cleanUser)) {
                    return res.status(400).json({ error: 'Username must be 3-30 characters long and can only contain letters, numbers, underscores, and hyphens.' });
                }
                const reservedUsernames = new Set([
                    'admin', 'administrator', 'root', 'system', 'norra', 'norrascore',
                    String(config.ADMIN_USERNAME || 'admin').trim().toLowerCase()
                ]);
                if (user.role !== 'admin' && reservedUsernames.has(cleanUser)) {
                    return res.status(400).json({ error: 'This username is reserved.' });
                }
                const existing = await User.findOne({ username: cleanUser, _id: { $ne: user._id } });
                if (existing) {
                    return res.status(400).json({ error: 'This username is already taken by another developer.' });
                }
                user.username = cleanUser;
            } else if (!cleanUser) {
                user.username = undefined;
            }
        }

        if (fullName !== undefined) user.fullName = String(fullName).trim();
        if (companyName !== undefined) user.companyName = String(companyName).trim();
        if (phone !== undefined) user.phone = String(phone).trim();
        if (bio !== undefined) user.bio = String(bio).trim().slice(0, 500);
        if (website !== undefined) user.website = String(website).trim().slice(0, 200);
        if (location !== undefined) user.location = String(location).trim().slice(0, 100);
        if (avatarUrl !== undefined && avatarUrl.trim()) user.avatarUrl = String(avatarUrl).trim();

        await user.save();

        return res.json({
            status: 'success',
            message: 'Profile updated successfully!',
            user: {
                id: user._id,
                email: user.email,
                username: user.username || '',
                fullName: user.fullName || '',
                companyName: user.companyName || '',
                avatarUrl: user.avatarUrl || '',
                phone: user.phone || '',
                bio: user.bio || '',
                website: user.website || '',
                location: user.location || '',
                plan: user.plan || 'free',
                planExpiresAt: user.planExpiresAt,
                isEmailVerified: Boolean(user.isEmailVerified),
                authProvider: user.authProvider,
                hasPassword: Boolean(user.passwordHash),
                createdAt: user.createdAt || user.created_at
            }
        });
    } catch (err) {
        console.error('Update profile error:', err.message);
        return res.status(500).json({ error: 'Failed to update profile: ' + err.message });
    }
}
router.put('/api/account/profile', requireUser, handleProfileUpdate);
router.post('/api/account/profile', requireUser, handleProfileUpdate);

/**
 * POST /api/account/avatar
 * Uploads user profile avatar file
 */
router.post('/api/account/avatar', requireUser, avatarUpload.single('avatar'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'Please choose an image file to upload.' });
        }
        const fileUrl = `/uploads/avatars/${req.file.filename}`;
        const user = await User.findById(req.user._id);
        if (user) {
            user.avatarUrl = fileUrl;
            await user.save();
        }
        return res.json({
            status: 'success',
            message: 'Avatar updated successfully!',
            avatarUrl: fileUrl
        });
    } catch (err) {
        return res.status(500).json({ error: err.message || 'Failed to upload avatar.' });
    }
});

/**
 * POST /api/account/change-password
 */
router.post('/api/account/change-password', requireUser, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!newPassword || newPassword.length < 6) {
            return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
        }

        const user = await User.findById(req.user._id);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        if (user.passwordHash) {
            if (!currentPassword) {
                return res.status(400).json({ error: 'Current password is required.' });
            }
            const isMatch = await user.verifyPassword(currentPassword);
            if (!isMatch) {
                return res.status(400).json({ error: 'Current password does not match.' });
            }
        }

        user.passwordHash = await User.hashPassword(newPassword);
        await user.save();

        return res.json({
            status: 'success',
            message: 'Password changed successfully! You can now use your new password.'
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to change password.' });
    }
});

/**
 * GET /api/account/keys
 * Returns user keys with masked secret for display security
 */
router.get('/api/account/keys', requireUser, async (req, res) => {
    try {
        const keyFilter = {
            $or: [{ user: req.user._id }, { email: req.user.email }],
            active: true,
            // Never surface internal/admin/infinite master keys in the customer Account Dashboard (Admin Console only)
            plan: { $nin: ['internal', 'admin'] },
            rateLimitPerMinute: { $gt: 0 }
        };
        if (config.NORRA_INTERNAL_API_KEY) {
            keyFilter.key = { $ne: config.NORRA_INTERNAL_API_KEY };
        }
        const keys = await ApiKey.find(keyFilter).sort({ createdAt: -1 }).lean();

        const sanitizedKeys = keys.map(k => ({
            _id: k._id,
            name: k.name,
            email: k.email,
            plan: k.plan,
            rateLimitPerMinute: k.rateLimitPerMinute,
            isAdFree: k.isAdFree,
            totalRequests: k.totalRequests || 0,
            lastUsedAt: k.lastUsedAt,
            createdAt: k.createdAt,
            expiresAt: k.expiresAt,
            active: k.active,
            keyMasked: maskApiKey(k.key),
            key: maskApiKey(k.key)
        }));

        return res.json({ keys: sanitizedKeys, norraMasterKey: null });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to retrieve API keys.' });
    }
});

/**
 * POST /api/account/keys/generate
 * Generates an API key tied strictly to authenticated user's account and plan.
 * Returns the rawKey once in this response payload for copy into the one-time reveal info box.
 */
router.post('/api/account/keys/generate', requireUser, async (req, res) => {
    try {
        if (!keyActionRateLimit(req.user._id, 5)) {
            return res.status(429).json({ error: 'Too many API key operations. Try again in an hour.' });
        }
        const user = await User.findById(req.user._id);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        const plan = user.plan || 'free';
        const limits = PLAN_LIMITS[plan] || PLAN_LIMITS.free;

        // Deactivate previous active keys for this user and evict from cache
        const prevKeys = await ApiKey.find(
            { $or: [{ user: user._id }, { email: user.email }], active: true }
        ).select('key').lean();
        await ApiKey.updateMany(
            { $or: [{ user: user._id }, { email: user.email }], active: true },
            { $set: { active: false } }
        );
        if (keyCache && prevKeys?.length) {
            prevKeys.forEach(k => { if (k.key) keyCache.delete(k.key); });
        }

        const rawKey = ApiKey.generateKey();
        const apiKey = await ApiKey.create({
            key: rawKey,
            user: user._id,
            name: `${user.companyName || user.fullName || user.username || 'Developer'} ${plan.toUpperCase()} Key`,
            email: user.email,
            plan: plan,
            rateLimitPerMinute: limits.rateLimitPerMinute,
            isAdFree: limits.isAdFree,
            active: true,
            expiresAt: user.planExpiresAt || null
        });

        return res.status(201).json({
            status: 'success',
            message: 'API key generated successfully! Please copy your key now.',
            rawKey: apiKey.key,
            key: {
                _id: apiKey._id,
                name: apiKey.name,
                plan: apiKey.plan,
                rateLimitPerMinute: apiKey.rateLimitPerMinute,
                isAdFree: apiKey.isAdFree,
                createdAt: apiKey.createdAt,
                keyMasked: maskApiKey(apiKey.key)
            }
        });
    } catch (err) {
        console.error('Key generation error:', err.message);
        return res.status(500).json({ error: 'Failed to generate API key.' });
    }
});

/**
 * POST /api/account/keys/regenerate
 */
router.post('/api/account/keys/regenerate', requireUser, async (req, res) => {
    try {
        if (!keyActionRateLimit(req.user._id, 5)) {
            return res.status(429).json({ error: 'Too many API key operations. Try again in an hour.' });
        }
        const user = await User.findById(req.user._id);
        if (!user) return res.status(404).json({ error: 'User not found.' });

        const plan = user.plan || 'free';
        const limits = PLAN_LIMITS[plan] || PLAN_LIMITS.free;

        // Deactivate previous active keys and evict from cache
        const prevKeys = await ApiKey.find(
            { $or: [{ user: user._id }, { email: user.email }], active: true }
        ).select('key').lean();
        await ApiKey.updateMany(
            { $or: [{ user: user._id }, { email: user.email }], active: true },
            { $set: { active: false } }
        );
        if (keyCache && prevKeys?.length) {
            prevKeys.forEach(k => { if (k.key) keyCache.delete(k.key); });
        }

        const rawKey = ApiKey.generateKey();
        const apiKey = await ApiKey.create({
            key: rawKey,
            user: user._id,
            name: `${user.companyName || user.fullName || user.username || 'Developer'} ${plan.toUpperCase()} Key`,
            email: user.email,
            plan: plan,
            rateLimitPerMinute: limits.rateLimitPerMinute,
            isAdFree: limits.isAdFree,
            active: true,
            expiresAt: user.planExpiresAt || null
        });

        return res.json({
            status: 'success',
            message: 'New API key generated. Previous key was revoked.',
            rawKey: apiKey.key,
            key: {
                _id: apiKey._id,
                name: apiKey.name,
                plan: apiKey.plan,
                rateLimitPerMinute: apiKey.rateLimitPerMinute,
                isAdFree: apiKey.isAdFree,
                createdAt: apiKey.createdAt,
                keyMasked: maskApiKey(apiKey.key)
            }
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to regenerate API key.' });
    }
});

/**
 * POST /api/account/keys/revoke
 */
router.post('/api/account/keys/revoke', requireUser, async (req, res) => {
    try {
        const { keyId } = req.body;
        const filter = {
            $or: [{ user: req.user._id }, { email: req.user.email }],
            active: true
        };
        if (keyId) filter._id = keyId;

        const keysToRevoke = await ApiKey.find(filter).select('key').lean();
        await ApiKey.updateMany(filter, { $set: { active: false } });
        if (keyCache && keysToRevoke?.length) {
            keysToRevoke.forEach(k => { if (k.key) keyCache.delete(k.key); });
        }
        return res.json({
            status: 'success',
            message: 'API key revoked successfully.'
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to revoke API key.' });
    }
});

/**
 * GET /api/account/whitelabel-snippet
 */
router.get('/api/account/whitelabel-snippet', requireUser, async (req, res) => {
    try {
        const apiKey = await ApiKey.findOne({
            $or: [{ user: req.user._id }, { email: req.user.email }],
            active: true,
            plan: { $nin: ['internal', 'admin'] },
            rateLimitPerMinute: { $gt: 0 }
        }).lean();

        const { resolveEmbedCapabilities } = require('./adController');
        const effectivePlan = String(apiKey?.plan || req.user?.plan || 'free').toLowerCase();
        const offering = String(req.query.offering || req.query.mode || 'tier').toLowerCase() === 'full' ? 'full' : 'tier';
        const caps = resolveEmbedCapabilities({ plan: effectivePlan }, offering);
        const isEnterprise = caps.allowWhitelabel || req.user?.role === 'admin';
        const keyVal = apiKey?.key || 'YOUR_API_KEY';
        const siteUrl = (config.PUBLIC_SITE_URL || 'https://scores.mynorra.xyz').replace(/\/+$/, '');
        const defaultLeague = caps.allowAllLeagues ? 'all' : 'eng.1';

        const embedParams = new URLSearchParams({
            api_key: keyVal,
            offering,
            theme: 'dark',
            league: defaultLeague,
            status: 'all'
        });
        if (caps.allowHideBranding && offering === 'tier') embedParams.set('hideBranding', 'true');

        const embedUrl = `${siteUrl}/embed/scores?${embedParams.toString()}`;
        const iframeSnippet = `<iframe src="${embedUrl}" width="100%" height="680" frameborder="0" loading="lazy" style="border: 1px solid rgba(148,163,184,0.2); border-radius: 12px; overflow: hidden; background: #0b1120;" title="Live Football Scores"></iframe>`;

        const jsSnippet = `<!-- Norra Scores Live Football Widget -->\n<div class="norra-scores-widget"\n     data-api-key="${keyVal}"\n     data-offering="${offering}"\n     data-theme="dark"\n     data-league="${defaultLeague}"\n     data-status="all"\n     data-height="680"${caps.allowHideBranding && offering === 'tier' ? '\n     data-hide-branding="true"' : ''}></div>\n<script src="${siteUrl}/widget.js" async></script>`;

        return res.json({
            iframeSnippet,
            jsSnippet,
            embedUrl,
            widgetScriptUrl: `${siteUrl}/widget.js`,
            plan: caps.plan,
            offering,
            capabilities: caps,
            isEnterprise,
            defaultLeague,
            apiKey: keyVal
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to generate embed snippet.' });
    }
});

/**
 * POST /api/account/forgot-password
 * Initiates a secure time-limited password reset email (non-enumerating response).
 */
router.post('/api/account/forgot-password', async (req, res) => {
    try {
        const rawEmail = String(req.body?.email || '').trim().toLowerCase();
        if (!rawEmail || !rawEmail.includes('@')) {
            return res.status(400).json({ error: 'Valid email address is required.' });
        }

        const genericResponse = {
            status: 'success',
            message: 'If an account with that email exists, a password reset link has been sent.'
        };

        const user = await User.findOne({ email: rawEmail });
        if (!user || user.active === false) {
            return res.json(genericResponse);
        }

        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        user.passwordResetToken = tokenHash;
        user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
        await user.save();

        const resetUrl = `${config.PUBLIC_SITE_URL}/account?reset_token=${encodeURIComponent(rawToken)}`;
        emailService.sendEmail({
            to: user.email,
            subject: 'Reset Your NorraScore Password',
            html: `<p>You requested a password reset for your NorraScore account.</p><p><a href="${resetUrl}">Reset Password</a> (valid for 1 hour)</p><p>If you did not request this, you can safely ignore this email.</p>`,
            text: `Reset your NorraScore password (valid for 1 hour): ${resetUrl}`
        }).catch((err) => {
            console.warn('Password reset email dispatch notice:', err?.message || err);
        });

        return res.json(genericResponse);
    } catch (err) {
        console.error('Forgot password error:', err.message);
        return res.status(500).json({ error: 'Failed to process password reset request.' });
    }
});

/**
 * POST /api/account/reset-password
 * Completes a password reset using a valid, unexpired token.
 */
router.post('/api/account/reset-password', async (req, res) => {
    try {
        const rawToken = String(req.body?.token || '').trim();
        const newPassword = String(req.body?.password || '');

        if (!rawToken || rawToken.length < 32) {
            return res.status(400).json({ error: 'Valid reset token is required.' });
        }
        if (newPassword.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
        }

        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const user = await User.findOne({
            passwordResetToken: tokenHash,
            passwordResetExpires: { $gt: new Date() }
        });

        if (!user) {
            return res.status(400).json({ error: 'Password reset token is invalid or has expired.' });
        }

        user.passwordHash = await User.hashPassword(newPassword);
        user.passwordResetToken = null;
        user.passwordResetExpires = null;
        await user.save();

        return res.json({
            status: 'success',
            message: 'Password updated successfully. You can now sign in with your new password.'
        });
    } catch (err) {
        console.error('Reset password error:', err.message);
        return res.status(500).json({ error: 'Failed to reset password.' });
    }
});

/**
 * GET & PUT /api/account/favorites
 * Cross-device account-synced favorite teams, leagues, and matches.
 */
function sanitizeFavoriteList(input) {
    if (!Array.isArray(input)) return [];
    const unique = new Set();
    for (const item of input) {
        const clean = String(item || '').trim().slice(0, 80);
        if (clean) unique.add(clean);
        if (unique.size >= 100) break;
    }
    return Array.from(unique);
}

router.get('/api/account/favorites', requireUser, async (req, res) => {
    try {
        const user = await User.findById(req.user._id)
            .select('favoriteTeams favoriteLeagues favoriteMatches')
            .lean();
        if (!user) return res.status(404).json({ error: 'User not found.' });
        return res.json({
            favoriteTeams: user.favoriteTeams || [],
            favoriteLeagues: user.favoriteLeagues || [],
            favoriteMatches: user.favoriteMatches || []
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to load favorites.' });
    }
});

router.put('/api/account/favorites', requireUser, async (req, res) => {
    try {
        const update = {};
        if (req.body?.favoriteTeams !== undefined) update.favoriteTeams = sanitizeFavoriteList(req.body.favoriteTeams);
        if (req.body?.favoriteLeagues !== undefined) update.favoriteLeagues = sanitizeFavoriteList(req.body.favoriteLeagues);
        if (req.body?.favoriteMatches !== undefined) update.favoriteMatches = sanitizeFavoriteList(req.body.favoriteMatches);

        const user = await User.findByIdAndUpdate(
            req.user._id,
            { $set: update },
            { new: true }
        ).select('favoriteTeams favoriteLeagues favoriteMatches').lean();

        if (!user) return res.status(404).json({ error: 'User not found.' });
        return res.json({
            status: 'success',
            favoriteTeams: user.favoriteTeams || [],
            favoriteLeagues: user.favoriteLeagues || [],
            favoriteMatches: user.favoriteMatches || []
        });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to save favorites.' });
    }
});

/**
 * GET /api/account/invoices
 */
router.get('/api/account/invoices', requireUser, async (req, res) => {
    try {
        const invoices = await Transaction.find({
            $or: [{ user: req.user._id }, { customer_email: req.user.email }]
        }).sort({ createdAt: -1 }).limit(50).lean();

        return res.json({ invoices });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to retrieve invoice history.' });
    }
});

module.exports = app => {
    app.use(router);
};
