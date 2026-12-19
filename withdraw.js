/* ============================================================
   RND REWARDS — WITHDRAW MODULE (FINAL PRODUCTION)
   ============================================================
   
   BUSINESS RULES:
   - Withdrawal ONLY from releaseWallet
   - Fixed amount: exactly 5 RND per withdrawal
   - Cooldown: exactly 30 days (30 × 24 × 60 × 60 × 1000 ms)
   - Global address uniqueness: one address = one use globally
   - Release Wallet balance is NEVER touched except by 5 RND deduction
   - Referral/Spin/Social wallets are NEVER touched
   
   FIXES:
   ✅ Atomic balance deduction (runTransaction)
   ✅ Durable user-side request record
   ✅ Network interruption recovery
   ✅ Two-tab concurrency protection
   ✅ Double-click prevention
   ✅ RequestId-based idempotency
   ✅ Fresh balance + cooldown check
   ✅ Strict BEP-20 address validation
   ✅ Rejected/cancelled withdrawals don't hold cooldown
   ============================================================ */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import {
    getDatabase,
    ref,
    get,
    update,
    push,
    query,
    orderByChild,
    equalTo,
    set,
    onValue,
    runTransaction
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

/* ---------- FIREBASE CONFIG ---------- */
const firebaseConfig = {
    apiKey: "AIzaSyARtuToUfDsK6EOrqpJ6nBpfSHx2JobWhQ",
    authDomain: "randigital-e7715.firebaseapp.com",
    databaseURL: "https://randigital-e7715-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "randigital-e7715",
    storageBucket: "randigital-e7715.firebasestorage.app",
    messagingSenderId: "218883279353",
    appId: "1:218883279353:web:cda990aa068f8fdf4d1528",
    measurementId: "G-1V0QQCQQNZ"
};

/* ---------- CONSTANTS ---------- */
const WITHDRAW_AMOUNT = 5;
const COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;   // exactly 30 days
const MIN_RELEASE_BALANCE = 5;

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

/* Server ka time — phone ki ghadi aage/peeche ho to bhi hisaab sahi (Database Rules server time se check karte hain) */
let serverOffset = 0;
onValue(ref(db, '.info/serverTimeOffset'), (s) => { serverOffset = Number(s.val()) || 0; });
const serverNow = () => Date.now() + serverOffset;

/* ---------- STATE ---------- */
let currentUser = null;
let userData = null;
let unsubUser = null;
let globalUsedAddresses = new Set();
let userWithdrawals = [];
let isProcessing = false;
let tickTimer = null;
let dataReady = false;
let withdrawalsLoaded = false;

/* ============================================================
   LOADING SCREEN
   ============================================================ */
function hideLoadingScreen() {
    const ls = document.getElementById('loadingScreen');
    if (ls) {
        ls.classList.add('hide');
        setTimeout(() => { ls.style.display = 'none'; }, 500);
    }
}

function showLoadingError() {
    const err = document.getElementById('loaderError');
    if (err) err.style.display = 'block';
}

setTimeout(() => {
    if (!dataReady) showLoadingError();
}, 8000);

/* ============================================================
   HELPERS
   ============================================================ */
const roundTo = (n, dp = 8) =>
    Math.round((n + Number.EPSILON) * 10 ** dp) / 10 ** dp;

const formatRND = (n, dp = 2) =>
    (Number(n) || 0).toLocaleString(undefined, {
        minimumFractionDigits: dp,
        maximumFractionDigits: dp
    });

function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function showToast(message, type = 'warning') {
    const existingToast = document.querySelector('.toast-message');
    if (existingToast) existingToast.remove();

    const toast = document.createElement('div');
    toast.className = `toast-message toast-${type}`;
    const title = type === 'success' ? '✅ Success!'
                : type === 'error' ? '❌ Error!'
                : '⚠️ Notice';
    toast.innerHTML = `
        <span class="toast-close" onclick="this.parentElement.remove();">&times;</span>
        <div class="toast-title">${title}</div>
        <div class="toast-desc">${message}</div>`;
    document.body.appendChild(toast);
    setTimeout(() => { if (toast) toast.remove(); }, 8000);
}

/* ============================================================
   GET RELEASE WALLET
   ============================================================ */
function getReleaseWallet() {
    return Number(userData?.releaseWallet) || 0;
}

/* ============================================================
   LAST WITHDRAWAL TIME — filter rejected/cancelled
   ============================================================ */
/* Last withdrawal ka requestId agar admin ne reject/cancel kar diya ho to wahi id lautao */
function getRejectedLastRequestId() {
    const lastId = userData?.lastWithdrawalRequestId;
    if (!lastId) return null;
    const g = userWithdrawals.find(w => w && w.requestId === lastId);
    const statusFromGlobal = g && g.status;
    const statusFromUser = userData?.withdrawalRequests?.[lastId]?.status;
    const st = statusFromGlobal || statusFromUser;
    return (st === 'rejected' || st === 'cancelled') ? lastId : null;
}

function getLastWithdrawalTime() {
    /* Primary source: userData.lastWithdrawalAt (numeric) — reject/cancel hua ho to cooldown nahi */
    const storedLast = getRejectedLastRequestId() ? 0 : (Number(userData?.lastWithdrawalAt) || 0);

    /* Fallback: derive from userWithdrawals list */
    if (storedLast > 0) return storedLast;
    if (!userWithdrawals || userWithdrawals.length === 0) return 0;

    /* Only count active/successful withdrawals for cooldown */
    const eligible = userWithdrawals.filter(w =>
        w && w.status !== 'rejected' && w.status !== 'cancelled'
    );
    if (eligible.length === 0) return 0;

    return eligible.reduce((max, w) => {
        const rawTime =
            Number(w.createdAt) ||
            new Date(w.date || 0).getTime() ||
            0;
        return rawTime > max ? rawTime : max;
    }, 0);
}

/* ============================================================
   COOLDOWN
   ============================================================ */
function getCooldownStatus() {
    const lastTime = getLastWithdrawalTime();
    if (lastTime === 0) return { canWithdraw: true, remainingMs: 0 };
    const nextEligible = lastTime + COOLDOWN_MS;
    const remainingMs = nextEligible - serverNow();
    return {
        canWithdraw: remainingMs <= 0,
        remainingMs: Math.max(0, remainingMs),
        nextEligibleAt: nextEligible
    };
}

function formatCooldown(ms) {
    if (ms <= 0) return '0';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d > 0) return `${d}D ${String(h).padStart(2,'0')}H ${String(m).padStart(2,'0')}M`;
    return `${String(h).padStart(2,'0')}H ${String(m).padStart(2,'0')}M ${String(sec).padStart(2,'0')}S`;
}

function updateCooldownUI() {
    const status = getCooldownStatus();
    const cooldownBox = document.getElementById('cooldownBox');
    const cooldownTime = document.getElementById('cooldownTime');

    if (!cooldownBox || !cooldownTime) return;

    if (status.canWithdraw) {
        cooldownBox.style.display = 'none';
    } else {
        cooldownBox.style.display = 'flex';
        cooldownTime.textContent = formatCooldown(status.remainingMs);
    }
    updateButtonState();
}

/* ============================================================
   BUTTON STATE — strict BEP-20 regex
   ============================================================ */
function updateButtonState() {
    const btn = document.getElementById('withdrawBtn');
    if (!btn) return;

    if (isProcessing) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Processing...';
        return;
    }

    const releaseBal = getReleaseWallet();
    const cooldown = getCooldownStatus();
    const addressEl = document.getElementById('address');
    const address = addressEl ? addressEl.value.trim() : '';

    const addressValid =
        /^0x[a-fA-F0-9]{40}$/.test(address) &&
        !globalUsedAddresses.has(address.toLowerCase());

    let canWithdraw = true;
    let reason = '';

    if (releaseBal < MIN_RELEASE_BALANCE) {
        canWithdraw = false;
        reason = `Need ${MIN_RELEASE_BALANCE} RND`;
    } else if (!cooldown.canWithdraw) {
        canWithdraw = false;
        reason = `Cooldown active`;
    } else if (!addressValid) {
        canWithdraw = false;
        reason = 'Enter wallet address';
    }

    btn.disabled = !canWithdraw;

    if (!canWithdraw) {
        btn.innerHTML = `<i class="fas fa-lock"></i> ${reason}`;
    } else {
        btn.innerHTML = `<i class="fas fa-paper-plane"></i> Request Withdrawal (${WITHDRAW_AMOUNT} RND)`;
    }
}

/* ============================================================
   ADDRESS CHECK — strict BEP-20
   ============================================================ */
window.checkAddress = function(address) {
    const hint = document.getElementById('addressHint');
    if (!hint) return false;

    const normalized = String(address || '').trim().toLowerCase();

    if (!address || address.length < 10) {
        hint.innerHTML =
            '<i class="fas fa-info-circle"></i>' +
            '<span>Enter your valid BEP-20 (BNB Chain) wallet address</span>';
        hint.className = 'address-hint';
        updateButtonState();
        return false;
    }

    /* Exact BEP-20 format: 0x + 40 hex chars */
    if (!/^0x[a-fA-F0-9]{40}$/.test(address.trim())) {
        hint.innerHTML =
            '<i class="fas fa-exclamation-triangle"></i>' +
            '<span>⚠️ Invalid BEP-20 address. Use 0x + 40 hexadecimal characters.</span>';
        hint.className = 'address-hint error';
        updateButtonState();
        return false;
    }

    if (globalUsedAddresses.has(normalized)) {
        hint.innerHTML =
            '<i class="fas fa-times-circle"></i>' +
            '<span>❌ This address has already been used for withdrawal.</span>';
        hint.className = 'address-hint error';
        updateButtonState();
        return false;
    }

    hint.innerHTML =
        '<i class="fas fa-check-circle"></i>' +
        '<span>✅ This address is available for withdrawal.</span>';
    hint.className = 'address-hint success';
    updateButtonState();
    verifyAddressOnline(address);
    return true;
};

/* ============================================================
   LOAD DATA
   ============================================================ */
/* Address pehle use hua hai? (usedAddresses index se — poori withdrawal list padhne ki zarurat nahi) */
async function isAddressUsed(addrLower) {
    try {
        const snap = await get(ref(db, 'usedAddresses/' + addrLower));
        if (snap.exists()) return true;
    } catch (e) { console.warn('usedAddresses check failed:', e); }
    /* Purane records (index banne se pehle ke) — sirf apni list me dekh sakte hain */
    return userWithdrawals.some(w => String(w.walletAddress || '').toLowerCase().trim() === addrLower);
}

let addrCheckSeq = 0;
async function verifyAddressOnline(address) {
    const addrLower = String(address || '').trim().toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(addrLower)) return;
    const seq = ++addrCheckSeq;
    const used = await isAddressUsed(addrLower);
    if (seq !== addrCheckSeq) return;
    if (used) {
        globalUsedAddresses.add(addrLower);
        const addrEl = document.getElementById('address');
        if (addrEl && addrEl.value.trim().toLowerCase() === addrLower) checkAddress(addrEl.value);
    }
}

async function loadGlobalAddresses() {
    /* Ab address ek-ek karke check hota hai (verifyAddressOnline) */
    globalUsedAddresses = new Set();
}

async function loadUserWithdrawals() {
    userWithdrawals = [];
    try {
        /* Sirf apni withdrawals (Database Rules dusron ki list padhne nahi dete) */
        const q = query(ref(db, 'withdrawals'), orderByChild('uid'), equalTo(currentUser.uid));
        const snapshot = await get(q);
        const list = [];
        snapshot.forEach((childSnap) => {
            const data = childSnap.val();
            if (data && data.uid === currentUser.uid) list.push({ id: childSnap.key, ...data });
        });
        userWithdrawals = list;
        userWithdrawals.sort((a, b) => {
            const ta = Number(a.createdAt) || new Date(a.date || 0).getTime() || 0;
            const tb = Number(b.createdAt) || new Date(b.date || 0).getTime() || 0;
            return tb - ta;
        });
        withdrawalsLoaded = true;
        displayWithdrawalStatus(userWithdrawals);
    } catch (e) {
        console.warn('Could not load user withdrawals:', e);
    }
}

function displayWithdrawalStatus(withdrawals) {
    const container = document.getElementById('withdrawalStatusList');
    if (!container) return;

    if (withdrawals.length === 0) {
        container.innerHTML = '<div class="no-withdrawal"><i class="fas fa-clock"></i> No withdrawal requests yet</div>';
        return;
    }

    let out = '';
    withdrawals.forEach((wd) => {
        let statusClass = 'status-pending';
        let statusText = '⏳ Pending';
        if (wd.status === 'completed') {
            statusClass = 'status-completed';
            statusText = '✅ Completed';
        } else if (wd.status === 'rejected') {
            statusClass = 'status-rejected';
            statusText = '❌ Rejected';
        } else if (wd.status === 'cancelled') {
            statusClass = 'status-rejected';
            statusText = '⚠️ Cancelled';
        }

        let html = `
            <div class="status-item">
                <div class="status-header">
                    <div>
                        <span class="status-amount">${escapeHtml(String(Number(wd.amount) || 0))} RND</span>
                        <div class="status-date">
                            <i class="far fa-calendar-alt"></i>
                            ${formatWdDate(wd)}
                        </div>
                    </div>
                    <span class="status-badge ${statusClass}">${statusText}</span>
                </div>`;

        if (wd.walletAddress) {
            html += `<div class="status-address"><i class="fas fa-link"></i> ${escapeHtml(wd.walletAddress)}</div>`;
        }
        if (wd.status === 'rejected' && wd.rejectReason) {
            html += `<div class="reject-reason"><i class="fas fa-info-circle"></i> <strong>Reason:</strong> ${escapeHtml(wd.rejectReason)}</div>`;
        }
        html += `</div>`;
        out += html;
    });
    container.innerHTML = out;
}

function formatWdDate(wd) {
    const t = Number(wd.createdAt) || new Date(wd.date || 0).getTime();
    return t ? new Date(t).toLocaleString('hi-IN') : '—';
}

/* User ke paas request hai par admin list me nahi (pehle network toot gaya tha) — repair */
async function repairMissingGlobalRecords() {
    if (!withdrawalsLoaded || !currentUser) return;   // list load nahi hui to kuch na chhuein
    const reqs = userData?.withdrawalRequests || {};
    const known = new Set(userWithdrawals.map(w => w.requestId).filter(Boolean));
    let repaired = 0;
    for (const r of Object.values(reqs)) {
        if (!r || !r.requestId || !r.withdrawalId || known.has(r.requestId)) continue;
        if (r.status && r.status !== 'pending') continue;
        try {
            await update(ref(db), {
                [`withdrawals/${r.withdrawalId}`]: {
                    requestId: r.requestId,
                    withdrawalId: r.withdrawalId,
                    uid: currentUser.uid,
                    amount: Number(r.amount) || WITHDRAW_AMOUNT,
                    walletType: 'releaseWallet',
                    walletAddress: r.walletAddress || '',
                    status: 'pending',
                    rejectReason: null,
                    createdAt: r.createdAt || serverNow(),
                    date: r.date || new Date().toISOString()
                },
                [`usedAddresses/${String(r.walletAddress || '').trim().toLowerCase()}`]: currentUser.uid
            });
            repaired++;
        } catch (e) { console.warn('Repair failed:', e); }
    }
    if (repaired) await loadUserWithdrawals();
}

function updateReleaseWalletDisplay() {
    const bal = getReleaseWallet();
    const el = document.getElementById('releaseWalletBalance');
    if (el) el.textContent = formatRND(bal);
}

/* ============================================================
   USER LISTENER
   ============================================================ */
function attachUserListener(uid) {
    if (unsubUser) unsubUser();
    const userRef = ref(db, 'users/' + uid);
    unsubUser = onValue(userRef, (snap) => {
        if (!snap.exists()) {
            window.location.href = 'index.html';
            return;
        }
        userData = snap.val() || {};
        updateReleaseWalletDisplay();
        updateCooldownUI();

        if (!dataReady) {
            dataReady = true;
            hideLoadingScreen();
        }
    }, (error) => {
        console.error('DB error:', error);
        showLoadingError();
    });
}

/* ============================================================
   ⭐⭐⭐ SUBMIT WITHDRAWAL — ATOMIC + CRASH-SAFE ⭐⭐⭐
   ============================================================ */
async function submitWithdrawal() {
    if (isProcessing) return;

    const msgDiv = document.getElementById('message');
    const addressInput = document.getElementById('address');
    if (!msgDiv || !addressInput) return;

    msgDiv.innerHTML = '';

    const address = addressInput.value.trim();
    const normalizedAddress = address.toLowerCase();

    /* ---------- BASIC VALIDATIONS ---------- */
    if (!currentUser || !auth.currentUser) {
        msgDiv.innerHTML = '<div class="error">❌ Session expired. Please login again.</div>';
        return;
    }

    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
        msgDiv.innerHTML = '<div class="error">❌ Please enter a valid BEP-20 wallet address.</div>';
        showToast('Please enter a valid BEP-20 wallet address.', 'error');
        return;
    }

    if (globalUsedAddresses.has(normalizedAddress)) {
        msgDiv.innerHTML = '<div class="warning">⚠️ This wallet address has already been used.</div>';
        showToast('This wallet address has already been used.', 'error');
        return;
    }

    /* ---------- LOCAL BALANCE CHECK ---------- */
    const releaseBal = getReleaseWallet();
    if (releaseBal < WITHDRAW_AMOUNT) {
        msgDiv.innerHTML = `<div class="error">❌ Insufficient Release Wallet balance. You need at least ${WITHDRAW_AMOUNT} RND.</div>`;
        showToast(`You need at least ${WITHDRAW_AMOUNT} RND in Release Wallet.`, 'error');
        return;
    }

    /* ---------- LOCAL COOLDOWN CHECK ---------- */
    const cooldown = getCooldownStatus();
    if (!cooldown.canWithdraw) {
        msgDiv.innerHTML = `<div class="error">❌ Cooldown active. Next withdrawal in ${formatCooldown(cooldown.remainingMs)}.</div>`;
        return;
    }

    /* ---------- START PROCESSING ---------- */
    isProcessing = true;
    updateButtonState();

    /* Generate unique request ID */
    const requestId = `WD_${serverNow()}_${Math.random().toString(36).slice(2, 10)}`;

    /* Pre-generate global withdrawal key */
    const withdrawalKey = push(ref(db, 'withdrawals')).key;
    if (!withdrawalKey) {
        isProcessing = false;
        updateButtonState();
        msgDiv.innerHTML = '<div class="error">❌ Unable to create withdrawal request.</div>';
        return;
    }

    try {
        /* ---------- FRESH GLOBAL ADDRESS CHECK ---------- */
        const addressAlreadyUsed = await isAddressUsed(normalizedAddress);

        if (addressAlreadyUsed) {
            msgDiv.innerHTML = '<div class="warning">⚠️ This wallet address has already been used.</div>';
            globalUsedAddresses.add(normalizedAddress);
            return;
        }

        /* ---------- ATOMIC USER TRANSACTION ---------- */
        const userRef = ref(db, `users/${currentUser.uid}`);
        const rejectedLastId = getRejectedLastRequestId();

        const transactionResult = await runTransaction(userRef, current => {
            if (!current) return current;

            /* NOTE: undefined lautane se transaction abort hota hai
               (pehle "return current" tha — wo abort nahi, khaali commit karta tha) */

            /* Idempotency: if this request was already processed, skip */
            if (current.lastWithdrawalRequestId === requestId) {
                return;
            }

            /* Fresh release wallet balance */
            const currentRelease = Number(current.releaseWallet) || 0;
            if (currentRelease < WITHDRAW_AMOUNT - 1e-9) {
                return;   // abort
            }

            /* Fresh cooldown check from server-stored numeric timestamp
               (pichhli request reject/cancel hui ho to cooldown nahi) */
            const lastWithdrawalAt = Number(current.lastWithdrawalAt) || 0;
            const lastWasRejected = rejectedLastId && current.lastWithdrawalRequestId === rejectedLastId;
            if (!lastWasRejected && lastWithdrawalAt > 0 &&
                serverNow() - lastWithdrawalAt < COOLDOWN_MS) {
                return;   // abort
            }

            /* Ensure request collection exists */
            current.withdrawalRequests = current.withdrawalRequests || {};

            /* Prevent duplicate active request */
            if (current.withdrawalRequests[requestId]) {
                return;
            }

            /* Durable user-side request record */
            current.withdrawalRequests[requestId] = {
                requestId,
                withdrawalId: withdrawalKey,
                uid: currentUser.uid,
                amount: WITHDRAW_AMOUNT,
                walletType: 'releaseWallet',
                walletAddress: address,
                status: 'pending',
                rejectReason: null,
                createdAt: serverNow(),
                date: new Date().toISOString()
            };

            /* Deduct exactly 5 RND */
            current.releaseWallet = roundTo(currentRelease - WITHDRAW_AMOUNT);

            /* Store request info for recovery */
            current.lastWithdrawalRequestId = requestId;
            current.lastWithdrawalAt = serverNow();

            return current;
        });

        /* ---------- TRANSACTION NOT COMMITTED ---------- */
        if (!transactionResult.committed) {
            /* Re-read to determine reason */
            const verifySnap = await get(ref(db, `users/${currentUser.uid}`));
            const verifyData = verifySnap.val() || {};

            const existingRequest = verifyData.withdrawalRequests?.[requestId];
            if (existingRequest) {
                /* Transaction actually succeeded — user got response late */
                userData = verifyData;
                showToast('✅ Withdrawal request already processed.', 'success');
                return;
            }

            const verifyBalance = Number(verifyData.releaseWallet) || 0;
            if (verifyBalance < WITHDRAW_AMOUNT) {
                msgDiv.innerHTML = '<div class="error">❌ Insufficient Release Wallet balance.</div>';
                return;
            }

            const verifyLast = Number(verifyData.lastWithdrawalAt) || 0;
            if (!rejectedLastId && verifyLast > 0 && serverNow() - verifyLast < COOLDOWN_MS) {
                const remaining = COOLDOWN_MS - (serverNow() - verifyLast);
                msgDiv.innerHTML = `<div class="error">❌ Cooldown active. Next withdrawal in ${formatCooldown(remaining)}.</div>`;
                return;
            }

            msgDiv.innerHTML = '<div class="error">❌ Withdrawal could not be processed. Please try again.</div>';
            return;
        }

        /* ---------- TRANSACTION COMMITTED ---------- */
        const freshUserSnap = await get(ref(db, `users/${currentUser.uid}`));
        const freshUser = freshUserSnap.val() || {};

        const requestRecord = freshUser.withdrawalRequests?.[requestId];
        if (!requestRecord) {
            msgDiv.innerHTML = '<div class="error">❌ Withdrawal status could not be confirmed. Please refresh.</div>';
            return;
        }

        /* ---------- GLOBAL WITHDRAWAL RECORD ---------- */
        const withdrawalData = {
            requestId,
            withdrawalId: withdrawalKey,
            uid: currentUser.uid,
            amount: WITHDRAW_AMOUNT,
            walletType: 'releaseWallet',
            walletAddress: address,
            status: 'pending',
            rejectReason: null,
            createdAt: requestRecord.createdAt,
            date: requestRecord.date
        };

        await update(ref(db), {
            [`withdrawals/${withdrawalKey}`]: withdrawalData,
            [`usedAddresses/${normalizedAddress}`]: currentUser.uid
        });

        /* ---------- LOCAL SUCCESS ---------- */
        globalUsedAddresses.add(normalizedAddress);
        userData = freshUser;

        await loadUserWithdrawals();

        addressInput.value = '';
        const hint = document.getElementById('addressHint');
        if (hint) {
            hint.innerHTML =
                '<i class="fas fa-info-circle"></i>' +
                '<span>Enter your valid BEP-20 (BNB Chain) wallet address</span>';
            hint.className = 'address-hint';
        }

        msgDiv.innerHTML = `
            <div class="success">
                ✅ Withdrawal request submitted successfully!<br>
                📌 Amount: <strong>5 RND</strong><br>
                ⏳ Processed within 2-3 days.<br>
                🔒 Next withdrawal available after <strong>30 days</strong>.
            </div>`;

        showToast('Withdrawal request submitted! Next available in 30 days.', 'success');

    } catch (err) {
        console.error('Withdrawal error:', err);

        /* ---------- NETWORK ERROR RECONCILIATION ---------- */
        try {
            const verifySnap = await get(ref(db, `users/${currentUser.uid}`));
            const verifyData = verifySnap.val() || {};
            const existingRequest = verifyData.withdrawalRequests?.[requestId];

            if (existingRequest) {
                userData = verifyData;

                /* Repair global record if it wasn't written */
                await update(ref(db), {
                    [`withdrawals/${withdrawalKey}`]: {
                        requestId,
                        withdrawalId: withdrawalKey,
                        uid: currentUser.uid,
                        amount: WITHDRAW_AMOUNT,
                        walletType: 'releaseWallet',
                        walletAddress: address,
                        status: 'pending',
                        rejectReason: null,
                        createdAt: existingRequest.createdAt,
                        date: existingRequest.date
                    },
                    [`usedAddresses/${normalizedAddress}`]: currentUser.uid
                });

                globalUsedAddresses.add(normalizedAddress);
                await loadUserWithdrawals();

                msgDiv.innerHTML = `
                    <div class="success">
                        ✅ Withdrawal request confirmed successfully.<br>
                        📌 Amount: <strong>5 RND</strong><br>
                        🔒 Next withdrawal available after <strong>30 days</strong>.
                    </div>`;

                showToast('Withdrawal request confirmed.', 'success');
                return;
            }

        } catch (reconcileError) {
            console.error('Withdrawal reconciliation error:', reconcileError);
        }

        msgDiv.innerHTML = `
            <div class="error">
                ❌ Network issue. Your withdrawal status could not
                be confirmed. Please refresh the page before trying again.
            </div>`;

        showToast('Network issue. Please refresh and check your withdrawal status before retrying.', 'error');

    } finally {
        isProcessing = false;
        updateButtonState();
        updateCooldownUI();
    }
}

/* ============================================================
   BIND EVENTS
   ============================================================ */
let eventsBound = false;
function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;
    const btn = document.getElementById('withdrawBtn');
    if (btn) btn.addEventListener('click', submitWithdrawal);

    /* address input par oninput pehle se index HTML me hai — dobara listener nahi */

    /* Admin ne status badla ho to tab par wapas aate hi dikh jaaye */
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && currentUser && !isProcessing) loadUserWithdrawals().then(updateCooldownUI);
    });

    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(() => {
        updateCooldownUI();
    }, 1000);
}

/* ============================================================
   AUTH BOOTSTRAP
   ============================================================ */
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.replace('index.html');
        return;
    }
    currentUser = user;

    attachUserListener(user.uid);
    bindEvents();
    await Promise.all([loadGlobalAddresses(), loadUserWithdrawals()]);
    updateCooldownUI();
    const addr = document.getElementById('address');
    if (addr && addr.value) checkAddress(addr.value);
    updateButtonState();
    if (userData) repairMissingGlobalRecords().catch(() => {});
    else setTimeout(() => repairMissingGlobalRecords().catch(() => {}), 3000);

    if (userData && !dataReady) {
        dataReady = true;
        hideLoadingScreen();
    }
});

/* ============================================================
   NAVIGATION
   ============================================================ */
window.toggleSidebar = function () {
    const s = document.getElementById('sidebar');
    const o = document.getElementById('overlay');
    if (s) s.classList.toggle('open');
    if (o) o.classList.toggle('open');
};

window.navigateTo = function (page) {
    const routes = {
        'dashboard': 'dashboard.html',
        'profile': 'profile.html',
        'spin': 'spin.html',
        'tasks': 'social-tasks.html',
        'staking': 'dashboard.html',
        'withdraw': 'withdraw.html'
    };
    if (routes[page]) window.location.href = routes[page];
};

window.logout = async function () {
    try {
        if (unsubUser) { unsubUser(); unsubUser = null; }
        if (tickTimer) clearInterval(tickTimer);
        await signOut(auth);
        localStorage.clear();
        sessionStorage.clear();
        window.location.replace('index.html');
    } catch (e) {
        window.location.replace('index.html');
    }
};

window.addEventListener('pageshow', (event) => {
    if (event.persisted && !auth.currentUser) {
        window.location.replace('index.html');
    }
});

window.addEventListener('beforeunload', () => {
    if (unsubUser) unsubUser();
    if (tickTimer) clearInterval(tickTimer);
});

console.log('💸 RND Withdraw loaded — v2');
console.log('✅ Atomic transaction on releaseWallet');
console.log('✅ Durable user-side request record');
console.log('✅ Network-error recovery');
console.log('✅ Two-tab protection via lastWithdrawalAt');
console.log('✅ Strict BEP-20 validation');
console.log('✅ Fixed 5 RND per withdrawal');
console.log('✅ Exactly 30-day cooldown');
