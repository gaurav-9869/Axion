import { auth, db, doc, getDoc, setDoc, deleteDoc } from '../firebase';

/**
 * Centralized Gemini generation utility.
 * - Never persists API keys in localStorage or embeds keys in client bundles.
 * - Loads the user's personal key into memory ONLY after Firebase Auth succeeds from
 *   the owner-restricted Firestore document `users/{uid}/secrets/config`.
 * - Calls server-side `/api/gemini/*` first, and gracefully falls back to the v1beta
 *   `generateContent` endpoint on static hosts (e.g. GitHub Pages) using the in-memory key.
 * - Uses `gemini-4-hydrogen` with automatic fallback to `gemini-3.5-flash-lite` on quota/404 errors.
 */

export const PRIMARY_GEMINI_MODEL = 'gemini-4-hydrogen';
export const FALLBACK_GEMINI_MODEL = 'gemini-3.5-flash-lite';

let inMemorySessionKey = '';
let inMemoryKeyLoadedForUid: string | null = null;

// Purge any legacy locally-stored API keys so keys are never persisted in localStorage
try {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem('axion_gemini_api_key');
    localStorage.removeItem('gemini_api_key');
  }
} catch {}

export function setSessionGeminiKey(key: string): void {
  inMemorySessionKey = key.trim();
}

export function getSessionGeminiKey(): string {
  return inMemorySessionKey;
}

export function clearInMemoryGeminiKey(): void {
  inMemorySessionKey = '';
  inMemoryKeyLoadedForUid = null;
}

/**
 * Fetches the authenticated user's Gemini API key into memory from `users/{uid}/secrets/config`.
 * Never writes the key to localStorage.
 */
export async function loadGeminiKeyFromFirestore(uidOverride?: string): Promise<string> {
  const uid = uidOverride || auth.currentUser?.uid;
  if (!uid) {
    clearInMemoryGeminiKey();
    return '';
  }

  try {
    const ref = doc(db, 'users', uid, 'secrets', 'config');
    const snap = await getDoc(ref);
    inMemoryKeyLoadedForUid = uid;
    if (snap.exists()) {
      const data = snap.data() as { apiKey?: unknown };
      const key = typeof data?.apiKey === 'string' ? data.apiKey.trim() : '';
      inMemorySessionKey = key;
      return key;
    }
    inMemorySessionKey = '';
    return '';
  } catch (err) {
    console.warn('Unable to read protected Gemini config from Firestore:', err);
    return inMemorySessionKey;
  }
}

/**
 * Saves the Gemini API key directly to the user-restricted Firestore path `users/{uid}/secrets/config`
 * and updates the in-memory key immediately.
 */
export async function saveGeminiKeyToFirestore(rawKey: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Sign in with Google first to save your API key securely.');
  }

  const clean = rawKey.trim();
  const ref = doc(db, 'users', uid, 'secrets', 'config');

  if (!clean) {
    await deleteDoc(ref);
    inMemorySessionKey = '';
    inMemoryKeyLoadedForUid = uid;
    return;
  }

  if (clean.length > 256) {
    throw new Error('API key format is invalid.');
  }

  await setDoc(ref, { apiKey: clean, updatedAt: Date.now() }, { merge: true });
  inMemorySessionKey = clean;
  inMemoryKeyLoadedForUid = uid;
}

/**
 * Removes the stored API key from `users/{uid}/secrets/config` and wipes memory.
 */
export async function clearGeminiKeyInFirestore(): Promise<void> {
  const uid = auth.currentUser?.uid;
  inMemorySessionKey = '';
  if (!uid) return;
  const ref = doc(db, 'users', uid, 'secrets', 'config');
  await deleteDoc(ref);
}

const SPACED_REPETITION_V1BETA_SCHEMA = {
  type: 'OBJECT',
  properties: {
    stages: {
      type: 'ARRAY',
      items: { type: 'INTEGER' },
      description: 'Strictly increasing array of positive integer interval days (any optimal count from 4 up to 30+ stages) scaled to daysUntilExam and student retention.'
    },
    highRetentionMultiplier: {
      type: 'NUMBER',
      description: 'Multiplier between 1.05 and 2.0 applied when retention >= masteryRetentionThreshold.'
    },
    masteryRetentionThreshold: {
      type: 'NUMBER',
      description: 'Score out of 10 (8.5 to 9.5) triggering mastery skip and highRetentionMultiplier.'
    },
    advanceRetentionThreshold: {
      type: 'NUMBER',
      description: 'Score out of 10 (7.0 to 8.0) triggering +1 stage advancement.'
    },
    holdRetentionThreshold: {
      type: 'NUMBER',
      description: 'Score out of 10 (5.5 to 6.5) holding current stage; scores below drop stages.'
    },
    fragileRetentionThreshold: {
      type: 'NUMBER',
      description: 'Score out of 10 (3.0 to 4.5) at or below which recall resets to lowRetentionResetStage.'
    },
    masteryStageSkip: {
      type: 'INTEGER',
      description: 'Stages advanced on mastery recall (1, 2, or 3).'
    },
    weakRetentionDropStages: {
      type: 'INTEGER',
      description: 'Stages dropped on weak recall between fragile and hold thresholds (1, 2, or 3).'
    },
    lowRetentionResetStage: {
      type: 'INTEGER',
      description: '0-indexed stage to reset to on fragile recall.'
    },
    preExamCompressionDays: {
      type: 'INTEGER',
      description: 'Days before targetExamDate (strictly < daysUntilExam) when final-stretch compression starts.'
    },
    preExamMaxInterval: {
      type: 'INTEGER',
      description: 'Maximum interval days allowed during pre-exam compression.'
    },
    rationale: {
      type: 'STRING',
      description: 'Clear 2-4 sentence explanation of how the stage count, intervals, thresholds, and compression were derived.'
    }
  },
  required: [
    'stages',
    'highRetentionMultiplier',
    'masteryRetentionThreshold',
    'advanceRetentionThreshold',
    'holdRetentionThreshold',
    'fragileRetentionThreshold',
    'masteryStageSkip',
    'weakRetentionDropStages',
    'lowRetentionResetStage',
    'preExamCompressionDays',
    'preExamMaxInterval',
    'rationale'
  ]
};

function formatReadableGeminiError(status: number, rawMessage?: string): string {
  const lower = (rawMessage || '').toLowerCase();

  if (status === 401 || lower.includes('api_key_invalid') || lower.includes('api key not valid')) {
    return 'Authentication error: your Gemini API key is invalid. Please update it in Settings > Gemini API.';
  }
  if (status === 403 || lower.includes('permission_denied') || lower.includes('permission denied')) {
    return 'Access denied (403): your Gemini API key lacks permission for this endpoint.';
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota') || lower.includes('rate limit')) {
    return 'Quota limit reached on both gemini-4-hydrogen and gemini-3.5-flash-lite. Please wait a minute or check your Gemini quota.';
  }
  if (status === 404 || lower.includes('not_found') || lower.includes('not found')) {
    return 'Model unavailable (404): neither gemini-4-hydrogen nor gemini-3.5-flash-lite could be reached.';
  }
  if (status === 408 || status === 504 || lower.includes('timed out') || lower.includes('timeout')) {
    return 'Gemini took too long to respond on both models. Please check your connection and try again.';
  }
  if (rawMessage && rawMessage.trim().length > 0 && rawMessage.length < 240) {
    return rawMessage.trim();
  }
  return 'Request to Gemini failed. Please check your network connection and API key.';
}

async function callDirectV1BetaGenerate(
  prompt: string,
  apiKey: string,
  schemaType: 'spaced_repetition_policy' | undefined,
  thinkingLevel: 'LOW' | 'MEDIUM',
  outerSignal: AbortSignal
): Promise<string> {
  const modelsToTry = [PRIMARY_GEMINI_MODEL, FALLBACK_GEMINI_MODEL];
  let lastStatus = 500;
  let lastMessage = '';

  for (let i = 0; i < modelsToTry.length; i++) {
    if (outerSignal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const model = modelsToTry[i];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    const generationConfig: Record<string, any> = {};
    if (model === PRIMARY_GEMINI_MODEL) {
      generationConfig.thinkingConfig = { thinkingLevel };
    }
    if (schemaType === 'spaced_repetition_policy') {
      generationConfig.responseMimeType = 'application/json';
      generationConfig.responseSchema = SPACED_REPETITION_V1BETA_SCHEMA;
    }

    const body: Record<string, any> = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {})
    };

    const perModelController = new AbortController();
    let perModelTimedOut = false;
    const onOuterAbort = () => perModelController.abort();
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    const perModelTimer = setTimeout(() => {
      perModelTimedOut = true;
      perModelController.abort();
    }, i === 0 ? 22000 : 25000);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(body),
        signal: perModelController.signal
      });

      if (res.ok) {
        const data = await res.json();
        const parts = data?.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
          return parts.map((p: any) => p?.text || '').join('');
        }
        return '';
      }

      lastStatus = res.status;
      try {
        const errJson = await res.json();
        lastMessage = errJson?.error?.message || '';
      } catch {
        lastMessage = res.statusText || '';
      }

      const lowerMsg = lastMessage.toLowerCase();
      const isAuthFailure =
        res.status === 401 ||
        res.status === 403 ||
        lowerMsg.includes('api_key_invalid') ||
        lowerMsg.includes('api key not valid');

      const canFallback =
        i === 0 &&
        !isAuthFailure &&
        (res.status === 404 ||
          res.status === 408 ||
          res.status === 429 ||
          res.status >= 500 ||
          lowerMsg.includes('quota') ||
          lowerMsg.includes('not found') ||
          lowerMsg.includes('thinking'));

      if (!canFallback) {
        throw new Error(formatReadableGeminiError(lastStatus, lastMessage));
      }
    } catch (err: any) {
      if (outerSignal.aborted) {
        throw err;
      }
      if (i === 0 && (perModelTimedOut || err?.name === 'AbortError' || err instanceof TypeError)) {
        lastStatus = 504;
        lastMessage = 'Primary model timed out before fallback.';
        continue;
      }
      if (perModelTimedOut) {
        throw new Error(formatReadableGeminiError(504, 'Connection timed out while waiting for Gemini.'));
      }
      throw err;
    } finally {
      clearTimeout(perModelTimer);
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }

  throw new Error(formatReadableGeminiError(lastStatus, lastMessage));
}

export interface GenerateOptions {
  schemaType?: 'spaced_repetition_policy';
  thinkingLevel?: 'LOW' | 'MEDIUM';
}

export async function generateWithGemini(
  prompt: string,
  options: GenerateOptions = {}
): Promise<string> {
  const thinkingLevel = options.thinkingLevel || 'LOW';
  // Ensure Firestore-backed key is loaded into memory if user is signed in and not yet hydrated
  const activeUid = auth.currentUser?.uid || null;
  if (activeUid && !inMemorySessionKey && inMemoryKeyLoadedForUid !== activeUid) {
    await loadGeminiKeyFromFirestore(activeUid);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 55000);

  const isKnownStaticHost =
    typeof window !== 'undefined' && window.location.hostname.endsWith('.github.io');

  try {
    if (!isKnownStaticHost) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json'
      };
      if (inMemorySessionKey) {
        headers['x-gemini-api-key'] = inMemorySessionKey;
      }

      let proxyResponse: Response | null = null;
      try {
        proxyResponse = await fetch('/api/gemini/generate', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            prompt,
            thinkingLevel,
            ...(options.schemaType ? { schemaType: options.schemaType } : {})
          }),
          signal: controller.signal
        });
      } catch (networkErr: any) {
        if (networkErr?.name === 'AbortError') throw networkErr;
        proxyResponse = null;
      }

      // Check if the Node server proxy actually handled the request (returns JSON, not static 404 HTML)
      const contentType = proxyResponse?.headers.get('content-type') || '';
      const proxyIsAvailable =
        proxyResponse !== null &&
        contentType.includes('application/json') &&
        proxyResponse.status !== 405;

      if (proxyIsAvailable && proxyResponse) {
        if (!proxyResponse.ok) {
          let serverError = '';
          try {
            const errData = await proxyResponse.json();
            serverError = errData?.error || '';
          } catch {}
          throw new Error(formatReadableGeminiError(proxyResponse.status, serverError));
        }

        const data = await proxyResponse.json();
        return data.text || '';
      }
    }

    // Static hosting fallback (e.g., GitHub Pages without Node server):
    // requires the authenticated user's in-memory key from users/{uid}/secrets/config
    if (!inMemorySessionKey) {
      if (!auth.currentUser) {
        throw new Error('Sign in with Google and save your Gemini API key in Settings > Gemini API.');
      }
      throw new Error('Missing Gemini API key. Open Settings > Gemini API to save your key.');
    }

    return await callDirectV1BetaGenerate(
      prompt,
      inMemorySessionKey,
      options.schemaType,
      thinkingLevel,
      controller.signal
    );
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('Connection timed out. Please check your network and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface StreamOptions {
  fastMode?: boolean;
  systemInstruction?: string;
}

async function* streamDirectV1Beta(
  prompt: string,
  apiKey: string,
  options: StreamOptions = {}
): AsyncGenerator<string, void, unknown> {
  const modelsToTry = options.fastMode
    ? [FALLBACK_GEMINI_MODEL, 'gemini-helium']
    : ['gemini-helium', FALLBACK_GEMINI_MODEL];
  let lastStatus = 500;
  let lastMessage = '';

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;
    const body: Record<string, any> = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      ...(options.systemInstruction
        ? { systemInstruction: { parts: [{ text: options.systemInstruction }] } }
        : {}),
      generationConfig: {
        thinkingConfig: { thinkingLevel: 'MINIMAL' }
      }
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body)
    });

    if (res.ok && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || '';

        for (const ev of events) {
          for (const line of ev.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') continue;
            try {
              const parsed = JSON.parse(raw);
              const parts = parsed?.candidates?.[0]?.content?.parts;
              if (Array.isArray(parts)) {
                const chunkText = parts.map((p: any) => p?.text || '').join('');
                if (chunkText) yield chunkText;
              }
            } catch {}
          }
        }
      }
      return;
    }

    lastStatus = res.status;
    try {
      const errJson = await res.json();
      lastMessage = errJson?.error?.message || '';
    } catch {
      lastMessage = res.statusText || '';
    }

    const lowerMsg = lastMessage.toLowerCase();
    const isAuthFailure =
      res.status === 401 ||
      res.status === 403 ||
      lowerMsg.includes('api_key_invalid') ||
      lowerMsg.includes('api key not valid');

    if (i > 0 || isAuthFailure) {
      throw new Error(formatReadableGeminiError(lastStatus, lastMessage));
    }
  }

  throw new Error(formatReadableGeminiError(lastStatus, lastMessage));
}

/**
 * Server-side streaming utility via Server-Sent Events (SSE), with true SSE streaming fallback on static hosts.
 */
export async function* streamWithGemini(
  prompt: string,
  options: StreamOptions = {}
): AsyncGenerator<string, void, unknown> {
  const activeUid = auth.currentUser?.uid || null;
  const isKnownStaticHost =
    typeof window !== 'undefined' && window.location.hostname.endsWith('.github.io');

  if (isKnownStaticHost && activeUid && !inMemorySessionKey && inMemoryKeyLoadedForUid !== activeUid) {
    await loadGeminiKeyFromFirestore(activeUid);
  }

  if (!isKnownStaticHost) {
    const attemptProxyStream = async (keyToUse: string): Promise<Response | null> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json'
      };
      if (keyToUse) {
        headers['x-gemini-api-key'] = keyToUse;
      }
      try {
        return await fetch('/api/gemini/stream', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            prompt,
            fastMode: Boolean(options.fastMode),
            ...(options.systemInstruction ? { systemInstruction: options.systemInstruction } : {})
          })
        });
      } catch {
        return null;
      }
    };

    let res = await attemptProxyStream(inMemorySessionKey);

    // Only wait on Firestore key lookup if the server reported MISSING_KEY and we haven't checked yet
    if (
      res &&
      res.status === 401 &&
      activeUid &&
      !inMemorySessionKey &&
      inMemoryKeyLoadedForUid !== activeUid
    ) {
      const loadedKey = await loadGeminiKeyFromFirestore(activeUid);
      if (loadedKey) {
        res = await attemptProxyStream(loadedKey);
      }
    }

    const contentType = res?.headers.get('content-type') || '';
    if (res && res.ok && res.body && contentType.includes('text/event-stream')) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || '';

        for (const ev of events) {
          for (const line of ev.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            if (raw === '[DONE]') return;
            try {
              const parsed = JSON.parse(raw);
              if (parsed.error) throw new Error(parsed.error);
              if (parsed.text) yield parsed.text;
            } catch (e) {
              if (e instanceof Error && e.message !== raw) throw e;
            }
          }
        }
      }
      return;
    }

    if (res && !res.ok && res.status !== 404 && res.status !== 405 && !contentType.includes('text/html')) {
      let serverError = '';
      try {
        const errData = await res.json();
        serverError = errData?.error || '';
      } catch {}
      throw new Error(formatReadableGeminiError(res.status, serverError));
    }
  }

  if (!inMemorySessionKey && activeUid && inMemoryKeyLoadedForUid !== activeUid) {
    await loadGeminiKeyFromFirestore(activeUid);
  }

  if (!inMemorySessionKey) {
    if (!auth.currentUser) {
      throw new Error('Sign in with Google and save your Gemini API key in Settings > Gemini API.');
    }
    throw new Error('Missing Gemini API key. Open Settings > Gemini API to save your key.');
  }

  yield* streamDirectV1Beta(prompt, inMemorySessionKey, options);
}

/**
 * Standard sendChatMessage interface supporting conversational history arrays.
 */
export async function sendChatMessage(
  userMessage: string,
  chatHistory: { role: string; content?: string; text?: string }[] = []
): Promise<string> {
  const formattedHistory = chatHistory
    .slice(-10)
    .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content || m.text || ''}`)
    .join('\n');

  const combinedPrompt = formattedHistory
    ? `Conversation history:\n${formattedHistory}\n\nUser: ${userMessage}\nAssistant:`
    : userMessage;

  return generateWithGemini(combinedPrompt);
}
