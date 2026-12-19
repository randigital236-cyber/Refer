/* ============================================================
   RND REWARDS — SOCIAL TASKS
   - Simple flow: Open → Upload → Verify
   - Rewards: +1 RND to socialTasksWallet + totalEarned
   - Loading screen: data आने तक spinner, फिर hide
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

const SOCIAL_LINKS = {
    facebook: "https://www.facebook.com/profile.php?id=61590396932149",
    twitter: "https://x.com/RanDigitalRND"
};

const MAX_FILE_SIZE = 5 * 1024 * 1024;   // 5 MB

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

/* ---------- STATE ---------- */
let currentUser = null;
let userData = null;
let unsubUser = null;
let eventsBound = false;

const taskState = {
    facebook: { opened: false, hasImage: false },
    twitter:  { opened: false, hasImage: false }
};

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

/* Timeout safety */
setTimeout(() => {
    const ls = document.getElementById('loadingScreen');
    if (ls && !ls.classList.contains('hide')) {
        showLoadingError();
    }
}, 8000);

/* ============================================================
   OPEN FACEBOOK / TWITTER
   ============================================================ */
window.openFacebookPage = function () {
    if (userData?.socialTasks?.facebook === true) {
        alert('⚠️ आप पहले ही Facebook Task Complete कर चुके हैं!');
        return;
    }

    taskState.facebook.opened = true;
    window.open(SOCIAL_LINKS.facebook, '_blank');

    document.getElementById('fbInfoMsg').style.display = 'block';
    document.getElementById('fbUploadArea').style.display = 'block';

    if (taskState.facebook.hasImage) {
        document.getElementById('fbVerifyBtn').disabled = false;
    }
};

window.openTwitterPage = function () {
    if (userData?.socialTasks?.twitter === true) {
        alert('⚠️ आप पहले ही Twitter Task Complete कर चुके हैं!');
        return;
    }

    taskState.twitter.opened = true;
    window.open(SOCIAL_LINKS.twitter, '_blank');

    document.getElementById('twInfoMsg').style.display = 'block';
    document.getElementById('twUploadArea').style.display = 'block';

    if (taskState.twitter.hasImage) {
        document.getElementById('twVerifyBtn').disabled = false;
    }
};

/* ============================================================
   FILE UPLOAD
   ============================================================ */
function setupFileUpload(type) {
    const prefix = type === 'facebook' ? 'fb' : 'tw';
    const fileInput = document.getElementById(`${prefix}File`);
    const previewDiv = document.getElementById(`${prefix}PreviewDiv`);
    const verifyBtn = document.getElementById(`${prefix}VerifyBtn`);

    if (!fileInput) return;

    fileInput.addEventListener('change', function (e) {
        const file = e.target.files[0];
        if (!file) return;

        if (file.size > MAX_FILE_SIZE) {
            alert('❌ File too large! Max 5 MB.');
            fileInput.value = '';
            return;
        }
        if (!file.type.startsWith('image/')) {
            alert('❌ Please select an image file.');
            fileInput.value = '';
            return;
        }

        const reader = new FileReader();
        reader.onload = function (ev) {
            previewDiv.innerHTML = `<img src="${ev.target.result}" class="preview-img" alt="Preview">`;
            taskState[type].hasImage = true;

            if (!taskState[type].opened) {
                alert('⚠️ You can upload, but please complete the task on ' +
                      (type === 'facebook' ? 'Facebook' : 'Twitter') + ' first!');
            }
            verifyBtn.disabled = false;
        };
        reader.readAsDataURL(file);
    });
}

/* ============================================================
   VERIFY TASK — atomic (double click / do tab se double reward nahi)
   ============================================================ */
const VERIFY_LABEL = '<i class="fas fa-check-circle"></i> Submit & Verify (+1 RND)';

function showCompleted(prefix) {
    const set = (id, prop, val) => { const el = document.getElementById(id); if (el) el.style[prop] = val; };
    const ob = document.getElementById(`${prefix}OpenBtn`); if (ob) ob.disabled = true;
    set(`${prefix}UploadArea`, 'display', 'none');
    set(`${prefix}Completed`, 'display', 'block');
    set(`${prefix}AlreadyDone`, 'display', 'block');
    set(`${prefix}InfoMsg`, 'display', 'none');
}

async function verifyTask(type) {
    const prefix = type === 'facebook' ? 'fb' : 'tw';
    const label = type === 'facebook' ? 'Facebook' : 'Twitter';
    const verifyBtn = document.getElementById(`${prefix}VerifyBtn`);
    if (!verifyBtn || verifyBtn.dataset.busy === '1') return;

    if (userData?.socialTasks?.[type] === true) {
        alert('⚠️ This task is already completed!');
        return;
    }
    if (!taskState[type].hasImage) {
        alert('❌ Please select a screenshot first!');
        return;
    }

    if (!taskState[type].opened) {
        const proceed = confirm(
            '⚠️ आपने "Open" button नहीं दबाया!\n\n' +
            'क्या आपने actually ' + label + ' पर task पूरा किया है?\n\n' +
            'Yes दबाएँ तो Verify हो जाएगा।'
        );
        if (!proceed) return;
    }

    verifyBtn.dataset.busy = '1';
    verifyBtn.disabled = true;
    verifyBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Verifying...';

    try {
        const result = await runTransaction(ref(db, `users/${currentUser.uid}`), (cur) => {
            if (!cur) return cur;
            cur.socialTasks = cur.socialTasks || {};
            if (cur.socialTasks[type] === true) return;   // abort — pehle se complete
            cur.socialTasks[type] = true;
            cur.socialTasks[`${type}CompletedAt`] = new Date().toISOString();
            cur.socialTasksWallet = Math.round(((Number(cur.socialTasksWallet) || 0) + 1) * 1e8) / 1e8;
            cur.totalEarned = Math.round(((Number(cur.totalEarned) || 0) + 1) * 1e8) / 1e8;
            return cur;
        });

        if (!result.committed) {
            showCompleted(prefix);
            alert('⚠️ This task was already completed.');
            return;
        }

        const fresh = result.snapshot.val() || {};
        userData = fresh;
        showCompleted(prefix);

        const both = fresh.socialTasks?.facebook === true && fresh.socialTasks?.twitter === true;
        alert(`✅ ${label} Task Verified!\n+1 RND added to your Social Tasks Wallet.` +
              (both ? '\n\n🎉 Dono tasks complete! Ab aap Dashboard par Staking kar sakte hain.' : ''));

    } catch (error) {
        console.error('Verify error:', error);
        alert('❌ Verification failed. Please check your internet and try again.');
        verifyBtn.disabled = false;
    } finally {
        verifyBtn.dataset.busy = '';
        verifyBtn.innerHTML = VERIFY_LABEL;
    }
}

/* ============================================================
   LOAD TASK STATUS (user ka khula hua upload area band nahi hota)
   ============================================================ */
function applyTaskStatus(type) {
    const prefix = type === 'facebook' ? 'fb' : 'tw';
    const tasks = userData?.socialTasks || {};
    if (tasks[type] === true) {
        showCompleted(prefix);
        return;
    }
    const ob = document.getElementById(`${prefix}OpenBtn`); if (ob) ob.disabled = false;
    const show = taskState[type].opened || taskState[type].hasImage;
    const ua = document.getElementById(`${prefix}UploadArea`); if (ua) ua.style.display = show ? 'block' : 'none';
    const cp = document.getElementById(`${prefix}Completed`); if (cp) cp.style.display = 'none';
    const ad = document.getElementById(`${prefix}AlreadyDone`); if (ad) ad.style.display = 'none';
}

function loadTaskStatus() {
    applyTaskStatus('facebook');
    applyTaskStatus('twitter');
}

/* ============================================================
   USER LISTENER
   ============================================================ */
function attachUserListener(uid) {
    if (unsubUser) unsubUser();
    const userRef = ref(db, `users/${uid}`);
    unsubUser = onValue(userRef, (snap) => {
        if (!snap.exists()) {
            window.location.href = 'index.html';
            return;
        }
        userData = snap.val() || {};
        if (!userData.socialTasks) userData.socialTasks = {};

        /* ⭐ Data आया — page दिखाओ */
        loadTaskStatus();
        hideLoadingScreen();
    }, (error) => {
        console.error('DB error:', error);
        showLoadingError();
    });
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

    if (!eventsBound) {
        eventsBound = true;
        setupFileUpload('facebook');
        setupFileUpload('twitter');
        document.getElementById('fbVerifyBtn').addEventListener('click', () => verifyTask('facebook'));
        document.getElementById('twVerifyBtn').addEventListener('click', () => verifyTask('twitter'));
    }
});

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
        await signOut(auth);
    } catch (e) { console.warn('Logout error:', e); }
    try { localStorage.clear(); sessionStorage.clear(); } catch (_) {}
    window.location.replace('index.html');
};

window.addEventListener('beforeunload', () => {
    if (unsubUser) unsubUser();
});

console.log('📱 RND Social Tasks loaded — v2');
