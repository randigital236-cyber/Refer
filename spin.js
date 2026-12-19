/* ============================================================
   RND REWARDS — SPIN WHEEL
   - 6 segments: 0.70, 0.30, 0.12 (duplicated)
   - Cooldown: 8 hours between spins
   - Rewards: spinWallet + totalEarned
   v2:
   ✅ Wheel ab usi inaam par rukta hai jo milta hai (pehle pointer galat segment dikhata tha)
   ✅ Reward + cooldown ek hi atomic transaction me (staking ke baad purana balance wapas nahi aata,
      do tab se double spin nahi hota)
   ✅ Balance live update, 2 decimal me
   ✅ Timer background tab me bhi sahi chalta hai
   ✅ Wheel mobile / HD screen par sharp
   ============================================================ */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import {
    getDatabase, ref, onValue, runTransaction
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
const COOLDOWN_MS = 8 * 60 * 60 * 1000;   // 8 hours

const SEGMENTS = [
    { name: "0.70 RND", value: 0.70, color: "#FF6B6B" },
    { name: "0.30 RND", value: 0.30, color: "#4ECDC4" },
    { name: "0.12 RND", value: 0.12, color: "#FFEAA7" },
    { name: "0.70 RND", value: 0.70, color: "#45B7D1" },
    { name: "0.30 RND", value: 0.30, color: "#96CEB4" },
    { name: "0.12 RND", value: 0.12, color: "#DDA0DD" }
];

const PI = Math.PI;
const TAU = 2 * PI;
const segmentAngle = TAU / SEGMENTS.length;
const POINTER_ANGLE = -PI / 2;          // pointer wheel ke upar hai
const SPIN_DURATION = 4200;
const FULL_TURNS = 7;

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
let isSpinning = false;
let timerInterval = null;
let dataReady = false;
let unsubUser = null;

const canvas = document.getElementById("wheelCanvas");
const ctx = canvas.getContext("2d");
let currentAngle = 0;
let SIZE = 300;   // CSS pixels

const round8 = (n) => Math.round((Number(n) || 0) * 1e8) / 1e8;
const fmt2 = (n) => (Number(n) || 0).toFixed(2);

/* ============================================================
   LOADING SCREEN HELPERS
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
}, 10000);

/* ============================================================
   CANVAS SETUP — HD screens par sharp wheel
   ============================================================ */
function setupCanvas() {
    const cssW = Math.round(canvas.getBoundingClientRect().width) || 300;
    SIZE = cssW;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssW * dpr);
    canvas.style.height = cssW + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawWheel();
}

/* ============================================================
   DRAW WHEEL
   ============================================================ */
function drawWheel() {
    const width = SIZE;
    const height = SIZE;
    const centerX = width / 2;
    const centerY = height / 2;
    const radius = width / 2 - 10;
    const fontSize = Math.max(11, Math.round(SIZE / 21));

    ctx.clearRect(0, 0, width, height);

    for (let i = 0; i < SEGMENTS.length; i++) {
        const start = i * segmentAngle + currentAngle;
        const end = start + segmentAngle;

        ctx.beginPath();
        ctx.moveTo(centerX, centerY);
        ctx.arc(centerX, centerY, radius, start, end);
        ctx.closePath();
        ctx.fillStyle = SEGMENTS[i].color;
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,0.35)";
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.save();
        ctx.translate(centerX, centerY);
        ctx.rotate(start + segmentAngle / 2);
        ctx.fillStyle = "#1f2937";
        ctx.font = `bold ${fontSize}px Inter, sans-serif`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(SEGMENTS[i].name, radius - 16, 0);
        ctx.restore();
    }

    /* Center circle */
    ctx.beginPath();
    ctx.arc(centerX, centerY, 22, 0, TAU);
    ctx.fillStyle = "white";
    ctx.fill();
    ctx.strokeStyle = "#667eea";
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(centerX, centerY, 8, 0, TAU);
    ctx.fillStyle = "#667eea";
    ctx.fill();

    /* Pointer (top) */
    ctx.beginPath();
    ctx.moveTo(centerX - 13, 4);
    ctx.lineTo(centerX + 13, 4);
    ctx.lineTo(centerX, 26);
    ctx.closePath();
    ctx.fillStyle = "#dc2626";
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.8)";
    ctx.lineWidth = 2;
    ctx.stroke();
}

setupCanvas();
let resizeT;
window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (!isSpinning) setupCanvas(); }, 150); });

/* Segment `index` ka center pointer ke neeche lane wala angle */
function angleForSegment(index) {
    /* chhota random offset taaki har baar bilkul center par na ruke */
    const jitter = (Math.random() - 0.5) * segmentAngle * 0.6;
    const a = POINTER_ANGLE - (index * segmentAngle + segmentAngle / 2) + jitter;
    return ((a % TAU) + TAU) % TAU;
}

/* ============================================================
   AUTH + LIVE USER DATA
   ============================================================ */
onAuthStateChanged(auth, (user) => {
    if (!user) {
        window.location.replace('index.html');
        return;
    }
    currentUser = user;
    if (unsubUser) unsubUser();
    unsubUser = onValue(ref(db, 'users/' + user.uid), (snap) => {
        if (!snap.exists()) {
            window.location.replace('index.html');
            return;
        }
        userData = snap.val() || {};
        const sw = document.getElementById('spinWallet');
        if (sw) sw.innerText = fmt2(userData.spinWallet);
        if (!isSpinning) checkCooldown();
        if (!dataReady) {
            dataReady = true;
            hideLoadingScreen();
        }
    }, (error) => {
        console.error('DB error:', error);
        showLoadingError();
    });
});

/* ============================================================
   COOLDOWN
   ============================================================ */
function getLastSpin() {
    return Number(userData?.lastSpinTime) || 0;
}

function checkCooldown() {
    const lastSpin = getLastSpin();
    const btn = document.getElementById('spinBtn');
    const badge = document.getElementById('timerBadge');

    if (lastSpin > 0 && serverNow() - lastSpin < COOLDOWN_MS) {
        startTimer(lastSpin + COOLDOWN_MS);
        if (btn) btn.disabled = true;
        if (badge) badge.style.display = 'inline-flex';
    } else {
        if (timerInterval) clearInterval(timerInterval);
        if (btn) btn.disabled = false;
        if (badge) badge.style.display = 'none';
    }
}

function startTimer(endAt) {
    if (timerInterval) clearInterval(timerInterval);

    function updateTimer() {
        const remaining = endAt - serverNow();
        if (remaining <= 0) {
            clearInterval(timerInterval);
            const btn = document.getElementById('spinBtn');
            if (btn && !isSpinning) btn.disabled = false;
            const badge = document.getElementById('timerBadge');
            if (badge) badge.style.display = 'none';
            return;
        }
        const hours = Math.floor(remaining / 3600000);
        const minutes = Math.floor((remaining % 3600000) / 60000);
        const seconds = Math.floor((remaining % 60000) / 1000);
        const el = document.getElementById('countdownTimer');
        if (el) el.textContent = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }

    updateTimer();
    timerInterval = setInterval(updateTimer, 1000);
}

/* ============================================================
   RESULT MESSAGE
   ============================================================ */
let resultT;
function showResult(message, isWin) {
    const resultDiv = document.getElementById('resultMsg');
    if (!resultDiv) return;
    resultDiv.textContent = message;
    resultDiv.className = isWin ? 'result win' : 'result lose';
    resultDiv.style.display = 'block';
    clearTimeout(resultT);
    resultT = setTimeout(() => { resultDiv.style.display = 'none'; }, 5000);
}

function resetSpinButton() {
    const spinBtn = document.getElementById('spinBtn');
    if (spinBtn) spinBtn.innerHTML = '<i class="fas fa-sync-alt"></i> SPIN NOW';
    isSpinning = false;
    checkCooldown();
}

/* ============================================================
   START SPIN
   1) Inaam chuno  2) Atomic save (cooldown check ke saath)  3) Wheel usi inaam par roko
   ============================================================ */
window.startSpin = async function () {
    if (isSpinning || !currentUser || !userData) return;

    const lastSpin = getLastSpin();
    if (lastSpin > 0 && serverNow() - lastSpin < COOLDOWN_MS) {
        const remaining = COOLDOWN_MS - (serverNow() - lastSpin);
        const h = Math.floor(remaining / 3600000);
        const m = Math.floor((remaining % 3600000) / 60000);
        const s = Math.floor((remaining % 60000) / 1000);
        showResult(`⏰ आप ${h} घंटे ${m} मिनट ${s} सेकंड बाद ही दोबारा Spin कर सकते हैं!`, false);
        return;
    }

    isSpinning = true;
    const spinBtn = document.getElementById('spinBtn');
    spinBtn.disabled = true;
    spinBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Spinning...';

    const randomIndex = Math.floor(Math.random() * SEGMENTS.length);
    const prize = SEGMENTS[randomIndex];
    const spinTime = serverNow();

    /* Atomic: cooldown check + reward + lastSpinTime ek saath */
    let result;
    try {
        result = await runTransaction(ref(db, 'users/' + currentUser.uid), (cur) => {
            if (!cur) return cur;
            const last = Number(cur.lastSpinTime) || 0;
            if (last > 0 && spinTime - last < COOLDOWN_MS) return;   // abort — cooldown
            cur.spinWallet = round8((Number(cur.spinWallet) || 0) + prize.value);
            cur.totalEarned = round8((Number(cur.totalEarned) || 0) + prize.value);
            cur.lastSpinTime = spinTime;
            return cur;
        });
    } catch (err) {
        console.error('Spin save error:', err);
        const denied = /permission/i.test(String(err && (err.code || err.message)));
        showResult(denied
            ? '❌ Spin save nahi hua. Page refresh karke dobara try karein (phone ka date/time auto par rakhein).'
            : '❌ Network error! Please check your internet and try again.', false);
        resetSpinButton();
        return;
    }

    if (!result.committed) {
        showResult('⏰ Spin already used. Please wait for the timer.', false);
        resetSpinButton();
        return;
    }

    /* Wheel ko jeete hue segment par roko */
    const startAngle = currentAngle;
    const startNorm = ((startAngle % TAU) + TAU) % TAU;
    let delta = angleForSegment(randomIndex) - startNorm;
    if (delta < 0) delta += TAU;
    const targetRotation = startAngle + FULL_TURNS * TAU + delta;
    const startTime = performance.now();

    function animate(now) {
        const progress = Math.min(1, (now - startTime) / SPIN_DURATION);
        const easeOut = 1 - Math.pow(1 - progress, 4);
        currentAngle = startAngle + (targetRotation - startAngle) * easeOut;
        drawWheel();

        if (progress < 1) {
            requestAnimationFrame(animate);
        } else {
            currentAngle = targetRotation % TAU;
            drawWheel();
            showResult(`🎉 Congratulations! You won ${prize.value.toFixed(2)} RND! 🎉`, true);
            resetSpinButton();
        }
    }
    requestAnimationFrame(animate);
};

/* ============================================================
   NAVIGATION
   ============================================================ */
window.toggleSidebar = function () {
    document.getElementById('sidebar').classList.toggle('open');
    document.getElementById('overlay').classList.toggle('open');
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
        if (timerInterval) clearInterval(timerInterval);
        await signOut(auth);
    } catch (e) { console.warn('Logout error:', e); }
    try { localStorage.clear(); sessionStorage.clear(); } catch (_) {}
    window.location.replace('index.html');
};

window.addEventListener('pageshow', (event) => {
    if (event.persisted && !auth.currentUser) window.location.replace('index.html');
});

window.addEventListener('beforeunload', () => {
    if (unsubUser) unsubUser();
    if (timerInterval) clearInterval(timerInterval);
});

console.log('🎰 RND Spin Wheel loaded — v2');
