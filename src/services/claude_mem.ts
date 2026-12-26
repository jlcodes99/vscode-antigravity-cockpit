import * as crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';

export const CLAUDE_MEM_DEFAULT_WORKER_URL = 'http://127.0.0.1:37777';
export const CLAUDE_MEM_USER_AGENT = 'claude-mem-antigravity-cockpit/0.1.0';
export const CLAUDE_MEM_MAX_RESPONSE_BYTES = 1024 * 1024;
export const CLAUDE_MEM_DEFAULT_TIMEOUT_MS = 5000;

export const CLAUDE_MEM_MCP_PRESETS = {
    localStdio: {
        command: 'npx',
        args: ['-y', 'claude-mem@17.18.1', 'mcp'],
        requirements: {
            node: '^20.19.0 || >=22.12.0',
            bun: '>=1.2.16',
            setupCommand: 'npx claude-mem install',
            apiKeyRequired: false,
        },
    },
    hostedHttp: {
        transport: 'streamable-http',
        url: 'https://cmem.ai/api/mcp',
        oauth: {
            flow: 'oauth2.1-pkce',
            registrationEndpoint: 'https://cmem.ai/oauth/register',
            dynamicClientRegistration: 'RFC 7591',
        },
        apiKeyRequired: false,
        corsHeadersSent: false,
    },
} as const;

export interface ClaudeMemClientOptions {
    enabled?: boolean;
    workerUrl?: string;
    project?: string;
    workspaceDir?: string;
    token?: string;
    allowSave?: boolean;
    allowRemote?: boolean;
    timeoutMs?: number;
    maxResponseBytes?: number;
}

export interface ClaudeMemRecord {
    id?: string | number;
    project?: string | null;
    title?: string;
    text?: string;
    content?: string;
    type?: string;
    obs_type?: string;
    result_type?: string;
    [key: string]: unknown;
}

export interface ClaudeMemResponse<T> {
    ok: boolean;
    offline: boolean;
    disabled?: boolean;
    status?: number;
    error?: string;
    data?: T;
}

export interface ClaudeMemSearchParams {
    query?: string;
    project?: string;
    workspaceDir?: string;
    obsType?: string;
    resultType?: string;
    limit?: number;
    offset?: number;
}

export interface ClaudeMemSearchResult {
    observations: ClaudeMemRecord[];
    sessions: ClaudeMemRecord[];
    prompts: ClaudeMemRecord[];
    results: ClaudeMemRecord[];
    totalResults: number;
    rawType: 'object' | 'array' | 'scalar';
}

export interface ClaudeMemSemanticParams {
    query: string;
    project?: string;
    workspaceDir?: string;
    obsType?: string;
    limit?: number;
}

export interface ClaudeMemTimelineParams {
    anchor?: string | number;
    query?: string;
    project?: string;
    workspaceDir?: string;
    depthBefore?: number;
    depthAfter?: number;
}

export interface ClaudeMemTimelineResult {
    items: ClaudeMemRecord[];
    observationIds: string[];
    raw?: unknown;
}

export interface ClaudeMemBatchParams {
    ids: Array<string | number>;
    project?: string;
    workspaceDir?: string;
}

export interface ClaudeMemSaveParams {
    text: string;
    title?: string;
    project?: string;
    workspaceDir?: string;
    metadata?: Record<string, unknown>;
}

export interface ClaudeMemSaveResult {
    saved: boolean;
    raw?: unknown;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/;
const USER_PROMPT_HEADING_RE = /^\s*(?:#{1,6}\s*)?User Prompt #\d+\b/i;
const HASH_ID_RE = /#(\d+)\b/g;
const OBS_ID_RE = /\bobs(?:ervation)?[_-]?id[:=\s]+#?(\d+)\b/gi;

function isTagBoundary(ch: string | undefined): boolean {
    if (ch === undefined) {
        return true;
    }
    return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';
}

/**
 * Linear-time quote-aware `<private>...</private>` scrubber.
 * Handles nested tags, quoted attributes containing `<` / `>`, self-closing tags,
 * stray `</private>`, and unclosed `<private...` to EOF. Fails closed on pass exhaustion.
 */
export function stripPrivateTags(input: string): string {
    if (!input) {
        return '';
    }
    const n = input.length;
    const maxSteps = n + 32;
    let steps = 0;
    let i = 0;
    let depth = 0;
    const chunks: string[] = [];

    while (i < n) {
        if (++steps > maxSteps) {
            return '';
        }
        const ch = input[i];
        if (ch !== '<') {
            const nextLt = input.indexOf('<', i);
            if (nextLt === -1) {
                if (depth === 0) {
                    chunks.push(input.slice(i));
                }
                break;
            }
            if (depth === 0) {
                chunks.push(input.slice(i, nextLt));
            }
            i = nextLt;
            continue;
        }

        const closeCandidate = input.slice(i, i + 9).toLowerCase();
        if (closeCandidate === '</private' && isTagBoundary(input[i + 9])) {
            let j = i + 9;
            let quote: '"' | "'" | null = null;
            let closedAt = -1;
            while (j < n) {
                if (++steps > maxSteps) {
                    return '';
                }
                const c = input[j];
                if (quote !== null) {
                    if (c === quote) {
                        quote = null;
                    }
                } else if (c === '"' || c === "'") {
                    quote = c;
                } else if (c === '>') {
                    closedAt = j;
                    break;
                }
                j++;
            }
            if (closedAt === -1) {
                i = n;
                break;
            }
            if (depth > 0) {
                depth--;
            }
            i = closedAt + 1;
            continue;
        }

        const openCandidate = input.slice(i, i + 8).toLowerCase();
        if (openCandidate === '<private' && isTagBoundary(input[i + 8])) {
            let j = i + 8;
            let quote: '"' | "'" | null = null;
            let closedAt = -1;
            while (j < n) {
                if (++steps > maxSteps) {
                    return '';
                }
                const c = input[j];
                if (quote !== null) {
                    if (c === quote) {
                        quote = null;
                    }
                } else if (c === '"' || c === "'") {
                    quote = c;
                } else if (c === '>') {
                    closedAt = j;
                    break;
                }
                j++;
            }
            if (closedAt === -1) {
                // Unclosed <private... extends to EOF
                i = n;
                break;
            }
            const selfClosing = closedAt > i + 8 && input[closedAt - 1] === '/';
            if (!selfClosing) {
                depth++;
            }
            i = closedAt + 1;
            continue;
        }

        if (depth === 0) {
            chunks.push('<');
        }
        i += 1;
    }

    return chunks.join('');
}

const BEARER_RE = /\bbearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const SK_KEY_RE = /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{12,}(?![A-Za-z0-9])/gi;
const GH_CLASSIC_RE = /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{16,}(?![A-Za-z0-9])/gi;
const GH_PAT_RE = /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{16,}(?![A-Za-z0-9])/gi;
const AIZA_RE = /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9])/gi;
const AKIA_RE = /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/gi;
const XOX_RE = /(?<![A-Za-z0-9])xox[bpas]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9])/gi;
const PEM_CLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const PEM_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gi;

export function redactSecretText(input: string): string {
    const stripped = stripPrivateTags(input);
    return stripped
        .replace(PEM_CLOSED_RE, '[REDACTED_PRIVATE_KEY]')
        .replace(PEM_UNCLOSED_RE, '[REDACTED_PRIVATE_KEY]')
        .replace(BEARER_RE, 'Bearer [REDACTED]')
        .replace(SK_KEY_RE, '[REDACTED_SECRET]')
        .replace(GH_PAT_RE, '[REDACTED_SECRET]')
        .replace(GH_CLASSIC_RE, '[REDACTED_SECRET]')
        .replace(AIZA_RE, '[REDACTED_SECRET]')
        .replace(AKIA_RE, '[REDACTED_SECRET]')
        .replace(XOX_RE, '[REDACTED_SECRET]');
}

export function redactMetadataValue(
    value: unknown,
    seen: WeakSet<object> = new WeakSet<object>(),
    depth = 0,
): unknown {
    if (depth > 32) {
        return '[REDACTED_MAX_DEPTH]';
    }
    if (typeof value === 'string') {
        return redactSecretText(value);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);
    if (Array.isArray(value)) {
        return value.map((item) => redactMetadataValue(item, seen, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const cleanKey = redactSecretText(k);
        out[cleanKey] = redactMetadataValue(v, seen, depth + 1);
    }
    return out;
}

export function isLoopbackHostname(rawHostname: string): boolean {
    const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) {
        return false;
    }
    if (host === 'localhost') {
        return true;
    }
    const ipVersion = net.isIP(host);
    if (ipVersion === 4) {
        const parts = host.split('.');
        return parts.length === 4 && Number(parts[0]) === 127;
    }
    if (ipVersion === 6) {
        if (host === '::1' || host === '0:0:0:0:0:0:0:1') {
            return true;
        }
        // Dotted IPv4-mapped IPv6: ::ffff:127.0.0.1
        const dottedMapped = /^::ffff:(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(host);
        if (dottedMapped) {
            return Number(dottedMapped[1]) === 127;
        }
        // Hex IPv4-mapped IPv6 normalized by WHATWG URL: ::ffff:7f00:1 or 0:0:0:0:0:ffff:7f00:1
        const hexMapped = /^(?:(?:0{1,4}:){0,5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
        if (hexMapped) {
            const hi = parseInt(hexMapped[1], 16);
            return ((hi >> 8) & 0xff) === 127;
        }
    }
    return false;
}

export function validateWorkerUrl(rawUrl: string, allowRemote = false): URL {
    if (!rawUrl || CONTROL_CHAR_RE.test(rawUrl)) {
        throw new Error('Invalid Claude-Mem worker URL');
    }
    const trimmed = rawUrl.trim();
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported Claude-Mem URL scheme: ${parsed.protocol}`);
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw new Error('Embedded credentials are forbidden in Claude-Mem worker URL');
    }
    if (!isLoopbackHostname(parsed.hostname)) {
        if (!allowRemote) {
            throw new Error(`Non-loopback Claude-Mem URL rejected: ${parsed.hostname}`);
        }
        if (parsed.protocol !== 'https:') {
            throw new Error('Non-loopback Claude-Mem URL requires https://');
        }
    }
    return parsed;
}

export function deriveWorkspaceProjectId(workspaceDir: string): string {
    if (!workspaceDir || !workspaceDir.trim() || CONTROL_CHAR_RE.test(workspaceDir)) {
        throw new Error('Invalid workspace directory for Claude-Mem project derivation');
    }
    const resolved = path.resolve(workspaceDir.trim());
    const base = path.basename(resolved).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
    const digest = crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 8);
    return `${base}-${digest}`;
}

export function resolveClaudeMemProject(options: {
    configuredProject?: string;
    requestedProject?: string;
    workspaceDir?: string;
    envProject?: string;
}): string {
    if (options.requestedProject !== undefined) {
        if (CONTROL_CHAR_RE.test(options.requestedProject) || options.requestedProject.trim().length === 0) {
            throw new Error('Claude-Mem project cannot be empty or contain control characters');
        }
    }

    if (options.configuredProject !== undefined) {
        if (CONTROL_CHAR_RE.test(options.configuredProject) || options.configuredProject.trim().length === 0) {
            throw new Error('Configured Claude-Mem project cannot be empty or contain control characters');
        }
    }

    const envRaw = options.envProject !== undefined ? options.envProject : process.env.CLAUDE_MEM_PROJECT;
    if (envRaw !== undefined) {
        if (CONTROL_CHAR_RE.test(envRaw) || envRaw.trim().length === 0) {
            throw new Error('CLAUDE_MEM_PROJECT cannot be empty or contain control characters');
        }
        const lockedEnv = envRaw.trim();
        if (options.configuredProject !== undefined && options.configuredProject.trim() !== lockedEnv) {
            throw new Error('Configured project conflicts with locked CLAUDE_MEM_PROJECT');
        }
        if (options.requestedProject !== undefined && options.requestedProject.trim() !== lockedEnv) {
            throw new Error('Requested project conflicts with locked CLAUDE_MEM_PROJECT');
        }
        return lockedEnv;
    }

    if (options.configuredProject !== undefined) {
        const locked = options.configuredProject.trim();
        if (options.requestedProject !== undefined && options.requestedProject.trim() !== locked) {
            throw new Error('Requested project conflicts with locked Claude-Mem project');
        }
        return locked;
    }

    if (options.requestedProject !== undefined) {
        return options.requestedProject.trim();
    }

    if (options.workspaceDir !== undefined) {
        return deriveWorkspaceProjectId(options.workspaceDir);
    }

    throw new Error('Claude-Mem project is required and cannot be empty');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function filterItemsByProject<T extends Record<string, unknown>>(
    items: unknown,
    project: string,
): T[] {
    if (!Array.isArray(items)) {
        return [];
    }
    const filtered: T[] = [];
    for (const item of items) {
        if (!isRecord(item)) {
            continue;
        }
        if (typeof item.project !== 'string' || item.project !== project) {
            continue;
        }
        filtered.push(item as T);
    }
    return filtered;
}

function collectIdsFromText(text: string, ids: Set<string>): void {
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || USER_PROMPT_HEADING_RE.test(trimmed)) {
            continue;
        }
        HASH_ID_RE.lastIndex = 0;
        for (const match of trimmed.matchAll(HASH_ID_RE)) {
            if (match[1]) {
                ids.add(match[1]);
            }
        }
        OBS_ID_RE.lastIndex = 0;
        for (const match of trimmed.matchAll(OBS_ID_RE)) {
            if (match[1]) {
                ids.add(match[1]);
            }
        }
    }
}

function extractTimelineData(
    payload: unknown,
    project: string,
): { items: ClaudeMemRecord[]; observationIds: string[] } {
    const ids = new Set<string>();
    const excludedIds = new Set<string>();
    let rawItems: unknown;
    if (Array.isArray(payload)) {
        rawItems = payload;
    } else if (isRecord(payload)) {
        rawItems = payload.observations ?? payload.items ?? payload.timeline ?? payload.results;
    }

    if (Array.isArray(rawItems)) {
        for (const entry of rawItems) {
            if (
                isRecord(entry) &&
                (typeof entry.project !== 'string' || entry.project !== project) &&
                entry.id !== undefined &&
                entry.id !== null
            ) {
                const strId = String(entry.id).trim();
                if (strId.length > 0) {
                    excludedIds.add(strId);
                }
            }
        }
    }

    const items = filterItemsByProject<ClaudeMemRecord>(rawItems, project);
    for (const item of items) {
        if (item.id !== undefined && item.id !== null) {
            const strId = String(item.id).trim();
            if (strId.length > 0) {
                ids.add(strId);
            }
        }
        const text = typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : '';
        if (text) {
            collectIdsFromText(text, ids);
        }
    }

    if (isRecord(payload) && payload.content !== undefined) {
        if (typeof payload.content === 'string') {
            collectIdsFromText(payload.content, ids);
        } else if (Array.isArray(payload.content)) {
            for (const block of payload.content) {
                if (typeof block === 'string') {
                    collectIdsFromText(block, ids);
                    continue;
                }
                if (!isRecord(block)) {
                    continue;
                }
                if ('project' in block && block.project !== project) {
                    if (block.id !== undefined && block.id !== null) {
                        const strId = String(block.id).trim();
                        if (strId.length > 0) {
                            excludedIds.add(strId);
                        }
                    }
                    continue;
                }
                if (typeof block.text === 'string') {
                    collectIdsFromText(block.text, ids);
                }
            }
        }
    }

    return {
        items,
        observationIds: Array.from(ids).filter((id) => !excludedIds.has(id)),
    };
}

export class ClaudeMemClient {
    private readonly enabled: boolean;
    private readonly workerUrl: string;
    private readonly configuredProject?: string;
    private readonly workspaceDir?: string;
    private readonly token?: string;
    private readonly allowSave: boolean;
    private readonly allowRemote: boolean;
    private readonly timeoutMs: number;
    private readonly maxResponseBytes: number;

    constructor(options: ClaudeMemClientOptions = {}) {
        this.enabled = options.enabled === true;
        this.workerUrl = options.workerUrl ?? CLAUDE_MEM_DEFAULT_WORKER_URL;
        this.configuredProject = options.project;
        this.workspaceDir = options.workspaceDir;
        this.token = options.token;
        this.allowSave = options.allowSave === true;
        this.allowRemote = options.allowRemote === true;
        this.timeoutMs = options.timeoutMs ?? CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
        this.maxResponseBytes = options.maxResponseBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES;
    }

    private resolveProjectOrError(requestedProject?: string, workspaceDir?: string): { project?: string; error?: string } {
        try {
            const project = resolveClaudeMemProject({
                configuredProject: this.configuredProject,
                requestedProject,
                workspaceDir: workspaceDir ?? this.workspaceDir,
            });
            return { project };
        } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
        }
    }

    private disabledResult<T>(): ClaudeMemResponse<T> {
        return {
            ok: false,
            offline: false,
            disabled: true,
            error: 'Claude-Mem integration is disabled',
        };
    }

    private async requestJson<T>(
        method: 'GET' | 'POST',
        routePath: string,
        options: {
            body?: Record<string, unknown>;
            includeAuth: boolean;
        },
    ): Promise<ClaudeMemResponse<T>> {
        if (!this.enabled) {
            return this.disabledResult<T>();
        }

        let baseUrl: URL;
        try {
            baseUrl = validateWorkerUrl(this.workerUrl, this.allowRemote);
        } catch (err) {
            return {
                ok: false,
                offline: false,
                error: err instanceof Error ? err.message : String(err),
            };
        }

        const targetUrl = new URL(routePath, baseUrl);
        const isHttps = targetUrl.protocol === 'https:';
        const transport = isHttps ? https : http;
        const headers: Record<string, string> = {
            'User-Agent': CLAUDE_MEM_USER_AGENT,
            Accept: 'application/json',
        };

        let bodyPayload: string | undefined;
        if (options.body !== undefined) {
            bodyPayload = JSON.stringify(options.body);
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = String(Buffer.byteLength(bodyPayload, 'utf8'));
        }

        if (options.includeAuth && this.token) {
            const cleanToken = this.token.trim();
            if (cleanToken.length > 0 && !CONTROL_CHAR_RE.test(cleanToken)) {
                headers['X-Claude-Mem-Token'] = cleanToken;
                headers.Authorization = `Bearer ${cleanToken}`;
            }
        }

        return new Promise<ClaudeMemResponse<T>>((resolvePromise) => {
            let settled = false;
            const settle = (result: ClaudeMemResponse<T>): void => {
                if (!settled) {
                    settled = true;
                    resolvePromise(result);
                }
            };

            const req = transport.request(
                targetUrl,
                {
                    method,
                    headers,
                    agent: false,
                    timeout: this.timeoutMs,
                },
                (res) => {
                    const status = res.statusCode ?? 0;

                    // Disable automatic or manual 3xx redirects
                    if (status >= 300 && status < 400) {
                        settle({
                            ok: false,
                            offline: false,
                            status,
                            error: `HTTP redirect (${status}) refused`,
                        });
                        res.destroy();
                        return;
                    }

                    const rawContentLength = res.headers['content-length'];
                    let expectedLength: number | null = null;
                    if (typeof rawContentLength === 'string' && rawContentLength.trim().length > 0) {
                        if (!/^\d+$/.test(rawContentLength.trim())) {
                            settle({
                                ok: false,
                                offline: true,
                                status,
                                error: 'Invalid Content-Length header',
                            });
                            res.destroy();
                            return;
                        }
                        expectedLength = Number(rawContentLength.trim());
                        if (expectedLength > this.maxResponseBytes) {
                            settle({
                                ok: false,
                                offline: false,
                                status,
                                error: `Response Content-Length (${expectedLength}) exceeds limit (${this.maxResponseBytes})`,
                            });
                            res.destroy();
                            return;
                        }
                    }

                    const chunks: Buffer[] = [];
                    let totalBytes = 0;

                    res.on('data', (chunk: Buffer) => {
                        totalBytes += chunk.length;
                        if (totalBytes > this.maxResponseBytes) {
                            settle({
                                ok: false,
                                offline: false,
                                status,
                                error: `Response body exceeds limit (${this.maxResponseBytes} bytes)`,
                            });
                            res.destroy();
                            return;
                        }
                        chunks.push(chunk);
                    });

                    res.on('aborted', () => {
                        settle({
                            ok: false,
                            offline: true,
                            status,
                            error: 'Response stream aborted',
                        });
                    });

                    res.on('error', (err) => {
                        settle({
                            ok: false,
                            offline: true,
                            status,
                            error: err.message,
                        });
                    });

                    res.on('close', () => {
                        if (!settled && !res.complete) {
                            settle({
                                ok: false,
                                offline: true,
                                status,
                                error: 'Truncated HTTP response stream',
                            });
                        }
                    });

                    res.on('end', () => {
                        if (settled) {
                            return;
                        }
                        if (!res.complete) {
                            settle({
                                ok: false,
                                offline: true,
                                status,
                                error: 'Incomplete HTTP response stream',
                            });
                            return;
                        }
                        if (expectedLength !== null && totalBytes < expectedLength) {
                            settle({
                                ok: false,
                                offline: true,
                                status,
                                error: `Truncated response: received ${totalBytes} of ${expectedLength} bytes`,
                            });
                            return;
                        }

                        const rawText = Buffer.concat(chunks).toString('utf8');
                        let parsed: unknown;
                        try {
                            parsed = rawText.trim().length > 0 ? JSON.parse(rawText) : null;
                        } catch {
                            settle({
                                ok: false,
                                offline: status < 200 || status >= 300,
                                status,
                                error: 'Invalid JSON response from Claude-Mem worker',
                            });
                            return;
                        }

                        if (status < 200 || status >= 300) {
                            settle({
                                ok: false,
                                offline: status >= 500,
                                status,
                                error: `HTTP ${status}`,
                                data: parsed as T,
                            });
                            return;
                        }

                        settle({
                            ok: true,
                            offline: false,
                            status,
                            data: parsed as T,
                        });
                    });
                },
            );

            req.on('timeout', () => {
                settle({
                    ok: false,
                    offline: true,
                    error: 'Claude-Mem request timed out',
                });
                req.destroy(new Error('Request timed out'));
            });

            req.on('error', (err) => {
                settle({
                    ok: false,
                    offline: true,
                    error: err.message,
                });
            });

            if (bodyPayload !== undefined) {
                req.write(bodyPayload);
            }
            req.end();
        });
    }

    async health(): Promise<ClaudeMemResponse<unknown>> {
        if (!this.enabled) {
            return this.disabledResult();
        }
        return this.requestJson<unknown>('GET', '/api/health', { includeAuth: false });
    }

    async search(params: ClaudeMemSearchParams): Promise<ClaudeMemResponse<ClaudeMemSearchResult>> {
        if (!this.enabled) {
            return this.disabledResult<ClaudeMemSearchResult>();
        }
        const resolved = this.resolveProjectOrError(params.project, params.workspaceDir);
        if (!resolved.project) {
            return { ok: false, offline: false, error: resolved.error };
        }
        const project = resolved.project;

        const qs = new URLSearchParams();
        qs.set('format', 'json');
        qs.set('project', project);
        if (params.query !== undefined && params.query.trim().length > 0) {
            qs.set('query', params.query.trim());
        }
        if (params.obsType !== undefined && params.obsType.trim().length > 0) {
            qs.set('obs_type', params.obsType.trim());
        }
        if (params.resultType !== undefined && params.resultType.trim().length > 0) {
            qs.set('type', params.resultType.trim());
        }
        if (params.limit !== undefined && Number.isFinite(params.limit)) {
            qs.set('limit', String(Math.max(1, Math.floor(params.limit))));
        }
        if (params.offset !== undefined && Number.isFinite(params.offset)) {
            qs.set('offset', String(Math.max(0, Math.floor(params.offset))));
        }

        const res = await this.requestJson<unknown>('GET', `/api/search?${qs.toString()}`, {
            includeAuth: true,
        });
        if (!res.ok) {
            return {
                ok: false,
                offline: res.offline,
                status: res.status,
                error: res.error,
            };
        }

        const payload = res.data;
        if (Array.isArray(payload)) {
            const observations = filterItemsByProject<ClaudeMemRecord>(payload, project);
            return {
                ok: true,
                offline: false,
                status: res.status,
                data: {
                    observations,
                    sessions: [],
                    prompts: [],
                    results: observations,
                    totalResults: observations.length,
                    rawType: 'array',
                },
            };
        }

        if (isRecord(payload)) {
            const observations = filterItemsByProject<ClaudeMemRecord>(payload.observations, project);
            const sessions = filterItemsByProject<ClaudeMemRecord>(payload.sessions, project);
            const prompts = filterItemsByProject<ClaudeMemRecord>(payload.prompts, project);
            const results = filterItemsByProject<ClaudeMemRecord>(payload.results, project);
            const typedCount = observations.length + sessions.length + prompts.length;
            const totalResults = typedCount > 0 ? typedCount : results.length;
            return {
                ok: true,
                offline: false,
                status: res.status,
                data: {
                    observations,
                    sessions,
                    prompts,
                    results: results.length > 0 ? results : observations,
                    totalResults,
                    rawType: 'object',
                },
            };
        }

        return {
            ok: true,
            offline: false,
            status: res.status,
            data: {
                observations: [],
                sessions: [],
                prompts: [],
                results: [],
                totalResults: 0,
                rawType: 'scalar',
            },
        };
    }

    async semanticSearch(params: ClaudeMemSemanticParams): Promise<ClaudeMemResponse<ClaudeMemSearchResult>> {
        if (!this.enabled) {
            return this.disabledResult<ClaudeMemSearchResult>();
        }
        const resolved = this.resolveProjectOrError(params.project, params.workspaceDir);
        if (!resolved.project) {
            return { ok: false, offline: false, error: resolved.error };
        }
        const project = resolved.project;
        const trimmed = (params.query ?? '').trim();

        if (trimmed.length === 0) {
            return {
                ok: true,
                offline: false,
                data: {
                    observations: [],
                    sessions: [],
                    prompts: [],
                    results: [],
                    totalResults: 0,
                    rawType: 'object',
                },
            };
        }

        // Fall back to /api/search for 1-2 code-point queries; never send short q to /api/context/semantic
        if ([...trimmed].length < 3) {
            return this.search({
                query: trimmed,
                project,
                obsType: params.obsType,
                limit: params.limit,
            });
        }

        const body: Record<string, unknown> = {
            q: trimmed,
            project,
        };
        if (params.obsType !== undefined && params.obsType.trim().length > 0) {
            body.obs_type = params.obsType.trim();
        }
        if (params.limit !== undefined && Number.isFinite(params.limit)) {
            body.limit = Math.max(1, Math.floor(params.limit));
        }

        const res = await this.requestJson<unknown>('POST', '/api/context/semantic', {
            body,
            includeAuth: true,
        });
        if (!res.ok) {
            return {
                ok: false,
                offline: res.offline,
                status: res.status,
                error: res.error,
            };
        }

        const payload = res.data;
        if (Array.isArray(payload)) {
            const observations = filterItemsByProject<ClaudeMemRecord>(payload, project);
            return {
                ok: true,
                offline: false,
                status: res.status,
                data: {
                    observations,
                    sessions: [],
                    prompts: [],
                    results: observations,
                    totalResults: observations.length,
                    rawType: 'array',
                },
            };
        }

        if (isRecord(payload)) {
            const observations = filterItemsByProject<ClaudeMemRecord>(payload.observations, project);
            const sessions = filterItemsByProject<ClaudeMemRecord>(payload.sessions, project);
            const prompts = filterItemsByProject<ClaudeMemRecord>(payload.prompts, project);
            const results = filterItemsByProject<ClaudeMemRecord>(payload.results ?? payload.items, project);
            const typedCount = observations.length + sessions.length + prompts.length;
            const totalResults = typedCount > 0 ? typedCount : results.length;
            return {
                ok: true,
                offline: false,
                status: res.status,
                data: {
                    observations,
                    sessions,
                    prompts,
                    results: results.length > 0 ? results : observations,
                    totalResults,
                    rawType: 'object',
                },
            };
        }

        return {
            ok: true,
            offline: false,
            status: res.status,
            data: {
                observations: [],
                sessions: [],
                prompts: [],
                results: [],
                totalResults: 0,
                rawType: 'scalar',
            },
        };
    }

    async timeline(params: ClaudeMemTimelineParams): Promise<ClaudeMemResponse<ClaudeMemTimelineResult>> {
        if (!this.enabled) {
            return this.disabledResult<ClaudeMemTimelineResult>();
        }
        const resolved = this.resolveProjectOrError(params.project, params.workspaceDir);
        if (!resolved.project) {
            return { ok: false, offline: false, error: resolved.error };
        }
        const project = resolved.project;

        const hasAnchor = params.anchor !== undefined && String(params.anchor).trim().length > 0;
        const hasQuery = params.query !== undefined && params.query.trim().length > 0;
        if (hasAnchor === hasQuery) {
            return {
                ok: false,
                offline: false,
                error: 'Timeline requires exactly one of anchor or query (XOR)',
            };
        }

        const qs = new URLSearchParams();
        qs.set('project', project);
        if (hasAnchor) {
            qs.set('anchor', String(params.anchor).trim());
        } else if (hasQuery && params.query) {
            qs.set('query', params.query.trim());
        }
        if (params.depthBefore !== undefined && Number.isFinite(params.depthBefore)) {
            qs.set('depth_before', String(Math.max(0, Math.floor(params.depthBefore))));
        }
        if (params.depthAfter !== undefined && Number.isFinite(params.depthAfter)) {
            qs.set('depth_after', String(Math.max(0, Math.floor(params.depthAfter))));
        }

        const res = await this.requestJson<unknown>('GET', `/api/timeline?${qs.toString()}`, {
            includeAuth: true,
        });
        if (!res.ok) {
            return {
                ok: false,
                offline: res.offline,
                status: res.status,
                error: res.error,
            };
        }

        const payload = res.data;
        if (isRecord(payload) && payload.isError === true) {
            return {
                ok: false,
                offline: false,
                status: res.status,
                error: 'Claude-Mem timeline returned an error response',
            };
        }

        const { items, observationIds } = extractTimelineData(payload, project);

        return {
            ok: true,
            offline: false,
            status: res.status,
            data: {
                items,
                observationIds,
                raw: payload,
            },
        };
    }

    async getObservationsBatch(params: ClaudeMemBatchParams): Promise<ClaudeMemResponse<ClaudeMemRecord[]>> {
        if (!this.enabled) {
            return this.disabledResult<ClaudeMemRecord[]>();
        }
        const resolved = this.resolveProjectOrError(params.project, params.workspaceDir);
        if (!resolved.project) {
            return { ok: false, offline: false, error: resolved.error };
        }
        const project = resolved.project;

        if (!Array.isArray(params.ids) || params.ids.length === 0) {
            return { ok: true, offline: false, data: [] };
        }

        const res = await this.requestJson<unknown>('POST', '/api/observations/batch', {
            body: {
                ids: params.ids,
                project,
                countAccess: false,
            },
            includeAuth: true,
        });
        if (!res.ok) {
            return {
                ok: false,
                offline: res.offline,
                status: res.status,
                error: res.error,
            };
        }

        const payload = res.data;
        const rawList = Array.isArray(payload)
            ? payload
            : isRecord(payload) && Array.isArray(payload.observations)
                ? payload.observations
                : [];

        return {
            ok: true,
            offline: false,
            status: res.status,
            data: filterItemsByProject<ClaudeMemRecord>(rawList, project),
        };
    }

    async saveMemory(params: ClaudeMemSaveParams): Promise<ClaudeMemResponse<ClaudeMemSaveResult>> {
        if (!this.enabled) {
            return this.disabledResult<ClaudeMemSaveResult>();
        }
        if (!this.allowSave) {
            return {
                ok: false,
                offline: false,
                error: 'Saving to Claude-Mem is disabled by default (allowSave=false)',
                data: { saved: false },
            };
        }

        const resolved = this.resolveProjectOrError(params.project, params.workspaceDir);
        if (!resolved.project) {
            return { ok: false, offline: false, error: resolved.error, data: { saved: false } };
        }
        const project = resolved.project;

        const cleanText = redactSecretText(params.text ?? '').trim();
        if (cleanText.length === 0) {
            return {
                ok: false,
                offline: false,
                error: 'Refusing to save empty content after redaction',
                data: { saved: false },
            };
        }

        const body: Record<string, unknown> = {
            text: cleanText,
            project,
        };
        if (params.title !== undefined) {
            const cleanTitle = redactSecretText(params.title).trim();
            if (cleanTitle.length > 0) {
                body.title = cleanTitle;
            }
        }
        if (params.metadata !== undefined) {
            body.metadata = redactMetadataValue(params.metadata);
        }

        const res = await this.requestJson<unknown>('POST', '/api/memory/save', {
            body,
            includeAuth: true,
        });
        if (!res.ok) {
            return {
                ok: false,
                offline: res.offline,
                status: res.status,
                error: res.error,
                data: { saved: false },
            };
        }

        const payload = res.data;
        if (
            isRecord(payload) &&
            (payload.success === false || payload.saved === false || payload.ok === false)
        ) {
            return {
                ok: false,
                offline: false,
                status: res.status,
                error: 'Claude-Mem worker refused save request',
                data: { saved: false, raw: payload },
            };
        }

        return {
            ok: true,
            offline: false,
            status: res.status,
            data: { saved: true, raw: payload },
        };
    }
}

export interface ClaudeMemHostSettings {
    enabled: boolean;
    workerUrl: string;
    project: string;
    allowSave: boolean;
    allowRemote: boolean;
}

export function createClaudeMemClientFromConfig(
    settings: ClaudeMemHostSettings,
    workspaceDir?: string,
    token: string | undefined = process.env.CLAUDE_MEM_TOKEN,
): ClaudeMemClient {
    const trimmedProject = settings.project.trim();
    return new ClaudeMemClient({
        enabled: settings.enabled === true,
        workerUrl: settings.workerUrl,
        project: trimmedProject.length > 0 ? trimmedProject : undefined,
        workspaceDir,
        token,
        allowSave: settings.allowSave === true,
        allowRemote: settings.allowRemote === true,
    });
}

export async function checkClaudeMemStatus(
    settings: ClaudeMemHostSettings,
    workspaceDir?: string,
): Promise<ClaudeMemResponse<unknown>> {
    if (!settings.enabled) {
        return {
            ok: false,
            offline: false,
            disabled: true,
            error: 'Claude-Mem integration is disabled',
        };
    }
    const client = createClaudeMemClientFromConfig(settings, workspaceDir);
    return client.health();
}
