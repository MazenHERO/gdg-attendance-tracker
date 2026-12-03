import { parseCsvGrid, parseAuthorizedRosterCsv } from '../import/csv.js';
import { parseTrackGrid } from '../import/workbook-parser.js';
import { normalizeMark, evaluateStudentAttendance } from '../core/attendance.js';
import { buildWarningEmail, buildDismissalEmail } from '../email/template.js';

const DEFAULT_SPREADSHEET_ID = '1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50';
const STUDENT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function slugify(text) {
  const base = String(text ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'track';
}

function getMarkEntry(marksByCol, colIndex) {
  if (!marksByCol) return '';
  if (marksByCol instanceof Map) {
    return marksByCol.get(colIndex) ?? marksByCol.get(String(colIndex)) ?? '';
  }
  if (Array.isArray(marksByCol)) {
    const found = marksByCol.find((m) => Number(m?.col_index ?? m?.colIndex) === Number(colIndex));
    return found ? (found.raw_mark ?? found.raw ?? '') : '';
  }
  return marksByCol[colIndex] ?? marksByCol[String(colIndex)] ?? '';
}

function toEvalFields(evalResult) {
  return {
    absenceCount: Number(evalResult?.absenceCount ?? evalResult?.absence_count ?? 0),
    heldSessionsCount: Number(evalResult?.heldSessionsCount ?? evalResult?.held_sessions_count ?? 0),
    presentCount: Number(evalResult?.presentCount ?? evalResult?.present_count ?? 0),
    lateCount: Number(evalResult?.lateCount ?? evalResult?.late_count ?? 0),
    excusedCount: Number(evalResult?.excusedCount ?? evalResult?.excused_count ?? 0),
    missingCount: Number(evalResult?.missingCount ?? evalResult?.missing_count ?? 0),
    missedSessions: evalResult?.missedSessions ?? evalResult?.missed_sessions ?? [],
    missingRecords: evalResult?.missingRecords ?? evalResult?.missing_records ?? [],
    anomalies: evalResult?.anomalies ?? [],
  };
}

export function createAttendanceService({ db, emailProvider, sheetsClient = null }) {
  async function getActivePeriod(client = db) {
    const res = await client.query(
      `select id, name, is_active, starts_on, ends_on, created_at
       from public.attendance_periods
       where is_active = true
       limit 1`,
    );
    if (!res.rows[0]) {
      throw httpError(500, 'No active attendance period configured');
    }
    return res.rows[0];
  }

  async function writeAudit(client, { actor = null, action, trackId = null, details = {} }) {
    await client.query(
      `insert into public.audit_log (actor, action, track_id, details)
       values ($1, $2, $3, $4::jsonb)`,
      [actor?.user_id ?? actor ?? null, action, trackId, JSON.stringify(details)],
    );
  }

  async function ensureOpenIssue(client, { trackId = null, periodId = null, studentCode = '', fullName = '', issueType, details }) {
    const existing = await client.query(
      `select id from public.roster_issues
       where resolved = false
         and track_id is not distinct from $1
         and period_id is not distinct from $2
         and student_code = $3
         and issue_type = $4
       limit 1`,
      [trackId, periodId, studentCode, issueType],
    );
    if (existing.rows[0]) {
      await client.query(
        `update public.roster_issues
         set full_name = case when $2 <> '' then $2 else full_name end,
             details = $3
         where id = $1`,
        [existing.rows[0].id, fullName, details],
      );
      return existing.rows[0].id;
    }
    const inserted = await client.query(
      `insert into public.roster_issues (track_id, period_id, student_code, full_name, issue_type, details)
       values ($1, $2, $3, $4, $5, $6)
       returning id`,
      [trackId, periodId, studentCode, fullName, issueType, details],
    );
    return inserted.rows[0].id;
  }

  async function listTracksForUser(user) {
    const isOps = user?.role === 'operations';
    const sql = isOps
      ? `select t.*,
                coalesce(
                  json_agg(
                    json_build_object('user_id', s.user_id, 'email', s.email, 'display_name', s.display_name)
                    order by s.display_name
                  ) filter (where s.user_id is not null),
                  '[]'::json
                ) as assigned_instructors
         from public.tracks t
         left join public.track_instructors ti on ti.track_id = t.id
         left join public.staff s on s.user_id = ti.staff_id and s.active = true
         group by t.id
         order by t.created_at asc`
      : `select t.*,
                coalesce(
                  json_agg(
                    json_build_object('user_id', s.user_id, 'email', s.email, 'display_name', s.display_name)
                    order by s.display_name
                  ) filter (where s.user_id is not null),
                  '[]'::json
                ) as assigned_instructors
         from public.tracks t
         join public.track_instructors ti_self on ti_self.track_id = t.id and ti_self.staff_id = $1
         left join public.track_instructors ti on ti.track_id = t.id
         left join public.staff s on s.user_id = ti.staff_id and s.active = true
         where t.enabled = true
         group by t.id
         order by t.created_at asc`;
    const res = await db.query(sql, isOps ? [] : [user.user_id]);
    return res.rows;
  }

  async function userCanAccessTrack(user, trackId) {
    if (!user) return false;
    if (user.role === 'operations') return true;
    const res = await db.query(
      `select 1
       from public.tracks t
       join public.track_instructors ti on ti.track_id = t.id
       where t.id = $1 and t.enabled = true and ti.staff_id = $2
       limit 1`,
      [trackId, user.user_id],
    );
    return Boolean(res.rows[0]);
  }

  async function listSheetTabs(spreadsheetId = DEFAULT_SPREADSHEET_ID) {
    if (!sheetsClient || !sheetsClient.isConfigured()) {
      throw httpError(503, 'Google Sheets service account is not configured');
    }
    const targetSpreadsheetId = String(spreadsheetId || DEFAULT_SPREADSHEET_ID).trim();
    const rawTabs = await sheetsClient.listTabs(targetSpreadsheetId);
    const tracksRes = await db.query(
      `select id, slug, name, spreadsheet_id, sheet_gid, enabled from public.tracks`,
    );
    const byGid = new Map();
    for (const track of tracksRes.rows) {
      byGid.set(`${track.spreadsheet_id}:${track.sheet_gid}`, track);
    }

    const tabs = (rawTabs || []).map((tab) => {
      const sheetId = String(tab.sheetId ?? tab.sheet_gid ?? tab.gid ?? '');
      const existing = byGid.get(`${targetSpreadsheetId}:${sheetId}`) || null;
      return {
        ...tab,
        sheetId,
        alreadyImported: Boolean(existing),
        track: existing
          ? { id: existing.id, slug: existing.slug, name: existing.name, enabled: existing.enabled }
          : null,
      };
    });

    return { spreadsheetId: targetSpreadsheetId, tabs };
  }

  async function createTrack(actor, { name, sheetGid, spreadsheetId, enabled = false }) {
    const cleanName = String(name ?? '').trim();
    const cleanGid = String(sheetGid ?? '').trim();
    const cleanSpreadsheet = String(spreadsheetId || DEFAULT_SPREADSHEET_ID).trim();

    if (!cleanName || cleanName.length > 80) {
      throw httpError(400, 'Track name must be between 1 and 80 characters');
    }
    if (!cleanGid) {
      throw httpError(400, 'sheetGid is required');
    }

    return db.transaction(async (client) => {
      const baseSlug = slugify(cleanName);
      let candidateSlug = baseSlug;
      let suffix = 2;
      while (true) {
        const check = await client.query(`select 1 from public.tracks where slug = $1 limit 1`, [candidateSlug]);
        if (!check.rows[0]) break;
        candidateSlug = `${baseSlug}-${suffix++}`;
      }

      const nameCheck = await client.query(`select 1 from public.tracks where lower(name) = lower($1) limit 1`, [cleanName]);
      if (nameCheck.rows[0]) {
        throw httpError(409, `A track named "${cleanName}" already exists`);
      }

      const inserted = await client.query(
        `insert into public.tracks (slug, name, spreadsheet_id, sheet_gid, enabled)
         values ($1, $2, $3, $4, $5)
         returning *`,
        [candidateSlug, cleanName, cleanSpreadsheet, cleanGid, Boolean(enabled)],
      );
      const track = inserted.rows[0];

      await writeAudit(client, {
        actor,
        action: 'track.create',
        trackId: track.id,
        details: {
          name: track.name,
          slug: track.slug,
          spreadsheet_id: track.spreadsheet_id,
          sheet_gid: track.sheet_gid,
          enabled: track.enabled,
        },
      });

      return track;
    });
  }

  async function updateTrack(actor, trackId, patch = {}) {
    const fieldAliases = {
      enabled: 'enabled',
      warning_threshold: 'warning_threshold',
      warningThreshold: 'warning_threshold',
      dismissal_threshold: 'dismissal_threshold',
      dismissalThreshold: 'dismissal_threshold',
      reply_to_email: 'reply_to_email',
      replyToEmail: 'reply_to_email',
      warning_subject_template: 'warning_subject_template',
      warningSubjectTemplate: 'warning_subject_template',
      warning_body_template: 'warning_body_template',
      warningBodyTemplate: 'warning_body_template',
      dismissal_subject_template: 'dismissal_subject_template',
      dismissalSubjectTemplate: 'dismissal_subject_template',
      dismissal_body_template: 'dismissal_body_template',
      dismissalBodyTemplate: 'dismissal_body_template',
      automation_enabled: 'automation_enabled',
      automationEnabled: 'automation_enabled',
      email_paused: 'email_paused',
      emailPaused: 'email_paused',
    };

    const normalizedPatch = {};
    for (const [key, value] of Object.entries(patch || {})) {
      const col = fieldAliases[key];
      if (col && value !== undefined) {
        normalizedPatch[col] = value;
      }
    }

    if (Object.keys(normalizedPatch).length === 0) {
      throw httpError(400, 'No valid track fields supplied');
    }

    return db.transaction(async (client) => {
      const existingRes = await client.query(`select * from public.tracks where id = $1 for update`, [trackId]);
      const existing = existingRes.rows[0];
      if (!existing) {
        throw httpError(404, 'Track not found');
      }

      const nextWarning =
        normalizedPatch.warning_threshold !== undefined
          ? Number(normalizedPatch.warning_threshold)
          : existing.warning_threshold;
      const nextDismissal =
        normalizedPatch.dismissal_threshold !== undefined
          ? normalizedPatch.dismissal_threshold === null || normalizedPatch.dismissal_threshold === ''
            ? null
            : Number(normalizedPatch.dismissal_threshold)
          : existing.dismissal_threshold;

      if (!Number.isInteger(nextWarning) || nextWarning < 1 || nextWarning > 100) {
        throw httpError(400, 'warning_threshold must be an integer between 1 and 100');
      }
      if (nextDismissal !== null && (!Number.isInteger(nextDismissal) || nextDismissal < nextWarning)) {
        throw httpError(400, 'dismissal_threshold must be null or >= warning_threshold');
      }

      if (normalizedPatch.warning_threshold !== undefined) {
        normalizedPatch.warning_threshold = nextWarning;
      }
      if (normalizedPatch.dismissal_threshold !== undefined) {
        normalizedPatch.dismissal_threshold = nextDismissal;
      }
      if (normalizedPatch.email_paused === false) {
        normalizedPatch.pause_reason = null;
      }

      const setClauses = [];
      const params = [trackId];
      for (const [col, val] of Object.entries(normalizedPatch)) {
        params.push(val);
        setClauses.push(`${col} = $${params.length}`);
      }
      setClauses.push('updated_at = now()');

      const updatedRes = await client.query(
        `update public.tracks set ${setClauses.join(', ')} where id = $1 returning *`,
        params,
      );

      await writeAudit(client, {
        actor,
        action: 'track.update',
        trackId,
        details: { updated_fields: normalizedPatch },
      });

      return updatedRes.rows[0];
    });
  }

  function previewRosterCsv(csvText) {
    return parseAuthorizedRosterCsv(String(csvText ?? ''));
  }

  async function importRosterCsv(actor, csvText, fileName = 'roster.csv') {
    const parsed = parseAuthorizedRosterCsv(String(csvText ?? ''));
    const rows = parsed.rows || [];
    const issues = parsed.issues || [];
    const counts = parsed.counts || {};

    return db.transaction(async (client) => {
      // Clear stale unresolved roster-import issues from prior CSV imports before recording fresh ones.
      await client.query(
        `update public.roster_issues
         set resolved = true, resolved_by = $1, resolved_at = now()
         where track_id is null
           and resolved = false
           and issue_type in ('missing_email', 'duplicate_id', 'conflicting_match')`,
        [actor?.user_id ?? null],
      );

      let upsertedCount = 0;
      for (const row of rows) {
        const studentCode = String(row.student_code ?? row.studentCode ?? '').trim();
        const fullName = String(row.full_name ?? row.fullName ?? '').trim();
        const email = row.email ? String(row.email).trim() : null;
        const emailVerified = row.email_verified ?? row.emailVerified ?? Boolean(email);
        const rawStatus = row.status || (email ? 'valid' : 'missing_email');
        const conflictDetails = row.conflict_details ?? row.conflictDetails ?? null;

        if (rawStatus === 'invalid' || !STUDENT_CODE_RE.test(studentCode) || !fullName) {
          await ensureOpenIssue(client, {
            trackId: null,
            periodId: null,
            studentCode,
            fullName,
            issueType: 'conflicting_match',
            details: conflictDetails || `Invalid roster row for student_code="${studentCode}" full_name="${fullName}"`,
          });
          continue;
        }

        const status = rawStatus === 'duplicate' ? 'conflicting' : rawStatus;

        await client.query(
          `insert into public.authorized_roster (
             student_code, full_name, email, email_verified, status, conflict_details, source_file, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, now())
           on conflict (student_code) do update set
             full_name = excluded.full_name,
             email = excluded.email,
             email_verified = excluded.email_verified,
             status = excluded.status,
             conflict_details = excluded.conflict_details,
             source_file = excluded.source_file,
             updated_at = now()`,
          [studentCode, fullName, email, Boolean(emailVerified), status, conflictDetails, fileName],
        );
        upsertedCount++;

        if (status === 'valid' && email) {
          await client.query(
            `update public.roster_issues
             set resolved = true, resolved_by = $1, resolved_at = now()
             where resolved = false
               and student_code = $2
               and issue_type in ('missing_email', 'conflicting_match')`,
            [actor?.user_id ?? null, studentCode],
          );
        }
      }

      for (const issue of issues) {
        const studentCode = String(issue.student_code ?? issue.studentCode ?? '').trim();
        const fullName = String(issue.full_name ?? issue.fullName ?? '').trim();
        const rawType = issue.issue_type ?? issue.issueType ?? 'missing_email';
        const issueType = ['missing_email', 'duplicate_id', 'conflicting_match'].includes(rawType)
          ? rawType
          : 'conflicting_match';
        const details = String(issue.details ?? issue.message ?? issueType);
        await ensureOpenIssue(client, {
          trackId: null,
          periodId: null,
          studentCode,
          fullName,
          issueType,
          details,
        });
      }

      await writeAudit(client, {
        actor,
        action: 'roster.import',
        trackId: null,
        details: {
          file_name: fileName,
          upserted_count: upsertedCount,
          issues_count: issues.length,
          counts,
        },
      });

      return {
        fileName,
        upsertedCount,
        rows,
        issues,
        counts,
      };
    });
  }

  async function resolveRosterIssue(actor, issueId, { studentCode, fullName, email }) {
    const cleanEmail = String(email ?? '').trim();
    if (!EMAIL_RE.test(cleanEmail)) {
      throw httpError(400, 'A valid email address is required to resolve a roster issue');
    }

    return db.transaction(async (client) => {
      const issueRes = await client.query(`select * from public.roster_issues where id = $1 for update`, [issueId]);
      const issue = issueRes.rows[0];
      if (!issue) {
        throw httpError(404, 'Roster issue not found');
      }

      const code = String(studentCode ?? issue.student_code ?? '').trim();
      const name = String(fullName ?? issue.full_name ?? '').trim();
      if (!STUDENT_CODE_RE.test(code)) {
        throw httpError(400, 'Invalid studentCode format');
      }
      if (!name || name.length > 120) {
        throw httpError(400, 'fullName is required (1-120 chars)');
      }

      await client.query(
        `insert into public.authorized_roster (
           student_code, full_name, email, email_verified, status, conflict_details, source_file, updated_at
         ) values ($1, $2, $3, true, 'valid', null, 'manual_resolution', now())
         on conflict (student_code) do update set
           full_name = excluded.full_name,
           email = excluded.email,
           email_verified = true,
           status = 'valid',
           conflict_details = null,
           updated_at = now()`,
        [code, name, cleanEmail],
      );

      await client.query(
        `update public.roster_issues
         set resolved = true, resolved_by = $1, resolved_at = now()
         where resolved = false
           and (
             id = $2
             or (student_code = $3 and issue_type in ('missing_email', 'duplicate_id', 'conflicting_match'))
           )`,
        [actor?.user_id ?? null, issueId, code],
      );

      await writeAudit(client, {
        actor,
        action: 'roster.resolve',
        trackId: issue.track_id,
        details: {
          issue_id: issueId,
          student_code: code,
          full_name: name,
          email: cleanEmail,
        },
      });

      return {
        resolved: true,
        issueId,
        studentCode: code,
        fullName: name,
        email: cleanEmail,
      };
    });
  }

  async function nextIdempotencyKey(client, { trackId, periodId, studentCode, emailKind }) {
    const prevRes = await client.query(
      `select count(*)::int as cnt
       from public.email_deliveries
       where track_id = $1 and period_id = $2 and student_code = $3 and email_kind = $4
         and status in ('withdrawn', 'failed')`,
      [trackId, periodId, studentCode, emailKind],
    );
    const attempt = (prevRes.rows[0]?.cnt || 0) + 1;
    return attempt === 1
      ? `${emailKind}:${trackId}:${periodId}:${studentCode}`
      : `${emailKind}:${trackId}:${periodId}:${studentCode}:${attempt}`;
  }

  async function queueWarningDelivery(client, { track, period, studentState, rosterEntry }) {
    const studentCode = studentState.student_code;
    if (!rosterEntry || rosterEntry.status === 'missing_email' || !rosterEntry.email) {
      await ensureOpenIssue(client, {
        trackId: track.id,
        periodId: period.id,
        studentCode,
        fullName: studentState.full_name,
        issueType: 'missing_email',
        details: `Student ${studentCode} reached ${studentState.absence_count} absences but has no verified email in authorized_roster`,
      });
      return { queued: false, reason: 'missing_email' };
    }

    if (rosterEntry.status === 'conflicting') {
      await ensureOpenIssue(client, {
        trackId: track.id,
        periodId: period.id,
        studentCode,
        fullName: studentState.full_name,
        issueType: 'conflicting_match',
        details: rosterEntry.conflict_details || `Conflicting roster match for ${studentCode}`,
      });
      return { queued: false, reason: 'conflicting_match' };
    }

    const { subject, text } = buildWarningEmail(track, studentState);
    const idempotencyKey = await nextIdempotencyKey(client, {
      trackId: track.id,
      periodId: period.id,
      studentCode,
      emailKind: 'warning',
    });

    const inserted = await client.query(
      `insert into public.email_deliveries (
         track_id, period_id, student_code, email_kind, recipient_email,
         idempotency_key, absence_count_at_queue, missed_sessions_snapshot,
         subject, body, status
       ) values ($1, $2, $3, 'warning', $4, $5, $6, $7::jsonb, $8, $9, 'queued')
       on conflict do nothing
       returning id`,
      [
        track.id,
        period.id,
        studentCode,
        rosterEntry.email,
        idempotencyKey,
        studentState.absence_count,
        JSON.stringify(studentState.missed_sessions || []),
        subject,
        text,
      ],
    );

    return { queued: Boolean(inserted.rows[0]), deliveryId: inserted.rows[0]?.id || null };
  }

  async function syncTrack({
    actor = null,
    trackId,
    source = 'google_sheets',
    csvText = null,
    dryRun = false,
    dispatchEmails = true,
  }) {
    const initialTrackRes = await db.query(`select * from public.tracks where id = $1`, [trackId]);
    const initialTrack = initialTrackRes.rows[0];
    if (!initialTrack) {
      throw httpError(404, 'Track not found');
    }

    const effectiveSource = source === 'csv' || csvText !== null ? 'csv' : 'google_sheets';
    let grid;
    if (effectiveSource === 'csv') {
      grid = parseCsvGrid(String(csvText ?? ''));
    } else {
      if (!sheetsClient || !sheetsClient.isConfigured()) {
        throw httpError(503, 'Google Sheets client is not configured');
      }
      const fetched = await sheetsClient.fetchTabGrid(initialTrack.spreadsheet_id, initialTrack.sheet_gid);
      grid = Array.isArray(fetched) ? fetched : fetched?.grid || [];
    }

    const txResult = await db.transaction(async (client) => {
      const period = await getActivePeriod(client);
      await client.lockTrackPeriod(initialTrack.id, period.id);

      const trackRes = await client.query(`select * from public.tracks where id = $1 for update`, [initialTrack.id]);
      const track = trackRes.rows[0];
      const parsed = parseTrackGrid(grid);

      if (!parsed.ok) {
        const layoutErrors = parsed.layoutErrors?.length ? parsed.layoutErrors : ['Invalid sheet layout'];
        const pauseReason = layoutErrors.join('; ');

        await client.query(
          `update public.tracks
           set email_paused = true, pause_reason = $2, updated_at = now()
           where id = $1`,
          [track.id, pauseReason],
        );

        const runRes = await client.query(
          `insert into public.sync_runs (
             track_id, period_id, source, status, dry_run,
             sessions_count, students_count, warnings_queued, warnings_sent, warnings_withdrawn,
             layout_errors, triggered_by
           ) values ($1, $2, $3, 'paused_layout_error', $4, 0, 0, 0, 0, 0, $5::jsonb, $6)
           returning id`,
          [
            track.id,
            period.id,
            effectiveSource,
            Boolean(dryRun),
            JSON.stringify(layoutErrors),
            actor?.user_id ?? null,
          ],
        );

        await ensureOpenIssue(client, {
          trackId: track.id,
          periodId: period.id,
          studentCode: '',
          fullName: '',
          issueType: 'layout_error',
          details: pauseReason,
        });

        await writeAudit(client, {
          actor,
          action: 'track.layout_paused',
          trackId: track.id,
          details: { source: effectiveSource, layout_errors: layoutErrors },
        });

        return {
          ok: false,
          status: 'paused_layout_error',
          syncRunId: runRes.rows[0].id,
          trackId: track.id,
          periodId: period.id,
          layoutErrors,
        };
      }

      await client.query(
        `update public.tracks
         set email_paused = false, pause_reason = null, last_synced_at = now(), updated_at = now()
         where id = $1`,
        [track.id],
      );
      track.email_paused = false;
      track.pause_reason = null;

      await client.query(
        `update public.roster_issues
         set resolved = true, resolved_by = $1, resolved_at = now()
         where track_id = $2 and period_id = $3 and resolved = false and issue_type = 'layout_error'`,
        [actor?.user_id ?? null, track.id, period.id],
      );

      // Replace track sessions for this period.
      await client.query(
        `delete from public.track_sessions where track_id = $1 and period_id = $2`,
        [track.id, period.id],
      );

      const sessions = parsed.sessions || [];
      for (const s of sessions) {
        const colIndex = Number(s.colIndex ?? s.col_index);
        const title = String(s.title ?? '').trim() || `Session ${colIndex}`;
        const sessionDate = String(s.sessionDate ?? s.session_date ?? '').trim();
        await client.query(
          `insert into public.track_sessions (track_id, period_id, col_index, title, session_date, state, updated_at)
           values ($1, $2, $3, $4, $5, $6, now())`,
          [track.id, period.id, colIndex, title, sessionDate, s.state],
        );
      }

      for (const dup of parsed.duplicateSheetIds || []) {
        const dupCode = String(dup.studentCode ?? dup.student_code ?? '').trim();
        const dupName = String(dup.fullName ?? dup.full_name ?? '').trim();
        const rowsLabel = Array.isArray(dup.rows) && dup.rows.length > 0 ? ` (rows ${dup.rows.join(', ')})` : '';
        const dupDetails = String(
          dup.details ?? dup.message ?? `Duplicate Student ID "${dupCode}" found in attendance sheet${rowsLabel}`,
        );
        await ensureOpenIssue(client, {
          trackId: track.id,
          periodId: period.id,
          studentCode: dupCode,
          fullName: dupName,
          issueType: 'duplicate_sheet_id',
          details: dupDetails,
        });
      }

      // Replace attendance_records for this track+period so removed columns or students don't linger.
      await client.query(
        `delete from public.attendance_records where track_id = $1 and period_id = $2`,
        [track.id, period.id],
      );

      const students = parsed.students || [];
      const evaluatedStates = [];

      for (const student of students) {
        const studentCode = String(student.studentCode ?? student.student_code ?? '').trim();
        const fullName = String(student.fullName ?? student.full_name ?? '').trim();
        if (!studentCode) continue;

        const marksByCol = student.marksByCol ?? student.marks ?? {};
        for (const s of sessions) {
          const colIndex = Number(s.colIndex ?? s.col_index);
          const entry = getMarkEntry(marksByCol, colIndex);
          const rawMark = typeof entry === 'object' && entry !== null ? String(entry.raw ?? '') : String(entry ?? '');
          const normalized =
            typeof entry === 'object' && entry !== null && entry.normalized
              ? entry.normalized
              : normalizeMark(rawMark);

          await client.query(
            `insert into public.attendance_records (
               track_id, period_id, student_code, col_index, raw_mark, normalized_mark, updated_at
             ) values ($1, $2, $3, $4, $5, $6, now())
             on conflict (track_id, period_id, student_code, col_index) do update set
               raw_mark = excluded.raw_mark,
               normalized_mark = excluded.normalized_mark,
               updated_at = now()`,
            [track.id, period.id, studentCode, colIndex, rawMark, normalized],
          );
        }

        const ev = toEvalFields(evaluateStudentAttendance(sessions, marksByCol));
        const upsertStateRes = await client.query(
          `insert into public.student_track_state (
             track_id, period_id, student_code, full_name,
             absence_count, held_sessions_count, present_count, late_count, excused_count, missing_count,
             missed_sessions, missing_records, anomalies, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, now())
           on conflict (track_id, period_id, student_code) do update set
             full_name = excluded.full_name,
             absence_count = excluded.absence_count,
             held_sessions_count = excluded.held_sessions_count,
             present_count = excluded.present_count,
             late_count = excluded.late_count,
             excused_count = excluded.excused_count,
             missing_count = excluded.missing_count,
             missed_sessions = excluded.missed_sessions,
             missing_records = excluded.missing_records,
             anomalies = excluded.anomalies,
             updated_at = now()
           returning *`,
          [
            track.id,
            period.id,
            studentCode,
            fullName || studentCode,
            ev.absenceCount,
            ev.heldSessionsCount,
            ev.presentCount,
            ev.lateCount,
            ev.excusedCount,
            ev.missingCount,
            JSON.stringify(ev.missedSessions),
            JSON.stringify(ev.missingRecords),
            JSON.stringify(ev.anomalies),
          ],
        );
        evaluatedStates.push(upsertStateRes.rows[0]);
      }

      // Withdraw queued warnings that fell below warning_threshold.
      const withdrawnWarnRes = await client.query(
        `update public.email_deliveries d
         set status = 'withdrawn',
             withdrawn_reason = 'Recalculated below warning threshold',
             updated_at = now()
         from public.student_track_state s
         where d.track_id = $1
           and d.period_id = $2
           and d.email_kind = 'warning'
           and d.status = 'queued'
           and s.track_id = d.track_id
           and s.period_id = d.period_id
           and s.student_code = d.student_code
           and s.absence_count < $3
         returning d.id`,
        [track.id, period.id, track.warning_threshold],
      );
      const warningsWithdrawn = withdrawnWarnRes.rows.length;

      // Withdraw open in_review dismissal reviews if threshold removed or student fell below threshold.
      if (track.dismissal_threshold == null) {
        await client.query(
          `update public.dismissal_reviews
           set status = 'withdrawn', updated_at = now()
           where track_id = $1 and period_id = $2 and status = 'in_review'`,
          [track.id, period.id],
        );
      } else {
        await client.query(
          `update public.dismissal_reviews r
           set status = 'withdrawn', updated_at = now()
           from public.student_track_state s
           where r.track_id = $1
             and r.period_id = $2
             and r.status = 'in_review'
             and s.track_id = r.track_id
             and s.period_id = r.period_id
             and s.student_code = r.student_code
             and s.absence_count < $3`,
          [track.id, period.id, track.dismissal_threshold],
        );
      }

      // Load authorized roster once for matching.
      const rosterRes = await client.query(`select * from public.authorized_roster`);
      const rosterByCode = new Map(rosterRes.rows.map((r) => [r.student_code, r]));

      // First-import gate: never auto-queue/send emails until operations reviews historical state.
      if (!track.first_import_reviewed) {
        await client.query(
          `update public.tracks set first_import_completed = true, updated_at = now() where id = $1`,
          [track.id],
        );

        const firstImportPreview = evaluatedStates
          .filter((st) => st.absence_count >= track.warning_threshold)
          .map((st) => {
            const rosterEntry = rosterByCode.get(st.student_code) || null;
            const rosterMatched = Boolean(rosterEntry && rosterEntry.status === 'valid' && rosterEntry.email);
            return {
              student_code: st.student_code,
              full_name: st.full_name,
              absence_count: st.absence_count,
              missed_sessions: st.missed_sessions,
              roster_matched: rosterMatched,
              roster_status: rosterEntry?.status || 'missing',
              recipient_email: rosterMatched ? rosterEntry.email : null,
            };
          });

        const runRes = await client.query(
          `insert into public.sync_runs (
             track_id, period_id, source, status, dry_run,
             sessions_count, students_count, warnings_queued, warnings_sent, warnings_withdrawn,
             triggered_by
           ) values ($1, $2, $3, 'completed', $4, $5, $6, 0, 0, $7, $8)
           returning id`,
          [
            track.id,
            period.id,
            effectiveSource,
            Boolean(dryRun),
            sessions.length,
            evaluatedStates.length,
            warningsWithdrawn,
            actor?.user_id ?? null,
          ],
        );

        await writeAudit(client, {
          actor,
          action: 'track.sync',
          trackId: track.id,
          details: {
            source: effectiveSource,
            first_import_pending_review: true,
            sessions_count: sessions.length,
            students_count: evaluatedStates.length,
            qualifying_count: firstImportPreview.length,
          },
        });

        return {
          ok: true,
          status: 'completed',
          syncRunId: runRes.rows[0].id,
          trackId: track.id,
          periodId: period.id,
          firstImportPendingReview: true,
          firstImportPreview,
          sessionsCount: sessions.length,
          studentsCount: evaluatedStates.length,
          warningsQueued: 0,
          warningsWithdrawn,
        };
      }

      let warningsQueued = 0;
      let dismissalReviewsOpened = 0;

      if (track.first_import_reviewed && track.automation_enabled && !track.email_paused) {
        for (const st of evaluatedStates) {
          if (st.track_status !== 'active') continue;

          if (st.absence_count >= track.warning_threshold) {
            const qRes = await queueWarningDelivery(client, {
              track,
              period,
              studentState: st,
              rosterEntry: rosterByCode.get(st.student_code) || null,
            });
            if (qRes.queued) warningsQueued++;
          }

          if (track.dismissal_threshold != null && st.absence_count >= track.dismissal_threshold) {
            const sentWarningRes = await client.query(
              `select id, absence_count_at_queue, sent_at
               from public.email_deliveries
               where track_id = $1
                 and period_id = $2
                 and student_code = $3
                 and email_kind = 'warning'
                 and status = 'sent'
               limit 1`,
              [track.id, period.id, st.student_code],
            );
            const sentWarning = sentWarningRes.rows[0];
            if (sentWarning && st.absence_count > sentWarning.absence_count_at_queue) {
              const revRes = await client.query(
                `insert into public.dismissal_reviews (
                   track_id, period_id, student_code, warning_delivery_id, warning_sent_at,
                   absence_count_at_open, missed_sessions_snapshot, status
                 ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, 'in_review')
                 on conflict do nothing
                 returning id`,
                [
                  track.id,
                  period.id,
                  st.student_code,
                  sentWarning.id,
                  sentWarning.sent_at,
                  st.absence_count,
                  JSON.stringify(st.missed_sessions || []),
                ],
              );
              if (revRes.rows[0]) dismissalReviewsOpened++;
            }
          }
        }
      }

      const runRes = await client.query(
        `insert into public.sync_runs (
           track_id, period_id, source, status, dry_run,
           sessions_count, students_count, warnings_queued, warnings_sent, warnings_withdrawn,
           triggered_by
         ) values ($1, $2, $3, 'completed', $4, $5, $6, $7, 0, $8, $9)
         returning id`,
        [
          track.id,
          period.id,
          effectiveSource,
          Boolean(dryRun),
          sessions.length,
          evaluatedStates.length,
          warningsQueued,
          warningsWithdrawn,
          actor?.user_id ?? null,
        ],
      );

      await writeAudit(client, {
        actor,
        action: 'track.sync',
        trackId: track.id,
        details: {
          source: effectiveSource,
          dry_run: Boolean(dryRun),
          sessions_count: sessions.length,
          students_count: evaluatedStates.length,
          warnings_queued: warningsQueued,
          warnings_withdrawn: warningsWithdrawn,
          dismissal_reviews_opened: dismissalReviewsOpened,
        },
      });

      return {
        ok: true,
        status: 'completed',
        syncRunId: runRes.rows[0].id,
        trackId: track.id,
        periodId: period.id,
        firstImportPendingReview: false,
        sessionsCount: sessions.length,
        studentsCount: evaluatedStates.length,
        warningsQueued,
        warningsWithdrawn,
        dismissalReviewsOpened,
      };
    });

    if (!txResult.ok || txResult.firstImportPendingReview) {
      return txResult;
    }

    if (dryRun) {
      const dispatchRes = await dispatchQueue({ trackId: txResult.trackId, dryRun: true, actor });
      return {
        ...txResult,
        dryRun: true,
        dryRunPreview: dispatchRes.dryRunPreview,
      };
    }

    if (dispatchEmails) {
      const dispatchRes = await dispatchQueue({ trackId: txResult.trackId, dryRun: false, actor });
      if (dispatchRes.sent > 0 && txResult.syncRunId) {
        await db.query(`update public.sync_runs set warnings_sent = $2 where id = $1`, [
          txResult.syncRunId,
          dispatchRes.sent,
        ]);
      }
      return {
        ...txResult,
        dispatch: dispatchRes,
      };
    }

    return txResult;
  }

  async function applyFirstImportDecision({
    actor,
    trackId,
    action,
    studentCodes = [],
    enableAutomation = false,
    dryRun = false,
  }) {
    if (action !== 'send_historical' && action !== 'skip_baseline') {
      throw httpError(400, 'action must be "send_historical" or "skip_baseline"');
    }

    const codeFilter = Array.isArray(studentCodes) && studentCodes.length > 0
      ? new Set(studentCodes.map((c) => String(c).trim()).filter(Boolean))
      : null;

    const txResult = await db.transaction(async (client) => {
      const period = await getActivePeriod(client);
      await client.lockTrackPeriod(trackId, period.id);

      const trackRes = await client.query(`select * from public.tracks where id = $1 for update`, [trackId]);
      const track = trackRes.rows[0];
      if (!track) {
        throw httpError(404, 'Track not found');
      }

      const statesRes = await client.query(
        `select * from public.student_track_state
         where track_id = $1 and period_id = $2 and track_status = 'active' and absence_count >= $3
         order by absence_count desc, student_code asc`,
        [track.id, period.id, track.warning_threshold],
      );

      const rosterRes = await client.query(`select * from public.authorized_roster`);
      const rosterByCode = new Map(rosterRes.rows.map((r) => [r.student_code, r]));

      let affectedCount = 0;
      for (const st of statesRes.rows) {
        if (codeFilter && !codeFilter.has(st.student_code)) continue;
        const rosterEntry = rosterByCode.get(st.student_code) || null;

        if (action === 'send_historical') {
          const qRes = await queueWarningDelivery(client, {
            track,
            period,
            studentState: st,
            rosterEntry,
          });
          if (qRes.queued) affectedCount++;
        } else {
          const idempotencyKey = await nextIdempotencyKey(client, {
            trackId: track.id,
            periodId: period.id,
            studentCode: st.student_code,
            emailKind: 'warning',
          });
          const supRes = await client.query(
            `insert into public.email_deliveries (
               track_id, period_id, student_code, email_kind, recipient_email,
               idempotency_key, absence_count_at_queue, missed_sessions_snapshot,
               subject, body, status
             ) values ($1, $2, $3, 'warning', $4, $5, $6, $7::jsonb, '[Baseline suppressed]', '', 'suppressed_baseline')
             on conflict do nothing
             returning id`,
            [
              track.id,
              period.id,
              st.student_code,
              rosterEntry?.email || '',
              idempotencyKey,
              st.absence_count,
              JSON.stringify(st.missed_sessions || []),
            ],
          );
          if (supRes.rows[0]) affectedCount++;
        }
      }

      await client.query(
        `update public.tracks
         set first_import_reviewed = true,
             first_import_completed = true,
             automation_enabled = $2,
             updated_at = now()
         where id = $1`,
        [track.id, Boolean(enableAutomation)],
      );

      await writeAudit(client, {
        actor,
        action: 'track.first_import_decision',
        trackId: track.id,
        details: {
          decision: action,
          student_codes: studentCodes,
          enable_automation: Boolean(enableAutomation),
          affected_count: affectedCount,
        },
      });

      return {
        ok: true,
        trackId: track.id,
        action,
        affectedCount,
        automationEnabled: Boolean(enableAutomation),
      };
    });

    if (action === 'send_historical') {
      if (dryRun) {
        const dispatchRes = await dispatchQueue({ trackId, dryRun: true, actor });
        return {
          ...txResult,
          dryRun: true,
          dryRunPreview: dispatchRes.dryRunPreview,
        };
      }
      const dispatchRes = await dispatchQueue({ trackId, dryRun: false, actor });
      return {
        ...txResult,
        dispatch: dispatchRes,
      };
    }

    return txResult;
  }

  async function dispatchQueue({ trackId = null, dryRun = false, actor = null } = {}) {
    let reconciledSent = 0;
    let reconciledReset = 0;
    let sent = 0;
    let withdrawn = 0;
    let uncertain = 0;
    let failed = 0;
    const dryRunPreview = [];

    // Step 1: Reconcile any uncertain deliveries before ever attempting a resend.
    const uncertainRes = await db.query(
      `select * from public.email_deliveries
       where status = 'uncertain'
         and ($1::uuid is null or track_id = $1)
       order by queued_at asc`,
      [trackId],
    );

    for (const delivery of uncertainRes.rows) {
      const rec = await emailProvider.reconcile({
        idempotencyKey: delivery.idempotency_key,
        providerMessageId: delivery.provider_message_id,
      });

      if (rec?.state === 'sent') {
        await db.transaction(async (client) => {
          await client.query(
            `update public.email_deliveries
             set status = 'sent',
                 provider_message_id = coalesce($2, provider_message_id),
                 sent_at = coalesce(sent_at, now()),
                 last_error = null,
                 updated_at = now()
             where id = $1 and status = 'uncertain'`,
            [delivery.id, rec.providerMessageId ?? null],
          );
          await writeAudit(client, {
            actor,
            action: 'email.reconciled_sent',
            trackId: delivery.track_id,
            details: {
              delivery_id: delivery.id,
              student_code: delivery.student_code,
              idempotency_key: delivery.idempotency_key,
              provider_message_id: rec.providerMessageId ?? delivery.provider_message_id,
            },
          });
        });
        reconciledSent++;
      } else if (rec?.state === 'not_sent') {
        await db.transaction(async (client) => {
          await client.query(
            `update public.email_deliveries
             set status = 'queued', updated_at = now()
             where id = $1 and status = 'uncertain'`,
            [delivery.id],
          );
          await writeAudit(client, {
            actor,
            action: 'email.reconciled_not_sent',
            trackId: delivery.track_id,
            details: {
              delivery_id: delivery.id,
              student_code: delivery.student_code,
              idempotency_key: delivery.idempotency_key,
            },
          });
        });
        reconciledReset++;
      }
    }

    // Step 2: Fetch queued deliveries.
    const queuedRes = await db.query(
      `select id from public.email_deliveries
       where status = 'queued'
         and ($1::uuid is null or track_id = $1)
       order by queued_at asc`,
      [trackId],
    );

    // Step 3: Pre-send recheck & dispatch each queued delivery.
    for (const row of queuedRes.rows) {
      const prep = await db.transaction(async (client) => {
        const dRes = await client.query(
          `select d.*,
                  t.name as track_name,
                  t.warning_threshold,
                  t.dismissal_threshold,
                  t.reply_to_email,
                  t.email_paused,
                  s.absence_count as current_absence_count,
                  s.track_status as current_track_status,
                  r.email as roster_email,
                  r.status as roster_status
           from public.email_deliveries d
           join public.tracks t on t.id = d.track_id
           left join public.student_track_state s
             on s.track_id = d.track_id and s.period_id = d.period_id and s.student_code = d.student_code
           left join public.authorized_roster r
             on r.student_code = d.student_code
           where d.id = $1 and d.status = 'queued'
           for update of d`,
          [row.id],
        );
        const d = dRes.rows[0];
        if (!d) return { action: 'skip' };

        await client.lockTrackPeriod(d.track_id, d.period_id);

        if (
          d.email_kind === 'warning' &&
          (d.current_absence_count === null ||
            d.current_absence_count < d.warning_threshold ||
            d.email_paused ||
            d.current_track_status === 'dismissed')
        ) {
          await client.query(
            `update public.email_deliveries
             set status = 'withdrawn',
                 withdrawn_reason = 'No longer qualifies on pre-send recheck',
                 updated_at = now()
             where id = $1`,
            [d.id],
          );
          await writeAudit(client, {
            actor,
            action: 'email.withdrawn',
            trackId: d.track_id,
            details: {
              delivery_id: d.id,
              student_code: d.student_code,
              reason: 'No longer qualifies on pre-send recheck',
            },
          });
          return { action: 'withdrawn' };
        }

        if (d.email_kind === 'dismissal' && d.email_paused) {
          return { action: 'skip' };
        }

        const recipientEmail =
          d.roster_status === 'valid' && d.roster_email ? d.roster_email : d.recipient_email;

        if (dryRun) {
          return {
            action: 'preview',
            preview: {
              id: d.id,
              track_id: d.track_id,
              student_code: d.student_code,
              email_kind: d.email_kind,
              recipient_email: recipientEmail,
              reply_to: d.reply_to_email,
              subject: d.subject,
              text: d.body,
              idempotency_key: d.idempotency_key,
            },
          };
        }

        await client.query(
          `update public.email_deliveries
           set status = 'sending', recipient_email = $2, updated_at = now()
           where id = $1`,
          [d.id, recipientEmail],
        );

        return {
          action: 'send',
          delivery: { ...d, recipient_email: recipientEmail },
        };
      });

      if (prep.action === 'withdrawn') {
        withdrawn++;
        continue;
      }
      if (prep.action === 'preview') {
        dryRunPreview.push(prep.preview);
        continue;
      }
      if (prep.action !== 'send') {
        continue;
      }

      const d = prep.delivery;
      try {
        const result = await emailProvider.send({
          to: d.recipient_email,
          replyTo: d.reply_to_email,
          subject: d.subject,
          text: d.body,
          idempotencyKey: d.idempotency_key,
        });

        if (result?.status === 'dry_run') {
          await db.query(
            `update public.email_deliveries set status = 'queued', updated_at = now() where id = $1`,
            [d.id],
          );
          dryRunPreview.push({
            id: d.id,
            track_id: d.track_id,
            student_code: d.student_code,
            email_kind: d.email_kind,
            recipient_email: result.to || d.recipient_email,
            intended_to: result.intendedTo || d.recipient_email,
            subject: d.subject,
            text: d.body,
            idempotency_key: d.idempotency_key,
          });
          continue;
        }

        await db.transaction(async (client) => {
          await client.query(
            `update public.email_deliveries
             set status = 'sent',
                 provider_message_id = $2,
                 sent_at = now(),
                 last_error = null,
                 updated_at = now()
             where id = $1`,
            [d.id, result?.providerMessageId ?? null],
          );
          await writeAudit(client, {
            actor,
            action: 'email.sent',
            trackId: d.track_id,
            details: {
              delivery_id: d.id,
              student_code: d.student_code,
              email_kind: d.email_kind,
              recipient_email: d.recipient_email,
              idempotency_key: d.idempotency_key,
              provider_message_id: result?.providerMessageId ?? null,
            },
          });
        });
        sent++;
      } catch (err) {
        if (err?.uncertain) {
          await db.transaction(async (client) => {
            await client.query(
              `update public.email_deliveries
               set status = 'uncertain', last_error = $2, updated_at = now()
               where id = $1`,
              [d.id, err.message || 'Uncertain delivery outcome'],
            );
            await writeAudit(client, {
              actor,
              action: 'email.uncertain',
              trackId: d.track_id,
              details: {
                delivery_id: d.id,
                student_code: d.student_code,
                idempotency_key: d.idempotency_key,
                error: err.message,
              },
            });
          });
          uncertain++;
        } else {
          await db.transaction(async (client) => {
            await client.query(
              `update public.email_deliveries
               set status = 'failed', last_error = $2, updated_at = now()
               where id = $1`,
              [d.id, err?.message || 'Delivery failed'],
            );
            await writeAudit(client, {
              actor,
              action: 'email.failed',
              trackId: d.track_id,
              details: {
                delivery_id: d.id,
                student_code: d.student_code,
                idempotency_key: d.idempotency_key,
                error: err?.message || 'Delivery failed',
              },
            });
          });
          failed++;
        }
      }
    }

    return {
      reconciledSent,
      reconciledReset,
      sent,
      withdrawn,
      uncertain,
      failed,
      dryRunPreview,
    };
  }

  async function decideDismissalReview({ actor, reviewId, decision, note = '', dryRun = false }) {
    if (!['approve', 'defer', 'dismiss'].includes(decision)) {
      throw httpError(400, 'decision must be "approve", "defer", or "dismiss"');
    }
    const cleanNote = String(note ?? '').trim();
    if (!cleanNote) {
      throw httpError(400, 'A non-empty decision note is required');
    }

    const txResult = await db.transaction(async (client) => {
      const revRes = await client.query(
        `select * from public.dismissal_reviews where id = $1 for update`,
        [reviewId],
      );
      const review = revRes.rows[0];
      if (!review) {
        throw httpError(404, 'Dismissal review not found');
      }
      if (review.status !== 'in_review' && review.status !== 'deferred') {
        throw httpError(409, `Dismissal review is already "${review.status}"`);
      }

      await client.lockTrackPeriod(review.track_id, review.period_id);

      if (decision === 'defer') {
        await client.query(
          `update public.dismissal_reviews
           set status = 'deferred', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now()
           where id = $1`,
          [review.id, actor?.user_id ?? null, cleanNote],
        );
        await writeAudit(client, {
          actor,
          action: 'dismissal.defer',
          trackId: review.track_id,
          details: { review_id: review.id, student_code: review.student_code, note: cleanNote },
        });
        return { ok: true, reviewId: review.id, trackId: review.track_id, decision, status: 'deferred' };
      }

      if (decision === 'dismiss') {
        await client.query(
          `update public.dismissal_reviews
           set status = 'review_dismissed', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now()
           where id = $1`,
          [review.id, actor?.user_id ?? null, cleanNote],
        );
        await writeAudit(client, {
          actor,
          action: 'dismissal.dismiss',
          trackId: review.track_id,
          details: { review_id: review.id, student_code: review.student_code, note: cleanNote },
        });
        return { ok: true, reviewId: review.id, trackId: review.track_id, decision, status: 'review_dismissed' };
      }

      // decision === 'approve'
      await client.query(
        `update public.dismissal_reviews
         set status = 'approved', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now()
         where id = $1`,
        [review.id, actor?.user_id ?? null, cleanNote],
      );

      // Mark student as dismissed while leaving attendance history & counts completely untouched.
      const stateRes = await client.query(
        `update public.student_track_state
         set track_status = 'dismissed', dismissed_at = now(), dismissed_by = $4, updated_at = now()
         where track_id = $1 and period_id = $2 and student_code = $3
         returning *`,
        [review.track_id, review.period_id, review.student_code, actor?.user_id ?? null],
      );
      const studentState = stateRes.rows[0];
      const trackRes = await client.query(`select * from public.tracks where id = $1`, [review.track_id]);
      const track = trackRes.rows[0];

      const rosterRes = await client.query(
        `select * from public.authorized_roster where student_code = $1 limit 1`,
        [review.student_code],
      );
      const rosterEntry = rosterRes.rows[0];

      let queuedDeliveryId = null;
      if (studentState && rosterEntry && rosterEntry.status === 'valid' && rosterEntry.email) {
        const { subject, text } = buildDismissalEmail(track, studentState);
        const idempotencyKey = `dismissal:${review.track_id}:${review.period_id}:${review.student_code}`;
        const delRes = await client.query(
          `insert into public.email_deliveries (
             track_id, period_id, student_code, email_kind, recipient_email,
             idempotency_key, absence_count_at_queue, missed_sessions_snapshot,
             subject, body, status
           ) values ($1, $2, $3, 'dismissal', $4, $5, $6, $7::jsonb, $8, $9, 'queued')
           on conflict do nothing
           returning id`,
          [
            review.track_id,
            review.period_id,
            review.student_code,
            rosterEntry.email,
            idempotencyKey,
            studentState.absence_count,
            JSON.stringify(studentState.missed_sessions || []),
            subject,
            text,
          ],
        );
        queuedDeliveryId = delRes.rows[0]?.id || null;
      } else {
        await ensureOpenIssue(client, {
          trackId: review.track_id,
          periodId: review.period_id,
          studentCode: review.student_code,
          fullName: studentState?.full_name || '',
          issueType: rosterEntry?.status === 'conflicting' ? 'conflicting_match' : 'missing_email',
          details: `Approved dismissal for ${review.student_code}, but no valid email is available in authorized_roster`,
        });
      }

      await writeAudit(client, {
        actor,
        action: 'dismissal.approve',
        trackId: review.track_id,
        details: {
          review_id: review.id,
          student_code: review.student_code,
          note: cleanNote,
          queued_delivery_id: queuedDeliveryId,
        },
      });

      return {
        ok: true,
        reviewId: review.id,
        trackId: review.track_id,
        decision,
        status: 'approved',
        queuedDeliveryId,
      };
    });

    if (decision === 'approve') {
      if (dryRun) {
        const dispatchRes = await dispatchQueue({ trackId: txResult.trackId, dryRun: true, actor });
        return {
          ...txResult,
          dryRun: true,
          dryRunPreview: dispatchRes.dryRunPreview,
        };
      }
      const dispatchRes = await dispatchQueue({ trackId: txResult.trackId, dryRun: false, actor });
      return {
        ...txResult,
        dispatch: dispatchRes,
      };
    }

    return txResult;
  }

  async function getTrackAttendance(trackId, { periodId = null, q = '' } = {}) {
    const trackRes = await db.query(`select * from public.tracks where id = $1`, [trackId]);
    const track = trackRes.rows[0];
    if (!track) {
      throw httpError(404, 'Track not found');
    }

    const period = periodId
      ? (await db.query(`select * from public.attendance_periods where id = $1`, [periodId])).rows[0]
      : await getActivePeriod();
    if (!period) {
      throw httpError(404, 'Attendance period not found');
    }

    const sessionsRes = await db.query(
      `select * from public.track_sessions
       where track_id = $1 and period_id = $2
       order by col_index asc`,
      [track.id, period.id],
    );

    const search = String(q || '').trim();
    const studentsRes = await db.query(
      `select s.*,
              r.email as roster_email,
              r.status as roster_status,
              w.status as warning_status,
              w.sent_at as warning_sent_at,
              dr.status as dismissal_review_status,
              dr.id as dismissal_review_id
       from public.student_track_state s
       left join public.authorized_roster r on r.student_code = s.student_code
       left join public.email_deliveries w
         on w.track_id = s.track_id
        and w.period_id = s.period_id
        and w.student_code = s.student_code
        and w.email_kind = 'warning'
        and w.status in ('queued', 'sending', 'uncertain', 'sent', 'suppressed_baseline')
       left join public.dismissal_reviews dr
         on dr.track_id = s.track_id
        and dr.period_id = s.period_id
        and dr.student_code = s.student_code
        and dr.status in ('in_review', 'deferred', 'approved')
       where s.track_id = $1
         and s.period_id = $2
         and ($3 = '' or s.student_code ilike '%' || $3 || '%' or s.full_name ilike '%' || $3 || '%')
       order by s.absence_count desc, s.student_code asc`,
      [track.id, period.id, search],
    );

    const recordsRes = await db.query(
      `select student_code, col_index, raw_mark, normalized_mark
       from public.attendance_records
       where track_id = $1 and period_id = $2`,
      [track.id, period.id],
    );

    const marksByStudent = new Map();
    for (const rec of recordsRes.rows) {
      if (!marksByStudent.has(rec.student_code)) {
        marksByStudent.set(rec.student_code, {});
      }
      marksByStudent.get(rec.student_code)[rec.col_index] = {
        raw: rec.raw_mark,
        normalized: rec.normalized_mark,
      };
    }

    const students = studentsRes.rows.map((s) => ({
      ...s,
      marks: marksByStudent.get(s.student_code) || {},
    }));

    const syncRunsRes = await db.query(
      `select * from public.sync_runs
       where track_id = $1 and period_id = $2
       order by started_at desc
       limit 10`,
      [track.id, period.id],
    );

    const openIssuesRes = await db.query(
      `select * from public.roster_issues
       where track_id = $1 and resolved = false
       order by created_at desc`,
      [track.id],
    );

    return {
      track,
      period,
      sessions: sessionsRes.rows,
      students,
      syncRuns: syncRunsRes.rows,
      openIssues: openIssuesRes.rows,
    };
  }

  async function getDeliveries(trackId) {
    const res = await db.query(
      `select d.*,
              coalesce(s.full_name, r.full_name, d.student_code) as full_name
       from public.email_deliveries d
       left join public.student_track_state s
         on s.track_id = d.track_id and s.period_id = d.period_id and s.student_code = d.student_code
       left join public.authorized_roster r
         on r.student_code = d.student_code
       where d.track_id = $1
       order by d.queued_at desc`,
      [trackId],
    );
    return res.rows;
  }

  async function getDismissalReviews(trackId) {
    const res = await db.query(
      `select dr.*,
              s.full_name,
              s.absence_count as current_absence_count,
              s.track_status,
              r.email as roster_email,
              dec.display_name as decided_by_name
       from public.dismissal_reviews dr
       left join public.student_track_state s
         on s.track_id = dr.track_id and s.period_id = dr.period_id and s.student_code = dr.student_code
       left join public.authorized_roster r
         on r.student_code = dr.student_code
       left join public.staff dec
         on dec.user_id = dr.decided_by
       where dr.track_id = $1
       order by dr.created_at desc`,
      [trackId],
    );
    return res.rows;
  }

  async function getRosterAndIssues() {
    const [rosterRes, issuesRes] = await Promise.all([
      db.query(`select * from public.authorized_roster order by student_code asc`),
      db.query(
        `select ri.*, t.name as track_name
         from public.roster_issues ri
         left join public.tracks t on t.id = ri.track_id
         order by ri.resolved asc, ri.created_at desc`,
      ),
    ]);
    return {
      roster: rosterRes.rows,
      issues: issuesRes.rows,
    };
  }

  async function getAuditLogs(trackId = null, limit = 100) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
    const res = await db.query(
      `select a.*, s.email as actor_email, s.display_name as actor_name
       from public.audit_log a
       left join public.staff s on s.user_id = a.actor
       where ($1::uuid is null or a.track_id = $1)
       order by a.created_at desc, a.id desc
       limit $2`,
      [trackId, safeLimit],
    );
    return res.rows;
  }

  return {
    getActivePeriod,
    listTracksForUser,
    userCanAccessTrack,
    listSheetTabs,
    createTrack,
    updateTrack,
    previewRosterCsv,
    importRosterCsv,
    resolveRosterIssue,
    syncTrack,
    applyFirstImportDecision,
    dispatchQueue,
    decideDismissalReview,
    getTrackAttendance,
    getDeliveries,
    getDismissalReviews,
    getRosterAndIssues,
    getAuditLogs,
  };
}
