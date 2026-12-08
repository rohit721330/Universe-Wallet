// FILE: server.js
const express = require('express');
const mongoose = require('mongoose');
const path = require('path');
const cors = require('cors');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1);

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


// =========================================================
// CLOUDFLARE TURNSTILE — GLOBAL SERVER ACCESS GATE
// All browser/API/static routes require a verified access cookie.
// Telegram's inbound webhook is exempt because Telegram cannot
// complete an interactive challenge; its secret-token check remains.
// Required Vercel env vars:
//   CLOUDFLARE_TURNSTILE_SITE_KEY
//   CLOUDFLARE_TURNSTILE_SECRET_KEY
// =========================================================
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || process.env.CLOUDFLARE_TURNSTILE_SITE_KEY;
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY;
const TURNSTILE_COOKIE_NAME = '__Host-cf_verified';
const TURNSTILE_SESSION_MS = 4 * 60 * 60 * 1000;

function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
}

function createTurnstileCookieSignature(expiresAt) {
    return crypto.createHmac('sha256', TURNSTILE_SECRET_KEY)
        .update(String(expiresAt))
        .digest('hex');
}

function isTurnstileCookieValid(req) {
    if (!TURNSTILE_SECRET_KEY) return false;

    const cookieHeader = req.headers.cookie || '';
    const entry = cookieHeader.split(';').map(v => v.trim())
        .find(v => v.startsWith(TURNSTILE_COOKIE_NAME + '='));
    if (!entry) return false;

    let value;
    try {
        value = decodeURIComponent(entry.slice(TURNSTILE_COOKIE_NAME.length + 1));
    } catch {
        return false;
    }

    const parts = value.split('.');
    if (parts.length !== 2) return false;

    const expiresAt = Number(parts[0]);
    const signature = parts[1];
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;

    const expected = createTurnstileCookieSignature(expiresAt);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;

    try {
        return crypto.timingSafeEqual(a, b);
    } catch {
        return false;
    }
}

function renderTurnstileChallenge(req, res, redirectTo, errorMessage) {
    const safeRedirect = typeof redirectTo === 'string' &&
        redirectTo.startsWith('/') && !redirectTo.startsWith('//')
        ? redirectTo : '/';

    res.status(403);
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.type('html');
    return res.send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Security Verification</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1220;color:#f8fafc;font-family:Arial,sans-serif;padding:20px}
.card{width:min(100%,420px);padding:30px 24px;border:1px solid #263449;border-radius:18px;background:#111c2e;text-align:center;box-shadow:0 18px 55px #0005}
h1{font-size:23px;margin:0 0 10px}p{color:#aebbd0;line-height:1.5;font-size:14px}
.widget{display:flex;justify-content:center;margin:24px 0 16px;min-height:65px}
button{width:100%;padding:13px;border:0;border-radius:10px;background:#2563eb;color:white;font-weight:700;font-size:15px;cursor:pointer}
.error{color:#fca5a5}
</style>
</head>
<body>
<main class="card">
<h1>Security Verification</h1>
<p>Complete the Cloudflare verification to continue to this website.</p>
${errorMessage ? '<p class="error">' + escapeHtml(errorMessage) + '</p>' : ''}
<form method="POST" action="/__cf_verify">
<input type="hidden" name="redirect" value="${escapeHtml(safeRedirect)}">
<div class="widget">
<div class="cf-turnstile" data-sitekey="${escapeHtml(TURNSTILE_SITE_KEY)}" data-action="server_access" data-theme="dark"></div>
</div>
<button type="submit">Verify &amp; Continue</button>
</form>
</main>
</body>
</html>`);
}

// This is the only public verification endpoint. The token is verified
// server-side with Cloudflare before a signed HttpOnly session cookie is set.
app.post('/__cf_verify', async (req, res) => {
    if (!TURNSTILE_SITE_KEY || !TURNSTILE_SECRET_KEY) {
        return res.status(503).send('Cloudflare Turnstile is not configured on the server.');
    }

    const token = req.body && req.body['cf-turnstile-response'];
    const redirectTo = req.body && req.body.redirect;

    if (typeof token !== 'string' || token.length < 10 || token.length > 2048) {
        return renderTurnstileChallenge(req, res, redirectTo, 'Please complete the Cloudflare verification.');
    }

    try {
        const body = new URLSearchParams();
        body.set('secret', TURNSTILE_SECRET_KEY);
        body.set('response', token);

        const verifyResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body
        });

        if (!verifyResponse.ok) {
            return res.status(502).send('Cloudflare verification service is temporarily unavailable. Please try again.');
        }

        const verification = await verifyResponse.json();
        const requestHostname = String(req.hostname || '').toLowerCase();
        const verifiedHostname = String(verification.hostname || '').toLowerCase();

        if (!verification.success ||
            verification.action !== 'server_access' ||
            !verifiedHostname ||
            verifiedHostname !== requestHostname) {
            return renderTurnstileChallenge(req, res, redirectTo, 'Verification failed. Please try again.');
        }

        const expiresAt = Date.now() + TURNSTILE_SESSION_MS;
        const signedValue = expiresAt + '.' + createTurnstileCookieSignature(expiresAt);
        const secureFlag = (process.env.NODE_ENV === 'production' || req.secure) ? '; Secure' : '';

        res.setHeader('Set-Cookie',
            TURNSTILE_COOKIE_NAME + '=' + encodeURIComponent(signedValue) +
            '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
            Math.floor(TURNSTILE_SESSION_MS / 1000) + secureFlag
        );

        const safeRedirect = typeof redirectTo === 'string' &&
            redirectTo.startsWith('/') && !redirectTo.startsWith('//')
            ? redirectTo : '/';
        return res.redirect(303, safeRedirect);
    } catch (error) {
        console.error('[TURNSTILE] Verification request failed:', error.message);
        return res.status(502).send('Cloudflare verification failed temporarily. Please try again.');
    }
});

// Only the dedicated API Payment endpoint is exempt from Turnstile.
// Invoice payment routes remain protected by the global verification gate.
function isApiPaymentRequest(req) {
    const candidates = [req.originalUrl, req.url, req.path]
        .filter(value => typeof value === 'string' && value.length > 0);

    return candidates.some(value => {
        const pathname = value.split('?')[0].replace(/\/+$/, '') || '/';
        return pathname === '/api/payment';
    });
}

// Global gate: placed before every application route and static file.
app.use((req, res, next) => {
    // API Payment has API-key validation and a dedicated rate limiter.
    // No Cloudflare verification is applied to this endpoint only.
    if (isApiPaymentRequest(req) && (req.method === 'GET' || req.method === 'POST')) {
        res.set('X-Cloudflare-Verification', 'bypassed-api-payment');
        return next();
    }

    // Telegram server-to-server webhook has its own mandatory secret-token validation.
    if (req.method === 'POST' && req.path === '/api/tg/webhook') {
        return next();
    }

    if (!TURNSTILE_SITE_KEY || !TURNSTILE_SECRET_KEY) {
        return res.status(503).json({
            success: false,
            verification_required: true,
            message: 'Cloudflare Turnstile is not configured on the server.'
        });
    }

    if (isTurnstileCookieValid(req)) {
        return next();
    }

    if ((req.method === 'GET' || req.method === 'HEAD') &&
        req.accepts('html')) {
        return renderTurnstileChallenge(req, res, req.originalUrl, null);
    }

    res.set('Cache-Control', 'no-store');
    return res.status(403).json({
        success: false,
        verification_required: true,
        message: 'Cloudflare verification is required. Open the website and complete verification first.'
    });
});

const PORT = process.env.PORT || 3000;
const ADMIN_WALLET_ID = process.env.ADMIN_WALLET_ID;
const SETUP_SECRET = process.env.SETUP_SECRET;

// Global OTP & TG ID Stores
global.loginOtpStore = new Map();
global.regOtpStore = new Map();
global.resetOtpStore = new Map();
global.tgIdStore = new Map();
global.emailOtpStore = new Map();

const MONGO_URI = process.env.MONGODB_URI;

// =========================================================
// Mask an admin ID for display
// =========================================================
function maskAdminId(adminId) {
    if (!adminId || typeof adminId !== 'string') return 'unknown';
    const id = adminId.trim();
    if (id.length <= 4) {
        return '*'.repeat(id.length || 4);
    }
    const firstTwo = id.slice(0, 2);
    const lastTwo = id.slice(-2);
    const maskLength = Math.max(id.length - 4, 3);
    return firstTwo + '*'.repeat(maskLength) + lastTwo;
}

// =========================================================
// Timing-safe secret comparison
// =========================================================
function safeCompareSecret(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) {
        crypto.timingSafeEqual(b, b);
        return false;
    }
    try {
        return crypto.timingSafeEqual(a, b);
    } catch {
        return false;
    }
}

// =========================================================
// Extract setup secret WITHOUT ever logging it
// =========================================================
function extractSetupSecret(req) {
    // Accept the setup secret only from the dedicated HTTP header.
    // Never read it from URL query parameters or request bodies.
    const headerSecret = req.headers['x-setup-secret'];
    if (typeof headerSecret === 'string' && headerSecret.trim().length > 0) {
        return headerSecret.trim();
    }
    return null;
}

// =========================================================
// Safe logging — never prints the secret
// =========================================================
function logSetupAttempt(tag, req, success, reason) {
    const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
    const source = req.headers['x-setup-secret'] ? 'header' : 'none';
    const status = success ? '✅' : '❌';
    console.log(`[${new Date().toISOString()}] [${tag}] ${status} IP: ${ip} | Source: ${source} | ${reason}`);
}

// =========================================================
// MongoDB Connection with Global Cache
// =========================================================
let cached = global.mongoose;

if (!cached) {
    cached = global.mongoose = { conn: null, promise: null };
}

async function connectDB() {
    if (cached.conn && mongoose.connection.readyState === 1) {
        return cached.conn;
    }

    if (!cached.promise) {
        const opts = {
            bufferCommands: false,
            serverSelectionTimeoutMS: 10000,
            socketTimeoutMS: 45000,
            connectTimeoutMS: 10000,
            family: 4,
            maxPoolSize: 10,
            minPoolSize: 1,
            retryWrites: true,
            retryReads: true
        };

        console.log('🔌 Connecting to MongoDB...');

        cached.promise = mongoose.connect(MONGO_URI, opts)
            .then((mongooseInstance) => {
                console.log('✅ MongoDB Connected');
                return mongooseInstance;
            })
            .catch((err) => {
                console.error('❌ MongoDB Connection Error:', err.message);
                cached.promise = null;
                cached.conn = null;
                throw err;
            });
    }

    try {
        cached.conn = await cached.promise;
    } catch (err) {
        cached.promise = null;
        cached.conn = null;
        throw err;
    }

    return cached.conn;
}

// =========================================================
// DB Connection Middleware
// =========================================================
const dbConnectMiddleware = async (req, res, next) => {
    try {
        await connectDB();
        next();
    } catch (error) {
        console.error('❌ DB Middleware Error:', error.message);
        return res.status(200).json({
            success: false,
            message: 'Database connection failed. Please try again in a moment.'
        });
    }
};

// =========================================================
// Referral CORS Middleware
// =========================================================
const referralCorsMiddleware = (req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Auth-Token, X-Setup-Secret, X-HTTP-Method-Override');
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Access-Control-Expose-Headers', 'Authorization, X-Auth-Token');

    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    next();
};

app.use('/referral', referralCorsMiddleware);
app.use('/api', dbConnectMiddleware);
app.use('/referral', dbConnectMiddleware);


// =========================================================
// PUBLIC PAYMENT API RATE LIMIT — 1 REQUEST / 5 SECONDS
// Shared MongoDB state keeps the limit consistent across Vercel instances.
// The API key is hashed before storage; raw credentials are never persisted.
// =========================================================
let apiRateLimitIndexPromise = null;

const publicPaymentApiRateLimit = async (req, res, next) => {
    // The limiter is mounted at /api/payment; limit only its root API endpoint.
    if (req.path !== '/' || req.method === 'OPTIONS') return next();

    try {
        const suppliedKey = req.body?.api_key || req.query?.api_key || req.headers['x-api-key'];
        const clientIdentity = suppliedKey
            ? 'key:' + String(suppliedKey)
            : 'ip:' + String(req.ip || req.socket?.remoteAddress || 'unknown');
        const rateLimitId = crypto.createHash('sha256').update(clientIdentity).digest('hex');
        const now = Date.now();
        const nextAllowedAt = now + 5000;
        const collection = mongoose.connection.collection('public_payment_api_rate_limits');

        if (!apiRateLimitIndexPromise) {
            apiRateLimitIndexPromise = collection.createIndex(
                { expiresAt: 1 },
                { expireAfterSeconds: 0 }
            ).catch(error => {
                console.error('[API RATE LIMIT] TTL index setup failed:', error.message);
            });
        }
        await apiRateLimitIndexPromise;

        const update = [
            { $set: { nextAllowedAt: { $ifNull: ['$nextAllowedAt', 0] } } },
            {
                $set: {
                    allowed: { $lte: ['$nextAllowedAt', now] },
                    nextAllowedAt: {
                        $cond: [
                            { $lte: ['$nextAllowedAt', now] },
                            nextAllowedAt,
                            '$nextAllowedAt'
                        ]
                    },
                    expiresAt: new Date(now + 10 * 60 * 1000)
                }
            }
        ];

        let result;
        try {
            result = await collection.findOneAndUpdate(
                { _id: rateLimitId },
                update,
                { upsert: true, returnDocument: 'after' }
            );
        } catch (error) {
            // A concurrent first request may race to create the same _id.
            if (error.code !== 11000) throw error;
            result = await collection.findOneAndUpdate(
                { _id: rateLimitId },
                update,
                { upsert: false, returnDocument: 'after' }
            );
        }

        const record = result && result.value ? result.value : result;
        if (!record || record.allowed !== true) {
            const retryAfter = Math.max(
                1,
                Math.ceil((((record && record.nextAllowedAt) || nextAllowedAt) - Date.now()) / 1000)
            );
            res.set('Retry-After', String(retryAfter));
            return res.status(429).json({
                success: false,
                ok: false,
                error: 'RATE_LIMIT_EXCEEDED',
                message: 'Only one API request is allowed every 5 seconds.',
                retry_after: retryAfter
            });
        }

        res.set('X-RateLimit-Limit', '1');
        res.set('X-RateLimit-Window', '5 seconds');
        return next();
    } catch (error) {
        console.error('[API RATE LIMIT] Middleware Error:', error.message);
        return res.status(503).json({
            success: false,
            ok: false,
            message: 'API rate limiter is temporarily unavailable. Please retry shortly.'
        });
    }
};

app.use('/api/payment', publicPaymentApiRateLimit);



// ============================================================
// POST /setup-admin — Create FIRST admin using SECRET KEY
// ============================================================
const setupAdminHandler = async (req, res) => {
    try {
        await connectDB();

        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({
                success: false,
                message: 'MongoDB not connected yet. Try again in 5 seconds.',
                readyState: mongoose.connection.readyState
            });
        }

        // Secret check
        if (!SETUP_SECRET) {
            console.error('❌ [SETUP-ADMIN] SETUP_SECRET not configured.');
            return res.status(500).json({
                success: false,
                message: 'Setup secret is not configured on the server.',
                hint: 'Add SETUP_SECRET=your_secret_value to your environment variables and redeploy.'
            });
        }

        const providedSecret = extractSetupSecret(req);

        if (!providedSecret) {
            logSetupAttempt('SETUP-ADMIN', req, false, 'No secret provided');
            return res.status(403).json({
                success: false,
                message: '❌ Secret key required.',
                hint: 'Send the X-Setup-Secret HTTP header.'
            });
        }

        if (!safeCompareSecret(providedSecret, SETUP_SECRET)) {
            logSetupAttempt('SETUP-ADMIN', req, false, 'Invalid secret');
            return res.status(403).json({
                success: false,
                message: '❌ Invalid secret key.'
            });
        }

        logSetupAttempt('SETUP-ADMIN', req, true, 'Secret verified');

        const Admin = require('./models/Admin');
        const User = require('./models/User');

        const existingAdminCount = await Admin.countDocuments({});
        if (existingAdminCount > 0) {
            const existingAdmin = await Admin.findOne({})
                .select('adminId fullName role mobile createdAt')
                .lean();

            console.warn(`[SETUP-ADMIN] Blocked — admin exists: ${maskAdminId(existingAdmin?.adminId)}`);

            return res.status(403).json({
                success: false,
                locked: true,
                message: '🔒 Admin setup is locked. An admin already exists in the system.',
                hint: 'To reset, use /reset-admin first. Then call /setup-admin again.',
                existingAdmin: {
                    adminId: maskAdminId(existingAdmin?.adminId),
                    role: existingAdmin?.role || 'unknown',
                    createdAt: existingAdmin?.createdAt || null
                }
            });
        }

        const targetMobileRaw =
            (req.body && req.body.mobile) ||
            (req.query && req.query.mobile) ||
            null;
        const targetMobile = targetMobileRaw ? String(targetMobileRaw).trim() : null;

        let currentUser = null;

        if (targetMobile) {
            if (!/^[0-9]{10}$/.test(targetMobile)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid mobile — must be 10 digits.'
                });
            }
            currentUser = await User.findOne({ mobile: targetMobile, isDeleted: false }).select('+password');
            if (!currentUser) {
                return res.status(404).json({
                    success: false,
                    message: `No active user found with mobile ${targetMobile}.`
                });
            }
        } else {
            currentUser = await User.findOne({
                isDeleted: false,
                isBlocked: false
            })
            .sort({ createdAt: 1 })
            .select('+password');

            if (!currentUser) {
                return res.status(404).json({
                    success: false,
                    message: 'No active user found in the database.',
                    hint: 'Register a user first, OR provide mobile to specify which user becomes admin.'
                });
            }
        }

        if (currentUser.isDeleted) {
            return res.status(403).json({ success: false, message: 'This user account has been deleted.' });
        }
        if (currentUser.isBlocked) {
            return res.status(403).json({ success: false, message: 'This user account is blocked.' });
        }

        if (!currentUser.walletId || String(currentUser.walletId).trim() === '') {
            return res.status(400).json({
                success: false,
                message: 'Selected user has no Wallet ID. Cannot create admin without it.'
            });
        }

        const rawWalletId = String(currentUser.walletId).trim();
        const adminId = rawWalletId.toLowerCase();
        const adminWalletId = rawWalletId.toUpperCase();

        const plainPassword = currentUser.password;
        if (!plainPassword) {
            return res.status(400).json({
                success: false,
                message: 'Selected user has no password set. Please set one first.'
            });
        }

        const raceCheck = await Admin.findOne({
            $or: [{ adminId }, { mobile: currentUser.mobile }]
        });
        if (raceCheck) {
            return res.status(409).json({
                success: false,
                message: 'An admin with this ID / mobile already exists. /setup-admin is locked.',
                existingAdmin: {
                    adminId: maskAdminId(raceCheck.adminId),
                    role: raceCheck.role
                }
            });
        }

        const admin = new Admin({
            adminId: adminId,
            walletId: adminWalletId,
            password: plainPassword,
            fullName: currentUser.fullName,
            mobile: currentUser.mobile,
            telegramId: currentUser.telegramId || undefined,
            email: currentUser.email,
            role: 'super_admin',
            isActive: true,
            isBlocked: false,
            createdBy: 'setup-admin-route'
        });

        await admin.save();

        if (!currentUser.isAdmin) {
            currentUser.isAdmin = true;
            await currentUser.save();
        }

        console.log(`✅ [SETUP-ADMIN] super_admin created: ${maskAdminId(admin.adminId)}`);

        return res.json({
            success: true,
            message: '✅ First admin (super_admin) created successfully.',
            sourceUser: {
                fullName: currentUser.fullName,
                mobile: currentUser.mobile,
                email: currentUser.email,
                walletId: currentUser.walletId
            },
            admin: {
                adminId: admin.adminId,
                fullName: admin.fullName,
                mobile: admin.mobile,
                telegramId: admin.telegramId,
                walletId: admin.walletId,
                email: admin.email,
                role: admin.role,
                createdAt: admin.createdAt
            },
            credentials: {
                adminId: admin.adminId,
                mobile: admin.mobile,
                telegramId: admin.telegramId || 'not set',
                walletId: admin.walletId,
                password: '(same as the selected user\'s password)'
            },
            nextSteps: [
                '1. Go to /admin or /rohit (admin panel)',
                '2. Enter your pattern (ADMIN_PATTERN env)',
                `3. Login via Mobile: ${admin.mobile}`,
                `   OR Telegram ID: ${admin.telegramId || 'not set'}`,
                `   OR Wallet ID: ${admin.walletId}`,
                '4. Password: the selected user\'s existing password',
                '5. ⚠️ Change the password from admin settings after first login.'
            ],
            securityNote: '🔐 Keep your SETUP_SECRET safe.'
        });

    } catch (err) {
        console.error('❌ /setup-admin error:', err.message);

        if (err.code === 11000) {
            return res.status(409).json({
                success: false,
                message: 'An admin with this ID / mobile / telegram / wallet already exists. /setup-admin is now locked.'
            });
        }

        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
};

app.post('/setup-admin', setupAdminHandler);
// GET is intentionally not supported for admin setup.

// ============================================================
// POST /reset-admin — Wipe ALL admins (no new admin created)
// ============================================================
const resetAdminHandler = async (req, res) => {
    try {
        await connectDB();

        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({
                success: false,
                message: 'MongoDB not connected yet. Try again in 5 seconds.',
                readyState: mongoose.connection.readyState
            });
        }

        if (!SETUP_SECRET) {
            console.error('❌ [RESET-ADMIN] SETUP_SECRET not configured.');
            return res.status(500).json({
                success: false,
                message: 'Setup secret is not configured on the server.',
                hint: 'Add SETUP_SECRET=your_secret_value to your environment variables and redeploy.'
            });
        }

        const providedSecret = extractSetupSecret(req);

        if (!providedSecret) {
            logSetupAttempt('RESET-ADMIN', req, false, 'No secret provided');
            return res.status(403).json({
                success: false,
                message: '❌ Secret key required.',
                hint: 'Send the X-Setup-Secret HTTP header.'
            });
        }

        if (!safeCompareSecret(providedSecret, SETUP_SECRET)) {
            logSetupAttempt('RESET-ADMIN', req, false, 'Invalid secret');
            return res.status(403).json({
                success: false,
                message: '❌ Invalid secret key.'
            });
        }

        const confirmRaw =
            (req.body && req.body.confirm) ||
            (req.query && req.query.confirm) ||
            '';
        const confirm = String(confirmRaw).toUpperCase();

        if (confirm !== 'YES') {
            logSetupAttempt('RESET-ADMIN', req, false, 'Missing confirm=YES');
            return res.status(400).json({
                success: false,
                message: '⚠️ Confirmation required. This will DELETE all admins.',
                hint: 'Send confirm=YES (body or query) to proceed.'
            });
        }

        logSetupAttempt('RESET-ADMIN', req, true, 'Secret + confirm verified');

        const Admin = require('./models/Admin');

        const existingAdmins = await Admin.find({})
            .select('adminId fullName role mobile telegramId walletId createdAt')
            .lean();

        const maskedExisting = existingAdmins.map(a => ({
            adminId: maskAdminId(a.adminId),
            role: a.role || 'unknown',
            createdAt: a.createdAt || null
        }));

        const deletedCount = existingAdmins.length;

        let deleted = 0;
        if (deletedCount > 0) {
            const delResult = await Admin.deleteMany({});
            deleted = delResult.deletedCount || 0;
            console.log(`🗑️  [RESET-ADMIN] Deleted ${deleted} admin(s).`);
        }

        return res.json({
            success: true,
            message: deleted > 0
                ? `✅ Reset successful. Deleted ${deleted} admin(s). Call /setup-admin to create a fresh admin.`
                : 'ℹ️ Reset complete. No admins existed to delete. Call /setup-admin to create a fresh admin.',
            deletedAdminsCount: deleted,
            deletedAdmins: maskedExisting,
            nextSteps: [
                '1. All admin accounts have been removed.',
                '2. Now call POST /setup-admin with X-Setup-Secret header to create a new super_admin.',
                '3. Example: { "mobile": "9477379243" }',
                '4. Then login to /admin with that user\'s credentials.'
            ],
            securityNote: '🔐 /reset-admin does NOT create any admin.'
        });

    } catch (err) {
        console.error('❌ /reset-admin error:', err.message);

        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
};

app.post('/reset-admin', resetAdminHandler);
// GET is intentionally not supported for destructive admin reset.

// ⚠️ TEMPORARY DEBUG ROUTE — Delete after use
app.get('/referral-test', (req, res) => {
    res.json({ success: true, message: 'Referral route is reachable' });
});

// ==================== ALL API ROUTES ====================
app.use('/api/auth', require('./routes/auth'));
app.use('/referral', require('./routes/referral'));
app.use('/api/check-status', require('./routes/check-status'));
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/withdraw-settings', require('./routes/withdraw-settings'));
app.use('/api/deposit', require('./routes/deposit'));
app.use('/api/invoice-payment', require('./routes/invoice-payment'));
app.use('/api/admin-invoice', require('./routes/admin-invoice'));
app.use('/api/transfer', require('./routes/transfer'));
app.use('/api/payment', require('./routes/payment'));
app.use('/api/lifafa', require('./routes/lifafa'));
app.use('/api/gift', require('./routes/giftCode'));
app.use('/api/pin', require('./routes/pin'));
app.use('/api/profile', require('./routes/profile'));
app.use('/api/tg', require('./routes/tg'));
app.use('/api/games', require('./routes/games'));
app.use('/api/api-key', require('./routes/api-key'));
app.use('/api/withdraw', require('./routes/withdraw'));
app.use('/api/lifafa-mgmt', require('./routes/lifafa-mgmt'));
app.use('/api/gift-mgmt', require('./routes/gift-mgmt'));
app.use('/ai', require('./routes/ai'));

console.log('✅ All API Routes Loaded');

// ==================== STATIC FILES ====================
app.use(express.static(path.join(__dirname, 'public'), {
    extensions: ['html'],
    index: false
}));

// ==================== ROOT & INDEX ====================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/index', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/index.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ==================== HTML ROUTES ====================
app.get('/refer', (req, res) => res.sendFile(path.join(__dirname, 'public', 'refer.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'rohit.html')));
app.get('/universe-wallet.apk', (req, res) => res.sendFile(path.join(__dirname, 'public', 'universe-wallet.apk')));
app.get('/ai', (req, res) => res.sendFile(path.join(__dirname, 'public', 'ai.html')));
app.get('/a', (req, res) => res.sendFile(path.join(__dirname, 'public', 'a.html')));
app.get('/download', (req, res) => res.sendFile(path.join(__dirname, 'public', 'download.html')));
app.get('/refund', (req, res) => res.sendFile(path.join(__dirname, 'public', 'refund.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));
app.get('/pin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pin.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/profile', (req, res) => res.sendFile(path.join(__dirname, 'public', 'profile.html')));
app.get('/transfer', (req, res) => res.sendFile(path.join(__dirname, 'public', 'transfer.html')));
app.get('/bulk', (req, res) => res.sendFile(path.join(__dirname, 'public', 'bulk.html')));
app.get('/deposit', (req, res) => res.sendFile(path.join(__dirname, 'public', 'deposit.html')));
app.get('/withdraw', (req, res) => res.sendFile(path.join(__dirname, 'public', 'withdraw.html')));
app.get('/transactions', (req, res) => res.sendFile(path.join(__dirname, 'public', 'transactions.html')));
app.get('/recent-transactions', (req, res) => res.sendFile(path.join(__dirname, 'public', 'recent-transactions.html')));
app.get('/lifafa', (req, res) => res.sendFile(path.join(__dirname, 'public', 'lifafa.html')));
app.get('/my-lifafa', (req, res) => res.sendFile(path.join(__dirname, 'public', 'my-lifafa.html')));
app.get('/invoice', (req, res) => res.sendFile(path.join(__dirname, 'public', 'invoice.html')));
app.get('/invoice-pay', (req, res) => res.sendFile(path.join(__dirname, 'public', 'invoice-pay.html')));
app.get('/gift', (req, res) => res.sendFile(path.join(__dirname, 'public', 'gift.html')));
app.get('/forgot-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgot-password.html')));
app.get('/game', (req, res) => res.sendFile(path.join(__dirname, 'public', 'game.html')));
app.get('/game-settings', (req, res) => res.sendFile(path.join(__dirname, 'public', 'game-settings.html')));
app.get('/more', (req, res) => res.sendFile(path.join(__dirname, 'public', 'more.html')));
app.get('/tg', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tg.html')));
app.get('/api', (req, res) => res.sendFile(path.join(__dirname, 'public', 'api.html')));
app.get('/txn', (req, res) => res.sendFile(path.join(__dirname, 'public', 'txn.html')));
app.get('/qr', (req, res) => res.sendFile(path.join(__dirname, 'public', 'qr.html')));

// Admin Pages
app.get('/rohit', (req, res) => res.sendFile(path.join(__dirname, 'public', 'rohit.html')));
app.get('/admin-settings', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-settings.html')));
app.get('/admin-users', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-users.html')));
app.get('/admin-gift', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-gift.html')));
app.get('/admin-lifafa', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-lifafa.html')));
app.get('/admin-adjust', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-adjust.html')));
app.get('/admin-withdraw', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-withdraw.html')));
app.get('/admin-deposit', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-deposit.html')));
app.get('/admin-transactions', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-transactions.html')));
app.get('/admin-invoice', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-invoice.html')));

// Games Pages
app.get('/normal', (req, res) => res.sendFile(path.join(__dirname, 'public', 'normal.html')));
app.get('/dice', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dice.html')));
app.get('/toss', (req, res) => res.sendFile(path.join(__dirname, 'public', 'toss.html')));
app.get('/scratch', (req, res) => res.sendFile(path.join(__dirname, 'public', 'scratch.html')));

// ==================== FALLBACK ROUTE (SPA) ====================
app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) {
        return res.status(404).json({ success: false, message: 'API Endpoint Not Found' });
    }
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ==================== ERROR HANDLER ====================
app.use((err, req, res, next) => {
    console.error('❌ Unhandled Error:', err.message);
    res.status(200).json({ success: false, message: 'Something went wrong. Please try again.' });
});

// ==================== CLEANUP CRON JOBS ====================
const Invoice = require('./models/Invoice');

setInterval(async () => {
    try {
        const result = await Invoice.cleanupExpired();
        if (result.modifiedCount > 0) {
            console.log(`🧹 Cleaned up ${result.modifiedCount} expired invoices`);
        }
    } catch (error) {
        console.error('❌ Cleanup cron error:', error.message);
    }
}, 5 * 60 * 1000);

setInterval(() => {
    try {
        if (global.tgIdStore) {
            const now = Date.now();
            let deletedCount = 0;
            for (const [key, value] of global.tgIdStore.entries()) {
                if (value.expires && value.expires < now) {
                    global.tgIdStore.delete(key);
                    deletedCount++;
                }
            }
            if (deletedCount > 0) {
                console.log(`🧹 Cleaned up ${deletedCount} expired TG ID sessions`);
            }
        }
    } catch (error) {
        console.error('❌ TG ID cleanup error:', error.message);
    }
}, 2 * 60 * 1000);

setInterval(() => {
    try {
        if (global.emailOtpStore) {
            const now = Date.now();
            let deletedCount = 0;
            for (const [key, value] of global.emailOtpStore.entries()) {
                if (value.expires && value.expires < now) {
                    global.emailOtpStore.delete(key);
                    deletedCount++;
                }
            }
            if (deletedCount > 0) {
                console.log(`🧹 Cleaned up ${deletedCount} expired email OTP sessions`);
            }
        }
    } catch (error) {
        console.error('❌ Email OTP cleanup error:', error.message);
    }
}, 5 * 60 * 1000);

// ==================== START SERVER ====================
if (!process.env.VERCEL) {
    app.listen(PORT, "0.0.0.0", () => {
        console.log(`🚀 Server Running On Port ${PORT}`);
        console.log(`📌 Admin Wallet ID: ${ADMIN_WALLET_ID}`);
        console.log(`🔐 /setup-admin: ACTIVE`);
        console.log(`⚠️  /reset-admin: ACTIVE`);
        console.log(`⚠️  SETUP_SECRET: ${SETUP_SECRET ? 'YES ✅' : 'NO ❌'}`);
    });
}

module.exports = app;