// Main entry point for the GDG Attendance Tracker staff dashboard.

import { buildHubSignInUrl, createApiClient } from './api.js';
import {
  renderAttendanceToolbar,
  renderAttendanceView,
  renderMissingRecordsView,
  renderTrackPausedBanner,
} from './attendance-view.js';
import {
  renderAuditView,
  renderDismissalView,
  renderRosterView,
  renderSyncAndTracksView,
  renderWarningsAndTemplatesView,
} from './operations-view.js';
import { escapeHtml, workspaceStore } from './state.js';

const THEME_STORAGE_KEY = 'gdg-app-theme';

const config = {
  apiUrl: '',
  attendanceApiKey: '',
  supabaseUrl: '',
  supabaseKey: '',
  hubUrl: 'https://mazenhero.github.io/gdg-aastmt-hub/',
  environment: 'Production',
  googleSheetId: '1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50',
  defaultTrackGid: '1378167026',
  ...(globalThis.ATTENDANCE_CONFIG || {}),
  ...(globalThis.__APP_CONFIG__ || {}),
};

const api = createApiClient({
  baseUrl: config.apiUrl,
  attendanceApiKey: config.attendanceApiKey,
  supabaseUrl: config.supabaseUrl,
  supabaseKey: config.supabaseKey,
});

const els = {
  backToHub: document.getElementById('back-to-hub'),
  themeToggle: document.getElementById('theme-toggle'),
  headerUser: document.getElementById('header-user'),
  banners: document.getElementById('status-banners'),
  nav: document.getElementById('app-nav'),
  main: document.getElementById('main'),
  modal: document.getElementById('modal'),
  toasts: document.getElementById('toast-region'),
};

const state = {
  user: api.session?.user || null,
  period: null,
  tracks: [],
  workspace: workspaceStore.load(),
  attendanceData: null,
  rosterData: null,
  deliveries: [],
  dispatchPreview: null,
  dismissalReviews: [],
  dismissalPreview: null,
  auditLogs: [],
  syncState: {
    dryRun: false,
    csvText: '',
    lastResult: null,
    firstImportDryRun: null,
    discoveredTabs: null,
    showFirstImport: false,
  },
  rosterState: {
    csvText: '',
    fileName: 'roster.csv',
    preview: null,
  },
  accessErrorBanner: '',
  loading: false,
};

let requestedTrackParam = (() => {
  try {
    return new URLSearchParams(globalThis.location?.search || '').get('track')?.trim() || '';
  } catch {
    return '';
  }
})();

let redirectingToHub = false;

function isLocalDevMode() {
  return config.environment === 'Local dev' || Boolean(config.devMode);
}

function hasStaffAccess(user) {
  if (!user) return false;
  return user.has_staff_access !== false && user.role !== null;
}

function clearWorkspaceState() {
  state.user = null;
  state.period = null;
  state.tracks = [];
  state.attendanceData = null;
  state.rosterData = null;
  state.deliveries = [];
  state.dispatchPreview = null;
  state.dismissalReviews = [];
  state.dismissalPreview = null;
  state.auditLogs = [];
  state.accessErrorBanner = '';
}

function redirectToHubSignIn() {
  if (isLocalDevMode() || redirectingToHub) return;
  const targetUrl = buildHubSignInUrl(config.hubUrl, globalThis.location?.href || '');
  if (globalThis.location && typeof globalThis.location.replace === 'function') {
    redirectingToHub = true;
    globalThis.location.replace(targetUrl);
  }
}

function applyTheme(theme) {
  const mode = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = mode;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = mode === 'dark' ? '#101827' : '#f6f8fc';
  if (els.themeToggle) {
    els.themeToggle.dataset.mode = mode;
    const nextLabel = mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    els.themeToggle.setAttribute('aria-label', nextLabel);
    els.themeToggle.setAttribute('title', nextLabel);
  }
}

function initTheme() {
  const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(current);
  els.themeToggle?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    try {
      globalThis.localStorage?.setItem(THEME_STORAGE_KEY, next);
    } catch { /* ignore private mode */ }
    applyTheme(next);
  });
}

function showToast(message, variant = 'info') {
  if (!els.toasts) return;
  const toast = document.createElement('div');
  toast.className = `toast ${variant}`;
  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <div class="toast-actions">
      <button type="button" aria-label="Dismiss notification">Dismiss</button>
    </div>
  `;
  const remove = () => toast.remove();
  toast.querySelector('button')?.addEventListener('click', remove);
  els.toasts.append(toast);
  setTimeout(remove, variant === 'error' ? 7000 : 4500);
}

function confirmModal({ title, body, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    if (!els.modal || typeof els.modal.showModal !== 'function') {
      resolve(globalThis.confirm(`${title}\n\n${body}`));
      return;
    }
    els.modal.innerHTML = `
      <form method="dialog" class="stack">
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>${escapeHtml(title)}</h2>
        <p class="muted" style="margin:0;">${escapeHtml(body)}</p>
        <div class="row-wrap" style="justify-content:flex-end;">
          <button value="cancel" class="secondary" type="submit">Cancel</button>
          <button value="confirm" class="${danger ? 'danger-btn' : 'primary'}" type="submit">${escapeHtml(confirmLabel)}</button>
        </div>
      </form>
    `;
    const onClose = () => {
      els.modal.removeEventListener('close', onClose);
      resolve(els.modal.returnValue === 'confirm');
    };
    els.modal.addEventListener('close', onClose);
    els.modal.showModal();
  });
}

function getTabsForRole(role) {
  const base = [
    { id: 'attendance', label: 'Attendance' },
    { id: 'missing', label: 'Missing Records' },
  ];
  if (role === 'operations') {
    base.push(
      { id: 'sync', label: 'Sync & Tracks' },
      { id: 'roster', label: 'Roster' },
      { id: 'warnings', label: 'Warnings & Templates' },
      { id: 'dismissal', label: 'Dismissal' },
      { id: 'audit', label: 'Audit' },
    );
  }
  return base;
}

function getSelectedTrack() {
  return state.tracks.find((t) => t.id === state.workspace.trackId)
    || state.tracks.find((t) => t.enabled)
    || state.tracks[0]
    || null;
}

function renderHeaderUser() {
  if (!els.headerUser) return;
  if (!state.user) {
    els.headerUser.hidden = true;
    els.headerUser.innerHTML = '';
    return;
  }
  const roleLabel = hasStaffAccess(state.user) ? (state.user.role || 'staff') : 'No access';
  els.headerUser.hidden = false;
  els.headerUser.innerHTML = `
    <span class="small" style="font-weight:600;">${escapeHtml(state.user.display_name || state.user.email)}</span>
    <span class="role-pill">${escapeHtml(roleLabel)}</span>
    <button id="signout-btn" class="quiet small-btn" type="button">Sign out</button>
  `;
  els.headerUser.querySelector('#signout-btn')?.addEventListener('click', async () => {
    await api.signOut();
    clearWorkspaceState();
    if (!isLocalDevMode()) {
      redirectToHubSignIn();
    }
    renderApp();
  });
}

function renderBanners() {
  if (!els.banners) return;
  els.banners.innerHTML = '';

  if (isLocalDevMode()) {
    const devBanner = document.createElement('div');
    devBanner.className = 'banner warn';
    devBanner.innerHTML = '<span><strong>Local dev mode</strong> — connected to local server with dev auth helpers enabled.</span>';
    els.banners.append(devBanner);
  }

  if (state.accessErrorBanner) {
    const errBanner = document.createElement('div');
    errBanner.className = 'banner danger';
    errBanner.innerHTML = `
      <span>${escapeHtml(state.accessErrorBanner)}</span>
      <div class="banner-actions">
        <button id="dismiss-access-banner" class="quiet small-btn" type="button">Dismiss</button>
      </div>
    `;
    errBanner.querySelector('#dismiss-access-banner')?.addEventListener('click', () => {
      state.accessErrorBanner = '';
      renderBanners();
    });
    els.banners.append(errBanner);
  }

  const selectedTrack = getSelectedTrack();
  if (state.user && hasStaffAccess(state.user) && selectedTrack?.email_paused) {
    const pausedBanner = renderTrackPausedBanner(selectedTrack);
    if (pausedBanner) els.banners.append(pausedBanner);
  }
}

function renderNav() {
  if (!els.nav) return;
  if (!state.user || !hasStaffAccess(state.user)) {
    els.nav.hidden = true;
    els.nav.innerHTML = '';
    return;
  }
  const tabs = getTabsForRole(state.user.role);
  if (!tabs.some((t) => t.id === state.workspace.tab)) {
    state.workspace = workspaceStore.save({ tab: 'attendance' });
  }
  els.nav.hidden = false;
  els.nav.innerHTML = tabs.map((t) => `
    <button class="nav-tab" type="button" data-tab="${escapeHtml(t.id)}" ${state.workspace.tab === t.id ? 'aria-current="page"' : ''}>
      ${escapeHtml(t.label)}
    </button>
  `).join('');

  els.nav.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tab = btn.dataset.tab;
      state.workspace = workspaceStore.save({ tab });
      await loadActiveTabData();
      renderApp();
    });
  });
}

function renderNoStaffAccess() {
  const card = document.createElement('section');
  card.className = 'panel auth-card stack';
  const hubUrl = String(config.hubUrl || 'https://mazenhero.github.io/gdg-aastmt-hub/');
  const identity = state.user?.display_name
    ? `${state.user.display_name} (${state.user.email || ''})`
    : (state.user?.email || 'Signed-in account');

  card.innerHTML = `
    <div>
      <div class="spectrum"><i></i><i></i><i></i><i></i></div>
      <h1>No staff access assigned</h1>
      <p class="muted" style="margin:0;">
        Signed in as <strong>${escapeHtml(identity)}</strong>.
        Ask Operations to assign you a track from GDG Hub, then refresh or check access again.
      </p>
    </div>
    <div class="row-wrap">
      <a class="btn primary" href="${escapeHtml(hubUrl)}">Back to Hub</a>
      <button id="no-access-refresh-btn" class="secondary" type="button">Check access again</button>
      <button id="no-access-signout-btn" class="quiet" type="button">Sign out</button>
    </div>
  `;

  card.querySelector('#no-access-refresh-btn')?.addEventListener('click', async () => {
    try {
      state.accessErrorBanner = '';
      state.user = await api.me();
      if (hasStaffAccess(state.user)) {
        await bootstrapWorkspace();
      }
    } catch (err) {
      await handleApiFailure(err, { fallbackMessage: 'Could not refresh permissions.' });
    }
    renderApp();
  });

  card.querySelector('#no-access-signout-btn')?.addEventListener('click', async () => {
    await api.signOut();
    clearWorkspaceState();
    if (!isLocalDevMode()) {
      redirectToHubSignIn();
    }
    renderApp();
  });

  return card;
}

function renderSignIn() {
  const card = document.createElement('section');
  card.className = 'panel auth-card stack';

  if (!isLocalDevMode()) {
    const hubSignInUrl = buildHubSignInUrl(config.hubUrl, globalThis.location?.href || '');
    card.innerHTML = `
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h1 id="auth-heading">GDG Hub Sign-In Required</h1>
        <p id="auth-subtitle" class="muted" style="margin:0;">
          Redirecting to GDG Hub sign-in… Sign in through GDG Hub with your chapter account to open the Attendance Tracker.
        </p>
      </div>
      <div class="row-wrap">
        <a id="hub-signin-link" class="btn primary" href="${escapeHtml(hubSignInUrl)}">Continue to GDG Hub Sign-In</a>
      </div>
    `;
    return card;
  }

  const devAccounts = Array.isArray(config.devAccounts) && config.devAccounts.length > 0
    ? config.devAccounts.filter((a) => a.role)
    : [
        { email: 'ops@gdg.test', name: 'Nadia (operations)', role: 'operations' },
        { email: 'instructor@gdg.test', name: 'Karim (instructor)', role: 'instructor' },
      ];

  card.innerHTML = `
    <div>
      <div class="spectrum"><i></i><i></i><i></i><i></i></div>
      <h1 id="auth-heading">Staff Sign In</h1>
      <p id="auth-subtitle" class="muted" style="margin:0;">
        Local dev sign-in for GDG AASTMT Attendance Tracker.
      </p>
    </div>
    <form id="signin-form" class="stack">
      <label class="field">
        <span>Email</span>
        <input id="signin-email" name="email" type="email" autocomplete="username" required placeholder="staff@gdg-aastmt.example">
      </label>
      <label class="field">
        <span>Password</span>
        <input id="signin-password" name="password" type="password" autocomplete="current-password" required minlength="6" placeholder="••••••••">
      </label>
      <button id="signin-submit" class="primary" type="submit">Sign In</button>
    </form>
    <div class="subcard">
      <span class="small muted"><strong>Local Dev Quick-Fill</strong></span>
      <div class="row-wrap">
        ${devAccounts.map((acc) => `
          <button class="secondary small-btn dev-fill-btn" data-email="${escapeHtml(acc.email)}" type="button">
            Fill ${escapeHtml(acc.name || acc.role)}
          </button>
        `).join('')}
      </div>
    </div>
  `;

  card.querySelectorAll('.dev-fill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      card.querySelector('#signin-email').value = btn.dataset.email || '';
      card.querySelector('#signin-password').value = 'attendance-demo';
    });
  });

  card.querySelector('#signin-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = card.querySelector('#signin-submit');
    const fd = new FormData(e.target);
    const email = String(fd.get('email') || '').trim();
    const password = String(fd.get('password') || '');
    if (btn) btn.disabled = true;
    try {
      const session = await api.signIn(email, password);
      state.user = session.user;
      await bootstrapWorkspace();
      showToast(`Signed in as ${state.user.display_name || state.user.email}.`, 'success');
    } catch (err) {
      showToast(err.message || 'Sign-in failed.', 'error');
    } finally {
      if (btn) btn.disabled = false;
      renderApp();
    }
  });

  return card;
}

async function loadTracks() {
  const res = await api.request('/api/tracks');
  state.period = res.period || null;
  state.tracks = Array.isArray(res.tracks) ? res.tracks : [];
  if (requestedTrackParam) {
    const matched = state.tracks.find(
      (t) =>
        t.id === requestedTrackParam ||
        String(t.slug || '').toLowerCase() === requestedTrackParam.toLowerCase(),
    );
    requestedTrackParam = '';
    if (matched) {
      state.workspace = workspaceStore.save({ trackId: matched.id });
      return;
    }
  }
  const current = getSelectedTrack();
  if (current && current.id !== state.workspace.trackId) {
    state.workspace = workspaceStore.save({ trackId: current.id });
  }
}

async function loadAttendanceForSelectedTrack() {
  const track = getSelectedTrack();
  if (!track) {
    state.attendanceData = null;
    return;
  }
  const q = encodeURIComponent(state.workspace.query || '');
  state.attendanceData = await api.request(`/api/tracks/${encodeURIComponent(track.id)}/attendance?q=${q}`);
}

async function handleApiFailure(err, { fallbackMessage = 'Failed to load data.', allowRetry = true } = {}) {
  if (err?.auth || err?.status === 401) {
    clearWorkspaceState();
    showToast(err.message || 'Session expired. Please sign in again.', 'error');
    if (!isLocalDevMode()) {
      redirectToHubSignIn();
    }
    renderApp();
    return;
  }

  if (err?.status === 403) {
    const msg = err.message || 'Access denied.';
    state.attendanceData = null;
    state.accessErrorBanner = msg;
    showToast(msg, 'error');
    try {
      state.user = await api.me();
      if (hasStaffAccess(state.user)) {
        await loadTracks();
        if (allowRetry && getSelectedTrack()) {
          await loadActiveTabData({ allowRetry: false });
        }
      } else {
        state.tracks = [];
        state.attendanceData = null;
      }
    } catch (meErr) {
      if (meErr?.auth || meErr?.status === 401) {
        clearWorkspaceState();
        if (!isLocalDevMode()) redirectToHubSignIn();
      }
    }
    renderApp();
    return;
  }

  showToast(err?.message || fallbackMessage, 'error');
}

async function loadActiveTabData({ allowRetry = true } = {}) {
  if (!state.user || !hasStaffAccess(state.user)) return;
  const tab = state.workspace.tab;
  const track = getSelectedTrack();

  try {
    if (tab === 'attendance' || tab === 'missing') {
      await loadAttendanceForSelectedTrack();
    } else if (tab === 'sync') {
      await loadTracks();
      await loadAttendanceForSelectedTrack();
    } else if (tab === 'roster' && state.user.role === 'operations') {
      state.rosterData = await api.request('/api/roster');
    } else if (tab === 'warnings' && state.user.role === 'operations' && track) {
      const res = await api.request(`/api/tracks/${encodeURIComponent(track.id)}/deliveries`);
      state.deliveries = res.deliveries || [];
    } else if (tab === 'dismissal' && state.user.role === 'operations' && track) {
      const res = await api.request(`/api/tracks/${encodeURIComponent(track.id)}/dismissals`);
      state.dismissalReviews = res.reviews || [];
    } else if (tab === 'audit' && state.user.role === 'operations' && track) {
      const res = await api.request(`/api/tracks/${encodeURIComponent(track.id)}/audit`);
      state.auditLogs = res.logs || [];
    }
  } catch (err) {
    await handleApiFailure(err, { fallbackMessage: 'Failed to load data.', allowRetry });
  }
}

async function bootstrapWorkspace() {
  if (!hasStaffAccess(state.user)) {
    state.tracks = [];
    state.attendanceData = null;
    return;
  }
  try {
    await loadTracks();
    await loadActiveTabData();
  } catch (err) {
    await handleApiFailure(err, { fallbackMessage: 'Failed to load workspace.' });
  }
}

function renderTrackToolbarIfNeeded() {
  const tab = state.workspace.tab;
  if (tab === 'roster') return null;

  return renderAttendanceToolbar({
    tracks: state.tracks,
    selectedTrackId: getSelectedTrack()?.id || '',
    period: state.period,
    query: state.workspace.query,
    onTrackChange: async (trackId) => {
      state.accessErrorBanner = '';
      state.workspace = workspaceStore.save({ trackId });
      state.syncState.lastResult = null;
      state.syncState.firstImportDryRun = null;
      state.dispatchPreview = null;
      state.dismissalPreview = null;
      await loadActiveTabData();
      renderApp();
    },
    onSearchChange: async (query) => {
      state.workspace = workspaceStore.save({ query });
      if (state.workspace.tab === 'attendance' || state.workspace.tab === 'missing') {
        try {
          await loadAttendanceForSelectedTrack();
          renderApp();
        } catch (err) {
          await handleApiFailure(err, { fallbackMessage: 'Search failed.' });
        }
      }
    },
    onRefresh: async () => {
      try {
        state.accessErrorBanner = '';
        await loadTracks();
        await loadActiveTabData();
        renderApp();
        showToast('Refreshed.', 'success');
      } catch (err) {
        await handleApiFailure(err, { fallbackMessage: 'Refresh failed.' });
      }
    },
  });
}

function renderApp() {
  renderHeaderUser();
  renderBanners();
  renderNav();

  if (!els.main) return;
  els.main.innerHTML = '';

  if (!state.user) {
    els.main.append(renderSignIn());
    return;
  }

  if (!hasStaffAccess(state.user)) {
    els.main.append(renderNoStaffAccess());
    return;
  }

  const toolbar = renderTrackToolbarIfNeeded();
  if (toolbar) els.main.append(toolbar);

  const tab = state.workspace.tab;
  const track = getSelectedTrack();

  if (tab === 'attendance') {
    els.main.append(renderAttendanceView({
      data: state.attendanceData,
      query: state.workspace.query,
      onExportToast: (msg) => showToast(msg, 'success'),
    }));
  } else if (tab === 'missing') {
    els.main.append(renderMissingRecordsView({
      data: state.attendanceData,
      onExportToast: (msg) => showToast(msg, 'success'),
    }));
  } else if (tab === 'sync' && state.user.role === 'operations') {
    els.main.append(renderSyncAndTracksView({
      tracks: state.tracks,
      selectedTrack: track,
      attendanceData: state.attendanceData,
      config,
      syncState: state.syncState,
      onRunSync: async ({ refreshOnly, trackId, source, csvText, dryRun }) => {
        if (refreshOnly) {
          renderApp();
          return;
        }
        try {
          state.syncState.dryRun = Boolean(dryRun);
          if (source === 'csv') state.syncState.csvText = csvText || '';
          const res = await api.request(`/api/tracks/${encodeURIComponent(trackId)}/sync`, {
            method: 'POST',
            body: { source, csvText, dryRun },
          });
          state.syncState.lastResult = res;
          await loadTracks();
          await loadAttendanceForSelectedTrack();
          showToast(dryRun ? 'Dry-run sync completed.' : 'Track sync completed.', 'success');
        } catch (err) {
          showToast(err.message || 'Sync failed.', 'error');
        }
        renderApp();
      },
      onFirstImportDecision: async (trackId, payload) => {
        if (!payload.dryRun && payload.action === 'send_historical') {
          const ok = await confirmModal({
            title: 'Send Historical Warnings?',
            body: `Queue and dispatch historical absence warnings for ${payload.studentCodes.length} selected student(s)?`,
            confirmLabel: 'Send Warnings',
          });
          if (!ok) return;
        }
        try {
          const res = await api.request(`/api/tracks/${encodeURIComponent(trackId)}/first-import-decision`, {
            method: 'POST',
            body: payload,
          });
          if (payload.dryRun) {
            state.syncState.firstImportDryRun = res.dryRunPreview || res;
            showToast('First-import dry-run preview ready.', 'success');
          } else {
            state.syncState.firstImportDryRun = null;
            state.syncState.showFirstImport = false;
            await loadTracks();
            await loadAttendanceForSelectedTrack();
            showToast(
              payload.action === 'send_historical'
                ? `Historical warnings queued (${res.affectedCount ?? res.queued ?? 0}).`
                : `Marked ${res.affectedCount ?? res.suppressed ?? 0} student(s) as baseline.`,
              'success',
            );
          }
        } catch (err) {
          showToast(err.message || 'First-import decision failed.', 'error');
        }
        renderApp();
      },
      onFetchTabs: async (spreadsheetId) => {
        try {
          const res = await api.request(`/api/sheets/tabs?spreadsheetId=${encodeURIComponent(spreadsheetId)}`);
          state.syncState.discoveredTabs = res.tabs || [];
          showToast(`Found ${state.syncState.discoveredTabs.length} tab(s) in workbook.`, 'success');
        } catch (err) {
          showToast(err.message || 'Could not fetch workbook tabs.', 'error');
        }
        renderApp();
      },
      onCreateTrack: async (payload) => {
        try {
          const res = await api.request('/api/tracks', { method: 'POST', body: payload });
          await loadTracks();
          if (res.track?.id) {
            state.workspace = workspaceStore.save({ trackId: res.track.id });
          }
          await loadAttendanceForSelectedTrack();
          showToast(`Added track "${payload.name}".`, 'success');
        } catch (err) {
          showToast(err.message || 'Could not create track.', 'error');
        }
        renderApp();
      },
      onToggleTrack: async (trackId, patch) => {
        try {
          await api.request(`/api/tracks/${encodeURIComponent(trackId)}`, {
            method: 'PATCH',
            body: patch,
          });
          await loadTracks();
          showToast('Track updated.', 'success');
        } catch (err) {
          showToast(err.message || 'Track update failed.', 'error');
        }
        renderApp();
      },
    }));
  } else if (tab === 'roster' && state.user.role === 'operations') {
    els.main.append(renderRosterView({
      rosterData: state.rosterData,
      rosterState: state.rosterState,
      onPreviewRoster: async (csvText) => {
        try {
          state.rosterState.preview = await api.request('/api/roster/preview', {
            method: 'POST',
            body: { csvText },
          });
          showToast('Roster preview generated.', 'success');
        } catch (err) {
          showToast(err.message || 'Roster preview failed.', 'error');
        }
        renderApp();
      },
      onImportRoster: async (csvText, fileName) => {
        try {
          const res = await api.request('/api/roster/import', {
            method: 'POST',
            body: { csvText, fileName },
          });
          state.rosterState.preview = null;
          state.rosterData = await api.request('/api/roster');
          showToast(`Imported ${res.upsertedCount ?? res.importedCount ?? 0} roster record(s).`, 'success');
        } catch (err) {
          showToast(err.message || 'Roster import failed.', 'error');
        }
        renderApp();
      },
      onResolveIssue: async (issueId, payload) => {
        try {
          await api.request(`/api/roster/issues/${encodeURIComponent(issueId)}/resolve`, {
            method: 'POST',
            body: payload,
          });
          state.rosterData = await api.request('/api/roster');
          showToast('Roster issue resolved.', 'success');
        } catch (err) {
          showToast(err.message || 'Could not resolve issue.', 'error');
        }
        renderApp();
      },
    }));
  } else if (tab === 'warnings' && state.user.role === 'operations') {
    els.main.append(renderWarningsAndTemplatesView({
      track,
      deliveries: state.deliveries,
      dispatchPreview: state.dispatchPreview,
      onSaveTemplates: async (trackId, patch) => {
        try {
          await api.request(`/api/tracks/${encodeURIComponent(trackId)}`, {
            method: 'PATCH',
            body: patch,
          });
          await loadTracks();
          showToast('Templates and reply-to saved.', 'success');
        } catch (err) {
          showToast(err.message || 'Failed to save templates.', 'error');
        }
        renderApp();
      },
      onRunDryRunDispatch: async (trackId) => {
        try {
          state.dispatchPreview = await api.request(`/api/tracks/${encodeURIComponent(trackId)}/deliveries/dispatch`, {
            method: 'POST',
            body: { dryRun: true },
          });
          showToast('Dry-run email preview generated.', 'success');
        } catch (err) {
          showToast(err.message || 'Dry-run preview failed.', 'error');
        }
        renderApp();
      },
      onDispatchQueue: async (trackId) => {
        const ok = await confirmModal({
          title: 'Reconcile & Dispatch Warning Queue?',
          body: 'This will send queued absence warning emails to matched student addresses.',
          confirmLabel: 'Dispatch Emails',
        });
        if (!ok) return;
        try {
          const res = await api.request(`/api/tracks/${encodeURIComponent(trackId)}/deliveries/dispatch`, {
            method: 'POST',
            body: { dryRun: false },
          });
          state.dispatchPreview = null;
          const delivRes = await api.request(`/api/tracks/${encodeURIComponent(trackId)}/deliveries`);
          state.deliveries = delivRes.deliveries || [];
          showToast(`Dispatched: ${res.sent ?? 0} sent, ${res.withdrawn ?? 0} withdrawn, ${res.failed ?? 0} failed.`, 'success');
        } catch (err) {
          showToast(err.message || 'Dispatch failed.', 'error');
        }
        renderApp();
      },
    }));
  } else if (tab === 'dismissal' && state.user.role === 'operations') {
    els.main.append(renderDismissalView({
      track,
      reviews: state.dismissalReviews,
      dismissalPreview: state.dismissalPreview,
      onSavePolicy: async (trackId, patch) => {
        try {
          await api.request(`/api/tracks/${encodeURIComponent(trackId)}`, {
            method: 'PATCH',
            body: patch,
          });
          await loadTracks();
          const revRes = await api.request(`/api/tracks/${encodeURIComponent(trackId)}/dismissals`);
          state.dismissalReviews = revRes.reviews || [];
          showToast(
            patch.dismissal_threshold === null
              ? 'Dismissal threshold cleared (unset).'
              : `Dismissal threshold set to ${patch.dismissal_threshold} absences.`,
            'success',
          );
        } catch (err) {
          showToast(err.message || 'Failed to update dismissal policy.', 'error');
        }
        renderApp();
      },
      onDecideReview: async (reviewId, payload) => {
        if (!payload.dryRun && payload.decision === 'approve') {
          const ok = await confirmModal({
            title: 'Approve Student Dismissal?',
            body: 'Approving dismissal marks the student as dismissed for this track and queues their dismissal notice email.',
            confirmLabel: 'Approve Dismissal',
            danger: true,
          });
          if (!ok) return;
        }
        try {
          const res = await api.request(`/api/dismissals/${encodeURIComponent(reviewId)}/decide`, {
            method: 'POST',
            body: payload,
          });
          if (payload.dryRun) {
            state.dismissalPreview = res.dryRunPreview || res.dismissalEmail || res;
            showToast('Dismissal decision dry-run preview generated.', 'success');
          } else {
            state.dismissalPreview = null;
            if (track) {
              const revRes = await api.request(`/api/tracks/${encodeURIComponent(track.id)}/dismissals`);
              state.dismissalReviews = revRes.reviews || [];
            }
            showToast(`Review updated (${payload.decision}).`, 'success');
          }
        } catch (err) {
          showToast(err.message || 'Decision failed.', 'error');
        }
        renderApp();
      },
    }));
  } else if (tab === 'audit' && state.user.role === 'operations') {
    els.main.append(renderAuditView({
      track,
      logs: state.auditLogs,
    }));
  }
}

function promptSetPasswordModal() {
  return new Promise((resolve) => {
    if (!els.modal || typeof els.modal.showModal !== 'function') {
      resolve(false);
      return;
    }
    els.modal.innerHTML = `
      <form id="set-pw-form" class="stack">
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>Set Staff Password</h2>
        <p class="muted" style="margin:0;">Choose a password (minimum 6 characters) for your GDG Attendance Tracker account.</p>
        <label class="field">
          <span>New Password</span>
          <input id="new-pw-input" name="password" type="password" required minlength="6" autocomplete="new-password" placeholder="••••••••">
        </label>
        <div class="row-wrap" style="justify-content:flex-end;">
          <button id="cancel-set-pw" class="secondary" type="button">Cancel</button>
          <button id="save-set-pw" class="primary" type="submit">Save Password</button>
        </div>
      </form>
    `;
    const form = els.modal.querySelector('#set-pw-form');
    els.modal.querySelector('#cancel-set-pw')?.addEventListener('click', () => {
      els.modal.close('cancel');
      resolve(false);
    });
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = els.modal.querySelector('#save-set-pw');
      const pw = String(new FormData(form).get('password') || '');
      if (btn) btn.disabled = true;
      try {
        await api.setPassword(pw);
        showToast('Password updated.', 'success');
        els.modal.close('saved');
        resolve(true);
      } catch (err) {
        showToast(err.message || 'Failed to update password.', 'error');
        if (btn) btn.disabled = false;
      }
    });
    els.modal.showModal();
  });
}

async function init() {
  initTheme();
  if (els.backToHub && config.hubUrl) {
    els.backToHub.href = config.hubUrl;
  }

  api.onChange((nextSession) => {
    if (!nextSession && state.user) {
      clearWorkspaceState();
      if (!isLocalDevMode()) {
        redirectToHubSignIn();
      }
      renderApp();
    } else if (nextSession?.user && state.user && nextSession.user.user_id !== state.user.user_id) {
      state.user = nextSession.user;
      bootstrapWorkspace().catch(() => {}).finally(() => renderApp());
    }
  });

  let needsPasswordPrompt = false;
  if (api.isSupabaseAuth && globalThis.location?.hash) {
    const urlRes = api.consumeUrlSession(globalThis.location.hash);
    if (urlRes?.error) {
      showToast(urlRes.error, 'error');
    } else if (urlRes?.type === 'recovery' || urlRes?.type === 'invite') {
      needsPasswordPrompt = true;
    }
    try {
      globalThis.history?.replaceState(null, '', globalThis.location.pathname + globalThis.location.search);
    } catch { /* ignore history restrictions */ }
  }

  if (api.session?.token) {
    try {
      state.user = await api.me();
      if (hasStaffAccess(state.user)) {
        await bootstrapWorkspace();
      } else {
        state.tracks = [];
        state.attendanceData = null;
      }
    } catch (err) {
      clearWorkspaceState();
      if (err?.message) showToast(err.message, 'error');
      if (!isLocalDevMode() && !api.session?.token) {
        redirectToHubSignIn();
      }
    }
  } else if (!isLocalDevMode()) {
    redirectToHubSignIn();
  }
  renderApp();
  if (needsPasswordPrompt && state.user) {
    await promptSetPasswordModal();
  }
}

init();
