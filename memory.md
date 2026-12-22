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

## 2. Distraction-Free Lesson Reading Experience (`TopicPage.tsx`)
- **Title**: Distraction-Free Reading Header, Settings Dialog, Zoom & Lesson Navigation
- **Requester**: IRISHREX
- **Steps**:
  1. Pulled latest `production` branch.
  2. Replaced the cluttered pill-over-pill toolbar in `TopicPage.tsx` with a clean top reading header keeping Read mode, Voice settings, Lesson graphics toggle, PYQ, Bookmarks, single magnifying-glass Zoom popover, top-right `Page X / Y`, and Settings button outside.
  3. Moved Language selector, Play mode, Auto next after read, Sound effects, Auto scroll, Page balance check, and Edit lesson into a descriptive Reading Settings dialog.
  4. Removed the bottom zoom/pagination bar and styled Previous/Next lesson navigation as clean bottom cards.

## 3. Minimal PDF-Verbatim Generation Mode (`client.ts` & `CourseEdit.tsx`)
- **Title**: Strict Minimal Prompt & No Invented Graphs/Images for `pdf_verbatim` Mode
- **Requester**: IRISHREX
- **Steps**:
  1. Pulled latest `production` branch.
  2. Passed `style: genStyle` from `CourseEdit.tsx` to `generate-lesson` in `client.ts`.
  3. Bypassed the 9-section expansion template and 8-block minimum when `style === "pdf_verbatim"`, instructing the AI to stay strictly minimal/faithful to the source PDF and stripping any invented `image`, `chart`, `flowchart`, or `timeline` blocks.
  4. Built locally and pushed to `origin/production`.

## 4. Highlight Callouts & Chart Polish (`BlockRenderer.tsx`)
- **Title**: Remove "Key point." Prefix/TTS, Multi-Color Callouts & Graph Styling Polish
- **Requester**: IRISHREX
- **Steps**:
  1. Pulled latest `production` branch.
  2. Removed `"Key point. "` prefix from `blockToText` and `BlockRenderer` highlight blocks so TTS and UI no longer say/show "Key point.".
  3. Added deterministic multi-color accent themes (sky, emerald, violet, amber, rose) for highlight blocks while preserving word-click karaoke offsets.
  4. Polished Bar, Line, and Pie/Donut charts in `BlockRenderer.tsx` (rounded bars, clean grid/axes, custom tooltips, proper padding).
  5. Verified local TypeScript + Vite build and pushed to `origin/production`.

## 5. Branding & Three.js Particle Animation Polish
- **Title**: Rename Signal Academy to AI Course Creator & Fix Three.js `SOHEL` Particles
- **Requester**: IRISHREX
- **Steps**:
  1. Pulled latest `production` branch.
  2. Renamed `Signal Academy` to `AI Course Creator` in `TopNav.tsx`, `Auth.tsx`, and `Certificate.tsx`.
  3. Updated `ThreeSphereHome.tsx`: fixed `S` letterform, centered `AI` and `SOHEL` around `(0, 0)`, scaled camera distance on narrow mobile viewports so particles never overflow, slowed rotation/morph speed, and added multi-color instanced particle colors.
  4. Verified TypeScript + Vite build locally and pushed to `origin/production`.

## 6. Lesson Content & Reading Progress Indicators (`CourseDetail.tsx`)
- **Title**: Show Lesson Content Amount & Reading Completion Progress on Course Cards
- **Requester**: IRISHREX
- **Steps**:
  1. Pulled latest `production` branch.
  2. Created `readingProgress.ts` and hooked `saveLessonReadingProgress` into `TopicPage.tsx` (ignoring empty lessons and clamping page bounds).
  3. Updated `CourseDetail.tsx` lesson cards to distinguish empty lessons (`No content` dashed card) from populated ones (`N blocks · ~Xm`), display a mini reading progress bar (`X% read`), and only show `quiz best` when a quiz was attempted.
  4. Verified TypeScript + Vite build locally and pushed to `origin/production`.

## 7. OAuth (Google, Facebook, GitHub), 2-Min Reading Gate, 7-Day Trial & Admin Approval
- **Title**: OAuth Sign-In/Sign-Up, 2-Minute Guest Reading Gate, 7-Day Free Trial & Reader Activity Tracking
- **Requester**: IRISHREX
- **Steps**:
  1. Pulled latest `production` branch in both `backend` and `frontend`.
  2. Added `authProvider`, `providerId`, `accessStatus` (`trial`/`approved`/`blocked`), `trialEndsAt` (+7 days), and `inviteToken` to `userSchema` in `backend/src/db.ts`.
  3. Added `/auth/oauth/:provider` + `/callback` (Google, Facebook, GitHub), `/auth/accept-invite`, and trial/approval status in `/auth/me` (`backend/src/routes/auth.ts`).
  4. Updated `GET /admin/users` and added `PATCH /admin/users/:id/access` in `backend/src/routes/admin.ts` to expose reading activity ("who is reading what") and allow approving, blocking, or copying approval links.
  5. Added `AuthGateModal.tsx`, updated `Auth.tsx`, `useAuth.tsx`, `TopicPage.tsx` (120s guest gate + 7-day trial tab + access lock), and `AdminUsers.tsx`, verified builds locally, and pushed `production` in both repos.

## 8. Admin Guest Preview Timer & Compact OAuth Icon Row
- **Title**: Configurable Guest Reading Timer & Compact OAuth Icon Buttons
- **Requester**: IRISHREX
- **Steps**:
  1. Added `AppConfig` collection, `GET /auth/guest-limit`, and `PUT /admin/guest-limit` (`0s`, `15s`, `30s`, `2m`, `5m`, `1h`, `5h`).
  2. Added Guest Reading Login Prompt selector in `AdminUsers.tsx` and dynamic timer in `TopicPage.tsx`.
  3. Redesigned `AuthGateModal.tsx` and `Auth.tsx` with compact email/password form followed by `"or login using"` and 3-column Google/Facebook/GitHub SVG icon buttons.
  4. Verified `backend` & `frontend` builds locally and pushed to `origin/production`.

## 9. Configurable Auto-Disable / Trial Duration (`7d`–`1y` / Custom)
- **Title**: Admin-Configurable Trial & Auto-Disable Duration
- **Requester**: IRISHREX
- **Steps**:
  1. Added `GET /admin/trial-days` and `PUT /admin/trial-days` in `backend/src/routes/admin.ts` and dynamic `getDefaultTrialMs()` + auto-disable on expiry in `backend/src/routes/auth.ts`.
  2. Added `7d`, `10d`, `12d`, `15d`, `1 month (30d)`, `1 year (365d)`, and `Custom days` controls in `AdminUsers.tsx`.
  3. Verified `backend` and `frontend` builds locally and pushed to `origin/production`.
