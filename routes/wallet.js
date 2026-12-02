// FILE: routes/wallet.js
const router = require('express').Router();
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Transaction = require('../models/Transaction');

const JWT_SECRET = process.env.JWT_SECRET;

// ==================== VERIFY TOKEN MIDDLEWARE ====================
const verifyToken = async (req, res, next) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) {
            return res.status(401).json({ success: false, message: 'No Token Provided' });
        }
        const decoded = jwt.verify(token, JWT_SECRET);
        const user = await User.findById(decoded.userId);
        if (!user) {
            return res.status(401).json({ success: false, message: 'User Not Found' });
        }
        req.user = user;
        next();
    } catch (error) {
        console.error('Token verification error:', error);
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: 'Invalid Token. Please Login Again.' });
        }
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: 'Token Expired. Please Login Again.' });
        }
        return res.status(500).json({ success: false, message: 'Authentication Error' });
    }
};

// ============================================
// HELPER: Determine Transaction Method
// ============================================
function getTransactionMethod(tx) {
    if (tx.metadata && tx.metadata.method) return tx.metadata.method;
    if (tx.type === 'api') return 'API Transfer';
    if (tx.type === 'invoice_pay_send' || tx.type === 'invoice_pay_receive' || 
        tx.type === 'invoice_payment' || tx.type === 'invoice_pay') return 'Invoice';
    if (tx.type === 'deposit') return 'Deposit';
    if (tx.type === 'withdraw' || tx.type === 'withdrawal') return 'Withdrawal';
    if (tx.type === 'admin_add' || tx.type === 'admin_deduct') return 'Admin';
    if (tx.type === 'game_win' || tx.type === 'game_loss') return 'Game';
    if (tx.type === 'lifafa_creation' || tx.type === 'lifafa_claim') return 'Lifafa';
    if (tx.type === 'gift') return 'Gift';

    // ✅ Referral bonuses
    if (tx.metadata && tx.metadata.transactionType === 'referral_bonus_received') return 'Referral';
    if (tx.metadata && tx.metadata.transactionType === 'referral_welcome_bonus') return 'Referral';
    if (tx.metadata && tx.metadata.transactionType === 'referral_bonus_force') return 'Referral';
    if (tx.metadata && tx.metadata.transactionType === 'referral_bonus_reversed') return 'Referral';

    return 'Transfer';
}

// ============================================
// HELPER: Determine Transaction Category
// ============================================
function getTransactionCategory(tx) {
    if (tx.metadata && tx.metadata.category) return tx.metadata.category;
    if (tx.type === 'transfer_send') return 'P2P sent';
    if (tx.type === 'transfer_receive') return 'P2P received';
    if (tx.type === 'api') return 'P2P';
    if (tx.type === 'invoice_pay_send') return 'Invoice sent';
    if (tx.type === 'invoice_pay_receive') return 'Invoice received';
    if (tx.type === 'deposit') return 'Deposit';
    if (tx.type === 'withdraw' || tx.type === 'withdrawal') return 'Withdrawal';
    if (tx.type === 'admin_add') return 'Admin credit';
    if (tx.type === 'admin_deduct') return 'Admin debit';
    if (tx.type === 'game_win') return 'Game win';
    if (tx.type === 'game_loss') return 'Game loss';
    if (tx.type === 'lifafa_creation') return 'Lifafa created';
    if (tx.type === 'lifafa_claim') return 'Lifafa claimed';
    if (tx.type === 'gift') return 'Gift';

    // ✅ Referral bonuses
    if (tx.metadata && tx.metadata.transactionType === 'referral_bonus_received') return 'Referral bonus';
    if (tx.metadata && tx.metadata.transactionType === 'referral_welcome_bonus') return 'Referral welcome';
    if (tx.metadata && tx.metadata.transactionType === 'referral_bonus_force') return 'Referral bonus (Admin)';
    if (tx.metadata && tx.metadata.transactionType === 'referral_bonus_reversed') return 'Referral reversed';

    return 'transfer';
}

// ============================================
// HELPER: Determine Gift Sub-Category
// ============================================
function getGiftSubCategory(tx, userId) {
    const uid = userId.toString();
    const sid = tx.sender_id?._id?.toString() || tx.sender_id?.toString() || null;
    const rid = tx.receiver_id?._id?.toString() || tx.receiver_id?.toString() || null;

    if (tx.metadata && tx.metadata.category) {
        if (tx.metadata.category === 'gift_created') return 'gift_created';
        if (tx.metadata.category === 'gift_received') return 'gift_received';
    }

    if (rid === uid && sid !== uid) return 'gift_received';
    if (sid === uid && rid === uid) return 'gift_created';
    if (sid === uid && rid !== uid) return 'gift_created';

    return 'gift';
}

// ============================================
// HELPER: Transform Transaction for Frontend
// ============================================
function transformTransaction(txObj, user) {
    let transactionType = txObj.type || 'unknown';
    const uid = user._id.toString();

    const isSender = txObj.sender_id && txObj.sender_id._id && 
                   txObj.sender_id._id.toString() === uid;
    const isReceiver = txObj.receiver_id && txObj.receiver_id._id && 
                     txObj.receiver_id._id.toString() === uid;

    // ===== TRANSFER =====
    if (txObj.type === 'transfer_send' || txObj.type === 'transfer_receive') {
        if (txObj.type === 'transfer_send') transactionType = 'payment_sent';
        else if (txObj.type === 'transfer_receive') transactionType = 'payment_received';
    }
    // ===== INVOICE =====
    else if (txObj.type === 'invoice_payment' || txObj.type === 'invoice_pay' ||
        txObj.type === 'invoice_pay_send' || txObj.type === 'invoice_pay_receive') {
        if (txObj.type === 'invoice_pay_receive' || isReceiver) transactionType = 'invoice_received';
        else if (txObj.type === 'invoice_pay_send' || isSender) transactionType = 'invoice_paid';
        else transactionType = 'invoice_payment';
    }
    // ===== GIFT =====
    else if (txObj.type === 'gift') {
        const subCategory = getGiftSubCategory(txObj, user._id);
        if (subCategory === 'gift_received') transactionType = 'gift_received';
        else if (subCategory === 'gift_created') transactionType = 'gift_created';
        else transactionType = 'gift';
    }
    // ===== DEPOSIT =====
    else if (txObj.type === 'deposit') {
        transactionType = 'payment_received';
    }
    // ===== WITHDRAW =====
    else if (txObj.type === 'withdraw' || txObj.type === 'withdrawal') {
        transactionType = 'payment_sent';
    }
    // ✅ REFERRAL BONUS =====
    else if (txObj.metadata && txObj.metadata.transactionType === 'referral_bonus_received') {
        transactionType = 'referral_bonus_received';
    }
    else if (txObj.metadata && txObj.metadata.transactionType === 'referral_welcome_bonus') {
        transactionType = 'referral_welcome_bonus';
    }
    else if (txObj.metadata && txObj.metadata.transactionType === 'referral_bonus_force') {
        transactionType = 'referral_bonus_force';
    }
    else if (txObj.metadata && txObj.metadata.transactionType === 'referral_bonus_reversed') {
        transactionType = 'referral_bonus_reversed';
    }
    else if (isSender && (txObj.type === 'transfer' || txObj.type === 'api')) {
        transactionType = 'payment_sent';
    } else if (isReceiver && (txObj.type === 'transfer' || txObj.type === 'api')) {
        transactionType = 'payment_received';
    }

    if (transactionType === txObj.type && txObj.metadata && txObj.metadata.transactionType) {
        transactionType = txObj.metadata.transactionType;
    }

    return {
        _id: txObj._id,
        tx_id: txObj.tx_id,
        user_id: txObj.user_id,
        sender_id: txObj.sender_id,
        receiver_id: txObj.receiver_id,
        sender: txObj.sender_id,
        receiver: txObj.receiver_id,
        amount: txObj.amount,
        fee: txObj.fee || 0,
        type: txObj.type,
        transactionType: transactionType,
        status: txObj.status || 'success',
        remark: txObj.remark,
        description: txObj.description,
        tx_time: txObj.tx_time,
        createdAt: txObj.createdAt,
        metadata: txObj.metadata || {},
        method: getTransactionMethod(txObj),
        category: getTransactionCategory(txObj),
        balanceAfter: (txObj.metadata && txObj.metadata.balanceAfter !== undefined && txObj.metadata.balanceAfter !== null)
            ? txObj.metadata.balanceAfter 
            : null
    };
}

// ============================================
// GET WALLET BALANCE
// ============================================
router.get('/balance', verifyToken, async (req, res) => {
    try {
        const user = req.user;
        res.json({
            status: 'success',
            data: {
                balance: user.balance || 0,
                walletId: user.walletId,
                fullName: user.fullName,
                mobile: user.mobile,
                email: user.email
            }
        });
    } catch (error) {
        console.error('Get balance error:', error);
        res.status(500).json({ status: 'error', message: 'Failed To Fetch Balance' });
    }
});

// ============================================
// CREATE TRANSACTION (Disabled: client input is not authoritative)
// ============================================
// Wallet credits/debits must only be created by trusted server-side
// game/payment services after independently verifying the result.
// A signed-in user's request must never directly change their balance.
router.post('/transaction', verifyToken, async (req, res) => {
    return res.status(403).json({
        status: 'error',
        message: 'Client-submitted wallet transactions are disabled. Game results must be verified server-side.'
    });
});

// ============================================
// GET TRANSACTIONS
// ============================================
router.get('/transactions', verifyToken, async (req, res) => {
    try {
        const user = req.user;
        const { limit = 50, page = 1, type, status } = req.query;
        const skip = (page - 1) * limit;

        let query = {
            $or: [
                { user_id: user._id },
                { sender_id: user._id },
                { receiver_id: user._id }
            ]
        };

        if (type) query.type = type;
        if (status) query.status = status;

        const transactions = await Transaction.find(query)
            .populate('sender_id', 'fullName username mobile walletId email')
            .populate('receiver_id', 'fullName username mobile walletId email')
            .sort({ tx_time: -1 })
            .skip(parseInt(skip))
            .limit(parseInt(limit));

        const total = await Transaction.countDocuments(query);

        const transformedTransactions = transactions.map(tx => {
            const txObj = tx.toObject ? tx.toObject() : tx;
            return transformTransaction(txObj, user);
        });

        res.json({
            status: 'success',
            transactions: transformedTransactions,
            pagination: {
                total,
                page: parseInt(page),
                limit: parseInt(limit),
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('❌ Get Transactions Error:', error.message);
        res.status(500).json({ status: 'error', message: 'Failed To Fetch Transactions: ' + error.message });
    }
});

// ============================================
// GET SINGLE TRANSACTION
// ============================================
router.get('/transaction/:id', verifyToken, async (req, res) => {
    try {
        const user = req.user;
        const { id } = req.params;

        const transaction = await Transaction.findOne({
            _id: id,
            $or: [{ sender_id: user._id }, { receiver_id: user._id }]
        })
        .populate('sender_id', 'fullName username mobile walletId email')
        .populate('receiver_id', 'fullName username mobile walletId email');

        if (!transaction) {
            return res.status(404).json({ status: 'error', message: 'Transaction Not Found' });
        }

        res.json({ status: 'success', transaction });
    } catch (error) {
        console.error('Get transaction error:', error);
        res.status(500).json({ status: 'error', message: 'Failed To Fetch Transaction' });
    }
});

// ============================================
// GET RECENT TRANSACTIONS (For Dashboard)
// ============================================
router.get('/recent', verifyToken, async (req, res) => {
    try {
        const user = req.user;
        const { limit = 5 } = req.query;

        const query = {
            $or: [
                { user_id: user._id },
                { sender_id: user._id },
                { receiver_id: user._id }
            ]
        };

        const transactions = await Transaction.find(query)
            .populate('sender_id', 'fullName username mobile walletId email')
            .populate('receiver_id', 'fullName username mobile walletId email')
            .sort({ tx_time: -1 })
            .limit(parseInt(limit));

        const transformedTransactions = transactions.map(tx => {
            const txObj = tx.toObject ? tx.toObject() : tx;
            return transformTransaction(txObj, user);
        });

        res.json({ status: 'success', transactions: transformedTransactions });
    } catch (error) {
        console.error('❌ Get Recent Transactions Error:', error.message);
        res.status(500).json({ status: 'error', message: 'Failed To Fetch Recent Transactions' });
    }
});

module.exports = router;
