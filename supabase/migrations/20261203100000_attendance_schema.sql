-- GDG Attendance Tracker · Core Schema
-- Supports Google Sheet / CSV sync, per-track/period absence counting,
-- authorized roster matching, idempotent warning delivery, dismissal review,
-- and an append-only audit log.

create schema if not exists app_private;
revoke all on schema app_private from public;

create table public.staff (
  user_id      uuid primary key default gen_random_uuid(),
  email        text not null unique,
  display_name text not null check (length(btrim(display_name)) between 1 and 80),
  role         text not null check (role in ('instructor', 'operations')),
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table public.attendance_periods (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique check (length(btrim(name)) between 1 and 80),
  is_active  boolean not null default false,
  starts_on  date,
  ends_on    date,
  created_at timestamptz not null default now()
);
create unique index attendance_periods_one_active
  on public.attendance_periods ((true)) where is_active = true;

create table public.tracks (
  id                         uuid primary key default gen_random_uuid(),
  slug                       text not null unique,
  name                       text not null unique check (length(btrim(name)) between 1 and 80),
  spreadsheet_id             text not null default '1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50',
  sheet_gid                  text not null,
  enabled                    boolean not null default false,
  warning_threshold          int not null default 4 check (warning_threshold between 1 and 100),
  dismissal_threshold        int check (dismissal_threshold is null or dismissal_threshold >= warning_threshold),
  reply_to_email             text not null default 'operations@gdg-aastmt.example',
  warning_subject_template   text not null default 'Attendance warning — GDG AASTMT {{track}}',
  warning_body_template      text not null default E'Hi {{first_name}},\n\nYou have reached {{absence_count}} recorded absences in the {{track}} track.\n\nMissed held sessions:\n{{missed_sessions}}\n\nIf you believe any attendance mark is incorrect, please reply to {{reply_to}} so our operations team can review it with your track instructor.\n\nBest regards,\nGDG AASTMT Operations',
  dismissal_subject_template text not null default 'Dismissal notice — GDG AASTMT {{track}}',
  dismissal_body_template    text not null default E'Hi {{first_name}},\n\nFollowing your attendance warning and subsequent recorded absences ({{absence_count}} total in {{track}}), your enrollment in the {{track}} track has been marked as dismissed after operations review.\n\nMissed held sessions:\n{{missed_sessions}}\n\nIf you have questions or believe an error occurred, reply to {{reply_to}}.\n\nRegards,\nGDG AASTMT Operations',
  first_import_completed     boolean not null default false,
  first_import_reviewed      boolean not null default false,
  automation_enabled         boolean not null default false,
  email_paused               boolean not null default false,
  pause_reason               text,
  last_synced_at             timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now()
);

create table public.track_instructors (
  track_id    uuid not null references public.tracks(id) on delete cascade,
  staff_id    uuid not null references public.staff(user_id) on delete cascade,
  assigned_at timestamptz not null default now(),
  primary key (track_id, staff_id)
);
create index track_instructors_staff_idx on public.track_instructors (staff_id);

-- Authorized roster matched strictly by Student ID (never inferred from name).
create table public.authorized_roster (
  student_code     text primary key check (student_code ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$'),
  full_name        text not null check (length(btrim(full_name)) between 1 and 120),
  email            text,
  email_verified   boolean not null default true,
  status           text not null default 'valid' check (status in ('valid', 'missing_email', 'conflicting')),
  conflict_details text,
  source_file      text,
  updated_at       timestamptz not null default now()
);

create table public.roster_issues (
  id           uuid primary key default gen_random_uuid(),
  track_id     uuid references public.tracks(id) on delete cascade,
  period_id    uuid references public.attendance_periods(id) on delete cascade,
  student_code text not null default '',
  full_name    text not null default '',
  issue_type   text not null check (issue_type in (
    'missing_email', 'duplicate_id', 'conflicting_match',
    'duplicate_sheet_id', 'unrecognized_mark', 'layout_error'
  )),
  details      text not null,
  resolved     boolean not null default false,
  resolved_by  uuid references public.staff(user_id),
  resolved_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index roster_issues_open_idx on public.roster_issues (resolved, track_id, created_at desc);

create table public.sync_runs (
  id                 uuid primary key default gen_random_uuid(),
  track_id           uuid not null references public.tracks(id) on delete cascade,
  period_id          uuid not null references public.attendance_periods(id) on delete cascade,
  source             text not null check (source in ('google_sheets', 'csv')),
  status             text not null check (status in ('completed', 'paused_layout_error', 'failed')),
  dry_run            boolean not null default false,
  sessions_count     int not null default 0,
  students_count     int not null default 0,
  warnings_queued    int not null default 0,
  warnings_sent      int not null default 0,
  warnings_withdrawn int not null default 0,
  layout_errors      jsonb not null default '[]'::jsonb,
  triggered_by       uuid references public.staff(user_id),
  started_at         timestamptz not null default now(),
  finished_at        timestamptz not null default now()
);
create index sync_runs_track_idx on public.sync_runs (track_id, started_at desc);

create table public.track_sessions (
  id           uuid primary key default gen_random_uuid(),
  track_id     uuid not null references public.tracks(id) on delete cascade,
  period_id    uuid not null references public.attendance_periods(id) on delete cascade,
  col_index    int not null,
  title        text not null,
  session_date text not null default '',
  state        text not null check (state in ('Held', 'Planned', 'Cancelled')),
  updated_at   timestamptz not null default now(),
  unique (track_id, period_id, col_index)
);
create index track_sessions_period_idx on public.track_sessions (period_id);

create table public.attendance_records (
  id              uuid primary key default gen_random_uuid(),
  track_id        uuid not null references public.tracks(id) on delete cascade,
  period_id       uuid not null references public.attendance_periods(id) on delete cascade,
  student_code    text not null,
  col_index       int not null,
  raw_mark        text not null default '',
  normalized_mark text not null check (normalized_mark in ('Present', 'Late', 'Excused', 'Absent', 'Not recorded', 'Invalid')),
  updated_at      timestamptz not null default now(),
  unique (track_id, period_id, student_code, col_index)
);
create index attendance_records_lookup_idx on public.attendance_records (track_id, period_id, student_code);

create table public.student_track_state (
  track_id            uuid not null references public.tracks(id) on delete cascade,
  period_id           uuid not null references public.attendance_periods(id) on delete cascade,
  student_code        text not null,
  full_name           text not null,
  absence_count       int not null default 0,
  held_sessions_count int not null default 0,
  present_count       int not null default 0,
  late_count          int not null default 0,
  excused_count       int not null default 0,
  missing_count       int not null default 0,
  missed_sessions     jsonb not null default '[]'::jsonb,
  missing_records     jsonb not null default '[]'::jsonb,
  anomalies           jsonb not null default '[]'::jsonb,
  track_status        text not null default 'active' check (track_status in ('active', 'dismissed')),
  dismissed_at        timestamptz,
  dismissed_by        uuid references public.staff(user_id),
  updated_at          timestamptz not null default now(),
  primary key (track_id, period_id, student_code)
);
create index student_track_state_absences_idx on public.student_track_state (track_id, period_id, absence_count desc);

create table public.email_deliveries (
  id                       uuid primary key default gen_random_uuid(),
  track_id                 uuid not null references public.tracks(id) on delete cascade,
  period_id                uuid not null references public.attendance_periods(id) on delete cascade,
  student_code             text not null,
  email_kind               text not null check (email_kind in ('warning', 'dismissal')),
  recipient_email          text not null,
  idempotency_key          text not null unique,
  provider_message_id      text,
  absence_count_at_queue   int not null,
  missed_sessions_snapshot jsonb not null default '[]'::jsonb,
  subject                  text not null,
  body                     text not null,
  status                   text not null check (status in (
    'queued', 'sending', 'uncertain', 'sent', 'failed', 'withdrawn', 'suppressed_baseline'
  )),
  last_error               text,
  withdrawn_reason         text,
  queued_at                timestamptz not null default now(),
  sent_at                  timestamptz,
  updated_at               timestamptz not null default now()
);
-- Enforces at most one active/sent/suppressed email per student, track, period, and kind.
create unique index email_deliveries_one_active_per_kind
  on public.email_deliveries (track_id, period_id, student_code, email_kind)
  where status in ('queued', 'sending', 'uncertain', 'sent', 'suppressed_baseline');
create index email_deliveries_status_idx on public.email_deliveries (track_id, status, queued_at);

create table public.dismissal_reviews (
  id                     uuid primary key default gen_random_uuid(),
  track_id               uuid not null references public.tracks(id) on delete cascade,
  period_id              uuid not null references public.attendance_periods(id) on delete cascade,
  student_code           text not null,
  warning_delivery_id    uuid references public.email_deliveries(id),
  warning_sent_at        timestamptz,
  absence_count_at_open  int not null,
  missed_sessions_snapshot jsonb not null default '[]'::jsonb,
  status                 text not null default 'in_review' check (status in (
    'in_review', 'deferred', 'review_dismissed', 'approved', 'withdrawn'
  )),
  decision_note          text,
  decided_by             uuid references public.staff(user_id),
  decided_at             timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create unique index dismissal_reviews_one_open
  on public.dismissal_reviews (track_id, period_id, student_code)
  where status in ('in_review', 'deferred', 'approved');
create index dismissal_reviews_status_idx on public.dismissal_reviews (track_id, status, created_at desc);

create table public.audit_log (
  id         bigint generated always as identity primary key,
  actor      uuid references public.staff(user_id),
  action     text not null,
  track_id   uuid references public.tracks(id),
  details    jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_log_track_idx on public.audit_log (track_id, created_at desc);

create function app_private.audit_is_append_only() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  raise exception 'Audit history cannot be edited or deleted.';
end $$;
create trigger audit_log_no_update before update or delete on public.audit_log
  for each row execute function app_private.audit_is_append_only();

-- Deny-by-default RLS: backend service / authenticated server connects cleanly while
-- direct browser table access stays completely locked down.
alter table public.staff enable row level security;
alter table public.attendance_periods enable row level security;
alter table public.tracks enable row level security;
alter table public.track_instructors enable row level security;
alter table public.authorized_roster enable row level security;
alter table public.roster_issues enable row level security;
alter table public.sync_runs enable row level security;
alter table public.track_sessions enable row level security;
alter table public.attendance_records enable row level security;
alter table public.student_track_state enable row level security;
alter table public.email_deliveries enable row level security;
alter table public.dismissal_reviews enable row level security;
alter table public.audit_log enable row level security;

revoke all on all tables in schema public from public;
revoke all on all sequences in schema public from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema public from anon;
    revoke all on all sequences in schema public from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on all tables in schema public from authenticated;
    revoke all on all sequences in schema public from authenticated;
  end if;
end $$;

-- Seed default 2026 period and the Full Stack track tab from GDG Tracks Attendence 2026.
insert into public.attendance_periods (name, is_active)
values ('2026', true)
on conflict (name) do nothing;

insert into public.tracks (slug, name, spreadsheet_id, sheet_gid, enabled)
values ('full-stack', 'Full Stack', '1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50', '1378167026', true)
on conflict (slug) do nothing;
