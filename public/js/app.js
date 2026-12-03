// Main entry point for the GDG Attendance Tracker staff dashboard.

import { createApiClient } from './api.js';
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
  hubUrl: 'https://mazenhero.github.io/gdg-aastmt-hub/',
  environment: 'Production',
  googleSheetId: '1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50',
  defaultTrackGid: '1378167026',
  ...(globalThis.ATTENDANCE_CONFIG || {}),
  ...(globalThis.__APP_CONFIG__ || {}),
};

const api = createApiClient({ baseUrl: config.apiUrl });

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
  loading: false,
};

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
  els.headerUser.hidden = false;
  els.headerUser.innerHTML = `
    <span class="small" style="font-weight:600;">${escapeHtml(state.user.display_name || state.user.email)}</span>
    <span class="role-pill">${escapeHtml(state.user.role || 'staff')}</span>
    <button id="signout-btn" class="quiet small-btn" type="button">Sign out</button>
  `;
  els.headerUser.querySelector('#signout-btn')?.addEventListener('click', async () => {
    await api.signOut();
    state.user = null;
    state.attendanceData = null;
    renderApp();
  });
}

function renderBanners() {
  if (!els.banners) return;
  els.banners.innerHTML = '';

  if (config.environment === 'Local dev' || config.devMode) {
    const devBanner = document.createElement('div');
    devBanner.className = 'banner warn';
    devBanner.innerHTML = '<span><strong>Local dev mode</strong> — connected to local server with dev auth helpers enabled.</span>';
    els.banners.append(devBanner);
  }

  const selectedTrack = getSelectedTrack();
  if (state.user && selectedTrack?.email_paused) {
    const pausedBanner = renderTrackPausedBanner(selectedTrack);
    if (pausedBanner) els.banners.append(pausedBanner);
  }
}

function renderNav() {
  if (!els.nav) return;
  if (!state.user) {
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

function renderSignIn() {
  const card = document.createElement('section');
  card.className = 'panel auth-card stack';
  const showDevQuickFill = config.environment === 'Local dev' || Boolean(config.devMode);
  const devAccounts = Array.isArray(config.devAccounts) && config.devAccounts.length > 0
    ? config.devAccounts.filter((a) => a.role)
    : [
        { email: 'ops@gdg.test', name: 'Nadia (operations)', role: 'operations' },
        { email: 'instructor@gdg.test', name: 'Karim (instructor)', role: 'instructor' },
      ];

  card.innerHTML = `
    <div>
      <div class="spectrum"><i></i><i></i><i></i><i></i></div>
      <h1>Staff Sign In</h1>
      <p class="muted" style="margin:0;">
        Sign in with your GDG AASTMT staff account to review track attendance, missing records, and automated warnings.
      </p>
    </div>
    <form id="signin-form" class="stack">
      <label class="field">
        <span>Email</span>
        <input id="signin-email" name="email" type="email" autocomplete="username" required placeholder="staff@gdg-aastmt.example">
      </label>
      <label class="field">
        <span>Password</span>
        <input id="signin-password" name="password" type="password" autocomplete="current-password" required placeholder="••••••••">
      </label>
      <button id="signin-submit" class="primary" type="submit">Sign In</button>
    </form>
    ${showDevQuickFill ? `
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
    ` : ''}
  `;

  if (showDevQuickFill) {
    card.querySelectorAll('.dev-fill-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        card.querySelector('#signin-email').value = btn.dataset.email || '';
        card.querySelector('#signin-password').value = 'attendance-demo';
      });
    });
  }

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

async function loadActiveTabData() {
  if (!state.user) return;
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
    if (err.auth) {
      state.user = null;
    }
    showToast(err.message || 'Failed to load data.', 'error');
  }
}

async function bootstrapWorkspace() {
  await loadTracks();
  await loadActiveTabData();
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
        await loadAttendanceForSelectedTrack().catch((err) => showToast(err.message, 'error'));
        renderApp();
      }
    },
    onRefresh: async () => {
      await loadTracks().catch((err) => showToast(err.message, 'error'));
      await loadActiveTabData();
      renderApp();
      showToast('Refreshed.', 'success');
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

async function init() {
  initTheme();
  if (els.backToHub && config.hubUrl) {
    els.backToHub.href = config.hubUrl;
  }

  if (api.session?.token) {
    try {
      state.user = await api.me();
      await bootstrapWorkspace();
    } catch {
      state.user = null;
    }
  }
  renderApp();
}

init();
