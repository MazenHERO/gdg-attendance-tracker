// Operations-only views: Sync & Tracks, Roster, Warnings & Templates, Dismissal, and Audit.

import {
  escapeHtml,
  formatCairoDate,
  formatCairoDateTime,
  renderStatusPill,
} from './state.js';

function renderPreviewEmails(previewList) {
  const items = Array.isArray(previewList) ? previewList : [];
  if (items.length === 0) {
    return '<p class="muted small">No emails queued or eligible in this dry-run preview.</p>';
  }
  return `
    <div class="stack">
      ${items.map((item) => {
        const willSend = item.willSend ?? item.will_send ?? (item.action === 'send' || !item.skipReason);
        const reason = item.skipReason || item.skip_reason || item.reason || '';
        return `
          <div class="preview-email-box">
            <div class="between-wrap">
              <div>
                <span class="student-id">${escapeHtml(item.student_code || item.studentCode || '')}</span>
                <strong style="margin-left:6px;">${escapeHtml(item.full_name || item.fullName || '')}</strong>
                ${item.recipient_email || item.recipientEmail
                  ? `<span class="small muted" style="margin-left:6px;">&rarr; ${escapeHtml(item.recipient_email || item.recipientEmail)}</span>`
                  : ''}
              </div>
              ${renderStatusPill(willSend ? 'queued' : 'withdrawn', willSend ? 'Would Send' : 'Skipped')}
            </div>
            ${reason ? `<div class="small" style="color:var(--warn-ink);">Reason: ${escapeHtml(reason)}</div>` : ''}
            ${item.subject ? `<div class="small"><strong>Subject:</strong> ${escapeHtml(item.subject)}</div>` : ''}
            ${(item.body || item.text) ? `<pre class="preview-email-body">${escapeHtml(item.body || item.text)}</pre>` : ''}
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderFirstImportPanel({
  track,
  previewStudents,
  decisionDryRunResult,
  onSubmitDecision,
}) {
  const list = Array.isArray(previewStudents) ? previewStudents : [];
  const box = document.createElement('section');
  box.className = 'subcard highlight';
  box.innerHTML = `
    <div class="between-wrap">
      <div>
        <h3>First-Import Review Required · ${escapeHtml(track.name)}</h3>
        <p class="muted small" style="margin:0;">
          ${list.length} student${list.length === 1 ? '' : 's'} already reached &ge;${escapeHtml(track.warning_threshold || 4)} absences on initial import.
          Choose whether to send historical warnings or treat them as a baseline before enabling scheduled automation.
        </p>
      </div>
      ${track.first_import_reviewed
        ? renderStatusPill('completed', 'Reviewed')
        : renderStatusPill('in_review', 'Pending Decision')}
    </div>
  `;

  if (list.length > 0) {
    const tableWrap = document.createElement('div');
    tableWrap.className = 'table-wrap';
    tableWrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th><input type="checkbox" id="first-import-select-all" checked aria-label="Select all qualifying students"></th>
            <th>Student ID</th>
            <th>Name</th>
            <th>Absences</th>
            <th>Missed Sessions</th>
            <th>Roster Email</th>
          </tr>
        </thead>
        <tbody>
          ${list.map((st) => {
            const missed = (st.missed_sessions || []).map((m) => (typeof m === 'string' ? m : `${m.title || ''}${m.session_date ? ` (${m.session_date})` : ''}`)).join(', ');
            const rosterStatus = st.roster_status || st.email_status || (st.recipient_email || st.email ? 'valid' : 'unmatched');
            const emailAddr = st.recipient_email || st.email || st.roster_email || '';
            return `
              <tr>
                <td><input type="checkbox" class="first-import-student-cb" value="${escapeHtml(st.student_code)}" checked aria-label="Select ${escapeHtml(st.student_code)}"></td>
                <td><span class="student-id">${escapeHtml(st.student_code)}</span></td>
                <td>${escapeHtml(st.full_name)}</td>
                <td><strong>${escapeHtml(st.absence_count)}</strong></td>
                <td class="small">${escapeHtml(missed || '—')}</td>
                <td>
                  ${renderStatusPill(rosterStatus)}
                  ${emailAddr ? `<div class="small muted">${escapeHtml(emailAddr)}</div>` : ''}
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `;
    box.append(tableWrap);
  }

  const controls = document.createElement('div');
  controls.className = 'stack';
  controls.innerHTML = `
    <div class="row-wrap">
      <label class="check-field">
        <input type="checkbox" id="first-import-enable-auto" ${track.automation_enabled ? 'checked' : ''}>
        <span>Enable ongoing scheduled automation after decision</span>
      </label>
      <label class="check-field">
        <input type="checkbox" id="first-import-dry-run">
        <span>Dry-run preview only</span>
      </label>
    </div>
    <div class="row-wrap">
      <button id="btn-send-historical" class="primary" type="button">Send historical warnings</button>
      <button id="btn-skip-historical" class="secondary" type="button">Skip historical (mark as baseline)</button>
    </div>
  `;

  box.append(controls);

  if (decisionDryRunResult) {
    const dryBox = document.createElement('div');
    dryBox.className = 'subcard';
    dryBox.innerHTML = `
      <strong>First-Import Dry-Run Preview</strong>
      ${renderPreviewEmails(decisionDryRunResult.emails || decisionDryRunResult.items || decisionDryRunResult)}
    `;
    box.append(dryBox);
  }

  box.querySelector('#first-import-select-all')?.addEventListener('change', (e) => {
    const checked = e.target.checked;
    box.querySelectorAll('.first-import-student-cb').forEach((cb) => { cb.checked = checked; });
  });

  const collectPayload = (action) => {
    const selectedCodes = Array.from(box.querySelectorAll('.first-import-student-cb:checked')).map((cb) => cb.value);
    const enableAutomation = Boolean(box.querySelector('#first-import-enable-auto')?.checked);
    const dryRun = Boolean(box.querySelector('#first-import-dry-run')?.checked);
    return { action, studentCodes: selectedCodes, enableAutomation, dryRun };
  };

  box.querySelector('#btn-send-historical')?.addEventListener('click', () => {
    onSubmitDecision(collectPayload('send_historical'));
  });
  box.querySelector('#btn-skip-historical')?.addEventListener('click', () => {
    onSubmitDecision(collectPayload('skip_baseline'));
  });

  return box;
}

export function renderSyncAndTracksView({
  tracks,
  selectedTrack,
  attendanceData,
  config,
  syncState,
  onRunSync,
  onFirstImportDecision,
  onFetchTabs,
  onCreateTrack,
  onToggleTrack,
}) {
  const root = document.createDocumentFragment();
  const track = selectedTrack;

  // 1. Sync Panel
  const syncPanel = document.createElement('section');
  syncPanel.className = 'panel stack';
  syncPanel.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>Sync Attendance · ${escapeHtml(track?.name || 'No track selected')}</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Pull live data from the Google Sheet tab or upload/paste a CSV fallback. Use Dry-run mode to inspect changes without queuing emails.
        </p>
      </div>
    </div>
  `;

  if (track) {
    const syncForm = document.createElement('div');
    syncForm.className = 'stack';
    syncForm.innerHTML = `
      <div class="row-wrap">
        <label class="check-field">
          <input type="checkbox" id="sync-dry-run" ${syncState.dryRun ? 'checked' : ''}>
          <span>Dry-run mode (preview without writing changes or sending emails)</span>
        </label>
      </div>
      <div class="row-wrap">
        <button id="btn-sync-sheets" class="primary" type="button">Sync from Google Sheet</button>
      </div>
      <details class="subcard">
        <summary style="cursor:pointer;font-weight:700;">CSV Fallback Import for ${escapeHtml(track.name)}</summary>
        <div class="stack" style="margin-top:10px;">
          <label class="field">
            <span>Upload CSV file</span>
            <input id="sync-csv-file" type="file" accept=".csv,text/csv">
          </label>
          <label class="field">
            <span>Or paste CSV content</span>
            <textarea id="sync-csv-text" class="code-area" placeholder="Paste exported Google Sheet tab CSV here...">${escapeHtml(syncState.csvText || '')}</textarea>
          </label>
          <div class="row-wrap">
            <button id="btn-sync-csv" class="secondary" type="button">Run CSV Sync</button>
          </div>
        </div>
      </details>
    `;

    syncForm.querySelector('#sync-csv-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const area = syncForm.querySelector('#sync-csv-text');
      if (area) area.value = text;
    });

    syncForm.querySelector('#btn-sync-sheets')?.addEventListener('click', () => {
      const dryRun = Boolean(syncForm.querySelector('#sync-dry-run')?.checked);
      onRunSync({ trackId: track.id, source: 'google_sheets', dryRun });
    });

    syncForm.querySelector('#btn-sync-csv')?.addEventListener('click', () => {
      const dryRun = Boolean(syncForm.querySelector('#sync-dry-run')?.checked);
      const csvText = syncForm.querySelector('#sync-csv-text')?.value || '';
      onRunSync({ trackId: track.id, source: 'csv', csvText, dryRun });
    });

    syncPanel.append(syncForm);

    if (syncState.lastResult) {
      const res = syncState.lastResult;
      const run = res.syncRun || res.summary || res;
      const layoutErrors = run.layout_errors || res.layoutErrors || [];
      const resultBox = document.createElement('div');
      resultBox.className = `subcard ${run.status === 'paused_layout_error' ? 'warn-box' : ''}`;
      resultBox.innerHTML = `
        <div class="between-wrap">
          <strong>${(run.dry_run || res.dryRun) ? 'Dry-Run Sync Result' : 'Sync Result'}</strong>
          ${renderStatusPill(run.status || 'completed')}
        </div>
        <div class="small">
          Sessions: <strong>${escapeHtml(run.sessions_count ?? res.sessionsCount ?? res.summary?.sessionsCount ?? 0)}</strong> ·
          Students: <strong>${escapeHtml(run.students_count ?? res.studentsCount ?? res.summary?.studentsCount ?? 0)}</strong> ·
          Warnings queued: <strong>${escapeHtml(run.warnings_queued ?? res.warningsQueued ?? res.summary?.warningsQueued ?? 0)}</strong> ·
          Withdrawn: <strong>${escapeHtml(run.warnings_withdrawn ?? res.warningsWithdrawn ?? res.summary?.warningsWithdrawn ?? 0)}</strong>
        </div>
        ${Array.isArray(layoutErrors) && layoutErrors.length > 0 ? `
          <div class="small" style="color:var(--danger-ink);">
            <strong>Layout Errors:</strong>
            <ul>${layoutErrors.map((err) => `<li>${escapeHtml(typeof err === 'string' ? err : err.message || JSON.stringify(err))}</li>`).join('')}</ul>
          </div>
        ` : ''}
        ${res.dryRunPreview ? `<div><strong>Dry-Run Email Preview</strong>${renderPreviewEmails(res.dryRunPreview.emails || res.dryRunPreview)}</div>` : ''}
      `;
      syncPanel.append(resultBox);
    }

    // First-Import Preview Panel
    const previewList = syncState.lastResult?.firstImportPreview
      || attendanceData?.firstImportPreview
      || (attendanceData?.students || []).filter((s) => Number(s.absence_count || 0) >= Number(track.warning_threshold || 4));
    const shouldShowFirstImport = (!track.first_import_reviewed && track.first_import_completed)
      || Boolean(syncState.lastResult?.firstImportPreview?.length)
      || Boolean(syncState.showFirstImport);

    if (shouldShowFirstImport) {
      syncPanel.append(renderFirstImportPanel({
        track,
        previewStudents: previewList,
        decisionDryRunResult: syncState.firstImportDryRun,
        onSubmitDecision: (payload) => onFirstImportDecision(track.id, payload),
      }));
    } else if (track.first_import_completed) {
      const toggleWrap = document.createElement('div');
      toggleWrap.className = 'row-wrap';
      toggleWrap.innerHTML = '<button id="btn-show-first-import" class="quiet small-btn" type="button">Review First-Import Baseline List</button>';
      toggleWrap.querySelector('#btn-show-first-import')?.addEventListener('click', () => {
        syncState.showFirstImport = true;
        onRunSync({ refreshOnly: true });
      });
      syncPanel.append(toggleWrap);
    }
  } else {
    syncPanel.innerHTML += '<p class="muted">Create or select a track below to run syncs.</p>';
  }
  root.append(syncPanel);

  // 2. Tracks & Google Sheet Tabs Panel
  const tracksPanel = document.createElement('section');
  tracksPanel.className = 'panel stack';
  const defaultSheetId = track?.spreadsheet_id || config.googleSheetId || '';
  const hubBaseUrl = String(config?.hubUrl || 'https://mazenhero.github.io/gdg-aastmt-hub/').replace(/#.*$/, '');
  const manageInstructorsUrl = `${hubBaseUrl}#manage-instructors`;
  tracksPanel.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Tracks &amp; Google Sheet Tabs</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Enable additional tabs from the GDG workbook or register a sheet GID manually.
        </p>
      </div>
      <div class="row-wrap">
        <a class="btn secondary small-btn" href="${escapeHtml(manageInstructorsUrl)}" target="_blank" rel="noopener">Manage instructors</a>
        <button id="btn-fetch-tabs" class="secondary small-btn" type="button">Fetch Workbook Tabs</button>
      </div>
    </div>
    <div class="subcard between-wrap">
      <div>
        <strong>Instructor Access &amp; Invitations</strong>
        <p class="muted small" style="margin:2px 0 0;">
          Invite instructors and assign or revoke their track permissions in GDG Hub. Revocations take effect immediately.
        </p>
      </div>
      <a class="btn secondary small-btn" href="${escapeHtml(manageInstructorsUrl)}" target="_blank" rel="noopener">Manage instructors in GDG Hub</a>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Track</th>
            <th>Sheet GID</th>
            <th>Status</th>
            <th>Automation</th>
            <th>Last Synced</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${(tracks || []).map((t) => `
            <tr>
              <td>
                <strong>${escapeHtml(t.name)}</strong>
                <div class="small muted">${escapeHtml(t.slug)}</div>
                ${t.email_paused ? `<div class="small" style="color:var(--danger-ink);">Paused: ${escapeHtml(t.pause_reason || 'layout error')}</div>` : ''}
              </td>
              <td><span class="code-chip">${escapeHtml(t.sheet_gid)}</span></td>
              <td>${renderStatusPill(t.enabled ? 'active' : 'withdrawn', t.enabled ? 'Enabled' : 'Disabled')}</td>
              <td>${renderStatusPill(t.automation_enabled ? 'sent' : 'neutral', t.automation_enabled ? 'Auto On' : 'Manual')}</td>
              <td class="small">${escapeHtml(formatCairoDateTime(t.last_synced_at))}</td>
              <td>
                <div class="row-wrap">
                  <button class="secondary small-btn track-toggle-enabled" data-id="${escapeHtml(t.id)}" data-enabled="${t.enabled ? '1' : '0'}" type="button">
                    ${t.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button class="secondary small-btn track-toggle-auto" data-id="${escapeHtml(t.id)}" data-auto="${t.automation_enabled ? '1' : '0'}" type="button">
                    ${t.automation_enabled ? 'Pause Auto' : 'Enable Auto'}
                  </button>
                </div>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;

  if (Array.isArray(syncState.discoveredTabs)) {
    const tabsBox = document.createElement('div');
    tabsBox.className = 'subcard';
    const existingGids = new Set((tracks || []).map((t) => String(t.sheet_gid)));
    tabsBox.innerHTML = `
      <h3>Discovered Workbook Tabs (${escapeHtml(syncState.discoveredTabs.length)})</h3>
      ${syncState.discoveredTabs.length === 0
        ? '<p class="muted small">No tabs returned from the workbook.</p>'
        : `<div class="row-wrap">${syncState.discoveredTabs.map((tab) => {
            const gid = String(tab.sheetId ?? tab.sheetGid ?? tab.gid ?? tab.sheet_gid ?? '');
            const title = tab.title || tab.name || `Tab ${gid}`;
            const exists = Boolean(tab.alreadyImported) || existingGids.has(gid);
            return `
              <button class="${exists ? 'quiet' : 'secondary'} small-btn add-discovered-tab" data-name="${escapeHtml(title)}" data-gid="${escapeHtml(gid)}" type="button" ${exists ? 'disabled' : ''}>
                ${exists ? 'Added:' : '+ Add'} ${escapeHtml(title)} (${escapeHtml(gid)})
              </button>
            `;
          }).join('')}</div>`}
    `;
    tabsBox.querySelectorAll('.add-discovered-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        onCreateTrack({
          name: btn.dataset.name,
          sheetGid: btn.dataset.gid,
          spreadsheetId: defaultSheetId,
          enabled: true,
        });
      });
    });
    tracksPanel.append(tabsBox);
  }

  // Manual track add form
  const addForm = document.createElement('form');
  addForm.className = 'subcard';
  addForm.innerHTML = `
    <h3>Add Track Tab Manually</h3>
    <div class="grid-3">
      <label class="field">
        <span>Track Name</span>
        <input name="name" type="text" required placeholder="e.g. Flutter">
      </label>
      <label class="field">
        <span>Sheet Tab GID</span>
        <input name="sheetGid" type="text" required placeholder="e.g. 987654321">
      </label>
      <label class="field">
        <span>Spreadsheet ID</span>
        <input name="spreadsheetId" type="text" value="${escapeHtml(defaultSheetId)}" required>
      </label>
    </div>
    <div class="row-wrap">
      <label class="check-field">
        <input name="enabled" type="checkbox" checked>
        <span>Enable immediately</span>
      </label>
      <button class="primary" type="submit">Add Track Tab</button>
    </div>
  `;
  addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(addForm);
    onCreateTrack({
      name: String(fd.get('name') || '').trim(),
      sheetGid: String(fd.get('sheetGid') || '').trim(),
      spreadsheetId: String(fd.get('spreadsheetId') || '').trim(),
      enabled: Boolean(fd.get('enabled')),
    });
  });
  tracksPanel.append(addForm);

  tracksPanel.querySelector('#btn-fetch-tabs')?.addEventListener('click', () => {
    onFetchTabs(defaultSheetId);
  });
  tracksPanel.querySelectorAll('.track-toggle-enabled').forEach((btn) => {
    btn.addEventListener('click', () => {
      onToggleTrack(btn.dataset.id, { enabled: btn.dataset.enabled !== '1' });
    });
  });
  tracksPanel.querySelectorAll('.track-toggle-auto').forEach((btn) => {
    btn.addEventListener('click', () => {
      onToggleTrack(btn.dataset.id, { automation_enabled: btn.dataset.auto !== '1' });
    });
  });

  root.append(tracksPanel);
  return root;
}

export function renderRosterView({
  rosterData,
  rosterState,
  onPreviewRoster,
  onImportRoster,
  onResolveIssue,
}) {
  const root = document.createDocumentFragment();
  const roster = Array.isArray(rosterData?.roster) ? rosterData.roster : [];
  const allIssues = Array.isArray(rosterData?.issues) ? rosterData.issues : [];
  const issues = allIssues.filter((iss) => !iss.resolved);

  // 1. Roster Upload & Preview
  const uploadPanel = document.createElement('section');
  uploadPanel.className = 'panel stack';
  uploadPanel.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>Authorized Roster CSV Import</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Columns: <span class="code-chip">Student ID, Full Name, Email</span>. Student IDs are matched strictly as text (preserving leading zeros).
        </p>
      </div>
    </div>
    <div class="grid-2">
      <label class="field">
        <span>Upload Roster CSV</span>
        <input id="roster-csv-file" type="file" accept=".csv,text/csv">
      </label>
      <label class="field">
        <span>Source Label / File Name</span>
        <input id="roster-file-name" type="text" value="${escapeHtml(rosterState.fileName || 'roster.csv')}">
      </label>
    </div>
    <label class="field">
      <span>CSV Content</span>
      <textarea id="roster-csv-text" class="code-area" placeholder="Student ID,Full Name,Email&#10;00142,Sara Ahmed,sara@example.com">${escapeHtml(rosterState.csvText || '')}</textarea>
    </label>
    <div class="row-wrap">
      <button id="btn-preview-roster" class="secondary" type="button">Preview CSV</button>
      <button id="btn-import-roster" class="primary" type="button">Confirm Import</button>
    </div>
  `;

  uploadPanel.querySelector('#roster-csv-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    rosterState.fileName = file.name;
    rosterState.csvText = text;
    const nameInput = uploadPanel.querySelector('#roster-file-name');
    const textArea = uploadPanel.querySelector('#roster-csv-text');
    if (nameInput) nameInput.value = file.name;
    if (textArea) textArea.value = text;
  });

  const readInputs = () => {
    const csvText = uploadPanel.querySelector('#roster-csv-text')?.value || '';
    const fileName = uploadPanel.querySelector('#roster-file-name')?.value || 'roster.csv';
    rosterState.csvText = csvText;
    rosterState.fileName = fileName;
    return { csvText, fileName };
  };

  uploadPanel.querySelector('#btn-preview-roster')?.addEventListener('click', () => {
    const { csvText } = readInputs();
    onPreviewRoster(csvText);
  });
  uploadPanel.querySelector('#btn-import-roster')?.addEventListener('click', () => {
    const { csvText, fileName } = readInputs();
    onImportRoster(csvText, fileName);
  });

  if (rosterState.preview) {
    const prev = rosterState.preview;
    const rows = Array.isArray(prev.rows) ? prev.rows : [];
    const prevIssues = Array.isArray(prev.issues) ? prev.issues : [];
    const counts = prev.counts || {};
    const prevBox = document.createElement('div');
    prevBox.className = 'subcard highlight';
    prevBox.innerHTML = `
      <div class="between-wrap">
        <h3>Preview Summary</h3>
        <div class="row-wrap small">
          <span class="pill pill-valid">Valid: ${escapeHtml(counts.valid ?? rows.length)}</span>
          <span class="pill pill-missing_email">Issues: ${escapeHtml(counts.issues ?? prevIssues.length)}</span>
        </div>
      </div>
      ${prevIssues.length > 0 ? `
        <div class="banner warn">
          <div>
            <strong>Flagged Roster Issues (${escapeHtml(prevIssues.length)})</strong>
            <ul class="small" style="margin:4px 0 0;padding-left:18px;">
              ${prevIssues.map((iss) => `<li><span class="student-id">${escapeHtml(iss.student_code || iss.studentCode || '—')}</span> ${escapeHtml(iss.issue_type || iss.type || 'issue')}: ${escapeHtml(iss.details || iss.message || '')}</li>`).join('')}
            </ul>
          </div>
        </div>
      ` : ''}
      ${rows.length > 0 ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Student ID</th>
                <th>Full Name</th>
                <th>Email</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              ${rows.slice(0, 100).map((r) => `
                <tr>
                  <td><span class="student-id">${escapeHtml(r.student_code || r.studentCode)}</span></td>
                  <td>${escapeHtml(r.full_name || r.fullName)}</td>
                  <td>${escapeHtml(r.email || '—')}</td>
                  <td>${renderStatusPill(r.status || (r.email ? 'valid' : 'missing_email'))}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        ${rows.length > 100 ? `<p class="muted small">Showing first 100 of ${escapeHtml(rows.length)} parsed rows.</p>` : ''}
      ` : ''}
    `;
    uploadPanel.append(prevBox);
  }
  root.append(uploadPanel);

  // 2. Open Roster & Sheet Issues
  const issuesPanel = document.createElement('section');
  issuesPanel.className = 'panel stack';
  issuesPanel.innerHTML = `
    <div class="panel-head">
      <h2>Open Roster &amp; Sheet Issues (${escapeHtml(issues.length)})</h2>
    </div>
    ${issues.length === 0
      ? '<div class="banner success"><span>No open roster or sheet issues.</span></div>'
      : `<div class="stack">${issues.map((iss) => `
          <form class="subcard resolve-issue-form" data-id="${escapeHtml(iss.id)}">
            <div class="between-wrap">
              <div>
                <span class="student-id">${escapeHtml(iss.student_code || 'No ID')}</span>
                <strong style="margin-left:6px;">${escapeHtml(iss.full_name || 'Unknown')}</strong>
              </div>
              ${renderStatusPill('missing_email', iss.issue_type)}
            </div>
            <p class="small muted" style="margin:0;">${escapeHtml(iss.details)}</p>
            <div class="grid-3">
              <label class="field">
                <span>Student ID</span>
                <input name="studentCode" type="text" value="${escapeHtml(iss.student_code || '')}" required>
              </label>
              <label class="field">
                <span>Full Name</span>
                <input name="fullName" type="text" value="${escapeHtml(iss.full_name || '')}" required>
              </label>
              <label class="field">
                <span>Verified Email</span>
                <input name="email" type="email" placeholder="student@example.com" required>
              </label>
            </div>
            <div class="row-wrap">
              <button class="primary small-btn" type="submit">Resolve Email</button>
            </div>
          </form>
        `).join('')}</div>`}
  `;
  issuesPanel.querySelectorAll('.resolve-issue-form').forEach((form) => {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      onResolveIssue(form.dataset.id, {
        studentCode: String(fd.get('studentCode') || '').trim(),
        fullName: String(fd.get('fullName') || '').trim(),
        email: String(fd.get('email') || '').trim(),
      });
    });
  });
  root.append(issuesPanel);

  // 3. Stored Roster Table
  const listPanel = document.createElement('section');
  listPanel.className = 'panel stack';
  listPanel.innerHTML = `
    <div class="panel-head">
      <h2>Authorized Roster (${escapeHtml(roster.length)})</h2>
    </div>
    ${roster.length === 0
      ? '<p class="muted">No authorized roster entries uploaded yet.</p>'
      : `<div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Student ID</th>
                <th>Full Name</th>
                <th>Email</th>
                <th>Status</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              ${roster.map((r) => `
                <tr>
                  <td><span class="student-id">${escapeHtml(r.student_code)}</span></td>
                  <td>${escapeHtml(r.full_name)}</td>
                  <td>${escapeHtml(r.email || '—')}</td>
                  <td>${renderStatusPill(r.status)}</td>
                  <td class="small">${escapeHtml(formatCairoDateTime(r.updated_at))}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>`}
  `;
  root.append(listPanel);

  return root;
}

export function renderWarningsAndTemplatesView({
  track,
  deliveries,
  dispatchPreview,
  onSaveTemplates,
  onRunDryRunDispatch,
  onDispatchQueue,
}) {
  const root = document.createDocumentFragment();
  if (!track) {
    const empty = document.createElement('section');
    empty.className = 'panel';
    empty.innerHTML = '<p class="muted">Select a track to manage templates and warning deliveries.</p>';
    root.append(empty);
    return root;
  }

  // 1. Templates Editor
  const tplPanel = document.createElement('section');
  tplPanel.className = 'panel stack';
  tplPanel.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>Warning &amp; Dismissal Email Templates · ${escapeHtml(track.name)}</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Available placeholders:
          <span class="code-chip">{{first_name}}</span>
          <span class="code-chip">{{track}}</span>
          <span class="code-chip">{{absence_count}}</span>
          <span class="code-chip">{{missed_sessions}}</span>
          <span class="code-chip">{{reply_to}}</span>
        </p>
      </div>
    </div>
    <form id="template-form" class="stack">
      <div class="grid-2">
        <label class="field">
          <span>Reply-To Email</span>
          <input name="reply_to_email" type="email" value="${escapeHtml(track.reply_to_email || '')}" required>
        </label>
        <label class="field">
          <span>Warning Threshold (absences)</span>
          <input name="warning_threshold" type="number" min="1" max="100" value="${escapeHtml(track.warning_threshold ?? 4)}" required>
        </label>
      </div>
      <div class="grid-2">
        <div class="subcard">
          <h3>Attendance Warning Email</h3>
          <label class="field">
            <span>Warning Subject Template</span>
            <input name="warning_subject_template" type="text" value="${escapeHtml(track.warning_subject_template || '')}" required>
          </label>
          <label class="field">
            <span>Warning Body Template</span>
            <textarea name="warning_body_template" rows="8" required>${escapeHtml(track.warning_body_template || '')}</textarea>
          </label>
        </div>
        <div class="subcard">
          <h3>Dismissal Notice Email</h3>
          <label class="field">
            <span>Dismissal Subject Template</span>
            <input name="dismissal_subject_template" type="text" value="${escapeHtml(track.dismissal_subject_template || '')}" required>
          </label>
          <label class="field">
            <span>Dismissal Body Template</span>
            <textarea name="dismissal_body_template" rows="8" required>${escapeHtml(track.dismissal_body_template || '')}</textarea>
          </label>
        </div>
      </div>
      <div class="row-wrap">
        <button class="primary" type="submit">Save Templates &amp; Reply-To</button>
      </div>
    </form>
  `;

  tplPanel.querySelector('#template-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    onSaveTemplates(track.id, {
      reply_to_email: String(fd.get('reply_to_email') || '').trim(),
      warning_threshold: Number(fd.get('warning_threshold') || 4),
      warning_subject_template: String(fd.get('warning_subject_template') || ''),
      warning_body_template: String(fd.get('warning_body_template') || ''),
      dismissal_subject_template: String(fd.get('dismissal_subject_template') || ''),
      dismissal_body_template: String(fd.get('dismissal_body_template') || ''),
    });
  });
  root.append(tplPanel);

  // 2. Dispatch Controls & Dry-Run Preview
  const dispatchPanel = document.createElement('section');
  dispatchPanel.className = 'panel stack';
  dispatchPanel.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Delivery Queue &amp; Dry-Run Preview</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Reconciles uncertain deliveries, withdraws queued emails for students whose absences dropped below threshold, and previews or dispatches emails.
        </p>
      </div>
      <div class="row-wrap">
        <button id="btn-dry-run-dispatch" class="secondary" type="button">Run Dry-Run Preview</button>
        <button id="btn-dispatch-queue" class="primary" type="button" ${track.email_paused ? 'disabled' : ''}>Reconcile &amp; Dispatch Queue</button>
      </div>
    </div>
  `;

  if (dispatchPreview) {
    const previewBox = document.createElement('div');
    previewBox.className = 'subcard highlight';
    const reconciledCount = dispatchPreview.reconciled
      ?? ((dispatchPreview.reconciledSent ?? 0) + (dispatchPreview.reconciledReset ?? 0));
    previewBox.innerHTML = `
      <div class="between-wrap">
        <h3>Dry-Run Dispatch Preview</h3>
        <span class="small muted">
          Reconciled: ${escapeHtml(reconciledCount)} · Withdrawn: ${escapeHtml(dispatchPreview.withdrawn ?? 0)}
        </span>
      </div>
      ${renderPreviewEmails(dispatchPreview.dryRunPreview?.emails || dispatchPreview.dryRunPreview || [])}
    `;
    dispatchPanel.append(previewBox);
  }

  dispatchPanel.querySelector('#btn-dry-run-dispatch')?.addEventListener('click', () => {
    onRunDryRunDispatch(track.id);
  });
  dispatchPanel.querySelector('#btn-dispatch-queue')?.addEventListener('click', () => {
    onDispatchQueue(track.id);
  });

  // Delivery Audit Table
  const list = Array.isArray(deliveries) ? deliveries : [];
  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  tableWrap.innerHTML = list.length === 0
    ? '<p class="muted" style="padding:14px;">No email deliveries logged for this track yet.</p>'
    : `
      <table>
        <thead>
          <tr>
            <th>Kind</th>
            <th>Student ID</th>
            <th>Recipient Email</th>
            <th>Status</th>
            <th>Sent / Updated</th>
            <th>Error / Withdrawn Reason</th>
          </tr>
        </thead>
        <tbody>
          ${list.map((d) => `
            <tr>
              <td><span class="badge">${escapeHtml(d.email_kind)}</span></td>
              <td><span class="student-id">${escapeHtml(d.student_code)}</span></td>
              <td class="small">${escapeHtml(d.recipient_email)}</td>
              <td>${renderStatusPill(d.status)}</td>
              <td class="small">${escapeHtml(formatCairoDateTime(d.sent_at || d.queued_at))}</td>
              <td class="small">${escapeHtml(d.last_error || d.withdrawn_reason || '—')}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  dispatchPanel.append(tableWrap);
  root.append(dispatchPanel);

  return root;
}

export function renderDismissalView({
  track,
  reviews,
  dismissalPreview,
  onSavePolicy,
  onDecideReview,
}) {
  const root = document.createDocumentFragment();
  if (!track) {
    const empty = document.createElement('section');
    empty.className = 'panel';
    empty.innerHTML = '<p class="muted">Select a track to manage dismissal policy and review queue.</p>';
    root.append(empty);
    return root;
  }

  const isUnset = track.dismissal_threshold === null || track.dismissal_threshold === undefined;

  // 1. Policy Card
  const policyPanel = document.createElement('section');
  policyPanel.className = 'panel stack';
  policyPanel.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>Dismissal Policy · ${escapeHtml(track.name)}</h2>
      </div>
      ${renderStatusPill(isUnset ? 'neutral' : 'active', isUnset ? 'Threshold Unset' : `Threshold: ${track.dismissal_threshold} Absences`)}
    </div>
    ${isUnset ? `
      <div class="banner warn">
        <span><strong>Unset — dismissal review disabled until chapter supplies policy.</strong></span>
      </div>
    ` : ''}
    <form id="dismissal-policy-form" class="row-wrap" style="align-items:end;">
      <label class="field" style="max-width:260px;">
        <span>Dismissal Threshold (&ge; ${escapeHtml(track.warning_threshold || 4)} absences)</span>
        <input name="dismissal_threshold" type="number" min="${escapeHtml(track.warning_threshold || 4)}" max="100" value="${isUnset ? '' : escapeHtml(track.dismissal_threshold)}" placeholder="Unset">
      </label>
      <button class="primary" type="submit">Save Dismissal Threshold</button>
      <button id="btn-clear-dismissal-threshold" class="secondary" type="button" ${isUnset ? 'disabled' : ''}>Clear Threshold (Unset)</button>
    </form>
  `;

  policyPanel.querySelector('#dismissal-policy-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = String(new FormData(e.target).get('dismissal_threshold') || '').trim();
    onSavePolicy(track.id, { dismissal_threshold: raw === '' ? null : Number(raw) });
  });
  policyPanel.querySelector('#btn-clear-dismissal-threshold')?.addEventListener('click', () => {
    onSavePolicy(track.id, { dismissal_threshold: null });
  });
  root.append(policyPanel);

  // 2. Review Queue
  const queuePanel = document.createElement('section');
  queuePanel.className = 'panel stack';
  const list = Array.isArray(reviews) ? reviews : [];
  queuePanel.innerHTML = `
    <div class="panel-head">
      <h2>Dismissal Review Queue (${escapeHtml(list.length)})</h2>
    </div>
  `;

  if (dismissalPreview) {
    const prevBox = document.createElement('div');
    prevBox.className = 'subcard highlight';
    prevBox.innerHTML = `
      <strong>Dismissal Decision Dry-Run Preview</strong>
      ${renderPreviewEmails([dismissalPreview])}
    `;
    queuePanel.append(prevBox);
  }

  if (list.length === 0) {
    queuePanel.innerHTML += '<p class="muted">No dismissal reviews queued for this track.</p>';
  } else {
    const cards = document.createElement('div');
    cards.className = 'stack';
    for (const rev of list) {
      const missed = Array.isArray(rev.missed_sessions_snapshot) ? rev.missed_sessions_snapshot : [];
      const card = document.createElement('form');
      card.className = 'subcard';
      const isActionable = rev.status === 'in_review' || rev.status === 'deferred';
      card.innerHTML = `
        <div class="between-wrap">
          <div>
            <span class="student-id">${escapeHtml(rev.student_code)}</span>
            <strong style="margin-left:6px;">${escapeHtml(rev.full_name || rev.student_name || '')}</strong>
          </div>
          ${renderStatusPill(rev.status)}
        </div>
        <div class="grid-3 small">
          <div>
            <span class="record-meta-label">Warning Sent</span>
            <span>${escapeHtml(formatCairoDateTime(rev.warning_sent_at))}</span>
          </div>
          <div>
            <span class="record-meta-label">Total Absences</span>
            <strong>${escapeHtml(rev.current_absence_count ?? rev.absence_count_at_open)}</strong>
          </div>
          <div>
            <span class="record-meta-label">Opened</span>
            <span>${escapeHtml(formatCairoDateTime(rev.created_at))}</span>
          </div>
        </div>
        <div>
          <span class="record-meta-label" style="margin-bottom:4px;">Missed Held Sessions</span>
          <div class="chip-list">
            ${missed.length === 0
              ? '<span class="muted small">None recorded</span>'
              : missed.map((m) => {
                  const title = typeof m === 'string' ? m : (m.title || 'Session');
                  const date = typeof m === 'object' && m?.session_date ? ` · ${formatCairoDate(m.session_date)}` : '';
                  return `<span class="session-chip missed">${escapeHtml(title)}${escapeHtml(date)}</span>`;
                }).join('')}
          </div>
        </div>
        ${rev.decision_note ? `<div class="small"><strong>Last Note:</strong> ${escapeHtml(rev.decision_note)} ${rev.decided_at ? `(${escapeHtml(formatCairoDateTime(rev.decided_at))})` : ''}</div>` : ''}
        ${isActionable ? `
          <label class="field">
            <span>Decision Note (required)</span>
            <input name="note" type="text" required placeholder="Explain approval, deferral, or dismissal of review...">
          </label>
          <div class="row-wrap">
            <label class="check-field">
              <input name="dryRun" type="checkbox">
              <span>Dry-run preview</span>
            </label>
          </div>
          <div class="row-wrap">
            <button class="danger-btn small-btn decide-btn" data-decision="approve" type="button">Approve Dismissal</button>
            <button class="warn-btn small-btn decide-btn" data-decision="defer" type="button">Defer</button>
            <button class="secondary small-btn decide-btn" data-decision="dismiss" type="button">Dismiss Review</button>
          </div>
        ` : ''}
      `;

      card.querySelectorAll('.decide-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const noteInput = card.querySelector('input[name="note"]');
          const note = String(noteInput?.value || '').trim();
          if (!note) {
            noteInput?.reportValidity();
            return;
          }
          const dryRun = Boolean(card.querySelector('input[name="dryRun"]')?.checked);
          onDecideReview(rev.id, { decision: btn.dataset.decision, note, dryRun });
        });
      });

      cards.append(card);
    }
    queuePanel.append(cards);
  }
  root.append(queuePanel);

  return root;
}

export function renderAuditView({ track, logs }) {
  const panel = document.createElement('section');
  panel.className = 'panel stack';
  const list = Array.isArray(logs) ? logs : [];

  panel.innerHTML = `
    <div class="panel-head">
      <div>
        <div class="spectrum"><i></i><i></i><i></i><i></i></div>
        <h2>Audit Trail${track ? ` · ${escapeHtml(track.name)}` : ''}</h2>
        <p class="muted small" style="margin:4px 0 0;">
          Append-only record of syncs, policy changes, emails sent or withdrawn, and dismissal decisions.
        </p>
      </div>
    </div>
    ${list.length === 0
      ? '<p class="muted">No audit events logged yet.</p>'
      : `<div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time (Cairo)</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              ${list.map((entry) => {
                const actorText = entry.actor_name || entry.actor_email || entry.actor || 'System';
                const detailsText = typeof entry.details === 'string'
                  ? entry.details
                  : JSON.stringify(entry.details || {});
                return `
                  <tr>
                    <td class="small" style="white-space:nowrap;">${escapeHtml(formatCairoDateTime(entry.created_at))}</td>
                    <td class="small">${escapeHtml(actorText)}</td>
                    <td><span class="badge">${escapeHtml(entry.action)}</span></td>
                    <td class="small"><code style="overflow-wrap:anywhere;">${escapeHtml(detailsText)}</code></td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>`}
  `;
  return panel;
}
