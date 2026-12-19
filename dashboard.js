/* ============================================================
   RND REWARDS — DASHBOARD + STAKING (FINAL)
   ============================================================
   
   WALLET SYSTEM:
   - referralWallet    : STAKEABLE
   - spinWallet        : STAKEABLE
   - socialTasksWallet : STAKEABLE
   - releaseWallet     : WITHDRAWAL ONLY
   - totalBalance      : DERIVED (referral + spin + tasks)
   - totalEarned       : INFO only
   
   STAKING:
   - Deduction priority: socialTasks → referral → spin
   - 20% bonus, 6-month lock, 2% daily release (non-compound)
   - MAX uses floorTo (no upward rounding)
   - First release: 6 months + 24 hours (Option A)
   
   FIXES:
   ✅ Network-ambiguous retry safety (same requestId)
   ✅ Request reconciliation on failure
   ✅ Existing stake recovery on "already processed"
   ✅ Crash-safe atomic release
   ✅ Idempotent releases (multi-tab safe)
   ✅ Post-stake refresh
   ✅ UI text: "First Release In" (was "Release Starts In")
   ============================================================ */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import {
    getDatabase, ref, get, set, onValue, runTransaction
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

const OFFICIAL_DOMAIN = "https://app.rndrandigital.com";
const SOCIAL_LINKS = {
    facebook: "https://www.facebook.com/profile.php?id=61590396932149",
    twitter: "https://x.com/RanDigitalRND"
};

const STAKING_CONFIG = {
    BONUS_RATE: 0.20,
    LOCK_MONTHS: 6,
    DAILY_RELEASE_RATE: 0.02,
    MIN_WITHDRAWAL: 5,
    DECIMAL_PLACES: 8,
    MS_PER_DAY: 24 * 60 * 60 * 1000
};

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
let stakes = {};
let realtimeListener = null;
let retryCount = 0;
const MAX_RETRIES = 2;
let tickTimer = null;
let pendingRequestId = null;
let isSubmitting = false;
let modalAmount = 0;
let isReconciling = false;
let stakeInputBound = false;
let retryTimer = null;

/* ============================================================
   HELPERS
   ============================================================ */
const roundTo = (n, dp = STAKING_CONFIG.DECIMAL_PLACES) => {
    if (!isFinite(n)) return 0;
    return Math.round((n + Number.EPSILON) * 10 ** dp) / 10 ** dp;
};

/* FLOOR rounding for safe MAX (never round up) */
const floorTo = (n, dp = STAKING_CONFIG.DECIMAL_PLACES) => {
    if (!isFinite(n)) return 0;
    const factor = 10 ** dp;
    return Math.floor(n * factor + 1e-9) / factor;
};

const calculateStakingBonus = (amount) => roundTo(amount * STAKING_CONFIG.BONUS_RATE);
const calculateTotalStaking = (amount) => roundTo(amount + calculateStakingBonus(amount));
const calculateDailyRelease = (totalAmount) => roundTo(totalAmount * STAKING_CONFIG.DAILY_RELEASE_RATE);

const calculateLockEndDate = (startMs) => {
    const d = new Date(startMs);
    d.setMonth(d.getMonth() + STAKING_CONFIG.LOCK_MONTHS);
    return d.getTime();
};

const calculateEligibleRelease = (stake, now = serverNow()) => {
    if (!stake) return { eligible: 0, released: 0, remaining: 0, status: 'locked', daysElapsed: 0 };
    const total = Number(stake.totalStakingAmount) || 0;
    const stored = Number(stake.releasedAmount) || 0;
    const lockEnd = Number(stake.lockEndAt) || 0;

    if (now < lockEnd) {
        return { eligible: 0, released: stored, remaining: roundTo(total - stored), status: 'locked', daysElapsed: 0 };
    }
    const daysElapsed = Math.floor((now - lockEnd) / STAKING_CONFIG.MS_PER_DAY);
    const rawEligible = daysElapsed * Number(stake.dailyReleaseAmount || 0);
    const capped = Math.min(rawEligible, total);
    const remaining = roundTo(Math.max(total - capped, 0));
    const status = remaining <= 0 ? 'completed' : 'releasing';
    return { eligible: roundTo(capped), released: roundTo(capped), remaining, status, daysElapsed };
};

const formatRND = (n, dp = 2) =>
    (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });

const escapeHtml = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const formatDate = (ms) => {
    if (!ms) return '—';
    return new Date(ms).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
};

const generateStakeId = () => {
    const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
    return `STK_${serverNow()}_${rand}`;
};

/* ============================================================
   SINGLE SOURCE OF TRUTH — WALLET READERS
   ============================================================ */
function getReferralWalletFrom(data) {
    if (!data) return 0;
    return roundTo(Number(data.referralWallet) || 0);
}

function getSpinWalletFrom(data) {
    if (!data) return 0;
    return roundTo(Number(data.spinWallet) || 0);
}

function getSocialTasksWalletFrom(data) {
    if (!data) return 0;
    return roundTo(Number(data.socialTasksWallet) || 0);
}

function getReleaseWalletFrom(data) {
    if (!data) return 0;
    return roundTo(Number(data.releaseWallet) || 0);
}

function getTotalEarnedFrom(data) {
    if (!data) return 0;
    return roundTo(Number(data.totalEarned) || 0);
}

/* Main wallet — DERIVED (display only) */
function getMainWalletFrom(data) {
    if (!data) return 0;
    return roundTo(
        getReferralWalletFrom(data) +
        getSpinWalletFrom(data) +
        getSocialTasksWalletFrom(data)
    );
}

/* Stakeable — single source of truth */
function getStakeableFrom(data) {
    if (!data) return 0;
    return roundTo(
        getReferralWalletFrom(data) +
        getSpinWalletFrom(data) +
        getSocialTasksWalletFrom(data)
    );
}

/* Wrappers */
function getReferralWallet() { return getReferralWalletFrom(userData); }
function getSpinWallet() { return getSpinWalletFrom(userData); }
function getSocialTasksWallet() { return getSocialTasksWalletFrom(userData); }
function getReleaseWallet() { return getReleaseWalletFrom(userData); }
function getTotalEarned() { return getTotalEarnedFrom(userData); }
function getMainWallet() { return getMainWalletFrom(userData); }
function getStakeable() { return getStakeableFrom(userData); }

/* Task checks */
function areTasksCompleted() {
    const tasks = userData?.socialTasks || {};
    return tasks.facebook === true && tasks.twitter === true;
}

function areTasksCompletedFrom(data) {
    if (!data) return false;
    const tasks = data.socialTasks || {};
    return tasks.facebook === true && tasks.twitter === true;
}

/* Fresh fetch */
async function fetchFreshUserData() {
    if (!currentUser) return null;
    try {
        const snap = await get(ref(db, `users/${currentUser.uid}`));
        if (snap.exists()) {
            const fresh = snap.val();
            userData = fresh;
            stakes = fresh.staking || {};
            return fresh;
        }
        return null;
    } catch (err) {
        console.error('Fresh fetch error:', err);
        return null;
    }
}

/* ============================================================
   TOAST
   ============================================================ */
function showToast(message, type = 'success') {
    const toast = document.getElementById('toast');
    const text = document.getElementById('toastText');
    if (!toast || !text) return;
    toast.className = `toast ${type}`;
    text.textContent = message;
    toast.classList.add('show');
    clearTimeout(toast._timeout);
    toast._timeout = setTimeout(() => toast.classList.remove('show'), 3200);
}

/* ============================================================
   NUMBER ANIMATION
   ============================================================ */
function animateNumber(element, targetValue, decimals = 2) {
    if (!element) return;
    const currentRaw = parseFloat(element.innerText.replace(/,/g, ''));
    const start = isNaN(currentRaw) ? 0 : currentRaw;
    const target = parseFloat(targetValue);
    if (Math.abs(start - target) < 0.01) {
        element.innerText = target.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
        return;
    }
    const duration = Math.min(400, 100 + Math.abs(target - start) * 2);
    const startTime = performance.now();
    function update(currentTime) {
        const elapsed = currentTime - startTime;
        const progress = Math.min(1, elapsed / duration);
        const easeOut = 1 - Math.pow(1 - progress, 2);
        const val = start + (target - start) * easeOut;
        element.innerText = val.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
        if (progress < 1) requestAnimationFrame(update);
        else element.innerText = target.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    }
    requestAnimationFrame(update);
}

/* ============================================================
   ERROR STATE
   ============================================================ */
function showErrorAndLogout(message) {
    const loadingScreen = document.getElementById('loadingScreen');
    const errorEl = document.getElementById('loaderError');
    const errorMsg = document.getElementById('errorMessage');
    if (errorMsg) errorMsg.textContent = message || '⚠️ Unable to load account data.';
    if (errorEl) errorEl.style.display = 'block';
    if (loadingScreen) loadingScreen.classList.remove('hide');
    document.querySelectorAll('.stats-grid, .section, .header').forEach(el => {
        el.style.opacity = '0.3';
        el.style.pointerEvents = 'none';
    });
}

function hideErrorState() {
    const errorEl = document.getElementById('loaderError');
    if (errorEl) errorEl.style.display = 'none';
    document.querySelectorAll('.stats-grid, .section, .header').forEach(el => {
        el.style.opacity = '1';
        el.style.pointerEvents = 'auto';
    });
}

/* ============================================================
   LOAD USER DATA
   ============================================================ */
function loadUserData(user) {
    if (!user) { showErrorAndLogout('Please login again'); return; }
    if (realtimeListener) { realtimeListener(); realtimeListener = null; }

    const userRef = ref(db, 'users/' + user.uid);

    realtimeListener = onValue(userRef, (snapshot) => {
        if (snapshot.exists()) {
            const data = snapshot.val();

            if (data.status && data.status !== 'active') {
                showErrorAndLogout('Your account is not active. Please contact support.');
                return;
            }

            userData = data;
            stakes = data.staking || {};
            retryCount = 0;
            hideErrorState();
            const ls = document.getElementById('loadingScreen');
            if (ls) ls.classList.add('hide');

            reconcileAllReleases().catch(e => console.warn('Reconcile:', e));
            ensureReferralCodeIndex(data);
            renderAll();
        } else {
            showErrorAndLogout('Account not found. Please contact support.');
            setTimeout(async () => {
                await signOut(auth);
                window.location.replace('index.html');
            }, 2000);
        }
    }, (error) => {
        console.error('Database error:', error);
        realtimeListener = null;   // Firebase ne listener band kar diya — dobara lagana padega
        if (retryCount < MAX_RETRIES) {
            retryCount++;
            const el = document.getElementById('loaderError');
            if (el) el.style.display = 'block';
            const msg = document.getElementById('errorMessage');
            if (msg) msg.textContent = `⚠️ Connection issue. Retry ${retryCount}/${MAX_RETRIES}...`;
            clearTimeout(retryTimer);
            retryTimer = setTimeout(() => { if (auth.currentUser) loadUserData(auth.currentUser); }, 2500 * retryCount);
        } else {
            showErrorAndLogout('Network error. Please check your internet connection.');
            setTimeout(async () => {
                await signOut(auth);
                window.location.replace('index.html');
            }, 3000);
        }
    });
}

/* Purane users ka referral code index (taaki unke link se join karne wale ko referrer mile) */
let codeIndexChecked = false;
async function ensureReferralCodeIndex(data) {
    if (codeIndexChecked || !currentUser || !data?.referralCode) return;
    codeIndexChecked = true;
    try {
        const r = ref(db, 'referralCodes/' + data.referralCode);
        const snap = await get(r);
        if (!snap.exists()) await set(r, currentUser.uid);
    } catch (e) { console.warn('Referral code index:', e); }
}

/* ============================================================
   RENDER ALL
   ============================================================ */
function renderAll() {
    if (!userData) return;
    renderWallets();
    renderStakingAvailable();
    renderSocialTasksWarning();
    renderSummary();
    renderActiveStakes();
    renderHistory();
    renderReferral();
    renderUserName();
    updateCalculator();
    updateStakeButtonState();
}

function renderUserName() {
    const n = userData?.name && String(userData.name).trim() ? String(userData.name).trim() : 'User';
    const el = document.getElementById('userName');
    if (el) el.innerText = n;
}

function renderWallets() {
    animateNumber(document.getElementById('totalBalance'), getMainWallet(), 2);
    animateNumber(document.getElementById('referralWallet'), getReferralWallet(), 2);
    animateNumber(document.getElementById('spinWallet'), getSpinWallet(), 2);
    animateNumber(document.getElementById('socialTasksWallet'), getSocialTasksWallet(), 2);
    animateNumber(document.getElementById('releaseWallet'), getReleaseWallet(), 2);
    animateNumber(document.getElementById('totalEarned'), getTotalEarned(), 2);
}

function renderStakingAvailable() {
    animateNumber(document.getElementById('stakingAvailable'), getStakeable(), 2);
}

function renderSocialTasksWarning() {
    const banner = document.getElementById('socialTasksWarning');
    if (!banner) return;
    banner.style.display = areTasksCompleted() ? 'none' : 'block';
}

function aggregateStakes() {
    let totalStaked = 0, totalBonus = 0, totalAvailable = 0, totalLocked = 0;
    const now = serverNow();
    for (const s of Object.values(stakes || {})) {
        const calc = calculateEligibleRelease(s, now);
        totalStaked += Number(s.principalAmount) || 0;
        totalBonus += Number(s.bonusAmount) || 0;
        totalAvailable += calc.released;
        totalLocked += calc.remaining;
    }
    return {
        totalStaked: roundTo(totalStaked),
        totalBonus: roundTo(totalBonus),
        totalAvailable: roundTo(totalAvailable),
        totalLocked: roundTo(totalLocked)
    };
}

function renderSummary() {
    const agg = aggregateStakes();
    const e1 = document.getElementById('sumTotalStaked');
    const e2 = document.getElementById('sumBonus');
    const e3 = document.getElementById('sumAvailable');
    const e4 = document.getElementById('sumLocked');
    if (e1) e1.textContent = `${formatRND(agg.totalStaked)} RND`;
    if (e2) e2.textContent = `${formatRND(agg.totalBonus)} RND`;
    if (e3) e3.textContent = `${formatRND(agg.totalAvailable)} RND`;
    if (e4) e4.textContent = `${formatRND(agg.totalLocked)} RND`;
}

function renderReferral() {
    const linkInput = document.getElementById('referralLink');
    if (!linkInput) return;
    if (userData?.referralCode) {
        linkInput.value = `${OFFICIAL_DOMAIN}/?ref=${userData.referralCode}`;
        linkInput.placeholder = 'Referral code';
    } else {
        linkInput.value = '';
        linkInput.placeholder = 'Referral code unavailable';
    }
}

/* ============================================================
   ACTIVE STAKES
   ============================================================ */
function renderActiveStakes() {
    const container = document.getElementById('activeStakesContainer');
    if (!container) return;
    const list = Object.values(stakes || {}).sort((a, b) =>
        (b.stakeStartAt || 0) - (a.stakeStartAt || 0));

    if (list.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <i class="fas fa-lock-open"></i>
                <p>No active stakes yet.<br>Stake your RND to earn a 20% bonus.</p>
            </div>`;
        return;
    }
    const now = serverNow();
    container.innerHTML = list.map(s => renderStakeCard(s, now)).join('');
    startTicker();
}

function renderStakeCard(s, now) {
    const calc = calculateEligibleRelease(s, now);
    const total = Number(s.totalStakingAmount) || 0;
    const principal = Number(s.principalAmount) || 0;
    const bonus = Number(s.bonusAmount) || 0;
    const daily = Number(s.dailyReleaseAmount) || 0;
    const lockEnd = Number(s.lockEndAt) || 0;
    const start = Number(s.stakeStartAt) || 0;

    const statusClass = calc.status === 'locked' ? 'status-locked'
        : calc.status === 'releasing' ? 'status-releasing' : 'status-completed';
    const statusText = calc.status.toUpperCase();

    let progressPct = 0, progressLabel = '';
    if (calc.status === 'locked') {
        const totalLockMs = lockEnd - start;
        const elapsed = Math.min(now - start, totalLockMs);
        progressPct = totalLockMs > 0 ? (elapsed / totalLockMs) * 100 : 100;
        progressLabel = 'Lock Progress';
    } else {
        progressPct = total > 0 ? (calc.released / total) * 100 : 100;
        progressLabel = 'Release Progress';
    }

    /* ⭐ FIXED: "First Release In" instead of "Release Starts In" */
    let countdownHTML = '';
    if (calc.status === 'locked') {
        countdownHTML = `<div class="countdown-box"><div class="countdown-label">First Release In</div><div class="countdown-value" data-countdown-to="${lockEnd}">—</div></div>`;
    } else if (calc.status === 'releasing') {
        countdownHTML = `<div class="countdown-box"><div class="countdown-label">Next Release In</div><div class="countdown-value" data-countdown-next="${lockEnd}">—</div></div>`;
    } else {
        countdownHTML = `<div class="countdown-box"><div class="countdown-label">Status</div><div class="countdown-value done">FULLY RELEASED</div></div>`;
    }

    return `
    <div class="stake-card">
        <div class="stake-head">
            <span class="stake-id">#${escapeHtml(String(s.stakeId || '').slice(-12))}</span>
            <span class="status-badge ${statusClass}">${statusText}</span>
        </div>
        <div class="stake-grid">
            <div class="stake-item"><div class="si-label">Original Stake</div><div class="si-value">${formatRND(principal)} RND</div></div>
            <div class="stake-item"><div class="si-label">20% Bonus</div><div class="si-value gold">+${formatRND(bonus)} RND</div></div>
            <div class="stake-item"><div class="si-label">Total Locked</div><div class="si-value purple">${formatRND(total)} RND</div></div>
            <div class="stake-item"><div class="si-label">Daily Release</div><div class="si-value green">${formatRND(daily)} RND</div></div>
            <div class="stake-item"><div class="si-label">Released</div><div class="si-value green">${formatRND(calc.released)} RND</div></div>
            <div class="stake-item"><div class="si-label">Remaining</div><div class="si-value">${formatRND(calc.remaining)} RND</div></div>
        </div>
        <div class="stake-grid" style="grid-template-columns:1fr 1fr;">
            <div class="stake-item"><div class="si-label">Stake Date</div><div class="si-value" style="font-size:12px;">${formatDate(start)}</div></div>
            <div class="stake-item"><div class="si-label">First Release</div><div class="si-value" style="font-size:12px;">${formatDate(lockEnd)}</div></div>
        </div>
        <div class="progress-wrap">
            <div class="progress-head"><span>${progressLabel}</span><span>${progressPct.toFixed(2)}%</span></div>
            <div class="progress-track"><div class="progress-fill" style="width:${Math.min(progressPct,100)}%"></div></div>
        </div>
        ${countdownHTML}
    </div>`;
}

function renderHistory() {
    const container = document.getElementById('historyContainer');
    if (!container) return;
    const list = Object.values(stakes || {}).sort((a, b) =>
        (b.stakeStartAt || 0) - (a.stakeStartAt || 0));

    if (list.length === 0) {
        container.innerHTML = `<div class="empty-state"><i class="fas fa-inbox"></i><p>Your staking history will appear here.</p></div>`;
        return;
    }
    const now = serverNow();
    container.innerHTML = list.map(s => {
        const calc = calculateEligibleRelease(s, now);
        const color = calc.status === 'locked' ? '#facc15'
            : calc.status === 'releasing' ? '#34d399' : '#9ca3af';
        return `
        <div class="history-item">
            <div class="hi-left">
                <div class="hi-id">#${escapeHtml(String(s.stakeId || '').slice(-12))}</div>
                <div class="hi-amt">${formatRND(s.totalStakingAmount)} RND</div>
            </div>
            <div class="hi-right">
                <div class="hi-status" style="color:${color}">${calc.status.toUpperCase()}</div>
                <div class="hi-date">${formatDate(s.stakeStartAt)}</div>
            </div>
        </div>`;
    }).join('');
}

/* ============================================================
   COUNTDOWN TICKER
   ============================================================ */
function startTicker() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(updateCountdowns, 1000);
    updateCountdowns();
}

function updateCountdowns() {
    const now = serverNow();
    document.querySelectorAll('[data-countdown-to]').forEach(el => {
        const target = Number(el.getAttribute('data-countdown-to'));
        if (now >= target) {
            el.classList.add('done');
            el.textContent = 'LOCK COMPLETE';
        } else {
            el.textContent = formatDuration(target - now);
        }
    });
    document.querySelectorAll('[data-countdown-next]').forEach(el => {
        const lockEnd = Number(el.getAttribute('data-countdown-next'));
        const elapsed = now - lockEnd;
        const dayMs = STAKING_CONFIG.MS_PER_DAY;
        const nextAt = lockEnd + (Math.floor(elapsed / dayMs) + 1) * dayMs;
        el.textContent = formatDuration(nextAt - now);
    });
}

function formatDuration(ms) {
    if (ms <= 0) return 'LOCK COMPLETE';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d > 0) return `${d}D ${String(h).padStart(2,'0')}H ${String(m).padStart(2,'0')}M`;
    return `${String(h).padStart(2,'0')}H ${String(m).padStart(2,'0')}M ${String(sec).padStart(2,'0')}S`;
}

/* ============================================================
   CALCULATOR
   ============================================================ */
function readStakeInput() {
    const el = document.getElementById('stakeAmountInput');
    if (!el) return 0;
    const raw = parseFloat(el.value);
    return isNaN(raw) || raw < 0 ? 0 : raw;
}

function updateCalculator() {
    const amt = readStakeInput();
    const bonus = calculateStakingBonus(amt);
    const total = calculateTotalStaking(amt);
    const daily = calculateDailyRelease(total);

    const c1 = document.getElementById('cPrincipal');
    const c2 = document.getElementById('cBonus');
    const c3 = document.getElementById('cTotal');
    const c4 = document.getElementById('cDaily');
    if (c1) c1.textContent = `${formatRND(amt)} RND`;
    if (c2) c2.textContent = `+${formatRND(bonus)} RND`;
    if (c3) c3.textContent = `${formatRND(total)} RND`;
    if (c4) c4.textContent = `${formatRND(daily)} RND`;
}

function updateStakeButtonState() {
    const btn = document.getElementById('stakeBtn');
    if (!btn) return;

    if (isSubmitting) { btn.disabled = true; return; }

    if (!areTasksCompleted()) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-tasks"></i> COMPLETE SOCIAL TASKS FIRST';
        return;
    }

    const amt = readStakeInput();
    const available = getStakeable();
    const valid = amt > 0 && amt <= available + 1e-9;
    btn.disabled = !valid;

    if (amt > 0 && amt > available) {
        btn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> INSUFFICIENT BALANCE';
    } else {
        btn.innerHTML = '<i class="fas fa-lock"></i> STAKE FOR 6 MONTHS';
    }
}

function bindStakeInput() {
    const input = document.getElementById('stakeAmountInput');
    if (!input || stakeInputBound) return;
    stakeInputBound = true;
    input.addEventListener('input', () => {
        let v = input.value;
        if (v === '') { updateCalculator(); updateStakeButtonState(); return; }
        const n = parseFloat(v);
        if (isNaN(n) || n < 0) {
            input.value = '';
            updateCalculator(); updateStakeButtonState(); return;
        }
        const [intPart, decPart] = v.split('.');
        if (decPart && decPart.length > 8) {
            input.value = `${intPart}.${decPart.slice(0, 8)}`;
        }
        updateCalculator();
        updateStakeButtonState();
    });
}

/* MAX — floor-based to prevent upward rounding */
window.setStakeMax = function() {
    const available = getStakeable();
    const el = document.getElementById('stakeAmountInput');
    if (!el) return;

    const safeMax = floorTo(available, 8);
    el.value = safeMax.toString();
    updateCalculator();
    updateStakeButtonState();
};

/* ============================================================
   MODAL
   ============================================================ */
window.openStakeModal = async function() {
    const fresh = await fetchFreshUserData();
    if (!fresh) {
        showToast('Unable to load account data.', 'error');
        return;
    }

    if (!areTasksCompleted()) {
        showToast('Please complete Social Tasks first!', 'error');
        setTimeout(() => { window.location.href = 'social-tasks.html'; }, 1500);
        return;
    }

    const amt = readStakeInput();
    const available = getStakeable();
    if (amt <= 0) { showToast('Please enter a valid RND amount.', 'error'); return; }
    if (amt > available + 1e-9) { showToast('Insufficient RND balance.', 'error'); return; }

    modalAmount = amt;
    const bonus = calculateStakingBonus(amt);
    const total = calculateTotalStaking(amt);
    const daily = calculateDailyRelease(total);

    const m1 = document.getElementById('mPrincipal');
    const m2 = document.getElementById('mBonus');
    const m3 = document.getElementById('mTotal');
    const m4 = document.getElementById('mDaily');
    const m5 = document.getElementById('mWarnPrincipal');
    if (m1) m1.textContent = `${formatRND(amt)} RND`;
    if (m2) m2.textContent = `${formatRND(bonus)} RND`;
    if (m3) m3.textContent = `${formatRND(total)} RND`;
    if (m4) m4.textContent = `${formatRND(daily)} RND/day`;
    if (m5) m5.textContent = `${formatRND(amt)} RND`;

    const modal = document.getElementById('confirmModal');
    if (modal) modal.classList.add('show');
};

window.closeStakeModal = function() {
    const modal = document.getElementById('confirmModal');
    if (modal) modal.classList.remove('show');
    modalAmount = 0;
    /* User explicitly cancelled — safe to clear requestId */
    if (!isSubmitting) {
        pendingRequestId = null;
    }
};

document.getElementById('confirmModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'confirmModal') window.closeStakeModal();
});

/* ============================================================
   ATOMIC STAKE CREATION
   Deduction: socialTasks → referral → spin
   ============================================================ */
window.confirmStake = async function() {
    const confirmBtn = document.getElementById('confirmStakeBtn');
    if (!confirmBtn) return;
    if (confirmBtn.disabled) return;

    if (isSubmitting) { showToast('Already processing...', 'info'); return; }
    if (!currentUser || !auth.currentUser) { showToast('Session expired. Please login again.', 'error'); return; }
    if (modalAmount <= 0) { showToast('Please enter a valid RND amount.', 'error'); return; }

    isSubmitting = true;
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> CHECKING...';

    try {
        /* Fresh data + tasks check */
        const freshSnap = await get(ref(db, `users/${currentUser.uid}`));
        const freshData = freshSnap.val() || {};
        const freshTasks = freshData.socialTasks || {};

        if (freshTasks.facebook !== true || freshTasks.twitter !== true) {
            showToast('Please complete Social Tasks first!', 'error');
            window.closeStakeModal();
            isSubmitting = false;
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = 'CONFIRM STAKE';
            setTimeout(() => { window.location.href = 'social-tasks.html'; }, 1500);
            return;
        }

        userData = freshData;
        stakes = freshData.staking || {};

        const freshAvailable = getStakeableFrom(freshData);
        if (modalAmount > freshAvailable + 1e-9) {
            showToast('Insufficient RND balance.', 'error');
            window.closeStakeModal();
            isSubmitting = false;
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = 'CONFIRM STAKE';
            return;
        }

        confirmBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> PROCESSING...';

        if (!pendingRequestId) {
            pendingRequestId = `REQ_${serverNow()}_${Math.random().toString(36).slice(2, 8)}`;
        }

        const principal = roundTo(modalAmount);
        const bonus = calculateStakingBonus(principal);
        const total = calculateTotalStaking(principal);
        const daily = calculateDailyRelease(total);
        const stakeId = generateStakeId();
        const now = serverNow();
        const lockEnd = calculateLockEndDate(now);

        const rootRef = ref(db, `users/${currentUser.uid}`);

        const result = await runTransaction(rootRef, (cur) => {
            if (!cur) return cur;
            if (cur._lastStakeRequestId === pendingRequestId) return;

            const tasks = cur.socialTasks || {};
            if (tasks.facebook !== true || tasks.twitter !== true) return;

            const rW = Number(cur.referralWallet) || 0;
            const sW = Number(cur.spinWallet) || 0;
            const tW = Number(cur.socialTasksWallet) || 0;

            const cmb = rW + sW + tW;
            if (principal > cmb + 1e-9) return;

            /* Deduct priority: socialTasks → referral → spin */
            let remaining = principal;

            /* 1. Social Tasks */
            const fromTasks = Math.min(tW, remaining);
            cur.socialTasksWallet = roundTo(tW - fromTasks);
            remaining -= fromTasks;

            /* 2. Referral */
            if (remaining > 0) {
                const fromRef = Math.min(rW, remaining);
                cur.referralWallet = roundTo(rW - fromRef);
                remaining -= fromRef;
            } else {
                cur.referralWallet = roundTo(rW);
            }

            /* 3. Spin */
            if (remaining > 0) {
                const fromSpin = Math.min(sW, remaining);
                cur.spinWallet = roundTo(sW - fromSpin);
                remaining -= fromSpin;
            } else {
                cur.spinWallet = roundTo(sW);
            }

            /* Sync totalBalance (derived) */
            cur.totalBalance = roundTo(
                (Number(cur.referralWallet) || 0) +
                (Number(cur.spinWallet) || 0) +
                (Number(cur.socialTasksWallet) || 0)
            );

            if (cur.releaseWallet === undefined || cur.releaseWallet === null) {
                cur.releaseWallet = 0;
            }

            cur.staking = cur.staking || {};
            cur.staking[stakeId] = {
                stakeId,
                principalAmount: principal,
                bonusAmount: bonus,
                totalStakingAmount: total,
                bonusRate: STAKING_CONFIG.BONUS_RATE,
                dailyReleaseRate: STAKING_CONFIG.DAILY_RELEASE_RATE,
                dailyReleaseAmount: daily,
                stakeStartAt: now,
                lockEndAt: lockEnd,
                lastReleaseAt: null,
                releasedAmount: 0,
                availableAmount: 0,
                remainingAmount: total,
                status: 'locked',
                createdAt: now,
                requestId: pendingRequestId
            };
            cur._lastStakeRequestId = pendingRequestId;
            return cur;
        });

        if (!result.committed) {
            /* ⭐ IMPROVED: Already-processed case with stake recovery */
            const snap = await get(ref(db, `users/${currentUser.uid}`));
            const d = snap.val() || {};
            const tasks = d.socialTasks || {};

            if (d._lastStakeRequestId === pendingRequestId) {
                /* Transaction was actually processed — recover it */
                const processedStake = Object.values(d.staking || {}).find(
                    s => s && s.requestId === pendingRequestId
                );

                if (processedStake) {
                    userData = d;
                    stakes = d.staking || {};

                    showToast(
                        `✅ ${formatRND(Number(processedStake.principalAmount) || 0)} RND stake confirmed.`,
                        'success'
                    );

                    window.closeStakeModal();
                    const inp = document.getElementById('stakeAmountInput');
                    if (inp) inp.value = '';
                    updateCalculator();
                    renderAll();

                    pendingRequestId = null;
                } else {
                    showToast('Transaction was already processed. Please refresh your dashboard.', 'info');
                    pendingRequestId = null;
                }
            } else if (tasks.facebook !== true || tasks.twitter !== true) {
                showToast('Complete Social Tasks first.', 'error');
                setTimeout(() => { window.location.href = 'social-tasks.html'; }, 1500);
                pendingRequestId = null;
            } else {
                showToast('Insufficient RND balance.', 'error');
                pendingRequestId = null;
            }
            return;
        }

        /* Success */
        window.closeStakeModal();
        showToast(`✅ ${formatRND(principal)} RND successfully staked.`, 'success');
        const inp = document.getElementById('stakeAmountInput');
        if (inp) inp.value = '';
        updateCalculator();

        pendingRequestId = null;

        await fetchFreshUserData();
        renderAll();

    } catch (err) {
        /* ⭐ FIXED: Network-error safe handling — DO NOT clear pendingRequestId */
        console.error('Stake error:', err);

        try {
            const verifySnap = await get(ref(db, `users/${currentUser.uid}`));
            const verifyData = verifySnap.val() || {};
            const processedRequestId = verifyData._lastStakeRequestId;

            if (processedRequestId === pendingRequestId) {
                /* Transaction actually committed — reconcile */
                userData = verifyData;
                stakes = verifyData.staking || {};

                const matchedStake = Object.values(verifyData.staking || {}).find(
                    s => s && s.requestId === pendingRequestId
                );

                if (matchedStake) {
                    showToast(
                        `✅ ${formatRND(Number(matchedStake.principalAmount) || 0)} RND successfully staked.`,
                        'success'
                    );
                } else {
                    showToast('✅ Stake transaction was successfully processed.', 'success');
                }

                window.closeStakeModal();
                const inp = document.getElementById('stakeAmountInput');
                if (inp) inp.value = '';
                updateCalculator();
                renderAll();

                pendingRequestId = null;
            } else {
                /* Cannot confirm — keep requestId for safe retry */
                showToast('Network issue. Please retry the same staking request.', 'error');
            }
        } catch (verifyErr) {
            console.error('Stake reconciliation error:', verifyErr);
            /* DO NOT clear pendingRequestId — user must retry same request */
            showToast('Network issue. Your stake status could not be confirmed. Please retry.', 'error');
        }
    } finally {
        isSubmitting = false;
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = 'CONFIRM STAKE';
        }
        updateStakeButtonState();
    }
};

/* ============================================================
   CRASH-SAFE RELEASE RECONCILIATION
   ============================================================ */
async function reconcileAllReleases() {
    if (!currentUser || !stakes || isReconciling) return;
    isReconciling = true;

    try {
        const now = serverNow();
        const stakeIds = Object.keys(stakes);

        for (const stakeId of stakeIds) {
            const stake = stakes[stakeId];
            if (!stake) continue;

            const calc = calculateEligibleRelease(stake, now);
            const stored = Number(stake.releasedAmount) || 0;

            if (calc.released <= stored + 1e-9) continue;

            await applyReleaseCrashSafe(stakeId, calc.released);
        }
    } finally {
        isReconciling = false;
    }
}

/* Atomic: stake + releaseWallet in single transaction */
async function applyReleaseCrashSafe(stakeId, newReleased) {
    const userRef = ref(db, `users/${currentUser.uid}`);

    await runTransaction(userRef, (cur) => {
        if (!cur) return cur;
        if (!cur.staking || !cur.staking[stakeId]) return cur;

        const stake = cur.staking[stakeId];
        const stored = Number(stake.releasedAmount) || 0;
        const total = Number(stake.totalStakingAmount) || 0;

        /* Idempotent check */
        if (newReleased <= stored + 1e-9) return cur;

        const capped = Math.min(newReleased, total);
        const actualDelta = roundTo(capped - stored);

        /* Safety: no negative delta */
        if (actualDelta <= 0) return cur;

        /* 1. Stake updates */
        stake.releasedAmount = roundTo(capped);
        stake.availableAmount = roundTo(capped);
        stake.remainingAmount = roundTo(total - capped);
        stake.status = stake.remainingAmount <= 0 ? 'completed' : 'releasing';
        stake.lastReleaseAt = serverNow();

        /* 2. Release wallet credit — same transaction (Rules isi stake se milaan karte hain) */
        cur.releaseWallet = roundTo((Number(cur.releaseWallet) || 0) + actualDelta);
        cur.lastReleaseStakeId = stakeId;
        cur.lastReleaseCreditedAt = serverNow();

        /* 3. Sync totalBalance (derived) */
        cur.totalBalance = roundTo(
            (Number(cur.referralWallet) || 0) +
            (Number(cur.spinWallet) || 0) +
            (Number(cur.socialTasksWallet) || 0)
        );

        return cur;
    });
}

/* ============================================================
   RETRY
   ============================================================ */
window.retryLoad = function() {
    retryCount = 0;
    const e1 = document.getElementById('loaderError');
    if (e1) e1.style.display = 'none';
    const ls = document.getElementById('loadingScreen');
    if (ls) ls.classList.remove('hide');
    const user = auth.currentUser;
    if (user) loadUserData(user);
};

/* ============================================================
   AUTH BOOTSTRAP
   ============================================================ */
onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.replace('index.html'); return; }
    currentUser = user;
    loadUserData(user);
    bindStakeInput();
    updateCalculator();
});

/* ============================================================
   COPY / SOCIAL
   ============================================================ */
window.copyLink = function() {
    const inp = document.getElementById('referralLink');
    if (!inp || !inp.value) { showToast('No referral link available', 'error'); return; }
    const btn = document.querySelector('.copy-btn');
    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(inp.value).then(() => {
            if (btn) {
                btn.classList.add('copied');
                btn.innerHTML = '<i class="fas fa-check"></i> Copied!';
            }
            showToast('✅ Referral link copied!', 'success');
            setTimeout(() => {
                if (btn) {
                    btn.classList.remove('copied');
                    btn.innerHTML = '<i class="fas fa-copy"></i> Copy';
                }
            }, 3000);
        }).catch(() => fallbackCopy(inp));
    } else {
        fallbackCopy(inp);
    }
};

function fallbackCopy(inp) {
    try {
        inp.removeAttribute('readonly'); inp.select(); inp.setSelectionRange(0, inp.value.length);
        const ok = document.execCommand('copy');
        inp.setAttribute('readonly', '');
        showToast(ok ? '✅ Referral link copied!' : 'Link selected — please copy it manually.', ok ? 'success' : 'info');
    } catch (_) { inp.setAttribute('readonly', ''); showToast('Please copy the link manually.', 'info'); }
}

/* WhatsApp par referral link share (button ho to) */
window.shareWhatsApp = function() {
    const inp = document.getElementById('referralLink');
    if (!inp || !inp.value) { showToast('No referral link available', 'error'); return; }
    window.open('https://wa.me/?text=' + encodeURIComponent('RND Rewards join karein aur free RND kamaayein:\n' + inp.value), '_blank');
};

window.openFacebook = function() { window.open(SOCIAL_LINKS.facebook, '_blank'); };
window.openTwitter = function() { window.open(SOCIAL_LINKS.twitter, '_blank'); };

/* ============================================================
   NAVIGATION
   ============================================================ */
window.toggleSidebar = function() {
    const s = document.getElementById('sidebar');
    const o = document.getElementById('overlay');
    if (s) s.classList.toggle('open');
    if (o) o.classList.toggle('open');
};

window.navigateTo = function(page) {
    const pages = {
        'dashboard': 'dashboard.html',
        'profile': 'profile.html',
        'spin': 'spin.html',
        'tasks': 'social-tasks.html',
        'staking': 'dashboard.html',
        'withdraw': 'withdraw.html'
    };
    if (pages[page]) window.location.href = pages[page];
};

/* ============================================================
   LOGOUT
   ============================================================ */
window.logout = async function() {
    try {
        if (realtimeListener) { realtimeListener(); realtimeListener = null; }
        if (tickTimer) clearInterval(tickTimer);
        await signOut(auth);
        localStorage.clear();
        sessionStorage.clear();
        window.location.replace('index.html');
    } catch (error) {
        console.error('Logout error:', error);
        window.location.replace('index.html');
    }
};

window.addEventListener('pageshow', (event) => {
    if (event.persisted && !auth.currentUser) {
        window.location.replace('index.html');
    }
});

window.addEventListener('beforeunload', () => {
    if (realtimeListener) realtimeListener();
    if (tickTimer) clearInterval(tickTimer);
});

console.log('🔒 RND Dashboard loaded — v2 (.com)');
console.log('✅ Network-error safe retry (same requestId preserved)');
console.log('✅ Request reconciliation on failure');
console.log('✅ Existing stake recovery on "already processed"');
console.log('✅ Crash-safe atomic release');
console.log('✅ Idempotent releases (multi-tab safe)');
console.log('✅ UI text: "First Release In" (Option A)');
