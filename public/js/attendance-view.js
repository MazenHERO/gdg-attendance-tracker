// Attendance & Missing Records views (for both Instructors and Operations).

import {
  downloadCsv,
  escapeHtml,
  formatCairoDate,
  formatCairoDateTime,
  renderStatusPill,
  toCsv,
} from './state.js';

function getHeldSessions(sessions = []) {
  return (Array.isArray(sessions) ? sessions : []).filter(
    (s) => String(s?.state || '').toLowerCase() === 'held',
  );
}

function getWarningInfo(student) {
  const delivery = student.warning_delivery || student.warningDelivery || null;
  const status = student.warning_status || delivery?.status || 'none';
  const sentAt = student.warning_sent_at || delivery?.sent_at || delivery?.queued_at || null;
  return { status, sentAt, delivery };
}

function getDismissalInfo(student) {
  const review = student.dismissal_review || student.dismissalReview || null;
  const reviewStatus = student.dismissal_status || student.dismissal_review_status || review?.status || null;
  const trackStatus = student.track_status || 'active';
  return { reviewStatus, trackStatus, review };
}

function getRosterInfo(student) {
  const email = student.roster_email || student.email || '';
  let rawStatus = student.roster_status || student.rosterStatus || student.email_status;
  if (!rawStatus) {
    if (student.roster_matched === true) rawStatus = 'valid';
    else if (student.roster_matched === false) rawStatus = 'unmatched';
    else rawStatus = email ? 'valid' : 'unmatched';
  }
  return { status: rawStatus, email };
}

function formatSessionItem(item) {
  if (!item) return { title: 'Session', date: '' };
  if (typeof item === 'string') return { title: item, date: '' };
  return {
    title: item.title || item.session_title || `Session ${item.col_index ?? ''}`.trim(),
    date: item.session_date || item.date || '',
  };
}

function renderSessionChips(items, variant = 'missed') {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '<span class="muted small">None</span>';
  return `<div class="chip-list">${list.map((item) => {
    const { title, date } = formatSessionItem(item);
    const datePart = date ? ` · ${formatCairoDate(date)}` : '';
    return `<span class="session-chip ${escapeHtml(variant)}">${escapeHtml(title)}${escapeHtml(datePart)}</span>`;
  }).join('')}</div>`;
}

function buildMissingIndex(data) {
  const summary = data?.missingRecordsSummary;
  const students = Array.isArray(data?.students) ? data.students : [];
  const heldSessions = getHeldSessions(data?.sessions);
  const byStudent = [];
  const sessionMap = new Map();

  for (const s of heldSessions) {
    const key = String(s.col_index ?? s.id ?? s.title);
    sessionMap.set(key, {
      col_index: s.col_index,
      title: s.title || `Session ${s.col_index ?? ''}`.trim(),
      session_date: s.session_date || '',
      students: [],
    });
  }

  for (const st of students) {
    const records = Array.isArray(st.missing_records) ? st.missing_records : [];
    if (records.length > 0) {
      byStudent.push({
        student_code: st.student_code,
        full_name: st.full_name,
        missing_count: records.length,
        records: records.map(formatSessionItem),
      });
      for (const rec of records) {
        const key = String(rec?.col_index ?? rec?.id ?? rec?.title ?? '');
        if (!sessionMap.has(key)) {
          const info = formatSessionItem(rec);
          sessionMap.set(key, {
            col_index: rec?.col_index ?? 9999,
            title: info.title,
            session_date: info.date,
            students: [],
          });
        }
        sessionMap.get(key).students.push({
          student_code: st.student_code,
          full_name: st.full_name,
        });
      }
    }
  }

  // Fallback if backend provided summary arrays directly and students had no missing_records field
  if (byStudent.length === 0 && Array.isArray(summary?.byStudent)) {
    for (const item of summary.byStudent) {
      byStudent.push({
        student_code: item.student_code,
        full_name: item.full_name,
        missing_count: Number(item.missing_count ?? item.records?.length ?? 0),
        records: (item.records || item.missing_sessions || []).map(formatSessionItem),
      });
    }
  }

  const bySession = Array.from(sessionMap.values())
    .filter((s) => s.students.length > 0)
    .sort((a, b) => Number(a.col_index ?? 0) - Number(b.col_index ?? 0));

  const totalCount = summary?.totalMissingRecords
    ?? summary?.total
    ?? byStudent.reduce((acc, s) => acc + s.missing_count, 0);

  return { byStudent, bySession, totalCount };
}

export function renderAttendanceToolbar({ tracks, selectedTrackId, period, query, onTrackChange, onSearchChange, onRefresh }) {
  const wrap = document.createElement('section');
  wrap.className = 'panel toolbar-panel';

  const trackOptions = (tracks || []).map((t) => {
    const selected = t.id === selectedTrackId ? 'selected' : '';
    const suffix = t.enabled ? '' : ' (disabled)';
    return `<option value="${escapeHtml(t.id)}" ${selected}>${escapeHtml(t.name)}${escapeHtml(suffix)}</option>`;
  }).join('');

  wrap.innerHTML = `
    <div class="toolbar-grid">
      <label class="field">
        <span>Track ${period?.name ? `· Period ${escapeHtml(period.name)}` : ''}</span>
        <select id="track-select" aria-label="Select track">
          ${trackOptions || '<option value="">No tracks available</option>'}
        </select>
      </label>
      <label class="field">
        <span>Search Student ID or Name</span>
        <input id="attendance-search" type="search" value="${escapeHtml(query || '')}" placeholder="e.g. 00142 or Sara Ahmed" autocomplete="off">
      </label>
      <div class="row-wrap">
        <button id="refresh-attendance-btn" class="secondary" type="button">Refresh</button>
      </div>
    </div>
  `;

  wrap.querySelector('#track-select')?.addEventListener('change', (e) => {
    onTrackChange?.(e.target.value);
  });

  let debounceTimer = null;
  wrap.querySelector('#attendance-search')?.addEventListener('input', (e) => {
    const next = e.target.value;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => onSearchChange?.(next), 220);
  });

  wrap.querySelector('#refresh-attendance-btn')?.addEventListener('click', () => {
    onRefresh?.();
  });

  return wrap;
}

export function renderTrackPausedBanner(track) {
  if (!track?.email_paused) return null;
  const banner = document.createElement('div');
  banner.className = 'banner danger';
  banner.setAttribute('role', 'alert');
  banner.innerHTML = `
    <div>
      <strong>Automated emails paused for ${escapeHtml(track.name || 'this track')}.</strong>
      <span>Sheet layout errors were detected during sync; warnings and dismissals are held until the sheet structure is fixed.</span>
      ${track.pause_reason ? `<div class="small" style="margin-top:4px;">Reason: <code>${escapeHtml(track.pause_reason)}</code></div>` : ''}
    </div>
  `;
  return banner;
}

function renderSummaryCards({ track, sessions, students, missingIndex }) {
  const threshold = Number(track?.warning_threshold || 4);
  const heldCount = getHeldSessions(sessions).length;
  const atThresholdCount = students.filter((s) => Number(s.absence_count || 0) >= threshold).length;
  const dismissedCount = students.filter((s) => s.track_status === 'dismissed').length;

  const section = document.createElement('section');
  section.className = 'summary-grid';
  section.setAttribute('aria-label', 'Track summary');
  section.innerHTML = `
    <div class="stat-card">
      <span class="stat-label">Students</span>
      <span class="stat-value">${escapeHtml(students.length)}</span>
    </div>
    <div class="stat-card">
      <span class="stat-label">Held Sessions</span>
      <span class="stat-value">${escapeHtml(heldCount)}</span>
    </div>
    <div class="stat-card ${atThresholdCount > 0 ? 'warn-card' : ''}">
      <span class="stat-label">At &ge;${escapeHtml(threshold)} Absences</span>
      <span class="stat-value">${escapeHtml(atThresholdCount)}</span>
    </div>
    <div class="stat-card ${missingIndex.totalCount > 0 ? 'warn-card' : ''}">
      <span class="stat-label">Missing Records</span>
      <span class="stat-value">${escapeHtml(missingIndex.totalCount)}</span>
    </div>
    <div class="stat-card ${dismissedCount > 0 ? 'danger-card' : ''}">
      <span class="stat-label">Dismissed</span>
      <span class="stat-value">${escapeHtml(dismissedCount)}</span>
    </div>
  `;
  return section;
}

export function renderAttendanceView({ data, query, onExportToast }) {
  const root = document.createDocumentFragment();
  if (!data?.track) {
    const empty = document.createElement('section');
    empty.className = 'panel';
    empty.innerHTML = '<p class="muted">Select an enabled track to inspect attendance.</p>';
    root.append(empty);
    return root;
  }

  const track = data.track;
  const students = Array.isArray(data.students) ? data.students : [];
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  const missingIndex = buildMissingIndex(data);
  const threshold = Number(track.warning_threshold || 4);

  root.append(renderSummaryCards({ track, sessions, students, missingIndex }));

  const panel = document.createElement('section');
  panel.className = 'panel stack';

  const lastSync = data.syncRuns?.[0] || data.recentSyncRuns?.[0];
  const lastSyncText = lastSync
    ? `Last sync: ${formatCairoDateTime(lastSync.finished_at || lastSync.started_at)} (${lastSync.source})`
    : (track.last_synced_at ? `Last sync: ${formatCairoDateTime(track.last_synced_at)}` : 'Not synced yet');

  panel.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>${escapeHtml(track.name)} · Student Attendance</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Showing ${escapeHtml(students.length)} student${students.length === 1 ? '' : 's'}${query ? ` matching "${escapeHtml(query)}"` : ''} · Warning threshold: ${escapeHtml(threshold)} absences · ${escapeHtml(lastSyncText)}
        </p>
      </div>
      <div class="row-wrap">
        <button id="export-attendance-csv" class="secondary small-btn" type="button" ${students.length === 0 ? 'disabled' : ''}>
          Export Filtered CSV
        </button>
      </div>
    </div>
  `;

  if (students.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = query
      ? 'No students matched your search filter in this track.'
      : 'No student attendance records synced yet for this track.';
    panel.append(empty);
    root.append(panel);
    return root;
  }

  // Desktop table
  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap desktop-table';
  tableWrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Student ID</th>
          <th>Full Name</th>
          <th>Absences</th>
          <th>Missed Held Sessions</th>
          <th>Warning Status</th>
          <th>Dismissal / Track</th>
          <th>Roster Email Match</th>
        </tr>
      </thead>
      <tbody>
        ${students.map((st) => {
          const warn = getWarningInfo(st);
          const dism = getDismissalInfo(st);
          const roster = getRosterInfo(st);
          const absCount = Number(st.absence_count || 0);
          return `
            <tr>
              <td><span class="student-id">${escapeHtml(st.student_code)}</span></td>
              <td>
                <strong>${escapeHtml(st.full_name)}</strong>
                <div class="small muted">
                  P: ${escapeHtml(st.present_count ?? 0)} · L: ${escapeHtml(st.late_count ?? 0)} · E: ${escapeHtml(st.excused_count ?? 0)}
                  ${Number(st.missing_count || 0) > 0 ? ` · Missing: ${escapeHtml(st.missing_count)}` : ''}
                </div>
              </td>
              <td>
                <strong class="${absCount >= threshold ? 'pill pill-failed' : 'pill pill-neutral'}">${escapeHtml(absCount)}</strong>
              </td>
              <td>${renderSessionChips(st.missed_sessions, 'missed')}</td>
              <td>
                ${renderStatusPill(warn.status)}
                ${warn.sentAt ? `<div class="small muted" style="margin-top:4px;">${escapeHtml(formatCairoDateTime(warn.sentAt))}</div>` : ''}
              </td>
              <td>
                <div class="stack" style="gap:4px;">
                  ${renderStatusPill(dism.trackStatus)}
                  ${dism.reviewStatus ? `<div>${renderStatusPill(dism.reviewStatus)}</div>` : ''}
                </div>
              </td>
              <td>
                ${renderStatusPill(roster.status)}
                ${roster.email ? `<div class="small muted" style="margin-top:4px;overflow-wrap:anywhere;">${escapeHtml(roster.email)}</div>` : ''}
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
  panel.append(tableWrap);

  // Mobile card list
  const mobileList = document.createElement('div');
  mobileList.className = 'mobile-card-list';
  mobileList.innerHTML = students.map((st) => {
    const warn = getWarningInfo(st);
    const dism = getDismissalInfo(st);
    const roster = getRosterInfo(st);
    const absCount = Number(st.absence_count || 0);
    return `
      <article class="record-card">
        <div class="record-card-head">
          <div>
            <div class="record-card-title">${escapeHtml(st.full_name)}</div>
            <div style="margin-top:4px;"><span class="student-id">${escapeHtml(st.student_code)}</span></div>
          </div>
          <span class="${absCount >= threshold ? 'pill pill-failed' : 'pill pill-neutral'}">${escapeHtml(absCount)} absent</span>
        </div>
        <div class="record-card-grid">
          <div>
            <span class="record-meta-label">Warning</span>
            ${renderStatusPill(warn.status)}
            ${warn.sentAt ? `<div class="small muted">${escapeHtml(formatCairoDateTime(warn.sentAt))}</div>` : ''}
          </div>
          <div>
            <span class="record-meta-label">Track / Dismissal</span>
            ${renderStatusPill(dism.trackStatus)}
            ${dism.reviewStatus ? `<div style="margin-top:3px;">${renderStatusPill(dism.reviewStatus)}</div>` : ''}
          </div>
          <div>
            <span class="record-meta-label">Roster Email</span>
            ${renderStatusPill(roster.status)}
            ${roster.email ? `<div class="small muted" style="overflow-wrap:anywhere;">${escapeHtml(roster.email)}</div>` : ''}
          </div>
          <div>
            <span class="record-meta-label">Breakdown</span>
            <span class="small">P:${escapeHtml(st.present_count ?? 0)} L:${escapeHtml(st.late_count ?? 0)} E:${escapeHtml(st.excused_count ?? 0)}</span>
          </div>
        </div>
        <div>
          <span class="record-meta-label" style="margin-bottom:4px;">Missed Held Sessions</span>
          ${renderSessionChips(st.missed_sessions, 'missed')}
        </div>
      </article>
    `;
  }).join('');
  panel.append(mobileList);

  panel.querySelector('#export-attendance-csv')?.addEventListener('click', () => {
    const headers = [
      'Student ID',
      'Full Name',
      'Absences',
      'Present',
      'Late',
      'Excused',
      'Missing',
      'Missed Sessions',
      'Warning Status',
      'Warning Timestamp',
      'Track Status',
      'Dismissal Review',
      'Roster Status',
      'Email',
    ];
    const rows = students.map((st) => {
      const warn = getWarningInfo(st);
      const dism = getDismissalInfo(st);
      const roster = getRosterInfo(st);
      const missedText = (st.missed_sessions || [])
        .map((m) => {
          const item = formatSessionItem(m);
          return item.date ? `${item.title} (${item.date})` : item.title;
        })
        .join('; ');
      return [
        st.student_code,
        st.full_name,
        st.absence_count ?? 0,
        st.present_count ?? 0,
        st.late_count ?? 0,
        st.excused_count ?? 0,
        st.missing_count ?? 0,
        missedText,
        warn.status,
        warn.sentAt ? formatCairoDateTime(warn.sentAt) : '',
        dism.trackStatus,
        dism.reviewStatus || '',
        roster.status,
        roster.email || '',
      ];
    });
    const slug = String(track.slug || track.name || 'track').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    downloadCsv(`gdg-attendance-${slug}.csv`, toCsv(headers, rows));
    onExportToast?.(`Exported ${rows.length} student row${rows.length === 1 ? '' : 's'} to CSV.`);
  });

  root.append(panel);
  return root;
}

export function renderMissingRecordsView({ data, onExportToast }) {
  const root = document.createDocumentFragment();
  if (!data?.track) {
    const empty = document.createElement('section');
    empty.className = 'panel';
    empty.innerHTML = '<p class="muted">Select an enabled track to review missing attendance records.</p>';
    root.append(empty);
    return root;
  }

  const track = data.track;
  const students = Array.isArray(data.students) ? data.students : [];
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  const missingIndex = buildMissingIndex(data);

  root.append(renderSummaryCards({ track, sessions, students, missingIndex }));

  const panel = document.createElement('section');
  panel.className = 'panel stack';
  panel.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>${escapeHtml(track.name)} · Missing Records on Held Sessions</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Blank ("Not recorded") cells on <strong>Held</strong> sessions are flagged below so instructors can fill them in the source Google Sheet.
        </p>
      </div>
      <div class="row-wrap">
        <button id="export-missing-csv" class="secondary small-btn" type="button" ${missingIndex.totalCount === 0 ? 'disabled' : ''}>
          Export Missing CSV
        </button>
      </div>
    </div>
  `;

  if (missingIndex.totalCount === 0) {
    const ok = document.createElement('div');
    ok.className = 'banner success';
    ok.innerHTML = '<span>All Held sessions have recorded marks for every listed student.</span>';
    panel.append(ok);
    root.append(panel);
    return root;
  }

  const groupWrap = document.createElement('div');
  groupWrap.className = 'grid-2';

  // Group 1: By Held Session
  const bySessionCard = document.createElement('div');
  bySessionCard.className = 'subcard';
  bySessionCard.innerHTML = `
    <h3>Grouped by Held Session (${escapeHtml(missingIndex.bySession.length)})</h3>
    ${missingIndex.bySession.map((sess) => `
      <div class="subcard" style="padding:11px 13px;">
        <div class="between-wrap">
          <strong>${escapeHtml(sess.title)}${sess.session_date ? ` · ${escapeHtml(formatCairoDate(sess.session_date))}` : ''}</strong>
          <span class="pill pill-in_review">${escapeHtml(sess.students.length)} blank</span>
        </div>
        <div class="chip-list">
          ${sess.students.map((st) => `
            <span class="session-chip missing">
              <span class="student-id" style="padding:1px 6px;font-size:.78rem;">${escapeHtml(st.student_code)}</span>
              ${escapeHtml(st.full_name)}
            </span>
          `).join('')}
        </div>
      </div>
    `).join('')}
  `;

  // Group 2: By Student
  const byStudentCard = document.createElement('div');
  byStudentCard.className = 'subcard';
  byStudentCard.innerHTML = `
    <h3>Grouped by Student (${escapeHtml(missingIndex.byStudent.length)})</h3>
    ${missingIndex.byStudent.map((st) => `
      <div class="subcard" style="padding:11px 13px;">
        <div class="between-wrap">
          <div>
            <strong>${escapeHtml(st.full_name)}</strong>
            <span class="student-id" style="margin-left:6px;">${escapeHtml(st.student_code)}</span>
          </div>
          <span class="pill pill-in_review">${escapeHtml(st.missing_count)} blank</span>
        </div>
        ${renderSessionChips(st.records, 'missing')}
      </div>
    `).join('')}
  `;

  groupWrap.append(bySessionCard, byStudentCard);
  panel.append(groupWrap);

  panel.querySelector('#export-missing-csv')?.addEventListener('click', () => {
    const headers = ['Student ID', 'Full Name', 'Session', 'Session Date'];
    const rows = [];
    for (const st of missingIndex.byStudent) {
      for (const rec of st.records) {
        rows.push([st.student_code, st.full_name, rec.title, rec.date || '']);
      }
    }
    const slug = String(track.slug || track.name || 'track').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    downloadCsv(`gdg-missing-records-${slug}.csv`, toCsv(headers, rows));
    onExportToast?.(`Exported ${rows.length} missing record${rows.length === 1 ? '' : 's'} to CSV.`);
  });

  root.append(panel);
  return root;
}
