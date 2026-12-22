# Project Memory

> Rule: Keep this file strictly under 300 lines. Every entry must include Title, Requester, and Steps.

## 1. Local Setup, Gemini 3.5 Flash Lite Fix, UI Compacting & VPS Deployment
- **Title**: AI Course Creator Setup, Fixes, UI Improvements, and Production VPS Deployment
- **Requester**: IRISHREX
- **Steps**:
  1. Cloned `frontend` (`development`) and `backend` (`copilot/mongodb-version-failure-fix`), connected MongoDB Atlas, and started both locally.
  2. Updated Gemini model from deprecated `gemini-2.5-flash` to `gemini-3.5-flash-lite` in backend (`ai.ts`, `aiKeys.ts`) and frontend (`client.ts`).
  3. Fixed MongoDB `$set`/`$setOnInsert` conflict on `viewed` in `backend/src/db.ts` `upsert()`.
  4. Added server-side URL/PDF fetching (`POST /ai/fetch-url`), scanned-PDF AI fallback (`extract-pdf-text`), PYQ ingestion (`ingest-pyq`), and AI title/emoji auto-suggestion (`suggest-course-meta`).
  5. Compacted `AdminUpload.tsx` (file remove `X` button + AI/Manual settings switcher) and `CourseEdit.tsx` (Generation Style settings + compact dialogs + live blue/red/pulsing progress bar).
  6. Added top-right `AiUsageWidget` round progress ring with cancel/re-create controls and fixed light-mode contrast in `TopicPage.tsx`.
  7. Updated `index.html` title/description to **AI Course Creator**, set `VITE_API_URL` to `https://labapi.biomechasoft.in`, created `agent.md`/`memory.md`/`task.md`/`plan.md`, pushed `production` branch for both repos, and deployed to VPS (`lab.biomechasoft.in` & `labapi.biomechasoft.in`).
