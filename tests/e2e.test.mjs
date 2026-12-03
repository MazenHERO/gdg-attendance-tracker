import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { startServer } from '../src/server.js';
import { createEmailProvider } from '../src/email/provider.js';
import { DEV_PASSWORD } from '../src/db/client.js';
import { parseCsvGrid } from '../src/import/csv.js';
import { buildHubSignInUrl } from '../public/js/api.js';

async function startTestApp({ sheetsClient } = {}) {
  const emailProvider = createEmailProvider({ mode: 'memory_test' });
  const app = await startServer({
    port: 0,
    emailProvider,
    sheetsClient,
    quiet: true,
  });

  async function api(path, { method = 'GET', token = null, body = undefined } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${app.address}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }

  async function signIn(email, password = DEV_PASSWORD) {
    const res = await api('/api/auth/signin', {
      method: 'POST',
      body: { email, password },
    });
    return res;
  }

  async function getFullStackTrack(token) {
    const res = await api('/api/tracks', { token });
    assert.equal(res.status, 200);
    const track = res.data.tracks.find((t) => t.slug === 'full-stack');
    assert.ok(track, 'Expected seeded Full Stack track');
    return track;
  }

  return { app, emailProvider, api, signIn, getFullStackTrack };
}

function buildTrackCsv({
  sessions,
  rows,
  includeBoundary = true,
  extraHeaders = ['Summary'],
}) {
  const lines = [
    'GDG AASTMT Attendance 2026',
    '',
    '',
    '',
    '',
    ['', '', ...sessions.map((s) => s.title), '', ...extraHeaders.map(() => '')].join(','),
    ['', '', ...sessions.map((s) => s.date), '', ...extraHeaders.map(() => '')].join(','),
    ['', '', ...sessions.map((s) => s.state), '', ...extraHeaders.map(() => '')].join(','),
    '',
    [
      'Student ID',
      'Full Name',
      ...sessions.map((_, idx) => `S${idx + 1}`),
      ...(includeBoundary ? ['Session boundary'] : []),
      ...extraHeaders,
    ].join(','),
    ...rows.map((r) => [
      r.code,
      r.name,
      ...r.marks,
      ...(includeBoundary ? [''] : []),
      ...(r.extra ?? extraHeaders.map(() => '0')),
    ].join(',')),
  ];
  return lines.join('\n');
}

function makeHeldSessions(count) {
  return Array.from({ length: count }, (_, idx) => ({
    title: `Session ${idx + 1}`,
    date: `2026-10-${String(idx + 1).padStart(2, '0')}`,
    state: 'Held',
  }));
}

async function setupReviewedTrack(api, opsToken, trackId, rosterCsv, initialTrackCsv) {
  const rosterRes = await api('/api/roster/import', {
    method: 'POST',
    token: opsToken,
    body: { csvText: rosterCsv, fileName: 'synthetic-roster.csv' },
  });
  assert.equal(rosterRes.status, 200);

  const firstSync = await api(`/api/tracks/${trackId}/sync`, {
    method: 'POST',
    token: opsToken,
    body: { source: 'csv', csvText: initialTrackCsv },
  });
  assert.equal(firstSync.status, 200);
  assert.equal(firstSync.data.firstImportPendingReview, true);

  const decision = await api(`/api/tracks/${trackId}/first-import-decision`, {
    method: 'POST',
    token: opsToken,
    body: { action: 'skip_baseline', studentCodes: [], enableAutomation: true },
  });
  assert.equal(decision.status, 200);
}

describe('E2E Suite: RBAC & Privacy', () => {
  test('enforces 401 unauthenticated, 403 non-staff, instructor scoping, and hides roster_email', async () => {
    const { app, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsSignIn = await signIn('ops@gdg.test');
      assert.equal(opsSignIn.status, 200);
      const opsToken = opsSignIn.data.token;
      const track = await getFullStackTrack(opsToken);

      // Import roster and sync one synthetic student so attendance response has a student row
      await api('/api/roster/import', {
        method: 'POST',
        token: opsToken,
        body: {
          csvText: 'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
          fileName: 'roster.csv',
        },
      });
      await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(1),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
          }),
        },
      });

      // Unauthenticated requests -> 401
      assert.equal((await api('/api/tracks')).status, 401);
      assert.equal((await api(`/api/tracks/${track.id}/attendance`)).status, 401);
      assert.equal((await api(`/api/tracks/${track.id}/sync`, { method: 'POST', body: {} })).status, 401);
      assert.equal((await api('/api/roster')).status, 401);

      // Non-staff -> 403
      const nonStaffRes = await signIn('nostaff@gdg.test');
      assert.equal(nonStaffRes.status, 403);

      // Assigned instructor -> can read Full Stack attendance without roster_email
      const inst1SignIn = await signIn('instructor@gdg.test');
      assert.equal(inst1SignIn.status, 200);
      const inst1Token = inst1SignIn.data.token;

      const attRes = await api(`/api/tracks/${track.id}/attendance`, { token: inst1Token });
      assert.equal(attRes.status, 200);
      assert.equal(attRes.data.students.length, 1);
      const st = attRes.data.students[0];
      assert.equal(st.student_code, '00412');
      assert.equal(Object.hasOwn(st, 'roster_email'), false);
      assert.equal(st.roster_matched, true);

      // Instructor gets 403 on all operations endpoints
      assert.equal(
        (await api(`/api/tracks/${track.id}/sync`, { method: 'POST', token: inst1Token, body: { source: 'csv', csvText: '' } })).status,
        403,
      );
      assert.equal((await api('/api/roster', { token: inst1Token })).status, 403);
      assert.equal(
        (await api('/api/dismissals/00000000-0000-0000-0000-000000000001/decide', {
          method: 'POST',
          token: inst1Token,
          body: { decision: 'approve', note: 'test' },
        })).status,
        403,
      );
      assert.equal((await api(`/api/tracks/${track.id}/deliveries`, { token: inst1Token })).status, 403);

      // Unassigned instructor2 -> 403 on Full Stack
      const inst2SignIn = await signIn('instructor2@gdg.test');
      assert.equal(inst2SignIn.status, 200);
      const inst2Att = await api(`/api/tracks/${track.id}/attendance`, { token: inst2SignIn.data.token });
      assert.equal(inst2Att.status, 403);
    } finally {
      await app.close();
    }
  });
});

describe('E2E Suite: Case 1 (3 vs 4 absences)', () => {
  test('sends 0 warnings at 3 absences (+ Present session), then 1 warning email at 4th held absence', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      const rosterCsv = 'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test';
      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        rosterCsv,
        buildTrackCsv({
          sessions: makeHeldSessions(1),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
        }),
      );

      // 3 held-session absences -> 0 warnings
      const sync3 = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(3),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent'] }],
          }),
        },
      });
      assert.equal(sync3.status, 200);
      assert.equal(sync3.data.warningsQueued, 0);
      assert.equal(emailProvider.sentMessages.length, 0);

      // Add a Present session -> still 3 absences, 0 warnings
      const sync3PlusPresent = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Present'] }],
          }),
        },
      });
      assert.equal(sync3PlusPresent.status, 200);
      assert.equal(emailProvider.sentMessages.length, 0);

      // Add a 4th held-session absence -> 1 warning email sent
      const sessions5 = makeHeldSessions(5);
      const sync4 = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: sessions5,
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Present', 'Absent'] }],
          }),
        },
      });
      assert.equal(sync4.status, 200);
      assert.equal(sync4.data.warningsQueued, 1);
      assert.equal(sync4.data.dispatch.sent, 1);
      assert.equal(emailProvider.sentMessages.length, 1);

      const sent = emailProvider.sentMessages[0];
      assert.equal(sent.to, 'sara.ahmed@example.test');
      assert.equal(sent.subject, 'Attendance warning — GDG AASTMT Full Stack');
      assert.equal(sent.replyTo, track.reply_to_email);
      assert.match(sent.text, /\bHi Sara,/);
      assert.match(sent.text, /\b4 recorded absences\b/);
      assert.match(sent.text, /Session 1 \(2026-10-01\)/);
      assert.match(sent.text, /Session 2 \(2026-10-02\)/);
      assert.match(sent.text, /Session 3 \(2026-10-03\)/);
      assert.match(sent.text, /Session 5 \(2026-10-05\)/);
      assert.ok(sent.text.includes(track.reply_to_email));
    } finally {
      await app.close();
    }
  });
});

describe('E2E Suite: Case 2 (Excused, Blank, Cancelled)', () => {
  test('Excused, blank, and Cancelled+Absent add 0 absences; blank Held appears in missing_records', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      const sessions = [
        { title: 'Held Present', date: '2026-10-01', state: 'Held' },
        { title: 'Held Excused', date: '2026-10-02', state: 'Held' },
        { title: 'Held Missing', date: '2026-10-03', state: 'Held' },
        { title: 'Cancelled Absent', date: '2026-10-04', state: 'Cancelled' },
        { title: 'Cancelled Blank', date: '2026-10-05', state: 'Cancelled' },
        { title: 'Held Absent', date: '2026-10-06', state: 'Held' },
      ];

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
        buildTrackCsv({
          sessions,
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present', 'Excused', '', 'Absent', '', 'Absent'] }],
        }),
      );

      const attRes = await api(`/api/tracks/${track.id}/attendance`, { token: opsToken });
      assert.equal(attRes.status, 200);
      const student = attRes.data.students.find((s) => s.student_code === '00412');
      assert.equal(student.absence_count, 1);
      assert.equal(student.excused_count, 1);
      assert.equal(student.present_count, 1);
      assert.equal(student.missing_count, 1);
      assert.deepEqual(student.missing_records, [
        { col_index: 4, title: 'Held Missing', session_date: '2026-10-03' },
      ]);
      assert.deepEqual(student.missed_sessions, [
        { col_index: 7, title: 'Held Absent', session_date: '2026-10-06' },
      ]);
      assert.equal(emailProvider.sentMessages.length, 0);
    } finally {
      await app.close();
    }
  });
});

describe('E2E Suite: Case 3 (Duplicates, concurrency, missing/conflicting email)', () => {
  test('sends zero duplicate emails on reimport + concurrent syncs, and flags missing/duplicate/conflicting roster rows without sending', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      const rosterCsv = [
        'Student ID,Full Name,Email',
        '00412,Sara Ahmed,sara.ahmed@example.test',
        '00413,Omar NoEmail,',
        '00414,Lina Dup,lina@example.test',
        '00414,Lina Dup,lina@example.test',
        '00415,Kareem Conflict,k1@example.test',
        '00415,Kareem Conflict,k2@example.test',
      ].join('\n');

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        rosterCsv,
        buildTrackCsv({
          sessions: makeHeldSessions(1),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
        }),
      );

      // Reimport exact same roster CSV
      const reimportRes = await api('/api/roster/import', {
        method: 'POST',
        token: opsToken,
        body: { csvText: rosterCsv, fileName: 'roster-reimport.csv' },
      });
      assert.equal(reimportRes.status, 200);

      // Verify roster issues flagged
      const rosterGet = await api('/api/roster', { token: opsToken });
      assert.equal(rosterGet.status, 200);
      const openIssues = rosterGet.data.issues.filter((i) => !i.resolved);
      assert.ok(openIssues.some((i) => i.student_code === '00413' && i.issue_type === 'missing_email'));
      assert.ok(openIssues.some((i) => i.student_code === '00414' && i.issue_type === 'duplicate_id'));
      assert.ok(openIssues.some((i) => i.student_code === '00415' && i.issue_type === 'conflicting_match'));

      // Concurrent syncs where all 4 students have 4 held absences
      const trackCsv4 = buildTrackCsv({
        sessions: makeHeldSessions(4),
        rows: [
          { code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] },
          { code: '00413', name: 'Omar NoEmail', marks: ['Absent', 'Absent', 'Absent', 'Absent'] },
          { code: '00414', name: 'Lina Dup', marks: ['Absent', 'Absent', 'Absent', 'Absent'] },
          { code: '00415', name: 'Kareem Conflict', marks: ['Absent', 'Absent', 'Absent', 'Absent'] },
        ],
      });

      const [r1, r2] = await Promise.all([
        api(`/api/tracks/${track.id}/sync`, { method: 'POST', token: opsToken, body: { source: 'csv', csvText: trackCsv4 } }),
        api(`/api/tracks/${track.id}/sync`, { method: 'POST', token: opsToken, body: { source: 'csv', csvText: trackCsv4 } }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);

      // Exactly 1 email sent (to 00412 only), 0 duplicates, 0 sent to 00413/00414/00415
      assert.equal(emailProvider.sentMessages.length, 1);
      assert.equal(emailProvider.sentMessages[0].to, 'sara.ahmed@example.test');
    } finally {
      await app.close();
    }
  });
});

describe('E2E Suite: Case 4 (Correction withdrawal & unset dismissal threshold)', () => {
  test('withdraws queued warning when 4th absence is corrected before dispatch, and leaves 5-absence student active when dismissal_threshold is null', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);
      assert.equal(track.dismissal_threshold, null);

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        [
          'Student ID,Full Name,Email',
          '00412,Sara Ahmed,sara.ahmed@example.test',
          '00009,Omar Hassan,omar.hassan@example.test',
        ].join('\n'),
        buildTrackCsv({
          sessions: makeHeldSessions(1),
          rows: [
            { code: '00412', name: 'Sara Ahmed', marks: ['Present'] },
            { code: '00009', name: 'Omar Hassan', marks: ['Present'] },
          ],
        }),
      );

      // Sync 4 absences for 00412 with dispatchEmails: false so warning sits in queue
      const syncQueued = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          dispatchEmails: false,
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [
              { code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] },
              { code: '00009', name: 'Omar Hassan', marks: ['Present', 'Present', 'Present', 'Present'] },
            ],
          }),
        },
      });
      assert.equal(syncQueued.status, 200);
      assert.equal(syncQueued.data.warningsQueued, 1);
      assert.equal(emailProvider.sentMessages.length, 0);

      // Correct 00412's 4th absence back to Present and run sync + dispatch -> queued warning is withdrawn
      const syncCorrected = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [
              { code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Present'] },
              { code: '00009', name: 'Omar Hassan', marks: ['Present', 'Present', 'Present', 'Present'] },
            ],
          }),
        },
      });
      assert.equal(syncCorrected.status, 200);
      assert.equal(syncCorrected.data.warningsWithdrawn, 1);
      assert.equal(emailProvider.sentMessages.length, 0);

      const deliveriesAfterWithdraw = await api(`/api/tracks/${track.id}/deliveries`, { token: opsToken });
      assert.equal(deliveriesAfterWithdraw.data.deliveries[0].status, 'withdrawn');

      // Student 00009 reaches 4 absences (warning sent), then 5th held absence while dismissal_threshold is null
      await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [
              { code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Present'] },
              { code: '00009', name: 'Omar Hassan', marks: ['Absent', 'Absent', 'Absent', 'Absent'] },
            ],
          }),
        },
      });
      assert.equal(emailProvider.sentMessages.length, 1);
      assert.equal(emailProvider.sentMessages[0].to, 'omar.hassan@example.test');

      await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(5),
            rows: [
              { code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Present', 'Present'] },
              { code: '00009', name: 'Omar Hassan', marks: ['Absent', 'Absent', 'Absent', 'Absent', 'Absent'] },
            ],
          }),
        },
      });

      const attRes = await api(`/api/tracks/${track.id}/attendance`, { token: opsToken });
      const omar = attRes.data.students.find((s) => s.student_code === '00009');
      assert.equal(omar.absence_count, 5);
      assert.equal(omar.track_status, 'active');

      const dismRes = await api(`/api/tracks/${track.id}/dismissals`, { token: opsToken });
      assert.equal(dismRes.status, 200);
      assert.equal(dismRes.data.reviews.length, 0);
    } finally {
      await app.close();
    }
  });
});

describe('E2E Suite: Case 5 (Dismissal threshold configured + human approval)', () => {
  test('opens in_review at 5th absence, defer/dismiss keep student active with 0 dismissal emails, and re-open + approve dismisses student and sends 1 notice', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsSignIn = await signIn('ops@gdg.test');
      const opsToken = opsSignIn.data.token;
      const opsUserId = opsSignIn.data.user.user_id;
      const track = await getFullStackTrack(opsToken);

      // Configure dismissal_threshold = 5
      const patchRes = await api(`/api/tracks/${track.id}`, {
        method: 'PATCH',
        token: opsToken,
        body: { dismissal_threshold: 5 },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.data.track.dismissal_threshold, 5);

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
        buildTrackCsv({
          sessions: makeHeldSessions(1),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
        }),
      );

      // 4 absences -> warning sent
      const sync4 = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(5),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present', 'Absent', 'Absent', 'Absent', 'Absent'] }],
          }),
        },
      });
      assert.equal(sync4.status, 200);
      assert.equal(emailProvider.sentMessages.length, 1);

      // 5th held absence -> enters in_review, 0 dismissal emails yet
      const csv5Abs = buildTrackCsv({
        sessions: makeHeldSessions(6),
        rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present', 'Absent', 'Absent', 'Absent', 'Absent', 'Absent'] }],
      });
      const sync5 = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'csv', csvText: csv5Abs },
      });
      assert.equal(sync5.status, 200);
      assert.equal(sync5.data.dismissalReviewsOpened, 1);
      assert.equal(emailProvider.sentMessages.length, 1); // only the earlier warning

      let dismRes = await api(`/api/tracks/${track.id}/dismissals`, { token: opsToken });
      assert.equal(dismRes.data.reviews.length, 1);
      const firstReview = dismRes.data.reviews[0];
      assert.equal(firstReview.status, 'in_review');

      // Defer -> student active, 0 dismissal emails
      const deferRes = await api(`/api/dismissals/${firstReview.id}/decide`, {
        method: 'POST',
        token: opsToken,
        body: { decision: 'defer', note: 'Checking excused docs' },
      });
      assert.equal(deferRes.status, 200);
      assert.equal(deferRes.data.status, 'deferred');
      assert.equal(emailProvider.sentMessages.length, 1);

      // Dismiss review -> student active, 0 dismissal emails
      const dismissRes = await api(`/api/dismissals/${firstReview.id}/decide`, {
        method: 'POST',
        token: opsToken,
        body: { decision: 'dismiss', note: 'Given another chance' },
      });
      assert.equal(dismissRes.status, 200);
      assert.equal(dismissRes.data.status, 'review_dismissed');
      assert.equal(emailProvider.sentMessages.length, 1);

      let attRes = await api(`/api/tracks/${track.id}/attendance`, { token: opsToken });
      assert.equal(attRes.data.students[0].track_status, 'active');

      // Re-open on next sync -> new in_review opened, then approve
      const resync = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'csv', csvText: csv5Abs },
      });
      assert.equal(resync.status, 200);
      assert.equal(resync.data.dismissalReviewsOpened, 1);

      dismRes = await api(`/api/tracks/${track.id}/dismissals`, { token: opsToken });
      const reopened = dismRes.data.reviews.find((r) => r.status === 'in_review');
      assert.ok(reopened);

      const approveRes = await api(`/api/dismissals/${reopened.id}/decide`, {
        method: 'POST',
        token: opsToken,
        body: { decision: 'approve', note: 'Approved after 5 unexcused absences' },
      });
      assert.equal(approveRes.status, 200);
      assert.equal(approveRes.data.status, 'approved');
      assert.equal(approveRes.data.dispatch.sent, 1);

      // Check review metadata (approver + timestamp + note)
      dismRes = await api(`/api/tracks/${track.id}/dismissals`, { token: opsToken });
      const approvedReview = dismRes.data.reviews.find((r) => r.id === reopened.id);
      assert.equal(approvedReview.status, 'approved');
      assert.equal(approvedReview.decided_by, opsUserId);
      assert.ok(approvedReview.decided_at);
      assert.equal(approvedReview.decision_note, 'Approved after 5 unexcused absences');

      // Check student state preserved & marked dismissed
      attRes = await api(`/api/tracks/${track.id}/attendance`, { token: opsToken });
      const sara = attRes.data.students.find((s) => s.student_code === '00412');
      assert.equal(sara.track_status, 'dismissed');
      assert.ok(sara.dismissed_at);
      assert.equal(sara.absence_count, 5);
      assert.equal(sara.present_count, 1);
      assert.equal(sara.missed_sessions.length, 5);

      // Exactly 1 private dismissal notice sent
      const dismissalEmails = emailProvider.sentMessages.filter((m) => m.subject.startsWith('Dismissal notice'));
      assert.equal(dismissalEmails.length, 1);
      assert.equal(dismissalEmails[0].to, 'sara.ahmed@example.test');
      assert.equal(dismissalEmails[0].subject, 'Dismissal notice — GDG AASTMT Full Stack');
      assert.match(dismissalEmails[0].text, /5 total in Full Stack/);
    } finally {
      await app.close();
    }
  });
});

describe('E2E Suite: Bonus Safety Checks', () => {
  test('First-Import Preview holds historical qualifiers until skip_baseline or send_historical is chosen', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const fullStack = await getFullStackTrack(opsToken);

      await api('/api/roster/import', {
        method: 'POST',
        token: opsToken,
        body: {
          csvText: [
            'Student ID,Full Name,Email',
            '00412,Sara Ahmed,sara.ahmed@example.test',
            '00009,Omar Hassan,omar.hassan@example.test',
          ].join('\n'),
          fileName: 'roster.csv',
        },
      });

      const historicalCsv = buildTrackCsv({
        sessions: makeHeldSessions(4),
        rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] }],
      });

      // Track 1: skip_baseline
      const first1 = await api(`/api/tracks/${fullStack.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'csv', csvText: historicalCsv },
      });
      assert.equal(first1.status, 200);
      assert.equal(first1.data.firstImportPendingReview, true);
      assert.equal(first1.data.firstImportPreview.length, 1);
      assert.equal(first1.data.firstImportPreview[0].student_code, '00412');
      assert.equal(emailProvider.sentMessages.length, 0);

      const skipRes = await api(`/api/tracks/${fullStack.id}/first-import-decision`, {
        method: 'POST',
        token: opsToken,
        body: { action: 'skip_baseline', studentCodes: ['00412'], enableAutomation: true },
      });
      assert.equal(skipRes.status, 200);
      assert.equal(emailProvider.sentMessages.length, 0);

      // Subsequent sync does not send historical warning for 00412
      await api(`/api/tracks/${fullStack.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'csv', csvText: historicalCsv },
      });
      assert.equal(emailProvider.sentMessages.length, 0);

      // Track 2: send_historical
      const createTrack2 = await api('/api/tracks', {
        method: 'POST',
        token: opsToken,
        body: { name: 'UI/UX', sheetGid: '998877', enabled: true },
      });
      assert.equal(createTrack2.status, 201);
      const track2 = createTrack2.data.track;

      const histCsv2 = buildTrackCsv({
        sessions: makeHeldSessions(4),
        rows: [{ code: '00009', name: 'Omar Hassan', marks: ['Absent', 'Absent', 'Absent', 'Absent'] }],
      });
      const first2 = await api(`/api/tracks/${track2.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'csv', csvText: histCsv2 },
      });
      assert.equal(first2.data.firstImportPendingReview, true);
      assert.equal(emailProvider.sentMessages.length, 0);

      const sendHistRes = await api(`/api/tracks/${track2.id}/first-import-decision`, {
        method: 'POST',
        token: opsToken,
        body: { action: 'send_historical', studentCodes: ['00009'], enableAutomation: true },
      });
      assert.equal(sendHistRes.status, 200);
      assert.equal(sendHistRes.data.dispatch.sent, 1);
      assert.equal(emailProvider.sentMessages.length, 1);
      assert.equal(emailProvider.sentMessages[0].to, 'omar.hassan@example.test');
    } finally {
      await app.close();
    }
  });

  test('layout change (Session boundary removed) pauses email processing (email_paused = true)', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
        buildTrackCsv({
          sessions: makeHeldSessions(1),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
        }),
      );

      // Sync with Session boundary removed -> paused_layout_error, email_paused = true
      const brokenCsv = buildTrackCsv({
        sessions: makeHeldSessions(4),
        rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] }],
        includeBoundary: false,
      });

      const brokenSync = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'csv', csvText: brokenCsv },
      });
      assert.equal(brokenSync.status, 200);
      assert.equal(brokenSync.data.ok, false);
      assert.equal(brokenSync.data.status, 'paused_layout_error');
      assert.equal(emailProvider.sentMessages.length, 0);

      const updatedTrack = await getFullStackTrack(opsToken);
      assert.equal(updatedTrack.email_paused, true);
      assert.match(updatedTrack.pause_reason, /Session boundary/i);
    } finally {
      await app.close();
    }
  });

  test('reconciles uncertain delivery before resending without duplicating', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
        buildTrackCsv({
          sessions: makeHeldSessions(1),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
        }),
      );

      // Simulate provider timeout after actually sending the email
      emailProvider.setFault('all', 'uncertain');
      emailProvider.setUncertainOutcome('sent');

      const syncRes = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] }],
          }),
        },
      });
      assert.equal(syncRes.status, 200);
      assert.equal(syncRes.data.dispatch.uncertain, 1);
      assert.equal(emailProvider.sentMessages.length, 1);

      let delivRes = await api(`/api/tracks/${track.id}/deliveries`, { token: opsToken });
      assert.equal(delivRes.data.deliveries[0].status, 'uncertain');

      // Clear fault and dispatch queue -> reconciles to 'sent' without sending a second message
      emailProvider.setFault(null, null);
      const dispatchRes = await api(`/api/tracks/${track.id}/deliveries/dispatch`, {
        method: 'POST',
        token: opsToken,
        body: { dryRun: false },
      });
      assert.equal(dispatchRes.status, 200);
      assert.equal(dispatchRes.data.reconciledSent, 1);
      assert.equal(dispatchRes.data.sent, 0);
      assert.equal(emailProvider.sentMessages.length, 1);

      delivRes = await api(`/api/tracks/${track.id}/deliveries`, { token: opsToken });
      assert.equal(delivRes.data.deliveries[0].status, 'sent');
      assert.ok(delivRes.data.deliveries[0].provider_message_id);
    } finally {
      await app.close();
    }
  });

  test('dry-run mode previews recipients without sending emails', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
        buildTrackCsv({
          sessions: makeHeldSessions(1),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
        }),
      );

      const drySync = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          dryRun: true,
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] }],
          }),
        },
      });
      assert.equal(drySync.status, 200);
      assert.equal(drySync.data.dryRun, true);
      assert.equal(drySync.data.dryRunPreview.length, 1);
      assert.equal(drySync.data.dryRunPreview[0].recipient_email, 'sara.ahmed@example.test');
      assert.equal(drySync.data.dryRunPreview[0].subject, 'Attendance warning — GDG AASTMT Full Stack');
      assert.equal(emailProvider.sentMessages.length, 0);

      // Delivery remains queued until real dispatch
      const delivRes = await api(`/api/tracks/${track.id}/deliveries`, { token: opsToken });
      assert.equal(delivRes.data.deliveries[0].status, 'queued');
    } finally {
      await app.close();
    }
  });

  test('allows queuing and sending a fresh warning if a previously withdrawn student reaches 4 absences again', async () => {
    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp();
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      await setupReviewedTrack(
        api,
        opsToken,
        track.id,
        'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
        buildTrackCsv({
          sessions: makeHeldSessions(3),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent'] }],
        }),
      );

      // Reach 4 absences without dispatching immediately, then correct back to Present -> withdrawn
      await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          dispatchEmails: false,
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] }],
          }),
        },
      });
      await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(4),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Present'] }],
          }),
        },
      });
      assert.equal(emailProvider.sentMessages.length, 0);

      // Later reaches a 4th held absence in Session 5 -> queues attempt 2 and sends 1 warning
      const resync = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(5),
            rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Present', 'Absent'] }],
          }),
        },
      });
      assert.equal(resync.status, 200);
      assert.equal(resync.data.warningsQueued, 1);
      assert.equal(resync.data.dispatch.sent, 1);
      assert.equal(emailProvider.sentMessages.length, 1);
      assert.equal(emailProvider.sentMessages[0].to, 'sara.ahmed@example.test');
    } finally {
      await app.close();
    }
  });

  test('syncs google_sheets source when fetchTabGrid returns { title, grid }', async () => {
    let currentGrid = parseCsvGrid(
      buildTrackCsv({
        sessions: makeHeldSessions(1),
        rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Present'] }],
      }),
    );
    const stubSheetsClient = {
      isConfigured: () => true,
      fetchTabGrid: async () => ({ title: 'Full Stack', grid: currentGrid }),
    };

    const { app, emailProvider, api, signIn, getFullStackTrack } = await startTestApp({
      sheetsClient: stubSheetsClient,
    });
    try {
      const opsToken = (await signIn('ops@gdg.test')).data.token;
      const track = await getFullStackTrack(opsToken);

      await api('/api/roster/import', {
        method: 'POST',
        token: opsToken,
        body: {
          csvText: 'Student ID,Full Name,Email\n00412,Sara Ahmed,sara.ahmed@example.test',
          fileName: 'synthetic-roster.csv',
        },
      });

      const firstSync = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'google_sheets' },
      });
      assert.equal(firstSync.status, 200);
      assert.equal(firstSync.data.firstImportPendingReview, true);

      await api(`/api/tracks/${track.id}/first-import-decision`, {
        method: 'POST',
        token: opsToken,
        body: { action: 'skip_baseline', studentCodes: [], enableAutomation: true },
      });

      currentGrid = parseCsvGrid(
        buildTrackCsv({
          sessions: makeHeldSessions(4),
          rows: [{ code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', 'Absent', 'Absent'] }],
        }),
      );
      const nextSync = await api(`/api/tracks/${track.id}/sync`, {
        method: 'POST',
        token: opsToken,
        body: { source: 'google_sheets' },
      });
      assert.equal(nextSync.status, 200);
      assert.equal(nextSync.data.warningsQueued, 1);
      assert.equal(nextSync.data.dispatch.sent, 1);
      assert.equal(emailProvider.sentMessages.length, 1);
      assert.equal(emailProvider.sentMessages[0].to, 'sara.ahmed@example.test');
    } finally {
      await app.close();
    }
  });
});

describe('E2E Suite: Hub Auth & Live Track Authorization', () => {
  test('disables /api/auth/signin in production even if DEV_STAFF_PASSWORD is set', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDevPw = process.env.DEV_STAFF_PASSWORD;
    process.env.NODE_ENV = 'production';
    process.env.DEV_STAFF_PASSWORD = 'override-attempt-password';

    const app = await startServer({
      port: 0,
      emailProvider: createEmailProvider({ mode: 'memory_test' }),
      quiet: true,
      hubAuth: true,
      verifyHubToken: async () => null,
    });
    try {
      const res = await fetch(`${app.address}/api/auth/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ops@gdg.test', password: 'override-attempt-password' }),
      });
      const data = await res.json();
      assert.equal(res.status, 403);
      assert.match(data.error, /disabled in production/i);
    } finally {
      await app.close();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevDevPw === undefined) delete process.env.DEV_STAFF_PASSWORD;
      else process.env.DEV_STAFF_PASSWORD = prevDevPw;
    }
  });

  test('enforces Hub track scoping, hides roster_email, and immediately revokes removed instructor without affecting peers', async () => {
    const tokens = new Map([
      [
        'ops-token',
        {
          authUser: {
            id: '11111111-1111-4111-8111-111111111111',
            email: 'hub-ops@gdg.test',
            email_confirmed_at: '2026-10-01T00:00:00Z',
          },
          hubAccess: {
            display_name: 'Hub Ops',
            is_operations: true,
            is_active_staff: true,
            assigned_tracks: [],
          },
        },
      ],
      [
        'robotics-inst-1',
        {
          authUser: {
            id: '22222222-2222-4222-8222-222222222222',
            email: 'robotics1@gdg.test',
            email_confirmed_at: '2026-10-01T00:00:00Z',
          },
          hubAccess: {
            display_name: 'Robotics One',
            is_operations: false,
            is_active_staff: true,
            assigned_tracks: [{ slug: 'robotics', attendance_track_id: null }],
          },
        },
      ],
      [
        'robotics-inst-2',
        {
          authUser: {
            id: '33333333-3333-4333-8333-333333333333',
            email: 'robotics2@gdg.test',
            email_confirmed_at: '2026-10-01T00:00:00Z',
          },
          hubAccess: {
            display_name: 'Robotics Two',
            is_operations: false,
            is_active_staff: true,
            assigned_tracks: [{ slug: 'robotics', attendance_track_id: null }],
          },
        },
      ],
    ]);

    const app = await startServer({
      port: 0,
      emailProvider: createEmailProvider({ mode: 'memory_test' }),
      quiet: true,
      hubAuth: true,
      verifyHubToken: async (token) => tokens.get(token) || null,
    });

    async function api(path, { method = 'GET', token = null, body = undefined } = {}) {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`${app.address}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json();
      return { status: res.status, data };
    }

    try {
      // Operations creates an enabled Robotics track and syncs a student
      const createRes = await api('/api/tracks', {
        method: 'POST',
        token: 'ops-token',
        body: { name: 'Robotics', sheetGid: '555555', enabled: true },
      });
      assert.equal(createRes.status, 201);
      const roboticsTrack = createRes.data.track;
      assert.equal(roboticsTrack.slug, 'robotics');

      const tracksOpsRes = await api('/api/tracks', { token: 'ops-token' });
      assert.equal(tracksOpsRes.status, 200);
      const fullStackTrack = tracksOpsRes.data.tracks.find((t) => t.slug === 'full-stack');
      assert.ok(fullStackTrack);

      await api('/api/roster/import', {
        method: 'POST',
        token: 'ops-token',
        body: {
          csvText: 'Student ID,Full Name,Email\n00901,Omar Ali,omar.ali@example.test',
          fileName: 'roster.csv',
        },
      });
      await api(`/api/tracks/${roboticsTrack.id}/sync`, {
        method: 'POST',
        token: 'ops-token',
        body: {
          source: 'csv',
          csvText: buildTrackCsv({
            sessions: makeHeldSessions(1),
            rows: [{ code: '00901', name: 'Omar Ali', marks: ['Present'] }],
          }),
        },
      });

      // Robotics instructor 1 sees only Robotics, can read Robotics without roster_email, gets 403 on Full Stack
      const inst1Tracks = await api('/api/tracks', { token: 'robotics-inst-1' });
      assert.equal(inst1Tracks.status, 200);
      assert.deepEqual(
        inst1Tracks.data.tracks.map((t) => t.slug),
        ['robotics'],
      );

      const inst1Robotics = await api(`/api/tracks/${roboticsTrack.id}/attendance`, { token: 'robotics-inst-1' });
      assert.equal(inst1Robotics.status, 200);
      assert.equal(inst1Robotics.data.students.length, 1);
      assert.equal(Object.hasOwn(inst1Robotics.data.students[0], 'roster_email'), false);
      assert.equal(inst1Robotics.data.students[0].roster_matched, true);

      const inst1FullStack = await api(`/api/tracks/${fullStackTrack.id}/attendance`, { token: 'robotics-inst-1' });
      assert.equal(inst1FullStack.status, 403);

      // Revoke Robotics from instructor 1 in Hub -> immediate 403 on very next request, while instructor 2 keeps access
      tokens.get('robotics-inst-1').hubAccess = {
        display_name: 'Robotics One',
        is_operations: false,
        is_active_staff: false,
        assigned_tracks: [],
      };

      const revokedMe = await api('/api/me', { token: 'robotics-inst-1' });
      assert.equal(revokedMe.status, 200);
      assert.equal(revokedMe.data.user.has_staff_access, false);

      const revokedTracks = await api('/api/tracks', { token: 'robotics-inst-1' });
      assert.equal(revokedTracks.status, 403);
      assert.equal(revokedTracks.data.code, 'NO_STAFF_ACCESS');

      const revokedAtt = await api(`/api/tracks/${roboticsTrack.id}/attendance`, { token: 'robotics-inst-1' });
      assert.equal(revokedAtt.status, 403);

      const inst2Tracks = await api('/api/tracks', { token: 'robotics-inst-2' });
      assert.equal(inst2Tracks.status, 200);
      assert.deepEqual(
        inst2Tracks.data.tracks.map((t) => t.slug),
        ['robotics'],
      );
      const inst2Att = await api(`/api/tracks/${roboticsTrack.id}/attendance`, { token: 'robotics-inst-2' });
      assert.equal(inst2Att.status, 200);
      assert.equal(inst2Att.data.students.length, 1);
    } finally {
      await app.close();
    }
  });

  test('returns has_staff_access: false on /api/me and 403 NO_STAFF_ACCESS on track endpoints for unassigned user', async () => {
    const app = await startServer({
      port: 0,
      emailProvider: createEmailProvider({ mode: 'memory_test' }),
      quiet: true,
      hubAuth: true,
      verifyHubToken: async (token) => {
        if (token === 'unassigned-token') {
          return {
            authUser: {
              id: '44444444-4444-4444-8444-444444444444',
              email: 'member@gdg.test',
              email_confirmed_at: '2026-10-01T00:00:00Z',
            },
            hubAccess: {
              display_name: 'Regular Member',
              is_operations: false,
              is_active_staff: false,
              assigned_tracks: [],
            },
          };
        }
        return null;
      },
    });

    try {
      const meRes = await fetch(`${app.address}/api/me`, {
        headers: { Authorization: 'Bearer unassigned-token' },
      });
      const meData = await meRes.json();
      assert.equal(meRes.status, 200);
      assert.equal(meData.user.email, 'member@gdg.test');
      assert.equal(meData.user.role, null);
      assert.equal(meData.user.has_staff_access, false);

      const tracksRes = await fetch(`${app.address}/api/tracks`, {
        headers: { Authorization: 'Bearer unassigned-token' },
      });
      const tracksData = await tracksRes.json();
      assert.equal(tracksRes.status, 403);
      assert.equal(tracksData.code, 'NO_STAFF_ACCESS');

      const attRes = await fetch(`${app.address}/api/tracks/00000000-0000-0000-0000-000000000001/attendance`, {
        headers: { Authorization: 'Bearer unassigned-token' },
      });
      const attData = await attRes.json();
      assert.equal(attRes.status, 403);
      assert.equal(attData.code, 'NO_STAFF_ACCESS');
    } finally {
      await app.close();
    }
  });

  test('buildHubSignInUrl strips hashes and token params from returnTo while preserving track query', () => {
    const url = buildHubSignInUrl(
      'https://mazenhero.github.io/gdg-aastmt-hub/#old-hash',
      'https://mazenhero.github.io/gdg-attendance-tracker/?track=robotics&access_token=leak&refresh_token=r#access_token=secret&type=recovery',
    );
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, 'https://mazenhero.github.io/gdg-aastmt-hub/');
    assert.equal(parsed.hash, '');
    assert.equal(
      parsed.searchParams.get('returnTo'),
      'https://mazenhero.github.io/gdg-attendance-tracker/?track=robotics',
    );
  });
});
