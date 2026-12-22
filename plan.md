# Execution Plan

States: `started` | `pending` | `completed` | `updated`

## Plan: OAuth, 2-Min Reading Gate, 7-Day Trial & Admin Approval
- **State**: `completed` (`updated` from previous plan)
- **Steps**:
  1. `completed` — Pull `production` branch in both repositories.
  2. `completed` — Implement backend OAuth 2.0 (Google, Facebook, GitHub), 7-day trial, approval link redemption, and reading activity endpoints.
  3. `completed` — Implement frontend 2-minute guest reading gate, `AuthGateModal`, `Auth.tsx` OAuth/invite handling, trial banner, and `AdminUsers.tsx` approval + reading activity view.
  4. `completed` — Build locally and push to `origin/production` in both repos (deploy only after user confirms).
