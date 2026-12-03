// Shared HTML escaping, Cairo date formatting, CSV export, status pills, and workspace persistence.

const WORKSPACE_KEY = 'gdg-attendance-tracker:workspace';
const CAIRO_TZ = 'Africa/Cairo';

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const workspaceStore = {
  load() {
    try {
      const parsed = JSON.parse(globalThis.localStorage?.getItem(WORKSPACE_KEY) || '{}');
      return {
        tab: typeof parsed.tab === 'string' ? parsed.tab : 'attendance',
        trackId: typeof parsed.trackId === 'string' ? parsed.trackId : '',
        query: typeof parsed.query === 'string' ? parsed.query : '',
      };
    } catch {
      return { tab: 'attendance', trackId: '', query: '' };
    }
  },
  save(patch) {
    const next = { ...this.load(), ...patch };
    try {
      globalThis.localStorage?.setItem(WORKSPACE_KEY, JSON.stringify(next));
    } catch { /* ignore private-mode storage failures */ }
    return next;
  },
};

export function formatCairoDateTime(iso) {
  if (!iso) return '—';
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return String(iso);
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: CAIRO_TZ,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(dt);
  } catch {
    return String(iso);
  }
}

export function formatCairoDate(dateStr) {
  if (!dateStr) return '—';
  const raw = String(dateStr).trim();
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    try {
      const [, y, m, d] = isoMatch;
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'UTC',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      }).format(new Date(Date.UTC(Number(y), Number(m) - 1, Number(d))));
    } catch {
      return raw;
    }
  }
  return raw;
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function toCsv(headers, rows) {
  const lines = [];
  if (Array.isArray(headers) && headers.length > 0) {
    lines.push(headers.map(escapeCsvCell).join(','));
  }
  for (const row of rows || []) {
    lines.push((Array.isArray(row) ? row : []).map(escapeCsvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function downloadCsv(filename, csvText) {
  const blob = new Blob(['\uFEFF', csvText], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const STATUS_LABELS = {
  sent: 'Sent',
  queued: 'Queued',
  sending: 'Sending',
  uncertain: 'Uncertain',
  failed: 'Failed',
  withdrawn: 'Withdrawn',
  suppressed_baseline: 'Baseline Skipped',
  in_review: 'In Review',
  deferred: 'Deferred',
  approved: 'Approved',
  dismissed: 'Dismissed',
  review_dismissed: 'Review Dismissed',
  active: 'Active',
  valid: 'Matched',
  matched: 'Matched',
  missing_email: 'Missing Email',
  conflicting: 'Conflicting Roster',
  unmatched: 'Not in Roster',
  completed: 'Completed',
  paused_layout_error: 'Paused (Layout Error)',
  none: 'None',
};

export function formatStatusLabel(status) {
  if (!status) return 'None';
  const key = String(status).trim().toLowerCase();
  return STATUS_LABELS[key] || String(status).replace(/_/g, ' ');
}

export function renderStatusPill(status, customLabel = null) {
  const raw = String(status || 'none').trim().toLowerCase();
  const safeClass = raw.replace(/[^a-z0-9_]/g, '_');
  const label = customLabel ?? formatStatusLabel(raw);
  return `<span class="pill pill-${escapeHtml(safeClass)}">${escapeHtml(label)}</span>`;
}
