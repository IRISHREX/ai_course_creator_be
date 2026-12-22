import crypto from "node:crypto";
import { env } from "../env.js";

function hmac(key: crypto.BinaryLike, data: string) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data: Buffer | string) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function isS3Configured() {
  return Boolean(env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY && env.S3_SECRET_KEY);
}

function assertS3Configured() {
  if (!isS3Configured()) {
    throw new Error("S3 object storage is not configured on the server");
  }
}

function encodeS3Key(key: string) {
  return key
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function signRequest(
  method: string,
  path: string,
  query = "",
  body: Buffer = Buffer.alloc(0),
  contentType = "",
) {
  assertS3Configured();
  const url = new URL(`${env.S3_ENDPOINT}${path}${query ? `?${query}` : ""}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);

  const headers: Record<string, string> = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (contentType) headers["content-type"] = contentType;

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [
    method,
    url.pathname,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${env.S3_REGION}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${env.S3_SECRET_KEY}`, dateStamp);
  const kRegion = hmac(kDate, env.S3_REGION);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${env.S3_ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: url.toString(), headers };
}

export function publicUrlForKey(key: string) {
  assertS3Configured();
  return `${env.S3_ENDPOINT}/${env.S3_BUCKET}/${encodeS3Key(key)}`;
}

export async function putS3Object(key: string, body: Buffer, contentType: string) {
  const cleanKey = key.replace(/^\/+/, "");
  const req = signRequest("PUT", `/${env.S3_BUCKET}/${encodeS3Key(cleanKey)}`, "", body, contentType);
  const res = await fetch(req.url, { method: "PUT", headers: req.headers, body: new Uint8Array(body) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`S3 upload failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return { key: cleanKey, url: publicUrlForKey(cleanKey) };
}

export interface S3ObjectItem {
  key: string;
  name: string;
  url: string;
  size: number;
  lastModified: string;
}

function decodeXml(value: string) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export async function listS3Objects(prefix: string): Promise<S3ObjectItem[]> {
  if (!isS3Configured()) return [];
  const cleanPrefix = prefix.replace(/^\/+/, "");
  const query = `list-type=2&prefix=${encodeURIComponent(cleanPrefix)}`;
  const req = signRequest("GET", `/${env.S3_BUCKET}`, query);
  const res = await fetch(req.url, { headers: req.headers });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`S3 list failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const xml = await res.text();
  const items: S3ObjectItem[] = [];
  const blocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) || [];
  for (const block of blocks) {
    const keyMatch = block.match(/<Key>([\s\S]*?)<\/Key>/);
    if (!keyMatch) continue;
    const key = decodeXml(keyMatch[1]);
    if (!key || key.endsWith("/")) continue;
    const sizeMatch = block.match(/<Size>(\d+)<\/Size>/);
    const modMatch = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/);
    const rawName = key.split("/").pop() || key;
    const name = rawName.replace(/^\d+-/, "");
    items.push({
      key,
      name,
      url: publicUrlForKey(key),
      size: sizeMatch ? Number(sizeMatch[1]) : 0,
      lastModified: modMatch ? modMatch[1] : "",
    });
  }
  items.sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
  return items;
}

export async function headS3Object(key: string): Promise<boolean> {
  if (!isS3Configured()) return false;
  const cleanKey = key.replace(/^\/+/, "");
  const req = signRequest("HEAD", `/${env.S3_BUCKET}/${encodeS3Key(cleanKey)}`);
  const res = await fetch(req.url, { method: "HEAD", headers: req.headers });
  return res.ok;
}

export async function deleteS3Object(key: string) {
  const cleanKey = key.replace(/^\/+/, "");
  const req = signRequest("DELETE", `/${env.S3_BUCKET}/${encodeS3Key(cleanKey)}`);
  const res = await fetch(req.url, { method: "DELETE", headers: req.headers });
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    const text = await res.text().catch(() => "");
    throw new Error(`S3 delete failed (${res.status}): ${text.slice(0, 200)}`);
  }
}
