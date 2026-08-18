/*!
 * wf-toolbar.js — drop-in edit / save / reset toolbar for the Promac wireframe pages.
 *
 * USE: add one line before </body> on any page (already done on all Promac pages):
 *   <script src="wf-toolbar.js"></script>
 * Pair with wf-auth-gate.js (placed as the FIRST thing inside <body>) if you want the
 * whole page password-gated — this file itself has no password of its own, matching
 * the pixelbrahma/proarc wireframe reference (one gate for everything, not two).
 *
 * WHAT IT DOES RIGHT NOW (zero setup):
 *   - Bottom-right toolbar: Edit Mode toggle, Save, Reset.
 *   - While Edit Mode is on, click any heading/paragraph/list item/button/nav link/footer
 *     text to edit it in place; links stop navigating and become editable instead.
 *   - Save is greyed out until something changes, then turns solid black. Reset discards
 *     saved edits and restores the original wireframe content. Leaving with unsaved
 *     changes prompts a browser confirmation.
 *   - Saved content is cached in localStorage, so it survives refresh/reopen in THIS browser.
 *
 * TO ALSO SYNC EDITS ACROSS BROWSERS / DEVICES (optional):
 *   1. Create a free project at https://console.firebase.google.com
 *   2. Build > Realtime Database > create database (start in "test mode" or set the
 *      rules below directly).
 *   3. Project settings (gear icon) > General > "Your apps" > add a Web app > copy the
 *      firebaseConfig object into CONFIG.firebaseConfig below (must include databaseURL).
 *   4. Realtime Database > Rules, paste:
 *        {
 *          "rules": {
 *            ".read": true,
 *            ".write": true
 *          }
 *        }
 *      NOTE: this means anyone who reaches this script can write, same as the reference
 *      site — the password gate (wf-auth-gate.js) is the only thing standing in front of
 *      it. That matches what was asked to replicate; it is not per-user authentication.
 *   Until you do this, the tool runs fully standalone with the localStorage-only behavior
 *   above.
 */
(function () {
  'use strict';
  if (window.__wfToolbarLoaded) return;
  window.__wfToolbarLoaded = true;

  // ======================= CONFIG — edit this =======================
  var CONFIG = {
    // Paste your Firebase project's config object here to enable cross-device sync.
    // Leave as null to run in local-only (localStorage) mode.
    firebaseConfig: {
      apiKey: "AIzaSyAnfgeb36xEHAaGQKCSyNwbprB0s0bh9-M",
      authDomain: "promac-wireframe-9dfa4.firebaseapp.com",
      databaseURL: "https://promac-wireframe-9dfa4-default-rtdb.firebaseio.com",
      projectId: "promac-wireframe-9dfa4",
      storageBucket: "promac-wireframe-9dfa4.firebasestorage.app",
      messagingSenderId: "584697199900",
      appId: "1:584697199900:web:9e595686b0dfada4200ed9"
    }
  };
  // =====================================================================

  var FIREBASE_SDK_VERSION = '10.13.0';

  var pageId = (location.pathname.split('/').filter(Boolean).pop() || 'index').replace(/[^a-z0-9\-_.]/gi, '_');
  // v2 = stable content/structure-derived element ids (see assignIds). The version is part
  // of the key so caches written by the old positional-id scheme are ignored rather than
  // re-applied to the wrong elements.
  var storageKey = 'wf_content::v2::' + pageId;
  // Firebase Realtime Database path segments can't contain ".", "#", "$", "[", "]".
  var dbPath = 'wf_pages_v2/' + pageId.replace(/[.#$\[\]]/g, '_');

  var EDITABLE_SELECTOR = 'h1,h2,h3,h4,h5,h6,p,li,a,button,span,blockquote,label,td,th,small,b,div';
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, svg: 1, path: 1, IMG: 1, INPUT: 1, TEXTAREA: 1, BR: 1, HR: 1, IFRAME: 1 };

  var dirty = false;
  var editModeOn = false;
  var originalContent = {};
  var db = null; // set once Firebase Realtime Database has loaded and initialized

  // ------------------------- candidate discovery -------------------------
  function isLeafTextEl(el) {
    if (SKIP_TAGS[el.tagName]) return false;
    if (el.closest('#wf-toolbar')) return false;
    if (el.closest('#wf-gate')) return false;
    if (el.children.length !== 0) return false;
    return el.textContent.trim().length > 0;
  }

  // Ids must stay stable when the page is restructured. A plain running index ("e0, e1, e2…")
  // is not: inserting one nav link shifts every id after it by one, so previously saved text
  // gets re-applied to the wrong elements on the next load. Instead each id is derived from
  // the element's own text plus its ancestor tag chain, so it only changes when that specific
  // element genuinely changes — and when it does, the stale entry is simply orphaned (harmless)
  // rather than landing on its neighbour.
  function hashString(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = (((h << 5) + h) ^ str.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function stableId(el, seen) {
    var chain = [];
    for (var n = el; n && n.tagName && n.tagName !== 'BODY'; n = n.parentElement) {
      chain.push(n.tagName.toLowerCase());
    }
    var basis = chain.reverse().join('>') + '|' + el.textContent.trim().slice(0, 120);
    var key = 'w' + hashString(basis);
    // Identical text in an identical structural position (repeated placeholder cards, etc.)
    // would collide, so disambiguate by order of appearance among that exact basis.
    seen[key] = (seen[key] || 0) + 1;
    return seen[key] > 1 ? key + '_' + seen[key] : key;
  }

  function assignIds() {
    var candidates = Array.prototype.filter.call(
      document.querySelectorAll(EDITABLE_SELECTOR),
      isLeafTextEl
    );
    var seen = {};
    candidates.forEach(function (el) {
      // Recomputing over an element already carrying an id would hash its edited text and
      // produce a different key, so keep the first id assigned in this page lifetime.
      if (el.hasAttribute('data-wfid')) {
        var existing = el.getAttribute('data-wfid');
        seen[existing.split('_')[0]] = (seen[existing.split('_')[0]] || 0) + 1;
        return;
      }
      el.setAttribute('data-wfid', stableId(el, seen));
    });
    return candidates;
  }

  function snapshotOriginal() {
    document.querySelectorAll('[data-wfid]').forEach(function (el) {
      originalContent[el.getAttribute('data-wfid')] = el.innerHTML;
    });
  }

  function collectContent() {
    var out = {};
    document.querySelectorAll('[data-wfid]').forEach(function (el) {
      out[el.getAttribute('data-wfid')] = el.innerHTML;
    });
    return out;
  }

  function applyContent(map) {
    if (!map) return;
    Object.keys(map).forEach(function (id) {
      var el = document.querySelector('[data-wfid="' + id + '"]');
      if (el && el.innerHTML !== map[id]) el.innerHTML = map[id];
    });
  }

  // ------------------------- edit mode -------------------------
  function setDirty(v) {
    dirty = v;
    saveBtn.classList.toggle('wf-dirty', dirty);
  }

  function onEditableInput() {
    setDirty(true);
  }

  function onEditablePaste(e) {
    e.preventDefault();
    var text = (e.clipboardData || window.clipboardData).getData('text/plain');
    document.execCommand('insertText', false, text);
  }

  function onEditableKeydown(e) {
    if (e.key === 'Enter' && this.tagName !== 'LI') {
      e.preventDefault();
      this.blur();
    }
  }

  function onDocClickCapture(e) {
    if (!editModeOn) return;
    var a = e.target.closest('a');
    if (a) e.preventDefault();
  }

  function enableEditMode() {
    editModeOn = true;
    var candidates = assignIds();
    candidates.forEach(function (el) {
      el.setAttribute('contenteditable', 'true');
      el.classList.add('wf-editable');
      el.addEventListener('input', onEditableInput);
      el.addEventListener('paste', onEditablePaste);
      el.addEventListener('keydown', onEditableKeydown);
    });
    document.addEventListener('click', onDocClickCapture, true);
    toolbarEl.classList.add('wf-editing');
  }

  function disableEditMode() {
    editModeOn = false;
    document.querySelectorAll('[data-wfid]').forEach(function (el) {
      el.removeAttribute('contenteditable');
      el.classList.remove('wf-editable');
      el.removeEventListener('input', onEditableInput);
      el.removeEventListener('paste', onEditablePaste);
      el.removeEventListener('keydown', onEditableKeydown);
    });
    document.removeEventListener('click', onDocClickCapture, true);
    toolbarEl.classList.remove('wf-editing');
  }

  // ------------------------- firebase (Realtime Database, compat SDK) -------------------------
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function initFirebase() {
    if (!CONFIG.firebaseConfig || !CONFIG.firebaseConfig.apiKey || !CONFIG.firebaseConfig.databaseURL) {
      return Promise.resolve(false);
    }
    var base = 'https://www.gstatic.com/firebasejs/' + FIREBASE_SDK_VERSION + '/';
    return loadScript(base + 'firebase-app-compat.js')
      .then(function () { return loadScript(base + 'firebase-database-compat.js'); })
      .then(function () {
        firebase.initializeApp(CONFIG.firebaseConfig);
        db = firebase.database();
        return true;
      })
      .catch(function (e) {
        console.warn('[wf-toolbar] Firebase unavailable, falling back to localStorage only.', e);
        db = null;
        return false;
      });
  }

  function loadSavedContent() {
    var cached = localStorage.getItem(storageKey);
    if (cached) {
      try { applyContent(JSON.parse(cached).content); } catch (e) { /* ignore corrupt cache */ }
    }
    if (!db) {
      updateStatus(false);
      return;
    }
    db.ref(dbPath).on('value', function (snap) {
      var data = snap.val();
      if (data && data.content) {
        applyContent(data.content);
        localStorage.setItem(storageKey, JSON.stringify(data));
      }
      updateStatus(true);
    }, function (err) {
      console.warn('[wf-toolbar] Firebase read failed, using local cache only.', err);
      db = null;
      updateStatus(false);
    });
  }

  // ------------------------- save / reset -------------------------
  function doSave() {
    var content = collectContent();
    var payload = { content: content, savedAt: new Date().toISOString() };
    localStorage.setItem(storageKey, JSON.stringify(payload));
    setDirty(false);
    if (!db) {
      toast('Saved on this browser.');
      return;
    }
    db.ref(dbPath).set({ content: content, savedAt: firebase.database.ServerValue.TIMESTAMP })
      .then(function () { toast('Saved — synced to all devices.'); })
      .catch(function (e) {
        console.error('[wf-toolbar] cloud save failed, kept local copy.', e);
        toast('Saved locally — cloud sync failed, check console.');
      });
  }

  function doReset() {
    if (!confirm('Discard saved changes and restore the original content? This cannot be undone.')) return;
    localStorage.removeItem(storageKey);
    applyContent(originalContent);
    setDirty(false);
    var del = db ? db.ref(dbPath).remove().catch(function (e) { console.warn(e); }) : Promise.resolve();
    del.then(function () { toast('Reset to original content.'); });
  }

  // ------------------------- UI -------------------------
  var toolbarEl, saveBtn, resetBtn, toggleInput, statusEl, toastEl;

  function buildStyles() {
    var css = '' +
      '#wf-toolbar,#wf-toolbar *{all:initial;box-sizing:border-box;font-family:system-ui,Arial,sans-serif;}' +
      '#wf-toolbar{position:fixed;bottom:20px;right:20px;z-index:2147483000;display:flex;align-items:center;gap:14px;' +
      'background:#fff;border:1px solid #d0d0cc;border-radius:999px;padding:10px 18px;box-shadow:0 8px 28px rgba(0,0,0,.18);}' +
      '#wf-toolbar .wf-row{display:flex;align-items:center;gap:8px;}' +
      '#wf-toolbar label{font-size:12px;color:#333;cursor:pointer;user-select:none;}' +
      '#wf-toolbar .wf-switch{position:relative;display:inline-block;width:36px;height:20px;cursor:pointer;}' +
      '#wf-toolbar .wf-switch input{opacity:0;width:100%;height:100%;position:absolute;margin:0;cursor:pointer;}' +
      '#wf-toolbar .wf-track{position:absolute;inset:0;background:#ccc;border-radius:999px;transition:background .15s;pointer-events:none;}' +
      '#wf-toolbar .wf-thumb{position:absolute;top:2px;left:2px;width:16px;height:16px;background:#fff;border-radius:50%;transition:left .15s;pointer-events:none;box-shadow:0 1px 3px rgba(0,0,0,.3);}' +
      '#wf-toolbar input:checked ~ .wf-track{background:#111;}' +
      '#wf-toolbar input:checked ~ .wf-thumb{left:18px;}' +
      '#wf-toolbar button{font-size:12px;letter-spacing:.03em;padding:8px 16px;border-radius:999px;border:1px solid #ccc;background:#eee;color:#888;cursor:pointer;display:inline-block;text-align:center;transition:background .15s,color .15s,border-color .15s;}' +
      '#wf-toolbar button:hover{opacity:.9;}' +
      '#wf-toolbar button.wf-dirty{background:#111;color:#fff;border-color:#111;}' +
      '#wf-toolbar #wf-reset-btn{background:#fff;color:#555;}' +
      '#wf-toolbar .wf-status{font-size:10.5px;color:#888;white-space:nowrap;}' +
      '#wf-toolbar .wf-divider{width:1px;height:22px;background:#ddd;display:block;}' +
      '#wf-toolbar #wf-lock-btn{background:none;border:none;color:#999;font-size:15px;padding:4px;line-height:1;}' +
      '#wf-toolbar #wf-lock-btn:hover{color:#111;}' +
      '.wf-editable{outline:1px dashed transparent;cursor:text;transition:outline-color .1s;}' +
      '.wf-editable:hover{outline-color:#999;}' +
      '.wf-editable:focus{outline:1px solid #111;background:rgba(255,235,150,.25);}' +
      '#wf-toast{all:initial;position:fixed;bottom:70px;right:20px;z-index:2147483000;background:#111;color:#fff;font-family:system-ui,Arial,sans-serif;' +
      'font-size:12.5px;padding:10px 16px;border-radius:8px;opacity:0;transform:translateY(6px);transition:opacity .2s,transform .2s;pointer-events:none;display:block;}' +
      '#wf-toast.wf-show{opacity:1;transform:translateY(0);}' +
      '@media(max-width:640px){#wf-toolbar{right:10px;bottom:10px;padding:8px 12px;gap:8px;}#wf-toolbar .wf-status{display:none;}}';
    var style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }

  function buildToolbar() {
    toolbarEl = document.createElement('div');
    toolbarEl.id = 'wf-toolbar';
    toolbarEl.innerHTML =
      '<div class="wf-row">' +
      '<label class="wf-switch">' +
      '<input type="checkbox" id="wf-edit-toggle" />' +
      '<span class="wf-track"></span><span class="wf-thumb"></span>' +
      '</label>' +
      '<label for="wf-edit-toggle" id="wf-edit-label">Edit Mode: Off</label>' +
      '</div>' +
      '<span class="wf-divider"></span>' +
      '<div class="wf-row">' +
      '<button type="button" id="wf-save-btn">Save</button>' +
      '<button type="button" id="wf-reset-btn">Reset</button>' +
      '</div>' +
      '<span class="wf-divider"></span>' +
      '<span class="wf-status" id="wf-status">Loading…</span>' +
      '<span class="wf-divider"></span>' +
      '<button type="button" id="wf-lock-btn" title="Lock this site (require the password again)">🔒</button>';
    document.body.appendChild(toolbarEl);

    toggleInput = toolbarEl.querySelector('#wf-edit-toggle');
    saveBtn = toolbarEl.querySelector('#wf-save-btn');
    resetBtn = toolbarEl.querySelector('#wf-reset-btn');
    statusEl = toolbarEl.querySelector('#wf-status');
    var editLabel = toolbarEl.querySelector('#wf-edit-label');
    var lockBtn = toolbarEl.querySelector('#wf-lock-btn');

    toggleInput.addEventListener('change', function () {
      if (toggleInput.checked) {
        enableEditMode();
        editLabel.textContent = 'Edit Mode: On';
      } else {
        disableEditMode();
        editLabel.textContent = 'Edit Mode: Off';
      }
    });

    saveBtn.addEventListener('click', doSave);
    resetBtn.addEventListener('click', doReset);
    lockBtn.addEventListener('click', function () {
      if (!confirm('Lock this site? You\'ll need the password again to view it in this browser.')) return;
      localStorage.removeItem('wf-promac-auth');
      location.reload();
    });
  }

  function updateStatus(synced) {
    statusEl.textContent = synced
      ? 'Synced across devices'
      : 'Saved on this browser only';
  }

  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'wf-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('wf-show');
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(function () { toastEl.classList.remove('wf-show'); }, 2600);
  }

  window.addEventListener('beforeunload', function (e) {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
      return '';
    }
  });

  // ------------------------- boot -------------------------
  function boot() {
    assignIds();
    snapshotOriginal();
    buildStyles();
    buildToolbar();
    initFirebase().then(function (ready) {
      loadSavedContent();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
