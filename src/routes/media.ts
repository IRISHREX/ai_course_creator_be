import express, { Router } from "express";
import { requireAuth, requireRole } from "../auth.js";
import { deleteS3Object, isS3Configured, listS3Objects, putS3Object } from "../services/s3.js";

export const mediaRouter = Router();

const ALLOWED_FOLDERS = new Set(["music", "lesson-images"]);

function sanitizeFilename(raw: string) {
  const base = raw.split("/").pop()?.split("\\").pop() || "file";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "file";
}

mediaRouter.get("/status", (_req, res) => {
  res.json({ configured: isS3Configured() });
});

mediaRouter.get("/music", async (_req, res) => {
  if (!isS3Configured()) {
    return res.json({ configured: false, tracks: [] });
  }
  const tracks = await listS3Objects("music/");
  res.json({ configured: true, tracks });
});

mediaRouter.post(
  "/upload",
  requireAuth,
  requireRole("admin", "super_admin"),
  express.raw({ type: "*/*", limit: "25mb" }),
  async (req, res) => {
    if (!isS3Configured()) {
      return res.status(503).json({ error: "S3 storage is not configured on the server" });
    }
    const folder = String(req.query.folder || "lesson-images").trim();
    if (!ALLOWED_FOLDERS.has(folder)) {
      return res.status(400).json({ error: "Invalid folder; must be 'music' or 'lesson-images'" });
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || "");
    if (!body.length) {
      return res.status(400).json({ error: "Empty file upload" });
    }

    const rawFilename = String(req.query.filename || req.headers["x-filename"] || "upload.bin");
    const safeName = sanitizeFilename(rawFilename);
    const contentType = String(req.headers["x-content-type"] || req.headers["content-type"] || "application/octet-stream");
    const key = `${folder}/${Date.now()}-${safeName}`;

    const result = await putS3Object(key, body, contentType);
    res.json({
      key: result.key,
      url: result.url,
      name: safeName,
      size: body.length,
    });
  },
);

mediaRouter.delete(
  "/object",
  requireAuth,
  requireRole("admin", "super_admin"),
  async (req, res) => {
    const key = String(req.query.key || (req.body as any)?.key || "").trim();
    if (!key || (!key.startsWith("music/") && !key.startsWith("lesson-images/"))) {
      return res.status(400).json({ error: "Invalid object key" });
    }
    await deleteS3Object(key);
    res.json({ ok: true });
  },
);
