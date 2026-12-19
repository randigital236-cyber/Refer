/* ============================================================
   RND REWARDS — INDEX (Signup / Login / Forgot Password)
   Firebase Auth + Realtime Database
   Referral reward: Level-1 referrer +2 RND, Level-2 referrer +1 RND, new user +1 RND (same as before)
   v2 (.com):
   ✅ Official domain: app.rndrandigital.com (referral + email links)
   ✅ User record is saved BEFORE the verification email (no "Account not found" accounts)
   ✅ Referral credit is atomic (two signups at once no longer lose RND)
   ✅ Referral code lookup without downloading every user
   ✅ Google login: creates the account if missing, clear messages for blocked popups
   ✅ Email verified status refreshed correctly after clicking the link
   ============================================================ */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import {
    getAuth,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
    sendPasswordResetEmail,
    sendEmailVerification,
    applyActionCode,
    GoogleAuthProvider,
    signInWithPopup,
    onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import {
    getDatabase, ref, set, get, update, runTransaction, query, orderByChild, equalTo, limitToFirst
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

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

/* Official website (purana .in domain ab use nahi hota) */
const OFFICIAL_DOMAIN = "https://app.rndrandigital.com";
const actionCodeSettings = {
    url: OFFICIAL_DOMAIN + '/index.html',
    handleCodeInApp: false
};

/* Form submit / Google flow chal raha ho to auto-redirect na kare */
let flowBusy = false;

/* ============================================================
   SMALL HELPERS
   ============================================================ */
const $ = (id) => document.getElementById(id);

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
}

function setMessage(id, type, html) {
    const el = $(id);
    if (!el) return;
    el.className = type ? `message show ${type}` : 'message';
    el.innerHTML = html || '';
}

function setBtnLoading(btn, on) {
    if (!btn) return;
    btn.classList.toggle('loading', !!on);
    btn.disabled = !!on;
}

function saveLocalSession(user, userData, fallbackName) {
    try {
        localStorage.setItem('userReferralCode', userData?.referralCode || '');
        localStorage.setItem('userName', userData?.name || fallbackName || user.displayName || 'User');
        localStorage.setItem('userId', user.uid);
        localStorage.setItem('userEmail', user.email || '');
    } catch (_) { /* private mode */ }
}

function goDashboard(delay = 0) {
    setTimeout(() => { window.location.replace('dashboard.html'); }, delay);
}

/* Verification email: pehle official domain ke saath, fail ho to Firebase ke default link ke saath */
async function sendVerification(user) {
    try {
        await sendEmailVerification(user, actionCodeSettings);
    } catch (err) {
        if (err && (err.code === 'auth/unauthorized-continue-uri' || err.code === 'auth/invalid-continue-uri' || err.code === 'auth/missing-continue-uri')) {
            await sendEmailVerification(user);
        } else {
            throw err;
        }
    }
    try { localStorage.setItem('rndVerifySentAt', String(Date.now())); } catch (_) {}
}

function canResendVerification() {
    try {
        const last = Number(localStorage.getItem('rndVerifySentAt')) || 0;
        return Date.now() - last > 60 * 1000;
    } catch (_) { return true; }
}

/* ============================================================
   NOTIFICATION POPUP
   ============================================================ */
function showNotification(title, message) {
    const container = $('notificationContainer');
    if (!container) return;
    const popup = document.createElement('div');
    popup.className = 'notification-popup';
    popup.innerHTML = `
        <i class="fas fa-envelope"></i>
        <div class="notification-content">
            <div class="notification-title">${title}</div>
            <div class="notification-message">${message}</div>
        </div>
        <i class="fas fa-times notification-close"></i>`;
    popup.querySelector('.notification-close').addEventListener('click', () => popup.remove());
    container.appendChild(popup);
    setTimeout(() => popup.remove(), 9000);
}

/* ============================================================
   REFERRAL CODE FROM URL (localStorage me bhi yaad rakhta hai)
   ============================================================ */
function normalizeCode(code) {
    return String(code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function getReferralCodeFromURL() {
    const fromUrl = normalizeCode(new URLSearchParams(window.location.search).get('ref'));
    if (fromUrl) {
        try { localStorage.setItem('rndRefCode', fromUrl); } catch (_) {}
        return fromUrl;
    }
    try { return normalizeCode(localStorage.getItem('rndRefCode')); } catch (_) { return ''; }
}

function setReferralCodeFromURL() {
    const refCode = getReferralCodeFromURL();
    const input = $('referralCode');
    if (refCode && input && !input.value) input.value = refCode;
}

/* ============================================================
   REFERRAL CODE GENERATION — UNCHANGED
   ============================================================ */
function generateReferralCode(userId) {
    return userId.substring(0, 8).toUpperCase();
}

/* Referral code -> uid (pehle chhota index, phir query, phir purana tareeka) */
async function findUidByReferralCode(code) {
    code = normalizeCode(code);
    if (!code) return null;

    try {
        const idx = await get(ref(db, 'referralCodes/' + code));
        if (idx.exists() && typeof idx.val() === 'string') return idx.val();
    } catch (_) { /* rules me path allowed nahi — aage try */ }

    try {
        const q = query(ref(db, 'users'), orderByChild('referralCode'), equalTo(code), limitToFirst(1));
        const snap = await get(q);
        if (snap.exists()) return Object.keys(snap.val())[0];
    } catch (_) { /* aage try */ }

    try {
        const snap = await get(ref(db, 'users'));
        const users = snap.val() || {};
        for (const uid in users) {
            if (users[uid] && users[uid].referralCode === code) return uid;
        }
    } catch (_) {}
    return null;
}

async function getReferredBy(uid) {
    if (!uid) return null;
    try {
        const snap = await get(ref(db, `users/${uid}/referredBy`));
        return snap.exists() ? snap.val() : null;
    } catch (_) { return null; }
}

/* Atomic +amount (do log ek saath join karein to bhi sahi count) */
async function addToNumber(path, amount) {
    await runTransaction(ref(db, path), (cur) => {
        const v = Number(cur) || 0;
        return Math.round((v + amount) * 1e8) / 1e8;
    });
}

/* Atomic list push (duplicate nahi hota) */
async function addToList(path, uid) {
    await runTransaction(ref(db, path), (cur) => {
        let list = [];
        if (Array.isArray(cur)) list = cur.filter(Boolean);
        else if (cur && typeof cur === 'object') list = Object.values(cur).filter(Boolean);
        if (list.includes(uid)) return;  // abort — pehle se hai
        list.push(uid);
        return list;
    });
}

/* ============================================================
   SAVE USER TO DATABASE
   Referral logic same as before:
   - New user with referrer → referralWallet: 1, totalEarned: 1
   - Level-1 referrer → +2 RND
   - Level-2 referrer → +1 RND
   Returns { code, referrerFound }
   ============================================================ */
async function saveUserToDatabase(user, name, referralCodeFromInput, isEmailVerified = false) {
    const userRef = ref(db, 'users/' + user.uid);

    /* Record pehle se hai to dobara reward nahi */
    const existing = await get(userRef);
    if (existing.exists()) {
        return { code: existing.val().referralCode || generateReferralCode(user.uid), referrerFound: !!existing.val().referredBy, existed: true };
    }

    const userReferralCode = generateReferralCode(user.uid);
    const enteredCode = normalizeCode(referralCodeFromInput);
    let referredBy = null, level1Referrer = null;

    if (enteredCode && enteredCode !== userReferralCode) {
        referredBy = await findUidByReferralCode(enteredCode);
        if (referredBy === user.uid) referredBy = null;
        if (referredBy) level1Referrer = await getReferredBy(referredBy);
        if (level1Referrer === user.uid) level1Referrer = null;
    }

    const userData = {
        name: String(name || '').trim().slice(0, 60) || 'User',
        email: user.email,
        userId: user.uid,
        referralCode: userReferralCode,
        referredBy: referredBy || null,
        referralWallet: referredBy ? 1 : 0,
        spinWallet: 0,
        totalEarned: referredBy ? 1 : 0,
        totalWithdrawn: 0,
        status: 'active',
        emailVerified: isEmailVerified,
        createdAt: new Date().toISOString(),
        socialTasks: {}
    };

    await set(userRef, userData);
    try { await set(ref(db, 'referrals/' + user.uid), { level1: [], level2: [] }); } catch (e) { console.warn('referrals init:', e); }
    /* Chhota index taaki agli baar referral code turant mile (rules allow na karein to skip) */
    try { await set(ref(db, 'referralCodes/' + userReferralCode), user.uid); } catch (_) {}

    if (referredBy) {
        try {
            await addToNumber(`users/${referredBy}/referralWallet`, 2);
            await addToNumber(`users/${referredBy}/totalEarned`, 2);
            await addToList(`referrals/${referredBy}/level1`, user.uid);
        } catch (e) { console.error('Level-1 referral credit error:', e); }

        if (level1Referrer) {
            try {
                await addToNumber(`users/${level1Referrer}/referralWallet`, 1);
                await addToNumber(`users/${level1Referrer}/totalEarned`, 1);
                await addToList(`referrals/${level1Referrer}/level2`, user.uid);
            } catch (e) { console.error('Level-2 referral credit error:', e); }
        }
    }

    return { code: userReferralCode, referrerFound: !!referredBy, enteredCode: !!enteredCode };
}

/* ============================================================
   AUTH STATE — verified user ko dashboard bhejo
   ============================================================ */
onAuthStateChanged(auth, async (user) => {
    if (!user || flowBusy) return;

    try {
        /* Email link click karne ke baad naya status lene ke liye */
        try { await user.reload(); } catch (_) {}
        const fresh = auth.currentUser;
        if (!fresh || flowBusy) return;

        if (fresh.emailVerified !== true) {
            console.log('Email not verified for:', fresh.email);
            return;
        }

        const userRef = ref(db, 'users/' + fresh.uid);
        let snapshot = await get(userRef);

        /* Record kisi wajah se nahi bana tha — ab bana dete hain */
        if (!snapshot.exists()) {
            await saveUserToDatabase(fresh, fresh.displayName || (fresh.email || '').split('@')[0], getReferralCodeFromURL(), true);
            snapshot = await get(userRef);
        }
        const userData = snapshot.val();

        if (userData && userData.status && userData.status !== 'active') {
            setMessage('loginMessage', 'error', 'Account is blocked. Contact support.');
            window.showLogin();
            setMessage('loginMessage', 'error', 'Account is blocked. Contact support.');
            return;
        }

        if (userData && userData.emailVerified !== true) {
            try { await update(userRef, { emailVerified: true }); } catch (_) {}
        }

        saveLocalSession(fresh, userData);
        goDashboard();
    } catch (error) {
        console.error('Auth state error:', error);
    }
});

/* ============================================================
   EMAIL VERIFICATION HANDLER (agar link seedha is page par aaye)
   ============================================================ */
async function handleEmailVerification() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('mode') !== 'verifyEmail') return;
    const actionCode = params.get('oobCode');
    if (!actionCode) return;
    try {
        await applyActionCode(auth, actionCode);
        history.replaceState(null, '', window.location.pathname);
        if (auth.currentUser) {
            await auth.currentUser.reload();
            if (auth.currentUser.emailVerified) {
                try { await update(ref(db, 'users/' + auth.currentUser.uid), { emailVerified: true }); } catch (_) {}
                goDashboard();
                return;
            }
        }
        window.showLogin();
        setMessage('loginMessage', 'success', '✅ Email verified! Please sign in.');
    } catch (error) {
        console.error("Verification error:", error);
        window.showLogin();
        setMessage('loginMessage', 'error', 'Verification link expired or already used. Please sign in to get a new link.');
    }
}

/* ============================================================
   NAVIGATION (Card switch)
   ============================================================ */
window.showLogin = function () {
    $('signupCard').style.display = 'none';
    $('loginCard').style.display = 'block';
    $('forgotCard').style.display = 'none';
    setMessage('loginMessage', '', '');
};

window.showSignup = function () {
    $('signupCard').style.display = 'block';
    $('loginCard').style.display = 'none';
    $('forgotCard').style.display = 'none';
    setMessage('message', '', '');
    setReferralCodeFromURL();
};

window.showForgotPassword = function () {
    $('loginCard').style.display = 'none';
    $('forgotCard').style.display = 'block';
    setMessage('forgotMessage', '', '');
    const le = $('loginEmail'), fe = $('forgotEmail');
    if (le && fe && le.value && !fe.value) fe.value = le.value.trim();
};

setReferralCodeFromURL();

/* ============================================================
   USER-FRIENDLY ERROR MESSAGES
   ============================================================ */
function getUserFriendlyError(errorCode) {
    const errors = {
        'auth/email-already-in-use': 'This email is already registered. Please login.',
        'auth/user-not-found': 'No account found with this email.',
        'auth/wrong-password': 'Incorrect email or password. Please try again.',
        'auth/invalid-credential': 'Incorrect email or password. Please try again.',
        'auth/invalid-login-credentials': 'Incorrect email or password. Please try again.',
        'auth/weak-password': 'Password must be at least 6 characters.',
        'auth/too-many-requests': 'Too many attempts. Please wait a few minutes and try again.',
        'auth/network-request-failed': 'Network error. Please check your internet connection.',
        'auth/invalid-email': 'Invalid email address.',
        'auth/user-disabled': 'This account has been disabled.',
        'auth/operation-not-allowed': 'This login method is not enabled.',
        'auth/account-exists-with-different-credential': 'An account exists with this email. Please login with your password.',
        'auth/popup-blocked': 'Popup was blocked. Please allow popups, or open this site in Chrome/Safari.',
        'auth/popup-closed-by-user': 'Google sign-in was closed. Please try again.',
        'auth/cancelled-popup-request': 'Google sign-in was cancelled. Please try again.',
        'auth/operation-not-supported-in-this-environment': 'Google sign-in does not work inside this app browser. Please open the link in Chrome or Safari, or use email & password.',
        'auth/web-storage-unsupported': 'Google sign-in does not work inside this app browser. Please open the link in Chrome or Safari.',
        'auth/unauthorized-domain': 'This website is not yet allowed for Google sign-in. Please use email & password, or contact support.',
        'PERMISSION_DENIED': 'Server permission error. Please contact support.'
    };
    return errors[errorCode] || 'Something went wrong. Please try again.';
}

/* ============================================================
   SIGNUP FORM
   ============================================================ */
$('signupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('name').value.trim();
    const email = $('email').value.trim();
    const password = $('password').value;
    const referralCode = $('referralCode').value;
    const btn = $('signupBtn');

    setMessage('message', '', '');

    if (name.length < 2) { setMessage('message', 'error', 'Please enter your full name.'); return; }
    if (password.length < 6) { setMessage('message', 'error', 'Password must be at least 6 characters!'); return; }
    if (btn.disabled) return;

    flowBusy = true;
    setBtnLoading(btn, true);
    try {
        const userCredential = await createUserWithEmailAndPassword(auth, email, password);
        const user = userCredential.user;

        /* 1) Pehle database me account (email fail ho to bhi account bana rahe) */
        const saved = await saveUserToDatabase(user, name, referralCode, false);

        /* 2) Phir verification email */
        let emailOk = true;
        try { await sendVerification(user); } catch (err) { emailOk = false; console.error('Verification email error:', err); }

        const refNote = saved.enteredCode && !saved.referrerFound
            ? '<br><br>⚠️ Referral code not found — account created without a referrer.'
            : (saved.referrerFound ? '<br><br>🎁 Referral applied: +1 RND added to your wallet.' : '');

        if (emailOk) {
            showNotification('📧 Verification Email Sent!',
                `✅ Verification email sent to ${escapeHtml(email)}!<br><br>📌 Please check your Inbox or Spam folder.`);
            setMessage('message', 'info',
                `<i class="fas fa-envelope"></i> ✅ Account created! Verification email sent.<br><br><strong>📧 Check your email inbox or spam folder</strong><br><br>Click the link in the email, then sign in here.${refNote}`);
        } else {
            setMessage('message', 'info',
                `✅ Account created!${refNote}<br><br>⚠️ Verification email could not be sent right now. Please <a onclick="showLogin()" style="color:#a78bfa;cursor:pointer;text-decoration:underline">sign in</a> after a minute to get a new link.`);
        }
        $('signupForm').reset();
        setReferralCodeFromURL();
    } catch (error) {
        setMessage('message', 'error', getUserFriendlyError(error.code));
    } finally {
        flowBusy = false;
        setBtnLoading(btn, false);
    }
});

/* ============================================================
   LOGIN FORM
   ============================================================ */
$('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('loginEmail').value.trim();
    const password = $('loginPassword').value;
    const btn = $('loginBtn');

    setMessage('loginMessage', '', '');
    if (btn.disabled) return;
    flowBusy = true;
    setBtnLoading(btn, true);

    try {
        const userCredential = await signInWithEmailAndPassword(auth, email, password);
        const user = userCredential.user;
        try { await user.reload(); } catch (_) {}

        if (!auth.currentUser.emailVerified) {
            if (canResendVerification()) {
                try {
                    await sendVerification(auth.currentUser);
                    setMessage('loginMessage', 'error', '❌ Email not verified! A new verification link has been sent. Check your inbox and spam folder.');
                } catch (err) {
                    setMessage('loginMessage', 'error', '❌ Email not verified! ' + getUserFriendlyError(err.code));
                }
            } else {
                setMessage('loginMessage', 'error', '❌ Email not verified! A link was sent less than a minute ago. Please check your inbox and spam folder.');
            }
            return;
        }

        const userRef = ref(db, 'users/' + user.uid);
        let snapshot = await get(userRef);
        if (!snapshot.exists()) {
            await saveUserToDatabase(user, user.displayName || email.split('@')[0], getReferralCodeFromURL(), true);
            snapshot = await get(userRef);
        }
        const userData = snapshot.val();

        if (userData && (!userData.status || userData.status === 'active')) {
            if (userData.emailVerified !== true) { try { await update(userRef, { emailVerified: true }); } catch (_) {} }
            saveLocalSession(user, userData);
            setMessage('loginMessage', 'success', 'Login successful! Redirecting...');
            goDashboard(700);
        } else {
            setMessage('loginMessage', 'error', 'Account is blocked. Contact support.');
        }
    } catch (error) {
        setMessage('loginMessage', 'error', getUserFriendlyError(error.code));
    } finally {
        flowBusy = false;
        setBtnLoading(btn, false);
    }
});

/* ============================================================
   GOOGLE SIGN-IN (signup aur login dono se — account na ho to ban jaata hai)
   ============================================================ */
async function handleGoogleSignIn(isSignup = true) {
    const msgId = isSignup ? 'message' : 'loginMessage';
    const referralCode = isSignup ? $('referralCode').value : getReferralCodeFromURL();
    const btn = isSignup ? $('googleSignupBtn') : $('googleLoginBtn');
    if (btn.disabled) return;

    setMessage(msgId, '', '');
    btn.disabled = true;
    btn.style.opacity = '0.7';
    flowBusy = true;

    try {
        const result = await signInWithPopup(auth, googleProvider);
        const user = result.user;
        const name = user.displayName || (user.email || '').split('@')[0];
        const userRef = ref(db, 'users/' + user.uid);
        const snapshot = await get(userRef);

        if (snapshot.exists()) {
            const userData = snapshot.val();
            if (!userData.status || userData.status === 'active') {
                saveLocalSession(user, userData, name);
                setMessage(msgId, 'success', 'Login successful! Redirecting...');
                goDashboard(800);
            } else {
                setMessage(msgId, 'error', 'Account is blocked. Contact support.');
            }
        } else {
            const saved = await saveUserToDatabase(user, name, referralCode, true);
            saveLocalSession(user, { referralCode: saved.code, name }, name);
            const refNote = saved.enteredCode && !saved.referrerFound ? ' (Referral code not found)' : '';
            setMessage(msgId, 'success', `Account created!${refNote} Redirecting...`);
            goDashboard(1500);
        }
    } catch (error) {
        console.error('Google sign-in error:', error);
        setMessage(msgId, 'error', getUserFriendlyError(error.code) || 'Google sign in failed. Please try again.');
    } finally {
        flowBusy = false;
        btn.disabled = false;
        btn.style.opacity = '1';
    }
}

$('googleSignupBtn').addEventListener('click', () => handleGoogleSignIn(true));
$('googleLoginBtn').addEventListener('click', () => handleGoogleSignIn(false));

/* ============================================================
   FORGOT PASSWORD FORM
   ============================================================ */
$('forgotForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('forgotEmail').value.trim();
    const btn = $('forgotBtn');

    setMessage('forgotMessage', '', '');
    if (btn.disabled) return;
    setBtnLoading(btn, true);

    try {
        await sendPasswordResetEmail(auth, email);
        setMessage('forgotMessage', 'success', 'If this email is registered, a password reset link has been sent. Check your inbox and spam folder.');
        setTimeout(() => { window.showLogin(); }, 4000);
    } catch (error) {
        setMessage('forgotMessage', 'error', getUserFriendlyError(error.code));
    } finally {
        setBtnLoading(btn, false);
    }
});

/* ============================================================
   EMAIL VERIFICATION ON PAGE LOAD
   ============================================================ */
handleEmailVerification();

console.log('🔒 RND Rewards Index loaded — v2 (.com)');
