declare var google: any;

/**
 * Canonical Google OAuth Client ID for Axion
 */
export const GOOGLE_CLIENT_ID = '183072882456-66r0omapo2603he1jgulpcvvvfue099h.apps.googleusercontent.com';

/**
 * Returns the sanitized Google OAuth Client ID, ensuring no invalid_client errors
 * from missing, quoted, or outdated environment variables.
 */
export const getGoogleClientId = (): string => {
    const rawEnvId = (import.meta as any).env?.VITE_GOOGLE_CLIENT_ID;
    if (typeof rawEnvId === 'string') {
        const cleaned = rawEnvId.replace(/^["']|["']$/g, '').trim();
        if (cleaned === GOOGLE_CLIENT_ID) {
            return cleaned;
        }
    }
    return GOOGLE_CLIENT_ID;
};

/**
 * Separated OAuth scopes for Incremental Authorization:
 * - Identity scopes requested at initial sign-in
 * - Calendar scope requested incrementally when Calendar Sync is enabled/triggered
 */
export const GOOGLE_IDENTITY_SCOPES = [
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';

export const GOOGLE_OAUTH_SCOPES = [
    GOOGLE_IDENTITY_SCOPES,
    GOOGLE_CALENDAR_SCOPE,
].join(' ');

/**
 * Generates a cryptographically random OAuth `state` parameter to protect against
 * CSRF and impersonation attacks.
 */
export const generateOAuthState = (): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(24);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
};

/**
 * Saves Google OAuth access tokens and granted scopes to localStorage with calculated expiration.
 * Subtracts a 5-minute safety buffer (300,000 ms) from expiresAt to ensure
 * tokens are always refreshed BEFORE they expire.
 */
export const saveOAuthTokens = (
    accessToken: string,
    expiresInSeconds: number,
    grantedScope?: string
): void => {
    const expiresAt = Date.now() + (expiresInSeconds * 1000) - 300000;
    localStorage.setItem('gcal_token', accessToken);
    localStorage.setItem('gcal_token_expires', String(expiresAt));
    if (grantedScope) {
        const prev = localStorage.getItem('gcal_granted_scopes') || '';
        const merged = Array.from(
            new Set([
                ...prev.split(/\s+/).filter(Boolean),
                ...grantedScope.split(/\s+/).filter(Boolean),
            ])
        ).join(' ');
        localStorage.setItem('gcal_granted_scopes', merged);
    }
};

export const hasGrantedCalendarScope = (): boolean => {
    const scopes = localStorage.getItem('gcal_granted_scopes') || '';
    return scopes.split(/\s+/).includes(GOOGLE_CALENDAR_SCOPE);
};

export const clearOAuthTokens = (): void => {
    localStorage.removeItem('gcal_token');
    localStorage.removeItem('gcal_token_expires');
    localStorage.removeItem('gcal_granted_scopes');
};

const getSavedEmailHint = (): string | undefined => {
    try {
        const raw = localStorage.getItem('gcal_profile');
        if (raw) {
            const parsed = JSON.parse(raw);
            if (typeof parsed?.email === 'string' && parsed.email.includes('@')) {
                return parsed.email;
            }
        }
    } catch {}
    return undefined;
};

/**
 * Requests an incremental Google OAuth scope (e.g., Calendar events) using `state`
 * validation and `include_granted_scopes: true`.
 */
export const requestIncrementalCalendarAccess = (): Promise<string | null> => {
    const clientId = getGoogleClientId();
    if (!clientId || typeof google === 'undefined' || !google.accounts?.oauth2) {
        return Promise.resolve(null);
    }

    const expectedState = generateOAuthState();
    const hint = getSavedEmailHint();

    return new Promise((resolve) => {
        try {
            const client = google.accounts.oauth2.initTokenClient({
                client_id: clientId,
                scope: GOOGLE_CALENDAR_SCOPE,
                include_granted_scopes: true,
                state: expectedState,
                prompt: 'consent',
                ...(hint ? { hint } : {}),
                callback: (response: any) => {
                    if (response.error || !response.access_token) {
                        if (response.error !== 'access_denied') {
                            console.warn('[Google OAuth] Incremental calendar authorization incomplete:', response.error || 'missing_token');
                        }
                        resolve(null);
                        return;
                    }
                    if (response.state !== expectedState) {
                        console.warn('[Google OAuth] Rejected response due to OAuth state mismatch.');
                        resolve(null);
                        return;
                    }
                    saveOAuthTokens(
                        response.access_token,
                        response.expires_in || 3600,
                        response.scope || GOOGLE_CALENDAR_SCOPE
                    );
                    resolve(response.access_token);
                },
                error_callback: (error: any) => {
                    if (error?.type !== 'popup_closed') {
                        console.warn('[Google OAuth] Calendar authorization client notice:', error?.type || error?.message || error);
                    }
                    resolve(null);
                },
            });
            client.requestAccessToken();
        } catch (e) {
            console.warn('[Google OAuth] Unexpected error requesting calendar scope:', e);
            resolve(null);
        }
    });
};

/**
 * Ensures a valid Google OAuth access token is available.
 * Only attempts renewal when Calendar scope has already been granted by the user,
 * using `state` verification and graceful fallback if a popup is blocked or closed.
 */
export const ensureValidToken = async (requireCalendarScope = true): Promise<string | null> => {
    const token = localStorage.getItem('gcal_token');
    const expiresAt = Number(localStorage.getItem('gcal_token_expires') || 0);

    if (token && Date.now() <= expiresAt && (!requireCalendarScope || hasGrantedCalendarScope())) {
        return token;
    }

    // Do not trigger background OAuth popups if the user has not connected Google Calendar yet
    if (requireCalendarScope && !hasGrantedCalendarScope()) {
        return null;
    }
    if (!requireCalendarScope && !token) {
        return null;
    }

    const clientId = getGoogleClientId();
    if (!clientId) {
        return null;
    }

    if (typeof google === 'undefined' || !google.accounts?.oauth2) {
        return null;
    }

    const expectedState = generateOAuthState();
    const targetScope = requireCalendarScope
        ? GOOGLE_CALENDAR_SCOPE
        : GOOGLE_IDENTITY_SCOPES;
    const hint = getSavedEmailHint();

    return new Promise((resolve) => {
        let settled = false;
        const finish = (val: string | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
        };

        const timer = setTimeout(() => finish(null), 30000);

        try {
            const client = google.accounts.oauth2.initTokenClient({
                client_id: clientId,
                scope: targetScope,
                include_granted_scopes: true,
                state: expectedState,
                prompt: '', // Silent/auto-select account renewal
                ...(hint ? { hint } : {}),
                callback: (response: any) => {
                    if (response.error || !response.access_token) {
                        console.warn("[Google OAuth] Token renewal incomplete:", response.error || 'missing_token');
                        finish(null);
                        return;
                    }
                    if (response.state !== expectedState) {
                        console.warn("[Google OAuth] Rejected token response due to state mismatch.");
                        finish(null);
                        return;
                    }
                    saveOAuthTokens(
                        response.access_token,
                        response.expires_in || 3600,
                        response.scope || targetScope
                    );
                    finish(response.access_token);
                },
                error_callback: (error: any) => {
                    if (error?.type !== 'popup_closed') {
                        console.warn("[Google OAuth] Token renewal client notice:", error?.type || error?.message || error);
                    }
                    finish(null);
                },
            });
            client.requestAccessToken();
        } catch (e) {
            console.warn("[Google OAuth] Unexpected exception during token renewal:", e);
            finish(null);
        }
    });
};
