/* ═══════════════════════════════════════════════════════════════
   VendorIQ — Enterprise Vendor Management Portal
   Modular vanilla JS · ES6 · Firebase-ready data layer
   ───────────────────────────────────────────────────────────────
   NOTE: The DataStore abstraction below wraps localStorage today.
   To plug in Firebase later, replace the four methods in DataStore
   (getAll / save / remove / clearAll) with Firestore/RTDB calls.
   The rest of the app only ever talks to DataStore — nothing else
   needs to change.
═══════════════════════════════════════════════════════════════ */

'use strict';

/* ═══════════════════ DATA STORE (Firebase-backed) ═══════════════════
   The admin view mirrors the /vendors node from Firebase into an in-memory
   `cache` via a realtime listener, so the rest of the app keeps its simple
   synchronous getAll()/get() API. Writes go to Firebase (and optimistically
   to the cache so the UI updates instantly). Vendor DRAFTS never touch the
   cloud — they stay in localStorage until the vendor hits Submit.
   The admin activity log is shared by all admins (see logActivity).
═══════════════════════════════════════════════════════════════════════ */
const DataStore = {
  DRAFT_KEY: 'vendoriq_draft',
  cache: [],
  _subscribed: false,
  _loaded: false, // true once the first vendor list has arrived

  // Start/stop the live admin feed
  subscribe() {
    if (this._subscribed || !window.FB) return;
    this._subscribed = true;
    const only = Auth.onlyDept();
    window.FB.subscribeVendors(list => {
      this.cache = list.map(normalizeVendor).filter(Boolean);
      this._loaded = true;
      Backup.renderStatus();
      TaxIndex.syncSoon();
      Corrections.tidy();
      updateSidebarBadges();
      // Refresh whichever admin page is showing
      if (State.currentPage === 'dashboard') renderDashboard();
      else if (State.currentPage === 'vendors') renderVendors();
      else if (State.currentPage === 'analytics') renderAnalytics();
      else if (State.currentPage === 'documents') renderDocuments();
    }, () => {
      // Signed in, but the database rules say this account is not an admin
      Auth.denied = true; // message is shown once sign-out completes
      Auth.logout();
    }, only);
    window.FB.subscribeCorrections(tree => {
      Corrections.load(tree);
      updateSidebarBadges();
    }, only);
    window.FB.subscribeActivity(list => {
      this.activity = list;
      if (State.currentPage === 'dashboard') renderActivityTimeline();
    }, only);
  },
  unsubscribe() {
    this._subscribed = false;
    this._loaded = false;
    clearTimeout(TaxIndex.timer);
    TaxIndex.statusKnown = {};
    this.cache = [];
    this.activity = [];
    Corrections.list = [];
    showAllActivity = false;
    if (window.FB) window.FB.unsubscribeVendors();
  },

  // Admins only ever see the department they chose (Marcom / Branding)
  getAll() {
    const dept = State.adminDept;
    return dept ? this.cache.filter(v => deptOf(v) === dept) : this.cache.slice();
  },
  get(id) { return this.cache.find(v => v.id === id); },

  // Admin create/update. Optimistically updates the cache, then writes to Firebase.
  // Resolves true only once the server has accepted it.
  async save(vendor) {
    vendor.updatedAt = Date.now();
    if (!vendor.createdAt) vendor.createdAt = Date.now();
    const idx = this.cache.findIndex(v => v.id === vendor.id);
    if (idx >= 0) this.cache[idx] = vendor; else this.cache.unshift(vendor);
    try {
      await window.FB.setVendor(vendor.id, vendor);
      return true;
    } catch (e) {
      this.cache = this.cache.filter(v => v !== vendor);
      toast('Could not save to cloud: ' + (e.code || e.message), 'error', 5000);
      return false;
    }
  },
  // Resolves true only once the server has deleted the vendor
  async remove(id) {
    try {
      await window.FB.removeVendor(id);
    } catch (e) {
      toast('Delete failed: ' + (e.code || e.message), 'error', 5000);
      return false;
    }
    this.cache = this.cache.filter(v => v.id !== id);
    return true;
  },
  // Admin "Clear all" — removes every vendor (and documents) in the CURRENT department only
  // Only ids already in a backup are passed in, so a brand-new registration is never lost
  // Resolves to { deleted, failed } counts
  async clearAll(backedUp) {
    const ids = this.getAll().map(v => v.id).filter(id => backedUp.includes(id));
    const done = await Promise.all(ids.map(id => window.FB.removeVendor(id).then(() => id, () => null)));
    this.cache = this.cache.filter(v => !done.includes(v.id));
    const deleted = done.filter(Boolean).length;
    return { deleted, failed: ids.length - deleted };
  },

  // Shared activity log: activity/<key>. Add-only for admins, enforced by the
  // database rules, which also check the email and stamp the server time.
  activity: [],
  logActivity(action, vendor = '', note = '', dept = State.adminDept) {
    if (Auth.mode !== 'admin' || !window.FB) return;
    dept = Auth.onlyDept() || dept;
    const entry = { action };
    if (vendor) entry.vendor = String(vendor).slice(0, 500);
    if (note) entry.note = String(note).slice(0, 500);
    if (dept) entry.dept = dept;
    window.FB.addActivity(entry).catch(e => console.warn('Activity not logged:', e.code || e.message));
  }
};

// Keep the sidebar "pending" badge + notification dot in sync from any page
function updateSidebarBadges() {
  const vendors = DataStore.getAll();
  const pending = vendors.filter(v => v.status === 'pending' || v.status === 'submitted').length;
  const badge = $('#pendingBadge');
  if (badge) { badge.textContent = pending; badge.style.display = pending ? 'inline-flex' : 'none'; }
  const dot = $('#notifDot');
  if (dot) dot.classList.toggle('visible', pending > 0 || Corrections.replies().length > 0);
}

/* ═══════════════════ APP STATE ═══════════════════ */
const State = {
  currentPage: 'dashboard',
  currentFilter: 'all',
  currentSort: 'newest',
  adminDept: null, // department the signed-in admin is managing
  vendorSearch: '',
  wizard: {
    step: 0,
    editingId: null,
    data: {}
  },
  charts: {}
};

/* ═══════════════════ AUTH ═══════════════════
   Admins sign in with Firebase Auth. Who counts as an admin is decided
   by database.rules.json (approved user IDs), not by this file.
═════════════════════════════════════════════════════════════════ */
const Auth = {
  MODE_KEY: 'vendoriq_mode',

  // 'admin' is driven by Firebase auth state; 'vendor' is a local UI choice
  get mode() { return this._mode || sessionStorage.getItem(this.MODE_KEY); },
  set mode(m) {
    this._mode = m;
    m ? sessionStorage.setItem(this.MODE_KEY, m) : sessionStorage.removeItem(this.MODE_KEY);
  },

  // Show one screen of the welcome gate and hide the others
  showPanel(id) {
    ['authLanding', 'authDept', 'authAdminDept', 'authAdmin', 'authStatus', 'authFix', 'authFixDone'].forEach(p => {
      const el = $('#' + p);
      if (el) el.style.display = p === id ? 'block' : 'none';
    });
  },
  showLanding() {
    // Opened from a correction link: ask for the PAN instead
    this.showPanel(Corrections.token() ? 'authFix' : 'authLanding');
    $('#authError').textContent = '';
  },
  // Registered vendors: check the status of their registration
  showStatusCheck() {
    this.showPanel('authStatus');
    $('#statusForm').reset();
    $('#statusError').textContent = '';
    $('#statusResult').innerHTML = '';
    setTimeout(() => $('#statusPan').focus(), 100);
  },
  // Vendor Registration → choose department (Marcom / Branding)
  showDeptSelect() {
    this.showPanel('authDept');
    DEPARTMENTS.forEach(dept => {
      const cta = $('#deptCta' + dept);
      if (cta) cta.textContent = Drafts.load(dept) ? 'Continue your saved draft' : `Register with ${dept}`;
    });
  },
  showAdminLogin() {
    this.showPanel('authAdmin');
    $('#authError').textContent = '';
    setTimeout(() => $('#adminUser').focus(), 100);
  },

  // Real Firebase email/password sign-in. Success is handled by the
  // onAuth listener in init() (which calls enterAdmin).
  submitAdminLogin(e) {
    e.preventDefault();
    const email = $('#adminUser').value.trim();
    const pass = $('#adminPass').value;
    if (!email || !pass) { $('#authError').textContent = 'Enter your email and password.'; return; }
    if (!window.FB) { $('#authError').textContent = 'Still connecting to the server — try again in a moment.'; return; }
    const btn = $('#adminLoginBtn');
    btn.disabled = true;
    $('#authError').textContent = 'Signing in…';
    window.FB.signIn(email, pass)
      .then(() => { $('#adminPass').value = ''; $('#authError').textContent = ''; })
      .catch(err => { $('#authError').textContent = friendlyAuthError(err); })
      .finally(() => { btn.disabled = false; });
  },

  enterVendor(dept) {
    this.mode = 'vendor';
    this.dept = DEPARTMENTS.includes(dept) ? dept : DEFAULT_DEPT;
    document.body.classList.remove('mode-admin');
    document.body.classList.add('mode-vendor');
    $('#vbbSub').textContent = `Fangs Technology Pvt Ltd · ${this.dept}`;
    startFreshWizard(this.dept);
    Drafts.resume(this.dept);
    navigate('onboarding');
  },

  // Called by the Firebase auth listener once an admin is signed in.
  // The admin then picks which department (Marcom / Branding) to manage;
  // the choice is remembered for the browser session.
  async enterAdmin() {
    this.mode = 'admin';
    document.body.classList.remove('mode-vendor');
    let access;
    try { access = await window.FB.getAccess(); }
    catch (e) {
      this.denied = 'Could not check your access. Please check your internet and log in again.';
      this.logout();
      return;
    }
    if (this.mode !== 'admin' || !window.FB.currentUser()) return; // signed out meanwhile
    // The owner is not in the list. Anyone else who is not gets refused by the database.
    State.access = DEPARTMENTS.includes(access) ? access : 'all';
    DataStore.subscribe();
    if (this.onlyDept()) { this.enterAdminDept(this.onlyDept(), true); return; }
    const saved = sessionStorage.getItem(this.ADMIN_DEPT_KEY);
    if (DEPARTMENTS.includes(saved)) this.enterAdminDept(saved, true);
    else this.showAdminDeptSelect();
  },
  ADMIN_DEPT_KEY: 'vendoriq_admin_dept',
  // The one department this admin may manage, or '' for both
  onlyDept: () => DEPARTMENTS.includes(State.access) ? State.access : '',

  // Show the department picker on the gate screen (signed in, no dept chosen yet)
  showAdminDeptSelect() {
    if (this.onlyDept()) return;
    document.body.classList.remove('mode-admin');
    $('#vendorProfileModal').classList.remove('open');
    this.showPanel('authAdminDept');
  },

  enterAdminDept(dept, silent) {
    State.adminDept = this.onlyDept() || (DEPARTMENTS.includes(dept) ? dept : DEFAULT_DEPT);
    const email = ((window.FB && window.FB.currentUser()) || {}).email || 'Admin';
    $('#userAvatar').textContent = email[0].toUpperCase();
    $('#userName').textContent = email;
    $('#userName').title = email;
    $('#userRole').textContent = this.onlyDept() ? `${State.adminDept} admin` : 'Both departments';
    $('.sidebar-dept').classList.toggle('fixed', !!this.onlyDept());
    sessionStorage.setItem(this.ADMIN_DEPT_KEY, State.adminDept);
    $('#authAdminDept').style.display = 'none';
    $('#sidebarDept').textContent = State.adminDept;
    $('#sidebarDept').className = 'sidebar-dept-name dept-' + State.adminDept.toLowerCase();
    $('#dashDept').textContent = State.adminDept;
    document.body.classList.add('mode-admin');
    // Reset list filters when switching teams
    State.currentFilter = 'all'; State.vendorSearch = '';
    const vs = $('#vendorSearch'); if (vs) vs.value = '';
    $$('.filter-chip').forEach(c => c.classList.toggle('active', c.dataset.filter === 'all'));
    updateSidebarBadges();
    navigate('dashboard');
    if (!silent) toast(`Managing ${State.adminDept} vendors`, 'success', 2500);
  },

  logout() {
    const wasAdmin = this.mode === 'admin';
    PasswordForm.reset();
    closeVendorProfile();
    Drafts.save(); // vendor leaving: keep what they have typed
    State.wizard = { step: 0, maxStep: 0, editingId: null, data: {} };
    State.adminDept = null;
    State.access = null;
    sessionStorage.removeItem(this.ADMIN_DEPT_KEY);
    this.mode = null;
    document.body.classList.remove('mode-admin', 'mode-vendor');
    DataStore.unsubscribe();
    if (wasAdmin && window.FB) window.FB.signOut();  // triggers auth listener → landing
    this.showLanding();
  },

  // "Register Another Vendor" — same department as the one just submitted
  startNewVendorRegistration() {
    startFreshWizard(this.dept);
    navigate('onboarding');
  }
};

// Translate Firebase auth error codes into plain English
/* ═══════════════════ SETTINGS: ACCOUNT & PASSWORD ═══════════════════ */
const PasswordForm = {
  MIN: 10,
  busy: false,
  reset() {
    $('#passwordForm').reset();
    $('#pwError').textContent = '';
  },
  // '' when the form is fine, otherwise what to fix
  problem(current, next, repeat) {
    if (!current) return 'Enter your current password.';
    if (next.length < this.MIN) return `The new password needs at least ${this.MIN} characters.`;
    if (next === current) return 'The new password must be different from the current one.';
    if (next !== repeat) return 'The two new passwords do not match.';
    return '';
  },
  async submit(e) {
    e.preventDefault();
    if (this.busy) return;
    const current = $('#pwCurrent').value, next = $('#pwNew').value;
    const err = $('#pwError'), btn = $('#pwBtn');
    err.textContent = this.problem(current, next, $('#pwRepeat').value);
    if (err.textContent) return;
    if (!window.FB) { err.textContent = 'Still connecting to the server. Try again in a moment.'; return; }
    this.busy = true;
    btn.disabled = true;
    btn.textContent = 'Updating…';
    try {
      await window.FB.changePassword(current, next);
      this.reset();
      toast('Password changed. Use the new one next time you log in.', 'success', 6000);
    } catch (ex) {
      const code = (ex && ex.code) || '';
      err.textContent = /invalid-credential|wrong-password/.test(code) ? 'Your current password is not correct.'
        : /weak-password|password-does-not-meet/.test(code) ? 'That password is too weak. Try a longer one.'
        : /too-many-requests|network/.test(code) ? friendlyAuthError(ex)
        : /no-current-user|token-expired|user-/.test(code) ? 'Your login has expired. Log out, log in and try again.'
        : 'The password was not changed. Please try again.';
    } finally {
      this.busy = false;
      btn.disabled = false;
      btn.textContent = 'Update Password';
    }
  }
};
/* ═══════════════════ TEAM ACCESS (owner only) ═══════════════════
   admins/<login id> = true (both departments), 'Marcom' or 'Branding'.
   Only the owner can read or change this list; the database rules enforce it. */
const Team = {
  UID_RE: /^[A-Za-z0-9]{20,40}$/,
  LABEL: { all: 'Both departments', Marcom: 'Marcom only', Branding: 'Branding only' },
  list: [],
  async render() {
    const card = $('#teamCard');
    try {
      const { admins, names } = await window.FB.getTeam();
      this.list = Object.keys(admins).map(uid => ({ uid, name: String(names[uid] || 'Unnamed admin'), access: admins[uid] === true ? 'all' : admins[uid] }));
    } catch (e) { card.style.display = 'none'; return; } // not the owner
    card.style.display = '';
    $('#teamList').innerHTML = this.list.length ? this.list.map((m, i) => `
      <div class="team-row">
        <div><strong>${esc(m.name)}</strong><div class="text-muted">${this.LABEL[m.access] || 'No access'}</div></div>
        <button class="btn btn-ghost" onclick="Team.remove(${i})">Remove</button>
      </div>`).join('') : '<p class="text-muted">Nobody else has access yet. You always have access to both departments.</p>';
  },
  add(e) {
    e.preventDefault();
    const name = $('#teamName').value.trim(), uid = $('#teamUid').value.trim(), access = $('#teamAccess').value;
    const err = $('#teamError');
    err.textContent = !name ? 'Enter their name or email.'
      : !this.UID_RE.test(uid) ? 'Paste the User UID exactly as shown in Firebase.'
      : uid === window.FB.currentUser().uid ? 'This is your own login. You already have access to both departments.'
      : !this.LABEL[access] ? 'Choose what they can manage.' : '';
    if (err.textContent) return;
    const had = this.list.find(m => m.uid === uid);
    showConfirm({
      icon: '👤',
      title: had ? `Change access for ${name}?` : `Give ${name} access?`,
      message: `${this.LABEL[access]}: they can see, change and delete these vendors, including bank details and ID papers.`,
      confirmText: had ? 'Change Access' : 'Give Access',
      onConfirm: async () => {
        try { await window.FB.setAccess(uid, access === 'all' ? true : access, name.slice(0, 200)); }
        catch (x) { err.textContent = 'Not saved: ' + (x.code || x.message); return; }
        $('#teamForm').reset();
        toast(`${name}: ${this.LABEL[access]}`, 'success');
        this.render();
      }
    });
  },
  remove(i) {
    const m = this.list[i];
    if (!m) return;
    showConfirm({
      icon: '👤', title: `Remove access for ${m.name}?`,
      message: 'They lose access to all vendors straight away. Their login itself stays in Firebase, where you can delete it.',
      confirmText: 'Remove Access',
      onConfirm: async () => {
        try { await window.FB.setAccess(m.uid, null, null); }
        catch (x) { toast('Not removed: ' + (x.code || x.message), 'error', 6000); return; }
        toast(`${m.name} no longer has access`, 'info');
        this.render();
      }
    });
  }
};

function renderSettings() {
  const user = window.FB && window.FB.currentUser();
  const email = (user && user.email) || '';
  $('#settingsEmail').textContent = email || '—';
  $('#settingsDept').textContent = State.adminDept || '—';
  $('#pwUser').value = email;
  $('#backupInfo').textContent = `A full backup has every ${Auth.onlyDept() || 'Marcom and Branding'} vendor and all their documents. It contains bank details and ID papers, so keep the file somewhere private.`;
  Team.render();
  Backup.renderStatus();
}

function friendlyAuthError(err) {
  const code = (err && err.code) || '';
  if (code.includes('invalid-credential') || code.includes('wrong-password') || code.includes('user-not-found'))
    return 'Incorrect email or password.';
  if (code.includes('invalid-email')) return 'That doesn\'t look like a valid email.';
  if (code.includes('too-many-requests')) return 'Too many attempts. Please wait a few minutes and try again.';
  if (code.includes('network')) return 'Network problem — check your internet connection.';
  return 'Sign-in failed. Please try again.';
}

/* ═══════════════════ VENDOR STATUS CHECK ═══════════════════
   vendorStatus/<PAN>/<primary mobile>/<department> = one word from PUBLIC.
   Vendors look up their own entry; both numbers must match. Names, notes and
   the exact internal status (e.g. blacklisted) are never stored there. */
const VendorStatus = {
  PUBLIC: { submitted: 'received', pending: 'review', approved: 'approved', rejected: 'declined', blacklisted: 'declined', archived: 'closed' },
  LABELS: {
    received: ['Received', 'badge-submitted', 'We have your registration. Our team has not started the review yet.'],
    review: ['Under review', 'badge-pending', 'Our team is reviewing your registration.'],
    approved: ['Approved', 'badge-approved', 'Your registration is approved. Our team will contact you when there is work for you.'],
    declined: ['Not approved', 'badge-rejected', 'Your registration was not approved. Please contact the Vivo team for details.'],
    closed: ['Closed', 'badge-archived', 'This registration is no longer active. Please contact the Vivo team for details.']
  },
  mobile: m => String(m || '').replace(/\D/g, '').slice(-10),
  key(pan, mobile) {
    const p = TaxIndex.clean(pan);
    return Validators.pan(p) && Validators.phone(mobile) ? `vendorStatus/${p}/${this.mobile(mobile)}` : null;
  },
  entry(v) {
    const k = this.key(v.panNumber, v.mobile);
    return k && this.PUBLIC[v.status] ? { [`${k}/${deptOf(v)}`]: this.PUBLIC[v.status] } : {};
  },

  async check(e) {
    e.preventDefault();
    const pan = $('#statusPan').value, mobile = $('#statusMobile').value;
    const err = $('#statusError'), out = $('#statusResult'), btn = $('#statusBtn');
    out.innerHTML = '';
    if (!Validators.pan(TaxIndex.clean(pan))) { err.textContent = 'Enter a valid 10-character PAN.'; return; }
    if (!Validators.phone(mobile)) { err.textContent = 'Enter a valid 10-digit mobile number.'; return; }
    if (!window.FB) { err.textContent = 'Still connecting to the server. Try again in a moment.'; return; }
    err.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      const found = await window.FB.getVendorStatus(this.key(pan, mobile)) || {};
      const rows = DEPARTMENTS.filter(d => this.LABELS[found[d]]);
      if (!rows.length) err.textContent = 'No registration found for this PAN and mobile number. Use the primary contact mobile number from your registration.';
      out.innerHTML = rows.map(d => {
        const [label, badge, text] = this.LABELS[found[d]];
        return `<div class="status-result"><div class="status-result-head"><strong>${d}</strong><span class="badge ${badge}">${label}</span></div><p>${text}</p></div>`;
      }).join('');
    } catch (x) {
      err.textContent = 'Could not check right now. Please check your internet and try again.';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Check status';
    }
  }
};

/* ═══════════════════ DUPLICATE PAN / GST CHECK ═══════════════════
   taxIndex/<department>/<pan|gst>/<number> = vendor id.
   Vendors cannot read the vendor list, so they look up one exact number here.
   The database rules refuse a submission whose number is already taken.
   One company may register once in EACH department. */
const TaxIndex = {
  FIELDS: { panNumber: 'pan', gstNumber: 'gst' },
  statusKnown: {}, // single-department admins: status entries seen in this session
  known: {},   // answers already fetched in this visit: path -> owner id or null
  timer: null,

  clean: value => String(value || '').trim().toUpperCase(),
  path(key, value, dept) {
    const n = this.clean(value);
    const ok = key === 'panNumber' ? Validators.pan(n) : Validators.gst(n);
    return n && ok ? `taxIndex/${dept}/${this.FIELDS[key]}/${n}` : null;
  },
  // Every index entry a vendor should have
  entries(v) {
    const out = {};
    Object.keys(this.FIELDS).forEach(key => {
      const p = this.path(key, v[key], deptOf(v));
      if (p) out[p] = v.id;
    });
    return out;
  },
  message: (key, dept) => `This ${key === 'panNumber' ? 'PAN' : 'GST number'} is already registered with ${dept}. Please contact the Vivo team.`,

  // Vendor side: true when another registration in this department has the number
  isTaken(key, value) {
    const p = this.path(key, value, deptOf(State.wizard.data));
    return !!(p && this.known[p] && this.known[p] !== State.wizard.data.id);
  },
  async lookup(key, value) {
    const p = this.path(key, value, deptOf(State.wizard.data));
    if (!p || !window.FB) return false;
    // If the lookup itself fails, the database rules still have the final say
    try { this.known[p] = await window.FB.getTaxOwner(p); } catch (e) { return false; }
    return this.isTaken(key, value);
  },

  // Admin side: keep the PAN/GST index and the vendor status lookup matching
  // the vendor list (status changes, edits, deletes, restores)
  syncSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync(), 1500);
  },
  async sync() {
    if (!DataStore._subscribed || !window.FB) return;
    try {
      const have = {};
      // A single-department admin may not list every status, so theirs are looked up one by one below
      const only = Auth.onlyDept();
      const [taxIndex, vendorStatus] = await Promise.all([window.FB.getTaxIndex(only), only ? {} : window.FB.getAllVendorStatus()]);
      const flatten = (node, path) => Object.keys(node).forEach(k => {
        if (node[k] && typeof node[k] === 'object') flatten(node[k], `${path}/${k}`);
        else have[`${path}/${k}`] = node[k];
      });
      flatten(taxIndex, 'taxIndex');
      flatten(vendorStatus, 'vendorStatus');
      if (!DataStore._subscribed) return; // signed out while loading
      const want = {};
      DataStore.cache.filter(v => v.status !== 'draft')
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        .forEach(v => {
          Object.keys(this.entries(v)).forEach(p => {
            // Two records already share a number: keep the current owner, else the oldest
            if (!want[p] || have[p] === v.id) want[p] = v.id;
          });
          Object.assign(want, VendorStatus.entry(v)); // newest registration wins
        });
      const statuses = Object.keys(want).filter(p => p.startsWith('vendorStatus/'));
      if (only) {
        Object.assign(have, this.statusKnown);
        await Promise.all(statuses.filter(p => !(p in have)).map(async p => {
          const found = await window.FB.getVendorStatus(p.slice(0, p.lastIndexOf('/')));
          if (found && found[only]) have[p] = found[only];
        }));
        if (!DataStore._subscribed) return;
      }
      const changes = {};
      Object.keys(want).forEach(p => { if (have[p] !== want[p]) changes[p] = want[p]; });
      Object.keys(have).forEach(p => { if (!want[p]) changes[p] = null; });
      if (Object.keys(changes).length) await window.FB.updateLookups(changes);
      if (only) this.statusKnown = Object.fromEntries(statuses.map(p => [p, want[p]]));
    } catch (e) { console.warn('Vendor lookups not updated:', e.code || e.message); }
  }
};

/* ═══════════════════ VENDOR DRAFTS ═══════════════════
   One unfinished registration per department, kept in this browser only.
   Saved as the vendor types and reopened when they pick the department again.
   Uploaded files are NOT kept (too large, and they are identity documents). */
const Drafts = {
  MAX_AGE: 30 * 86400000,
  timer: null,
  key: dept => DataStore.DRAFT_KEY + '_' + dept,

  hasContent(d) {
    const ignore = ['id', 'status', 'department', 'createdAt', 'updatedAt', 'documents'];
    return Object.keys(d || {}).some(k => !ignore.includes(k) && (Array.isArray(d[k]) ? d[k].length : d[k]));
  },
  // Returns false only when the browser refused to store it
  save() {
    clearTimeout(this.timer);
    const { data, step, maxStep } = State.wizard;
    // Corrections are never kept in the browser: they hold a registered vendor's details
    if (Auth.mode !== 'vendor' || State.wizard.correction || !data.id || !this.hasContent(data)) return true;
    const { documents, ...rest } = data;
    try {
      localStorage.setItem(this.key(deptOf(data)), JSON.stringify({
        data: rest, step, maxStep, savedAt: Date.now(), docs: Object.keys(documents || {}).length
      }));
      return true;
    } catch (e) { return false; }
  },
  saveSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), 600);
  },
  load(dept) {
    try {
      let d = JSON.parse(localStorage.getItem(this.key(dept)));
      if (!d) {
        // Drafts saved by the earlier version of this page
        const old = JSON.parse(localStorage.getItem(DataStore.DRAFT_KEY));
        if (old && deptOf(old) === dept) d = { data: { ...old, id: uid() }, step: 0, maxStep: 0, savedAt: Date.now(), docs: Object.keys(old.documents || {}).length };
      }
      if (!d) return null;
      const data = normalizeVendor(d.data);
      if (!data || !this.hasContent(data) || !(Date.now() - d.savedAt < this.MAX_AGE)) { this.clear(dept); return null; }
      delete data.documents;
      delete data.createdAt;
      const last = WIZARD_STEPS.length - 1;
      const clamp = n => Math.min(last, Math.max(0, parseInt(n) || 0));
      return {
        data: { projects: [], ...data, status: 'draft', department: dept },
        step: clamp(d.step), maxStep: Math.max(clamp(d.step), clamp(d.maxStep)), savedAt: d.savedAt, docs: d.docs || 0
      };
    } catch (e) { return null; }
  },
  clear(dept) {
    clearTimeout(this.timer);
    try {
      localStorage.removeItem(this.key(dept));
      const old = JSON.parse(localStorage.getItem(DataStore.DRAFT_KEY));
      if (old && deptOf(old) === dept) localStorage.removeItem(DataStore.DRAFT_KEY);
    } catch (e) {}
  },
  // Load a saved draft into the wizard, if there is one
  resume(dept) {
    const d = this.load(dept);
    if (!d) return;
    Object.assign(State.wizard, { data: d.data, step: d.step, maxStep: d.maxStep, restored: { savedAt: d.savedAt, docs: d.docs } });
  },
  renderBanner() {
    // Missing when a browser still has an older copy of index.html
    if (!$('#draftBanner')) return;
    const r = Auth.mode === 'vendor' && State.wizard.restored;
    $('#draftBanner').style.display = r ? 'flex' : 'none';
    if (r) $('#draftBannerText').textContent = `Continuing your saved draft from ${timeAgo(r.savedAt)}.${r.docs ? ' Please attach your documents again in the Documents step.' : ''}`;
  },
  startOver() {
    showConfirm({
      icon: '⚠️', title: 'Start over?', message: 'Your saved draft will be deleted and the form will be empty.', confirmText: 'Start over',
      onConfirm: () => {
        const dept = deptOf(State.wizard.data);
        this.clear(dept);
        startFreshWizard(dept);
        navigate('onboarding');
      }
    });
  }
};
['input', 'change', 'click'].forEach(type => document.addEventListener(type, e => {
  if (Auth.mode === 'vendor' && e.target.closest && e.target.closest('#wizardContent')) Drafts.saveSoon();
}));
// Closing the tab, or switching apps on a phone
window.addEventListener('pagehide', () => Drafts.save());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') Drafts.save(); });

/* ═══════════════════ ADMIN EDITS ═══════════════════
   Changes stay in the form until the admin clicks Save. Only the fields that
   were changed are written, so two admins working on the same vendor do not
   undo each other's work, and the vendor's status is left alone. */
const AdminEdit = {
  saving: false,
  empty: x => x === undefined || x === null || x === '' || (typeof x === 'object' && !Object.keys(x).length),

  // { field: new value }, with null for a field that was cleared
  changes() {
    const now = State.wizard.data || {}, before = State.wizard.original || {};
    const out = {};
    new Set([...Object.keys(before), ...Object.keys(now)]).forEach(k => {
      if (['id', 'status', 'department', 'createdAt', 'updatedAt'].includes(k)) return;
      const a = this.empty(before[k]) ? null : before[k];
      const b = this.empty(now[k]) ? null : now[k];
      if (JSON.stringify(a) !== JSON.stringify(b)) out[k] = b;
    });
    return out;
  },
  dirty() {
    return Auth.mode === 'admin' && !!State.wizard.data && !!State.wizard.data.id &&
      (Object.keys(State.wizard.docFiles || {}).length > 0 || Object.keys(this.changes()).length > 0);
  },
  discard() {
    State.wizard = { step: 0, maxStep: 0, editingId: null, data: {}, docFiles: {} };
  },
  // Ask before losing unsaved changes, then run next()
  leave(next) {
    if (!this.dirty()) { this.discard(); next(); return; }
    showConfirm({
      icon: '⚠️',
      title: 'Discard your changes?',
      message: `Changes to ${State.wizard.data.companyName || 'this vendor'} have not been saved.`,
      confirmText: 'Discard changes',
      onConfirm: () => { this.discard(); next(); }
    });
  },

  async save() {
    const { editingId: id, data: d, docFiles } = State.wizard;
    if (!id || this.saving) return;
    if (!DataStore.get(id)) { toast('This vendor was deleted by someone else, so it cannot be saved.', 'error', 6000); return; }
    if (!(d.companyName || '').trim()) { toast('Company name is required', 'error'); return; }
    const bad = [...document.querySelectorAll('#wizardContent .field-error.visible')].find(e => !this.empty(d[e.dataset.error]));
    if (bad) { toast('Please fix this first: ' + bad.textContent, 'error', 5000); return; }
    const changes = this.changes();
    const files = { ...docFiles };
    if (!Object.keys(changes).length && !Object.keys(files).length) { toast('No changes to save', 'info'); return; }
    if (!window.FB) { toast('Still connecting to the server. Try again in a moment.', 'error'); return; }

    this.saving = true;
    try {
      // Each document on its own, so files added by someone else meanwhile stay
      const fields = {};
      Object.keys(changes).forEach(k => { if (k !== 'documents') fields[k] = changes[k]; });
      Object.keys(files).forEach(k => { fields['documents/' + k] = d.documents[k]; });
      fields.updatedAt = Date.now();
      await window.FB.updateVendor(id, fields, files);
      delete _docCache[id];
      // Which fields changed, never their values
      const names = Object.keys(changes).filter(k => k !== 'documents').concat(Object.keys(files).length ? ['documents'] : [])
        .map(fieldName);
      DataStore.logActivity('updated', d.companyName, names.join(', '), deptOf(d));
      toast('Changes saved', 'success');
      if (State.wizard.data === d) { this.discard(); navigate('vendors'); }
    } catch (e) {
      toast('Could not save, your changes are still here: ' + (e.code || e.message), 'error', 7000);
    } finally {
      this.saving = false;
    }
  }
};
// Closing or reloading the page with unsaved admin changes
/* ═══════════════════ VENDOR CORRECTIONS ═══════════════════
   corrections/<department>/<token>/<PAN> = { vendorId, dept, note, by, at, expires, data, reply }
   An admin allows a correction, which copies the vendor's details behind a
   private link. The vendor opens it with their PAN and sends back a corrected
   copy (reply). The real vendor record changes only when an admin accepts. */
const fieldName = k => k.replace(/([A-Z0-9]+)/g, ' $1').toLowerCase();
const Corrections = {
  DAYS: 7,
  NOT_SHARED: ['id', 'status', 'department', 'createdAt', 'updatedAt', 'statusLog'],
  BANK: ['accountHolder', 'bankName', 'accountNumber', 'ifsc'],
  list: [],
  busy: false,

  share(v) {
    const out = JSON.parse(JSON.stringify(v));
    this.NOT_SHARED.forEach(k => delete out[k]);
    return out;
  },

  /* ── Admin side ── */
  load(tree) {
    this.list = [];
    DEPARTMENTS.forEach(dept => Object.entries((tree || {})[dept] || {}).forEach(([code, byPan]) => Object.entries(byPan || {}).forEach(([pan, c]) => {
      const token = `${dept}/${code}`;
      if (!/^[a-f0-9]{32}$/.test(code) || !Validators.pan(pan) || !c || !VENDOR_ID_RE.test(c.vendorId)) return;
      this.list.push({
        token, pan, vendorId: c.vendorId, note: String(c.note || ''), by: String(c.by || ''), at: Number(c.at) || 0, expires: Number(c.expires) || 0,
        data: normalizeVendor({ ...c.data, id: c.vendorId }),
        reply: c.reply && c.reply.data ? { at: Number(c.reply.at) || 0, data: normalizeVendor({ ...c.reply.data, id: c.vendorId }) } : null
      });
    })));
    this.list.sort((a, b) => b.at - a.at);
    this.tidy();
  },
  // Copies of vendor details are not kept once the vendor is deleted or the link is long expired
  tidy() {
    if (!DataStore._loaded || !window.FB) return;
    this.list.filter(c => !DataStore.get(c.vendorId) || (!c.reply && Date.now() - c.expires > this.DAYS * 86400000))
      .forEach(c => window.FB.removeCorrections([c.token]).catch(() => {}));
  },
  forVendor(id) { return this.list.find(c => c.vendorId === id); },
  replies() {
    return this.list.filter(c => c.reply && DataStore.get(c.vendorId) && deptOf(DataStore.get(c.vendorId)) === State.adminDept);
  },
  link: c => `${location.origin}${location.pathname}#fix=${c.token.startsWith('Branding/') ? 'b' : 'm'}${c.token.split('/')[1]}`,
  until: c => new Date(c.expires).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }),

  allow(id) {
    const v = DataStore.get(id);
    if (!v) return;
    if (!Validators.pan(TaxIndex.clean(v.panNumber))) { toast('This vendor has no valid PAN, which they need to open the link. Add it with Edit first.', 'warning', 6000); return; }
    const old = this.forVendor(id);
    showConfirm({
      icon: '✍️',
      title: `Let ${v.companyName} make corrections?`,
      message: `You get a private link to send to the vendor. It works for ${this.DAYS} days and opens with their PAN. Nothing changes until you accept what they send.${old ? (old.reply ? ' The corrections they already sent will be discarded.' : ' Their earlier link will stop working.') : ''}`,
      reason: true,
      reasonLabel: 'What should they correct? (the vendor sees this)',
      reasonHint: 'e.g. Please correct the account number and upload a clearer PAN card',
      confirmText: 'Create Link',
      onConfirm: (checked, note) => this.create(id, note)
    });
  },
  async create(id, note) {
    const v = DataStore.get(id);
    if (!v || this.busy) return;
    if (!window.FB) { toast('Still connecting to the server. Try again in a moment.', 'error'); return; }
    this.busy = true;
    const token = `${deptOf(v)}/${[...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('')}`;
    const old = this.list.filter(c => c.vendorId === id).map(c => c.token);
    try {
      await window.FB.createCorrection(`${token}/${TaxIndex.clean(v.panNumber)}`, {
        vendorId: id, dept: deptOf(v), note, expires: Date.now() + this.DAYS * 86400000, data: this.share(v)
      }, old);
      DataStore.logActivity('fixallowed', v.companyName, '', deptOf(v));
      toast('Link created. Copy the message and send it to the vendor.', 'success', 5000);
      openVendorProfile(id);
    } catch (e) {
      toast('Could not create the link: ' + (e.code || e.message), 'error', 6000);
    } finally { this.busy = false; }
  },
  async copy(id) {
    const c = this.forVendor(id);
    if (!c) return;
    const text = `Please correct your vendor registration with Fangs Technology Pvt Ltd (Vivo Tamil Nadu Marketing).\n\nWhat to correct: ${c.note}\n\nOpen this link and enter your PAN:\n${this.link(c)}\n\nThe link works until ${this.until(c)}. Please do not share it.`;
    try { await navigator.clipboard.writeText(text); toast('Message copied. Paste it in WhatsApp or email.', 'success'); }
    catch (e) { $('#fixLink').select(); toast('Could not copy the message. Copy the link shown instead.', 'warning', 5000); }
  },
  // Which details the vendor changed: { field: new value, null if cleared }, and new files
  diff(c) {
    const a = this.share(c.data), b = this.share(c.reply.data), fields = {}, docs = [];
    const empty = AdminEdit.empty;
    new Set([...Object.keys(a), ...Object.keys(b)]).forEach(k => {
      if (k === 'documents' || k === 'declAgree') return;
      const x = empty(a[k]) ? null : a[k], y = empty(b[k]) ? null : b[k];
      if (JSON.stringify(x) !== JSON.stringify(y)) fields[k] = y;
    });
    Object.entries(b.documents || {}).forEach(([k, f]) => {
      if (JSON.stringify(f) !== JSON.stringify((a.documents || {})[k])) docs.push(k);
    });
    return { fields, docs };
  },
  show(x) {
    if (AdminEdit.empty(x)) return '<em>empty</em>';
    if (!Array.isArray(x)) return esc(String(x));
    return x.map(i => typeof i === 'object' ? esc(PROJECT_KEYS.map(k => i[k]).filter(Boolean).join(' · ')) : esc(i)).join(typeof x[0] === 'object' ? '<br>' : ', ');
  },
  // Shown at the top of the vendor's Overview tab
  box(v) {
    const c = this.forVendor(v.id);
    if (!c) return '';
    if (!c.reply) {
      const expired = c.expires < Date.now();
      return `<div class="fix-box">
        <strong>${expired ? 'The correction link has expired' : 'Waiting for the vendor to send corrections'}</strong>
        <p>Asked for: ${esc(c.note)}</p>
        ${expired ? '<p>Use Allow Corrections to create a new link.</p>' : `
        <p>Works until ${esc(this.until(c))}. The vendor opens it with PAN ${esc(c.pan)}.</p>
        <input class="form-input" id="fixLink" readonly value="${esc(this.link(c))}" onclick="this.select()" aria-label="Correction link" />`}
        <div class="fix-actions">
          ${expired ? '' : `<button class="btn btn-primary" onclick="Corrections.copy('${v.id}')">Copy Message</button>`}
          <button class="btn btn-ghost" onclick="Corrections.cancel('${v.id}')">${expired ? 'Remove' : 'Cancel Link'}</button>
        </div>
      </div>`;
    }
    const { fields, docs } = this.diff(c);
    const keys = Object.keys(fields);
    const clash = Object.keys(TaxIndex.FIELDS).filter(k => fields[k] && DataStore.cache.some(o =>
      o.id !== v.id && o.status !== 'draft' && deptOf(o) === deptOf(v) && TaxIndex.clean(o[k]) === TaxIndex.clean(fields[k])));
    return `<div class="fix-box">
      <strong>The vendor sent corrections ${timeAgo(c.reply.at)}</strong>
      <p>Asked for: ${esc(c.note)}</p>
      ${keys.some(k => this.BANK.includes(k)) ? '<p class="fix-warn">Bank details changed. Before accepting, call the vendor on a number you already know to confirm.</p>' : ''}
      ${clash.length ? `<p class="fix-warn">Another ${deptOf(v)} vendor already has this ${clash.map(k => k === 'panNumber' ? 'PAN' : 'GST number').join(' and ')}.</p>` : ''}
      <div class="fix-table"><table>
        <thead><tr><th>Detail</th><th>Now</th><th>Corrected</th></tr></thead>
        <tbody>
          ${keys.map(k => `<tr><td>${esc(fieldName(k))}</td><td>${this.show(v[k])}</td><td class="fix-new">${this.show(fields[k])}</td></tr>`).join('')}
          ${docs.map(k => {
            const meta = DOC_CHECKLIST.find(d => d.id === k), now = (v.documents || {})[k], file = c.reply.data.documents[k];
            return `<tr><td>${meta.name}</td><td>${now ? esc(now.name) : '<em>empty</em>'}</td><td class="fix-new"><button class="text-btn" onclick="viewVendorDoc('fix:${c.token}/${c.pan}','${k}',${jsArg(file.name)})">${esc(file.name)}</button></td></tr>`;
          }).join('')}
        </tbody>
      </table></div>
      <div class="fix-actions">
        <button class="btn btn-primary" onclick="Corrections.accept('${v.id}')">Accept Changes</button>
        <button class="btn btn-ghost" onclick="Corrections.decline('${v.id}')">Decline</button>
      </div>
    </div>`;
  },
  async accept(id) {
    const c = this.forVendor(id), v = DataStore.get(id);
    if (!c || !c.reply || !v || this.busy) return;
    this.busy = true;
    try {
      const { fields, docs } = this.diff(c);
      if (fields.companyName === null) delete fields.companyName;
      const files = {};
      if (docs.length) {
        const sent = await window.FB.getCorrectionDocs(`${c.token}/${c.pan}`);
        docs.forEach(k => {
          if (!sent[k]) return;
          files[k] = sent[k];
          fields['documents/' + k] = c.reply.data.documents[k];
        });
      }
      const names = Object.keys(fields).filter(k => !k.startsWith('documents/')).map(fieldName).concat(Object.keys(files).length ? ['documents'] : []);
      // Changes saved and the request removed together
      await window.FB.acceptCorrection(id, { ...fields, updatedAt: Date.now() }, files, c.token);
      delete _docCache[id];
      delete _docCache[`fix:${c.token}/${c.pan}`];
      DataStore.logActivity('fixaccepted', v.companyName, names.join(', '), deptOf(v));
      TaxIndex.syncSoon();
      toast('Corrections saved', 'success');
      openVendorProfile(id);
    } catch (e) {
      toast('Nothing was changed: ' + (e.code || e.message), 'error', 7000);
    } finally { this.busy = false; }
  },
  decline(id) {
    showConfirm({
      icon: '✕', title: 'Decline these corrections?',
      message: 'The vendor record stays as it is and what they sent is deleted. The vendor is not told, so please contact them.',
      confirmText: 'Decline',
      onConfirm: () => this.close(id, 'fixdeclined', 'Corrections declined')
    });
  },
  cancel(id) { return this.close(id, 'fixcancelled', 'The link no longer works'); },
  async close(id, action, done) {
    const v = DataStore.get(id), tokens = this.list.filter(c => c.vendorId === id).map(c => c.token);
    if (!v || !tokens.length) return;
    try { await window.FB.removeCorrections(tokens); }
    catch (e) { toast('That did not work: ' + (e.code || e.message), 'error', 6000); return; }
    DataStore.logActivity(action, v.companyName, '', deptOf(v));
    toast(done, 'info');
    openVendorProfile(id);
  },

  /* ── Vendor side ── */
  token() {
    const m = /^#fix=([mb])([a-f0-9]{32})$/.exec(location.hash);
    return m ? `${m[1] === 'b' ? 'Branding' : 'Marcom'}/${m[2]}` : '';
  },
  forget() { if (location.hash) history.replaceState(null, '', location.pathname + location.search); },
  back() { this.forget(); Auth.showLanding(); },
  async open(e) {
    e.preventDefault();
    const pan = TaxIndex.clean($('#fixPan').value), token = this.token(), err = $('#fixError'), btn = $('#fixBtn');
    if (!Validators.pan(pan)) { err.textContent = 'Enter a valid 10-character PAN.'; return; }
    if (!window.FB) { err.textContent = 'Still connecting to the server. Try again in a moment.'; return; }
    err.textContent = '';
    btn.disabled = true;
    try {
      const c = await window.FB.getCorrection(`${token}/${pan}`);
      const data = c && normalizeVendor({ ...c.data, id: c.vendorId });
      if (!data) throw { code: 'PERMISSION_DENIED' };
      $('#fixForm').reset();
      this.start({ path: `${token}/${pan}`, note: String(c.note || '') }, data, c.dept);
    } catch (x) {
      err.textContent = /permission/i.test((x && (x.code || x.message)) || '')
        ? 'This did not open. Check your PAN. If it is right, the link has expired or was already used, so please ask the Vivo team for a new one.'
        : 'Could not open it right now. Please check your internet and try again.';
    } finally { btn.disabled = false; }
  },
  start(correction, data, dept) {
    Auth.mode = 'vendor';
    Auth.dept = DEPARTMENTS.includes(dept) ? dept : DEFAULT_DEPT;
    document.body.classList.remove('mode-admin');
    document.body.classList.add('mode-vendor');
    $('#vbbSub').textContent = `Fangs Technology Pvt Ltd · ${Auth.dept}`;
    const d = { projects: [], ...data, department: Auth.dept, status: 'draft', declAgree: false };
    State.wizard = { step: 0, maxStep: WIZARD_STEPS.length - 1, editingId: null, data: d, original: JSON.parse(JSON.stringify(d)), docFiles: {}, correction };
    navigate('onboarding');
  },
  async submit() {
    const w = State.wizard, d = w.data;
    if (this.busy) return;
    d.panNumber = TaxIndex.clean(d.panNumber);
    if (d.gstNumber) d.gstNumber = TaxIndex.clean(d.gstNumber);
    const { fields, docs } = this.diff({ data: w.original, reply: { data: d } });
    if (!Object.keys(fields).length && !docs.length) { toast('You have not changed anything yet', 'info'); return; }
    // Every step must be complete; stop on the first one that is not
    const last = w.step;
    for (let i = 0; i < WIZARD_STEPS.length; i++) {
      w.step = i;
      renderWizardSteps();
      renderWizardStep();
      if (!saveCurrentStepData(true)) return;
    }
    w.step = last;
    if (!window.FB) { toast('Still connecting to the server. Try again in a moment.', 'error'); return; }
    this.busy = true;
    const btn = document.querySelector('#wizardContent .wizard-nav .btn-primary');
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    try {
      for (const k of Object.keys(TaxIndex.FIELDS)) {
        if (fields[k] && await TaxIndex.lookup(k, d[k])) throw { shown: TaxIndex.message(k, deptOf(d)) };
      }
      await window.FB.submitCorrection(w.correction.path, this.share(d), w.docFiles);
      this.forget();
      Auth.logout();
      Auth.showPanel('authFixDone');
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Send Corrections'; }
      toast(e.shown || (/permission/i.test(e.code || e.message || '')
        ? 'This link has expired or was already used. Please ask the Vivo team for a new one.'
        : 'Not sent, your changes are still here. Please try again.'), 'error', 8000);
    } finally { this.busy = false; }
  }
};

window.addEventListener('beforeunload', e => {
  if (AdminEdit.dirty() || State.wizard.correction) { e.preventDefault(); e.returnValue = ''; }
});

function startFreshWizard(dept = DEFAULT_DEPT) {
  State.wizard = { step: 0, maxStep: 0, editingId: null, data: { id: uid(), status: 'draft', department: dept, projects: [] }, docFiles: {} };
}

/* ═══════════════════ DEPARTMENTS ═══════════════════
   Every vendor belongs to one department. Records created before
   departments existed have no `department` field and count as Marcom. */
const DEPARTMENTS = ['Marcom', 'Branding'];
const DEFAULT_DEPT = 'Marcom';
const deptOf = v => (v && DEPARTMENTS.includes(v.department)) ? v.department : DEFAULT_DEPT;
const deptBadge = v => `<span class="dept-badge dept-${deptOf(v).toLowerCase()}">${deptOf(v)}</span>`;

/* ═══════════════════ CONSTANTS ═══════════════════ */
const STATUS_LABELS = {
  draft: 'Draft', submitted: 'Submitted', pending: 'Under Review',
  approved: 'Approved', rejected: 'Rejected', blacklisted: 'Blacklisted', archived: 'Archived'
};
const STATUS_BADGE = {
  draft: 'badge-draft', submitted: 'badge-submitted', pending: 'badge-pending',
  approved: 'badge-approved', rejected: 'badge-rejected', blacklisted: 'badge-blacklisted', archived: 'badge-archived'
};

const WIZARD_STEPS = [
  { id: 'company', num: 1, label: 'Company Info', heading: 'Company Information', desc: 'Basic details about the vendor company or firm.' },
  { id: 'contact', num: 2, label: 'Contact Info', heading: 'Contact Information', desc: 'Primary point of contact and communication channels.' },
  { id: 'business', num: 3, label: 'Business Profile', heading: 'Business Profile', desc: 'Experience, team, clientele and past work.' },
  { id: 'technical', num: 4, label: 'Technical', heading: 'Technical Capability', desc: 'Equipment, software and production capabilities.' },
  { id: 'creative', num: 5, label: 'Creative', heading: 'Editing & Creative Capability', desc: 'Editing flexibility, style and creative strengths.' },
  { id: 'commercial', num: 6, label: 'Commercial', heading: 'Commercial Information', desc: 'Pricing, payment terms and charges.' },
  { id: 'bank', num: 7, label: 'Bank Details', heading: 'Bank Details', desc: 'Account details for payment processing.' },
  { id: 'legal', num: 8, label: 'Legal', heading: 'Legal & Compliance', desc: 'Statutory registration numbers.' },
  { id: 'documents', num: 9, label: 'Documents', heading: 'Documents', desc: 'Upload whatever documents you have — none are mandatory. More documents help your application, but you can submit without them.' },
  { id: 'declaration', num: 10, label: 'Declaration', heading: 'Vendor Declaration', desc: 'Final confirmation and submission.' }
];

// Branding vendors answer different questions on these steps
const BRANDING_STEPS = {
  technical: { label: 'Production', heading: 'Production & Materials', desc: 'Services, machines, materials and production capacity.' },
  creative: { label: 'Installation', heading: 'Installation & Service', desc: 'Coverage, installation team, delivery and after-sales support.' }
};
const isBranding = v => deptOf(v) === 'Branding';
function stepDef(i) {
  const s = WIZARD_STEPS[i];
  return isBranding(State.wizard.data) && BRANDING_STEPS[s.id] ? { ...s, ...BRANDING_STEPS[s.id] } : s;
}

/* Every Branding-only question, in one place. Drives the form, the admin
   profile, and the CSV/PDF exports: [key, label, type, options or placeholder].
   A NEW KEY MUST ALSO BE ADDED TO database.rules.json or submissions fail. */
const YES_NO = ['Yes', 'No'];
const BRANDING_FIELDS = {
  technical: [
    ['Services & Materials', [
      ['brandingServices', 'Services Offered', 'tags'],
      ['signageTypes', 'Signage / Display Types', 'tags'],
      ['materials', 'Materials You Work With', 'tags']
    ]],
    ['Machines & Capacity', [
      ['printingMachines', 'Printing Machines', 'tags'],
      ['fabricationMachines', 'Fabrication Machines', 'tags'],
      ['productionSetup', 'Production Setup', 'select', ['Fully in-house', 'Partly outsourced', 'Fully outsourced']],
      ['workshopArea', 'Workshop / Factory Area', 'text', 'e.g. 3000 sq ft'],
      ['maxPrintWidth', 'Maximum Print Width', 'text', 'e.g. 10 ft'],
      ['dailyCapacity', 'Daily Production Capacity', 'text', 'e.g. 5000 sq ft per day']
    ]],
    ['Design & Quality', [
      ['designTeam', 'In-house Design Team?', 'radio', YES_NO],
      ['samplesProvided', 'Can Provide Samples Before Production?', 'radio', YES_NO]
    ]]
  ],
  creative: [
    ['Coverage & Team', [
      ['coverageAreas', 'Areas You Can Cover', 'tags'],
      ['installationTeam', 'Installation Team Size', 'number', 'Number of people'],
      ['storesAtOnce', 'Stores You Can Handle at the Same Time', 'number', 'e.g. 10'],
      ['siteRecce', 'Do You Do Site Visits & Measurements?', 'radio', YES_NO],
      ['ownTransport', 'Own Transport Vehicle?', 'radio', YES_NO],
      ['nightWork', 'Can Install at Night / in Malls?', 'radio', YES_NO],
      ['heightSafety', 'Safety Equipment for Work at Height?', 'radio', YES_NO],
      ['electricalWork', 'Can Do Electrical Work for Lit Boards?', 'radio', YES_NO]
    ]],
    ['Delivery', [
      ['turnaroundTime', 'Usual Delivery Time', 'text', 'e.g. 3-5 days'],
      ['urgentDelivery', 'Urgent Delivery Capability', 'select', ['6 hrs', '12 hrs', '24 hrs', '48 hrs', 'Not available']],
      ['weekendAvailability', 'Weekend Availability?', 'radio', YES_NO]
    ]],
    ['Support & Communication', [
      ['warrantyPeriod', 'Warranty Period', 'text', 'e.g. 1 year on LED boards'],
      ['maintenanceSupport', 'Repair / Maintenance After Installation?', 'radio', YES_NO],
      ['communicationPlatform', 'Communication Platform', 'select', ['WhatsApp', 'Email', 'Phone', 'Slack', 'Telegram', 'Multiple']],
      ['responseTime', 'Response Time', 'text', 'e.g. Within 2 hours'],
      ['uniqueStrengths', 'What Makes You Different?', 'textarea', 'e.g. Own factory, fast installation, multi-city team']
    ]]
  ]
};
const brandingFieldList = () => Object.values(BRANDING_FIELDS).flat().flatMap(([, fields]) => fields);
function renderBrandingStep(stepId, d) {
  const field = ([key, label, type, opt]) =>
    type === 'tags' ? tagField(key, label, d)
      : type === 'select' ? selectField(key, label, d, opt, true)
      : type === 'radio' ? radioField(key, label, d, opt)
      : type === 'textarea' ? textareaField(key, label, d, true, opt)
      : textField(key, label, d, true, type, opt);
  return BRANDING_FIELDS[stepId].map(([title, fields]) => `
      <div class="form-section">
        <div class="form-section-title">${title}</div>
        <div class="form-grid">${fields.map(field).join('')}</div>
      </div>`).join('');
}

// Preset tag suggestions for technical capability
const TAG_PRESETS = {
  brandingServices: ['In-store branding', 'Shop front boards', 'Flex & vinyl printing', 'Fabrication', 'Display counters', 'Kiosks', 'Event branding', 'Vehicle branding', 'Outdoor hoardings', 'Installation'],
  signageTypes: ['LED sign boards', 'ACP boards', '3D letters', 'Backlit boards', 'Glow sign boards', 'Neon signs', 'Standees', 'Posters', 'Danglers', 'Window graphics'],
  materials: ['Flex', 'Vinyl', 'One way vision', 'Sunboard', 'Foam board', 'ACP', 'Acrylic', 'MDF / Plywood', 'MS / GI metal', 'Stainless steel', 'Fabric'],
  printingMachines: ['Eco-solvent printer', 'Solvent flex printer', 'UV flatbed printer', 'UV roll-to-roll printer', 'Latex printer', 'Digital offset press', 'Screen printing', 'Outsourced'],
  fabricationMachines: ['CNC router', 'Laser cutter', 'Vinyl cutter', 'Lamination machine', 'Welding machine', 'Channel letter bender', 'Vacuum forming', 'Outsourced'],
  coverageAreas: ['All Tamil Nadu', 'Chennai', 'Coimbatore', 'Madurai', 'Trichy', 'Salem', 'Tirunelveli', 'Vellore', 'Erode', 'Thanjavur', 'Puducherry'],
  primaryCamera: ['Sony FX3', 'Sony FX6', 'Sony A7S III', 'Canon R5', 'Canon C70', 'RED Komodo', 'Blackmagic 6K', 'Nikon Z9'],
  backupCamera: ['Sony A7 IV', 'Canon R6', 'Panasonic GH6', 'Sony FX30', 'Blackmagic Pocket'],
  lens: ['Sony G Master', 'Canon RF', 'Sigma Art', 'Zeiss', 'Tamron', 'Samyang Cine', 'DZOFilm'],
  lighting: ['Aputure 600D', 'Aputure 300X', 'Godox', 'Nanlite', 'ARRI SkyPanel', 'Amaran'],
  audio: ['Rode Wireless GO II', 'Sennheiser MKH416', 'Zoom H6', 'Deity', 'Sony UWP', 'Boya'],
  editingSoftware: ['Adobe Premiere Pro', 'DaVinci Resolve', 'Final Cut Pro', 'After Effects', 'CapCut Pro'],
  aiTools: ['Runway ML', 'Topaz Video AI', 'ElevenLabs', 'Descript', 'Adobe Firefly', 'Midjourney', 'Kling AI', 'Sora'],
  motionGraphics: ['Adobe After Effects', 'Cinema 4D', 'Blender', 'Element 3D', 'Apple Motion'],
  colourGrading: ['DaVinci Resolve', 'Lumetri', 'FilmConvert', 'Dehancer', 'Colourlab AI']
};

const DOC_CHECKLIST = [
  { id: 'companyReg', name: 'Company Registration Certificate', type: 'pdf', required: true },
  { id: 'gstCert', name: 'GST Certificate', type: 'pdf', required: true },
  { id: 'panCard', name: 'PAN Card', type: 'img', required: true },
  { id: 'aadhaar', name: 'Aadhaar of Authorized Signatory', type: 'img', required: true },
  { id: 'addressProof', name: 'Business Address Proof', type: 'pdf', required: true },
  { id: 'vendorAgreement', name: 'Signed Vendor Agreement', type: 'pdf', required: true },
  { id: 'gstInvoice', name: 'Sample GST Invoice', type: 'pdf', required: true },
  { id: 'companyProfile', name: 'Company Profile', type: 'pdf', required: true },
  { id: 'msme', name: 'MSME Certificate', type: 'pdf', required: false },
  { id: 'cancelledCheque', name: 'Cancelled Cheque', type: 'img', required: false },
  { id: 'bankStatement', name: 'Bank Passbook / Statement', type: 'pdf', required: false },
  { id: 'nda', name: 'Signed NDA', type: 'pdf', required: false },
  { id: 'compliance', name: 'Compliance Declaration', type: 'pdf', required: false },
  { id: 'droneLicense', name: 'Drone License', type: 'pdf', required: false, dept: 'Marcom' },
  { id: 'factoryLicense', name: 'Factory / Trade License', type: 'pdf', required: false, dept: 'Branding' },
  { id: 'labourLicense', name: 'Labour License (PF / ESI)', type: 'pdf', required: false, dept: 'Branding' },
  { id: 'insurance', name: 'Insurance (Workmen / Public Liability)', type: 'pdf', required: false, dept: 'Branding' },
  { id: 'safetyCert', name: 'Electrical / Safety Certificate', type: 'pdf', required: false, dept: 'Branding' },
  { id: 'workPhotos', name: 'Photos of Completed Work', type: 'img', required: false, dept: 'Branding' }
];
// Checklist for one vendor: shared documents plus their department's own
// (and anything already uploaded, so no file is ever hidden)
const docsFor = v => DOC_CHECKLIST.filter(d => !d.dept || d.dept === deptOf(v) || (v.documents || {})[d.id]);

// Fields a vendor may leave blank. They are still format-validated IF filled in.
// (Documents are handled separately and are all optional.)
const OPTIONAL_KEYS = new Set(['gstNumber']);
// Branding vendors often have no online portfolio
const BRANDING_OPTIONAL = new Set(['portfolioLink']);
const isOptional = key => OPTIONAL_KEYS.has(key) || (isBranding(State.wizard.data) && BRANDING_OPTIONAL.has(key));

/* ═══════════════════ UTILITIES ═══════════════════ */
const $ = sel => document.querySelector(sel);
const $$ = sel => document.querySelectorAll(sel);
const uid = () => 'v_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// Escape HTML to prevent XSS from vendor-entered data
function esc(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
// Safely embed a value as a quoted argument inside an inline onclick="..."
function jsArg(val) { return esc(JSON.stringify(String(val === undefined || val === null ? '' : val))); }
// Only allow real web links — blocks javascript: and similar URLs
function safeUrl(url) {
  const u = String(url || '').trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

/* Vendor records are written by people who are not signed in, so never trust
   their shape. Forces every field to the type the admin screens expect;
   returns null if the record cannot be used. */
const VENDOR_ID_RE = /^v_[a-z0-9]{8,30}$/;
const TAG_KEYS = ['primaryCamera', 'backupCamera', 'lens', 'lighting', 'audio', 'editingSoftware', 'aiTools', 'motionGraphics', 'colourGrading',
  'brandingServices', 'signageTypes', 'materials', 'printingMachines', 'fabricationMachines', 'coverageAreas'];
const PROJECT_KEYS = ['brand', 'link', 'status', 'startDate', 'endDate', 'description'];
function normalizeVendor(raw) {
  if (!raw || typeof raw !== 'object' || !VENDOR_ID_RE.test(raw.id)) return null;
  const list = x => (x && typeof x === 'object') ? Object.values(x) : [];
  const v = {};
  Object.keys(raw).forEach(k => {
    const x = raw[k];
    if (TAG_KEYS.includes(k)) v[k] = list(x).filter(t => typeof t === 'string');
    else if (k === 'projects') {
      v.projects = list(x).filter(p => p && typeof p === 'object').map(p => {
        const out = {};
        PROJECT_KEYS.forEach(f => { out[f] = ['string', 'number'].includes(typeof p[f]) ? String(p[f]) : ''; });
        return out;
      });
    } else if (k === 'documents') {
      v.documents = {};
      DOC_CHECKLIST.forEach(({ id }) => {
        const f = x && x[id];
        if (!f || typeof f !== 'object') return;
        v.documents[id] = {
          name: String(f.name || 'file').slice(0, 255),
          size: /^[\d.]{1,10} MB$/.test(f.size) ? f.size : '—',
          uploadedAt: Number(f.uploadedAt) || 0
        };
      });
    } else if (k === 'statusLog') {
      v.statusLog = {};
      Object.entries(x && typeof x === 'object' ? x : {}).forEach(([key, e]) => {
        if (!/^l_[a-z0-9]{8,30}$/.test(key) || !e || !Object.prototype.hasOwnProperty.call(STATUS_LABELS, e.status)) return;
        v.statusLog[key] = { status: e.status, by: String(e.by || 'Admin').slice(0, 200), at: Number(e.at) || 0 };
        if (typeof e.reason === 'string' && e.reason) v.statusLog[key].reason = e.reason.slice(0, 500);
      });
    } else if (k === 'createdAt' || k === 'updatedAt') v[k] = Number(x) || 0;
    else if (k === 'declAgree') v[k] = x === true;
    else if (['string', 'number', 'boolean'].includes(typeof x)) v[k] = String(x);
  });
  if (!Object.prototype.hasOwnProperty.call(STATUS_LABELS, v.status)) v.status = 'submitted';
  return v;
}
function initials(name) {
  if (!name) return '?';
  return name.trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();
}
function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  if (s < 604800) return Math.floor(s / 86400) + 'd ago';
  return new Date(ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}
function fmtDate(ts) {
  return new Date(ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}
function fmtCurrency(val) {
  if (!val && val !== 0) return '—';
  const n = Number(String(val).replace(/[^\d.]/g, ''));
  if (isNaN(n)) return esc(val);
  return '₹' + n.toLocaleString('en-IN');
}

/* ═══════════════════ VALIDATION ═══════════════════ */
const Validators = {
  email: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
  phone: v => /^[6-9]\d{9}$/.test(String(v).replace(/[\s+\-]/g, '').replace(/^91/, '')),
  website: v => !v || /^(https?:\/\/)?([\w-]+\.)+[\w-]+(\/[\w\-._~:/?#[\]@!$&'()*+,;=]*)?$/.test(v),
  gst: v => /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(String(v).toUpperCase()),
  pan: v => /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(v).toUpperCase()),
  ifsc: v => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(String(v).toUpperCase()),
  year: v => { const y = +v; return y >= 1950 && y <= new Date().getFullYear(); }
};

/* ═══════════════════ TOAST ═══════════════════ */
function toast(message, type = 'success', duration = 3200) {
  const container = $('#toastContainer');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.innerHTML = `<span class="toast-icon"></span><span>${esc(message)}</span>`;
  container.appendChild(el);
  setTimeout(() => {
    el.classList.add('removing');
    setTimeout(() => el.remove(), 320);
  }, duration);
}

/* ═══════════════════ NAVIGATION ═══════════════════ */
function navigate(page) {
  // Vendors are restricted to the registration wizard + success screen only
  if (Auth.mode === 'vendor' && !['onboarding', 'vendorSuccess'].includes(page)) {
    return;
  }
  // Admin leaving a form with unsaved changes
  if (State.currentPage === 'onboarding' && page !== 'onboarding' && AdminEdit.dirty()) {
    AdminEdit.leave(() => navigate(page));
    return;
  }
  if (State.currentPage === 'settings') PasswordForm.reset(); // never leave typed passwords behind
  State.currentPage = page;
  $$('.page').forEach(p => p.classList.remove('active'));
  const target = $('#page-' + page);
  if (target) target.classList.add('active');
  $$('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.page === page));

  // Close mobile sidebar
  $('#sidebar').classList.remove('mobile-open');

  // Page-specific renders
  if (page === 'dashboard') renderDashboard();
  if (page === 'vendors') renderVendors();
  if (page === 'analytics') renderAnalytics();
  if (page === 'documents') renderDocuments();
  if (page === 'onboarding') initWizard();
  if (page === 'dashboard') Backup.renderStatus();
  if (page === 'settings') renderSettings();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function toggleSidebar() {
  if (window.innerWidth <= 900) {
    $('#sidebar').classList.toggle('mobile-open');
  } else {
    $('#sidebar').classList.toggle('collapsed');
    document.body.classList.toggle('sidebar-collapsed');
  }
}

function toggleTheme() {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  localStorage.setItem('vendoriq_theme', next);
  // Re-render charts to pick up theme colors
  if (State.currentPage === 'dashboard') renderCharts();
  if (State.currentPage === 'analytics') renderAnalytics();
}

/* ═══════════════════ NOTIFICATIONS ═══════════════════ */
function toggleNotifications() {
  const dd = $('#notifDropdown');
  dd.classList.toggle('open');
  if (dd.classList.contains('open')) {
    $('#notifDot').classList.remove('visible');
    renderNotifications();
  }
}
function renderNotifications() {
  const vendors = DataStore.getAll();
  const pending = vendors.filter(v => v.status === 'pending' || v.status === 'submitted');
  const list = $('#notifList');
  const fixes = Corrections.replies();
  if (!pending.length && !fixes.length) {
    list.innerHTML = `<div class="notif-item"><div class="ni-title">All caught up ✨</div><div class="ni-time">No pending reviews</div></div>`;
    return;
  }
  list.innerHTML = fixes.map(c => `
    <div class="notif-item" onclick="openVendorProfile('${c.vendorId}'); toggleNotifications();">
      <div class="ni-title">${esc(DataStore.get(c.vendorId).companyName || 'Unnamed Vendor')} sent corrections</div>
      <div class="ni-time">${timeAgo(c.reply.at)}</div>
    </div>`).join('') + pending.slice(0, 6).map(v => `
    <div class="notif-item" onclick="openVendorProfile('${v.id}'); toggleNotifications();">
      <div class="ni-title">${esc(v.companyName || 'Unnamed Vendor')} awaiting review</div>
      <div class="ni-time">${timeAgo(v.updatedAt || v.createdAt)}</div>
    </div>`).join('');
}

/* ═══════════════════ DASHBOARD ═══════════════════ */
function renderDashboard() {
  if (Auth.mode === 'vendor') return; // vendors never see aggregate/other-vendor data
  const vendors = DataStore.getAll();
  const total = vendors.length;
  const approved = vendors.filter(v => v.status === 'approved').length;
  const pending = vendors.filter(v => v.status === 'pending' || v.status === 'submitted').length;
  const rejected = vendors.filter(v => v.status === 'rejected').length;

  // This month count
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const thisMonth = vendors.filter(v => (v.createdAt || 0) >= monthStart.getTime()).length;

  // Avg score
  const scored = vendors.map(v => computeScore(v).total).filter(s => s > 0);
  const avgScore = scored.length ? Math.round(scored.reduce((a, b) => a + b, 0) / scored.length) : 0;

  // Doc completion
  const docPct = total ? Math.round(vendors.reduce((sum, v) => sum + docCompletionPct(v), 0) / total) : 0;

  $('#statTotal').textContent = total;
  $('#statTotalTrend').textContent = `+${thisMonth} this month`;
  $('#statApproved').textContent = approved;
  $('#statApprovedPct').textContent = total ? `${Math.round(approved / total * 100)}% approval rate` : '0% approval rate';
  $('#statPending').textContent = pending;
  $('#statRejected').textContent = rejected;
  $('#statRejectedLabel').textContent = total ? `${Math.round(rejected / total * 100)}% rejection rate` : '0% rejection rate';
  $('#statAvgScore').textContent = avgScore || '—';
  $('#statDocComplete').textContent = docPct + '%';

  animateStats();

  // Pending badge in sidebar
  const badge = $('#pendingBadge');
  badge.textContent = pending;
  badge.style.display = pending ? 'inline-flex' : 'none';

  // Notif dot
  $('#notifDot').classList.toggle('visible', pending > 0 || Corrections.replies().length > 0);

  renderRecentVendors(vendors);
  renderActivityTimeline();
  renderCharts();
}

function animateStats() {
  $$('.stat-value').forEach(el => {
    const target = parseInt(el.textContent) || 0;
    if (el.dataset.animated === '1' || target === 0) return;
    el.dataset.animated = '1';
    const suffix = el.textContent.includes('%') ? '%' : '';
    let cur = 0;
    const step = Math.max(1, Math.ceil(target / 30));
    const timer = setInterval(() => {
      cur += step;
      if (cur >= target) { cur = target; clearInterval(timer); }
      el.textContent = cur + suffix;
    }, 20);
  });
}

function renderRecentVendors(vendors) {
  const container = $('#recentVendors');
  const recent = [...vendors].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 5);
  if (!recent.length) {
    container.innerHTML = `<div class="empty-state small"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg><p>No vendors yet</p></div>`;
    return;
  }
  container.innerHTML = recent.map(v => `
    <div class="recent-vendor-item" onclick="openVendorProfile('${v.id}')">
      <div class="rv-avatar">${esc(initials(v.companyName))}</div>
      <div>
        <div class="rv-name">${esc(v.companyName || 'Unnamed')}</div>
        <div class="rv-type">${deptOf(v)} · ${esc(v.businessType || v.natureOfServices || '—')}</div>
      </div>
      <div class="rv-status"><span class="badge ${STATUS_BADGE[v.status] || 'badge-draft'}">${STATUS_LABELS[v.status] || 'Draft'}</span></div>
    </div>`).join('');
}

// action: [wording, colour]
const ACTIVITY = {
  registered: ['registered', 'success'],
  approved: ['approved', 'success'],
  pending: ['marked under review', 'primary'],
  rejected: ['rejected', 'danger'],
  blacklisted: ['blacklisted', 'danger'],
  archived: ['archived', 'primary'],
  updated: ['edited', 'primary'],
  draft: ['saved as a draft', 'primary'],
  duplicated: ['duplicated', 'primary'],
  deleted: ['deleted', 'danger'],
  cleared: ['Department vendors deleted', 'danger'],
  backup: ['Full backup downloaded', 'success'],
  restored: ['Backup restored', 'success'],
  exported: ['Vendor list exported', 'primary'],
  fixallowed: ['allowed to send corrections', 'primary'],
  fixcancelled: ['correction link cancelled', 'primary'],
  fixaccepted: ['corrections accepted', 'success'],
  fixdeclined: ['corrections declined', 'danger']
};
let showAllActivity = false;
// Logged admin actions plus vendor registrations (read from the vendors
// themselves, because vendors are not allowed to write to the log)
function activityItems() {
  const dept = State.adminDept;
  const logged = DataStore.activity.filter(a => a && Object.prototype.hasOwnProperty.call(ACTIVITY, a.action) && (!a.dept || a.dept === dept));
  const registered = DataStore.getAll().filter(v => v.status !== 'draft' && v.createdAt)
    .map(v => ({ action: 'registered', vendor: v.companyName, at: v.createdAt }));
  return logged.concat(registered).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200);
}
function toggleActivity() {
  showAllActivity = !showAllActivity;
  renderActivityTimeline();
}
function renderActivityTimeline() {
  const container = $('#activityTimeline');
  const acts = activityItems();
  const btn = $('#activityToggle');
  if (btn) {
    btn.style.display = acts.length > 8 ? '' : 'none';
    btn.textContent = showAllActivity ? 'Show less' : 'Show all';
  }
  if (!acts.length) {
    container.innerHTML = `<div class="empty-state small"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg><p>No recent activity</p></div>`;
    return;
  }
  container.classList.toggle('activity-all', showAllActivity);
  container.innerHTML = acts.slice(0, showAllActivity ? acts.length : 8).map(a => {
    const [wording, colour] = ACTIVITY[a.action];
    const when = new Date(a.at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
    return `
    <div class="activity-item">
      <div class="activity-dot" style="background:var(--${colour})"></div>
      <div>
        <div class="activity-text">${a.vendor ? `<strong>${esc(a.vendor)}</strong> ` : ''}${wording}${a.note ? ` (${esc(a.note)})` : ''}</div>
        <div class="activity-time" title="${esc(when)}">${timeAgo(a.at)}${a.by ? ' · ' + esc(a.by) : ''}</div>
      </div>
    </div>`;
  }).join('');
}

/* ═══════════════════ CHARTS (custom canvas, no libs) ═══════════════════ */
function chartColors() {
  const dark = document.documentElement.dataset.theme === 'dark';
  return {
    grid: dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)',
    text: dark ? '#94a3b8' : '#94a3b8',
    primary: '#3b82f6', primaryFill: 'rgba(59,130,246,0.12)',
    green: '#10b981', greenFill: 'rgba(16,185,129,0.12)',
    orange: '#f59e0b', purple: '#8b5cf6', red: '#ef4444', teal: '#14b8a6'
  };
}

function renderCharts() {
  const vendors = DataStore.getAll();
  drawGrowthChart(vendors);
  drawCategoryChart(vendors);
}

// Group vendors into last 6 months
function last6Months(vendors) {
  const months = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push({
      label: d.toLocaleDateString('en-IN', { month: 'short' }),
      start: d.getTime(),
      end: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()
    });
  }
  return months.map(m => ({
    label: m.label,
    total: vendors.filter(v => (v.createdAt || 0) < m.end).length,
    approved: vendors.filter(v => v.status === 'approved' && (v.createdAt || 0) < m.end).length,
    added: vendors.filter(v => (v.createdAt || 0) >= m.start && (v.createdAt || 0) < m.end).length
  }));
}

function setupCanvas(id) {
  const canvas = $('#' + id);
  if (!canvas) return null;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = rect.width || canvas.parentElement.clientWidth - 44;
  const h = canvas.height;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  return { ctx, w, h };
}

function drawGrowthChart(vendors) {
  const c = setupCanvas('growthChart');
  if (!c) return;
  const { ctx, w, h } = c;
  const col = chartColors();
  const data = last6Months(vendors);
  const pad = { l: 34, r: 12, t: 16, b: 26 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const maxV = Math.max(4, ...data.map(d => d.total));

  ctx.clearRect(0, 0, w, h);
  // Grid + Y labels
  ctx.font = '11px Inter';
  ctx.fillStyle = col.text;
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + ch - (ch * i / 4);
    ctx.strokeStyle = col.grid;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillText(Math.round(maxV * i / 4), pad.l - 8, y + 3);
  }
  const xStep = cw / (data.length - 1 || 1);
  const px = i => pad.l + xStep * i;
  const py = val => pad.t + ch - (ch * val / maxV);

  // Area + line helper
  const drawLine = (key, color, fill) => {
    ctx.beginPath();
    data.forEach((d, i) => { const x = px(i), y = py(d[key]); i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); });
    // Fill area
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
    grad.addColorStop(0, fill); grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.save();
    ctx.lineTo(px(data.length - 1), pad.t + ch);
    ctx.lineTo(px(0), pad.t + ch);
    ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();
    ctx.restore();
    // Stroke line
    ctx.beginPath();
    data.forEach((d, i) => { const x = px(i), y = py(d[key]); i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); });
    ctx.strokeStyle = color; ctx.lineWidth = 2.5; ctx.lineJoin = 'round'; ctx.stroke();
    // Points
    data.forEach((d, i) => {
      ctx.beginPath(); ctx.arc(px(i), py(d[key]), 3.5, 0, Math.PI * 2);
      ctx.fillStyle = color; ctx.fill();
      ctx.strokeStyle = document.documentElement.dataset.theme === 'dark' ? '#0f1c37' : '#fff';
      ctx.lineWidth = 2; ctx.stroke();
    });
  };
  drawLine('total', col.primary, col.primaryFill);
  drawLine('approved', col.green, col.greenFill);

  // X labels
  ctx.fillStyle = col.text; ctx.textAlign = 'center'; ctx.font = '11px Inter';
  data.forEach((d, i) => ctx.fillText(d.label, px(i), h - 8));
}

function drawCategoryChart(vendors) {
  const c = setupCanvas('categoryChart');
  if (!c) return;
  const { ctx, w, h } = c;
  const col = chartColors();
  // Group by business type
  const groups = {};
  vendors.forEach(v => {
    const k = v.businessType || 'Unspecified';
    groups[k] = (groups[k] || 0) + 1;
  });
  let entries = Object.entries(groups);
  ctx.clearRect(0, 0, w, h);
  if (!entries.length) {
    ctx.fillStyle = col.text; ctx.font = '13px Inter'; ctx.textAlign = 'center';
    ctx.fillText('No data yet', w / 2, h / 2);
    return;
  }
  const palette = [col.primary, col.green, col.orange, col.purple, col.teal, col.red];
  const total = entries.reduce((a, [, v]) => a + v, 0);
  const cx = h / 2 + 10, cy = h / 2, r = h / 2 - 24, ir = r * 0.6;
  let start = -Math.PI / 2;
  entries.forEach(([, val], i) => {
    const ang = (val / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, r, start, start + ang);
    ctx.closePath();
    ctx.fillStyle = palette[i % palette.length];
    ctx.fill();
    start += ang;
  });
  // Donut hole
  ctx.beginPath(); ctx.arc(cx, cy, ir, 0, Math.PI * 2);
  ctx.fillStyle = document.documentElement.dataset.theme === 'dark' ? '#0f1c37' : '#fff';
  ctx.fill();
  ctx.fillStyle = col.text; ctx.textAlign = 'center'; ctx.font = '800 22px Inter';
  ctx.fillStyle = document.documentElement.dataset.theme === 'dark' ? '#f0f6ff' : '#0f172a';
  ctx.fillText(total, cx, cy - 2);
  ctx.font = '10px Inter'; ctx.fillStyle = col.text;
  ctx.fillText('vendors', cx, cy + 14);
  // Legend
  const lx = cx + r + 20;
  ctx.textAlign = 'left'; ctx.font = '11px Inter';
  entries.slice(0, 6).forEach(([key, val], i) => {
    const ly = 28 + i * 22;
    ctx.fillStyle = palette[i % palette.length];
    ctx.beginPath(); ctx.roundRect(lx, ly - 8, 9, 9, 2); ctx.fill();
    ctx.fillStyle = col.text;
    const label = key.length > 14 ? key.slice(0, 13) + '…' : key;
    ctx.fillText(`${label} (${val})`, lx + 16, ly);
  });
}

/* ═══════════════════ ANALYTICS ═══════════════════ */
function renderAnalytics() {
  if (Auth.mode === 'vendor') return;
  const vendors = DataStore.getAll();
  drawMonthlyChart(vendors);
  drawApprovalChart(vendors);
  drawExperienceChart(vendors);
  drawScoreDistChart(vendors);
  drawEquipmentChart(vendors);
  drawServiceChart(vendors);
}

function drawBarChart(id, labels, values, color) {
  const c = setupCanvas(id);
  if (!c) return;
  const { ctx, w, h } = c;
  const col = chartColors();
  const pad = { l: 30, r: 12, t: 16, b: 30 };
  const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
  const maxV = Math.max(1, ...values);
  ctx.clearRect(0, 0, w, h);
  ctx.font = '11px Inter'; ctx.fillStyle = col.text; ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + ch - (ch * i / 4);
    ctx.strokeStyle = col.grid; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillText(Math.round(maxV * i / 4), pad.l - 6, y + 3);
  }
  const bw = cw / labels.length * 0.55;
  const gap = cw / labels.length;
  labels.forEach((lab, i) => {
    const val = values[i];
    const bh = ch * val / maxV;
    const x = pad.l + gap * i + (gap - bw) / 2;
    const y = pad.t + ch - bh;
    const grad = ctx.createLinearGradient(0, y, 0, pad.t + ch);
    grad.addColorStop(0, color); grad.addColorStop(1, color + '55');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.roundRect(x, y, bw, bh, [5, 5, 0, 0]); ctx.fill();
    ctx.fillStyle = col.text; ctx.textAlign = 'center'; ctx.font = '10px Inter';
    const label = lab.length > 8 ? lab.slice(0, 7) + '…' : lab;
    ctx.fillText(label, x + bw / 2, h - 10);
  });
}

function drawMonthlyChart(vendors) {
  const data = last6Months(vendors);
  drawBarChart('monthlyChart', data.map(d => d.label), data.map(d => d.added), '#3b82f6');
}
function drawExperienceChart(vendors) {
  const buckets = { '0-2 yrs': 0, '3-5 yrs': 0, '6-10 yrs': 0, '10+ yrs': 0 };
  vendors.forEach(v => {
    const y = parseInt(v.yearsExperience) || 0;
    if (y <= 2) buckets['0-2 yrs']++;
    else if (y <= 5) buckets['3-5 yrs']++;
    else if (y <= 10) buckets['6-10 yrs']++;
    else buckets['10+ yrs']++;
  });
  drawBarChart('experienceChart', Object.keys(buckets), Object.values(buckets), '#8b5cf6');
}
function drawScoreDistChart(vendors) {
  const grades = { 'C': 0, 'B': 0, 'B+': 0, 'A': 0, 'A+': 0 };
  vendors.forEach(v => { const g = computeScore(v).grade; if (g && grades[g] !== undefined) grades[g]++; });
  drawBarChart('scoreDistChart', Object.keys(grades), Object.values(grades), '#10b981');
}
function drawEquipmentChart(vendors) {
  const counts = {};
  vendors.forEach(v => {
    (isBranding(v) ? (v.printingMachines || []).concat(v.fabricationMachines || []) : (v.primaryCamera || []).concat(v.editingSoftware || [])).forEach(t => { counts[t] = (counts[t] || 0) + 1; });
  });
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (!top.length) { drawBarChart('equipmentChart', ['No data'], [0], '#14b8a6'); return; }
  drawBarChart('equipmentChart', top.map(t => t[0]), top.map(t => t[1]), '#14b8a6');
}

function drawApprovalChart(vendors) {
  const c = setupCanvas('approvalChart');
  if (!c) return;
  const { ctx, w, h } = c;
  const col = chartColors();
  const counts = {
    Approved: vendors.filter(v => v.status === 'approved').length,
    Pending: vendors.filter(v => v.status === 'pending' || v.status === 'submitted').length,
    Rejected: vendors.filter(v => v.status === 'rejected').length,
    Draft: vendors.filter(v => v.status === 'draft').length
  };
  drawDonut(ctx, w, h, col, [
    ['Approved', counts.Approved, col.green],
    ['Pending', counts.Pending, col.orange],
    ['Rejected', counts.Rejected, col.red],
    ['Draft', counts.Draft, '#94a3b8']
  ]);
}
function drawServiceChart(vendors) {
  const c = setupCanvas('serviceChart');
  if (!c) return;
  const { ctx, w, h } = c;
  const col = chartColors();
  const groups = {};
  vendors.forEach(v => {
    const k = v.natureOfServices || v.contentSpecialization || 'General';
    const short = k.length > 16 ? k.slice(0, 15) + '…' : k;
    groups[short] = (groups[short] || 0) + 1;
  });
  const palette = [col.primary, col.purple, col.teal, col.orange, col.green, col.red];
  drawDonut(ctx, w, h, col, Object.entries(groups).slice(0, 6).map(([k, v], i) => [k, v, palette[i % palette.length]]));
}

function drawDonut(ctx, w, h, col, entries) {
  ctx.clearRect(0, 0, w, h);
  const total = entries.reduce((a, e) => a + e[1], 0);
  if (!total) {
    ctx.fillStyle = col.text; ctx.font = '13px Inter'; ctx.textAlign = 'center';
    ctx.fillText('No data yet', w / 2, h / 2); return;
  }
  const cx = h / 2 + 6, cy = h / 2, r = h / 2 - 22, ir = r * 0.62;
  let start = -Math.PI / 2;
  entries.forEach(([, val, c]) => {
    if (!val) return;
    const ang = (val / total) * Math.PI * 2;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, r, start, start + ang); ctx.closePath();
    ctx.fillStyle = c; ctx.fill(); start += ang;
  });
  ctx.beginPath(); ctx.arc(cx, cy, ir, 0, Math.PI * 2);
  ctx.fillStyle = document.documentElement.dataset.theme === 'dark' ? '#0f1c37' : '#fff'; ctx.fill();
  ctx.fillStyle = document.documentElement.dataset.theme === 'dark' ? '#f0f6ff' : '#0f172a';
  ctx.font = '800 20px Inter'; ctx.textAlign = 'center'; ctx.fillText(total, cx, cy + 2);
  // Legend
  const lx = cx + r + 16;
  ctx.textAlign = 'left'; ctx.font = '11px Inter';
  entries.forEach(([key, val, c], i) => {
    const ly = 26 + i * 20;
    ctx.fillStyle = c; ctx.beginPath(); ctx.roundRect(lx, ly - 8, 9, 9, 2); ctx.fill();
    ctx.fillStyle = col.text; ctx.fillText(`${key} (${val})`, lx + 15, ly);
  });
}

/* ═══════════════════ VENDOR SCORING ENGINE (Admin only) ═══════════════════ */
function brandingBreakdown(v) {
  const n = key => (v[key] || []).filter(t => t !== 'Outsourced').length;
  const yes = (key, pts) => v[key] === 'Yes' ? pts : 0;
  const clients = (v.majorClients || '').split(/[,\n]/).filter(x => x.trim()).length;
  const setup = { 'Fully in-house': 4, 'Partly outsourced': 2 }[v.productionSetup] || 0;
  const urgent = v.urgentDelivery && v.urgentDelivery !== 'Not available';
  const team = parseInt(v.installationTeam) || 0;
  const areas = (v.coverageAreas || []).includes('All Tamil Nadu') ? 3 : Math.min(3, n('coverageAreas') * 0.75);
  return [
    ['Years of Experience', Math.min(12, (parseInt(v.yearsExperience) || 0) * 1.2)],
    ['Production Capability', Math.min(12, setup + (n('printingMachines') + n('fabricationMachines')) * 1.6)],
    ['Services & Materials', Math.min(10, (n('brandingServices') + n('signageTypes') + n('materials')) * 0.8)],
    ['Client Portfolio', Math.min(10, clients * 1.2 + (v.projects || []).length * 1.5)],
    ['Document Completion', Math.round(docCompletionPct(v) * 0.15)],
    ['Communication', (v.communicationPlatform ? 4 : 0) + (v.responseTime ? 4 : 0)],
    ['Delivery Speed', (urgent ? 4 : 0) + yes('weekendAvailability', 2) + yes('nightWork', 2)],
    ['Installation & Coverage', Math.min(3, team * 0.5) + areas + yes('ownTransport', 1) + yes('siteRecce', 1)],
    ['Quality & Support', yes('samplesProvided', 2) + yes('maintenanceSupport', 2) + yes('heightSafety', 2) + yes('designTeam', 1) + yes('electricalWork', 1)],
    ['Commercial Fit', (v.rateCard === 'Yes' ? 3 : 0) + (v.paymentTerms ? 3 : 0) + (v.rateDetails ? 3 : 0)]
  ];
}

function computeScore(v) {
  if (!v || v.status === 'draft') return { total: 0, grade: '', risk: '', breakdown: [] };
  const b = isBranding(v) ? brandingBreakdown(v) : marcomBreakdown(v);
  const total = Math.round(b.reduce((a, x) => a + x[1], 0));
  let grade, risk;
  if (total >= 85) { grade = 'A+'; risk = 'Excellent'; }
  else if (total >= 72) { grade = 'A'; risk = 'Good'; }
  else if (total >= 58) { grade = 'B+'; risk = 'Good'; }
  else if (total >= 42) { grade = 'B'; risk = 'Average'; }
  else { grade = 'C'; risk = 'Needs Improvement'; }

  return { total, grade, risk, breakdown: b };
}

function marcomBreakdown(v) {
  const b = [];

  // Years of experience (max 12)
  const yrs = parseInt(v.yearsExperience) || 0;
  b.push(['Years of Experience', Math.min(12, yrs * 1.2)]);

  // Equipment quality (max 12) — count of premium gear tags
  const equip = (v.primaryCamera || []).length + (v.lens || []).length + (v.lighting || []).length + (v.audio || []).length;
  b.push(['Equipment Quality', Math.min(12, equip * 1.5)]);

  // Creative capability (max 10)
  const creative = (v.editingSoftware || []).length + (v.motionGraphics || []).length + (v.colourGrading || []).length;
  b.push(['Creative Capability', Math.min(10, creative * 1.6)]);

  // Client portfolio (max 10)
  const clients = (v.majorClients || '').split(/[,\n]/).filter(x => x.trim()).length;
  const projects = (v.projects || []).length;
  b.push(['Client Portfolio', Math.min(10, clients * 1.2 + projects * 1.5)]);

  // Document completion (max 15)
  b.push(['Document Completion', Math.round(docCompletionPct(v) * 0.15)]);

  // Communication (max 8)
  let comm = 0;
  if (v.communicationPlatform) comm += 3;
  if (v.responseTime) comm += 3;
  if (v.feedbackMethod) comm += 2;
  b.push(['Communication', comm]);

  // Delivery speed (max 8)
  let delivery = 0;
  if (v.urgentDelivery) delivery += 4;
  if (v.tightDeadline === 'Yes') delivery += 2;
  if (v.weekendAvailability === 'Yes') delivery += 2;
  b.push(['Delivery Speed', delivery]);

  // AI adoption (max 8)
  b.push(['AI Adoption', Math.min(8, (v.aiTools || []).length * 2)]);

  // Portfolio quality (max 8)
  let pq = 0;
  if (v.portfolioLink) pq += 3;
  if (v.bestVideos) pq += 3;
  if (v.uniqueStrengths) pq += 2;
  b.push(['Portfolio Quality', pq]);

  // Commercial competitiveness (max 9)
  let comm2 = 0;
  if (v.rateCard === 'Yes') comm2 += 3;
  if (v.paymentTerms) comm2 += 3;
  if (v.productionCost) comm2 += 3;
  b.push(['Commercial Fit', comm2]);
  return b;
}
function gradeClass(grade) {
  return { 'A+': 'score-aplus', 'A': 'score-a', 'B+': 'score-bplus', 'B': 'score-b', 'C': 'score-c' }[grade] || 'score-b';
}

/* ═══════════════════ DOC COMPLETION ═══════════════════ */
function docCompletionPct(v) {
  const docs = v.documents || {};
  const required = DOC_CHECKLIST.filter(d => d.required);
  const uploaded = required.filter(d => docs[d.id]).length;
  return required.length ? Math.round(uploaded / required.length * 100) : 0;
}

/* ═══════════════════ VENDOR LIST ═══════════════════ */
function setFilter(filter) {
  State.currentFilter = filter;
  $$('.filter-chip').forEach(c => c.classList.toggle('active', c.dataset.filter === filter));
  renderVendors();
}
function sortVendors(sort) { State.currentSort = sort; renderVendors(); }
function filterVendors() {
  State.vendorSearch = $('#vendorSearch').value.toLowerCase();
  renderVendors();
}

function getFilteredVendors() {
  let vendors = DataStore.getAll();
  // Filter by status
  if (State.currentFilter !== 'all') {
    if (State.currentFilter === 'pending') {
      vendors = vendors.filter(v => v.status === 'pending' || v.status === 'submitted');
    } else {
      vendors = vendors.filter(v => v.status === State.currentFilter);
    }
  }
  // Search
  const q = State.vendorSearch;
  if (q) {
    vendors = vendors.filter(v =>
      (v.companyName || '').toLowerCase().includes(q) ||
      (v.brandName || '').toLowerCase().includes(q) ||
      (v.gstNumber || '').toLowerCase().includes(q) ||
      (v.natureOfServices || '').toLowerCase().includes(q) ||
      (v.contactPerson || '').toLowerCase().includes(q)
    );
  }
  // Sort
  const s = State.currentSort;
  vendors.sort((a, b) => {
    if (s === 'newest') return (b.createdAt || 0) - (a.createdAt || 0);
    if (s === 'oldest') return (a.createdAt || 0) - (b.createdAt || 0);
    if (s === 'updated') return (b.updatedAt || 0) - (a.updatedAt || 0);
    if (s === 'name') return (a.companyName || '').localeCompare(b.companyName || '');
    if (s === 'score') return computeScore(b).total - computeScore(a).total;
    return 0;
  });
  return vendors;
}

function renderVendors() {
  if (Auth.mode === 'vendor') return;
  const vendors = getFilteredVendors();
  const grid = $('#vendorGrid');
  const empty = $('#vendorEmptyState');
  if (!vendors.length) {
    grid.innerHTML = '';
    empty.style.display = 'flex';
    return;
  }
  empty.style.display = 'none';
  grid.innerHTML = vendors.map(v => {
    const score = computeScore(v);
    return `
    <div class="vendor-card" onclick="openVendorProfile('${v.id}')">
      <div class="vendor-card-header">
        <div class="vendor-card-avatar">${esc(initials(v.companyName))}</div>
        <div style="flex:1;min-width:0">
          <div class="vendor-card-name">${esc(v.companyName || 'Unnamed Vendor')}</div>
          <div class="vendor-card-type">${deptBadge(v)} ${esc(v.brandName || v.businessType || '—')}</div>
        </div>
        <div class="vendor-card-status"><span class="badge ${STATUS_BADGE[v.status]}">${STATUS_LABELS[v.status]}</span></div>
      </div>
      <div class="vendor-card-meta">
        <div class="vendor-meta-item"><span class="vendor-meta-label">Experience</span><br><span class="vendor-meta-val">${esc(v.yearsExperience || '—')} ${v.yearsExperience ? 'yrs' : ''}</span></div>
        <div class="vendor-meta-item"><span class="vendor-meta-label">Location</span><br><span class="vendor-meta-val">${esc(v.city || extractCity(v.officeAddress) || '—')}</span></div>
        <div class="vendor-meta-item"><span class="vendor-meta-label">Docs</span><br><span class="vendor-meta-val">${docCompletionPct(v)}% complete</span></div>
        <div class="vendor-meta-item"><span class="vendor-meta-label">Admin Score</span><br><span class="vendor-meta-val">${score.total ? score.total + '/100' : '—'}</span></div>
      </div>
      <div class="completion-bar"><div class="completion-fill" style="width:${docCompletionPct(v)}%"></div></div>
      <div class="vendor-card-footer" style="margin-top:14px">
        ${score.grade ? `<span class="score-badge ${gradeClass(score.grade)}">${score.grade}</span>` : '<span class="text-muted" style="font-size:12px">Unscored</span>'}
        <div class="vendor-card-actions" onclick="event.stopPropagation()">
          <button class="card-icon-btn" title="Edit" onclick="editVendor('${v.id}')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
          <button class="card-icon-btn" title="View" onclick="openVendorProfile('${v.id}')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg></button>
          <button class="card-icon-btn danger" title="Delete" onclick="confirmDeleteVendor('${v.id}')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
        </div>
      </div>
    </div>`;
  }).join('');
}
function extractCity(addr) {
  if (!addr) return '';
  const parts = addr.split(',').map(s => s.trim()).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

/* ═══════════════════ GLOBAL SEARCH ═══════════════════ */
function handleGlobalSearch(q) {
  const dd = $('#searchDropdown');
  q = q.trim().toLowerCase();
  if (!q) { dd.classList.remove('visible'); return; }
  const results = DataStore.getAll().filter(v =>
    (v.companyName || '').toLowerCase().includes(q) ||
    (v.brandName || '').toLowerCase().includes(q) ||
    (v.gstNumber || '').toLowerCase().includes(q)
  ).slice(0, 6);
  if (!results.length) {
    dd.innerHTML = `<div class="search-result-item"><span class="sr-sub">No vendors found for "${esc(q)}"</span></div>`;
  } else {
    dd.innerHTML = results.map(v => `
      <div class="search-result-item" onclick="openVendorProfile('${v.id}'); $('#globalSearch').value=''; $('#searchDropdown').classList.remove('visible');">
        <div class="sr-name">${esc(v.companyName)}</div>
        <div class="sr-sub">${deptOf(v)} · ${esc(v.businessType || '')} · ${STATUS_LABELS[v.status]}</div>
      </div>`).join('');
  }
  dd.classList.add('visible');
}

/* ═══════════════════ WIZARD ═══════════════════ */
function initWizard() {
  if (!State.wizard.editingId && Object.keys(State.wizard.data).length === 0) {
    // fresh
    State.wizard.data = { id: uid(), status: 'draft', department: State.adminDept || DEFAULT_DEPT, projects: [] };
    State.wizard.step = 0;
    State.wizard.maxStep = 0;
  }
  Drafts.renderBanner();
  const editing = State.wizard.editingId;
  $('#wizardTitle').textContent = editing ? `Editing ${State.wizard.original.companyName}` : `Vendor Onboarding — ${deptOf(State.wizard.data)}`;
  $('#wizardSub').textContent = editing ? 'Nothing changes until you click Save Changes' : 'Complete all 10 steps to register a new vendor';
  const saveLabel = $('#saveDraftLabel');
  if (saveLabel) saveLabel.textContent = editing ? 'Save Changes' : 'Save Draft';
  const fix = State.wizard.correction;
  if (saveLabel) saveLabel.closest('button').style.display = fix ? 'none' : '';
  if ($('#fixBanner')) {
    $('#fixBanner').style.display = fix ? 'block' : 'none';
    $('#fixBannerNote').textContent = fix ? fix.note : '';
  }
  if (fix) {
    $('#wizardTitle').textContent = 'Correct Your Details';
    $('#wizardSub').textContent = 'Change only what is wrong, then send it from the last step';
  }
  renderWizardSteps();
  renderWizardStep();
}

function renderWizardSteps() {
  const list = $('#wizardStepsList');
  const maxStep = State.wizard.maxStep || 0;
  list.innerHTML = WIZARD_STEPS.map((_, i) => stepDef(i)).map((s, i) => {
    const locked = i > maxStep && i !== State.wizard.step;
    return `
    <div class="wizard-step-item ${i === State.wizard.step ? 'active' : ''} ${i < State.wizard.step ? 'completed' : ''} ${locked ? 'locked' : ''}" onclick="goToStep(${i})">
      <div class="wizard-step-num">${i < State.wizard.step ? '✓' : (locked ? '🔒' : s.num)}</div>
      <div class="wizard-step-label">${s.label}</div>
    </div>`;
  }).join('');
  const pct = ((State.wizard.step + 1) / WIZARD_STEPS.length) * 100;
  $('#wizardProgressFill').style.width = pct + '%';
}

function goToStep(i) {
  const maxStep = State.wizard.maxStep || 0;
  if (i > State.wizard.step) {
    // Moving forward via the sidebar is only allowed to already-unlocked steps.
    if (i > maxStep) {
      // Advancing to the very next locked step must pass validation
      if (i === State.wizard.step + 1) { nextStep(); return; }
      toast('Complete the current step to unlock the next ones', 'warning');
      return;
    }
    // target already unlocked — still require the current step to be valid
    if (!saveCurrentStepData(true)) return;
  } else {
    saveCurrentStepData(); // going back / staying — save without blocking
  }
  State.wizard.step = i;
  renderWizardSteps();
  renderWizardStep();
}
function nextStep() {
  if (!saveCurrentStepData(true)) return; // validation gate
  if (State.wizard.step < WIZARD_STEPS.length - 1) {
    State.wizard.step++;
    State.wizard.maxStep = Math.max(State.wizard.maxStep || 0, State.wizard.step);
    renderWizardSteps();
    renderWizardStep();
    if (Auth.mode === 'vendor' && !State.wizard.correction) toast('Progress autosaved', 'info', 1500);
  }
}
function prevStep() {
  saveCurrentStepData();
  if (State.wizard.step > 0) {
    State.wizard.step--;
    renderWizardSteps();
    renderWizardStep();
  }
}

function renderWizardStep() {
  const step = stepDef(State.wizard.step);
  const content = $('#wizardContent');
  const d = State.wizard.data;
  let html = `<div class="wizard-step-content active">
    <h2 class="wizard-step-heading">${step.heading}</h2>
    <p class="wizard-step-desc">${step.desc}</p>`;

  html += renderStepFields(step.id, d);

  // Nav buttons
  const isLast = State.wizard.step === WIZARD_STEPS.length - 1;
  html += `<div class="wizard-nav">
    <div class="wizard-nav-left">
      ${State.wizard.step > 0 ? `<button class="btn btn-ghost" onclick="prevStep()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg> Previous</button>` : ''}
    </div>
    <div>
      ${isLast && State.wizard.editingId
        ? `<button class="btn btn-primary" onclick="AdminEdit.save()">Save Changes <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg></button>`
        : isLast
        ? `<button class="btn btn-primary" onclick="submitVendor()">${State.wizard.correction ? 'Send Corrections' : 'Submit Vendor'} <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg></button>`
        : `<button class="btn btn-primary" onclick="nextStep()">${Auth.mode === 'vendor' && !State.wizard.correction ? 'Save & Continue' : 'Next'} <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg></button>`}
    </div>
  </div></div>`;

  content.innerHTML = html;
  attachTagInputs();
  attachDocUploads();
}

// Field renderers per step
function renderStepFields(stepId, d) {
  const branding = isBranding(d);
  if (branding && BRANDING_FIELDS[stepId]) return renderBrandingStep(stepId, d);
  switch (stepId) {
    case 'company': return `
      <div class="form-grid">
        ${textField('companyName', 'Company / Firm Name', d, true)}
        ${textField('brandName', 'Brand Name', d, true)}
        ${selectField('businessType', 'Type of Business', d, ['Proprietorship', 'Partnership', 'Private Limited', 'LLP', 'Public Limited', 'Others'], true)}
        ${textField('yearEstablished', 'Year of Establishment', d, true, 'number', 'e.g. 2018')}
        ${textareaField('natureOfServices', 'Nature of Services', d, true, branding ? 'e.g. In-store branding, Signage, Flex printing, Fabrication' : 'e.g. Video Production, Photography, Post-Production')}
      </div>`;

    case 'contact': {
      // Back-fill the Yes/No for any record that already has these
      if (d.hasWebsite === undefined && d.website) d.hasWebsite = 'Yes';
      if (d.hasInstagram === undefined && d.instagram) d.hasInstagram = 'Yes';
      if (d.hasYoutube === undefined && d.youtube) d.hasYoutube = 'Yes';
      const hasWeb = d.hasWebsite === 'Yes';
      const hasInsta = d.hasInstagram === 'Yes';
      const hasYt = d.hasYoutube === 'Yes';
      const contactBlock = (title, hint, nameKey, desigKey, mobKey) => `
        <div class="form-section">
          <div class="form-section-title">${title} <span style="font-weight:400;text-transform:none;letter-spacing:0;color:var(--text3)">— ${hint}</span></div>
          <div class="form-grid form-grid-3">
            ${textField(nameKey, 'Name', d, true)}
            ${textField(desigKey, 'Designation', d, true)}
            ${textField(mobKey, 'Mobile Number', d, true, 'tel', '10-digit mobile')}
          </div>
        </div>`;
      return `
      ${contactBlock('Primary Contact', 'main person to reach', 'contactPerson', 'designation', 'mobile')}
      ${contactBlock('Secondary Contact', 'if the primary is unavailable', 'contactPerson2', 'designation2', 'mobile2')}
      ${contactBlock('Third Contact', 'final fallback', 'contactPerson3', 'designation3', 'mobile3')}
      <div class="form-section">
        <div class="form-section-title">Company Details</div>
        <div class="form-grid">
          ${textField('email', 'Email', d, true, 'email', 'name@company.com')}
          ${textField('city', 'City', d, true)}
        </div>
        <div class="form-grid" style="margin-top:16px">
          ${textareaField('officeAddress', 'Office Address', d, true)}
        </div>
      </div>
      <div class="form-section">
        <div class="form-section-title">Online Presence</div>
        <div class="form-grid form-grid-2">
          ${radioField('hasWebsite', 'Do you have a website?', d, ['Yes', 'No'])}
          ${hasWeb ? textField('website', 'Website', d, true, 'url', 'https://yoursite.com') : '<div></div>'}
        </div>
        <div class="form-grid form-grid-2" style="margin-top:16px">
          ${radioField('hasInstagram', 'Do you have Instagram?', d, ['Yes', 'No'])}
          ${hasInsta ? textField('instagram', 'Instagram', d, true, 'text', '@handle or URL') : '<div></div>'}
        </div>
        <div class="form-grid form-grid-2" style="margin-top:16px">
          ${radioField('hasYoutube', 'Do you have YouTube?', d, ['Yes', 'No'])}
          ${hasYt ? textField('youtube', 'YouTube', d, true, 'text', 'Channel URL') : '<div></div>'}
        </div>
      </div>`;
    }

    case 'business': return `
      <div class="form-grid">
        ${textField('yearsExperience', 'Years of Experience', d, true, 'number')}
        ${textField('teamSize', 'Team Size', d, true, 'number')}
        ${textField('portfolioLink', branding ? 'Portfolio / Work Photos Link' : 'Portfolio / Showreel Link', d, false, 'url', 'https://')}
      </div>
      <div class="form-grid" style="margin-top:16px">
        ${textareaField('majorClients', 'Major Clients / Brands', d, false, 'Comma-separated list of past clients')}
      </div>
      <div class="form-section" style="margin-top:24px">
        <div class="form-section-title">Previous / Present Work</div>
        <div id="projectsContainer"></div>
        <button class="btn btn-secondary" onclick="addProject()" style="margin-top:8px" type="button">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14m-7-7h14"/></svg> Add Project
        </button>
      </div>`;

    case 'technical': return `
      <div class="form-section">
        <div class="form-section-title">Camera & Lens</div>
        <div class="form-grid">
          ${tagField('primaryCamera', 'Primary Camera(s)', d)}
          ${tagField('backupCamera', 'Backup Camera(s)', d)}
          ${tagField('lens', 'Lens Kit', d)}
          ${textField('droneModel', 'Drone Model', d, false)}
          ${textField('gimbal', 'Gimbal', d, false)}
        </div>
      </div>
      <div class="form-section">
        <div class="form-section-title">Lighting & Audio</div>
        <div class="form-grid">
          ${tagField('lighting', 'Lighting Equipment', d)}
          ${tagField('audio', 'Audio Equipment', d)}
        </div>
      </div>
      <div class="form-section">
        <div class="form-section-title">Recording & Delivery</div>
        <div class="form-grid">
          ${selectField('recordingResolution', 'Recording Resolution', d, ['HD 1080p', '4K UHD', '6K', '8K', 'RAW'], false)}
          ${textField('frameRates', 'Frame Rates', d, false, 'text', 'e.g. 24/30/60/120 fps')}
          ${textField('turnaroundTime', 'Turnaround Time', d, false, 'text', 'e.g. 3-5 days')}
          ${textField('deliveryFormats', 'Delivery Formats', d, false, 'text', 'e.g. MP4, MOV, ProRes')}
        </div>
      </div>
      <div class="form-section">
        <div class="form-section-title">Post-Production Software</div>
        <div class="form-grid">
          ${tagField('editingSoftware', 'Editing Software', d)}
          ${tagField('aiTools', 'AI Tools Used', d)}
          ${tagField('motionGraphics', 'Motion Graphics Software', d)}
          ${tagField('colourGrading', 'Colour Grading Software', d)}
        </div>
      </div>
      <div class="form-grid" style="margin-top:8px">
        ${radioField('rawFootage', 'Can provide RAW Footage?', d, ['Yes', 'No'])}
        ${radioField('editableFiles', 'Can provide Editable Project Files?', d, ['Yes', 'No'])}
      </div>`;

    case 'creative': return `
      <div class="form-grid">
        ${textField('editingStyle', 'Primary Editing Style', d, false, 'text', 'e.g. Cinematic, Fast-cut, Documentary')}
        ${selectField('urgentDelivery', 'Urgent Delivery Capability', d, ['6 hrs', '12 hrs', '24 hrs', '48 hrs', 'Not available'], false)}
        ${radioField('weekendAvailability', 'Weekend Availability?', d, ['Yes', 'No'])}
        ${radioField('tightDeadline', 'Tight Deadline Capability?', d, ['Yes', 'No'])}
      </div>
      <div class="form-section" style="margin-top:20px">
        <div class="form-section-title">Communication</div>
        <div class="form-grid">
          ${selectField('communicationPlatform', 'Communication Platform', d, ['WhatsApp', 'Email', 'Phone', 'Slack', 'Telegram', 'Multiple'], false)}
          ${textField('feedbackMethod', 'Feedback Method', d, false, 'text', 'e.g. Frame.io, Google Drive comments')}
          ${textField('responseTime', 'Response Time', d, false, 'text', 'e.g. Within 2 hours')}
          ${textField('fileSharingPlatform', 'File Sharing Platform', d, false, 'text', 'e.g. Google Drive, WeTransfer')}
        </div>
      </div>
      <div class="form-grid" style="margin-top:16px">
        ${textareaField('contentSpecialization', 'Content Specialization', d, false, 'e.g. Product films, Events, Ad films, Social media')}
        ${textareaField('uniqueStrengths', 'Unique Editing Strengths', d, false)}
      </div>
      <div class="form-grid" style="margin-top:16px">
        ${textareaField('bestVideos', 'Best 3 Video Links', d, false, 'One link per line')}
      </div>`;

    case 'commercial': return `
      <div class="pricing-cards">
        ${priceCard('productionCost', branding ? 'Typical Cost per Store' : 'Production Cost', '(incl. GST)')}
        ${priceCard('travelCharges', branding ? 'Transport & Installation' : 'Travel Charges', branding ? 'per store' : 'per project')}
      </div>
      ${branding ? `<div class="form-grid" style="margin-bottom:16px">${textareaField('rateDetails', 'Your Rates per sq ft', d, true, 'e.g. Flex ₹12, Vinyl ₹35, ACP board ₹250, LED board ₹850')}</div>` : ''}
      <div class="form-grid">
        ${radioField('rateCard', 'Rate Card Attached?', d, ['Yes', 'No'])}
        ${radioField('gstIncluded', 'GST Included in Pricing?', d, ['Yes', 'No'])}
        ${selectField('paymentTerms', 'Payment Terms', d, ['100% Advance', '50% Advance, 50% on Delivery', '30% Advance, 70% on Delivery', 'Net 15 Days', 'Net 30 Days', 'Milestone-based'], false)}
        ${selectField('currency', 'Currency', d, ['INR (₹)', 'USD ($)', 'EUR (€)'], false)}
      </div>`;

    case 'bank': return `
      <div class="bank-card">
        <div class="bank-card-logo">${esc(d.bankName || 'Bank Name')}</div>
        <div class="bank-card-account">${maskAccount(d.accountNumber)}</div>
        <div class="bank-card-row">
          <div><div class="bank-card-field-label">Account Holder</div><div class="bank-card-field-val">${esc(d.accountHolder || '—')}</div></div>
          <div><div class="bank-card-field-label">IFSC</div><div class="bank-card-field-val">${esc(d.ifsc || '—')}</div></div>
        </div>
      </div>
      <div class="form-grid">
        ${textField('accountHolder', 'Account Holder Name', d, true)}
        ${textField('bankName', 'Bank Name', d, true)}
        ${textField('accountNumber', 'Account Number', d, true, 'text', 'Enter account number')}
        ${textField('ifsc', 'IFSC Code', d, true, 'text', 'e.g. HDFC0001234')}
      </div>
      <div id="ifscVerify" class="bank-ifsc-verify" style="display:none">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
        Valid IFSC format
      </div>`;

    case 'legal': return `
      <div class="form-grid">
        ${textField('gstNumber', 'GST Number', d, false, 'text', 'Leave blank if not GST-registered')}
        ${textField('panNumber', 'PAN Number', d, true, 'text', '10-character PAN')}
      </div>
      <div class="form-hint" style="margin-top:12px">PAN is required. GST is optional — leave it blank if the vendor isn't GST-registered. Anything entered is checked for correct format and for duplicates.</div>`;

    case 'documents': return `
      <div class="drag-drop-zone" onclick="toast('Select a document below to attach','info')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
        <h4>Document Upload Center</h4>
        <p>Attach whatever you have — nothing here is mandatory. Supports PDF, DOCX, JPG, PNG, ZIP.</p>
      </div>
      <div class="doc-checklist">
        ${docsFor(d).map(doc => docItem(doc, d)).join('')}
      </div>`;

    case 'declaration': return `
      <div class="declaration-box">
        I hereby declare that the information provided is true and accurate to the best of my knowledge, and I agree to comply with all company policies and applicable legal requirements of Fangs Technology Pvt Ltd.
      </div>
      <div class="declaration-check">
        <input type="checkbox" id="declAgree" ${d.declAgree ? 'checked' : ''} onchange="State.wizard.data.declAgree = this.checked; this.closest('.declaration-check').classList.toggle('error', !this.checked)" />
        <label for="declAgree">I confirm that all information and documents provided are accurate and I accept the terms of vendor onboarding.</label>
      </div>
      <div class="form-grid" style="margin-top:16px">
        ${textField('vendorName', 'Vendor Name', d, true)}
        ${textField('authorizedSignatory', 'Authorized Signatory', d, true)}
        ${textField('declarationDate', 'Date', d, true, 'date')}
      </div>
      <div class="form-hint" style="margin-top:16px">Signature & Company Seal will be verified against uploaded documents by the management team.</div>`;

    default: return '';
  }
}

/* ── Field Builders ──
   NOTE: Every field is mandatory for vendor registration, so all builders
   render a required asterisk and data-required flag. ── */
function textField(key, label, d, req, type = 'text', placeholder = '') {
  const val = d[key] !== undefined ? esc(d[key]) : '';
  const required = !isOptional(key);
  return `<div class="form-group ${['natureOfServices', 'officeAddress'].includes(key) ? 'full' : ''}">
    <label>${label}${required ? '<span class="req">*</span>' : ' <span class="opt-tag">(optional)</span>'}</label>
    <input class="form-input" type="${type}" maxlength="500" data-key="${key}" value="${val}" placeholder="${esc(placeholder)}"
      oninput="updateField('${key}', this.value, this)" ${required ? 'data-required="1"' : ''} />
    <span class="field-error" data-error="${key}"></span>
  </div>`;
}
function textareaField(key, label, d, req, placeholder = '') {
  const val = d[key] !== undefined ? esc(d[key]) : '';
  const required = !isOptional(key);
  return `<div class="form-group full">
    <label>${label}${required ? '<span class="req">*</span>' : ' <span class="opt-tag">(optional)</span>'}</label>
    <textarea class="form-textarea" maxlength="5000" data-key="${key}" placeholder="${esc(placeholder)}"
      oninput="updateField('${key}', this.value, this)" ${required ? 'data-required="1"' : ''}>${val}</textarea>
    <span class="field-error" data-error="${key}"></span>
  </div>`;
}
function selectField(key, label, d, options, req) {
  const required = !isOptional(key);
  return `<div class="form-group">
    <label>${label}${required ? '<span class="req">*</span>' : ' <span class="opt-tag">(optional)</span>'}</label>
    <select class="form-select" data-key="${key}" onchange="updateField('${key}', this.value, this)" ${required ? 'data-required="1"' : ''}>
      <option value="">Select…</option>
      ${options.map(o => `<option value="${esc(o)}" ${d[key] === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
    </select>
    <span class="field-error" data-error="${key}"></span>
  </div>`;
}
function radioField(key, label, d, options) {
  return `<div class="form-group">
    <label>${label}<span class="req">*</span></label>
    <div class="radio-group" data-radiokey="${key}">
      ${options.map(o => `<label class="radio-label"><input type="radio" name="${key}" value="${esc(o)}" ${d[key] === o ? 'checked' : ''} onchange="updateField('${key}', '${esc(o)}')" /> ${esc(o)}</label>`).join('')}
    </div>
    <span class="extra-error" data-error="${key}"></span>
  </div>`;
}
function tagField(key, label, d) {
  const tags = d[key] || [];
  const presets = TAG_PRESETS[key] || [];
  return `<div class="form-group full">
    <label>${label}<span class="req">*</span></label>
    <div class="tag-input-container" data-tagkey="${key}">
      ${tags.map(t => tagPill(key, t)).join('')}
      <input class="tag-input" maxlength="200" placeholder="Type & press Enter…" data-taginput="${key}" />
    </div>
    ${presets.length ? `<div class="tag-preset-list">${presets.map(p => `<button type="button" class="tag-preset" onclick="addTag('${key}','${esc(p)}')">+ ${esc(p)}</button>`).join('')}</div>` : ''}
    <span class="extra-error" data-error="${key}"></span>
  </div>`;
}
function tagPill(key, val) {
  return `<span class="tag">${esc(val)}<span class="tag-remove" onclick="removeTag('${key}',${jsArg(val)})">&times;</span></span>`;
}
function priceCard(key, label, suffix) {
  const val = State.wizard.data[key] || '';
  return `<div class="pricing-card">
    <div class="pricing-card-label">${label} *</div>
    <input type="text" maxlength="500" data-key="${key}" data-required="1" value="${esc(val)}" placeholder="₹0" oninput="updateField('${key}', this.value, this)" />
    <div class="pricing-card-suffix">${suffix}</div>
  </div>`;
}
function docItem(doc, d) {
  const docs = d.documents || {};
  const uploaded = docs[doc.id];
  const iconType = doc.type === 'img' ? 'img' : (doc.type === 'doc' ? 'doc' : 'pdf');
  return `<div class="doc-item ${uploaded ? 'uploaded' : ''}" data-doc="${doc.id}">
    <div class="doc-item-icon ${iconType}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
    </div>
    <div>
      <div class="doc-item-name">${doc.name}</div>
      <div class="doc-item-status" data-doc-status="${doc.id}">${uploaded ? esc(uploaded.name) + ' · ' + esc(uploaded.size) : 'Not uploaded'}</div>
    </div>
    <div class="doc-item-actions">
      ${doc.required ? '<span class="doc-recommended">Recommended</span>' : '<span class="doc-optional">Optional</span>'}
      ${uploaded ? '<span class="doc-success-check" data-doc-check="' + doc.id + '">✓</span>' : ''}
      <label class="doc-upload-btn">
        ${uploaded ? 'Replace' : 'Upload'}
        <input type="file" data-docupload="${doc.id}" style="display:none" accept=".pdf,.docx,.doc,.jpg,.jpeg,.png,.zip" />
      </label>
    </div>
  </div>`;
}
function maskAccount(acc) {
  if (!acc) return '•••• •••• •••• ••••';
  const s = String(acc).replace(/\s/g, '');
  if (s.length <= 4) return s;
  return '•••• •••• ' + s.slice(-4).padStart(s.length > 8 ? 8 : s.length, '•').replace(/(.{4})/g, '$1 ').trim();
}

/* ── Field Update Logic ── */
function updateField(key, value, el) {
  State.wizard.data[key] = value;
  // Conditional fields — reveal/hide the linked field based on the Yes/No answer
  const CONDITIONAL = { hasWebsite: 'website', hasInstagram: 'instagram', hasYoutube: 'youtube' };
  if (CONDITIONAL[key]) {
    if (value === 'No') State.wizard.data[CONDITIONAL[key]] = '';
    renderWizardStep();
    return;
  }
  // Live validation
  if (el) validateFieldLive(key, value, el);
  // Clear radio-group required error once an option is chosen
  if (!el && value) {
    const g = document.querySelector(`#wizardContent .radio-group[data-radiokey="${key}"]`);
    if (g) {
      g.classList.remove('error');
      const msg = g.parentElement.querySelector(`.extra-error[data-error="${key}"]`);
      if (msg) { msg.textContent = ''; msg.classList.remove('visible'); }
    }
  }
  // Live bank card update
  if (['bankName', 'accountNumber', 'accountHolder', 'ifsc'].includes(key)) {
    const card = $('.bank-card');
    if (card) {
      $('.bank-card-logo').textContent = State.wizard.data.bankName || 'Bank Name';
      $('.bank-card-account').textContent = maskAccount(State.wizard.data.accountNumber);
      $$('.bank-card-field-val')[0].textContent = State.wizard.data.accountHolder || '—';
      $$('.bank-card-field-val')[1].textContent = State.wizard.data.ifsc || '—';
    }
    if (key === 'ifsc') {
      const verify = $('#ifscVerify');
      if (verify) verify.style.display = Validators.ifsc(value) ? 'flex' : 'none';
    }
  }
}

function validateFieldLive(key, value, el) {
  const errEl = el.parentElement.querySelector(`[data-error="${key}"]`);
  let valid = true, msg = '';
  if (value) {
    if (key === 'email' && !Validators.email(value)) { valid = false; msg = 'Invalid email address'; }
    if ((key === 'mobile' || key === 'mobile2' || key === 'mobile3') && !Validators.phone(value)) { valid = false; msg = 'Enter a valid 10-digit mobile number'; }
    if (key === 'website' && !Validators.website(value)) { valid = false; msg = 'Invalid website URL'; }
    if (key === 'gstNumber' && !Validators.gst(value)) { valid = false; msg = 'Invalid GSTIN format'; }
    if (key === 'panNumber' && !Validators.pan(value)) { valid = false; msg = 'Invalid PAN format'; }
    if (key === 'ifsc' && !Validators.ifsc(value)) { valid = false; msg = 'Invalid IFSC format'; }
    if ((key === 'yearEstablished') && !Validators.year(value)) { valid = false; msg = 'Enter a valid year'; }
    // Duplicate detection
    if (valid && key === 'gstNumber' && Validators.gst(value)) {
      const dup = DataStore.getAll().find(v => v.id !== State.wizard.data.id && (v.gstNumber || '').toUpperCase() === value.toUpperCase());
      if (dup) { valid = false; msg = `Duplicate GST — already registered to ${dup.companyName}`; }
    }
    if (valid && key === 'panNumber' && Validators.pan(value)) {
      const dup = DataStore.getAll().find(v => v.id !== State.wizard.data.id && (v.panNumber || '').toUpperCase() === value.toUpperCase());
      if (dup) { valid = false; msg = `Duplicate PAN — already registered to ${dup.companyName}`; }
    }
    if (valid && Auth.mode === 'vendor' && TaxIndex.FIELDS[key]) {
      const dept = deptOf(State.wizard.data);
      const p = TaxIndex.path(key, value, dept);
      if (TaxIndex.isTaken(key, value)) { valid = false; msg = TaxIndex.message(key, dept); }
      else if (p && !(p in TaxIndex.known)) {
        TaxIndex.lookup(key, value).then(taken => {
          if (taken && el.isConnected && el.value === value) validateFieldLive(key, value, el);
        });
      }
    }
  }
  el.classList.toggle('error', !valid);
  if (errEl) { errEl.textContent = msg; errEl.classList.toggle('visible', !valid); }
  return valid;
}

/* ── Tag Input Handling ── */
function attachTagInputs() {
  $$('[data-taginput]').forEach(input => {
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        const val = input.value.trim();
        if (val) { addTag(input.dataset.taginput, val); input.value = ''; }
      } else if (e.key === 'Backspace' && !input.value) {
        const key = input.dataset.taginput;
        const tags = State.wizard.data[key] || [];
        if (tags.length) { tags.pop(); State.wizard.data[key] = tags; refreshTagContainer(key); }
      }
    });
  });
  $$('.tag-input-container').forEach(c => {
    c.addEventListener('click', () => c.querySelector('.tag-input')?.focus());
  });
}
function addTag(key, val) {
  const tags = State.wizard.data[key] || [];
  if (tags.length >= 50) { toast('Up to 50 entries are allowed here', 'warning'); return; }
  if (!tags.includes(val)) { tags.push(val); State.wizard.data[key] = tags; refreshTagContainer(key); }
}
function removeTag(key, val) {
  State.wizard.data[key] = (State.wizard.data[key] || []).filter(t => t !== val);
  refreshTagContainer(key);
}
function refreshTagContainer(key) {
  const container = $(`.tag-input-container[data-tagkey="${key}"]`);
  if (!container) return;
  const tags = State.wizard.data[key] || [];
  container.querySelectorAll('.tag').forEach(t => t.remove());
  const input = container.querySelector('.tag-input');
  tags.forEach(t => input.insertAdjacentHTML('beforebegin', tagPill(key, t)));
  // Clear the required-error state once the user adds a tag
  if (tags.length) {
    container.classList.remove('error');
    const msg = container.parentElement.querySelector(`.extra-error[data-error="${key}"]`);
    if (msg) { msg.textContent = ''; msg.classList.remove('visible'); }
  }
}

/* ── Doc Upload Handling ── */
const DOC_MIME = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};
const MAX_TOTAL_DOCS = 14 * 1024 * 1024; // all files of one submission together, as stored
function attachDocUploads() {
  const MAX_BYTES = 1024 * 1024; // 1 MB per file — protects the free database storage
  $$('[data-docupload]').forEach(input => {
    input.addEventListener('change', e => {
      const file = e.target.files[0];
      if (!file) return;
      const docId = input.dataset.docupload;
      if (file.size > MAX_BYTES) {
        toast(`"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is 1 MB. Please compress it and try again.`, 'error', 6000);
        input.value = '';
        return;
      }
      const mime = DOC_MIME[file.name.split('.').pop().toLowerCase()];
      if (!mime || !file.size) {
        toast(mime ? `"${file.name}" is empty` : 'Please upload a PDF, DOC, DOCX, JPG, PNG or ZIP file', 'error', 5000);
        input.value = '';
        return;
      }
      const sizeStr = (file.size / 1024 / 1024).toFixed(2) + ' MB';
      const reader = new FileReader();
      reader.onload = () => {
        if (!State.wizard.data.documents) State.wizard.data.documents = {};
        if (!State.wizard.docFiles) State.wizard.docFiles = {};
        // Metadata goes on the vendor record; the actual file (base64) is kept
        // separately and written to vendorDocs/<id> on submit.
        const stored = `data:${mime};base64,` + String(reader.result).split(',')[1];
        const others = Object.entries(State.wizard.docFiles).reduce((n, [k, f]) => n + (k === docId ? 0 : f.length), 0);
        if (others + stored.length > MAX_TOTAL_DOCS) {
          toast('Your documents are too large in total. Please compress some of them and try again.', 'error', 6000);
          input.value = '';
          return;
        }
        State.wizard.data.documents[docId] = { name: file.name.slice(-255), size: sizeStr, uploadedAt: Date.now() };
        State.wizard.docFiles[docId] = stored;
        const item = $(`.doc-item[data-doc="${docId}"]`);
        item.classList.add('uploaded');
        item.classList.remove('error');
        $(`[data-doc-status="${docId}"]`).textContent = `${file.name} · ${sizeStr}`;
        if (!item.querySelector('.doc-success-check')) {
          const check = document.createElement('span');
          check.className = 'doc-success-check';
          check.textContent = '✓';
          input.closest('.doc-item-actions').insertBefore(check, input.closest('.doc-upload-btn'));
        }
        input.closest('.doc-upload-btn').firstChild.textContent = 'Replace ';
        toast(`${file.name} attached`, 'success', 2000);
      };
      reader.onerror = () => toast('Could not read that file, please try again', 'error');
      reader.readAsDataURL(file);
    });
  });
}

// Base64 data-URL → Blob (for viewing/downloading stored documents)
function dataURLtoBlob(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = (head.match(/:(.*?);/) || [])[1] || 'application/octet-stream';
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

// Admin: fetch a vendor's stored document on demand and open/download it
const _docCache = {};
async function viewVendorDoc(vendorId, docKey, filename) {
  if (!window.FB) { toast('Not connected — try again in a moment', 'error'); return; }
  toast('Loading document…', 'info', 1500);
  try {
    let docs = _docCache[vendorId];
    if (!docs) { docs = await (vendorId.startsWith('fix:') ? window.FB.getCorrectionDocs(vendorId.slice(4)) : window.FB.getVendorDocs(vendorId)); _docCache[vendorId] = docs; }
    const dataUrl = docs && docs[docKey];
    if (!dataUrl) { toast("This file wasn't stored (older submission). Ask the vendor to re-upload.", 'warning', 5000); return; }
    let blob = dataURLtoBlob(dataUrl);
    const viewable = ['application/pdf', 'image/jpeg', 'image/png'].includes(blob.type);
    if (!viewable) blob = new Blob([blob], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const w = viewable ? window.open(url, '_blank') : null;
    if (!w) { const a = document.createElement('a'); a.href = url; a.download = filename || 'document'; a.click(); }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) {
    toast('Could not load the document: ' + (e.code || e.message), 'error', 5000);
  }
}

/* ── Save Current Step ──
   Every field on a step is mandatory. A step cannot be left until all its
   text inputs, dropdowns, tag lists, radios, uploads and (final) declaration
   are complete — this is the hard gate the vendor cannot bypass. ── */
function saveCurrentStepData(validate = false) {
  if (validate) {
    let firstError = null;

    // Reset previous error visuals for this step
    $$('#wizardContent .tag-input-container.error, #wizardContent .radio-group.error, #wizardContent .doc-item.error, #wizardContent .project-row.error, #wizardContent .declaration-check.error')
      .forEach(e => e.classList.remove('error'));
    $$('#wizardContent .extra-error').forEach(e => { e.textContent = ''; e.classList.remove('visible'); });

    // 1) Standard inputs (text / textarea / select / price):
    //    required fields must be filled, and ANY filled field (incl. optional
    //    ones like GST) must still pass its format check.
    $$('#wizardContent [data-key]').forEach(el => {
      const key = el.dataset.key;
      const required = el.hasAttribute('data-required');
      const val = (State.wizard.data[key] || '').toString().trim();
      const errEl = el.parentElement.querySelector(`.field-error[data-error="${key}"]`);
      if (required && !val) {
        el.classList.add('error');
        if (errEl) { errEl.textContent = 'This field is required'; errEl.classList.add('visible'); }
        if (!firstError) firstError = el;
      } else if (val) {
        if (!validateFieldLive(key, val, el) && !firstError) firstError = el;
      } else {
        el.classList.remove('error');
        if (errEl) { errEl.textContent = ''; errEl.classList.remove('visible'); }
      }
    });

    // 2) Step-specific: tags, radios, uploads, projects, declaration
    const stepId = WIZARD_STEPS[State.wizard.step].id;
    const extraFirst = markExtraErrors(stepId);
    if (extraFirst && !firstError) firstError = extraFirst;

    if (firstError) {
      try { firstError.focus({ preventScroll: true }); } catch (e) {}
      firstError.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('Please complete all required fields on this step', 'error');
      return false;
    }
  }
  // Vendors autosave in their own browser. Admin changes wait for Save.
  if (Auth.mode === 'vendor') Drafts.save();
  return true;
}

// Validate non-standard field types for a step. Returns first errored element (or null).
function markExtraErrors(stepId) {
  const d = State.wizard.data;
  let first = null;

  const tagErr = (key) => {
    if (!(d[key] || []).length) {
      const c = document.querySelector(`#wizardContent .tag-input-container[data-tagkey="${key}"]`);
      const msg = c && c.parentElement.querySelector(`.extra-error[data-error="${key}"]`);
      if (c) c.classList.add('error');
      if (msg) { msg.textContent = 'Add at least one entry'; msg.classList.add('visible'); }
      if (!first) first = c;
    }
  };
  const radioErr = (key) => {
    if (!d[key]) {
      const g = document.querySelector(`#wizardContent .radio-group[data-radiokey="${key}"]`);
      const msg = g && g.parentElement.querySelector(`.extra-error[data-error="${key}"]`);
      if (g) g.classList.add('error');
      if (msg) { msg.textContent = 'Please select an option'; msg.classList.add('visible'); }
      if (!first) first = g;
    }
  };

  $$('#wizardContent [data-tagkey]').forEach(el => tagErr(el.dataset.tagkey));
  $$('#wizardContent [data-radiokey]').forEach(el => radioErr(el.dataset.radiokey));

  switch (stepId) {
    case 'business': {
      const projects = d.projects || [];
      if (!projects.length) {
        const cont = document.querySelector('#projectsContainer');
        if (cont) cont.classList.add('error');
        toast('Add at least one previous / present project', 'error');
        if (!first) first = cont;
      } else {
        projects.forEach((p, i) => {
          const missing = !p.brand || (!p.link && !isBranding(d)) || !p.status || !p.startDate || !p.description ||
            (p.status === 'Already Worked' && !p.endDate);
          if (missing) {
            const row = document.querySelectorAll('#projectsContainer .project-row')[i];
            if (row) row.classList.add('error');
            if (!first) first = row;
          }
        });
      }
      break;
    }
    case 'documents':
      // Documents are optional — a vendor uploads whatever they have.
      // Nothing here blocks progression to the declaration step.
      break;
    case 'declaration':
      if (!d.declAgree) {
        const dc = document.querySelector('#wizardContent .declaration-check');
        if (dc) dc.classList.add('error');
        if (!first) first = dc;
      }
      break;
  }
  return first;
}


function saveDraft() {
  if (Auth.mode === 'vendor') {
    if (!Drafts.hasContent(State.wizard.data)) toast('Nothing to save yet. Fill in a few details first.', 'info');
    else if (!Drafts.save()) toast('This browser could not save your draft. Please finish and submit without closing this page.', 'error', 7000);
    else toast(`Draft saved in this browser. To continue later, choose Vendor Registration, then ${deptOf(State.wizard.data)}.${Object.keys(State.wizard.data.documents || {}).length ? ' You will need to attach your documents again.' : ''}`, 'success', 7000);
    return;
  }
  if (State.wizard.editingId) { AdminEdit.save(); return; }
  // New vendor typed in by an admin: stored as a draft, then edited like any other vendor
  const d = State.wizard.data;
  if (!(d.companyName || '').trim()) { toast('Enter the company name first', 'error'); return; }
  if (!window.FB) { toast('Still connecting to the server. Try again in a moment.', 'error'); return; }
  d.status = 'draft';
  d.createdAt = d.createdAt || Date.now();
  d.updatedAt = Date.now();
  window.FB.submitVendor(d.id, d, State.wizard.docFiles || {}, {})
    .then(() => {
      DataStore.logActivity('draft', d.companyName, '', deptOf(d));
      toast('Draft saved. You can find it in Vendor Management.', 'success');
      if (State.wizard.data === d) { AdminEdit.discard(); navigate('vendors'); }
    })
    .catch(e => toast('Could not save the draft: ' + (e.code || e.message), 'error', 6000));
}

async function submitVendor() {
  if (!saveCurrentStepData(true)) return;
  if (!State.wizard.data.declAgree) {
    toast('Please confirm the declaration to submit', 'error');
    return;
  }
  if (State.wizard.correction) { Corrections.submit(); return; }
  const d = State.wizard.data;
  d.status = 'submitted';
  d.updatedAt = Date.now();
  if (!d.createdAt) d.createdAt = Date.now();
  const refId = (d.id || '').toUpperCase().replace('V_', 'VND-');

  if (!window.FB) { toast('Still connecting to the server — please wait a moment and try again.', 'error'); return; }

  const isVendor = Auth.mode === 'vendor';
  const btn = document.querySelector('#wizardContent .wizard-nav .btn-primary');
  if (btn) { btn.disabled = true; btn.textContent = 'Submitting…'; }

  if (isVendor) {
    d.panNumber = TaxIndex.clean(d.panNumber);
    if (d.gstNumber) d.gstNumber = TaxIndex.clean(d.gstNumber);
    const taken = await Promise.all(Object.keys(TaxIndex.FIELDS).map(k => TaxIndex.lookup(k, d[k])));
    if (State.wizard.data !== d) return; // left the form while checking
    if (taken.some(Boolean)) {
      const key = Object.keys(TaxIndex.FIELDS)[taken.indexOf(true)];
      State.wizard.step = WIZARD_STEPS.findIndex(s => s.id === 'legal');
      renderWizardSteps();
      renderWizardStep();
      Object.keys(TaxIndex.FIELDS).forEach(k => {
        const el = document.querySelector(`#wizardContent [data-key="${k}"]`);
        if (el) validateFieldLive(k, d[k] || '', el);
      });
      toast(TaxIndex.message(key, deptOf(d)), 'error', 7000);
      return;
    }
  }

  // Write to Firebase (vendor = unauthenticated create; admin = authenticated write)
  const filesToSave = State.wizard.docFiles || {};
  window.FB.submitVendor(d.id, d, filesToSave, isVendor ? { ...TaxIndex.entries(d), ...VendorStatus.entry(d) } : {})
    .then(() => {
      if (isVendor) {
        Drafts.clear(deptOf(d));
        const ref = $('#successRef');
        if (ref) ref.textContent = 'Reference ID: ' + refId;
        State.wizard = { step: 0, maxStep: 0, editingId: null, data: {}, docFiles: {} };
        navigate('vendorSuccess');
      } else {
        toast('Vendor saved successfully! 🎉', 'success', 4000);
        State.wizard = { step: 0, maxStep: 0, editingId: null, data: {}, docFiles: {} };
        navigate('vendors');
      }
    })
    .catch(err => {
      if (btn) { btn.disabled = false; btn.textContent = 'Submit Vendor'; }
      toast('Submission failed: ' + (err.code || err.message) + '. Please try again.', 'error', 6000);
    });
}

function cancelOnboarding() {
  if (Auth.mode !== 'vendor') { AdminEdit.leave(() => navigate('vendors')); return; }
  if (State.wizard.correction) {
    showConfirm({
      icon: '⚠️', title: 'Exit without sending?', message: 'Your changes will be lost. You can open the same link again until it expires.', confirmText: 'Exit',
      onConfirm: () => Auth.logout()
    });
    return;
  }
  showConfirm({
    icon: '⚠️',
    title: 'Exit registration?',
    message: 'What you have filled in stays saved in this browser, so you can continue later. Attached documents are not saved.',
    confirmText: 'Exit',
    onConfirm: () => Auth.logout()
  });
}

function editVendor(id) {
  const v = DataStore.get(id);
  if (!v) return;
  // Admin editing an existing vendor may jump between any step freely
  State.wizard = { step: 0, maxStep: WIZARD_STEPS.length - 1, editingId: id, data: JSON.parse(JSON.stringify(v)), original: JSON.parse(JSON.stringify(v)), docFiles: {} };
  closeVendorProfile();
  navigate('onboarding');
  toast(`Editing ${v.companyName}`, 'info');
}

function addProject() {
  if (!State.wizard.data.projects) State.wizard.data.projects = [];
  if (State.wizard.data.projects.length >= 50) { toast('Up to 50 projects are allowed', 'warning'); return; }
  State.wizard.data.projects.push({ brand: '', link: '', status: 'Already Worked', startDate: '', endDate: '', description: '' });
  renderProjects();
}
function removeProject(idx) {
  State.wizard.data.projects.splice(idx, 1);
  renderProjects();
}
function updateProject(idx, field, value) {
  State.wizard.data.projects[idx][field] = value;
}
function renderProjects() {
  const container = $('#projectsContainer');
  if (!container) return;
  const projects = State.wizard.data.projects || [];
  if (!projects.length) {
    container.innerHTML = `<div class="empty-state small" style="padding:20px"><p>No projects added yet. Click "Add Project" to include past or present work.</p></div>`;
    return;
  }
  container.innerHTML = projects.map((p, i) => `
    <div class="project-row">
      <div class="project-row-header">
        <span class="project-row-num">Project ${i + 1}</span>
        <button class="btn-remove-project" onclick="removeProject(${i})" type="button">✕ Remove</button>
      </div>
      <div class="form-grid form-grid-2">
        <div class="form-group"><label>Brand Name</label><input class="form-input" maxlength="500" value="${esc(p.brand)}" oninput="updateProject(${i},'brand',this.value)" /></div>
        <div class="form-group"><label>Project Link${isBranding(State.wizard.data) ? ' <span class="opt-tag">(optional)</span>' : ''}</label><input class="form-input" maxlength="500" value="${esc(p.link)}" oninput="updateProject(${i},'link',this.value)" placeholder="https://" /></div>
      </div>
      <div class="form-grid form-grid-3" style="margin-top:12px">
        <div class="form-group"><label>Status</label>
          <select class="form-select" onchange="updateProject(${i},'status',this.value)">
            <option ${p.status === 'Already Worked' ? 'selected' : ''}>Already Worked</option>
            <option ${p.status === 'Presently Working' ? 'selected' : ''}>Presently Working</option>
          </select>
        </div>
        <div class="form-group"><label>Start Date</label><input class="form-input" type="date" value="${esc(p.startDate)}" oninput="updateProject(${i},'startDate',this.value)" /></div>
        <div class="form-group"><label>End Date</label><input class="form-input" type="date" value="${esc(p.endDate)}" oninput="updateProject(${i},'endDate',this.value)" /></div>
      </div>
      <div class="form-group full" style="margin-top:12px"><label>Description</label><textarea class="form-textarea" maxlength="5000" oninput="updateProject(${i},'description',this.value)" placeholder="Brief description of the work">${esc(p.description)}</textarea></div>
    </div>`).join('');
}

/* ═══════════════════ VENDOR PROFILE MODAL ═══════════════════ */
function openVendorProfile(id) {
  if (Auth.mode === 'vendor') return; // vendors cannot open any vendor profile
  const v = DataStore.get(id);
  if (!v) return;
  const score = computeScore(v);
  const modal = $('#vendorProfileModal');
  const content = $('#vendorProfileContent');

  content.innerHTML = `
    <div class="profile-banner">
      <div class="profile-avatar-wrap"><div class="profile-avatar">${esc(initials(v.companyName))}</div></div>
    </div>
    <div class="profile-body">
      <div class="profile-top">
        <div>
          <div class="profile-name">${esc(v.companyName || 'Unnamed Vendor')}</div>
          <div class="profile-type">${esc(v.brandName ? v.brandName + ' · ' : '')}${esc(v.businessType || '')} ${v.city ? '· ' + esc(v.city) : ''}</div>
        </div>
        <div class="profile-top-right">
          ${deptBadge(v)}
          <span class="badge ${STATUS_BADGE[v.status]}">${STATUS_LABELS[v.status]}</span>
          ${score.grade ? `<span class="score-badge ${gradeClass(score.grade)}">${score.grade}</span>` : ''}
        </div>
      </div>

      <div class="profile-tabs">
        <button class="profile-tab active" onclick="switchProfileTab(event,'overview')">Overview</button>
        <button class="profile-tab" onclick="switchProfileTab(event,'technical')">${isBranding(v) ? 'Production' : 'Technical'}</button>
        <button class="profile-tab" onclick="switchProfileTab(event,'commercial')">Commercial</button>
        <button class="profile-tab" onclick="switchProfileTab(event,'documents')">Documents</button>
        <button class="profile-tab" onclick="switchProfileTab(event,'projects')">Projects</button>
        <button class="profile-tab" onclick="switchProfileTab(event,'score')">Admin Score</button>
      </div>

      <div class="profile-tab-content active" data-tab="overview">
        ${profileOverview(v)}
      </div>
      <div class="profile-tab-content" data-tab="technical">
        ${profileTechnical(v)}
      </div>
      <div class="profile-tab-content" data-tab="commercial">
        ${profileCommercial(v)}
      </div>
      <div class="profile-tab-content" data-tab="documents">
        ${profileDocuments(v)}
      </div>
      <div class="profile-tab-content" data-tab="projects">
        ${profileProjects(v)}
      </div>
      <div class="profile-tab-content" data-tab="score">
        ${profileScore(v, score)}
      </div>
    </div>

    <div class="admin-action-bar">
      <button class="btn btn-secondary" onclick="editVendor('${v.id}')">✏️ Edit</button>
      ${v.status !== 'approved' ? `<button class="btn btn-primary" onclick="setVendorStatus('${v.id}','approved')">✓ Approve</button>` : ''}
      ${v.status !== 'rejected' ? `<button class="btn btn-danger" onclick="setVendorStatus('${v.id}','rejected')">✕ Reject</button>` : ''}
      ${v.status !== 'pending' ? `<button class="btn btn-ghost" onclick="setVendorStatus('${v.id}','pending')">⏱ Mark Under Review</button>` : ''}
      ${v.status !== 'blacklisted' ? `<button class="btn btn-ghost" onclick="setVendorStatus('${v.id}','blacklisted')">⛔ Blacklist</button>` : ''}
      ${v.status !== 'archived' ? `<button class="btn btn-ghost" onclick="setVendorStatus('${v.id}','archived')">📦 Archive</button>` : ''}
      ${v.status !== 'draft' ? `<button class="btn btn-ghost" onclick="Corrections.allow('${v.id}')">✍️ Allow Corrections</button>` : ''}
      <button class="btn btn-ghost" onclick="duplicateVendor('${v.id}')">⧉ Duplicate</button>
      <button class="btn btn-ghost" onclick="printVendor('${v.id}')">🖨 Print</button>
      <button class="btn btn-ghost text-red" onclick="confirmDeleteVendor('${v.id}')">🗑 Delete</button>
    </div>`;

  modal.classList.add('open');
}
function switchProfileTab(e, tab) {
  document.querySelectorAll('.profile-tab').forEach(t => t.classList.remove('active'));
  e.target.classList.add('active');
  document.querySelectorAll('.profile-tab-content').forEach(c => c.classList.toggle('active', c.dataset.tab === tab));
}
function closeVendorProfile(e) {
  if (e && e.target !== e.currentTarget && !e.target.classList.contains('modal-close')) return;
  $('#vendorProfileModal').classList.remove('open');
}

function infoItem(label, val) {
  return `<div class="info-item"><div class="info-label">${label}</div><div class="info-val">${val ? esc(val) : '—'}</div></div>`;
}
function profileOverview(v) {
  const reason = statusReason(v);
  const history = statusHistory(v);
  const needsReason = REASON_STATUSES.includes(v.status);
  return `${Corrections.box(v)}${needsReason ? `<div class="status-reason"><strong>${STATUS_LABELS[v.status]}:</strong> ${reason ? esc(reason) : 'No reason was recorded.'}</div>` : ''}
  <div class="info-grid">
    ${infoItem('Primary Contact', (v.contactPerson || '—') + (v.designation ? ' · ' + v.designation : '') + (v.mobile ? ' · ' + v.mobile : ''))}
    ${infoItem('Secondary Contact', v.contactPerson2 ? (v.contactPerson2 + (v.designation2 ? ' · ' + v.designation2 : '') + (v.mobile2 ? ' · ' + v.mobile2 : '')) : '—')}
    ${infoItem('Third Contact', v.contactPerson3 ? (v.contactPerson3 + (v.designation3 ? ' · ' + v.designation3 : '') + (v.mobile3 ? ' · ' + v.mobile3 : '')) : '—')}
    ${infoItem('Email', v.email)}
    ${infoItem('Website', v.website)}
    ${infoItem('City', v.city)}
    ${infoItem('Year Established', v.yearEstablished)}
    ${infoItem('Years of Experience', v.yearsExperience)}
    ${infoItem('Team Size', v.teamSize)}
    ${infoItem('GST Number', v.gstNumber)}
    ${infoItem('PAN Number', v.panNumber)}
    ${infoItem('Registered On', v.createdAt ? fmtDate(v.createdAt) : '')}
  </div>
  <div style="margin-top:16px">
    ${infoItem('Office Address', v.officeAddress)}
  </div>
  <div class="info-grid" style="margin-top:14px">
    ${infoItem('Major Clients', v.majorClients)}
    ${infoItem('Instagram', v.instagram)}
    ${infoItem('YouTube', v.youtube)}
  </div>
  ${history.length ? `<div class="status-history">
    <div class="info-label">Status History</div>
    ${history.map(h => `<div class="status-history-row">
      <span class="badge ${STATUS_BADGE[h.status]}">${STATUS_LABELS[h.status]}</span>
      <div><div>${esc(new Date(h.at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }))} · ${esc(h.by)}</div>${h.reason ? `<div class="text-muted">${esc(h.reason)}</div>` : ''}</div>
    </div>`).join('')}
  </div>` : ''}`;
}
function profileTechnical(v) {
  const tagList = arr => (arr && arr.length) ? arr.map(t => `<span class="tag">${esc(t)}</span>`).join(' ') : '<span class="text-muted">—</span>';
  if (isBranding(v)) {
    const all = brandingFieldList();
    return `<div style="display:flex;flex-direction:column;gap:16px">
      ${all.filter(f => f[2] === 'tags').map(([k, label]) => `<div><div class="info-label">${label}</div><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">${tagList(v[k])}</div></div>`).join('')}
    </div>
    <div class="info-grid" style="margin-top:16px">
      ${all.filter(f => f[2] !== 'tags').map(([k, label]) => infoItem(label, v[k])).join('')}
    </div>`;
  }
  return `<div style="display:flex;flex-direction:column;gap:16px">
    <div><div class="info-label">Primary Cameras</div><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">${tagList(v.primaryCamera)}</div></div>
    <div><div class="info-label">Lens Kit</div><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">${tagList(v.lens)}</div></div>
    <div><div class="info-label">Lighting</div><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">${tagList(v.lighting)}</div></div>
    <div><div class="info-label">Audio</div><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">${tagList(v.audio)}</div></div>
    <div><div class="info-label">Editing Software</div><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">${tagList(v.editingSoftware)}</div></div>
    <div><div class="info-label">AI Tools</div><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px">${tagList(v.aiTools)}</div></div>
  </div>
  <div class="info-grid" style="margin-top:16px">
    ${infoItem('Drone', v.droneModel)}
    ${infoItem('Gimbal', v.gimbal)}
    ${infoItem('Resolution', v.recordingResolution)}
    ${infoItem('Frame Rates', v.frameRates)}
    ${infoItem('RAW Footage', v.rawFootage)}
    ${infoItem('Editable Files', v.editableFiles)}
    ${infoItem('Turnaround', v.turnaroundTime)}
    ${infoItem('Weekend Availability', v.weekendAvailability)}
    ${infoItem('Urgent Delivery', v.urgentDelivery)}
  </div>`;
}
function profileCommercial(v) {
  return `<div class="pricing-cards">
    <div class="pricing-card"><div class="pricing-card-label">${isBranding(v) ? 'Typical Cost per Store' : 'Production Cost'}</div><div style="font-size:22px;font-weight:800;margin:8px 0">${fmtCurrency(v.productionCost)}</div><div class="pricing-card-suffix">incl. GST</div></div>
    <div class="pricing-card"><div class="pricing-card-label">${isBranding(v) ? 'Transport & Installation' : 'Travel Charges'}</div><div style="font-size:22px;font-weight:800;margin:8px 0">${fmtCurrency(v.travelCharges)}</div><div class="pricing-card-suffix">${isBranding(v) ? 'per store' : 'per project'}</div></div>
  </div>
  <div class="info-grid" style="margin-top:16px">
    ${isBranding(v) ? infoItem('Rates per sq ft', v.rateDetails) : ''}
    ${infoItem('Payment Terms', v.paymentTerms)}
    ${infoItem('Rate Card', v.rateCard)}
    ${infoItem('GST Included', v.gstIncluded)}
    ${infoItem('Currency', v.currency)}
  </div>
  <h3 style="margin:20px 0 12px;font-size:15px">Bank Details</h3>
  <div class="info-grid">
    ${infoItem('Account Holder', v.accountHolder)}
    ${infoItem('Bank Name', v.bankName)}
    ${infoItem('Account Number', v.accountNumber ? maskAccount(v.accountNumber) : '')}
    ${infoItem('IFSC', v.ifsc)}
  </div>`;
}
function profileDocuments(v) {
  const docs = v.documents || {};
  return `<div class="doc-checklist">
    ${docsFor(v).map(doc => {
      const up = docs[doc.id];
      return `<div class="doc-item ${up ? 'uploaded' : ''}">
        <div class="doc-item-icon ${doc.type === 'img' ? 'img' : 'pdf'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>
        <div><div class="doc-item-name">${doc.name}</div><div class="doc-item-status">${up ? esc(up.name) + ' · ' + esc(up.size) : 'Not submitted'}</div></div>
        <div class="doc-item-actions">
          ${doc.required ? '<span class="doc-recommended">Recommended</span>' : '<span class="doc-optional">Optional</span>'}
          ${up ? `<button class="doc-upload-btn" onclick="viewVendorDoc('${v.id}','${doc.id}',${jsArg(up.name)})">View / Download</button><span class="doc-success-check">✓</span>` : ''}
        </div>
      </div>`;
    }).join('')}
  </div>`;
}
function profileProjects(v) {
  const projects = v.projects || [];
  if (!projects.length) return `<div class="empty-state small" style="padding:30px"><p>No projects recorded for this vendor.</p></div>`;
  return projects.map((p, i) => `
    <div class="project-row" style="cursor:default">
      <div class="project-row-header">
        <span class="project-row-num">${esc(p.brand || 'Project ' + (i + 1))}</span>
        <span class="badge ${p.status === 'Presently Working' ? 'badge-submitted' : 'badge-approved'}">${esc(p.status)}</span>
      </div>
      ${p.link ? (safeUrl(p.link) ? `<a href="${esc(safeUrl(p.link))}" target="_blank" rel="noopener noreferrer" class="text-primary" style="font-size:13px">${esc(p.link)}</a>` : `<span style="font-size:13px">${esc(p.link)}</span>`) : ''}
      ${p.description ? `<p style="font-size:13px;color:var(--text2);margin-top:8px">${esc(p.description)}</p>` : ''}
      ${(p.startDate || p.endDate) ? `<div class="info-label" style="margin-top:8px">${esc(p.startDate)} → ${esc(p.endDate || 'Present')}</div>` : ''}
    </div>`).join('');
}
function profileScore(v, score) {
  if (!score.total) return `<div class="empty-state small" style="padding:30px"><p>Score is calculated once the vendor is submitted for review.</p></div>`;
  const maxes = { 'Years of Experience': 12, 'Equipment Quality': 12, 'Creative Capability': 10, 'Client Portfolio': 10, 'Document Completion': 15, 'Communication': 8, 'Delivery Speed': 8, 'AI Adoption': 8, 'Portfolio Quality': 8, 'Commercial Fit': 9,
    'Production Capability': 12, 'Services & Materials': 10, 'Installation & Coverage': 8, 'Quality & Support': 8 };
  return `<div class="score-panel">
    <div class="score-panel-header">
      <div>
        <div class="score-panel-title">Overall Vendor Score · Admin Only</div>
        <div style="display:flex;align-items:baseline;gap:12px;margin-top:8px">
          <span class="score-big">${score.total}</span>
          <span style="opacity:0.5">/ 100</span>
          <span class="score-grade">${score.grade}</span>
        </div>
      </div>
      <div style="text-align:right">
        <div class="score-panel-title">Risk Level</div>
        <div style="font-size:18px;font-weight:800;margin-top:6px">${score.risk}</div>
      </div>
    </div>
    <div class="score-bars">
      ${score.breakdown.map(([label, val]) => {
        const max = maxes[label] || 10;
        const pct = Math.min(100, Math.round(val / max * 100));
        return `<div class="score-bar-item">
          <div class="score-bar-label">${label}</div>
          <div class="score-bar-track"><div class="score-bar-fill" style="width:${pct}%"></div></div>
          <div class="score-bar-val">${Math.round(val)}</div>
        </div>`;
      }).join('')}
    </div>
  </div>
  <div class="form-hint">This score is computed automatically from submitted data and is visible to administrators only. Vendors never see their score.</div>`;
}

/* ═══════════════════ ADMIN ACTIONS ═══════════════════ */
// Statuses that need a written reason
const REASON_STATUSES = ['rejected', 'blacklisted'];
// Status changes, newest first
const statusHistory = v => Object.values(v.statusLog || {}).sort((a, b) => b.at - a.at);
// Why the vendor has its current status ('' if it was changed without a reason)
function statusReason(v) {
  const last = statusHistory(v)[0];
  return last && last.status === v.status ? last.reason || '' : '';
}

function setVendorStatus(id, status) {
  const v = DataStore.get(id);
  if (!v) return;
  if (!REASON_STATUSES.includes(status)) { applyVendorStatus(id, status, ''); return; }
  const reject = status === 'rejected';
  showConfirm({
    icon: reject ? '✕' : '⛔',
    title: `${reject ? 'Reject' : 'Blacklist'} ${v.companyName}?`,
    message: 'Only admins can see this reason. The vendor will only see "Not approved".',
    reason: true,
    confirmText: reject ? 'Reject Vendor' : 'Blacklist Vendor',
    onConfirm: (checked, reason) => applyVendorStatus(id, status, reason)
  });
}

async function applyVendorStatus(id, status, reason) {
  const v = DataStore.get(id);
  if (!v) { toast('This vendor no longer exists', 'error'); return; }
  if (!window.FB) { toast('Still connecting to the server. Try again in a moment.', 'error'); return; }
  const user = window.FB.currentUser();
  const at = Date.now();
  const entry = { status, by: (user && user.email) || 'Admin', at };
  if (reason) entry.reason = reason;
  const key = 'l_' + uid().slice(2);
  try {
    // Status and its history entry are saved together
    await window.FB.updateVendor(id, { status, updatedAt: at, ['statusLog/' + key]: entry }, {});
  } catch (e) {
    toast('Status was not changed: ' + (e.code || e.message), 'error', 6000);
    return;
  }
  const now = DataStore.get(id);
  if (!now) return;
  now.status = status;
  now.updatedAt = at;
  now.statusLog = { ...now.statusLog, [key]: entry };
  TaxIndex.sync(); // vendors see the new status straight away
  const verb = ACTIVITY[status][0];
  DataStore.logActivity(status, now.companyName, '', deptOf(now));
  toast(`${now.companyName} ${verb}`, REASON_STATUSES.includes(status) ? 'warning' : 'success');
  updateSidebarBadges();
  if ($('#vendorProfileModal').classList.contains('open')) openVendorProfile(id); // refresh
  if (State.currentPage === 'vendors') renderVendors();
  if (State.currentPage === 'dashboard') renderDashboard();
}
async function duplicateVendor(id) {
  const v = DataStore.get(id);
  if (!v) return;
  const copy = JSON.parse(JSON.stringify(v));
  copy.id = uid();
  copy.companyName = (v.companyName || 'Vendor') + ' (Copy)';
  copy.status = 'draft';
  delete copy.createdAt;
  delete copy.statusLog; // the history belongs to the original
  if (!await DataStore.save(copy)) return;
  DataStore.logActivity('duplicated', v.companyName, '', deptOf(v));
  toast('Vendor duplicated', 'success');
  closeVendorProfile();
  navigate('vendors');
}
function printVendor(id) {
  const v = DataStore.get(id);
  if (!v) return;
  const score = computeScore(v);
  const w = window.open('', '_blank');
  const row = (l, val) => `<tr><td style="padding:6px 12px;color:#666;width:220px">${l}</td><td style="padding:6px 12px;font-weight:600">${esc(val || '—')}</td></tr>`;
  w.document.write(`<html><head><title>${esc(v.companyName)} — Vendor Profile</title>
    <style>body{font-family:Inter,Arial,sans-serif;padding:40px;color:#0f172a}h1{color:#1e3a8a}h2{color:#2563eb;border-bottom:2px solid #e5e7eb;padding-bottom:6px;margin-top:24px}table{width:100%;border-collapse:collapse}td{border-bottom:1px solid #f1f5f9;font-size:13px}</style>
    </head><body>
    <h1>${esc(v.companyName)}</h1>
    <p style="color:#666">${esc(v.brandName || '')} · ${esc(v.businessType || '')} · Status: ${STATUS_LABELS[v.status]}${score.grade ? ' · Score: ' + score.total + '/100 (' + score.grade + ')' : ''}</p>
    <h2>Contact</h2><table>${row('Contact Person', v.contactPerson)}${row('Mobile', v.mobile)}${row('Email', v.email)}${row('Website', v.website)}${row('Address', v.officeAddress)}</table>
    <h2>Business</h2><table>${row('Years of Experience', v.yearsExperience)}${row('Team Size', v.teamSize)}${row('Major Clients', v.majorClients)}</table>
    <h2>Commercial</h2><table>${row(isBranding(v) ? 'Typical Cost per Store' : 'Production Cost', fmtCurrency(v.productionCost))}${row(isBranding(v) ? 'Transport & Installation' : 'Travel Charges', fmtCurrency(v.travelCharges))}${isBranding(v) ? row('Rates per sq ft', v.rateDetails) : ''}${row('Payment Terms', v.paymentTerms)}</table>
    <h2>Legal</h2><table>${row('GST', v.gstNumber)}${row('PAN', v.panNumber)}</table>
    <h2>Bank</h2><table>${row('Account Holder', v.accountHolder)}${row('Bank', v.bankName)}${row('Account No.', v.accountNumber)}${row('IFSC', v.ifsc)}</table>
    </body></html>`);
  w.document.close();
  setTimeout(() => w.print(), 400);
}

/* ═══════════════════ CONFIRM DIALOG ═══════════════════ */
let confirmCallback = null;
// typeText: word the admin must type first. checkbox: optional choice. reason: ask for a
// written reason. onConfirm receives (checkbox ticked, reason text).
function showConfirm({ icon = '⚠️', title, message, confirmText = 'Confirm', onConfirm, typeText = '', checkbox = '', reason = false,
  reasonLabel = 'Reason (required)', reasonHint = "e.g. Documents don't match, prices too high" }) {
  $('#confirmTypeWrap').style.display = typeText ? 'flex' : 'none';
  $('#confirmTypeWord').textContent = typeText;
  const input = $('#confirmTypeInput');
  input.value = '';
  const why = $('#confirmReason');
  $('#confirmReasonWrap').style.display = reason ? 'flex' : 'none';
  why.value = '';
  why.placeholder = reasonHint;
  $('label[for="confirmReason"]').textContent = reasonLabel;
  const check = () => {
    $('#confirmBtn').disabled = (!!typeText && input.value.trim().toLowerCase() !== typeText.toLowerCase()) ||
      (reason && why.value.trim().length < 3);
  };
  input.oninput = check;
  why.oninput = check;
  check();
  $('#confirmCheckWrap').style.display = checkbox ? 'flex' : 'none';
  $('#confirmCheckText').textContent = checkbox;
  $('#confirmCheck').checked = false;
  $('#confirmIcon').textContent = icon;
  $('#confirmTitle').textContent = title;
  $('#confirmMessage').textContent = message;
  $('#confirmBtn').textContent = confirmText;
  confirmCallback = onConfirm;
  $('#confirmModal').classList.add('open');
  if (reason) setTimeout(() => why.focus(), 100);
}
function closeConfirm(e) {
  if (e && e.target !== e.currentTarget) return;
  $('#confirmModal').classList.remove('open');
  confirmCallback = null;
}
function executeConfirm() {
  if ($('#confirmBtn').disabled) return;
  const run = confirmCallback;
  confirmCallback = null;
  $('#confirmModal').classList.remove('open');
  if (run) run($('#confirmCheck').checked, $('#confirmReason').value.trim());
}
function confirmDeleteVendor(id) {
  const v = DataStore.get(id);
  if (!v) return;
  showConfirm({
    icon: '🗑️',
    title: `Delete ${v.companyName}?`,
    message: 'This will permanently remove the vendor and all associated data. It can only be brought back from a backup made earlier (Settings → Download full backup).',
    confirmText: 'Delete Vendor',
    onConfirm: async () => {
      if (!await DataStore.remove(id)) return;
      DataStore.logActivity('deleted', v.companyName, '', deptOf(v));
      toast('Vendor deleted', 'info');
      closeVendorProfile();
      if (State.currentPage === 'vendors') renderVendors();
      if (State.currentPage === 'dashboard') renderDashboard();
    }
  });
}
function confirmClearData() {
  const dept = State.adminDept || '';
  const count = DataStore.getAll().length;
  if (!count) { toast(`There are no ${dept} vendors to clear`, 'info'); return; }
  showConfirm({
    icon: '⚠️',
    title: `Delete all ${dept} vendors (${count})?`,
    message: 'A full backup is downloaded first. Then every vendor and document in this department is deleted. Other departments are not affected.',
    typeText: dept,
    confirmText: 'Back up and delete',
    onConfirm: async () => {
      const saved = await Backup.download();
      if (!saved) { toast('Nothing was deleted, because the backup did not finish.', 'warning', 7000); return; }
      if (State.adminDept !== dept) return; // switched department meanwhile
      const { deleted, failed } = await DataStore.clearAll(saved);
      if (deleted) DataStore.logActivity('cleared', '', `${deleted} vendors`, dept);
      if (failed) toast(`Deleted ${deleted}. Could not delete ${failed}, please try again.`, 'error', 7000);
      else toast(`All ${dept} vendors deleted. Keep the backup file to restore them.`, 'info', 7000);
      navigate('dashboard');
    }
  });
}

/* ═══════════════════ DOCUMENTS PAGE ═══════════════════ */
function renderDocuments() {
  if (Auth.mode === 'vendor') return;
  const vendors = DataStore.getAll().filter(v => v.documents && Object.keys(v.documents).length);
  const container = $('#documentsList');
  if (!vendors.length) {
    container.innerHTML = `<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg><h3>No documents yet</h3><p>Documents uploaded during vendor onboarding will appear here.</p></div>`;
    return;
  }
  container.innerHTML = vendors.map(v => {
    const docs = v.documents || {};
    return `<div class="doc-vendor-section glass-card">
      <div class="doc-vendor-name">${esc(v.companyName)} <span class="text-muted" style="font-size:13px;font-weight:400">· ${docCompletionPct(v)}% complete</span></div>
      <div class="doc-grid">
        ${Object.entries(docs).map(([docId, file]) => {
          const meta = DOC_CHECKLIST.find(d => d.id === docId);
          return `<div class="doc-card" onclick="viewVendorDoc('${v.id}','${esc(docId)}',${jsArg(file.name)})">
            <div class="doc-card-icon">${meta && meta.type === 'img' ? '🖼️' : '📄'}</div>
            <div class="doc-card-name">${meta ? meta.name : esc(docId)}</div>
            <div class="doc-card-meta">${esc(file.size)}</div>
          </div>`;
        }).join('')}
      </div>
    </div>`;
  }).join('');
}

/* ═══════════════════ EXPORT / IMPORT ═══════════════════ */
function exportVendorList() {
  const vendors = DataStore.getAll();
  if (!vendors.length) { toast('No vendors to export', 'warning'); return; }

  // Helpers to flatten arrays / nested data into single CSV cells
  const arr = a => Array.isArray(a) ? a.join('; ') : (a || '');
  const docsList = v => DOC_CHECKLIST.filter(d => (v.documents || {})[d.id])
    .map(d => `${d.name} (${(v.documents[d.id].name) || 'file'})`).join('; ');
  const projList = v => (v.projects || []).map((p, i) =>
    `${p.brand || 'Project ' + (i + 1)} — ${p.link || ''} [${p.status || ''}] ${p.startDate || ''}${p.endDate ? ' to ' + p.endDate : ''}${p.description ? ': ' + p.description : ''}`
  ).join('  ||  ');

  // Every field a vendor fills, in a sensible order, with readable headers
  let cols = [
    ['Department', v => deptOf(v)],
    ['Company/Firm Name', v => v.companyName],
    ['Brand Name', v => v.brandName],
    ['Type of Business', v => v.businessType],
    ['Year of Establishment', v => v.yearEstablished],
    ['Nature of Services', v => v.natureOfServices],
    ['Primary Contact', v => v.contactPerson],
    ['Primary Designation', v => v.designation],
    ['Primary Mobile', v => v.mobile],
    ['Secondary Contact', v => v.contactPerson2],
    ['Secondary Designation', v => v.designation2],
    ['Secondary Mobile', v => v.mobile2],
    ['Third Contact', v => v.contactPerson3],
    ['Third Designation', v => v.designation3],
    ['Third Mobile', v => v.mobile3],
    ['Email', v => v.email],
    ['Website', v => v.website],
    ['City', v => v.city],
    ['Office Address', v => v.officeAddress],
    ['Instagram', v => v.instagram],
    ['YouTube', v => v.youtube],
    ['Years of Experience', v => v.yearsExperience],
    ['Team Size', v => v.teamSize],
    ['Major Clients', v => v.majorClients],
    ['Portfolio Link', v => v.portfolioLink],
    ['Previous/Present Work', v => projList(v)],
    ['Primary Camera(s)', v => arr(v.primaryCamera)],
    ['Backup Camera(s)', v => arr(v.backupCamera)],
    ['Drone Model', v => v.droneModel],
    ['Gimbal', v => v.gimbal],
    ['Lighting', v => arr(v.lighting)],
    ['Audio', v => arr(v.audio)],
    ['Lens Kit', v => arr(v.lens)],
    ['Recording Resolution', v => v.recordingResolution],
    ['Frame Rates', v => v.frameRates],
    ['Editing Software', v => arr(v.editingSoftware)],
    ['AI Tools', v => arr(v.aiTools)],
    ['Motion Graphics', v => arr(v.motionGraphics)],
    ['Colour Grading', v => arr(v.colourGrading)],
    ['RAW Footage', v => v.rawFootage],
    ['Editable Files', v => v.editableFiles],
    ['Delivery Formats', v => v.deliveryFormats],
    ['Turnaround Time', v => v.turnaroundTime],
    ['Editing Style', v => v.editingStyle],
    ['Urgent Delivery', v => v.urgentDelivery],
    ['Weekend Availability', v => v.weekendAvailability],
    ['Tight Deadline', v => v.tightDeadline],
    ['Communication Platform', v => v.communicationPlatform],
    ['Feedback Method', v => v.feedbackMethod],
    ['Response Time', v => v.responseTime],
    ['File Sharing Platform', v => v.fileSharingPlatform],
    ['Content Specialization', v => v.contentSpecialization],
    ['Unique Strengths', v => v.uniqueStrengths],
    ['Best Video Links', v => v.bestVideos],
    ['Production Cost', v => v.productionCost],
    ['Travel Charges', v => v.travelCharges],
    ['GST Included', v => v.gstIncluded],
    ['Rate Card', v => v.rateCard],
    ['Payment Terms', v => v.paymentTerms],
    ['Currency', v => v.currency],
    ['Account Holder', v => v.accountHolder],
    ['Bank Name', v => v.bankName],
    ['Account Number', v => v.accountNumber],
    ['IFSC', v => v.ifsc],
    ['GST Number', v => v.gstNumber],
    ['PAN Number', v => v.panNumber],
    ['Documents Provided', v => docsList(v)],
    ['Declaration Name', v => v.vendorName],
    ['Authorized Signatory', v => v.authorizedSignatory],
    ['Declaration Date', v => v.declarationDate],
    ['Status', v => STATUS_LABELS[v.status] || v.status],
    ['Status Reason', v => statusReason(v)],
    ['Admin Score', v => { const s = computeScore(v); return s.total ? `${s.total}/100 (${s.grade})` : ''; }],
    ['Registered On', v => v.createdAt ? fmtDate(v.createdAt) : ''],
    ['Last Updated', v => v.updatedAt ? fmtDate(v.updatedAt) : '']
  ];

  // Branding exports swap the camera/editing columns for the Branding questions
  if (State.adminDept === 'Branding') {
    const from = cols.findIndex(c => c[0] === 'Primary Camera(s)');
    const to = cols.findIndex(c => c[0] === 'Production Cost');
    cols = [
      ...cols.slice(0, from),
      ...brandingFieldList().map(([k, label]) => [label, v => arr(v[k])]),
      ['Rates per sq ft', v => v.rateDetails],
      ...cols.slice(to).map(c => c[0] === 'Production Cost' ? ['Typical Cost per Store', c[1]] : c[0] === 'Travel Charges' ? ['Transport & Installation', c[1]] : c)
    ];
  }

  // A leading apostrophe stops Excel running vendor text as a formula (+91… numbers are left alone)
  const cell = val => {
    let s = (val === undefined || val === null) ? '' : String(val);
    if (/^\s*[=@]/.test(s) || /^\s*[+-](?![\d\s-]*$)/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = cols.map(c => cell(c[0])).join(',');
  const rows = vendors.map(v => cols.map(c => cell(c[1](v))).join(','));
  // BOM + CRLF so Excel opens UTF-8 (₹, names) and rows correctly
  const csv = '﻿' + [header, ...rows].join('\r\n');
  downloadFile(csv, `vendors_${(State.adminDept || 'all').toLowerCase()}_export.csv`, 'text/csv;charset=utf-8;');
  DataStore.logActivity('exported', '', `CSV, ${vendors.length} vendors`);
  toast(`Exported ${vendors.length} vendors — all fields`, 'success');
}
// Full vendor report as a print-ready page → "Save as PDF" in the print dialog
function exportVendorsPDF() {
  const vendors = DataStore.getAll();
  if (!vendors.length) { toast('No vendors to export', 'warning'); return; }

  const arr = a => (Array.isArray(a) && a.length) ? a.map(esc).join(', ') : '—';
  const val = x => (x === undefined || x === null || x === '') ? '—' : esc(x);
  const row = (label, value) => `<tr><td class="lbl">${label}</td><td>${value}</td></tr>`;
  const projList = v => (v.projects || []).length
    ? v.projects.map((p, i) => `<div class="proj"><b>${esc(p.brand || 'Project ' + (i + 1))}</b> — ${p.link ? esc(p.link) : ''} [${esc(p.status || '')}] ${esc(p.startDate || '')}${p.endDate ? ' to ' + esc(p.endDate) : ''}${p.description ? '<br>' + esc(p.description) : ''}</div>`).join('')
    : '—';
  const docList = v => {
    const ds = DOC_CHECKLIST.filter(d => (v.documents || {})[d.id]);
    return ds.length ? ds.map(d => `${d.name} (${esc((v.documents[d.id].name) || 'file')})`).join('<br>') : '—';
  };
  const section = (title, rows) => `<h3>${title}</h3><table class="detail">${rows}</table>`;

  const vendorHtml = v => {
    const s = computeScore(v);
    return `<div class="vendor">
      <div class="vhead">
        <div class="vname">${val(v.companyName)}</div>
        <div class="vmeta">${deptOf(v)} &middot; ${val(v.brandName)} &middot; ${val(v.businessType)} &middot; ${STATUS_LABELS[v.status] || esc(v.status)}${s.total ? ' &middot; Score ' + s.total + '/100 (' + s.grade + ')' : ''}</div>
      </div>
      ${section('Company', row('Company/Firm', val(v.companyName)) + row('Brand', val(v.brandName)) + row('Type', val(v.businessType)) + row('Established', val(v.yearEstablished)) + row('Services', val(v.natureOfServices)))}
      ${section('Contacts', row('Primary', val(v.contactPerson) + (v.designation ? ', ' + esc(v.designation) : '') + (v.mobile ? ' — ' + esc(v.mobile) : '')) + row('Secondary', val(v.contactPerson2) + (v.designation2 ? ', ' + esc(v.designation2) : '') + (v.mobile2 ? ' — ' + esc(v.mobile2) : '')) + row('Third', val(v.contactPerson3) + (v.designation3 ? ', ' + esc(v.designation3) : '') + (v.mobile3 ? ' — ' + esc(v.mobile3) : '')) + row('Email', val(v.email)) + row('Website', val(v.website)) + row('City', val(v.city)) + row('Address', val(v.officeAddress)) + row('Instagram', val(v.instagram)) + row('YouTube', val(v.youtube)))}
      ${section('Business &amp; Work', row('Experience', val(v.yearsExperience) + (v.yearsExperience ? ' yrs' : '')) + row('Team Size', val(v.teamSize)) + row('Major Clients', val(v.majorClients)) + row('Portfolio', val(v.portfolioLink)) + row('Projects', projList(v)))}
      ${isBranding(v) ? Object.keys(BRANDING_FIELDS).map(id => section(esc(BRANDING_STEPS[id].heading), BRANDING_FIELDS[id].flatMap(([, f]) => f).map(([k, label, type]) => row(esc(label), type === 'tags' ? arr(v[k]) : val(v[k]))).join(''))).join('') : ''}
      ${isBranding(v) ? '' : section('Technical', row('Primary Camera', arr(v.primaryCamera)) + row('Backup Camera', arr(v.backupCamera)) + row('Lens', arr(v.lens)) + row('Lighting', arr(v.lighting)) + row('Audio', arr(v.audio)) + row('Drone', val(v.droneModel)) + row('Gimbal', val(v.gimbal)) + row('Resolution', val(v.recordingResolution)) + row('Frame Rates', val(v.frameRates)) + row('Editing Software', arr(v.editingSoftware)) + row('AI Tools', arr(v.aiTools)) + row('Motion Graphics', arr(v.motionGraphics)) + row('Colour Grading', arr(v.colourGrading)) + row('RAW Footage', val(v.rawFootage)) + row('Editable Files', val(v.editableFiles)) + row('Delivery Formats', val(v.deliveryFormats)) + row('Turnaround', val(v.turnaroundTime)))}
      ${isBranding(v) ? '' : section('Creative', row('Editing Style', val(v.editingStyle)) + row('Urgent Delivery', val(v.urgentDelivery)) + row('Weekend Availability', val(v.weekendAvailability)) + row('Tight Deadline', val(v.tightDeadline)) + row('Communication', val(v.communicationPlatform)) + row('Feedback', val(v.feedbackMethod)) + row('Response Time', val(v.responseTime)) + row('File Sharing', val(v.fileSharingPlatform)) + row('Specialization', val(v.contentSpecialization)) + row('Strengths', val(v.uniqueStrengths)) + row('Best Videos', val(v.bestVideos)))}
      ${section('Commercial', row(isBranding(v) ? 'Typical Cost per Store' : 'Production Cost', val(v.productionCost)) + row(isBranding(v) ? 'Transport &amp; Installation' : 'Travel Charges', val(v.travelCharges)) + (isBranding(v) ? row('Rates per sq ft', val(v.rateDetails)) : '') + row('GST Included', val(v.gstIncluded)) + row('Rate Card', val(v.rateCard)) + row('Payment Terms', val(v.paymentTerms)) + row('Currency', val(v.currency)))}
      ${section('Bank', row('Account Holder', val(v.accountHolder)) + row('Bank', val(v.bankName)) + row('Account No.', val(v.accountNumber)) + row('IFSC', val(v.ifsc)))}
      ${section('Legal', row('GST', val(v.gstNumber)) + row('PAN', val(v.panNumber)))}
      ${section('Documents Attached', row('Files', docList(v)))}
      ${section('Record', row('Declaration Name', val(v.vendorName)) + row('Signatory', val(v.authorizedSignatory)) + row('Date', val(v.declarationDate)) + row('Registered', v.createdAt ? fmtDate(v.createdAt) : '—') + row('Updated', v.updatedAt ? fmtDate(v.updatedAt) : '—'))}
    </div>`;
  };

  const w = window.open('', '_blank');
  if (!w) { toast('Please allow pop-ups for this site, then try again', 'error', 6000); return; }
  w.document.write(`<html><head><title>Vendor Report</title><meta charset="utf-8"><style>
    *{box-sizing:border-box} body{font-family:Arial,Helvetica,sans-serif;color:#0f172a;margin:0;padding:28px}
    .rhead{border-bottom:3px solid #2563eb;padding-bottom:12px;margin-bottom:20px}
    .rhead h1{color:#1e3a8a;margin:0 0 4px;font-size:22px}
    .rhead p{margin:0;color:#666;font-size:12px}
    .vendor{page-break-after:always}
    .vendor:last-child{page-break-after:auto}
    .vhead{background:#1e3a8a;color:#fff;padding:12px 16px;border-radius:8px;margin-bottom:10px}
    .vname{font-size:18px;font-weight:800}
    .vmeta{font-size:12px;opacity:.9;margin-top:2px}
    h3{color:#2563eb;font-size:13px;margin:14px 0 4px;border-bottom:1px solid #e5e7eb;padding-bottom:3px}
    table.detail{width:100%;border-collapse:collapse;font-size:12px}
    table.detail td{padding:4px 8px;border-bottom:1px solid #f1f5f9;vertical-align:top}
    td.lbl{color:#666;width:160px;font-weight:600}
    .proj{margin-bottom:6px}
    @media print{ body{padding:0} }
  </style></head><body>
    <div class="rhead"><h1>Vivo Vendor Onboarding &mdash; ${esc(State.adminDept || 'All')} Vendor Report</h1>
    <p>Fangs Technology Pvt Ltd &middot; Generated ${esc(new Date().toLocaleString('en-IN'))} &middot; ${vendors.length} vendor(s)</p></div>
    ${vendors.map(vendorHtml).join('')}
  </body></html>`);
  w.document.close();
  setTimeout(() => w.print(), 500);
  DataStore.logActivity('exported', '', `PDF, ${vendors.length} vendors`);
  toast('Opening report — choose "Save as PDF" in the print dialog', 'info', 5000);
}

function exportAnalytics() {
  const vendors = DataStore.getAll();
  const report = {
    generated: new Date().toISOString(),
    department: State.adminDept || 'All',
    totalVendors: vendors.length,
    approved: vendors.filter(v => v.status === 'approved').length,
    pending: vendors.filter(v => ['pending', 'submitted'].includes(v.status)).length,
    rejected: vendors.filter(v => v.status === 'rejected').length,
    avgScore: (() => { const s = vendors.map(v => computeScore(v).total).filter(Boolean); return s.length ? Math.round(s.reduce((a, b) => a + b) / s.length) : 0; })(),
    vendors: vendors.map(v => ({ name: v.companyName, status: v.status, score: computeScore(v).total, grade: computeScore(v).grade }))
  };
  downloadFile(JSON.stringify(report, null, 2), 'analytics_report.json', 'application/json');
  toast('Analytics report exported', 'success');
}
function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000); // large backups need time to save
}

/* ═══════════════════ BACKUP & RESTORE ═══════════════════
   One JSON file with every vendor in BOTH departments and all their
   documents. Restoring only adds what is missing, unless the admin ticks
   the box to replace existing vendors as well. */
const Backup = {
  LAST_KEY: 'vendoriq_last_backup',
  REMIND_AFTER: 7 * 86400000,
  busy: false,

  last() {
    try { return parseInt(localStorage.getItem(this.LAST_KEY)) || 0; } catch (e) { return 0; }
  },
  progress(text) {
    const el = $('#backupStatus');
    if (el) el.textContent = text;
  },
  renderStatus() {
    const last = this.last();
    if (!this.busy) this.progress(last
      ? `Last backup from this browser: ${new Date(last).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}`
      : 'No backup has been downloaded from this browser yet.');
    const due = Auth.mode === 'admin' && DataStore.cache.length > 0 && Date.now() - last > this.REMIND_AFTER;
    const banner = $('#backupBanner');
    if (banner) banner.style.display = due ? 'flex' : 'none';
    const text = $('#backupBannerText');
    if (text) text.textContent = last ? `Your last vendor backup from this browser was ${timeAgo(last)}.` : 'You have not downloaded a vendor backup from this browser yet.';
  },

  // Returns the ids in the file, or false unless every vendor and document was read
  async download() {
    if (this.busy) return false;
    if (!window.FB || !DataStore._subscribed || !DataStore.cache.length) { toast('No vendors loaded yet. Try again in a moment.', 'warning'); return false; }
    this.busy = true;
    try {
      const vendors = JSON.parse(JSON.stringify(DataStore.cache));
      const vendorDocs = {};
      let done = 0, files = 0, missing = 0;
      const queue = vendors.slice();
      const worker = async () => {
        for (let v = queue.shift(); v; v = queue.shift()) {
          const docs = await window.FB.getVendorDocs(v.id);
          if (Object.keys(docs).length) vendorDocs[v.id] = docs;
          files += Object.keys(docs).length;
          missing += Object.keys(v.documents || {}).filter(id => !docs[id]).length;
          this.progress(`Preparing backup: ${++done} of ${vendors.length} vendors…`);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      if (!DataStore._subscribed) return false; // signed out meanwhile
      const now = new Date();
      const pad = n => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
      downloadFile(JSON.stringify({ type: 'vivo-vendor-backup', version: 1, createdAt: now.getTime(), vendors, vendorDocs }), `vendor-backup_${stamp}.json`, 'application/json');
      try { localStorage.setItem(this.LAST_KEY, String(now.getTime())); } catch (e) {}
      DataStore.logActivity('backup', '', `${vendors.length} vendors, ${files} documents`, null);
      toast(`Backup downloaded: ${vendors.length} vendors and ${files} documents.${missing ? ` ${missing} listed document(s) were never stored, so they are not in it.` : ''}`, 'success', 7000);
      return vendors.map(v => v.id);
    } catch (e) {
      toast('Backup failed, nothing was downloaded: ' + (e.code || e.message), 'error', 7000);
      return false;
    } finally {
      this.busy = false;
      this.renderStatus();
    }
  },

  // Check a file and return { vendors, docs, createdAt }, or throw a readable error
  parse(text) {
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new Error('This is not a valid backup file.'); }
    const raw = Array.isArray(data) ? data : data && data.vendors;
    if (!Array.isArray(raw)) throw new Error('This is not a vendor backup file.');
    const seen = new Set();
    const vendors = [];
    raw.forEach(r => {
      if (!r || typeof r !== 'object' || !r.companyName) return;
      const v = normalizeVendor({ ...r, id: VENDOR_ID_RE.test(r.id) ? r.id : uid() });
      if (!v || seen.has(v.id)) return;
      seen.add(v.id);
      v.department = deptOf(v); // older records have none and count as Marcom
      if (Auth.onlyDept() && v.department !== Auth.onlyDept()) return;
      vendors.push(v);
    });
    if (!vendors.length) throw new Error(`No ${Auth.onlyDept() ? Auth.onlyDept() + ' ' : ''}vendors were found in this file.`);
    const docs = {};
    vendors.forEach(v => {
      const d = (!Array.isArray(data) && data.vendorDocs && data.vendorDocs[v.id]) || {};
      DOC_CHECKLIST.forEach(({ id }) => {
        if (typeof d[id] === 'string') (docs[v.id] = docs[v.id] || {})[id] = d[id];
      });
    });
    return { vendors, docs, createdAt: Number(data.createdAt) || 0, skipped: raw.length - vendors.length };
  },

  choose() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = () => { if (input.files[0]) this.openFile(input.files[0]); };
    input.click();
  },
  async openFile(file) {
    if (this.busy) return;
    if (!DataStore._loaded) { toast('Vendors are still loading. Try again in a moment.', 'warning'); return; }
    let b;
    try { b = this.parse(await file.text()); } catch (e) { toast(e.message, 'error', 6000); return; }
    const missing = b.vendors.filter(v => !DataStore.get(v.id));
    const existing = b.vendors.length - missing.length;
    const when = b.createdAt ? ` from ${new Date(b.createdAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}` : '';
    showConfirm({
      icon: '♻️',
      title: 'Restore this backup?',
      message: `This file${when} has ${b.vendors.length} vendor(s). To be added back: ${missing.length}. Already in the portal and left unchanged: ${existing}.${b.skipped ? ` ${b.skipped} unreadable or repeated record(s) will be skipped.` : ''}`,
      checkbox: existing ? `Also replace the ${existing} already in the portal with the backup version. Any changes made since the backup will be lost.` : '',
      confirmText: 'Restore',
      onConfirm: replace => this.restore(b, replace)
    });
  },
  async restore(b, replace) {
    // Checked again here: a vendor may have been added while the dialog was open
    const list = b.vendors.filter(v => replace || !DataStore.get(v.id));
    if (!list.length) { toast('Nothing to restore. Every vendor in this file is already in the portal.', 'info', 5000); return; }
    this.busy = true;
    let ok = 0;
    const failed = [];
    for (const v of list) {
      this.progress(`Restoring ${ok + failed.length + 1} of ${list.length}…`);
      try {
        // Vendor and documents together, so a vendor is never half restored
        await window.FB.submitVendor(v.id, v, b.docs[v.id] || {}, {});
        delete _docCache[v.id];
        ok++;
      } catch (e) { failed.push(v.companyName); }
    }
    this.busy = false;
    this.renderStatus();
    if (ok) DataStore.logActivity('restored', '', `${ok} vendors`, null);
    if (failed.length) toast(`Restored ${ok}. Could not restore ${failed.length}: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}`, 'error', 9000);
    else toast(`Restored ${ok} vendor${ok === 1 ? '' : 's'}`, 'success', 5000);
  }
};

/* ═══════════════════ SEED DEMO DATA ═══════════════════ */
function seedDemoData() {
  if (DataStore.getAll().length) return;
  const demo = [
    {
      id: uid(), status: 'approved', companyName: 'Frame Fusion Studios', brandName: 'FrameFusion',
      businessType: 'Private Limited', yearEstablished: '2017', natureOfServices: 'Video Production, Ad Films, Post-Production',
      contactPerson: 'Arjun Menon', designation: 'Creative Director', mobile: '9876543210', email: 'arjun@framefusion.in',
      website: 'https://framefusion.in', city: 'Chennai', officeAddress: '12 Anna Salai, Chennai, Tamil Nadu, 600002',
      instagram: '@framefusion', youtube: 'FrameFusionStudios',
      yearsExperience: '8', teamSize: '14', majorClients: 'Vivo, Samsung, Titan, Apollo Hospitals',
      portfolioLink: 'https://framefusion.in/reel',
      primaryCamera: ['Sony FX6', 'RED Komodo'], backupCamera: ['Sony A7 IV'], lens: ['Sony G Master', 'Zeiss'],
      lighting: ['Aputure 600D', 'ARRI SkyPanel'], audio: ['Sennheiser MKH416', 'Rode Wireless GO II'],
      droneModel: 'DJI Mavic 3 Cine', gimbal: 'DJI RS3 Pro', recordingResolution: '6K', frameRates: '24/60/120 fps',
      editingSoftware: ['Adobe Premiere Pro', 'DaVinci Resolve', 'After Effects'], aiTools: ['Runway ML', 'Topaz Video AI', 'ElevenLabs'],
      motionGraphics: ['Adobe After Effects', 'Cinema 4D'], colourGrading: ['DaVinci Resolve'],
      rawFootage: 'Yes', editableFiles: 'Yes', turnaroundTime: '3-5 days', deliveryFormats: 'MP4, ProRes, MOV',
      editingStyle: 'Cinematic', urgentDelivery: '24 hrs', weekendAvailability: 'Yes', tightDeadline: 'Yes',
      communicationPlatform: 'Multiple', feedbackMethod: 'Frame.io', responseTime: 'Within 1 hour', fileSharingPlatform: 'Google Drive',
      contentSpecialization: 'Product films, Ad films, Brand stories', uniqueStrengths: 'High-end colour grading and VFX', bestVideos: 'https://youtu.be/demo1',
      productionCost: '150000', travelCharges: '10000', rateCard: 'Yes', gstIncluded: 'Yes', paymentTerms: '50% Advance, 50% on Delivery', currency: 'INR (₹)',
      accountHolder: 'Frame Fusion Studios Pvt Ltd', bankName: 'HDFC Bank', accountNumber: '50100234567890', ifsc: 'HDFC0001234',
      gstNumber: '33AABCF1234E1Z5', panNumber: 'AABCF1234E',
      documents: { companyReg: { name: 'incorporation.pdf', size: '1.2 MB' }, gstCert: { name: 'gst.pdf', size: '0.8 MB' }, panCard: { name: 'pan.jpg', size: '0.3 MB' }, aadhaar: { name: 'aadhaar.jpg', size: '0.4 MB' }, addressProof: { name: 'address.pdf', size: '0.6 MB' }, vendorAgreement: { name: 'agreement.pdf', size: '1.1 MB' }, gstInvoice: { name: 'invoice.pdf', size: '0.5 MB' }, companyProfile: { name: 'profile.pdf', size: '3.2 MB' }, msme: { name: 'msme.pdf', size: '0.7 MB' } },
      projects: [{ brand: 'Vivo TN', link: 'https://youtu.be/vivo1', status: 'Presently Working', startDate: '2025-01-15', endDate: '', description: 'Regional ad film series for Vivo Tamil Nadu.' }],
      declAgree: true, vendorName: 'Arjun Menon', authorizedSignatory: 'Arjun Menon',
      createdAt: Date.now() - 86400000 * 40, updatedAt: Date.now() - 86400000 * 2
    },
    {
      id: uid(), status: 'pending', companyName: 'Lens & Light Media', brandName: 'L&L',
      businessType: 'Partnership', yearEstablished: '2020', natureOfServices: 'Photography, Event Coverage, Social Media Content',
      contactPerson: 'Priya Raghavan', designation: 'Managing Partner', mobile: '9123456780', email: 'priya@lenslight.in',
      website: 'https://lenslight.in', city: 'Coimbatore', officeAddress: '45 RS Puram, Coimbatore, Tamil Nadu, 641002',
      yearsExperience: '5', teamSize: '6', majorClients: 'PSG Group, Local retail brands',
      primaryCamera: ['Sony A7S III', 'Canon R5'], lens: ['Canon RF', 'Sigma Art'],
      lighting: ['Godox', 'Nanlite'], audio: ['Rode Wireless GO II'],
      editingSoftware: ['Adobe Premiere Pro', 'CapCut Pro'], aiTools: ['Descript', 'Adobe Firefly'],
      rawFootage: 'Yes', editableFiles: 'No', turnaroundTime: '5-7 days',
      urgentDelivery: '48 hrs', weekendAvailability: 'Yes', tightDeadline: 'No',
      communicationPlatform: 'WhatsApp', responseTime: 'Within 3 hours', feedbackMethod: 'Google Drive comments',
      contentSpecialization: 'Social media reels, Event photography',
      productionCost: '60000', travelCharges: '5000', rateCard: 'Yes', paymentTerms: '30% Advance, 70% on Delivery', currency: 'INR (₹)',
      accountHolder: 'Lens and Light Media', bankName: 'ICICI Bank', accountNumber: '000401234567', ifsc: 'ICIC0000123',
      gstNumber: '33AAGFL5678K1Z2', panNumber: 'AAGFL5678K',
      documents: { companyReg: { name: 'partnership.pdf', size: '0.9 MB' }, gstCert: { name: 'gst.pdf', size: '0.7 MB' }, panCard: { name: 'pan.jpg', size: '0.3 MB' }, aadhaar: { name: 'aadhaar.jpg', size: '0.4 MB' } },
      projects: [{ brand: 'PSG Tech Fest', link: 'https://instagram.com/p/demo', status: 'Already Worked', startDate: '2024-08-01', endDate: '2024-08-15', description: 'Event coverage and highlight reels.' }],
      createdAt: Date.now() - 86400000 * 12, updatedAt: Date.now() - 86400000 * 1
    },
    {
      id: uid(), status: 'submitted', companyName: 'Pixel Peak Productions', brandName: 'PixelPeak',
      businessType: 'Proprietorship', yearEstablished: '2021', natureOfServices: 'Corporate Videos, Motion Graphics',
      contactPerson: 'Karthik Subramanian', designation: 'Founder', mobile: '9988776655', email: 'karthik@pixelpeak.in',
      city: 'Madurai', officeAddress: '78 KK Nagar, Madurai, Tamil Nadu, 625020',
      yearsExperience: '3', teamSize: '3', majorClients: 'Regional startups',
      primaryCamera: ['Sony FX30'], lens: ['Sony G Master'], lighting: ['Amaran'], audio: ['Boya'],
      editingSoftware: ['DaVinci Resolve', 'Final Cut Pro'], aiTools: ['Kling AI', 'Runway ML'],
      motionGraphics: ['Blender', 'Apple Motion'],
      rawFootage: 'No', editableFiles: 'Yes', turnaroundTime: '7-10 days',
      urgentDelivery: 'Not available', weekendAvailability: 'No', tightDeadline: 'No',
      communicationPlatform: 'Email', responseTime: 'Within 24 hours',
      contentSpecialization: 'Corporate explainer videos, Motion graphics',
      productionCost: '35000', travelCharges: '3000', rateCard: 'No', paymentTerms: '100% Advance', currency: 'INR (₹)',
      gstNumber: '33ABCPK9012M1Z8', panNumber: 'ABCPK9012M',
      documents: { gstCert: { name: 'gst.pdf', size: '0.6 MB' }, panCard: { name: 'pan.jpg', size: '0.3 MB' } },
      createdAt: Date.now() - 86400000 * 4, updatedAt: Date.now() - 86400000 * 4
    }
  ];
  demo.forEach(v => {
    const all = DataStore.getAll();
    all.push(v);
    localStorage.setItem(DataStore.KEY, JSON.stringify(all));
  });
}

/* ═══════════════════ KEYBOARD SHORTCUTS ═══════════════════ */
document.addEventListener('keydown', e => {
  // Cmd/Ctrl + K → focus search
  if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
    e.preventDefault();
    $('#globalSearch').focus();
  }
  // Esc → close modals
  if (e.key === 'Escape') {
    $('#vendorProfileModal').classList.remove('open');
    $('#confirmModal').classList.remove('open');
    $('#notifDropdown').classList.remove('open');
    $('#searchDropdown').classList.remove('visible');
  }
  // Alt+N → new vendor
  if (e.altKey && e.key === 'n') { e.preventDefault(); navigate('onboarding'); }
});

// Close dropdowns on outside click
document.addEventListener('click', e => {
  if (!e.target.closest('.topnav-search')) $('#searchDropdown').classList.remove('visible');
  if (!e.target.closest('.notif-btn') && !e.target.closest('.notif-dropdown')) $('#notifDropdown').classList.remove('open');
});

/* ═══════════════════ INIT ═══════════════════ */
function init() {
  // Theme
  const savedTheme = localStorage.getItem('vendoriq_theme');
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;

  // Dashboard date
  $('#dashDate').textContent = new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('#authYear').textContent = new Date().getFullYear();

  if (Corrections.token()) Auth.showLanding();
  window.addEventListener('hashchange', () => {
    if (Corrections.token() && !Auth.mode) Auth.showLanding();
  });

  // Wire Firebase auth state → admin view. (No demo seeding: real data only.)
  const startAuth = () => {
    window.FB.onAuth(user => {
      if (user) {
        Auth.enterAdmin();
      } else {
        // Signed out — keep an in-progress vendor session, otherwise show the gate
        if (!document.body.classList.contains('mode-vendor')) {
          document.body.classList.remove('mode-admin');
          if (Auth.mode === 'admin') { Auth.mode = null; State.adminDept = null; DataStore.unsubscribe(); }
          // (don't interrupt a vendor who has already opened one of these screens)
          if (!['#authDept', '#authStatus', '#authFixDone'].some(id => $(id) && $(id).style.display === 'block')) Auth.showLanding();
          if (Auth.denied) {
            const why = typeof Auth.denied === 'string' ? Auth.denied : 'This account does not have admin access.';
            Auth.denied = false;
            Auth.showAdminLogin();
            $('#authError').textContent = why;
          }
        }
      }
    });
  };
  if (window.FB) startAuth();
  else window.addEventListener('fb-ready', startAuth, { once: true });

  // Fallback: if Firebase is slow/unreachable, still show the landing gate
  setTimeout(() => {
    // (skip if someone has already moved on to a login or department screen)
    if (!document.body.classList.contains('mode-admin') && !document.body.classList.contains('mode-vendor') &&
        !['#authAdminDept', '#authAdmin', '#authDept', '#authStatus', '#authFixDone'].some(id => $(id) && $(id).style.display === 'block')) {
      Auth.showLanding();
    }
  }, 1500);

  // Re-render charts on resize (debounced)
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (State.currentPage === 'dashboard') renderCharts();
      if (State.currentPage === 'analytics') renderAnalytics();
    }, 250);
  });
}

// Hook: when projects step renders, populate projects container
const _origRenderWizardStep = renderWizardStep;
renderWizardStep = function () {
  _origRenderWizardStep();
  if (WIZARD_STEPS[State.wizard.step].id === 'business') renderProjects();
};

document.addEventListener('DOMContentLoaded', init);
