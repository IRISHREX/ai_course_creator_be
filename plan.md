# Execution Plan

States: `started` | `pending` | `completed` | `updated`

## Plan: Admin Guest Timer & Compact OAuth UI
- **State**: `completed` (`updated` from previous plan)
- **Steps**:
  1. `completed` — Add `AppConfig` model and `/auth/guest-limit` + `/admin/guest-limit` endpoints.
  2. `completed` — Add admin timer selector in `AdminUsers.tsx` and dynamic countdown in `TopicPage.tsx`.
  3. `completed` — Compact `Auth.tsx` & `AuthGateModal.tsx` with `"or login using"` + Google/Facebook/GitHub icon buttons.
  4. `completed` — Build locally and push to `origin/production` (deploy only after user confirms).
