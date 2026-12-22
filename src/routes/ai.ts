// Thin proxy to Gemini so the browser never sees the API key.
import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole, AuthedRequest } from "../auth.js";
import { env } from "../env.js";
import { getUserAiKeys, markUserAiKeyLimited } from "../aiKeys.js";

export const aiRouter = Router();

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

const ChatBody = z.object({
  model: z.string().default(`google/${DEFAULT_GEMINI_MODEL}`),
  messages: z.array(z.object({
    role: z.string(),
    content: z.any(),
    tool_call_id: z.string().optional(),
    name: z.string().optional(),
    tool_calls: z.array(z.object({
      id: z.string().optional(),
      type: z.string().optional(),
      function: z.object({
        name: z.string().optional(),
        arguments: z.any().optional(),
      }).optional(),
    })).optional(),
  }).passthrough()),
  tools: z.any().optional(),
  tool_choice: z.any().optional(),
  temperature: z.number().optional(),
  max_tokens: z.number().int().positive().optional(),
  top_p: z.number().optional(),
  top_k: z.number().int().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  response_format: z.object({
    type: z.string().optional(),
    json_schema: z.object({
      schema: z.any().optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
});

function toGeminiModel(model: string): string {
  const normalized = model.replace(/^google\//, "").trim();
  if (!normalized || normalized === "gemini-2.5-flash") return DEFAULT_GEMINI_MODEL;
  return normalized;
}

function toGeminiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) return String((part as { text: unknown }).text ?? "");
      return JSON.stringify(part);
    }).join("\n");
  }
  return typeof content === "undefined" ? "" : JSON.stringify(content);
}

function toGeminiResponseFormat(responseFormat: unknown) {
  const type = (responseFormat as any)?.type;
  if (type === "json_object") return { responseMimeType: "application/json" };
  const schema = (responseFormat as any)?.json_schema?.schema;
  if (type === "json_schema" && schema && typeof schema === "object") {
    return {
      responseMimeType: "application/json",
      responseSchema: schema,
    };
  }
  return {};
}

function parseFunctionArgs(value: unknown) {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function toGeminiUserParts(content: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(content)) {
    const parts: Array<Record<string, unknown>> = [];
    for (const part of content) {
      if (typeof part === "string") {
        if (part) parts.push({ text: part });
      } else if (part && typeof part === "object") {
        const record = part as Record<string, any>;
        if (record.inlineData?.data && record.inlineData?.mimeType) {
          parts.push({ inlineData: { mimeType: String(record.inlineData.mimeType), data: String(record.inlineData.data) } });
        } else if (record.inline_data?.data && record.inline_data?.mime_type) {
          parts.push({ inlineData: { mimeType: String(record.inline_data.mime_type), data: String(record.inline_data.data) } });
        } else if ("text" in record) {
          parts.push({ text: String(record.text ?? "") });
        } else {
          parts.push({ text: JSON.stringify(record) });
        }
      }
    }
    return parts.length ? parts : [{ text: "" }];
  }
  return [{ text: toGeminiText(content) }];
}

function toGeminiContents(messages: Array<{ role: string; content?: unknown; tool_calls?: any[]; name?: string; tool_call_id?: string }>) {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => {
      if (message.role === "assistant") {
        const parts = [
          ...(message.content ? [{ text: toGeminiText(message.content) }] : []),
          ...((message.tool_calls || [])
            .filter((call: any) => call?.function?.name)
            .map((call: any) => ({
              functionCall: {
                name: call.function.name,
                args: parseFunctionArgs(call.function.arguments),
              },
            }))),
        ];
        return { role: "model", parts: parts.length ? parts : [{ text: "" }] };
      }
      if (message.role === "tool") {
        const label = [message.name, message.tool_call_id].filter(Boolean).join(":");
        return {
          role: "user",
          parts: [{ text: `${label ? `[tool ${label}] ` : ""}${toGeminiText(message.content)}` }],
        };
      }
      return {
        role: "user",
        parts: toGeminiUserParts(message.content),
      };
    });
}

function toGeminiTools(tools: unknown) {
  if (!Array.isArray(tools)) return undefined;
  const declarations = tools
    .filter((tool: any) => tool?.type === "function" && tool.function?.name)
    .map((tool: any) => ({
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    }));
  return declarations.length ? [{ functionDeclarations: declarations }] : undefined;
}

function toGeminiToolConfig(toolChoice: unknown) {
  const name = (toolChoice as any)?.function?.name;
  if (!name) return undefined;
  return {
    functionCallingConfig: {
      mode: "ANY",
      allowedFunctionNames: [name],
    },
  };
}

function isSchemaConstraintError(message: string) {
  return /schema produces a constraint|too many states|function.*declaration|response schema|parameters/i.test(message);
}

function isKeyOrQuotaError(status: number, message: string) {
  if (status === 429 || status === 401 || status === 403) return true;
  return /api key|quota|rate limit|permission denied|exceeded/i.test(message);
}

aiRouter.post("/chat", requireAuth, requireRole("admin", "super_admin"), async (req: AuthedRequest, res) => {
  const parsed = ChatBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const userKeys = await getUserAiKeys(req.user!.id);
  const apiKeys = [
    ...userKeys,
    ...(env.GOOGLE_AI_API_KEY ? [{ id: "env", provider: "google", keyPreview: "env", apiKey: env.GOOGLE_AI_API_KEY }] : []),
  ];
  if (!apiKeys.length) {
    return res.status(402).json({
      code: "AI_KEY_REQUIRED",
      error: "AI API key required. Add your Gemini API key to continue generation.",
    });
  }

  const systemText = parsed.data.messages
    .filter((message) => message.role === "system")
    .map((message) => toGeminiText(message.content))
    .filter(Boolean)
    .join("\n\n");
  const contents = toGeminiContents(parsed.data.messages);

  const model = toGeminiModel(parsed.data.model);
  const geminiTools = toGeminiTools(parsed.data.tools);
  const toolConfig = toGeminiToolConfig(parsed.data.tool_choice);
  const responseFormat = toGeminiResponseFormat(parsed.data.response_format);
  const stopSequences = typeof parsed.data.stop === "string"
    ? [parsed.data.stop]
    : parsed.data.stop;
  const requestBody = JSON.stringify({
    contents,
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    ...(geminiTools ? { tools: geminiTools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
    generationConfig: {
      ...(typeof parsed.data.temperature === "number" ? { temperature: parsed.data.temperature } : {}),
      ...(typeof parsed.data.max_tokens === "number" ? { maxOutputTokens: parsed.data.max_tokens } : {}),
      ...(typeof parsed.data.top_p === "number" ? { topP: parsed.data.top_p } : {}),
      ...(typeof parsed.data.top_k === "number" ? { topK: parsed.data.top_k } : {}),
      ...(Array.isArray(stopSequences) && stopSequences.length ? { stopSequences } : {}),
      ...responseFormat,
    },
  });

  let data: any = null;
  let lastKeyError = "";
  for (const apiKey of apiKeys) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.apiKey)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: requestBody,
    });
    data = await r.json().catch(() => null);
    if (r.ok) break;

    const message = data?.error?.message || data?.error || "Gemini request failed";
    if (isSchemaConstraintError(String(message))) {
      return res.status(400).json({
        code: "AI_REQUEST_INVALID",
        error: "AI request schema is too complex. Simplify the lesson output schema and try again.",
        detail: message,
      });
    }
    if (isKeyOrQuotaError(r.status, String(message))) {
      lastKeyError = String(message);
      if (apiKey.id !== "env") await markUserAiKeyLimited(apiKey.id, String(message));
      continue;
    }
    return res.status(r.status).json({
      code: "AI_REQUEST_FAILED",
      error: "Gemini request failed.",
      detail: message,
    });
  }

  if (!data?.candidates) {
    return res.status(429).json({
      code: "AI_KEY_LIMIT",
      error: "All saved Gemini API keys are limited or invalid. Add another API key to continue.",
      detail: lastKeyError || "No active Gemini API key succeeded.",
    });
  }

  const parts = data?.candidates?.[0]?.content?.parts || [];
  const functionCalls = parts
    .map((part: { functionCall?: { name?: string; args?: unknown } }) => part.functionCall)
    .filter((call: { name?: string; args?: unknown } | undefined) => call?.name);
  const content = parts
    ?.map((part: { text?: string }) => part.text ?? "")
    .join("") ?? "";

  res.json({
    id: data?.responseId ?? `gemini-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content,
        ...(functionCalls.length ? {
          tool_calls: functionCalls.map((call: { name?: string; args?: unknown }, index: number) => ({
            id: `call_${Date.now()}_${index}`,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.args || {}),
            },
          })),
        } : {}),
      },
      finish_reason: data?.candidates?.[0]?.finishReason?.toLowerCase?.() ?? "stop",
    }],
    usage: data?.usageMetadata ? {
      prompt_tokens: data.usageMetadata.promptTokenCount,
      completion_tokens: data.usageMetadata.candidatesTokenCount,
      total_tokens: data.usageMetadata.totalTokenCount,
    } : undefined,
  });
});

function toFetchableSourceUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Only http and https URLs are supported.");
  }
  const docsMatch = parsed.pathname.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (parsed.hostname.includes("docs.google.com") && docsMatch?.[1]) {
    return `https://docs.google.com/document/d/${docsMatch[1]}/export?format=txt`;
  }
  return parsed.toString();
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

aiRouter.post("/fetch-url", requireAuth, requireRole("admin", "super_admin"), async (req: AuthedRequest, res) => {
  const parsed = z.object({ url: z.string().trim().url() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Please provide a valid URL." });

  let targetUrl: string;
  try {
    targetUrl = toFetchableSourceUrl(parsed.data.url);
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || "Invalid URL" });
  }

  let lastError = "Failed to fetch URL";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(targetUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; CourseCreator/1.0)" },
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      if (!response.ok) {
        lastError = `Remote server returned HTTP ${response.status}`;
        continue;
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("application/pdf") || targetUrl.toLowerCase().split("?")[0].endsWith(".pdf")) {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length) return res.status(422).json({ error: "Fetched PDF is empty." });
        return res.json({
          ok: true,
          contentType: "application/pdf",
          base64: buffer.toString("base64"),
          attempts: attempt,
        });
      }

      const rawText = await response.text();
      const text = contentType.includes("text/html") ? htmlToPlainText(rawText) : rawText.trim();
      if (!text) return res.status(422).json({ error: "Fetched document had no readable text." });
      return res.json({
        ok: true,
        contentType: "text/plain",
        text,
        attempts: attempt,
      });
    } catch (err: any) {
      lastError = err?.message || "Network error while fetching URL";
    }
  }

  return res.status(502).json({ error: `Could not read from URL after 3 attempts: ${lastError}` });
});
