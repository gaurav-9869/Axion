# Security Summary

**Reviewed Files**: 28
**Issues Resolved**: 10

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| OAuth Missing State Parameter | `src/lib/auth.ts`, `src/components/AccountView.tsx` | 73 | Google `initTokenClient` calls omitted the CSRF `state` parameter, triggering Google Cloud Console's "Use secure flows" impersonation warning. | High | Fixed | Added cryptographic `generateOAuthState()`, passed `state` to every `initTokenClient`, and rejected any response with a mismatched `state`. |
| OAuth Incremental Authorization | `src/lib/auth.ts`, `src/components/AccountView.tsx` | 28 | All scopes (profile, email, calendar) were requested upfront without `include_granted_scopes: true`, triggering Google's incremental authorization warning. | Medium | Fixed | Enabled `include_granted_scopes: true`, separated initial identity sign-in scopes from `calendar.events`, and added incremental Calendar authorization. |
| Local Storage Key Persistence | `src/lib/gemini.ts`, `src/components/Settings.tsx` | 6 | Entered Gemini API keys were persisted locally in browser `localStorage` (`axion_gemini_api_key`, `gemini_api_key`). | Medium | Fixed | Removed `localStorage` persistence, cleared any legacy stored keys on startup, and switched optional Settings overrides to memory-only session state. |
| Exported Credentials | `src/components/AccountView.tsx` | 168 | Account JSON export serialized all `axion_*` keys from browser storage, including any saved Gemini API key. | High | Fixed | Excluded `axion_gemini_api_key`, `gemini_api_key`, `gcal_token`, and `gcal_token_expires` from exported backups. |
| CI Secret Exposure Risk | `.github/workflows/main.yml` | 39 | GitHub Actions workflow passed `VITE_GEMINI_API_KEY` into the frontend Vite build environment, risking bundling secrets into public GitHub Pages JS. | High | Fixed | Removed `VITE_GEMINI_API_KEY` from the static GitHub Pages build environment. |
| Public Asset & Secret Pattern | `public/assets/aistudio/Paste_November_09__2026_-_7_05PM_e86354ef` | 443 | Unused 526 KB HTML file in `public/` was copied to `dist/` for GitHub Pages and contained a literal mock `AIzaSy...` string and inline scripts. | Medium | Fixed | Deleted the unused artifact from `public/assets/aistudio/`. |
| Missing Git Ignores | `.gitignore` | 1 | `.gitignore` only excluded `node_modules`, leaving `.env`, `.dev.env.json`, `dist/`, and temporary scripts commit-able to the public repository. | Medium | Fixed | Expanded `.gitignore` to ignore `.env*` (keeping `.env.example`), `.dev.env.json`, `dist/`, `dev-dist/`, logs, and local patch scripts. |
| Backend Input & Literal Check | `server.ts` | 52 | Blocklist check used a literal `AIzaSy...` string in public source code, and `/api/gemini/*` lacked payload size bounds, prompt validation, and rate limiting. | Medium | Fixed | Replaced the literal string with SHA-256 hash comparison, added a 256 KB body limit, prompt type/length validation, security headers, and per-IP rate limiting. |
| Missing Firestore Rules & Bounds | `firestore.rules` | 40 | `dailyChats` and `messages` collections were missing from `firestore.rules`, and document writes lacked field-count limits. | Medium | Fixed | Added `dailyChats/{dateKey}` and `messages/{messageId}` rules under owner-only access plus bounded document map validation (`<= 45` keys). |
| Image Upload & URL Validation | `src/components/EnvironmentalCanvas.tsx`, `src/components/Tracker.tsx`, `src/components/Settings.tsx` | 27 | Uploaded wallpapers and scratchpads accepted arbitrary MIME types (including SVG) and sizes without checking URL schemes. | Medium | Fixed | Restricted uploads to raster image types (`png`, `jpeg`, `webp`, `gif`) with size limits and validated `https:` / raster `data:image/` URLs before rendering. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Firestore Data Isolation | `firestore.rules` | Every user path (`/users/{userId}/...`) enforces `request.auth != null && request.auth.uid == userId` with default-deny catch-all (`allow read, write: if false`). |
| Server-Side AI Calls | `server.ts`, `src/lib/gemini.ts` | Server `GEMINI_API_KEY` stays strictly in backend `process.env` and is never bundled into frontend JavaScript. |
| Safe Markdown Rendering | `src/components/Chatbot.tsx` | Assistant responses render via `react-markdown` without `dangerouslySetInnerHTML` or raw HTML injection. |

### External Console Steps Required
| Area | Action Needed | Status |
|---|---|---|
| Firebase API Key Restriction | Restrict `firebase-applet-config.json` `apiKey` in Google Cloud Console by HTTP referrer (`https://<user>.github.io/*`, AI Studio URLs) and allowed Firebase APIs. | Needs Follow-Up |
| Google OAuth Origins | Confirm `GOOGLE_CLIENT_ID` Authorized JavaScript Origins in Google Cloud Console only lists trusted domains. | Needs Follow-Up |
| Deploy Updated Rules | Publish the updated `firestore.rules` to your active `(default)` Firestore database in Firebase Console. | Needs Follow-Up |

## PoC Verification

### Plaintext Key Leakage in Account Export
#### Summary
| Field | Value |
|---|---|
| Issue Type | Sensitive Data Exposure in Backup Export |
| Impact | High |
| Affected File | `src/components/AccountView.tsx:168` |
| Test Scenario | User saves a Gemini API key in Settings (`localStorage.axion_gemini_api_key`) and clicks **Export Data** in Account. |

#### How It Was Fixed
Added an explicit exclusion set (`axion_gemini_api_key`, `gemini_api_key`, `gcal_token`, `gcal_token_expires`) checked before serializing `localStorage` keys into the downloadable JSON backup.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | User triggers `exportData()` in `AccountView.tsx`. | Loop iterates over `localStorage` keys. |
| 2 | `key === 'axion_gemini_api_key'` reaches the filter condition at `AccountView.tsx:176`. | `!excludedExportKeys.has(key)` evaluates to `false`. |
| 3 | Key is skipped and omitted from the exported Blob JSON. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Exported JSON backups no longer include Gemini API keys or OAuth access tokens.

### Missing Firestore Rules & Unbounded Payloads
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Collection Rule & Unbounded Document Writes |
| Impact | Medium |
| Affected File | `firestore.rules:46` |
| Test Scenario | Cross-user read attempt on `/users/<victimUid>/dailyChats/2026-12-12/messages/msg1` or oversized 100-field write to `/users/<uid>/logs/id1`. |

#### How It Was Fixed
Added explicit `dailyChats` and `messages` match blocks scoped to `isOwner(userId)` (`request.auth.uid == userId`), enforced `isValidId()` on path IDs, and enforced `isBoundedDoc()` (`<= 45` fields) on document creation and updates.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Non-owner request arrives at `/users/<victimUid>/dailyChats/...`. | Default-deny catch-all delegates to `dailyChats` match block. |
| 2 | `isOwner(userId)` evaluates `request.auth.uid == userId`. | Evaluates to `false`; oversized writes (`> 45` keys) also fail `isBoundedDoc()`. |
| 3 | Firestore denies the operation before read or write occurs. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Only the authenticated account owner can access `dailyChats` and `messages`, and arbitrary field bloat is rejected.

### Public Static Asset & SVG/URL Validation
#### Summary
| Field | Value |
|---|---|
| Issue Type | Public Sensitive Pattern & Unsafe Image Upload / URI Handling |
| Impact | Medium |
| Affected File | `src/components/EnvironmentalCanvas.tsx:27`, `src/components/Tracker.tsx:194` |
| Test Scenario | Uploading an `image/svg+xml` file containing inline `<script>` as a scratchpad/wallpaper or injecting a `javascript:` URL into wallpaper state. |

#### How It Was Fixed
Removed the unused `public/assets/aistudio/` dump file, restricted file uploads to raster MIME types (`png`, `jpeg`, `jpg`, `webp`, `gif`) with strict byte caps, and allowed only `https:`, relative `/`, or raster `data:image/` URLs in `EnvironmentalCanvas.tsx`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Malicious `.svg` file or `javascript:` URL enters upload handler or `wallpaperSrc`. | Validation check inspects `file.type` / URI regex. |
| 2 | Upload rejects non-raster MIME type at `Tracker.tsx:198`; renderer sets `isImage = false` at `EnvironmentalCanvas.tsx:35`. | File is cleared and unsafe URL is never bound to `<img>`. |
| 3 | Final DOM renders safe gradient fallback only. | **Handled Safely** |

#### Conclusion
**Fix Verified** - SVG script uploads and unsafe URL schemes are blocked before entering state or rendering.
