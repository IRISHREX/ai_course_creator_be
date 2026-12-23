import crypto from "node:crypto";
import express, { Router } from "express";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { requireAuth, requireRole } from "../auth.js";
import { deleteS3Object, headS3Object, isS3Configured, listS3Objects, publicUrlForKey, putS3Object } from "../services/s3.js";

const DEFAULT_NEURAL_VOICES: Record<string, string> = {
  en: "en-US-AriaNeural",
  hi: "hi-IN-SwaraNeural",
  bn: "bn-IN-TanishaaNeural",
  ur: "ur-PK-UzmaNeural",
  ar: "ar-SA-ZariyahNeural",
  zh: "zh-CN-XiaoxiaoNeural",
  ja: "ja-JP-NanamiNeural",
  ko: "ko-KR-SunHiNeural",
  fr: "fr-FR-DeniseNeural",
  es: "es-ES-ElviraNeural",
  de: "de-DE-KatjaNeural",
  pt: "pt-BR-FranciscaNeural",
  ru: "ru-RU-SvetlanaNeural",
  ta: "ta-IN-PallaviNeural",
  te: "te-IN-ShrutiNeural",
  mr: "mr-IN-AarohiNeural",
};

function resolveNeuralVoice(voice?: string, lang?: string) {
  if (voice && /^[a-z]{2,3}-[A-Z]{2}-.+Neural$/.test(voice.trim())) {
    return voice.trim();
  }
  const shortLang = String(lang || "en").toLowerCase().split(/[-_]/)[0];
  return DEFAULT_NEURAL_VOICES[shortLang] || DEFAULT_NEURAL_VOICES.en;
}

function sanitizeTtsText(raw: string) {
  return raw
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`(.+?)`/g, "$1")
    .replace(/&/g, " and ")
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2500);
}

async function synthesizeEdgeTtsMp3(text: string, voice: string): Promise<Buffer> {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 10000, synthesisTimeoutMs: 25000 });
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text);
    const chunks: Buffer[] = [];
    for await (const chunk of audioStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } finally {
    try {
      tts.close();
    } catch {
      // ignore close errors
    }
  }
}

async function synthesizeWithRetry(text: string, voice: string, lang?: string): Promise<{ mp3: Buffer; usedVoice: string }> {
  const shortLang = String(lang || "en").toLowerCase().split(/[-_]/)[0];
  const fallbackVoice = DEFAULT_NEURAL_VOICES[shortLang] || DEFAULT_NEURAL_VOICES.en;
  const candidates = voice === fallbackVoice ? [voice, voice] : [voice, voice, fallbackVoice];
  let lastErr: unknown = null;
  for (const candidate of candidates) {
    try {
      const mp3 = await synthesizeEdgeTtsMp3(text, candidate);
      if (mp3.length > 0) return { mp3, usedVoice: candidate };
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return { mp3: Buffer.alloc(0), usedVoice: voice };
}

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

mediaRouter.post("/tts", async (req, res) => {
  const rawText = typeof (req.body as any)?.text === "string" ? (req.body as any).text : "";
  const text = sanitizeTtsText(rawText);
  if (!text) {
    return res.status(400).json({ error: "Text is required" });
  }

  const voice = resolveNeuralVoice((req.body as any)?.voice, (req.body as any)?.lang);
  const hash = crypto.createHash("sha256").update(`${voice}::${text}`).digest("hex");
  const key = `tts-cache/${hash}.mp3`;

  if (isS3Configured()) {
    const exists = await headS3Object(key).catch(() => false);
    if (exists) {
      return res.json({ url: publicUrlForKey(key), key, voice, cached: true });
    }
  }

  const { mp3, usedVoice } = await synthesizeWithRetry(text, voice, (req.body as any)?.lang);
  if (!mp3.length) {
    return res.status(502).json({ error: "Edge TTS returned empty audio" });
  }

  const finalKey = usedVoice === voice
    ? key
    : `tts-cache/${crypto.createHash("sha256").update(`${usedVoice}::${text}`).digest("hex")}.mp3`;

  if (isS3Configured()) {
    const uploaded = await putS3Object(finalKey, mp3, "audio/mpeg");
    return res.json({ url: uploaded.url, key: uploaded.key, voice: usedVoice, cached: false });
  }

  return res.json({
    audioBase64: mp3.toString("base64"),
    mimeType: "audio/mpeg",
    voice: usedVoice,
    cached: false,
  });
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
