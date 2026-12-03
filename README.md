# GDG Attendance Tracker

Standalone attendance tracking, absence-warning, and dismissal-review platform for **GDG AASTMT** instructors and operations staff. Built with Orchestra coordination across sheet import, backend & email delivery, staff dashboard, and synthetic E2E testing.

Integrates directly with [GDG AASTMT Hub](https://mazenhero.github.io/gdg-aastmt-hub/) and includes **Back to Hub** navigation, light/dark GDG theming, and a mobile-friendly layout.

---

## Key Features

- **Google Sheet Sync + CSV Fallback**: Connects read-only to workbook `GDG Tracks Attendence 2026` (`1q-JL4tmF_ZGtV3y5Ai5ZfZowXfgQgRQJ4797pWYRX50`), starting with the `Full Stack` tab (`1378167026`), and lets Operations preview/enable additional track tabs individually.
- **Template-Aware Parser**: Reads session titles, dates, and states (`Held`, `Planned`, `Cancelled`) from rows 6–8, `Student ID`, `Full Name`, and `Session boundary` from row 10, ignores summary/streak/follow-up columns right of `Session boundary`, preserves leading zeros, and pauses email processing automatically if the sheet layout changes unexpectedly.
- **Chapter Counting Rule**: Counts `+1` absence only when a student is explicitly marked `Absent` on a `Held` session. `Present`, `Late`, `Excused`, `Planned`/`Cancelled` sessions, and blank (`Not recorded`) cells add zero. Missing records are surfaced separately for instructors.
- **Authorized Roster Matching & First-Import Gate**: Matches emails strictly by `Student ID` (never inferred from names), flags missing emails, duplicate IDs, and conflicting matches, and holds historical qualifiers for Operations review before enabling ongoing automation.
- **Idempotent Warning Delivery**: Sends one private warning email (`Attendance warning — GDG AASTMT [Track]`) at 4 cumulative absences using editable templates, scheduled background execution, pre-send rechecks (withdrawing queued warnings if corrected in the source sheet), uncertain-delivery reconciliation, and dry-run previews.
- **Human-Approved Dismissal Review**: Dismissal threshold remains unset until chapter policy is supplied. Once configured, only warned students who record a further qualifying absence enter **Dismissal review**; dismissal and dismissal email occur only when Operations explicitly approves.

---

## Quick Start (Local Dev)

```bash
npm install
npm test        # runs workbook, attendance rules, and full synthetic E2E tests
npm run dev     # starts http://127.0.0.1:4190 (dev accounts password: attendance-demo)
```

> **Windows PowerShell note:** Use `npm.cmd` if PowerShell execution policy blocks `npm.ps1`.

Dev accounts (local dev only, password `attendance-demo`):
- `ops@gdg.test` — Operations role (roster matching, sync, templates, dry-run, dismissal review, audit)
- `instructor@gdg.test` — Instructor assigned to `Full Stack`
- `instructor2@gdg.test` — Unassigned instructor (blocked from `Full Stack`)

See [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) for Google Sheets read-only setup, email credentials, scheduled jobs, and the First-Import Preview checklist.
