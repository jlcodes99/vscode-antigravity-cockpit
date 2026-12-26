import * as http from 'http';
import * as net from 'net';
import * as vscode from 'vscode';
import {
    CLAUDE_MEM_MCP_PRESETS,
    CLAUDE_MEM_USER_AGENT,
    ClaudeMemClient,
    checkClaudeMemStatus,
    deriveWorkspaceProjectId,
    isLoopbackHostname,
    redactMetadataValue,
    redactSecretText,
    resolveClaudeMemProject,
    stripPrivateTags,
    validateWorkerUrl,
} from './claude_mem';
import { configService } from '../shared/config_service';
import * as pkg from '../../package.json';
import * as fs from 'fs';
import * as path from 'path';

interface RecordedRequest {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
}

async function withMockServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
    fn: (baseUrl: string, requests: RecordedRequest[]) => Promise<void>,
): Promise<void> {
    const requests: RecordedRequest[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            requests.push({
                method: req.method ?? '',
                url: req.url ?? '',
                headers: req.headers,
                body,
            });
            handler(req, res, body);
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
        await fn(baseUrl, requests);
    } finally {
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
        });
    }
}

async function getUnusedPort(): Promise<number> {
    const srv = net.createServer();
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    return port;
}

describe('claude_mem service', () => {
    it('exposes disabled-by-default VS Code configuration and pinned MCP presets', () => {
        const getConfigurationSpy = jest.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
            get: <T>(_key: string, defaultValue?: T) => defaultValue as T,
            has: () => false,
            inspect: () => undefined,
            update: jest.fn(async () => undefined),
        } as unknown as vscode.WorkspaceConfiguration);
        try {
            const cfg = configService.getConfig();
            expect(cfg.claudeMem.enabled).toBe(false);
            expect(cfg.claudeMem.allowSave).toBe(false);
            expect(cfg.claudeMem.allowRemote).toBe(false);
            expect(cfg.claudeMem.workerUrl).toBe('http://127.0.0.1:37777');
        } finally {
            getConfigurationSpy.mockRestore();
        }

        const props = pkg.contributes.configuration.properties;
        expect(props['agCockpit.claudeMem.enabled'].default).toBe(false);
        expect(props['agCockpit.claudeMem.allowSave'].default).toBe(false);
        expect(props['agCockpit.claudeMem.allowRemote'].default).toBe(false);
        expect(
            pkg.contributes.commands.some((cmd) => cmd.command === 'agCockpit.claudeMemStatus'),
        ).toBe(true);
        const extensionSource = fs.readFileSync(path.join(__dirname, '..', 'extension.ts'), 'utf8');
        expect(extensionSource).toContain("vscode.commands.registerCommand('agCockpit.claudeMemStatus'");
        expect(extensionSource).toContain('checkClaudeMemStatus');

        expect(CLAUDE_MEM_MCP_PRESETS.localStdio.command).toBe('npx');
        expect(CLAUDE_MEM_MCP_PRESETS.localStdio.args).toEqual(['-y', 'claude-mem@17.18.1', 'mcp']);
        expect(CLAUDE_MEM_MCP_PRESETS.hostedHttp.url).toBe('https://cmem.ai/api/mcp');
        expect(CLAUDE_MEM_MCP_PRESETS.hostedHttp.oauth.registrationEndpoint).toBe('https://cmem.ai/oauth/register');
    });

    it('short-circuits all requests with zero network calls when disabled by default', async () => {
        let hitCount = 0;
        await withMockServer(
            (_req, res) => {
                hitCount++;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{"ok":true}');
            },
            async (baseUrl) => {
                const client = new ClaudeMemClient({ workerUrl: baseUrl, project: 'proj-a' });
                expect((await client.health()).disabled).toBe(true);
                expect((await client.search({ query: 'test' })).disabled).toBe(true);
                expect((await client.semanticSearch({ query: 'semantic' })).disabled).toBe(true);
                expect((await client.timeline({ query: 'test' })).disabled).toBe(true);
                expect((await client.getObservationsBatch({ ids: [1] })).disabled).toBe(true);
                expect((await client.saveMemory({ text: 'hello' })).disabled).toBe(true);
                expect(
                    (
                        await checkClaudeMemStatus({
                            enabled: false,
                            workerUrl: baseUrl,
                            project: '',
                            allowSave: false,
                            allowRemote: false,
                        })
                    ).disabled,
                ).toBe(true);
                expect(hitCount).toBe(0);

                const enabledStatus = await checkClaudeMemStatus(
                    {
                        enabled: true,
                        workerUrl: baseUrl,
                        project: '',
                        allowSave: false,
                        allowRemote: false,
                    },
                    '/tmp/cockpit-ws',
                );
                expect(enabledStatus.ok).toBe(true);
                expect(hitCount).toBe(1);
            },
        );
    });

    it('enforces loopback-only URL validation and https for opted-in remote URLs', () => {
        expect(isLoopbackHostname('localhost')).toBe(true);
        expect(isLoopbackHostname('127.0.0.1')).toBe(true);
        expect(isLoopbackHostname('127.42.0.1')).toBe(true);
        expect(isLoopbackHostname('::1')).toBe(true);
        expect(isLoopbackHostname('::ffff:127.0.0.1')).toBe(true);
        expect(isLoopbackHostname('::ffff:7f00:1')).toBe(true);
        expect(isLoopbackHostname('example.com')).toBe(false);

        expect(() => validateWorkerUrl('http://127.0.0.1:37777')).not.toThrow();
        expect(() => validateWorkerUrl('http://[::1]:37777')).not.toThrow();
        expect(() => validateWorkerUrl('http://[::ffff:127.0.0.1]:37777')).not.toThrow();
        expect(() => validateWorkerUrl('https://remote.example.com', false)).toThrow();
        expect(() => validateWorkerUrl('http://remote.example.com', true)).toThrow();
        expect(() => validateWorkerUrl('https://remote.example.com', true)).not.toThrow();
        expect(() => validateWorkerUrl('http://user:pass@127.0.0.1:37777')).toThrow();
        expect(() => validateWorkerUrl('http://127.0.0.1:37777\r\n')).toThrow();
    });

    it('enforces fail-closed project isolation and deterministic workspace derivation', () => {
        expect(() => resolveClaudeMemProject({})).toThrow();
        expect(() => resolveClaudeMemProject({ requestedProject: '' })).toThrow();
        expect(() => resolveClaudeMemProject({ requestedProject: '   ' })).toThrow();
        expect(() =>
            resolveClaudeMemProject({
                configuredProject: 'proj-a',
                requestedProject: '   ',
                workspaceDir: '/tmp/my workspace',
            }),
        ).toThrow();
        expect(() =>
            resolveClaudeMemProject({
                configuredProject: '   ',
                workspaceDir: '/tmp/my workspace',
            }),
        ).toThrow();
        expect(() => resolveClaudeMemProject({ requestedProject: 'bad\nproject' })).toThrow();

        const prevEnvProject = process.env.CLAUDE_MEM_PROJECT;
        try {
            process.env.CLAUDE_MEM_PROJECT = '   ';
            expect(() =>
                resolveClaudeMemProject({ workspaceDir: '/tmp/my workspace' }),
            ).toThrow();

            process.env.CLAUDE_MEM_PROJECT = 'env-locked';
            expect(resolveClaudeMemProject({ workspaceDir: '/tmp/my workspace' })).toBe('env-locked');
            expect(() => resolveClaudeMemProject({ requestedProject: 'other-proj' })).toThrow();
        } finally {
            if (prevEnvProject === undefined) {
                delete process.env.CLAUDE_MEM_PROJECT;
            } else {
                process.env.CLAUDE_MEM_PROJECT = prevEnvProject;
            }
        }

        const derived = deriveWorkspaceProjectId('/tmp/my workspace');
        expect(derived).toMatch(/^my-workspace-[0-9a-f]{8}$/);
        expect(deriveWorkspaceProjectId('/tmp/my workspace')).toBe(derived);

        expect(
            resolveClaudeMemProject({
                configuredProject: 'locked-proj',
                requestedProject: 'locked-proj',
            }),
        ).toBe('locked-proj');
        expect(() =>
            resolveClaudeMemProject({
                configuredProject: 'locked-proj',
                requestedProject: 'other-proj',
            }),
        ).toThrow();
    });

    it('strips <private> tags in linear time and redacts secrets across text, title, and metadata', () => {
        expect(
            stripPrivateTags('keep <private>secret</private> <PRIVATE a=">">x<private>y</private>z</PRIVATE> end'),
        ).toBe('keep   end');
        expect(stripPrivateTags('a </private> b <private>unclosed')).toBe('a  b ');

        // 5,000 malformed <private tokens in < 10ms
        const adversarial = '<private '.repeat(5000);
        const start = performance.now();
        const cleaned = stripPrivateTags(adversarial);
        const elapsedMs = performance.now() - start;
        expect(cleaned).toBe('');
        expect(elapsedMs).toBeLessThan(10);

        const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
        const raw = `bearer abc.def-123 sk-test1234567890abcd ghp_1234567890abcdef1234 github_pat_1234567890abcdef1234 AIzaSyD1234567890abcdefghij AKIA1234567890ABCDEF xoxb-1234567890-abcdef ${pem}`;
        const redacted = redactSecretText(raw);
        expect(redacted).not.toContain('abc.def-123');
        expect(redacted).not.toContain('sk-test1234567890abcd');
        expect(redacted).not.toContain('ghp_1234567890abcdef1234');
        expect(redacted).not.toContain('github_pat_1234567890abcdef1234');
        expect(redacted).not.toContain('AIzaSyD1234567890abcdefghij');
        expect(redacted).not.toContain('AKIA1234567890ABCDEF');
        expect(redacted).not.toContain('xoxb-1234567890-abcdef');
        expect(redacted).not.toContain('MIIEpAIBAAKCAQEA');

        const bearerKey = 'Bearer mySecretToken123';
        const meta = redactMetadataValue({
            [bearerKey]: 'sk-proj1234567890abcdef',
            nested: ['AIzaSyD1234567890abcdefghij', '<private>hidden</private>visible'],
        }) as Record<string, unknown>;
        expect(Object.keys(meta)[0]).toBe('Bearer [REDACTED]');
        expect(meta['Bearer [REDACTED]']).toBe('[REDACTED_SECRET]');
        expect(meta.nested).toEqual(['[REDACTED_SECRET]', 'visible']);
    });

    it('enforces health no-auth, User-Agent, no browser headers, and verified search/semantic/timeline/batch/save routes', async () => {
        await withMockServer(
            (req, res, body) => {
                const url = new URL(req.url ?? '/', 'http://127.0.0.1');
                if (url.pathname === '/api/health') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ok' }));
                    return;
                }
                if (url.pathname === '/api/search') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            observations: [
                                { id: 1, project: 'proj-a', text: 'obs a' },
                                { id: 2, project: 'proj-b', text: 'leak b' },
                                { id: 3, project: null, text: 'null proj' },
                            ],
                            sessions: [{ id: 's1', project: 'proj-a' }],
                            prompts: [{ id: 'p1', project: 'proj-a' }, { id: 'p2' }],
                        }),
                    );
                    return;
                }
                if (url.pathname === '/api/context/semantic') {
                    const parsed = JSON.parse(body) as { q?: string; project?: string };
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            results: [
                                { id: 10, project: parsed.project, text: `match:${parsed.q}` },
                                { id: 11, project: 'other', text: 'cross-project' },
                            ],
                        }),
                    );
                    return;
                }
                if (url.pathname === '/api/timeline') {
                    if (url.searchParams.get('query') === 'err') {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ isError: true, content: [{ text: 'boom' }] }));
                        return;
                    }
                    if (url.searchParams.get('query') === 'mcp-content') {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(
                            JSON.stringify({
                                content: [
                                    {
                                        type: 'text',
                                        text: '### User Prompt #12\n- Observation #44: fixed auth\n- #45: added tests',
                                    },
                                    {
                                        type: 'text',
                                        project: 'other-proj',
                                        id: 99,
                                        text: 'Observation #99: cross-project',
                                    },
                                ],
                            }),
                        );
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            observations: [
                                {
                                    project: 'proj-a',
                                    text: 'User Prompt #12\nObservation #44\nObservation #45',
                                },
                                {
                                    project: 'proj-b',
                                    text: 'Observation #99',
                                },
                            ],
                        }),
                    );
                    return;
                }
                if (url.pathname === '/api/observations/batch') {
                    const parsed = JSON.parse(body) as { countAccess?: boolean; project?: string };
                    expect(parsed.countAccess).toBe(false);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify([
                            { id: 44, project: parsed.project, text: 'detail 44' },
                            { id: 99, project: 'other', text: 'leak 99' },
                        ]),
                    );
                    return;
                }
                if (url.pathname === '/api/memory/save') {
                    const parsed = JSON.parse(body) as { text: string };
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    if (parsed.text === 'refuse-me') {
                        res.end(JSON.stringify({ success: false }));
                        return;
                    }
                    res.end(JSON.stringify({ success: true, id: 77 }));
                    return;
                }
                res.writeHead(404);
                res.end('{}');
            },
            async (baseUrl, requests) => {
                const client = new ClaudeMemClient({
                    enabled: true,
                    workerUrl: baseUrl,
                    project: 'proj-a',
                    token: 'secret-tok',
                    allowSave: true,
                });

                // 1. /api/health sends NO auth headers
                const health = await client.health();
                expect(health.ok).toBe(true);
                const healthReq = requests[0];
                expect(healthReq.headers['user-agent']).toBe(CLAUDE_MEM_USER_AGENT);
                expect(healthReq.headers['x-claude-mem-token']).toBeUndefined();
                expect(healthReq.headers.authorization).toBeUndefined();
                expect(healthReq.headers.origin).toBeUndefined();
                expect(healthReq.headers.referer).toBeUndefined();

                // 2. /api/search?format=json maps obs_type & type, filters project, counts totalResults
                const search = await client.search({
                    query: 'quota',
                    obsType: 'decision',
                    resultType: 'observations',
                    limit: 5,
                    offset: 0,
                });
                expect(search.ok).toBe(true);
                expect(search.data?.observations).toHaveLength(1);
                expect(search.data?.sessions).toHaveLength(1);
                expect(search.data?.prompts).toHaveLength(1);
                expect(search.data?.totalResults).toBe(3);
                expect(requests[1].url).toContain('format=json');
                expect(requests[1].url).toContain('obs_type=decision');
                expect(requests[1].url).toContain('type=observations');
                expect(requests[1].headers['x-claude-mem-token']).toBe('secret-tok');
                expect(requests[1].headers.authorization).toBe('Bearer secret-tok');

                // 3. Semantic: blank short-circuit, 2-char fallback to /api/search, >=3 char POST /api/context/semantic
                const blankSem = await client.semanticSearch({ query: '   ' });
                expect(blankSem.ok).toBe(true);
                expect(blankSem.data?.totalResults).toBe(0);
                expect(requests).toHaveLength(2);

                const shortSem = await client.semanticSearch({ query: 'ab' });
                expect(shortSem.ok).toBe(true);
                expect(requests[2].url).toContain('/api/search?');

                // 2 Unicode code points (4 UTF-16 code units) must still fall back to /api/search
                const emojiSem = await client.semanticSearch({ query: '🚀🔥' });
                expect(emojiSem.ok).toBe(true);
                expect(requests[3].url).toContain('/api/search?');

                const fullSem = await client.semanticSearch({ query: 'abc' });
                expect(fullSem.ok).toBe(true);
                expect(fullSem.data?.totalResults).toBe(1);
                expect(requests[4].url).toBe('/api/context/semantic');
                expect(JSON.parse(requests[4].body)).toEqual({ q: 'abc', project: 'proj-a' });

                // Explicit empty/whitespace project must fail closed with 0 HTTP requests
                const beforeEmptyProj = requests.length;
                expect((await client.search({ query: 'quota', project: '   ' })).ok).toBe(false);
                expect(requests).toHaveLength(beforeEmptyProj);

                const prevEnvProj = process.env.CLAUDE_MEM_PROJECT;
                try {
                    process.env.CLAUDE_MEM_PROJECT = '   ';
                    expect((await client.search({ query: 'quota' })).ok).toBe(false);
                    expect(requests).toHaveLength(beforeEmptyProj);
                } finally {
                    if (prevEnvProj === undefined) {
                        delete process.env.CLAUDE_MEM_PROJECT;
                    } else {
                        process.env.CLAUDE_MEM_PROJECT = prevEnvProj;
                    }
                }

                // 4. Timeline: XOR check, isError check, MCP content extraction, User Prompt #n ignore, project isolation
                const badXor = await client.timeline({ anchor: 1, query: 'x' });
                expect(badXor.ok).toBe(false);
                const errTimeline = await client.timeline({ query: 'err' });
                expect(errTimeline.ok).toBe(false);
                const mcpTimeline = await client.timeline({ query: 'mcp-content' });
                expect(mcpTimeline.ok).toBe(true);
                expect(mcpTimeline.data?.observationIds).toEqual(['44', '45']);
                const okTimeline = await client.timeline({ anchor: 44 });
                expect(okTimeline.ok).toBe(true);
                expect(okTimeline.data?.observationIds).toEqual(['44', '45']);

                // 5. Observations batch: countAccess: false + project filter
                const batch = await client.getObservationsBatch({ ids: [44, 99] });
                expect(batch.ok).toBe(true);
                expect(batch.data).toHaveLength(1);
                expect(batch.data?.[0].id).toBe(44);

                // 6. Save: refuse empty after redaction, check 2xx refusal flags
                const beforeSaveCount = requests.length;
                const emptyAfterRedact = await client.saveMemory({ text: '<private>secret</private>' });
                expect(emptyAfterRedact.ok).toBe(false);
                expect(requests).toHaveLength(beforeSaveCount);

                const refused = await client.saveMemory({ text: 'refuse-me' });
                expect(refused.ok).toBe(false);
                expect(refused.data?.saved).toBe(false);

                const saved = await client.saveMemory({
                    text: 'hello <private>hidden</private> sk-proj1234567890abcdef',
                    title: 'Bearer tok12345',
                    metadata: { apiKey: 'AIzaSyD1234567890abcdefghij' },
                });
                expect(saved.ok).toBe(true);
                expect(saved.data?.saved).toBe(true);
                const saveBody = JSON.parse(requests[requests.length - 1].body) as {
                    text: string;
                    title: string;
                    metadata: Record<string, string>;
                };
                expect(saveBody.text).toBe('hello  [REDACTED_SECRET]');
                expect(saveBody.title).toBe('Bearer [REDACTED]');
                expect(saveBody.metadata.apiKey).toBe('[REDACTED_SECRET]');
            },
        );
    });

    it('refuses HTTP 3xx redirects, enforces maxResponseBytes and Content-Length checks, and handles offline/truncated streams', async () => {
        // Redirect refusal
        await withMockServer(
            (_req, res) => {
                res.writeHead(302, { Location: 'http://127.0.0.1:9999/evil' });
                res.end();
            },
            async (baseUrl) => {
                const client = new ClaudeMemClient({ enabled: true, workerUrl: baseUrl, project: 'p' });
                const res = await client.health();
                expect(res.ok).toBe(false);
                expect(res.status).toBe(302);
            },
        );

        // Response cap
        await withMockServer(
            (_req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ pad: 'x'.repeat(2048) }));
            },
            async (baseUrl) => {
                const client = new ClaudeMemClient({
                    enabled: true,
                    workerUrl: baseUrl,
                    project: 'p',
                    maxResponseBytes: 256,
                });
                const res = await client.health();
                expect(res.ok).toBe(false);
                expect(res.error).toContain('exceeds limit');
            },
        );

        // Truncated stream (Content-Length mismatch / premature socket close)
        const rawServer = net.createServer((socket) => {
            socket.once('data', () => {
                socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"ok":');
                socket.destroy();
            });
        });
        await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', () => resolve()));
        const rawPort = (rawServer.address() as net.AddressInfo).port;
        try {
            const client = new ClaudeMemClient({
                enabled: true,
                workerUrl: `http://127.0.0.1:${rawPort}`,
                project: 'p',
            });
            const res = await client.health();
            expect(res.ok).toBe(false);
            expect(res.offline).toBe(true);
        } finally {
            await new Promise<void>((resolve) => rawServer.close(() => resolve()));
        }

        // Offline worker + failed semantic fallback propagation
        const unusedPort = await getUnusedPort();
        const offlineClient = new ClaudeMemClient({
            enabled: true,
            workerUrl: `http://127.0.0.1:${unusedPort}`,
            project: 'p',
        });
        const offlineSemantic = await offlineClient.semanticSearch({ query: 'a' });
        expect(offlineSemantic.ok).toBe(false);
        expect(offlineSemantic.offline).toBe(true);
    });
});
