import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCsvGrid, parseAuthorizedRosterCsv, toCsv } from '../src/import/csv.js';
import { parseTrackGrid } from '../src/import/workbook-parser.js';

function buildStandardGrid({
  sessions = [
    { title: 'Orientation', date: '2026-10-01', state: 'Held', header: 'S1' },
    { title: 'HTML & CSS', date: '2026-10-08', state: 'Held', header: 'S2' },
    { title: 'JavaScript', date: '2026-10-15', state: 'Planned', header: 'S3' },
  ],
  students = [
    { code: '00412', name: 'Sara Ahmed', marks: ['Present', 'Absent', ''], extra: ['1', 'FLAG'] },
    { code: '00009', name: 'Omar Hassan', marks: ['Late', 'Excused', 'Absent'], extra: ['99', 'WARN'] },
  ],
  boundaryLabel = 'Session boundary',
  extraHeaders = ['Total Absences', 'Follow-up'],
  metadataOrder = ['title', 'date', 'state'],
} = {}) {
  const pad = ['', ''];
  const grid = Array.from({ length: 10 }, () => []);
  grid[0] = ['GDG AASTMT Attendance'];

  const rowForType = (type) => [
    ...pad,
    ...sessions.map((s) => (type === 'title' ? s.title : type === 'date' ? s.date : s.state)),
    '',
    ...extraHeaders.map(() => 'META'),
  ];

  grid[5] = rowForType(metadataOrder[0]);
  grid[6] = rowForType(metadataOrder[1]);
  grid[7] = rowForType(metadataOrder[2]);
  grid[8] = [];
  grid[9] = [
    'Student ID',
    'Full Name',
    ...sessions.map((s) => s.header ?? ''),
    ...(boundaryLabel === null ? [] : [boundaryLabel]),
    ...extraHeaders,
  ];

  for (const st of students) {
    grid.push([
      st.code,
      st.name,
      ...st.marks,
      ...(boundaryLabel === null ? [] : ['']),
      ...(st.extra ?? []),
    ]);
  }

  return grid;
}

test('parseTrackGrid reads rows 6-8 metadata, row 10 headers, and dynamically inserted sessions', () => {
  const grid = buildStandardGrid({
    sessions: [
      { title: 'Intro', date: '2026-10-01', state: 'Held', header: 'S1' },
      { title: 'Inserted Workshop', date: '2026-10-04', state: 'Held', header: 'S1b' },
      { title: 'DOM & Events', date: '2026-10-08', state: 'Cancelled', header: 'S2' },
      { title: 'React Basics', date: '2026-10-15', state: 'Planned', header: 'S3' },
    ],
  });

  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.headerRowIndex, 9);
  assert.equal(parsed.boundaryCol, 6);
  assert.deepEqual(parsed.layoutErrors, []);
  assert.deepEqual(parsed.sessions, [
    { col_index: 2, title: 'Intro', session_date: '2026-10-01', state: 'Held' },
    { col_index: 3, title: 'Inserted Workshop', session_date: '2026-10-04', state: 'Held' },
    { col_index: 4, title: 'DOM & Events', session_date: '2026-10-08', state: 'Cancelled' },
    { col_index: 5, title: 'React Basics', session_date: '2026-10-15', state: 'Planned' },
  ]);
});

test('parseTrackGrid detects swapped metadata rows 6-8 when rows are reordered', () => {
  const grid = buildStandardGrid({
    metadataOrder: ['state', 'title', 'date'],
  });

  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sessions.length, 3);
  assert.equal(parsed.sessions[0].title, 'Orientation');
  assert.equal(parsed.sessions[0].session_date, '2026-10-01');
  assert.equal(parsed.sessions[0].state, 'Held');
});

test('parseTrackGrid ignores summary, streak, and follow-up columns to the right of Session boundary', () => {
  const grid = buildStandardGrid({
    sessions: [
      { title: 'Session 1', date: '2026-10-01', state: 'Held', header: 'S1' },
      { title: 'Session 2', date: '2026-10-08', state: 'Held', header: 'S2' },
    ],
    students: [
      {
        code: '00412',
        name: 'Sara Ahmed',
        marks: ['Present', 'Present'],
        extra: ['99', 'STREAK-5', 'Absent', 'FOLLOWUP'],
      },
    ],
    extraHeaders: ['Absence Summary', 'Streak', 'Status Flag', 'Follow-up'],
  });
  // Put misleading session-like values to the right of Session boundary in rows 6-8 too
  grid[5][5] = 'Phantom Session';
  grid[6][5] = '2026-12-01';
  grid[7][5] = 'Held';

  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.boundaryCol, 4);
  assert.equal(parsed.sessions.length, 2);
  assert.equal(parsed.students.length, 1);
  assert.deepEqual(parsed.students[0].marks, [
    { col_index: 2, raw_mark: 'Present' },
    { col_index: 3, raw_mark: 'Present' },
  ]);
});

test('parseTrackGrid preserves leading zeros in student_code when parsed from CSV', () => {
  const csv = [
    'GDG Track',
    '',
    '',
    '',
    '',
    ',,Session 1,Session 2,,Summary',
    ',,2026-10-01,2026-10-08,,',
    ',,Held,Held,,',
    '',
    'Student ID,Full Name,S1,S2,Session boundary,Total',
    '00412,Sara Ahmed,Present,Absent,,1',
    '00009,Omar Hassan,Absent,Absent,,2',
  ].join('\r\n');

  const grid = parseCsvGrid(`\uFEFF${csv}`);
  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, true);
  assert.deepEqual(
    parsed.students.map((s) => s.student_code),
    ['00412', '00009'],
  );
});

test('parseTrackGrid flags missing Session boundary and returns ok: false', () => {
  const grid = buildStandardGrid({ boundaryLabel: null });
  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.layoutErrors.some((e) => /Session boundary/i.test(e)));
});

test('parseTrackGrid flags moved row 10 headers and returns ok: false', () => {
  const grid = buildStandardGrid();
  // Shift headers from row 10 (index 9) down to row 11 (index 10)
  grid.splice(9, 0, []);

  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.layoutErrors.some((e) => /moved from expected row 10 to row 11/i.test(e)));
});

test('parseTrackGrid flags broken row 10 header order or missing headers and returns ok: false', () => {
  // Swapped Student ID and Full Name
  const swapped = buildStandardGrid();
  swapped[9][0] = 'Full Name';
  swapped[9][1] = 'Student ID';
  const parsedSwapped = parseTrackGrid(swapped);
  assert.equal(parsedSwapped.ok, false);
  assert.ok(parsedSwapped.layoutErrors.some((e) => /Column order error/i.test(e)));

  // No session columns between Full Name and Session boundary
  const noSessions = buildStandardGrid({ sessions: [] });
  noSessions[9] = ['Student ID', 'Full Name', 'Session boundary'];
  const parsedNoSess = parseTrackGrid(noSessions);
  assert.equal(parsedNoSess.ok, false);
  assert.ok(parsedNoSess.layoutErrors.some((e) => /No session columns/i.test(e)));
});

test('parseTrackGrid flags unknown session state and returns ok: false', () => {
  const grid = buildStandardGrid({
    sessions: [
      { title: 'Session 1', date: '2026-10-01', state: 'Held', header: 'S1' },
      { title: 'Session 2', date: '2026-10-08', state: 'Postponed', header: 'S2' },
    ],
  });

  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.layoutErrors.some((e) => /invalid state "Postponed"/i.test(e)));
});

test('parseTrackGrid records duplicate Student IDs found in attendance sheet', () => {
  const grid = buildStandardGrid({
    students: [
      { code: '00412', name: 'Sara Ahmed', marks: ['Present', 'Present', ''] },
      { code: '00412', name: 'Sara Ahmed', marks: ['Absent', 'Absent', ''] },
      { code: '00009', name: 'Omar Hassan', marks: ['Present', 'Late', ''] },
    ],
  });

  const parsed = parseTrackGrid(grid);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.students.length, 2);
  assert.deepEqual(parsed.duplicateSheetIds, [{ student_code: '00412', rows: [11, 12] }]);
});

test('parseAuthorizedRosterCsv flags missing_email, duplicate_id, conflicting_match, preserves leading zeros, and never infers email', () => {
  const rosterCsv = [
    'Student ID,Full Name,Email',
    '00412,Sara Ahmed,sara.ahmed@example.test',
    '00009,Omar Hassan,',
    '00500,Youssef Ali,not-an-email',
    '00601,Mona Adel,mona@example.test',
    '00601,Mona Adel,mona@example.test',
    '00701,Kareem Tarek,kareem1@example.test',
    '00701,Kareem Tarek,kareem2@example.test',
    '00801,Nour Samir,shared@example.test',
    '00802,Heba Samir,shared@example.test',
  ].join('\n');

  const parsed = parseAuthorizedRosterCsv(rosterCsv);

  const byCode = (code) => parsed.rows.filter((r) => r.student_code === code);
  assert.equal(byCode('00412')[0].student_code, '00412');
  assert.equal(byCode('00412')[0].status, 'valid');
  assert.equal(byCode('00412')[0].email, 'sara.ahmed@example.test');

  // Missing and invalid emails are never inferred from full_name
  assert.equal(byCode('00009')[0].student_code, '00009');
  assert.equal(byCode('00009')[0].email, null);
  assert.equal(byCode('00009')[0].status, 'missing_email');

  assert.equal(byCode('00500')[0].email, null);
  assert.equal(byCode('00500')[0].status, 'missing_email');

  // Identical duplicate ID
  assert.equal(byCode('00601').length, 2);
  assert.ok(byCode('00601').every((r) => r.status === 'duplicate'));

  // Conflicting same ID with different emails
  assert.ok(byCode('00701').every((r) => r.status === 'conflicting'));

  // Conflicting shared email across different IDs
  assert.equal(byCode('00801')[0].status, 'conflicting');
  assert.equal(byCode('00802')[0].status, 'conflicting');

  const issueTypes = new Set(parsed.issues.map((i) => i.issue_type));
  assert.ok(issueTypes.has('missing_email'));
  assert.ok(issueTypes.has('duplicate_id'));
  assert.ok(issueTypes.has('conflicting_match'));

  assert.ok(parsed.issues.some((i) => i.student_code === '00009' && i.issue_type === 'missing_email'));
  assert.ok(parsed.issues.some((i) => i.student_code === '00601' && i.issue_type === 'duplicate_id'));
  assert.ok(parsed.issues.some((i) => i.student_code === '00701' && i.issue_type === 'conflicting_match'));
  assert.ok(parsed.issues.some((i) => i.student_code === '00801' && i.issue_type === 'conflicting_match'));
  assert.ok(parsed.issues.some((i) => i.student_code === '00802' && i.issue_type === 'conflicting_match'));
});

test('toCsv exports UTF-8 BOM, CRLF, and neutralizes formula prefixes', () => {
  const exported = toCsv(
    [{ student_code: '00412', note: '=SUM(A1:A2)', negative: '-5' }],
    ['student_code', 'note', 'negative'],
  );
  assert.ok(exported.startsWith('\uFEFF'));
  assert.ok(exported.includes("\r\n00412,'=SUM(A1:A2),-5"));
});
