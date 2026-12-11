import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Actor } from '@harness/contracts';
import { BFF_HARNESS_TIMEOUT_MS_DEFAULT, HttpBffHarnessTransport, redactSecrets, type BffHarnessTransport, type BffStreamResponse } from './transport.js';
import { HttpPlaneSessionVerifier, type PlaneIdentity, type PlaneSessionVerifier } from './plane.js';
import { BFF_SESSION_HEADER, BFF_SESSION_TTL_SECONDS, cookieValue, isSameOrigin, parseTenantMap, signSession, verifySession, type BffTokenPayload } from './session.js';

export interface BffTrialGuardrails {
  /** Harness project IDs protected from mutations by non-admin accounts (side-chat remains allowed). */
  readonlyProjectIds?: readonly string[];
  /** Harness team IDs protected from mutations by non-admin accounts. */
  readonlyTeamIds?: readonly string[];
  /** Harness member IDs protected from mutations by non-admin accounts. */
  readonlyMemberIds?: readonly string[];
  /** Plane user IDs exempt from trial read-only guardrails and isolation filters. */
  adminActorIds?: readonly string[];
  /** When true, non-admin actors only list/access their Plane-authorized or self-owned projects. */
  isolateProjects?: boolean;
}

export interface BffOptions {
  signingKey: string;
  tenantMap: Readonly<Record<string, string>>;
  plane: PlaneSessionVerifier;
  harness: Readonly<Record<string, BffHarnessTransport>>;
  ttlSeconds?: number;
  allowedOrigins?: readonly string[];
  /** Extra secret values (internal service tokens) stripped from proxied responses. */
  secrets?: readonly string[];
  trialGuardrails?: BffTrialGuardrails;
  now?: () => number;
}

interface Authenticated {
  payload: BffTokenPayload;
  identity: PlaneIdentity;
  actor: Actor;
}

const noStore = (reply: FastifyReply): FastifyReply => reply.header('cache-control', 'no-store');
const fail = (reply: FastifyReply, status: number, error: string): FastifyReply => noStore(reply).code(status).send({ error });
const deny = (reply: FastifyReply, status: number, error: string): null => {
  void fail(reply, status, error);
  return null;
};

const bearer = (request: FastifyRequest): string => {
  const header = request.headers.authorization;
  return typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : '';
};

const originAllowed = (request: FastifyRequest, allowed: readonly string[]): boolean =>
  isSameOrigin(request.headers.origin, request.headers.host, request.protocol, allowed);

export function registerBff(app: FastifyInstance, options: BffOptions): void {
  const ttlSeconds = options.ttlSeconds ?? BFF_SESSION_TTL_SECONDS;
  const allowedOrigins = options.allowedOrigins ?? [];
  const now = options.now ?? Date.now;
  const secrets = [...(options.secrets ?? []), options.signingKey];
  const readonlyProjectIds = new Set(options.trialGuardrails?.readonlyProjectIds ?? []);
  const readonlyTeamIds = new Set(options.trialGuardrails?.readonlyTeamIds ?? []);
  const readonlyMemberIds = new Set(options.trialGuardrails?.readonlyMemberIds ?? []);
  const adminActorIds = new Set(options.trialGuardrails?.adminActorIds ?? []);
  const isolateProjects = options.trialGuardrails?.isolateProjects === true;
  const isAdmin = (actorId: string): boolean => adminActorIds.has(actorId);
  const TRIAL_READONLY_MESSAGE =
    '该预制示范项目与示范团队已开启只读保护，方便每位体验者完整浏览。欢迎前往「+ 新对话」或「+ 新建项目」创建属于你自己的项目体验完整协作闭环！';

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/bff/')) reply.header('cache-control', 'no-store');
  });

  const identityCache = new Map<string, { at: number; identity: PlaneIdentity }>();
  const identityInflight = new Map<string, Promise<PlaneIdentity | null>>();

  const authenticate = async (request: FastifyRequest, reply: FastifyReply): Promise<Authenticated | null> => {
    const method = request.method.toUpperCase();
    const mutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    if (mutating) {
      if (!originAllowed(request, allowedOrigins)) return deny(reply, 403, 'bff_origin_forbidden');
      const marker = request.headers[BFF_SESSION_HEADER];
      if (typeof marker !== 'string' || !marker.trim()) return deny(reply, 403, 'bff_csrf_header_required');
    } else if (request.headers.origin && !originAllowed(request, allowedOrigins)) {
      return deny(reply, 403, 'bff_origin_forbidden');
    }

    const token = bearer(request);
    if (!token) return deny(reply, 401, 'bff_token_required');
    const payload = verifySession(token, options.signingKey, now());
    if (!payload) return deny(reply, 401, 'bff_token_invalid');

    const sessionId = cookieValue(request.headers.cookie, 'session-id');
    if (!sessionId) return deny(reply, 401, 'bff_session_required');
    let identity: PlaneIdentity | null;
    try {
      // Every proxied call re-verified the Plane session, so one throttled Plane response turned into
      // 503s all over the UI. A 30s cache + in-flight deduplication prevents burst stampedes on tab mount.
      const cachedIdentity = identityCache.get(sessionId);
      if (cachedIdentity && Date.now() - cachedIdentity.at < 30_000) {
        identity = cachedIdentity.identity;
      } else {
        let pending = identityInflight.get(sessionId);
        if (!pending) {
          pending = options.plane.verify(sessionId).finally(() => {
            identityInflight.delete(sessionId);
          });
          identityInflight.set(sessionId, pending);
        }
        identity = await pending;
        if (identity) {
          if (identityCache.size > 500) identityCache.clear();
          identityCache.set(sessionId, { at: Date.now(), identity });
        }
      }
    } catch {
      return deny(reply, 503, 'bff_identity_unavailable');
    }
    if (!identity) return deny(reply, 401, 'bff_session_revoked');

    const tenant = options.tenantMap[identity.workspace_slug];
    if (!tenant) return deny(reply, 403, 'bff_tenant_unmapped');
    if (tenant !== payload.tenant || identity.user_id !== payload.actor_id) return deny(reply, 401, 'bff_session_mismatch');

    const live = new Set(identity.projects.filter(project => project !== '*'));
    const projects = payload.projects.filter(project => project !== '*' && live.has(project));
    const actor: Actor = {
      tenant,
      id: identity.user_id,
      role: identity.role,
      projects,
      canApprove: payload.can_approve && identity.can_approve,
    };
    return { payload, identity, actor };
  };

  app.post('/bff/session', async (request, reply) => {
    if (!originAllowed(request, allowedOrigins)) return fail(reply, 403, 'bff_origin_forbidden');
    const marker = request.headers[BFF_SESSION_HEADER];
    if (typeof marker !== 'string' || !marker.trim()) return fail(reply, 403, 'bff_csrf_header_required');
    const sessionId = cookieValue(request.headers.cookie, 'session-id');
    if (!sessionId) return fail(reply, 401, 'bff_session_required');

    let identity: PlaneIdentity | null;
    try {
      identity = await options.plane.verify(sessionId);
    } catch {
      return fail(reply, 503, 'bff_identity_unavailable');
    }
    if (!identity) return fail(reply, 401, 'bff_session_revoked');

    const tenant = options.tenantMap[identity.workspace_slug];
    if (!tenant) return fail(reply, 403, 'bff_tenant_unmapped');
    if (identity.projects.includes('*')) return fail(reply, 403, 'bff_scope_wildcard_forbidden');

    const actor: Actor = {
      tenant,
      id: identity.user_id,
      role: identity.role,
      projects: [...new Set(identity.projects)],
      // Workspace members may open new projects; Plane stays the authority and rejects with 403 if not.
      canCreateProjects: true,
      canApprove: identity.can_approve,
    };
    const session = signSession(actor, options.signingKey, ttlSeconds, now());
    return noStore(reply).send({ token: session.token, expires_at: session.expires_at, actor: session.actor });
  });

  app.get('/bff/capabilities', async (request, reply) => {
    const authenticated = await authenticate(request, reply);
    if (!authenticated) return reply;
    const { actor, payload } = authenticated;
    const canApprove = actor.canApprove && actor.projects.length > 0;
    return noStore(reply).send({
      actor_id: actor.id,
      tenant: actor.tenant,
      projects: actor.projects,
      can_approve: canApprove,
      expires_at: new Date(payload.exp * 1000).toISOString(),
      capabilities: {
        read_projects: actor.projects,
        approve: canApprove,
        create_project: actor.projects.includes('*'),
        proxy_harness: true,
      },
    });
  });

  const scopedProjectId = (path: string): string | null => {
    const match = /^\/(?:internal\/)?(projects|policies)\/([^/?]+)/.exec(path);
    return match?.[2] ? decodeURIComponent(match[2]) : null;
  };

  const scopedTeamId = (path: string): string | null => {
    const match = /^\/(?:internal\/)?teams\/([^/?]+)/.exec(path);
    const id = match?.[1] ? decodeURIComponent(match[1]) : null;
    return id && id !== 'directory' ? id : null;
  };

  const scopedMemberId = (path: string): string | null => {
    const match = /^\/(?:internal\/)?members\/([^/?]+)/.exec(path);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  };

  // Whether the tenant owns this harness project (and when trial isolation is active, the caller owns it).
  const visibleCache = new Map<string, { at: number; visible: boolean; ownerId: string | null }>();
  const visibleInflight = new Map<string, Promise<{ visible: boolean; ownerId: string | null }>>();
  const projectVisible = async (
    transport: BffHarnessTransport,
    tenant: string,
    projectId: string,
    actorId: string,
  ): Promise<boolean> => {
    const key = `${tenant}|${projectId}`;
    const cached = visibleCache.get(key);
    let info: { visible: boolean; ownerId: string | null };
    if (cached && Date.now() - cached.at < 30_000) {
      info = { visible: cached.visible, ownerId: cached.ownerId };
    } else {
      let pending = visibleInflight.get(key);
      if (!pending) {
        pending = (async () => {
          let visible = false;
          let ownerId: string | null = null;
          try {
            const response = await transport.forward({
              method: 'GET',
              path: `/internal/projects/${encodeURIComponent(projectId)}`,
              headers: { 'x-harness-tenant': tenant, 'x-harness-actor-id': 'bff', 'x-harness-actor-projects': '*', 'x-harness-actor-can-approve': 'false' },
              body: undefined,
            });
            visible = response.status === 200;
            if (visible && typeof response.body === 'string') {
              try {
                const parsed = JSON.parse(response.body) as { project?: { actor_id?: unknown } };
                ownerId = typeof parsed?.project?.actor_id === 'string' ? parsed.project.actor_id : null;
              } catch {
                ownerId = null;
              }
            }
          } catch {
            visible = false;
          }
          if (visibleCache.size > 1000) visibleCache.clear();
          visibleCache.set(key, { at: Date.now(), visible, ownerId });
          return { visible, ownerId };
        })().finally(() => {
          visibleInflight.delete(key);
        });
        visibleInflight.set(key, pending);
      }
      info = await pending;
    }
    if (!info.visible) return false;
    if (!isolateProjects || isAdmin(actorId) || readonlyProjectIds.has(projectId)) return true;
    return info.ownerId === actorId;
  };

  // Plane project ids (what the browser session authorises) are not harness project ids.
  // Translate through the harness pm-links registry and cache briefly; unresolvable ids drop out (fail-closed).
  const linkCache = new Map<string, { at: number; values: string[] }>();
  const linkInflight = new Map<string, Promise<string[]>>();
  const mapPlaneProjects = async (transport: BffHarnessTransport, tenant: string, planeIds: readonly string[]): Promise<string[]> => {
    if (planeIds.length === 0) return [];
    const key = `${tenant}|${planeIds.join(',')}`;
    const cached = linkCache.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.values;
    let pending = linkInflight.get(key);
    if (!pending) {
      pending = (async () => {
        const slice = planeIds.slice(0, 50);
        const resolved = await Promise.all(
          slice.map(async planeId => {
            try {
              const response = await transport.forward({
                method: 'GET',
                path: `/internal/pm/links?plane_project_id=${encodeURIComponent(planeId)}`,
                headers: { 'x-harness-tenant': tenant, 'x-harness-actor-id': 'bff', 'x-harness-actor-projects': '*', 'x-harness-actor-can-approve': 'false' },
                body: undefined,
              });
              if (response.status !== 200) return null;
              const body = JSON.parse(response.body) as { linked?: boolean; project_id?: string };
              return body.linked === true && typeof body.project_id === 'string' ? body.project_id : null;
            } catch {
              // A missing link is not an error: the project simply is not managed by the harness yet.
              return null;
            }
          }),
        );
        const values = resolved.filter((v): v is string => v !== null);
        if (process.env.BFF_DEBUG_LINKS === 'true') console.error('bff-links', { planeIds: planeIds.length, resolved: values.length });
        if (linkCache.size > 500) linkCache.clear();
        linkCache.set(key, { at: Date.now(), values });
        return values;
      })().finally(() => {
        linkInflight.delete(key);
      });
      linkInflight.set(key, pending);
    }
    return pending;
  };

  app.all('/bff/harness/*', async (request, reply) => {
    const authenticated = await authenticate(request, reply);
    if (!authenticated) return reply;
    const { actor } = authenticated;
    const raw = (request.params as { '*'?: string })['*'] ?? '';
    const suffix = raw.startsWith('/') ? raw : `/${raw}`;
    // The browser calls the public `/v1/*` surface; the harness behind the proxy serves `/internal/*`.
    const publicSuffix = suffix.replace(/^\/v1(?=\/|$)/, '') || '/';
    const pathname = publicSuffix.startsWith('/internal/') || publicSuffix === '/internal' ? publicSuffix : `/internal${publicSuffix}`;
    const rawUrl = request.raw.url ?? request.url;
    const queryIndex = rawUrl.indexOf('?');
    const rawSearch = queryIndex >= 0 ? rawUrl.slice(queryIndex + 1) : '';
    // Conversation/decision reads scope by an explicit `actor_id` query parameter; the browser never
    // sends it, so the BFF adds the verified identity. Other reads keep their strict query schema.
    const needsActorQuery = /^\/internal\/conversations(\/|$)/.test(pathname) || /^\/internal\/decisions\/[^/]+$/.test(pathname);
    const query = new URLSearchParams(rawSearch);
    if (needsActorQuery && !query.has('actor_id')) query.set('actor_id', actor.id);
    const search = query.toString() ? `?${query.toString()}` : '';
    const target = `${pathname}${search}`;

    const transport = options.harness[actor.tenant];
    if (!transport) return fail(reply, 503, 'harness_unavailable');
    if (pathname === '/internal/me') return noStore(reply).send({ tenant: actor.tenant, id: actor.id, role: actor.role, projects: actor.projects, canApprove: actor.canApprove });
    // Harness headers use harness project ids, not Plane's.
    const harnessProjects = await mapPlaneProjects(transport, actor.tenant, actor.projects);
    // A freshly created project has no Plane link yet, so a Plane-link lookup alone would reject it.
    // Fall back to the harness itself: if the tenant owns the project, the call is allowed.
    const projectId = scopedProjectId(pathname);
    if (projectId && !harnessProjects.includes(projectId)) {
      // A Plane id in a harness-shaped path is a routing mistake, never a project the harness owns.
      if (actor.projects.includes(projectId)) return fail(reply, 403, 'project_forbidden');
      const known = await projectVisible(transport, actor.tenant, projectId, actor.id);
      if (!known) return fail(reply, 403, 'project_forbidden');
    }

    const method = request.method.toUpperCase();
    const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    if (isMutating && !isAdmin(actor.id)) {
      const isReadonlySideChat = projectId !== null && /^\/internal\/projects\/[^/]+\/side-chat$/.test(pathname);
      const teamId = scopedTeamId(pathname);
      const memberId = scopedMemberId(pathname);
      if (
        (projectId !== null && readonlyProjectIds.has(projectId) && !isReadonlySideChat) ||
        (teamId !== null && readonlyTeamIds.has(teamId)) ||
        (memberId !== null && readonlyMemberIds.has(memberId))
      ) {
        return noStore(reply).code(403).send({ error: 'trial_preset_readonly', message: TRIAL_READONLY_MESSAGE });
      }
    }
    // Bodyless POSTs (handoff exit, decision confirm) must still carry `actor` + `idempotency_key` so the
    // injection block below can reach them; synthesise the empty JSON object the harness expects.
    if (method === 'POST' && request.body === undefined && /^\/internal\/(?:decisions\/[^/]+\/confirm|conversations\/[^/]+\/handoff\/exit)$/.test(pathname)) {
      request.body = {} as never;
    }
    const incomingContentType = String(request.headers['content-type'] ?? '').toLowerCase();
    const isBinaryBody = incomingContentType.includes('application/octet-stream') && Buffer.isBuffer(request.body);
    const hasBody = request.body !== undefined && method !== 'GET' && method !== 'HEAD';
    let body: string | Uint8Array | undefined = !hasBody
      ? undefined
      : isBinaryBody
        ? (request.body as Buffer)
        : Buffer.isBuffer(request.body)
          ? request.body.toString('utf8')
          : typeof request.body === 'string'
            ? request.body
            : JSON.stringify(request.body);
    // The harness internal surface takes the caller identity in the JSON body (`actor`), not from headers.
    // The BFF is the only place that knows the verified identity, so it injects it here.
    if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (isMutating && !isAdmin(actor.id)) {
            const targetProjectId = typeof parsed.project_id === 'string' ? parsed.project_id : null;
            const targetTeamId = typeof parsed.team_id === 'string' ? parsed.team_id : null;
            if (
              (targetProjectId && readonlyProjectIds.has(targetProjectId)) ||
              (targetTeamId && readonlyTeamIds.has(targetTeamId) && !/^\/internal\/pm\/plane-projects\/intake$/.test(pathname))
            ) {
              return noStore(reply).code(403).send({ error: 'trial_preset_readonly', message: TRIAL_READONLY_MESSAGE });
            }
          }
          let changed = false;
          if (parsed.actor === undefined) {
            // Project scope is the whole tenant by default; when trial isolation is active for non-admin accounts,
            // scope Superagent/conversation routing to only their own mutable projects so chats never attach to
            // the read-only preset showcase or another visitor's private project.
            const scopedProjects =
              isolateProjects && !isAdmin(actor.id)
                ? harnessProjects.filter(id => !readonlyProjectIds.has(id))
                : ['*'];
            parsed.actor = { tenant: actor.tenant, id: actor.id, role: actor.role, projects: scopedProjects, canApprove: actor.canApprove, canCreateProjects: actor.canCreateProjects ?? true };
            changed = true;
          }
          // The public surface derives idempotency from the request; the internal one wants it in the body.
          if (parsed.idempotency_key === undefined) {
            const header = request.headers['idempotency-key'];
            const fromHeader = typeof header === 'string' && header.trim() ? header.trim() : null;
            const fromClient = typeof parsed.client_message_id === 'string' ? parsed.client_message_id : null;
            if (fromHeader ?? fromClient) { parsed.idempotency_key = fromHeader ?? fromClient; changed = true; }
          }
          if (changed) body = JSON.stringify(parsed);
        }
      } catch {
        // Non-JSON bodies are forwarded untouched; the harness rejects them on its own schema.
      }
    }
    const headers: Record<string, string> = {
      'x-harness-tenant': actor.tenant,
      'x-harness-actor-id': actor.id,
      'x-harness-actor-projects': harnessProjects.join(','),
      'x-harness-actor-can-approve': String(actor.canApprove),
      ...(body === undefined ? {} : { 'content-type': isBinaryBody ? 'application/octet-stream' : 'application/json' }),
    };

    // True zero-delay SSE passthrough for live Leader + Worker session streams (`/agent-sessions/*/stream`).
    if (method === 'GET' && /\/agent-sessions(?:\/[^/]+)?\/stream$/.test(pathname) && typeof transport.stream === 'function') {
      const lastEventId = typeof request.headers['last-event-id'] === 'string' ? request.headers['last-event-id'] : undefined;
      const streamHeaders = lastEventId ? { ...headers, 'last-event-id': lastEventId } : headers;
      let upstream;
      try {
        upstream = await transport.stream({ method: 'GET', path: target, headers: streamHeaders, body: undefined });
      } catch {
        return fail(reply, 503, 'harness_unavailable');
      }
      if (upstream.status !== 200 || !upstream.body) {
        return fail(reply, upstream.status === 404 ? 404 : 503, upstream.status === 404 ? 'not_found' : 'harness_unavailable');
      }
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        void reader.cancel().catch(() => {});
        reply.raw.end();
      };
      request.raw.on('close', close);
      void (async () => {
        try {
          while (!closed) {
            const { done, value } = await reader.read();
            if (done || closed) break;
            if (value && value.byteLength > 0) {
              const chunkText = decoder.decode(value, { stream: true });
              const safeText = String(redactSecrets(chunkText, secrets));
              reply.raw.write(safeText);
            }
          }
        } catch {
          /* upstream or browser closed */
        } finally {
          close();
        }
      })();
      return;
    }

    // Zero-delay SSE for the top-level conversation stream. The harness already publishes every event
    // (`message.created` → each `message.delta` → `message.completed`) as it is produced; proxying that
    // stream byte-for-byte is what makes a Leader/Worker reply appear character by character instead of
    // dumping in one batch per poll tick. A legacy upstream (or a mock) without `/events/stream` answers
    // 404/405 and transparently falls through to the polling backlog below.
    if (method === 'GET' && /^\/internal\/conversations\/[^/]+\/events$/.test(pathname) && typeof transport.stream === 'function') {
      const lastEventId = typeof request.headers['last-event-id'] === 'string' ? request.headers['last-event-id'] : undefined;
      const streamHeaders = lastEventId ? { ...headers, 'last-event-id': lastEventId } : headers;
      let live: BffStreamResponse | null;
      try {
        live = await transport.stream({ method: 'GET', path: `${pathname}/stream${search}`, headers: streamHeaders, body: undefined });
      } catch {
        live = null;
      }
      if (live?.status === 409) {
        void live.body?.cancel().catch(() => {});
        return fail(reply, 409, 'cursor_expired');
      }
      if (live?.status === 200 && live.body) {
        const body = live.body;
        reply.hijack();
        reply.raw.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let closed = false;
        const close = (): void => {
          if (closed) return;
          closed = true;
          void reader.cancel().catch(() => {});
          reply.raw.end();
        };
        request.raw.on('close', close);
        void (async () => {
          try {
            while (!closed) {
              const { done, value } = await reader.read();
              if (done || closed) break;
              if (value && value.byteLength > 0) {
                reply.raw.write(String(redactSecrets(decoder.decode(value, { stream: true }), secrets)));
              }
            }
          } catch {
            /* upstream or browser closed */
          } finally {
            close();
          }
        })();
        return;
      }
      void live?.body?.cancel().catch(() => {});
    }

    // Server-sent events for top-level conversation & project event backlogs ONLY
    // (`/internal/conversations/:id/events` and `/internal/projects/:id/events`).
    // Must NEVER intercept JSON endpoints like `/internal/projects/:id/agent-sessions/:attemptId/events`!
    if (method === 'GET' && /^\/internal\/(?:conversations|projects)\/[^/]+\/events$/.test(pathname)) {
      const separator = target.includes('?') ? '&' : '?';
      let cursor = String((request.headers['last-event-id'] as string | undefined) ?? new URLSearchParams(rawSearch).get('after') ?? '0');
      const read = async (): Promise<{ items: { seq: number; kind: string; data: unknown }[] }> => {
        const upstream = await transport.forward({ method: 'GET', path: `${target}${separator}after=${encodeURIComponent(cursor)}`, headers, body: undefined });
        if (upstream.status !== 200) throw new Error(`events_${upstream.status}`);
        const parsed = JSON.parse(upstream.body) as { items?: { seq: number; kind: string; data: unknown }[] };
        return { items: Array.isArray(parsed.items) ? parsed.items : [] };
      };
      let initial: { items: { seq: number; kind: string; data: unknown }[] };
      try { initial = await read(); } catch { return fail(reply, 503, 'harness_unavailable'); }
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const frame = (event: { seq: number; kind: string; data: unknown }): string => `id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(redactSecrets(event.data, secrets))}\n\n`;
      for (const event of initial.items) { if (event.seq !== undefined) cursor = String(event.seq); reply.raw.write(frame(event)); }
      if (initial.items.length === 0) reply.raw.write(': connected\n\n');
      let closed = false;
      let busy = false;
      let lastWrite = Date.now();
      const close = (): void => { if (closed) return; closed = true; clearInterval(timer); reply.raw.end(); };
      const timer = setInterval(() => {
        if (busy || closed) return;
        busy = true;
        void (async () => {
          try {
            const next = await read();
            if (closed) return;
            for (const event of next.items) { if (event.seq !== undefined) cursor = String(event.seq); reply.raw.write(frame(event)); }
            if (next.items.length) lastWrite = Date.now();
            else if (Date.now() - lastWrite >= 15000) { reply.raw.write(':hb\n\n'); lastWrite = Date.now(); }
          } catch {
            close();
          } finally {
            busy = false;
          }
        })();
      }, 150);
      timer.unref?.();
      request.raw.on('close', close);
      return;
    }

    // Verified artifact bytes. `forward` decodes the body as UTF-8, which corrupts a binary file, so a
    // download ticket is redeemed through `forwardRaw` and the buffer is handed to the browser intact.
    if (method === 'GET' && /^\/internal\/downloads\/[^/]+$/.test(pathname) && typeof transport.forwardRaw === 'function') {
      let raw;
      try {
        raw = await transport.forwardRaw({ method: 'GET', path: target, headers, body: undefined });
      } catch {
        return fail(reply, 503, 'harness_unavailable');
      }
      if (raw.status !== 200) {
        // An expired or replayed ticket answers JSON (`download_expired` / `download_not_found`);
        // keep that envelope readable so the UI can explain it instead of showing an empty file.
        const text = Buffer.from(raw.body).toString('utf8');
        let errorPayload: unknown = text;
        try {
          errorPayload = text === '' ? null : JSON.parse(text);
        } catch {
          // Not JSON: forward the text as-is.
        }
        return noStore(reply).code(raw.status).header('content-type', 'application/json; charset=utf-8').send(redactSecrets(errorPayload, secrets));
      }
      return reply
        .code(200)
        .header('cache-control', 'no-store')
        .header('content-type', raw.headers['content-type'] ?? raw.contentType)
        .header('content-length', String(raw.body.byteLength))
        .header('x-asset-sha256', raw.headers['x-asset-sha256'] ?? '')
        .header('x-asset-version', raw.headers['x-asset-version'] ?? '')
        .send(Buffer.from(raw.body));
    }

    let response;
    try {
      response =
        isBinaryBody && typeof transport.forwardBinary === 'function'
          ? await transport.forwardBinary({ method, path: target, headers, body: request.body as Buffer })
          : await transport.forward({ method, path: target, headers, body: typeof body === 'string' ? body : undefined });
    } catch {
      return fail(reply, 503, 'harness_unavailable');
    }
    if (response.status >= 200 && response.status < 300 && (/^\/internal\/pm\/plane-projects\/intake$/.test(pathname) || /^\/internal\/decisions\/[^/]+\/(?:confirm|override)$/.test(pathname))) {
      // A confirmed decision can create a Harness project + Plane project; drop the caches so the new
      // project/team is visible immediately instead of after the 30-60s TTL.
      const sid = cookieValue(request.headers.cookie, 'session-id');
      if (sid) identityCache.delete(sid);
      linkCache.clear();
      visibleCache.clear();
    }

    const isDownloadTicketRoute = method === 'GET' && /^\/internal\/projects\/[^/]+\/assets\/[^/]+\/download$/.test(pathname);
    const isProjectListRoute = method === 'GET' && pathname === '/internal/projects';
    const isTeamListRoute = method === 'GET' && pathname === '/internal/teams';
    const isTeamDirectoryRoute = method === 'GET' && pathname === '/internal/teams/directory';
    const needsTrialFilter = isolateProjects && !isAdmin(actor.id) && (isProjectListRoute || isTeamListRoute || isTeamDirectoryRoute);
    const contentType = response.contentType.toLowerCase().includes('json') ? 'application/json; charset=utf-8' : response.contentType;

    // Fast string passthrough: avoid `JSON.parse` + deep object cloning + `JSON.stringify` on large polling/event payloads!
    if (!isDownloadTicketRoute && !needsTrialFilter && typeof response.body === 'string') {
      const safeRaw = String(redactSecrets(response.body, secrets));
      return noStore(reply).code(response.status).header('content-type', contentType).send(safeRaw);
    }

    let payload: unknown;
    if (response.body) {
      try {
        payload = JSON.parse(response.body);
      } catch {
        payload = response.body;
      }
    } else {
      payload = null;
    }
    if (isProjectListRoute && isolateProjects && !isAdmin(actor.id) && Array.isArray(payload)) {
      const allowed = new Set([...harnessProjects, ...readonlyProjectIds]);
      payload = payload.filter(item => {
        if (!item || typeof item !== 'object') return false;
        const row = item as { id?: unknown; actor_id?: unknown };
        const id = typeof row.id === 'string' ? row.id : '';
        return allowed.has(id) || row.actor_id === actor.id;
      });
    }
    if (isTeamListRoute && isolateProjects && !isAdmin(actor.id) && Array.isArray(payload)) {
      payload = payload.filter(item => {
        if (!item || typeof item !== 'object') return false;
        const row = item as { id?: unknown; actor_id?: unknown };
        const id = typeof row.id === 'string' ? row.id : '';
        return readonlyTeamIds.has(id) || row.actor_id === actor.id;
      });
    }
    if (isTeamDirectoryRoute && isolateProjects && !isAdmin(actor.id) && payload && typeof payload === 'object') {
      const dir = payload as {
        summary?: Record<string, unknown>;
        teams?: Array<Record<string, unknown>>;
        specialists?: Array<Record<string, unknown>>;
      };
      const allowedProjects = new Set([...harnessProjects, ...readonlyProjectIds]);
      const rawTeams = Array.isArray(dir.teams) ? dir.teams : [];
      const visibleTeams = rawTeams.filter(team => {
        const tid = typeof team.team_id === 'string' ? team.team_id : '';
        if (readonlyTeamIds.has(tid) || team.actor_id === actor.id) return true;
        const tProjects = Array.isArray(team.projects) ? (team.projects as Array<{ project_id?: unknown }>) : [];
        return tProjects.some(p => typeof p.project_id === 'string' && allowedProjects.has(p.project_id));
      });
      const visibleTeamIds = new Set(visibleTeams.map(t => String(t.team_id ?? '')));
      const visibleSpecialists = (Array.isArray(dir.specialists) ? dir.specialists : []).filter(s =>
        visibleTeamIds.has(String(s.team_id ?? '')),
      );
      const activeTeams = visibleTeams.filter(t => String(t.lifecycle) === 'active');
      const archivedTeams = visibleTeams.filter(t => String(t.lifecycle) !== 'active');
      const blankSlates = activeTeams.reduce((n, t) => n + Number(t.blank_slate_count ?? 0), 0);
      const skillCount = visibleSpecialists.reduce((n, s) => n + Number(s.skill_count ?? 0), 0);
      const deliverableCount = visibleTeams.reduce((n, t) => n + (Array.isArray(t.recent_deliverables) ? t.recent_deliverables.length : 0), 0);
      payload = {
        ...dir,
        summary: {
          ...(dir.summary ?? {}),
          team_count: activeTeams.length,
          archived_team_count: archivedTeams.length,
          specialist_count: visibleSpecialists.length,
          blank_slate_count: blankSlates,
          skill_count: skillCount,
          deliverable_count: deliverableCount,
        },
        teams: visibleTeams,
        specialists: visibleSpecialists,
      };
    }
    // The browser contract names the one-time ticket `download_url` (docs/operations/api-members-assets.md);
    // the harness only knows its own `path` inside `/internal`. Publish the documented field here so the
    // proxy answers exactly like the public `/v1` surface, and never leak the internal path.
    if (isDownloadTicketRoute) {
      const ticket = (payload ?? null) as Record<string, unknown> | null;
      const internalPath = typeof ticket?.path === 'string' ? ticket.path : null;
      if (ticket && internalPath !== null) {
        const rest = Object.fromEntries(Object.entries(ticket).filter(([key]) => key !== 'path'));
        payload = { ...rest, download_url: internalPath.replace(/^\/internal\//, '/v1/'), one_time: true };
      }
    }
    const safe = redactSecrets(payload, secrets);
    return noStore(reply).code(response.status).header('content-type', contentType).send(safe);
  });
}

export function createBffOptions(env: NodeJS.ProcessEnv): BffOptions {
  const signingKey = env.BFF_SIGNING_KEY;
  if (!signingKey || signingKey.trim().length < 16) throw new Error('BFF_SIGNING_KEY is required (min 16 chars)');
  const planeBaseUrl = env.BFF_PLANE_URL ?? env.PLANE_API_URL;
  if (!planeBaseUrl) throw new Error('BFF_PLANE_URL or PLANE_API_URL is required');
  const connections = env.HARNESS_CONNECTIONS;
  if (!connections) throw new Error('HARNESS_CONNECTIONS is required for BFF harness proxy');
  const parsed = JSON.parse(connections) as Record<string, { url: string; token: string }>;
  const timeoutRaw = env.BFF_HARNESS_TIMEOUT_MS;
  const timeoutMs = timeoutRaw === undefined || timeoutRaw === '' ? BFF_HARNESS_TIMEOUT_MS_DEFAULT : Number(timeoutRaw);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('BFF_HARNESS_TIMEOUT_MS must be a positive integer');
  const harness = Object.fromEntries(
    Object.entries(parsed).map(([tenant, connection]) => [tenant, new HttpBffHarnessTransport(connection.url, connection.token, fetch, timeoutMs)]),
  );
  const ttl = env.BFF_SESSION_TTL_SECONDS ? Number(env.BFF_SESSION_TTL_SECONDS) : BFF_SESSION_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl <= 0) throw new Error('BFF_SESSION_TTL_SECONDS must be a positive integer');
  const parseCsv = (value: string | undefined): string[] =>
    (value ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const allowedOrigins = parseCsv(env.BFF_ALLOWED_ORIGINS);
  const workspaceSlug = env.BFF_WORKSPACE_SLUG ?? Object.keys(parseTenantMap(env.BFF_TENANT_MAP))[0] ?? null;
  const readonlyProjectIds = parseCsv(env.BFF_READONLY_PROJECT_IDS);
  const readonlyTeamIds = parseCsv(env.BFF_READONLY_TEAM_IDS);
  const readonlyMemberIds = parseCsv(env.BFF_READONLY_MEMBER_IDS);
  const adminActorIds = parseCsv(env.BFF_ADMIN_ACTOR_IDS);
  const isolateProjects = env.BFF_ISOLATE_TRIAL_PROJECTS === 'true';
  return {
    signingKey,
    tenantMap: parseTenantMap(env.BFF_TENANT_MAP),
    plane: new HttpPlaneSessionVerifier(planeBaseUrl, fetch, 3000, workspaceSlug),
    harness,
    ttlSeconds: ttl,
    allowedOrigins,
    secrets: Object.values(parsed).map(connection => connection.token),
    ...(readonlyProjectIds.length || readonlyTeamIds.length || readonlyMemberIds.length || isolateProjects
      ? {
          trialGuardrails: {
            readonlyProjectIds,
            readonlyTeamIds,
            readonlyMemberIds,
            adminActorIds,
            isolateProjects,
          },
        }
      : {}),
  };
}