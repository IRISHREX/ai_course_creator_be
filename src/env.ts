import "dotenv/config";

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function int(name: string, fallback: number) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function csv(name: string): string[] {
  return (process.env[name] || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
}

function databaseUrl(): string {
  const value = req("DATABASE_URL");

  try {
    const url = new URL(value);
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);

    if (url.protocol !== "mongodb:" && url.protocol !== "mongodb+srv:") {
      throw new Error("DATABASE_URL must use a MongoDB connection URL, for example mongodb://127.0.0.1:27017/ai_course_creator.");
    }

    if (url.protocol === "mongodb:" && username === "user" && password === "pass") {
      throw new Error(
        "DATABASE_URL still uses example MongoDB credentials. Update backend/.env with a real MongoDB user/password, then restart the API."
      );
    }
  } catch (err) {
    if (err instanceof Error && (err.message.startsWith("DATABASE_URL still uses") || err.message.startsWith("DATABASE_URL must use"))) {
      throw err;
    }
    throw new Error("DATABASE_URL must be a valid MongoDB connection URL.");
  }

  // Some networks allow normal DNS but reject SRV-record queries used by
  // mongodb+srv URLs. Set MONGODB_DIRECT_HOSTS locally to use Atlas's three
  // replica-set hosts without duplicating credentials in another variable.
  const directHosts = process.env.MONGODB_DIRECT_HOSTS?.trim();
  if (directHosts && value.startsWith("mongodb+srv://")) {
    const source = new URL(value);
    const directOptions = new URLSearchParams(source.search);
    for (const [key, optionValue] of new URLSearchParams(process.env.MONGODB_DIRECT_OPTIONS || "")) {
      directOptions.set(key, optionValue);
    }

    const credentials = source.username
      ? `${encodeURIComponent(decodeURIComponent(source.username))}:${encodeURIComponent(decodeURIComponent(source.password))}@`
      : "";
    const database = source.pathname === "/" ? "" : source.pathname;
    return `mongodb://${credentials}${directHosts}${database}?${directOptions.toString()}`;
  }

  return value;
}

export const env = {
  DATABASE_URL: databaseUrl(),
  JWT_SECRET: req("JWT_SECRET"),
  AI_KEY_ENCRYPTION_SECRET: process.env.AI_KEY_ENCRYPTION_SECRET || req("JWT_SECRET"),
  AI_KEY_LEGACY_SECRETS: csv("AI_KEY_LEGACY_SECRETS"),
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || "7d",
  NODE_ENV: process.env.NODE_ENV || "development",
  PORT: int("PORT", 8080),
  JSON_BODY_LIMIT: process.env.JSON_BODY_LIMIT || "10mb",
  CORS_ORIGIN: (process.env.CORS_ORIGIN || "*").split(",").map(s => s.trim()),
  LOVABLE_API_KEY: process.env.LOVABLE_API_KEY || "",
  GOOGLE_AI_API_KEY: process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY || "",
  SUPER_ADMIN_EMAILS: (process.env.SUPER_ADMIN_EMAILS || "")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean),
  APP_URL: (process.env.APP_URL || "http://localhost:8080").replace(/\/$/, ""),
  API_URL: (process.env.API_URL || "http://127.0.0.1:5000").replace(/\/$/, ""),
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || "",
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || "",
  FACEBOOK_APP_ID: process.env.FACEBOOK_APP_ID || "",
  FACEBOOK_APP_SECRET: process.env.FACEBOOK_APP_SECRET || "",
  GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID || "",
  GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET || "",
  S3_ENDPOINT: (process.env.S3_ENDPOINT || "").replace(/\/$/, ""),
  S3_BUCKET: process.env.S3_BUCKET || "",
  S3_REGION: process.env.S3_REGION || "us-east-1",
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY || "",
  S3_SECRET_KEY: process.env.S3_SECRET_KEY || "",
};
