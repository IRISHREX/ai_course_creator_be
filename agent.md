# Agent Guide & Deployment Policy

## 1. Git & Task Execution Policy
- **Before starting any new task**: Always `git pull origin production` on the `production` branch in both `frontend` and `backend` before making any changes.
- **After completing a task**: Test locally, commit all changes with a clear commit message, and push to the `production` branch (`git push origin production`).
- **Deployment Gate**: After local testing, **only deploy to the VPS if the user explicitly confirms to deploy**. Never auto-deploy without user confirmation.

## 2. Task & Plan Workflow (`task.md` & `plan.md`)
- Break every request into actionable items in `task.md`.
- Track execution in `plan.md` using the following states:
  - `started`: Work on the plan has begun.
  - `pending`: Planned step/item waiting to be executed.
  - `completed`: Finished and verified.
  - `updated`: Plan modified or extended by a follow-up memory/change request.

## 3. Memory Retention Policy (`memory.md`)
- **Line limit**: `memory.md` **must never exceed 300 lines**. Prune or summarize older entries before adding new ones if approaching 300 lines.
- **Required fields per entry**:
  - **Title**: Short descriptive name of the work/change.
  - **Requester**: Name of the person who requested it (e.g., `IRISHREX`).
  - **Steps**: Concise numbered steps used to execute the plan.

## 4. VPS Deployment Process
- **Host**: `vps-a1lc` (`167.114.117.71`, SSH port `20079`, user `root`, Ubuntu 24.04)
- **Domains** (proxied via Hostinger to VPS port `3000`):
  - Frontend: `https://lab.biomechasoft.in` -> Nginx root `/var/www/ai-course-creator`
  - Backend API: `https://labapi.biomechasoft.in` -> Nginx proxy to `http://127.0.0.1:5001`
  - Fallback Public URL: `https://y7hr1.aiccloud.online`
- **Backend Deploy**:
  1. `cd /root/ai-course-creator/backend && git pull origin production`
  2. `npm install && npm run build`
  3. Ensure `.env` has `PORT=5001`, `DATABASE_URL`, `JWT_SECRET`, and `CORS_ORIGIN=https://lab.biomechasoft.in,https://y7hr1.aiccloud.online,http://localhost:8080`
  4. `pm2 restart ai-course-creator-be` (or `pm2 start dist/src/server.js --name ai-course-creator-be`)
- **Frontend Deploy**:
  1. `cd /root/ai-course-creator/frontend && git pull origin production`
  2. `npm install && npm run build`
  3. Sync `dist/` to `/var/www/ai-course-creator` and reload Nginx (`nginx -t && systemctl reload nginx`).
- **Verification**:
  - `curl -fsS https://labapi.biomechasoft.in/health` returns `{"ok":true,"db":"ok"}`
  - `curl -I https://lab.biomechasoft.in` returns `200 OK`
