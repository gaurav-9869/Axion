import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";

const BLOCKED_KEY_SHA256 = "84553eb56d6448e74964a6affcefdb05418eade1506abcd07672565e7c8b0513";
const BLOCKED_PREFIX_SHA256 = "eb28fffba1423a794c38a6ddd1f8b2e7c61ea58329d8dd4ef94a93692255cc2e";
const MAX_PROMPT_LENGTH = 500000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;

const PRIMARY_GEMINI_MODEL = "gemini-4-hydrogen";
const FALLBACK_GEMINI_MODEL = "gemini-3.5-flash-lite";

const SPACED_REPETITION_POLICY_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    stages: {
      type: Type.ARRAY,
      items: { type: Type.INTEGER },
      description: "Strictly increasing array of positive integer interval days (any optimal count from 4 up to 30+ stages, e.g. 6, 12, or 20 stages) scaled mathematically to daysUntilExam and student retention."
    },
    highRetentionMultiplier: {
      type: Type.NUMBER,
      description: "Multiplier between 1.05 and 2.0 applied to the next stage interval when retention >= masteryRetentionThreshold."
    },
    masteryRetentionThreshold: {
      type: Type.NUMBER,
      description: "Retention score threshold (out of 10, typically 8.5 to 9.5) at or above which mastery skip and highRetentionMultiplier trigger."
    },
    advanceRetentionThreshold: {
      type: Type.NUMBER,
      description: "Retention score threshold (out of 10, typically 7.0 to 8.0) at or above which a topic advances +1 stage."
    },
    holdRetentionThreshold: {
      type: Type.NUMBER,
      description: "Retention score threshold (out of 10, typically 5.5 to 6.5) at or above which a topic holds its current stage; scores below this drop stages."
    },
    fragileRetentionThreshold: {
      type: Type.NUMBER,
      description: "Retention score threshold (out of 10, typically 3.0 to 4.5) at or below which recall is treated as fragile and resets directly to lowRetentionResetStage."
    },
    masteryStageSkip: {
      type: Type.INTEGER,
      description: "Number of stages to advance on mastery recall (1, 2, or 3)."
    },
    weakRetentionDropStages: {
      type: Type.INTEGER,
      description: "Number of stages to step backward (1, 2, or 3) on weak recall between fragileRetentionThreshold and holdRetentionThreshold."
    },
    lowRetentionResetStage: {
      type: Type.INTEGER,
      description: "0-indexed stage (0 = Stage 1, 1 = Stage 2, etc.) to reset to on fragile recall."
    },
    preExamCompressionDays: {
      type: Type.INTEGER,
      description: "Number of days before targetExamDate (strictly < daysUntilExam) when final-stretch interval compression activates."
    },
    preExamMaxInterval: {
      type: Type.INTEGER,
      description: "Maximum review interval in days allowed during the pre-exam final stretch so every chapter gets reviewed before exam day."
    },
    rationale: {
      type: Type.STRING,
      description: "Clear 2-4 sentence explanation of how the stage count, interval progression, thresholds, multipliers, and final-stretch compression were calculated from the student's exam horizon and study data."
    }
  },
  required: [
    "stages",
    "highRetentionMultiplier",
    "masteryRetentionThreshold",
    "advanceRetentionThreshold",
    "holdRetentionThreshold",
    "fragileRetentionThreshold",
    "masteryStageSkip",
    "weakRetentionDropStages",
    "lowRetentionResetStage",
    "preExamCompressionDays",
    "preExamMaxInterval",
    "rationale"
  ]
};

function shouldFallbackModel(error: any): boolean {
  const status = Number(error?.status || error?.code || error?.response?.status || 0);
  const name = String(error?.name || "").toLowerCase();
  const msg = String(error?.message || error || "").toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    msg.includes("api_key_invalid") ||
    msg.includes("api key not valid") ||
    msg.includes("permission_denied") ||
    msg.includes("permission denied")
  ) {
    return false;
  }
  return (
    name === "aborterror" ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status >= 500 ||
    msg.includes("404") ||
    msg.includes("not_found") ||
    msg.includes("not found") ||
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    msg.includes("abort") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("etimedout") ||
    msg.includes("econnreset") ||
    msg.includes("fetch failed")
  );
}

function classifyGeminiError(error: any): { status: number; message: string; code: string } {
  const rawStatus = Number(error?.status || error?.code || error?.response?.status || 0);
  const name = String(error?.name || "").toLowerCase();
  const msg = String(error?.message || error || "");
  const lower = msg.toLowerCase();

  if (
    rawStatus === 401 ||
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("invalid api key")
  ) {
    return {
      status: 401,
      code: "AUTH_ERROR",
      message: "Invalid Gemini API key. Check your key in Settings > Gemini API or Settings > Secrets."
    };
  }

  if (rawStatus === 403 || lower.includes("permission_denied") || lower.includes("permission denied")) {
    return {
      status: 403,
      code: "AUTH_ERROR",
      message: "Gemini API access denied (403). Verify that your API key is active and enabled for the Gemini API."
    };
  }

  if (
    rawStatus === 429 ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit")
  ) {
    return {
      status: 429,
      code: "QUOTA_EXCEEDED",
      message: "Gemini API quota limit reached on both gemini-4-hydrogen and gemini-3.5-flash-lite. Please try again shortly or check your quota."
    };
  }

  if (rawStatus === 404 || lower.includes("not_found") || lower.includes("not found")) {
    return {
      status: 404,
      code: "MODEL_NOT_FOUND",
      message: "Requested Gemini model is unavailable for this key (404)."
    };
  }

  if (
    rawStatus === 408 ||
    rawStatus === 504 ||
    name === "aborterror" ||
    lower.includes("abort") ||
    lower.includes("timeout") ||
    lower.includes("timed out")
  ) {
    return {
      status: 504,
      code: "TIMEOUT",
      message: "Gemini took too long to respond on both models. Please try again."
    };
  }

  return {
    status: 500,
    code: "UPSTREAM_ERROR",
    message: "Unable to reach Gemini right now. Please check your connection and try again."
  };
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.set("trust proxy", 1);
  app.use(express.json({ limit: "1mb" }));

  // Baseline security headers for server-served responses
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  // Dedicated PWA asset routes (ensures sw.js and manifest never return text/html in dev or prod)
  app.get("/sw.js", (req, res, next) => {
    const swPath = path.join(process.cwd(), "dist", "sw.js");
    if (fs.existsSync(swPath)) {
      res.setHeader("Content-Type", "application/javascript");
      return res.sendFile(swPath);
    }
    res.setHeader("Content-Type", "application/javascript");
    res.send(`
      self.addEventListener('install', (e) => self.skipWaiting());
      self.addEventListener('activate', (e) => self.clients.claim());
      self.addEventListener('fetch', (e) => {});
    `);
  });

  app.get("/manifest.webmanifest", (req, res, next) => {
    const manifestPath = path.join(process.cwd(), "dist", "manifest.webmanifest");
    if (fs.existsSync(manifestPath)) {
      res.setHeader("Content-Type", "application/manifest+json");
      return res.sendFile(manifestPath);
    }
    next();
  });

  app.get("/workbox-:hash.js", (req, res, next) => {
    const filePath = path.join(process.cwd(), "dist", req.path);
    if (fs.existsSync(filePath)) {
      res.setHeader("Content-Type", "application/javascript");
      return res.sendFile(filePath);
    }
    next();
  });

  // Lightweight sliding-window per-IP rate limiter for /api/gemini/*
  const ipHits = new Map<string, number[]>();
  const geminiRateLimit: express.RequestHandler = (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const recent = (ipHits.get(ip) || []).filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
      return res.status(429).json({
        code: "RATE_LIMITED",
        error: "Too many requests. Please wait a moment and try again."
      });
    }
    recent.push(now);
    ipHits.set(ip, recent);
    if (ipHits.size > 1000) {
      for (const [k, v] of ipHits.entries()) {
        if (v.every(ts => now - ts >= RATE_LIMIT_WINDOW_MS)) ipHits.delete(k);
      }
    }
    next();
  };

  function sha256Hex(val: string): string {
    return crypto.createHash("sha256").update(val).digest("hex");
  }

  function isValidKey(k: string | undefined | null): boolean {
    if (!k || typeof k !== "string") return false;
    const clean = k.replace(/^["']|["']$/g, "").trim();
    if (!clean || clean === "dummy" || clean.length <= 10 || clean.length > 256) {
      return false;
    }
    if (sha256Hex(clean) === BLOCKED_KEY_SHA256) {
      return false;
    }
    if (clean.length >= 17 && sha256Hex(clean.slice(0, 17)) === BLOCKED_PREFIX_SHA256) {
      return false;
    }
    return true;
  }

  let cachedDiskKey: string | null = null;
  function readDiskFallbackKey(): string {
    if (cachedDiskKey !== null) return cachedDiskKey;
    try {
      if (fs.existsSync("/app/.dev.env.json")) {
        const devEnv = JSON.parse(fs.readFileSync("/app/.dev.env.json", "utf8"));
        const cand = devEnv.GEMINI_API_KEY || devEnv.GOOGLE_API_KEY || devEnv.API_KEY;
        if (isValidKey(cand)) {
          cachedDiskKey = String(cand).trim();
          return cachedDiskKey;
        }
      }
    } catch {}
    try {
      const localEnvPath = path.join(process.cwd(), ".env");
      if (fs.existsSync(localEnvPath)) {
        const envContent = fs.readFileSync(localEnvPath, "utf8");
        const match = envContent.match(/GEMINI_API_KEY=(.+)/);
        if (match && isValidKey(match[1])) {
          cachedDiskKey = match[1].replace(/^["']|["']$/g, "").trim();
          return cachedDiskKey;
        }
      }
    } catch {}

    const envKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.API_KEY || "";
    cachedDiskKey = isValidKey(envKey) ? envKey.replace(/^["']|["']$/g, "").trim() : "";
    return cachedDiskKey;
  }

  function getResolvedApiKey(req: express.Request): string {
    const headerKey = req.headers["x-gemini-api-key"] as string | undefined;
    if (isValidKey(headerKey)) {
      return headerKey!.replace(/^["']|["']$/g, "").trim();
    }
    return readDiskFallbackKey();
  }

  const aiClientCache = new Map<string, GoogleGenAI>();
  function createAiClient(apiKey: string) {
    const cached = aiClientCache.get(apiKey);
    if (cached) return cached;
    const client = new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions: {
        timeout: 22000,
        headers: {
          "User-Agent": "aistudio-build"
        }
      }
    });
    if (aiClientCache.size >= 24) {
      const oldestKey = aiClientCache.keys().next().value;
      if (oldestKey) aiClientCache.delete(oldestKey);
    }
    aiClientCache.set(apiKey, client);
    return client;
  }

  function validatePrompt(prompt: unknown): string | null {
    if (typeof prompt !== "string") return null;
    const trimmed = prompt.trim();
    if (!trimmed || trimmed.length > MAX_PROMPT_LENGTH) return null;
    return trimmed;
  }

  async function generateSingleWithTimeout(
    ai: GoogleGenAI,
    model: string,
    contents: string,
    config: Record<string, any> | undefined,
    timeoutMs: number
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: {
          ...(config || {}),
          abortSignal: controller.signal
        }
      });
      return response.text || "";
    } finally {
      clearTimeout(timer);
    }
  }

  async function generateWithFallback(
    ai: GoogleGenAI,
    contents: string,
    config?: Record<string, any>,
    thinkingLevel: ThinkingLevel = ThinkingLevel.LOW
  ): Promise<{ text: string; model: string }> {
    const primaryConfig = {
      ...(config || {}),
      thinkingConfig: { thinkingLevel }
    };
    try {
      const text = await generateSingleWithTimeout(
        ai,
        PRIMARY_GEMINI_MODEL,
        contents,
        primaryConfig,
        22000
      );
      return { text, model: PRIMARY_GEMINI_MODEL };
    } catch (primaryErr: any) {
      if (!shouldFallbackModel(primaryErr)) {
        throw primaryErr;
      }
      const fallbackText = await generateSingleWithTimeout(
        ai,
        FALLBACK_GEMINI_MODEL,
        contents,
        config,
        22000
      );
      return { text: fallbackText, model: FALLBACK_GEMINI_MODEL };
    }
  }

  app.post("/api/gemini/verify", geminiRateLimit, async (req, res) => {
    try {
      const apiKey = getResolvedApiKey(req);
      if (!apiKey) {
        return res.status(401).json({
          valid: false,
          code: "MISSING_KEY",
          error: "Missing Gemini API key. Sign in and save your key in Settings > Gemini API."
        });
      }

      const ai = createAiClient(apiKey);
      const result = await generateWithFallback(ai, "ping");
      res.json({ valid: true, model: result.model });
    } catch (error: any) {
      const classified = classifyGeminiError(error);
      res.status(classified.status).json({
        valid: false,
        code: classified.code,
        error: classified.message
      });
    }
  });

  app.post("/api/gemini/generate", geminiRateLimit, async (req, res) => {
    try {
      const apiKey = getResolvedApiKey(req);
      if (!apiKey) {
        return res.status(401).json({
          code: "MISSING_KEY",
          error: "Missing Gemini API key. Open Settings > Gemini API to save your key."
        });
      }

      const prompt = validatePrompt(req.body?.prompt);
      if (!prompt) {
        return res.status(400).json({ code: "INVALID_PROMPT", error: "Invalid or oversized prompt." });
      }

      const schemaType = req.body?.schemaType;
      const requestedThinking =
        req.body?.thinkingLevel === "MEDIUM" ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW;
      let config: Record<string, any> | undefined;
      if (schemaType === "spaced_repetition_policy") {
        config = {
          responseMimeType: "application/json",
          responseSchema: SPACED_REPETITION_POLICY_SCHEMA
        };
      }

      const ai = createAiClient(apiKey);
      const result = await generateWithFallback(ai, prompt, config, requestedThinking);
      res.json({ text: result.text, model: result.model });
    } catch (error: any) {
      const classified = classifyGeminiError(error);
      res.status(classified.status).json({
        code: classified.code,
        error: classified.message
      });
    }
  });

  // Server-side streaming endpoint via Server-Sent Events (SSE)
  app.post("/api/gemini/stream", geminiRateLimit, async (req, res) => {
    let clientClosed = false;
    req.on("close", () => {
      clientClosed = true;
    });

    try {
      const apiKey = getResolvedApiKey(req);
      if (!apiKey) {
        return res.status(401).json({
          code: "MISSING_KEY",
          error: "Missing Gemini API key. Open Settings > Gemini API to save your key."
        });
      }

      const prompt = validatePrompt(req.body?.prompt);
      if (!prompt) {
        return res.status(400).json({ code: "INVALID_PROMPT", error: "Invalid or oversized prompt." });
      }

      const fastMode = Boolean(req.body?.fastMode);
      const systemInstruction =
        typeof req.body?.systemInstruction === "string" && req.body.systemInstruction.trim().length > 0
          ? req.body.systemInstruction.trim().slice(0, 12000)
          : undefined;

      const ai = createAiClient(apiKey);

      const startStreamingResponse = () => {
        if (!res.headersSent) {
          res.setHeader("Content-Type", "text/event-stream");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Connection", "keep-alive");
          res.setHeader("X-Accel-Buffering", "no");
          res.flushHeaders?.();
        }
      };

      const streamPrimaryModel = fastMode ? FALLBACK_GEMINI_MODEL : "gemini-helium";
      const streamSecondaryModel = fastMode ? "gemini-helium" : FALLBACK_GEMINI_MODEL;

      try {
        const fastStream = await ai.interactions.create({
          model: streamPrimaryModel,
          input: prompt,
          ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
          generation_config: { thinking_level: "minimal" },
          stream: true,
          store: false
        });

        startStreamingResponse();

        for await (const event of fastStream as AsyncIterable<any>) {
          if (clientClosed) break;
          if (event?.event_type === "step.delta" && event?.delta?.type === "text" && event?.delta?.text) {
            res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
          }
        }

        if (!clientClosed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
        return;
      } catch (fastErr: any) {
        if (res.headersSent || !shouldFallbackModel(fastErr)) {
          throw fastErr;
        }

        let responseStream;
        try {
          responseStream = await ai.models.generateContentStream({
            model: streamSecondaryModel,
            contents: prompt,
            config: {
              ...(systemInstruction ? { systemInstruction } : {}),
              thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL }
            }
          });
        } catch (fallbackErr: any) {
          if (!shouldFallbackModel(fallbackErr)) {
            throw fallbackErr;
          }
          responseStream = await ai.models.generateContentStream({
            model: PRIMARY_GEMINI_MODEL,
            contents: prompt,
            config: {
              ...(systemInstruction ? { systemInstruction } : {}),
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }
            }
          });
        }

        startStreamingResponse();

        for await (const chunk of responseStream) {
          if (clientClosed) break;
          if (chunk.text) {
            res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
          }
        }

        if (!clientClosed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }
    } catch (error: any) {
      const classified = classifyGeminiError(error);
      if (!res.headersSent) {
        res.status(classified.status).json({ code: classified.code, error: classified.message });
      } else if (!clientClosed) {
        res.write(`data: ${JSON.stringify({ error: classified.message })}\n\n`);
        res.end();
      }
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
