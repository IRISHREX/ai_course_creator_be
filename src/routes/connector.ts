import crypto, { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { requireAuth, requireRole, AuthedRequest } from "../auth.js";
import { env } from "../env.js";
import { getUserAiKeys, markUserAiKeyLimited } from "../aiKeys.js";
import { HttpError } from "../http.js";

export const connectorRouter = Router();

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

function hashConnectorToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function resolveConnectorLink(rawToken: string) {
  const token = String(rawToken || "").trim();
  if (!token || token.length < 16) {
    throw new HttpError(401, "Invalid connector link token", "INVALID_CONNECTOR_TOKEN");
  }
  const link = await prisma.connectorLink.findUnique({ where: { tokenHash: hashConnectorToken(token) } });
  if (!link || !link.active) {
    throw new HttpError(401, "Connector link is invalid or revoked", "CONNECTOR_REVOKED");
  }
  if (link.expiresAt && new Date(link.expiresAt).getTime() < Date.now()) {
    throw new HttpError(401, "Connector link has expired", "CONNECTOR_EXPIRED");
  }
  await prisma.connectorLink.update({ where: { id: link.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  return link;
}

// Token-protected external AI endpoints (no JWT needed; protected by admin-generated cryptographic token)
connectorRouter.get("/link/:token", async (req, res) => {
  const link = await resolveConnectorLink(req.params.token);
  const queryCourseId = typeof req.query.courseId === "string" ? req.query.courseId.trim() : "";
  const queryTopicId = typeof req.query.topicId === "string" ? req.query.topicId.trim() : "";
  const summaryOnly = req.query.include === "summary";

  if (link.courseId && queryCourseId && queryCourseId !== link.courseId) {
    throw new HttpError(403, "This connector link is scoped to a different course", "SCOPE_MISMATCH");
  }

  const effectiveCourseId = link.courseId || queryCourseId || undefined;
  const courses = await prisma.course.findMany({
    where: effectiveCourseId ? { id: effectiveCourseId } : {},
    orderBy: { orderIndex: "asc" },
  });

  const topicWhere: Record<string, any> = {};
  if (effectiveCourseId) topicWhere.courseId = effectiveCourseId;
  if (queryTopicId) topicWhere.id = queryTopicId;

  const topics = await prisma.topic.findMany({
    where: topicWhere,
    orderBy: [{ unit: "asc" }, { orderIndex: "asc" }],
  });

  const selfUrl = `${req.protocol}://${req.get("host")}/connector/link/${req.params.token}`;
  res.json({
    ok: true,
    connector: {
      label: link.label,
      scopeCourseId: link.courseId || null,
      pushUrl: selfUrl,
      supportedMethods: ["POST", "PUT", "PATCH"],
    },
    instructions:
      "Modify any course or topic fields in JSON and send POST/PUT/PATCH to pushUrl with { course?: {...}, courses?: [...], topics?: [{ id, unit, orderIndex, title, summary, content, translations, quiz, mindmap, generationStatus, action?: 'upsert'|'update'|'create'|'delete' }] }.",
    courses: courses.map((c: any) => ({
      id: c.id,
      slug: c.slug,
      title: c.title,
      description: c.description,
      coverEmoji: c.coverEmoji,
      orderIndex: c.orderIndex,
      generationStatus: c.generationStatus,
      tags: c.tags,
      ...(summaryOnly ? {} : { mindmap: c.mindmap, toc: c.toc }),
    })),
    topics: topics.map((t: any) =>
      summaryOnly
        ? {
            id: t.id,
            courseId: t.courseId,
            slug: t.slug,
            unit: t.unit,
            orderIndex: t.orderIndex,
            title: t.title,
            summary: t.summary,
            generationStatus: t.generationStatus,
            blockCount: Array.isArray(t.content) ? t.content.length : 0,
            quizCount: Array.isArray(t.quiz) ? t.quiz.length : 0,
            languages: Array.isArray(t.translations) ? t.translations.map((tr: any) => tr?.languageCode).filter(Boolean) : [],
          }
        : t,
    ),
  });
});

async function handleLinkPush(req: any, res: any) {
  const link = await resolveConnectorLink(req.params.token);
  const bodyData = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;

  const courseInputs = [
    ...(bodyData.course && typeof bodyData.course === "object" ? [bodyData.course] : []),
    ...(Array.isArray(bodyData.courses) ? bodyData.courses : []),
  ];
  const topicInputs = [
    ...(bodyData.topic && typeof bodyData.topic === "object" ? [bodyData.topic] : []),
    ...(Array.isArray(bodyData.topics) ? bodyData.topics : []),
  ];

  if (!courseInputs.length && !topicInputs.length) {
    throw new HttpError(400, "Provide course/courses and/or topic/topics in JSON body", "EMPTY_PAYLOAD");
  }

  let updatedCourses = 0;
  let updatedTopics = 0;
  let createdTopics = 0;
  let deletedTopics = 0;
  const errors: Array<{ target: string; error: string }> = [];

  for (const c of courseInputs) {
    try {
      const targetId = String(c.id || link.courseId || "").trim();
      if (!targetId) throw new Error("Course id is required");
      if (link.courseId && targetId !== link.courseId) {
        throw new Error("Course outside connector link scope");
      }
      const patch: Record<string, any> = {};
      for (const field of ["title", "description", "coverEmoji", "orderIndex", "generationStatus", "tags", "mindmap", "toc"]) {
        if (typeof c[field] !== "undefined") patch[field] = c[field];
      }
      if (Object.keys(patch).length > 0) {
        await prisma.course.update({ where: { id: targetId }, data: patch });
        updatedCourses += 1;
      }
    } catch (err: any) {
      errors.push({ target: `course:${c?.id || "unknown"}`, error: err?.message || String(err) });
    }
  }

  for (const item of topicInputs) {
    try {
      const action = String(item.action || (item.id ? "update" : "create")).toLowerCase();
      const targetId = item.id ? String(item.id) : "";
      const targetCourseId = String(item.courseId || link.courseId || "").trim();

      if (action === "delete") {
        if (!targetId) throw new Error("Topic id is required for delete");
        const existing = await prisma.topic.findUnique({ where: { id: targetId } });
        if (!existing) throw new Error("Topic not found");
        if (link.courseId && existing.courseId !== link.courseId) throw new Error("Topic outside link scope");
        await prisma.topic.delete({ where: { id: targetId } });
        deletedTopics += 1;
        continue;
      }

      if (action === "create" || (action === "upsert" && !targetId)) {
        if (!targetCourseId || !item.title) throw new Error("Topic create requires courseId and title");
        if (link.courseId && targetCourseId !== link.courseId) throw new Error("Topic outside link scope");
        const slug =
          item.slug ||
          `${String(item.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48)}-${randomUUID().slice(0, 6)}`;
        await prisma.topic.create({
          data: {
            courseId: targetCourseId,
            slug,
            unit: typeof item.unit === "number" ? Math.max(1, Math.round(item.unit)) : 1,
            orderIndex: typeof item.orderIndex === "number" ? Math.round(item.orderIndex) : 0,
            title: String(item.title),
            summary: String(item.summary || ""),
            content: Array.isArray(item.content) ? item.content : [],
            translations: Array.isArray(item.translations) ? item.translations : [],
            quiz: Array.isArray(item.quiz) ? item.quiz.slice(0, 10) : [],
            mindmap: item.mindmap ?? null,
            visualization: item.visualization ?? null,
            generationStatus: String(item.generationStatus || "ready"),
          },
        });
        createdTopics += 1;
        continue;
      }

      if (!targetId) throw new Error("Topic id is required for update");
      const before = await prisma.topic.findUnique({ where: { id: targetId } });
      if (!before) throw new Error("Topic not found");
      if (link.courseId && before.courseId !== link.courseId) throw new Error("Topic outside link scope");

      const patch: Record<string, any> = {};
      for (const field of ["unit", "orderIndex", "title", "summary", "content", "translations", "quiz", "mindmap", "visualization", "generationStatus"]) {
        if (typeof item[field] !== "undefined") {
          patch[field] = field === "quiz" && Array.isArray(item[field]) ? item[field].slice(0, 10) : item[field];
        }
      }
      if (Object.keys(patch).length > 0) {
        await prisma.topic.update({ where: { id: before.id }, data: patch });
        await prisma.topicVersion.create({
          data: {
            topicId: before.id,
            title: before.title,
            summary: before.summary,
            content: before.content,
            quiz: before.quiz,
            mindmap: before.mindmap,
            visualization: before.visualization,
            note: `External AI Connector push (${link.label})`,
            createdBy: link.createdBy,
          },
        });
        updatedTopics += 1;
      }
    } catch (err: any) {
      errors.push({ target: `topic:${item?.id || item?.title || "unknown"}`, error: err?.message || String(err) });
    }
  }

  res.json({
    ok: errors.length === 0,
    updatedCourses,
    updatedTopics,
    createdTopics,
    deletedTopics,
    errors,
  });
}

connectorRouter.post("/link/:token", handleLinkPush);
connectorRouter.put("/link/:token", handleLinkPush);
connectorRouter.patch("/link/:token", handleLinkPush);

// All remaining connector endpoints are strictly admin-only.
connectorRouter.use(requireAuth, requireRole("admin", "super_admin"));

const CreateLinkBody = z.object({
  label: z.string().min(1).max(120).default("External AI Connector"),
  courseId: z.string().nullable().optional(),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

const ReloadLinkBody = z.object({
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

function issueConnectorToken() {
  const rawToken = `aic_${randomUUID().replace(/-/g, "")}${crypto.randomBytes(12).toString("hex")}`;
  const tokenHash = hashConnectorToken(rawToken);
  const tokenPreview = `${rawToken.slice(0, 10)}...${rawToken.slice(-6)}`;
  return { rawToken, tokenHash, tokenPreview };
}

function buildConnectorLinkUrl(req: any, rawToken: string) {
  const baseApi = (env.API_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  return `${baseApi}/connector/link/${rawToken}`;
}

connectorRouter.get("/links", async (_req, res) => {
  const links = await prisma.connectorLink.findMany({ orderBy: { createdAt: "desc" } });
  res.json({ links });
});

connectorRouter.post("/links", async (req: AuthedRequest, res) => {
  const parsed = CreateLinkBody.parse(req.body || {});
  const { rawToken, tokenHash, tokenPreview } = issueConnectorToken();
  const expiresAt = parsed.expiresInDays
    ? new Date(Date.now() + parsed.expiresInDays * 24 * 60 * 60 * 1000)
    : null;

  const link = await prisma.connectorLink.create({
    data: {
      label: parsed.label,
      tokenHash,
      tokenPreview,
      courseId: parsed.courseId || null,
      createdBy: req.user!.id,
      active: true,
      expiresAt,
    },
  });

  const url = buildConnectorLinkUrl(req, rawToken);
  res.json({ ok: true, link, token: rawToken, url });
});

connectorRouter.post("/links/:id/reload", async (req: AuthedRequest, res) => {
  const existing = await prisma.connectorLink.findUnique({ where: { id: req.params.id } });
  if (!existing) {
    throw new HttpError(404, "Connector link not found", "CONNECTOR_NOT_FOUND");
  }

  const parsed = ReloadLinkBody.parse(req.body || {});
  const { rawToken, tokenHash, tokenPreview } = issueConnectorToken();

  let nextExpiresAt: Date | null = existing.expiresAt ? new Date(existing.expiresAt) : null;
  if (parsed.expiresInDays !== undefined) {
    nextExpiresAt = parsed.expiresInDays
      ? new Date(Date.now() + parsed.expiresInDays * 24 * 60 * 60 * 1000)
      : null;
  } else if (existing.expiresAt) {
    const createdMs = existing.createdAt ? new Date(existing.createdAt).getTime() : Date.now();
    const durationMs = Math.max(24 * 60 * 60 * 1000, new Date(existing.expiresAt).getTime() - createdMs);
    nextExpiresAt = new Date(Date.now() + durationMs);
  }

  // Overwriting tokenHash in-place immediately invalidates the previously issued link token.
  const link = await prisma.connectorLink.update({
    where: { id: existing.id },
    data: {
      tokenHash,
      tokenPreview,
      active: true,
      lastUsedAt: null,
      expiresAt: nextExpiresAt,
      createdAt: new Date(),
    },
  });

  const url = buildConnectorLinkUrl(req, rawToken);
  res.json({ ok: true, link, token: rawToken, url });
});

connectorRouter.delete("/links/:id", async (req, res) => {
  await prisma.connectorLink.delete({ where: { id: req.params.id } });
  res.json({ ok: true });
});

function isKeyOrQuotaError(status: number, message: string) {
  return status === 401 || status === 403 || status === 429 || /quota|rate|limit|api key|permission|exceeded|resource_exhausted/i.test(message);
}

async function getApiKeys(userId: string) {
  const userKeys = await getUserAiKeys(userId);
  return [
    ...userKeys,
    ...(env.GOOGLE_AI_API_KEY ? [{ id: "env", provider: "google", keyPreview: "env", apiKey: env.GOOGLE_AI_API_KEY }] : []),
  ];
}

async function callGeminiRaw(
  apiKeys: Array<{ id: string; apiKey: string }>,
  payload: Record<string, unknown>,
  model = DEFAULT_GEMINI_MODEL,
) {
  let data: any = null;
  let lastError = "";
  for (const apiKey of apiKeys) {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    data = await r.json().catch(() => null);
    if (r.ok && data?.candidates) return data;

    const msg = String(data?.error?.message || data?.error || `Gemini HTTP ${r.status}`);
    if (isKeyOrQuotaError(r.status, msg)) {
      lastError = msg;
      if (apiKey.id !== "env") await markUserAiKeyLimited(apiKey.id, msg);
      continue;
    }
    throw new HttpError(r.status >= 400 ? r.status : 502, msg, "AI_REQUEST_FAILED");
  }
  throw new HttpError(429, lastError || "All saved Gemini API keys are limited or invalid.", "AI_KEY_LIMIT");
}

function summarizeTopicHealth(t: any) {
  const blocks = Array.isArray(t.content) ? t.content : [];
  const quiz = Array.isArray(t.quiz) ? t.quiz : [];
  const translations = Array.isArray(t.translations) ? t.translations : [];
  const isEmpty = blocks.length === 0;
  const isFailed = t.generationStatus === "failed";
  return {
    id: t.id,
    slug: t.slug,
    unit: t.unit,
    orderIndex: t.orderIndex,
    title: t.title,
    summary: t.summary,
    generationStatus: t.generationStatus || "ready",
    blockCount: blocks.length,
    quizCount: quiz.length,
    hasMindmap: Boolean(t.mindmap),
    languages: translations.map((tr: any) => tr?.languageCode).filter(Boolean),
    isBroken: isEmpty || isFailed || !t.title?.trim(),
  };
}

// 1. Admin Overview & Course Health Diagnostics
connectorRouter.get("/overview", async (_req, res) => {
  const [courses, topics, pyqCount] = await Promise.all([
    prisma.course.findMany({ orderBy: { orderIndex: "asc" } }),
    prisma.topic.findMany({ orderBy: [{ unit: "asc" }, { orderIndex: "asc" }] }),
    prisma.coursePyq.count(),
  ]);

  const topicsByCourse = new Map<string, any[]>();
  for (const t of topics) {
    const arr = topicsByCourse.get(t.courseId) || [];
    arr.push(t);
    topicsByCourse.set(t.courseId, arr);
  }

  const courseSummaries = courses.map((c: any) => {
    const list = topicsByCourse.get(c.id) || [];
    const health = list.map(summarizeTopicHealth);
    const langSet = new Set<string>();
    health.forEach((h) => h.languages.forEach((l: string) => langSet.add(l)));
    return {
      id: c.id,
      slug: c.slug,
      title: c.title,
      coverEmoji: c.coverEmoji,
      generationStatus: c.generationStatus,
      topicCount: list.length,
      brokenCount: health.filter((h) => h.isBroken).length,
      missingQuizCount: health.filter((h) => h.quizCount === 0).length,
      languages: Array.from(langSet),
    };
  });

  res.json({
    stats: {
      courses: courses.length,
      topics: topics.length,
      pyqs: pyqCount,
    },
    courses: courseSummaries,
  });
});

connectorRouter.get("/courses/:courseId", async (req, res) => {
  const course = await prisma.course.findUnique({ where: { id: req.params.courseId } });
  if (!course) throw new HttpError(404, "Course not found", "COURSE_NOT_FOUND");
  const topics = await prisma.topic.findMany({
    where: { courseId: course.id },
    orderBy: [{ unit: "asc" }, { orderIndex: "asc" }],
  });
  res.json({
    course,
    topics: topics.map(summarizeTopicHealth),
  });
});

// 2. Direct DB Read Endpoint (Admin-only)
const DbReadQuery = z.object({
  collection: z.enum(["courses", "topics", "course_pyq", "topic_versions", "bookmarks", "topic_progress", "users"]),
  id: z.string().optional(),
  courseId: z.string().optional(),
  topicId: z.string().optional(),
  slug: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

connectorRouter.get("/db/read", async (req, res) => {
  const q = DbReadQuery.parse(req.query);
  const where: Record<string, any> = {};
  if (q.id) where.id = q.id;
  if (q.courseId) where.courseId = q.courseId;
  if (q.topicId) where.topicId = q.topicId;
  if (q.slug) where.slug = q.slug;

  let rows: any[] = [];
  if (q.collection === "courses") {
    rows = await prisma.course.findMany({ where, take: q.limit, orderBy: { orderIndex: "asc" } });
  } else if (q.collection === "topics") {
    rows = await prisma.topic.findMany({ where, take: q.limit, orderBy: [{ unit: "asc" }, { orderIndex: "asc" }] });
  } else if (q.collection === "course_pyq") {
    rows = await prisma.coursePyq.findMany({ where, take: q.limit, orderBy: { orderIndex: "asc" } });
  } else if (q.collection === "topic_versions") {
    rows = await prisma.topicVersion.findMany({ where, take: q.limit, orderBy: { createdAt: "desc" } });
  } else if (q.collection === "bookmarks") {
    rows = await prisma.bookmark.findMany({ where, take: q.limit, orderBy: { createdAt: "desc" } });
  } else if (q.collection === "topic_progress") {
    rows = await prisma.topicProgress.findMany({ where, take: q.limit, orderBy: { updatedAt: "desc" } });
  } else if (q.collection === "users") {
    rows = await prisma.user.findMany({
      where,
      take: q.limit,
      select: {
        id: true,
        email: true,
        displayName: true,
        authProvider: true,
        accessStatus: true,
        trialEndsAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  res.json({ collection: q.collection, count: rows.length, rows });
});

// 3. Direct DB Write Endpoint (Admin-only, with topicVersion safety snapshot)
const DbWriteBody = z.object({
  collection: z.enum(["courses", "topics", "course_pyq"]),
  action: z.enum(["create", "update", "delete"]),
  id: z.string().optional(),
  data: z.record(z.any()).optional(),
  versionNote: z.string().optional(),
});

connectorRouter.post("/db/write", async (req: AuthedRequest, res) => {
  const parsed = DbWriteBody.parse(req.body);

  if (parsed.collection === "courses") {
    if (parsed.action === "create") {
      if (!parsed.data?.title || !parsed.data?.slug) {
        throw new HttpError(400, "Course create requires title and slug", "INVALID_INPUT");
      }
      const created = await prisma.course.create({ data: parsed.data });
      return res.json({ ok: true, collection: "courses", action: "create", record: created });
    }
    if (!parsed.id) throw new HttpError(400, "id is required", "ID_REQUIRED");
    if (parsed.action === "update") {
      const updated = await prisma.course.update({ where: { id: parsed.id }, data: parsed.data || {} });
      return res.json({ ok: true, collection: "courses", action: "update", record: updated });
    }
    await prisma.course.delete({ where: { id: parsed.id } });
    return res.json({ ok: true, collection: "courses", action: "delete", id: parsed.id });
  }

  if (parsed.collection === "topics") {
    if (parsed.action === "create") {
      if (!parsed.data?.courseId || !parsed.data?.title) {
        throw new HttpError(400, "Topic create requires courseId and title", "INVALID_INPUT");
      }
      const slug =
        parsed.data.slug ||
        `${String(parsed.data.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48)}-${randomUUID().slice(0, 6)}`;
      const created = await prisma.topic.create({
        data: {
          unit: 1,
          orderIndex: 0,
          summary: "",
          content: [],
          quiz: [],
          translations: [],
          generationStatus: "ready",
          ...parsed.data,
          slug,
        },
      });
      return res.json({ ok: true, collection: "topics", action: "create", record: created });
    }
    if (!parsed.id) throw new HttpError(400, "id is required", "ID_REQUIRED");
    if (parsed.action === "update") {
      const before = await prisma.topic.findUnique({ where: { id: parsed.id } });
      if (!before) throw new HttpError(404, "Topic not found", "TOPIC_NOT_FOUND");
      const updated = await prisma.topic.update({ where: { id: parsed.id }, data: parsed.data || {} });
      await prisma.topicVersion.create({
        data: {
          topicId: before.id,
          title: before.title,
          summary: before.summary,
          content: before.content,
          quiz: before.quiz,
          mindmap: before.mindmap,
          visualization: before.visualization,
          note: parsed.versionNote || "Connector DB write",
          createdBy: req.user!.id,
        },
      });
      return res.json({ ok: true, collection: "topics", action: "update", record: updated });
    }
    await prisma.topic.delete({ where: { id: parsed.id } });
    return res.json({ ok: true, collection: "topics", action: "delete", id: parsed.id });
  }

  // course_pyq
  if (parsed.action === "create") {
    if (!parsed.data?.courseId || !parsed.data?.question) {
      throw new HttpError(400, "PYQ create requires courseId and question", "INVALID_INPUT");
    }
    const created = await prisma.coursePyq.create({ data: parsed.data });
    return res.json({ ok: true, collection: "course_pyq", action: "create", record: created });
  }
  if (!parsed.id) throw new HttpError(400, "id is required", "ID_REQUIRED");
  if (parsed.action === "update") {
    const updated = await prisma.coursePyq.update({ where: { id: parsed.id }, data: parsed.data || {} });
    return res.json({ ok: true, collection: "course_pyq", action: "update", record: updated });
  }
  await prisma.coursePyq.delete({ where: { id: parsed.id } });
  return res.json({ ok: true, collection: "course_pyq", action: "delete", id: parsed.id });
});

// Helper: AI JSON generation for translation / repair / MCQs
async function aiJsonPrompt(
  apiKeys: Array<{ id: string; apiKey: string }>,
  systemInstruction: string,
  userPrompt: string,
) {
  const data = await callGeminiRaw(apiKeys, {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.25,
      responseMimeType: "application/json",
    },
  });
  const text = (data?.candidates?.[0]?.content?.parts || []).map((p: any) => p?.text || "").join("");
  return JSON.parse(text);
}

async function translateAndSaveTopic(
  apiKeys: Array<{ id: string; apiKey: string }>,
  topic: any,
  languageCode: string,
  languageLabel?: string,
  instruction?: string,
) {
  const label = languageLabel || languageCode;
  const result = await aiJsonPrompt(
    apiKeys,
    `You translate course lessons into ${label} (${languageCode}). Return strictly valid JSON with keys: title (string), summary (string), content (array of blocks preserving exact block types and structure, translating readable text), quiz (array of {q, options, answer} preserving answer index). Keep technical terms/terminology clear. ${instruction || ""}`,
    JSON.stringify({
      title: topic.title,
      summary: topic.summary,
      content: topic.content || [],
      quiz: Array.isArray(topic.quiz) ? topic.quiz : [],
    }),
  );

  const existing = Array.isArray(topic.translations) ? [...topic.translations] : [];
  const dir = ["ur", "ar", "fa", "he"].includes(languageCode.toLowerCase()) ? "rtl" : "ltr";
  const nextEntry = {
    languageCode,
    languageLabel: label,
    dir,
    title: result.title || topic.title,
    summary: result.summary || topic.summary,
    content: Array.isArray(result.content) ? result.content : topic.content || [],
    quiz: Array.isArray(result.quiz) ? result.quiz : topic.quiz || [],
    updatedAt: new Date().toISOString(),
  };
  const idx = existing.findIndex((t: any) => t?.languageCode === languageCode);
  if (idx >= 0) existing[idx] = nextEntry;
  else existing.push(nextEntry);

  await prisma.topic.update({
    where: { id: topic.id },
    data: { translations: existing },
  });
  return nextEntry;
}

// 4. AI Connector Agentic Execution Endpoint
const AiExecuteBody = z.object({
  prompt: z.string().min(1).max(6000),
  courseId: z.string().optional(),
  topicId: z.string().optional(),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string(),
      }),
    )
    .max(20)
    .optional(),
});

const CONNECTOR_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "list_courses",
        description: "List all courses in the database with topic count, broken lesson count, missing quiz count, and available languages.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "get_course_details",
        description: "Read a course and all its lessons (units, orderIndex, title, summary, blockCount, quizCount, languages, isBroken).",
        parameters: {
          type: "OBJECT",
          properties: { courseId: { type: "STRING", description: "Course UUID" } },
          required: ["courseId"],
        },
      },
      {
        name: "read_topic",
        description: "Read the full content blocks, quiz, translations, and metadata of a single lesson/topic.",
        parameters: {
          type: "OBJECT",
          properties: { topicId: { type: "STRING", description: "Topic UUID" } },
          required: ["topicId"],
        },
      },
      {
        name: "update_course",
        description: "Update course metadata (title, description, coverEmoji, generationStatus, tags).",
        parameters: {
          type: "OBJECT",
          properties: {
            courseId: { type: "STRING" },
            title: { type: "STRING" },
            description: { type: "STRING" },
            coverEmoji: { type: "STRING" },
            generationStatus: { type: "STRING" },
          },
          required: ["courseId"],
        },
      },
      {
        name: "update_topic",
        description: "Update a lesson/topic's fields (title, summary, unit, orderIndex, generationStatus, contentJson, quizJson). Automatically saves a version backup.",
        parameters: {
          type: "OBJECT",
          properties: {
            topicId: { type: "STRING" },
            title: { type: "STRING" },
            summary: { type: "STRING" },
            unit: { type: "NUMBER" },
            orderIndex: { type: "NUMBER" },
            generationStatus: { type: "STRING" },
            contentJson: { type: "STRING", description: "Optional JSON string of content blocks array" },
            quizJson: { type: "STRING", description: "Optional JSON string of quiz array [{q, options, answer}]" },
            versionNote: { type: "STRING" },
          },
          required: ["topicId"],
        },
      },
      {
        name: "create_topic",
        description: "Create a new lesson/topic in a course.",
        parameters: {
          type: "OBJECT",
          properties: {
            courseId: { type: "STRING" },
            unit: { type: "NUMBER" },
            orderIndex: { type: "NUMBER" },
            title: { type: "STRING" },
            summary: { type: "STRING" },
            contentJson: { type: "STRING" },
          },
          required: ["courseId", "title"],
        },
      },
      {
        name: "delete_topic",
        description: "Delete a lesson/topic by ID.",
        parameters: {
          type: "OBJECT",
          properties: { topicId: { type: "STRING" } },
          required: ["topicId"],
        },
      },
      {
        name: "repair_course_units",
        description: "Normalize/reserialize lesson unit and orderIndex numbering sequentially in a course to fix mismatches.",
        parameters: {
          type: "OBJECT",
          properties: { courseId: { type: "STRING" } },
          required: ["courseId"],
        },
      },
      {
        name: "fix_broken_lesson",
        description: "Use AI to repair or regenerate a broken/empty lesson's summary and content blocks, and mark it ready.",
        parameters: {
          type: "OBJECT",
          properties: {
            topicId: { type: "STRING" },
            instruction: { type: "STRING" },
          },
          required: ["topicId"],
        },
      },
      {
        name: "generate_topic_mcqs",
        description: "Generate up to 10 MCQs with 4 options and answer index for a lesson and save them to the database.",
        parameters: {
          type: "OBJECT",
          properties: { topicId: { type: "STRING" } },
          required: ["topicId"],
        },
      },
      {
        name: "translate_topic",
        description: "Translate a single lesson (title, summary, content, quiz) into a target language (e.g. bn, hi, ur, ar, es, fr) and save it.",
        parameters: {
          type: "OBJECT",
          properties: {
            topicId: { type: "STRING" },
            languageCode: { type: "STRING" },
            languageLabel: { type: "STRING" },
            instruction: { type: "STRING" },
          },
          required: ["topicId", "languageCode"],
        },
      },
      {
        name: "translate_whole_course",
        description: "Translate all lessons in a course into a target language (e.g. bn, hi, ur, ar) and save directly to the database.",
        parameters: {
          type: "OBJECT",
          properties: {
            courseId: { type: "STRING" },
            languageCode: { type: "STRING" },
            languageLabel: { type: "STRING" },
            instruction: { type: "STRING" },
            onlyMissing: { type: "BOOLEAN" },
          },
          required: ["courseId", "languageCode"],
        },
      },
    ],
  },
];

connectorRouter.post("/ai/execute", async (req: AuthedRequest, res) => {
  const parsed = AiExecuteBody.parse(req.body);
  const apiKeys = await getApiKeys(req.user!.id);
  if (!apiKeys.length) {
    return res.status(402).json({
      code: "AI_KEY_REQUIRED",
      error: "AI API key required. Add your Gemini API key in Admin Dashboard first.",
    });
  }

  const actionsTaken: Array<{ tool: string; summary: string; ok: boolean }> = [];

  const runTool = async (name: string, args: Record<string, any>): Promise<unknown> => {
    try {
      if (name === "list_courses") {
        const [courses, topics] = await Promise.all([
          prisma.course.findMany({ orderBy: { orderIndex: "asc" } }),
          prisma.topic.findMany({ orderBy: [{ unit: "asc" }, { orderIndex: "asc" }] }),
        ]);
        const result = courses.map((c: any) => {
          const list = topics.filter((t: any) => t.courseId === c.id).map(summarizeTopicHealth);
          return {
            id: c.id,
            slug: c.slug,
            title: c.title,
            topicCount: list.length,
            brokenCount: list.filter((h: any) => h.isBroken).length,
            missingQuizCount: list.filter((h: any) => h.quizCount === 0).length,
          };
        });
        actionsTaken.push({ tool: name, summary: `Read ${result.length} course(s)`, ok: true });
        return { courses: result };
      }

      if (name === "get_course_details") {
        const course = await prisma.course.findUnique({ where: { id: String(args.courseId) } });
        if (!course) return { error: "Course not found" };
        const topics = await prisma.topic.findMany({
          where: { courseId: course.id },
          orderBy: [{ unit: "asc" }, { orderIndex: "asc" }],
        });
        const health = topics.map(summarizeTopicHealth);
        actionsTaken.push({ tool: name, summary: `Inspected "${course.title}" (${health.length} lessons)`, ok: true });
        return {
          course: { id: course.id, slug: course.slug, title: course.title, description: course.description, generationStatus: course.generationStatus },
          topics: health,
        };
      }

      if (name === "read_topic") {
        const topic = await prisma.topic.findUnique({ where: { id: String(args.topicId) } });
        if (!topic) return { error: "Topic not found" };
        actionsTaken.push({ tool: name, summary: `Read lesson "${topic.title}"`, ok: true });
        return { topic };
      }

      if (name === "update_course") {
        const patch: Record<string, any> = {};
        if (typeof args.title === "string") patch.title = args.title;
        if (typeof args.description === "string") patch.description = args.description;
        if (typeof args.coverEmoji === "string") patch.coverEmoji = args.coverEmoji;
        if (typeof args.generationStatus === "string") patch.generationStatus = args.generationStatus;
        const updated = await prisma.course.update({ where: { id: String(args.courseId) }, data: patch });
        actionsTaken.push({ tool: name, summary: `Updated course "${updated.title}"`, ok: true });
        return { ok: true, id: updated.id, title: updated.title };
      }

      if (name === "update_topic") {
        const before = await prisma.topic.findUnique({ where: { id: String(args.topicId) } });
        if (!before) return { error: "Topic not found" };
        const patch: Record<string, any> = {};
        if (typeof args.title === "string") patch.title = args.title;
        if (typeof args.summary === "string") patch.summary = args.summary;
        if (typeof args.unit === "number") patch.unit = Math.max(1, Math.round(args.unit));
        if (typeof args.orderIndex === "number") patch.orderIndex = Math.round(args.orderIndex);
        if (typeof args.generationStatus === "string") patch.generationStatus = args.generationStatus;
        if (typeof args.contentJson === "string") {
          patch.content = JSON.parse(args.contentJson);
        }
        if (typeof args.quizJson === "string") {
          patch.quiz = JSON.parse(args.quizJson).slice(0, 10);
        }
        const updated = await prisma.topic.update({ where: { id: before.id }, data: patch });
        await prisma.topicVersion.create({
          data: {
            topicId: before.id,
            title: before.title,
            summary: before.summary,
            content: before.content,
            quiz: before.quiz,
            mindmap: before.mindmap,
            visualization: before.visualization,
            note: String(args.versionNote || "AI Connector update"),
            createdBy: req.user!.id,
          },
        });
        actionsTaken.push({ tool: name, summary: `Updated lesson "${updated.title}"`, ok: true });
        return { ok: true, id: updated.id, title: updated.title };
      }

      if (name === "create_topic") {
        const title = String(args.title || "Untitled Lesson");
        const slug = `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48)}-${randomUUID().slice(0, 6)}`;
        const content = typeof args.contentJson === "string" ? JSON.parse(args.contentJson) : [];
        const created = await prisma.topic.create({
          data: {
            courseId: String(args.courseId),
            slug,
            unit: typeof args.unit === "number" ? Math.max(1, Math.round(args.unit)) : 1,
            orderIndex: typeof args.orderIndex === "number" ? Math.round(args.orderIndex) : 0,
            title,
            summary: String(args.summary || ""),
            content,
            quiz: [],
            translations: [],
            generationStatus: "ready",
          },
        });
        actionsTaken.push({ tool: name, summary: `Created lesson "${created.title}"`, ok: true });
        return { ok: true, id: created.id, title: created.title };
      }

      if (name === "delete_topic") {
        await prisma.topic.delete({ where: { id: String(args.topicId) } });
        actionsTaken.push({ tool: name, summary: `Deleted topic ${args.topicId}`, ok: true });
        return { ok: true };
      }

      if (name === "repair_course_units") {
        const topics = await prisma.topic.findMany({
          where: { courseId: String(args.courseId) },
          orderBy: [{ unit: "asc" }, { orderIndex: "asc" }, { createdAt: "asc" }],
        });
        const unitCounters = new Map<number, number>();
        for (const t of topics) {
          const u = Math.max(1, Number(t.unit) || 1);
          const nextIdx = unitCounters.get(u) ?? 0;
          unitCounters.set(u, nextIdx + 1);
          if (t.orderIndex !== nextIdx) {
            await prisma.topic.update({ where: { id: t.id }, data: { unit: u, orderIndex: nextIdx } });
          }
        }
        actionsTaken.push({ tool: name, summary: `Reserialized ${topics.length} lesson(s)`, ok: true });
        return { ok: true, count: topics.length };
      }

      if (name === "fix_broken_lesson") {
        const topic = await prisma.topic.findUnique({ where: { id: String(args.topicId) } });
        if (!topic) return { error: "Topic not found" };
        const course = await prisma.course.findUnique({ where: { id: topic.courseId } });
        const generated = await aiJsonPrompt(
          apiKeys,
          `Repair and generate complete, accurate educational lesson content as JSON: { "summary": string, "content": Array<{ "type": "text"|"highlight"|"list", "title"?: string, "value"?: string, "items"?: string[] }> }. ${args.instruction || ""}`,
          `Course: ${course?.title || ""}\nLesson Unit ${topic.unit}.${topic.orderIndex}: ${topic.title}\nExisting summary: ${topic.summary || ""}\nExisting blocks: ${JSON.stringify(topic.content || [])}`,
        );
        await prisma.topicVersion.create({
          data: {
            topicId: topic.id,
            title: topic.title,
            summary: topic.summary,
            content: topic.content,
            quiz: topic.quiz,
            mindmap: topic.mindmap,
            visualization: topic.visualization,
            note: "Before AI Connector repair",
            createdBy: req.user!.id,
          },
        });
        const updated = await prisma.topic.update({
          where: { id: topic.id },
          data: {
            summary: generated.summary || topic.summary,
            content: Array.isArray(generated.content) && generated.content.length ? generated.content : topic.content,
            generationStatus: "ready",
          },
        });
        actionsTaken.push({ tool: name, summary: `Repaired lesson "${updated.title}"`, ok: true });
        return { ok: true, id: updated.id, blockCount: Array.isArray(updated.content) ? updated.content.length : 0 };
      }

      if (name === "generate_topic_mcqs") {
        const topic = await prisma.topic.findUnique({ where: { id: String(args.topicId) } });
        if (!topic) return { error: "Topic not found" };
        const generated = await aiJsonPrompt(
          apiKeys,
          `Generate up to 10 high-quality MCQs for this lesson. Return JSON: { "questions": [{ "q": string, "options": [string, string, string, string], "answer": number }] } where answer is 0..3.`,
          `Title: ${topic.title}\nSummary: ${topic.summary}\nContent: ${JSON.stringify(topic.content || [])}`,
        );
        const questions = Array.isArray(generated?.questions) ? generated.questions.slice(0, 10) : [];
        await prisma.topic.update({ where: { id: topic.id }, data: { quiz: questions } });
        actionsTaken.push({ tool: name, summary: `Generated ${questions.length} MCQs for "${topic.title}"`, ok: true });
        return { ok: true, count: questions.length };
      }

      if (name === "translate_topic") {
        const topic = await prisma.topic.findUnique({ where: { id: String(args.topicId) } });
        if (!topic) return { error: "Topic not found" };
        await translateAndSaveTopic(apiKeys, topic, String(args.languageCode), args.languageLabel, args.instruction);
        actionsTaken.push({ tool: name, summary: `Translated "${topic.title}" to ${args.languageCode}`, ok: true });
        return { ok: true, languageCode: args.languageCode };
      }

      if (name === "translate_whole_course") {
        const topics = await prisma.topic.findMany({
          where: { courseId: String(args.courseId) },
          orderBy: [{ unit: "asc" }, { orderIndex: "asc" }],
        });
        let translatedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        const langCode = String(args.languageCode);
        for (const t of topics) {
          const hasLang = Array.isArray(t.translations) && t.translations.some((tr: any) => tr?.languageCode === langCode);
          if (args.onlyMissing && hasLang) {
            skippedCount += 1;
            continue;
          }
          try {
            await translateAndSaveTopic(apiKeys, t, langCode, args.languageLabel, args.instruction);
            translatedCount += 1;
          } catch {
            failedCount += 1;
          }
        }
        actionsTaken.push({
          tool: name,
          summary: `Translated course to ${langCode}: ${translatedCount} done, ${skippedCount} skipped, ${failedCount} failed`,
          ok: failedCount === 0,
        });
        return { ok: true, translatedCount, skippedCount, failedCount };
      }

      return { error: `Unknown tool ${name}` };
    } catch (err: any) {
      const msg = err?.message || String(err);
      actionsTaken.push({ tool: name, summary: `Error in ${name}: ${msg}`, ok: false });
      return { error: msg };
    }
  };

  const contextHint = [
    parsed.courseId ? `Selected courseId: ${parsed.courseId}` : "",
    parsed.topicId ? `Selected topicId: ${parsed.topicId}` : "",
  ]
    .filter(Boolean)
    .join(" | ");

  const systemInstruction = [
    "You are the Admin AI Connector for AI Course Creator.",
    "You have direct read and write tools connected to the MongoDB database for courses, lessons (topics), MCQs, unit ordering, and multi-language translations.",
    "Always inspect the course/lesson first with read tools before modifying anything, unless the user gave an explicit courseId for a bulk operation like translate_whole_course.",
    "After completing all requested changes, provide a clear, concise summary of what you inspected and modified.",
    contextHint,
  ]
    .filter(Boolean)
    .join("\n");

  const contents: Array<{ role: string; parts: any[] }> = [
    ...(parsed.history || []).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    })),
    { role: "user", parts: [{ text: parsed.prompt }] },
  ];

  let finalReply = "";
  let totalUsage: any = null;

  for (let round = 0; round < 12; round += 1) {
    const data = await callGeminiRaw(apiKeys, {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      tools: CONNECTOR_TOOLS,
      generationConfig: { temperature: 0.2 },
    });

    if (data?.usageMetadata) totalUsage = data.usageMetadata;
    const parts = data?.candidates?.[0]?.content?.parts || [];
    contents.push({ role: "model", parts });

    const calls = parts.filter((p: any) => p?.functionCall?.name);
    if (!calls.length) {
      finalReply = parts.map((p: any) => p?.text || "").join("").trim();
      break;
    }

    const responseParts: any[] = [];
    for (const part of calls) {
      const fnName = part.functionCall.name;
      const fnArgs = part.functionCall.args || {};
      const result = await runTool(fnName, fnArgs);
      responseParts.push({
        functionResponse: {
          name: fnName,
          response: { result },
        },
      });
    }
    contents.push({ role: "user", parts: responseParts });
  }

  res.json({
    ok: true,
    reply: finalReply || "Completed requested connector actions.",
    actionsTaken,
    usage: totalUsage,
  });
});
