/* ============================================================
   RND REWARDS — MY REFERRALS (profile page)
   Firebase Auth + Realtime Database
   Loading screen: data आने तक spinner
   ============================================================ */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { getDatabase, ref, get } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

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

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

/* ---------- STATE ---------- */
let currentUser = null;
let dataReady = false;
const userCache = {};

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

/* Timeout safety — 10 सेकंड में data न आए तो error */
setTimeout(() => {
    if (!dataReady) showLoadingError();
}, 10000);

/* ============================================================
   AUTH STATE
   ============================================================ */
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.replace('index.html');
        return;
    }
    currentUser = user;

    try {
        await loadReferrals();
        dataReady = true;
        hideLoadingScreen();
    } catch (err) {
        console.error('Load error:', err);
        showLoadingError();
    }
});

/* ============================================================
   HELPERS
   ============================================================ */
/* Firebase array kabhi object ban jaata hai — dono sambhalo, duplicate hatao */
function toIdList(v) {
    let list = [];
    if (Array.isArray(v)) list = v;
    else if (v && typeof v === 'object') list = Object.values(v);
    return [...new Set(list.filter(x => typeof x === 'string' && x))];
}

/* Sirf zaroori users padhta hai (pehle saare users download hote the) */
async function getUserInfo(uid) {
    if (userCache[uid]) return userCache[uid];
    let info = { uid, name: 'Member', referralCode: '—', createdAt: null };
    /* Database Rules sirf naam, code aur join date padhne dete hain (email/balance nahi) */
    const read = (field) => get(ref(db, `users/${uid}/${field}`)).then(s => s.val()).catch(() => null);
    try {
        const [name, code, createdAt] = await Promise.all([read('name'), read('referralCode'), read('createdAt')]);
        info = {
            uid,
            name: name || 'Member',
            referralCode: code || '—',
            createdAt: createdAt || null
        };
    } catch (e) {
        console.warn('User read failed:', uid, e);
    }
    userCache[uid] = info;
    return info;
}

/* ============================================================
   LOAD REFERRALS (level1 / level2)
   ============================================================ */
async function loadReferrals() {
    const referralsRef = ref(db, 'referrals/' + currentUser.uid);
    const snapshot = await get(referralsRef);
    const referrals = snapshot.val() || {};

    const level1 = toIdList(referrals.level1);
    const level2 = toIdList(referrals.level2);

    const el1c = document.getElementById('level1Count');
    const el2c = document.getElementById('level2Count');
    const el1b = document.getElementById('level1Badge');
    const el2b = document.getElementById('level2Badge');

    if (el1c) el1c.innerText = level1.length;
    if (el2c) el2c.innerText = level2.length;
    if (el1b) el1b.textContent = level1.length + ' Members';
    if (el2b) el2b.textContent = level2.length + ' Members';

    const [users1, users2] = await Promise.all([
        Promise.all(level1.map(getUserInfo)),
        Promise.all(level2.map(getUserInfo))
    ]);
    displayReferrals('level1', users1);
    displayReferrals('level2', users2);
}

/* ============================================================
   DISPLAY REFERRALS (newest first)
   ============================================================ */
function formatDate(v) {
    const d = v ? new Date(v) : null;
    return d && !isNaN(d) ? d.toLocaleDateString('hi-IN') : '—';
}

function displayReferrals(level, users) {
    const container = document.getElementById(level + 'List');
    if (!container) return;

    if (!users || users.length === 0) {
        if (level === 'level1') {
            container.innerHTML = `
                <div class="empty-state">
                    <i class="fas fa-user-plus"></i>
                    <p>No direct referrals yet</p>
                    <small>Share your referral link to invite friends!</small>
                </div>`;
        } else {
            container.innerHTML = `
                <div class="empty-state">
                    <i class="fas fa-users-slash"></i>
                    <p>No indirect referrals yet</p>
                    <small>When your direct referrals invite others, they'll appear here!</small>
                </div>`;
        }
        return;
    }

    const sorted = [...users].sort((a, b) => (new Date(b.createdAt || 0)) - (new Date(a.createdAt || 0)));
    container.innerHTML = '';
    sorted.forEach((user) => {
        const div = document.createElement('div');
        div.className = 'referral-item';
        div.innerHTML = `
            <div class="referral-info">
                <div class="referral-avatar"><i class="fas fa-user"></i></div>
                <div>
                    <div class="referral-name">${escapeHtml(user.name)}</div>
                    <div class="referral-date">
                        <i class="far fa-calendar-alt"></i>
                        ${formatDate(user.createdAt)}
                    </div>
                </div>
            </div>
            <div class="referral-code">${escapeHtml(user.referralCode)}</div>`;
        container.appendChild(div);
    });
}

/* ============================================================
   UTILITY
   ============================================================ */
function escapeHtml(text) {
    if (text == null) return '';
    const div = document.createElement('div');
    div.textContent = String(text);
    return div.innerHTML;
}

/* ============================================================
   NAVIGATION
   ============================================================ */
window.toggleSidebar = function() {
    document.getElementById('sidebar').classList.toggle('open');
    document.getElementById('overlay').classList.toggle('open');
};

window.navigateTo = function(page) {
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

window.logout = async function() {
    try { await signOut(auth); } catch (e) { console.warn('Logout error:', e); }
    try { localStorage.clear(); sessionStorage.clear(); } catch (_) {}
    window.location.replace('index.html');
};

window.addEventListener('pageshow', (event) => {
    if (event.persisted && !auth.currentUser) window.location.replace('index.html');
});

console.log('👥 RND Referrals page loaded — v2');
