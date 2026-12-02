// FILE: routes/tg.js
const express = require('express');
const router = express.Router();
const axios = require('axios');
const User = require('../models/User');
const crypto = require('crypto');
const { auth } = require('../middleware/auth');
require('dotenv').config();

// ============================================================
// TELEGRAM - UNIVERSAL WALLET BACKEND ROUTES
// ============================================================

// Telegram Bot Configuration from .env
const BOT_TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME;
const ADMIN_TELEGRAM_ID = process.env.ADMIN_TG_ID;
const SETUP_SECRET = process.env.SETUP_SECRET;
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET ||
    (BOT_TOKEN ? crypto.createHash('sha256').update(BOT_TOKEN + ':universe-wallet-webhook').digest('hex') : null);

function safeSecretMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
    const providedBuffer = Buffer.from(provided);
    const expectedBuffer = Buffer.from(expected);
    return providedBuffer.length === expectedBuffer.length &&
        crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

// ============================================================
// COLOR CONSTANTS FOR CONSOLE LOGS
// ============================================================
const COLORS = {
    GREEN: '\x1b[32m',
    RED: '\x1b[31m',
    BLUE: '\x1b[34m',
    RESET: '\x1b[0m'
};

// ============================================================
// COLORED CONSOLE LOGS
// ============================================================
function logSuccess(message) {
    console.log(`${COLORS.GREEN}✅ ${message}${COLORS.RESET}`);
}

function logError(message) {
    console.log(`${COLORS.RED}❌ ${message}${COLORS.RESET}`);
}

function logInfo(message) {
    console.log(`${COLORS.BLUE}📌 ${message}${COLORS.RESET}`);
}

// In-Memory OTP Store (Use Redis In Production)
const otpStore = new Map();

// ============================================================
// HELPER: SEND MESSAGE VIA TELEGRAM
// ============================================================
async function sendTelegramMessage(chatId, message) {
    return new Promise((resolve) => {
        const https = require('https');
        const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
        const data = JSON.stringify({
            chat_id: chatId,
            text: message,
            parse_mode: 'HTML'
        });
        
        const request = https.request(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(data)
            }
        }, (res) => {
            let responseData = '';
            res.on('data', (chunk) => responseData += chunk);
            res.on('end', () => {
                try {
                    const result = JSON.parse(responseData);
                    if (result.ok) {
                        logSuccess(`Telegram Message Sent To ${chatId}`);
                    } else {
                        logError(`Telegram Error: ${result.description}`);
                    }
                    resolve({ success: result.ok, error: result.description });
                } catch (e) {
                    logError(`Parse Error: ${e.message}`);
                    resolve({ success: false, error: e.message });
                }
            });
        });
        
        request.on('error', (error) => {
            logError(`Request Error: ${error.message}`);
            resolve({ success: false, error: error.message });
        });
        
        request.write(data);
        request.end();
    });
}

// ============================================================
// HELPER: GENERATE OTP (6-DIGIT)
// ============================================================
function generateOTP() {
    return crypto.randomInt(100000, 999999).toString();
}

// ============================================================
// HELPER: GET CURRENT TIME IN IST
// ============================================================
function getCurrentDateTime() {
    const now = new Date();
    const options = {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    };
    return now.toLocaleString('en-IN', options);
}

// ============================================================
// ROUTE: GET TELEGRAM STATUS
// ============================================================
router.get('/status', auth, async (req, res) => {
    try {
        logInfo('Getting Telegram Status...');
        const user = req.user;

        logSuccess(`Telegram Status: ${user.telegramId || 'Not Linked'}`);
        res.json({
            success: true,
            telegramId: user.telegramId || null,
            linked: !!user.telegramId,
        });
    } catch (error) {
        logError(`Status Error: ${error.message}`);
        res.status(401).json({
            success: false,
            message: error.message || 'Unauthorized Access',
        });
    }
});

// ============================================================
// ROUTE: SEND OTP TO TELEGRAM
// ============================================================
router.post('/send-otp', auth, async (req, res) => {
    try {
        const { telegramId } = req.body;
        const dateTime = getCurrentDateTime();
        logInfo(`Sending OTP To Telegram Id: ${telegramId}`);

        if (!telegramId || !/^\d{10}$/.test(telegramId)) {
            logError(`Invalid Telegram Id Format: ${telegramId}`);
            return res.status(400).json({
                success: false,
                message: 'Invalid Telegram Id Format — Expected 10 Digits',
            });
        }

        const user = req.user;

        if (user.telegramId) {
            logError(`Telegram Already Linked For User: ${user._id}`);
            return res.status(400).json({
                success: false,
                message: 'Telegram Already Linked To This Account',
            });
        }

        const otp = generateOTP();
        const expiresAt = Date.now() + 5 * 60 * 1000;

        otpStore.set(telegramId, {
            otp,
            expiresAt,
            userId: user._id.toString(),
        });

        setTimeout(() => {
            if (otpStore.get(telegramId)?.otp === otp) {
                otpStore.delete(telegramId);
                logInfo(`Cleaned Expired OTP For ${telegramId}`);
            }
        }, 5 * 60 * 1000);

        logInfo(`OTP Generated For ${telegramId}`);

        const otpMessage = 
`OTP Section

Dear ${user.fullName}, Your One Time Password Has Been Generated.

Your OTP: ${otp}
Validity: 5 Minutes
Purpose: Telegram Linking
Date: ${dateTime}

Do Not Share This OTP With Anyone.`;

        const result = await sendTelegramMessage(telegramId, otpMessage);

        if (!result.success) {
            logError(`Failed To Send OTP Via Telegram: ${result.error}`);
            return res.status(500).json({
                success: false,
                message: 'Failed To Send OTP. Please Make Sure You Have Started The Bot And Try Again.'
            });
        }

        logSuccess(`OTP Sent Successfully To ${telegramId}`);

        res.json({
            success: true,
            message: 'OTP Sent Successfully To Your Telegram',
        });
    } catch (error) {
        logError(`Send OTP Error: ${error.message}`);
        res.status(500).json({
            success: false,
            message: error.message || 'Failed To Send OTP — Please Try Again',
        });
    }
});

// ============================================================
// ROUTE: VERIFY OTP & LINK TELEGRAM
// ============================================================
router.post('/verify-otp', auth, async (req, res) => {
    try {
        const { telegramId, otp } = req.body;
        const dateTime = getCurrentDateTime();
        logInfo(`Verifying OTP For Telegram Id: ${telegramId}`);

        if (!telegramId || !otp) {
            logError('Missing Telegram Id Or OTP');
            return res.status(400).json({
                success: false,
                message: 'Missing Telegram Id Or OTP',
            });
        }

        const storedData = otpStore.get(telegramId);
        if (!storedData) {
            logError(`No OTP Found For ${telegramId}`);
            return res.status(400).json({
                success: false,
                message: 'No OTP Found For This Telegram Id — Please Request A New OTP',
            });
        }

        if (storedData.userId !== req.user._id.toString()) {
            return res.status(403).json({
                success: false,
                message: 'This OTP Does Not Belong To The Authenticated Account'
            });
        }

        if (Date.now() > storedData.expiresAt) {
            otpStore.delete(telegramId);
            logError(`OTP Expired For ${telegramId}`);
            return res.status(400).json({
                success: false,
                message: 'OTP Expired — Please Request A New OTP',
            });
        }

        if (storedData.otp !== otp) {
            logError(`Incorrect OTP For ${telegramId}`);
            return res.status(400).json({
                success: false,
                message: 'Incorrect OTP — Please Try Again',
            });
        }

        const user = req.user;

        const existingUser = await User.findOne({ telegramId });
        if (existingUser && existingUser._id.toString() !== user._id.toString()) {
            logError(`Telegram Id Already Linked To Another User: ${telegramId}`);
            return res.status(400).json({
                success: false,
                message: 'This Telegram Account Is Already Linked To Another User',
            });
        }

        user.telegramId = telegramId;
        await user.save();

        otpStore.delete(telegramId);

        logSuccess(`Telegram Linked Successfully For User: ${user.fullName || user._id}`);

        const confirmMessage = 
`Telegram Linked

Dear ${user.fullName}, Your Telegram Account Has Been Successfully Linked.

Telegram Id: ${telegramId}
Date: ${dateTime}

You Can Now Receive Notifications.`;

        await sendTelegramMessage(telegramId, confirmMessage);

        res.json({
            success: true,
            message: 'Telegram Linked Successfully',
            telegramId: user.telegramId,
        });
    } catch (error) {
        logError(`Verify OTP Error: ${error.message}`);
        res.status(500).json({
            success: false,
            message: error.message || 'Failed To Verify OTP — Please Try Again',
        });
    }
});

// ============================================================
// ROUTE: UNLINK TELEGRAM (NO OTP REQUIRED)
// ============================================================
router.post('/unlink', auth, async (req, res) => {
    try {
        logInfo('Unlinking Telegram...');
        const user = req.user;

        if (!user.telegramId) {
            logError('No Telegram Account To Unlink');
            return res.status(400).json({
                success: false,
                message: 'No Telegram Account To Unlink',
            });
        }

        const telegramId = user.telegramId;
        const dateTime = getCurrentDateTime();

        user.telegramId = null;
        await user.save();

        logSuccess(`Telegram Unlinked For User: ${user.fullName || user._id}`);

        const unlinkMessage = 
`Telegram Unlinked

Dear ${user.fullName}, Your Telegram Account Has Been Disconnected From Universal Wallet.

Telegram Id: ${telegramId}
Date: ${dateTime}

You Will No Longer Receive Alerts On This Account.`;

        await sendTelegramMessage(telegramId, unlinkMessage);

        res.json({
            success: true,
            message: 'Telegram Unlinked Successfully',
        });
    } catch (error) {
        logError(`Unlink Error: ${error.message}`);
        res.status(500).json({
            success: false,
            message: error.message || 'Failed To Unlink Telegram — Please Try Again',
        });
    }
});

// ============================================================
// ROUTE: WEBHOOK FOR TELEGRAM BOT
// ============================================================
router.post('/webhook', async (req, res) => {
    try {
        const webhookSecret = req.headers['x-telegram-bot-api-secret-token'];
        if (!TELEGRAM_WEBHOOK_SECRET || !safeSecretMatch(webhookSecret, TELEGRAM_WEBHOOK_SECRET)) {
            return res.sendStatus(401);
        }

        const { message } = req.body;
        if (!message) {
            return res.sendStatus(200);
        }

        const chatId = message.chat.id;
        const text = message.text || '';
        const dateTime = getCurrentDateTime();

        logInfo(`Received Message From ${chatId}: ${text}`);

        if (text.startsWith('/status')) {
            const user = await User.findOne({ telegramId: chatId.toString() });
            if (user) {
                const statusMessage = 
`Linked Status

Your Telegram Is Currently Linked To Universal Wallet.

User: ${user.fullName}
Wallet Id: ${user.walletId}
Telegram Id: ${chatId}

You Will Receive Real-Time Alerts Here.`;
                
                await sendTelegramMessage(chatId, statusMessage);
                logSuccess(`Status Message Sent To ${chatId} (Linked)`);
            } else {
                const notLinkedMessage = 
`Not Linked

Your Telegram Is Not Currently Linked To Any Universal Wallet Account.

To Link, Please Try To Contact Support Team.`;
                
                await sendTelegramMessage(chatId, notLinkedMessage);
                logInfo(`Status Message Sent To ${chatId} (Not Linked)`);
            }
        }

        res.sendStatus(200);
    } catch (error) {
        logError(`Webhook Error: ${error.message}`);
        res.sendStatus(500);
    }
});

// ============================================================
// ROUTE: SET WEBHOOK
// ============================================================
router.post('/set-webhook', async (req, res) => {
    try {
        if (!BOT_TOKEN) {
            return res.status(500).json({ success: false, message: 'BOT_TOKEN Is Not Configured' });
        }
        if (!SETUP_SECRET) {
            return res.status(503).json({ success: false, message: 'Webhook Admin Secret Is Not Configured' });
        }

        const providedSecret = req.headers['x-setup-secret'];
        if (!safeSecretMatch(providedSecret, SETUP_SECRET)) {
            return res.status(403).json({ success: false, message: 'Admin Authorization Required' });
        }

        if (!TELEGRAM_WEBHOOK_SECRET) {
            return res.status(503).json({ success: false, message: 'Telegram Webhook Secret Is Not Available' });
        }

        const baseUrl = (process.env.APP_URL || 'https://universal-wallet.vercel.app').replace(/\\/$/, '');
        const webhookUrl = `${baseUrl}/api/tg/webhook`;
        const response = await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
            url: webhookUrl,
            secret_token: TELEGRAM_WEBHOOK_SECRET
        });

        logSuccess('Telegram Webhook Set Successfully');
        return res.json({
            success: true,
            message: 'Webhook Set Successfully',
            data: response.data
        });
    } catch (error) {
        logError(`Set Webhook Error: ${error.message}`);
        return res.status(500).json({
            success: false,
            message: 'Failed To Set Webhook — Please Try Again'
        });
    }
});

// ============================================================
// ROUTE: CLEANUP EXPIRED OTPS
// ============================================================
router.post('/cleanup-otps', auth, (req, res) => {
    if (!req.user || !req.user.isAdmin) {
        return res.status(403).json({
            success: false,
            message: 'Admin Access Required'
        });
    }

    const now = Date.now();
    let telegramOtpCount = 0;
    let pinOtpCount = 0;
    let verifiedPinCount = 0;

    for (const [key, value] of otpStore.entries()) {
        if (!value || now > value.expiresAt) {
            otpStore.delete(key);
            telegramOtpCount++;
        }
    }

    if (global.pinOtpStore && typeof global.pinOtpStore.entries === 'function') {
        for (const [key, value] of global.pinOtpStore.entries()) {
            if (!value || now > value.expires) {
                global.pinOtpStore.delete(key);
                pinOtpCount++;
            }
        }
    }

    if (global.pinOtpVerifiedStore && typeof global.pinOtpVerifiedStore.entries === 'function') {
        for (const [key, value] of global.pinOtpVerifiedStore.entries()) {
            if (!value || now > value.expires) {
                global.pinOtpVerifiedStore.delete(key);
                verifiedPinCount++;
            }
        }
    }

    const count = telegramOtpCount + pinOtpCount + verifiedPinCount;
    logInfo(`Cleaned Up ${count} Expired OTP Records`);
    return res.json({
        success: true,
        message: `Cleaned Up ${count} Expired OTP Records`,
        count,
        details: {
            telegramOtps: telegramOtpCount,
            pinOtps: pinOtpCount,
            verifiedPinSessions: verifiedPinCount
        }
    });
});

module.exports = router;
