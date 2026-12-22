# Execution Plan

States: `started` | `pending` | `completed` | `updated`

## Plan: Configurable Auto-Disable / Trial Duration
- **State**: `completed` (`updated` from previous plan)
- **Steps**:
  1. `completed` — Add `/admin/trial-days` endpoints and auto-disable expired trial accounts in `/auth/me`.
  2. `completed` — Add presets (`7d`, `10d`, `12d`, `15d`, `30d`, `365d`, `Custom`) in `AdminUsers.tsx`.
  3. `completed` — Build locally and push to `origin/production` (deploy only after user confirms).
