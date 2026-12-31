import { normalizeAdminActionPath } from "./auth.js";
import { isRecord } from "./dom.js";
import { API, AUDIT_LOG_LIMIT, JOB_LIST_LIMIT, state } from "./state.js";
import { normalizeAuditAccessKeyValues, normalizeAuditAnswerValues, normalizeAuditChannelValues, normalizeAuditCollectionValues, normalizeAuditOperationValues, normalizeAuditStatusValues } from "./views/audit.js";

export function collectionReadyUrl(collection) {
    return collection?.readyUrl || `${API.rag}/collections/${collection?.id}/ready`;
}

export function collectionQueryUrl(collection) {
    return collection?.queryUrl || `${API.rag}/collections/${collection?.id}/query`;
}

export function collectionRetrieveUrl(collection) {
    return collection?.retrieveUrl || `${API.rag}/collections/${collection?.id}/retrieve`;
}

export function adminCollectionUrl(id) {
    return `${API.admin}/collections/${id}`;
}

/** One trial search with other query-time settings (POST), signed-in roles only; never writes. */
export function adminCollectionTryUrl(id) {
    return `${API.admin}/collections/${id}/try`;
}

/** The tenant's default system prompt for Query answers (GET/PUT/DELETE). */
export function adminChatSystemPromptUrl() {
    return `${API.admin}/chat-settings/system-prompt`;
}

export function adminCollectionFilesUrl(id, fileName) {
    const base = `${API.admin}/collections/${id}/files`;
    return fileName === undefined ? base : `${base}/${encodeURIComponent(fileName)}`;
}

/** The route that opens one document in a new browser tab (GET /v1/admin/collections/:id/file-content?name=...). */
export function adminCollectionFileContentUrl(id, fileName) {
    return `${API.admin}/collections/${encodeURIComponent(id)}/file-content?name=${encodeURIComponent(fileName)}`;
}

/** The subfolders of a server folder (empty path: the root the server owner shared). */
export function adminSourceFoldersUrl(path) {
    const base = `${API.admin}/source-folders`;
    return path ? `${base}?path=${encodeURIComponent(path)}` : base;
}

export function adminCollectionValidateUrl(id) {
    return id ? `${API.admin}/collections/${id}/validate` : `${API.admin}/collections/validate`;
}

export function adminCollectionAccessKeysUrl(id) {
    return `${API.admin}/collections/${encodeURIComponent(id)}/access-keys`;
}

export function adminAccessKeyUrl(keyId) {
    return `${API.admin}/access-keys/${encodeURIComponent(keyId)}`;
}

export function adminCollectionSnippetsUrl(id, accessKeyId, mode) {
    const base = `${API.admin}/collections/${encodeURIComponent(id)}/snippets`;
    const params = new URLSearchParams();
    if (accessKeyId) params.set("accessKeyId", accessKeyId);
    if (mode) params.set("mode", mode);
    const query = params.toString();
    return query ? `${base}?${query}` : base;
}


export function adminCollectionPhysicalCollectionsUrl(id) {
    return `${API.admin}/collections/${id}/physical-collections`;
}

export function adminJobUrl(id) {
    return `${API.admin}/jobs/${id}`;
}

export function adminJobDeleteUrl(id) {
    return `${API.admin}/jobs/${id}`;
}

export function adminJobsBulkDeleteUrl() {
    return `${API.admin}/jobs/bulk-delete`;
}

export function adminAuthSessionUrl() {
    return `${API.adminAuth}/session`;
}

export function adminAuthLoginUrl() {
    return `${API.adminAuth}/login`;
}

export function adminAuthLogoutUrl() {
    return `${API.adminAuth}/logout`;
}

export function adminAuthActionTokenUrl() {
    return `${API.adminAuth}/action-token`;
}

export function adminSetupUrl() {
    return `${API.admin}/setup`;
}

export function adminUsersUrl() {
    return `${API.admin}/users`;
}

export function adminUserUrl(username) {
    return `${API.admin}/users/${encodeURIComponent(username)}`;
}

export function adminSettingsUrl() {
    return `${API.admin}/settings`;
}

export function adminAccountPasswordUrl() {
    return `${API.admin}/account/password`;
}

export function adminJobsListUrl(options = {}) {
    const params = new URLSearchParams();
    params.set("limit", String(options.limit || JOB_LIST_LIMIT));
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.status && options.status !== "all") params.set("status", options.status);
    if (options.collectionId) params.set("collectionId", options.collectionId);
    const query = params.toString();
    return query ? `${API.admin}/jobs?${query}` : `${API.admin}/jobs`;
}

export function adminAuditLogUrl(options = {}) {
    const params = new URLSearchParams();
    params.set("limit", String(options.limit || AUDIT_LOG_LIMIT));
    if (options.cursor) params.set("cursor", options.cursor);
    const collectionValues = Array.isArray(options.collectionIds)
        ? options.collectionIds
        : Array.isArray(options.collectionId)
            ? options.collectionId
            : typeof options.collectionId === "string"
                ? options.collectionId.split(",")
                : [];
    const operationValues = Array.isArray(options.operations)
        ? options.operations
        : Array.isArray(options.operation)
            ? options.operation
            : typeof options.operation === "string"
                ? options.operation.split(",")
                : [];
    normalizeAuditCollectionValues(collectionValues).forEach((collectionId) => {
        params.append("collectionId", collectionId);
    });
    normalizeAuditOperationValues(operationValues).forEach((operation) => {
        params.append("operation", operation);
    });
    normalizeAuditAccessKeyValues(Array.isArray(options.accessKeyIds) ? options.accessKeyIds : []).forEach((accessKeyId) => {
        params.append("accessKeyId", accessKeyId);
    });
    normalizeAuditStatusValues(Array.isArray(options.statuses) ? options.statuses : []).forEach((status) => {
        params.append("status", status);
    });
    // One answer value filters; none or both is no filter.
    const answerValues = normalizeAuditAnswerValues(Array.isArray(options.answers) ? options.answers : []);
    if (answerValues.length === 1) params.set("answered", answerValues[0]);
    // Where the public requests came from: one channel per parameter, none is no filter.
    normalizeAuditChannelValues(Array.isArray(options.channels) ? options.channels : []).forEach((channel) => {
        params.append("channel", channel);
    });
    const query = params.toString();
    return query ? `${API.admin}/audit-log?${query}` : `${API.admin}/audit-log`;
}

export function normalizeError(input, fallback = {}) {
    const status = input?.status ?? fallback.status ?? 0;
    const code = input?.code || fallback.code || (status ? `HTTP_${status}` : "NETWORK_ERROR");
    return {
        normalized: true,
        status,
        code,
        message: input?.message || fallback.message || "Request failed",
        requestId: input?.requestId || fallback.requestId || null,
        details: input?.details || fallback.details || null,
        issues: input?.issues || input?.details?.issues || fallback.issues || null,
        sessionExpired: Boolean(input?.sessionExpired || fallback.sessionExpired),
        cause: input,
    };
}

export function normalizeRequestPath(url) {
    try {
        return new URL(url, window.location.origin).pathname;
    } catch {
        return String(url || "");
    }
}

export function isRagRequest(url) {
    return normalizeRequestPath(url).startsWith(`${API.rag}/`);
}

export function getSessionHeadersForRequest(url) {
    if (!state.auth.session || !isRagRequest(url)) {
        return {};
    }
    return {
        "x-tenant-id": state.auth.session.tenantId,
        "x-user-id": state.auth.session.username,
    };
}

let unauthorizedHandler = null;

/** Called when an API call answers 401 (the session ended or was revoked); set by the auth module. */
export function setUnauthorizedHandler(handler) {
    unauthorizedHandler = handler;
}

/** Signing in, setup and the session check answer 401 as part of their job; any other 401 means the session is gone. */
function isSessionCheckRequest(url) {
    const pathname = normalizeRequestPath(url);
    return pathname === `${API.adminAuth}/login` || pathname === `${API.adminAuth}/session` || pathname === `${API.admin}/setup`;
}

function requestHeaders(url, options, accept) {
    const body = options.body;
    return {
        Accept: accept,
        ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
        ...getSessionHeadersForRequest(url),
    };
}

/** Turns an error envelope (HTTP error body or a stream's error event) into the panel's error; 401 ends the session. */
function apiError(url, status, data, statusText) {
    const errorData = isRecord(data) ? data : {};
    const sessionExpired = status === 401 && !isSessionCheckRequest(url) && Boolean(unauthorizedHandler);
    if (sessionExpired) unauthorizedHandler();
    return normalizeError(errorData, {
        sessionExpired,
        status,
        code: errorData.code || `HTTP_${status}`,
        message: errorData.message || (typeof data === "string" && data.trim()) || statusText || "Request failed",
        requestId: errorData.requestId,
        details: errorData.details,
        issues: errorData.details?.issues,
    });
}

/** Reads a JSON (or text) response; throws the normalized error for a non-2xx status. */
async function readResponse(url, response) {
    if (response.status === 204) return null;

    const contentType = response.headers.get("content-type") || "";
    const text = await response.text();
    let data = null;

    if (text.trim()) {
        if (contentType.includes("application/json")) {
            try {
                data = JSON.parse(text);
            } catch (error) {
                throw normalizeError(error, {
                    status: response.status,
                    code: "RESPONSE_PARSE_ERROR",
                    message: "The server sent a response the panel could not read.",
                });
            }
        } else {
            data = text;
        }
    }

    if (!response.ok) throw apiError(url, response.status, data, response.statusText);
    return data;
}

export async function apiRequest(url, options = {}) {
    const headers = requestHeaders(url, options, "application/json");

    try {
        const fetchOptions = { credentials: options.credentials || "same-origin", ...options, headers };
        if (!fetchOptions.method || fetchOptions.method === "GET") {
            fetchOptions.cache = fetchOptions.cache || "no-store";
        }
        const response = await fetch(url, fetchOptions);
        return await readResponse(url, response);
    } catch (error) {
        if (error?.normalized) throw error;
        throw normalizeError(error, {
            status: 0,
            code: "NETWORK_ERROR",
            message: error?.message || "Network request failed",
        });
    }
}

/**
 * Like apiRequest, but asks for the server's stage stream (text/event-stream, retrieve and query): `onStage` gets
 * each `stage` event ({ stage, waitingFor? }) as the server sends it; the `result` event is returned and the
 * `error` event (the same envelope as an HTTP error, with its status) is thrown. Errors the server finds before
 * the work starts come as a normal HTTP error.
 */
export async function apiStreamRequest(url, options = {}) {
    const { onStage, ...fetchInit } = options;
    const headers = requestHeaders(url, fetchInit, "text/event-stream");

    try {
        const response = await fetch(url, { credentials: fetchInit.credentials || "same-origin", ...fetchInit, headers });
        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("text/event-stream") || !response.body) return await readResponse(url, response);

        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += value.replace(/\r\n/g, "\n");
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
                const block = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                boundary = buffer.indexOf("\n\n");
                const event = parseStreamEvent(block);
                if (!event) continue;
                if (event.name === "stage") {
                    onStage?.(event.data);
                } else if (event.name === "result") {
                    reader.cancel().catch(() => {});
                    return event.data;
                } else if (event.name === "error") {
                    reader.cancel().catch(() => {});
                    throw apiError(url, event.data?.status || 500, event.data, "Request failed");
                }
            }
        }
        throw normalizeError(null, {
            status: 0,
            code: "NETWORK_ERROR",
            message: "The server closed the connection before it sent a result.",
        });
    } catch (error) {
        if (error?.normalized) throw error;
        throw normalizeError(error, {
            status: 0,
            code: "NETWORK_ERROR",
            message: error?.message || "Network request failed",
        });
    }
}

/** One Server-Sent Events block: `event:` and `data:` lines; comment lines (keep-alive) are skipped. */
function parseStreamEvent(block) {
    let name = "message";
    const dataLines = [];
    for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") name = value;
        else if (field === "data") dataLines.push(value);
    }
    if (dataLines.length === 0) return null;
    try {
        return { name, data: JSON.parse(dataLines.join("\n")) };
    } catch {
        return null;
    }
}

export async function requestAdminActionToken(method, path) {
    if (!state.auth.authenticated) {
        return null;
    }
    const data = await apiRequest(adminAuthActionTokenUrl(), {
        method: "POST",
        body: JSON.stringify({ method, path }),
    });
    return data?.actionToken || null;
}

export async function adminMutationRequest(url, options = {}) {
    const method = (options.method || "POST").toUpperCase();
    const token = await requestAdminActionToken(method, normalizeAdminActionPath(url));
    const headers = { ...(options.headers || {}) };
    if (token) {
        headers["x-admin-action-token"] = token;
    }
    return apiRequest(url, {
        ...options,
        method,
        headers,
    });
}

/**
 * Like adminMutationRequest for an upload, but sent with XMLHttpRequest so the browser can report how much of
 * the body is on its way: onProgress receives loaded and total bytes. The response and errors are read exactly
 * like apiRequest reads them (401 ends the session, the error envelope is normalized).
 *
 * Always a POST: it exists for one thing, sending a multipart form, and mints its action token for that method.
 */
export async function adminUploadRequest(url, form, { onProgress } = {}) {
    const token = await requestAdminActionToken("POST", normalizeAdminActionPath(url));
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", url);
        xhr.setRequestHeader("Accept", "application/json");
        if (token) xhr.setRequestHeader("x-admin-action-token", token);
        xhr.upload.onprogress = (event) => {
            if (event.lengthComputable) onProgress?.(event.loaded, event.total);
        };
        xhr.onload = () => {
            let data = null;
            const contentType = xhr.getResponseHeader("content-type") || "";
            if (xhr.responseText && xhr.responseText.trim()) {
                if (contentType.includes("application/json")) {
                    try {
                        data = JSON.parse(xhr.responseText);
                    } catch (error) {
                        reject(normalizeError(error, {
                            status: xhr.status,
                            code: "RESPONSE_PARSE_ERROR",
                            message: "The server sent a response the panel could not read.",
                        }));
                        return;
                    }
                } else {
                    data = xhr.responseText;
                }
            }
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve(xhr.status === 204 ? null : data);
                return;
            }
            reject(apiError(url, xhr.status, data, xhr.statusText));
        };
        xhr.onerror = () => reject(normalizeError(null, {
            status: 0,
            code: "NETWORK_ERROR",
            message: "Network request failed",
        }));
        xhr.send(form);
    });
}
