# Configuration & Operations Guide

All student data, Google credentials, and email API keys stay on the backend — never commit `.env` files, service account JSONs, or student CSV rosters to Git.

---

## 1. Google Sheets Read-Only Setup

- Target workbook: **GDG Tracks Attendence 2026**
- Spreadsheet ID: `1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50`
- Initial tab: **Full Stack** (`gid = 1378167026`)

Steps:
1. Create a Google Cloud Service Account with the **Google Sheets API** enabled and generate a JSON key (with no IAM editor roles).
2. Share the private Google Sheet (`1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50`) with the service account's `client_email` as **Viewer (Read-only)**.
3. Store the JSON string in the backend environment variable `GOOGLE_SERVICE_ACCOUNT_JSON` (never in `public/` or frontend config).
4. If Google credentials are not yet set, Operations can still import tracks using **CSV fallback** in **Sync & Tracks**.

---

## 2. Email Provider & Test-Recipient Safety

Supported `EMAIL_MODE` values:
- `dry_run` (default in dev): logs previews only; never sends external mail.
- `memory_test`: in-memory capture used by automated tests.
- `resend`: live transactional delivery using Resend (`POST /emails` with `Idempotency-Key` and `GET /emails/{id}` reconciliation).

Required backend variables for live email:
- `EMAIL_MODE=resend`
- `RESEND_API_KEY=<secret>`
- `EMAIL_FROM="GDG AASTMT Operations <attendance@your-verified-domain>"`

Development safety controls:
- `EMAIL_TEST_RECIPIENTS="test1@example.com,test2@example.com"` — refuses sending to any address outside this allowlist.
- `EMAIL_REDIRECT_TO="qa-inbox@example.com"` — rewrites all outgoing recipients to a test inbox during staging tests.

---

## 3. Scheduled Background Sync

The scheduled worker (`src/jobs/sync-and-dispatch.js` or `supabase/functions/attendance-worker/index.ts`) runs without anyone having the dashboard open:
- Syncs every track where `enabled = true` and `automation_enabled = true`.
- Reconciles any `uncertain` email deliveries first.
- Rechecks current absence counts before sending queued warnings (withdrawing any that dropped below threshold after an instructor edited the sheet).
- Supports `SYNC_INTERVAL_MINUTES` when running `src/server.js`, `npm run sync` for system cron, or `.github/workflows/scheduled-sync.yml` (`ATTENDANCE_WORKER_URL` variable + `ATTENDANCE_WORKER_SECRET` secret).

---

## 4. First-Import Preview & Policy Checklist

Before enabling live student emails:
1. Upload the **Authorized Roster** CSV (`Student ID, Full Name, Email`) and resolve any missing emails, duplicate IDs, or conflicting matches.
2. Run a **Dry-Run Sync** on `Full Stack` (`1378167026`).
3. Review the **First-Import Preview** listing students who already have `>= 4` absences:
   - Choose **Send historical warnings** (with test recipients / dry-run first) OR **Skip historical (mark as baseline)** so only new warnings going forward are sent.
4. Confirm `dismissal_threshold` remains unset until the chapter supplies its dismissal policy.
5. Only after verifying with test recipients, enable **Ongoing scheduled automation** (`automation_enabled = true`).
