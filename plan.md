# Execution Plan

States: `started` | `pending` | `completed` | `updated`

## Plan: Production Branch & VPS Deployment
- **State**: `completed`
- **Steps**:
  1. `completed` — Update `frontend/index.html` branding and `frontend/.env.production` API URL.
  2. `completed` — Add `agent.md`, `memory.md` (<300 lines), `task.md`, and `plan.md` with git pull/push and deployment-gate rules.
  3. `completed` — Create `production` branch in both `frontend` and `backend`, commit all changes, and push to `origin/production`.
  4. `completed` — Deploy backend on VPS port `5001` via PM2 and frontend static build via Nginx for `lab.biomechasoft.in` & `labapi.biomechasoft.in`.
