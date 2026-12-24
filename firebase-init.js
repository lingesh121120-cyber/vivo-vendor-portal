/* ═══════════════════════════════════════════════════════════════
   Firebase bridge for the Vendor Onboarding Portal.
   Loaded as an ES module; exposes a small window.FB helper API that
   the classic script.js uses. The values below are the PUBLIC web
   config (safe to commit) — real security comes from Firebase Auth
   + the database.rules.json security rules, not from hiding these.
═══════════════════════════════════════════════════════════════ */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.0/firebase-app.js";
import {
  getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged,
  setPersistence, browserSessionPersistence,
  EmailAuthProvider, reauthenticateWithCredential, updatePassword
} from "https://www.gstatic.com/firebasejs/10.14.0/firebase-auth.js";
import {
  getDatabase, ref, set, remove, onValue, get, update,
  push, query, orderByKey, orderByChild, equalTo, limitToLast, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.0/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyAXnd4_ET1Nvzs-M2PhVzUcG3wWU6YDVrc",
  authDomain: "vivo-vendor-portal-4f7a2.firebaseapp.com",
  databaseURL: "https://vivo-vendor-portal-4f7a2-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "vivo-vendor-portal-4f7a2",
  storageBucket: "vivo-vendor-portal-4f7a2.firebasestorage.app",
  messagingSenderId: "721311524424",
  appId: "1:721311524424:web:50a23dc9ea6926e1b31a7d"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

// Admin stays signed in only for the browser session — closing the browser logs them out.
setPersistence(auth, browserSessionPersistence).catch(() => {});

let vendorsUnsub = null;
let activityUnsub = null;
let correctionsUnsub = null;

// Small API surface used by script.js (a classic, non-module script).
window.FB = {
  signIn: (email, pass) => signInWithEmailAndPassword(auth, email, pass),
  signOut: () => signOut(auth),
  onAuth: (cb) => onAuthStateChanged(auth, cb),
  currentUser: () => auth.currentUser,
  // Firebase checks the current password before accepting a new one
  changePassword: async (current, next) => {
    const user = auth.currentUser;
    if (!user) throw { code: 'auth/no-current-user' };
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, current));
    await updatePassword(user, next);
  },

  // What this login may manage: true (both), 'Marcom', 'Branding', or null
  getAccess: () => get(ref(db, 'admins/' + auth.currentUser.uid)).then(s => s.val()),
  // Owner only
  getTeam: () => Promise.all([get(ref(db, 'admins')), get(ref(db, 'adminNames'))])
    .then(([a, n]) => ({ admins: a.val() || {}, names: n.val() || {} })),
  setAccess: (uid, access, name) => update(ref(db), { ['admins/' + uid]: access, ['adminNames/' + uid]: name }),

  // Write the full vendor object at vendors/<id>
  setVendor: (id, obj) => set(ref(db, 'vendors/' + id), obj),
  // New submission: vendor + documents saved together, so it either all works or none does
  // lookups reserves the PAN/GST (a duplicate makes the whole submission fail)
  // and adds the entry vendors use to check their status
  submitVendor: (id, obj, docs, lookups) => {
    const changes = { ['vendors/' + id]: obj, ...lookups };
    Object.keys(docs || {}).forEach(k => { changes['vendorDocs/' + id + '/' + k] = docs[k]; });
    return update(ref(db), changes);
  },
  // Admin edit: only the changed fields, plus any new files, saved together
  updateVendor: (id, fields, docs) => {
    const changes = {};
    Object.keys(fields).forEach(k => { changes['vendors/' + id + '/' + k] = fields[k]; });
    Object.keys(docs || {}).forEach(k => { changes['vendorDocs/' + id + '/' + k] = docs[k]; });
    return update(ref(db), changes);
  },
  // Vendor and documents together, so no ID papers are left behind
  removeVendor: (id) => update(ref(db), { ['vendors/' + id]: null, ['vendorDocs/' + id]: null }),

  // Document files (base64) live separately under vendorDocs/<id>, loaded on demand.
  // update() merges keys so admin edits don't wipe existing files.
  setVendorDocs: (id, obj) => update(ref(db, 'vendorDocs/' + id), obj),
  getVendorDocs: (id) => get(ref(db, 'vendorDocs/' + id)).then(s => s.val() || {}),
  removeVendorDocs: (id) => remove(ref(db, 'vendorDocs/' + id)),

  // PAN/GST duplicate index. Vendors may only look up one exact number.
  getTaxOwner: (path) => get(ref(db, path)).then(s => s.val()),
  getTaxIndex: (dept) => get(ref(db, dept ? 'taxIndex/' + dept : 'taxIndex')).then(s => dept ? { [dept]: s.val() || {} } : s.val() || {}),
  // Status check: needs the exact PAN and mobile number
  getVendorStatus: (path) => get(ref(db, path)).then(s => s.val()),
  getAllVendorStatus: () => get(ref(db, 'vendorStatus')).then(s => s.val() || {}),
  updateLookups: (changes) => update(ref(db), changes),

  // Live listener: cb receives the full vendor array on every change
  // dept: only that department's vendors (all that a single-department admin may read)
  subscribeVendors: (cb, onDenied, dept) => {
    const r = dept ? query(ref(db, 'vendors'), orderByChild('department'), equalTo(dept)) : ref(db, 'vendors');
    vendorsUnsub = onValue(r, snap => {
      const val = snap.val() || {};
      cb(Object.keys(val).map(k => ({ ...val[k], id: k })));
    }, err => { console.error('Vendor read failed:', err); if (onDenied) onDenied(err); });
  },
  unsubscribeVendors: () => {
    if (vendorsUnsub) { vendorsUnsub(); vendorsUnsub = null; }
    if (activityUnsub) { activityUnsub(); activityUnsub = null; }
    if (correctionsUnsub) { correctionsUnsub(); correctionsUnsub = null; }
  },

  // Vendor corrections: path is <department>/<token>/<PAN>
  subscribeCorrections: (cb, dept) => {
    correctionsUnsub = onValue(ref(db, dept ? 'corrections/' + dept : 'corrections'), snap => cb(dept ? { [dept]: snap.val() || {} } : snap.val() || {}),
      err => console.warn('Corrections not available:', err.code || err.message));
  },
  createCorrection: (path, entry, oldTokens) => {
    const changes = { ['corrections/' + path]: { ...entry, by: auth.currentUser ? auth.currentUser.email : '', at: serverTimestamp() } };
    oldTokens.forEach(t => { changes['corrections/' + t] = null; changes['correctionDocs/' + t] = null; });
    return update(ref(db), changes);
  },
  removeCorrections: (tokens) => {
    const changes = {};
    tokens.forEach(t => { changes['corrections/' + t] = null; changes['correctionDocs/' + t] = null; });
    return update(ref(db), changes);
  },
  getCorrection: (path) => get(ref(db, 'corrections/' + path)).then(s => s.val()),
  getCorrectionDocs: (path) => get(ref(db, 'correctionDocs/' + path)).then(s => s.val() || {}),
  // Vendor side: works once, before the link expires
  submitCorrection: (path, data, docs) => {
    const changes = { ['corrections/' + path + '/reply']: { at: serverTimestamp(), data } };
    if (Object.keys(docs || {}).length) changes['correctionDocs/' + path] = docs;
    return update(ref(db), changes);
  },
  // Admin accepts: vendor updated and the request removed in one step
  acceptCorrection: (id, fields, docs, token) => {
    const changes = { ['corrections/' + token]: null, ['correctionDocs/' + token]: null };
    Object.keys(fields).forEach(k => { changes['vendors/' + id + '/' + k] = fields[k]; });
    Object.keys(docs || {}).forEach(k => { changes['vendorDocs/' + id + '/' + k] = docs[k]; });
    return update(ref(db), changes);
  },

  // Shared admin activity log (add-only). Email and time are checked by the rules.
  addActivity: (entry) => set(push(ref(db, 'activity')), {
    ...entry, by: auth.currentUser ? auth.currentUser.email : '', at: serverTimestamp()
  }),
  subscribeActivity: (cb, dept) => {
    activityUnsub = onValue(dept ? query(ref(db, 'activity'), orderByChild('dept'), equalTo(dept), limitToLast(200))
      : query(ref(db, 'activity'), orderByKey(), limitToLast(200)),
      snap => cb(Object.values(snap.val() || {})),
      err => console.warn('Activity log not available:', err.code || err.message));
  }
};

window.FB_READY = true;
window.dispatchEvent(new Event('fb-ready'));
