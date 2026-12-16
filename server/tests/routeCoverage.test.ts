import { describe, expect, it } from 'vitest';
import type { Router } from 'express';
import { createApiRouter } from '../src/routes/index.js';

/**
 * Route-to-permission coverage (UNQU-207). Introspects the real Express
 * router stack — every org-scoped route must carry requireAuth → tenantContext
 * → requirePermission in order. Public/auth-only routes are classified
 * explicitly; a new unprotected route fails this test.
 */

interface RouteInfo {
  path: string;
  methods: string[];
  handlerNames: string[];
}

function routeHandles(stack: { handle: { name?: string; stack?: unknown[] } }[]): string[] {
  return stack.map((s) => s.handle?.name ?? '(anonymous)');
}

function collectRoutes(router: Router, prefix: string, out: RouteInfo[] = []): RouteInfo[] {
  for (const layer of (router as unknown as { stack: Record<string, unknown>[] }).stack ?? []) {
    const l = layer as {
      route?: { path: string; methods: Record<string, boolean>; stack: { handle: { name?: string } }[] };
      name?: string;
      handle?: { stack?: unknown[] } & Router;
      regexp?: RegExp;
    };
    if (l.route) {
      out.push({
        path: prefix + l.route.path,
        methods: Object.keys(l.route.methods).map((m) => m.toUpperCase()),
        handlerNames: routeHandles(l.route.stack as { handle: { name?: string } }[]),
      });
    } else if (l.name === 'router' && l.handle?.stack) {
      // Recover mount path from the layer regexp (e.g. ^\/organizations\/?...)
      const src = String(l.regexp ?? '');
      const mount = src.match(/\\\/(organizations|events|workflows|workflowversions|counters|tickets|auth|health)/)?.[1] ?? '';
      collectRoutes(l.handle as Router, `${prefix}/${mount}`, out);
    }
  }
  return out;
}

const ORG_REQUIRED = ['requireAuth', 'tenantContextGuard', 'requirePermissionGuard'];

describe('route-to-permission coverage', () => {
  const routes = collectRoutes(createApiRouter() as Router, '');
  const orgRoutes = routes.filter((r) => r.path.startsWith('/organizations'));

  it('discovers all organization-scoped routes', () => {
    expect(orgRoutes.length).toBe(11);
    expect(orgRoutes.map((r) => `${r.methods[0]} ${r.path}`).sort()).toEqual([
      'DELETE /organizations/:orgId/members/:userId',
      'GET /organizations/:orgId',
      'GET /organizations/:orgId/events',
      'GET /organizations/:orgId/members',
      'GET /organizations/:orgId/members/:userId',
      'GET /organizations/:orgId/my/counters',
      'PATCH /organizations/:orgId',
      'PATCH /organizations/:orgId/members/:userId',
      'POST /organizations/:orgId/events',
      'POST /organizations/:orgId/members',
      'POST /organizations/:orgId/members/accept',
    ]);
  });

  // UNQU-711: members/accept is deliberately exempt from tenantContext +
  // permission middleware — an `invited` membership is not `active`, so
  // tenant resolution would 404 before the handler. Authorization is
  // self-scope inside the service (caller's own userId only, uniform 404).
  const TENANT_EXEMPT = new Set(['POST /organizations/:orgId/members/accept']);

  it('every org route enforces auth → tenant → permission in order', () => {
    for (const route of orgRoutes) {
      const key = `${route.methods[0]} ${route.path}`;
      if (TENANT_EXEMPT.has(key)) {
        // Still requires authentication.
        expect(route.handlerNames).toContain('requireAuth');
        continue;
      }
      const names = route.handlerNames;
      const idx = (n: string) => names.indexOf(n);
      for (const required of ORG_REQUIRED) {
        expect(idx(required), `${route.methods[0]} ${route.path} missing ${required}`).toBeGreaterThanOrEqual(0);
      }
      expect(idx('requireAuth')).toBeLessThan(idx('tenantContextGuard'));
      expect(idx('tenantContextGuard')).toBeLessThan(idx('requirePermissionGuard'));
      expect(idx('requirePermissionGuard')).toBeLessThan(names.length - 1); // before controller
    }
  });

  it('each org route declares exactly one permission check', () => {
    for (const route of orgRoutes) {
      if (TENANT_EXEMPT.has(`${route.methods[0]} ${route.path}`)) continue;
      const count = route.handlerNames.filter((n) => n === 'requirePermissionGuard').length;
      expect(count, `${route.path}`).toBe(1);
    }
  });

  it('every /events route enforces auth → parent-tenant-resolution → permission in order', () => {
    const eventRoutes = routes.filter((r) => r.path.startsWith('/events'));
    expect(eventRoutes.map((r) => `${r.methods[0]} ${r.path}`).sort()).toEqual([
      'GET /events/:eventId',
      'GET /events/:eventId/counters',
      'GET /events/:eventId/queue',
      'GET /events/:eventId/report',
      'GET /events/:eventId/tickets',
      'GET /events/:eventId/workflows',
      'PATCH /events/:eventId',
      'POST /events/:eventId/activate',
      'POST /events/:eventId/archive',
      'POST /events/:eventId/counters',
      'POST /events/:eventId/tickets',
      'POST /events/:eventId/workflows',
    ]);
    for (const route of eventRoutes) {
      const names = route.handlerNames;
      const idx = (n: string) => names.indexOf(n);
      expect(idx('requireAuth'), route.path).toBeGreaterThanOrEqual(0);
      expect(idx('parentTenantContextGuard'), route.path).toBeGreaterThan(idx('requireAuth'));
      expect(idx('requirePermissionGuard'), route.path).toBeGreaterThan(idx('parentTenantContextGuard'));
      expect(idx('requirePermissionGuard')).toBeLessThan(names.length - 1);
      // Exactly one permission check per route
      expect(names.filter((n) => n === 'requirePermissionGuard').length).toBe(1);
    }
  });

  it('every /workflows route enforces auth → parent-tenant-resolution → permission in order', () => {
    const wfRoutes = routes.filter((r) => r.path.startsWith('/workflows'));
    expect(wfRoutes.map((r) => `${r.methods[0]} ${r.path}`).sort()).toEqual([
      'GET /workflows/:workflowId',
      'PATCH /workflows/:workflowId',
      'POST /workflows/:workflowId/activate',
      'POST /workflows/:workflowId/archive',
      'POST /workflows/:workflowId/versions',
    ]);
    for (const route of wfRoutes) {
      const names = route.handlerNames;
      const idx = (n: string) => names.indexOf(n);
      expect(idx('requireAuth'), route.path).toBeGreaterThanOrEqual(0);
      expect(idx('parentTenantContextGuard'), route.path).toBeGreaterThan(idx('requireAuth'));
      expect(idx('requirePermissionGuard'), route.path).toBeGreaterThan(idx('parentTenantContextGuard'));
      expect(names.filter((n) => n === 'requirePermissionGuard').length).toBe(1);
    }
  });

  it('every /workflowversions route enforces auth → parent-tenant-resolution → permission in order', () => {
    const vvRoutes = routes.filter((r) => r.path.startsWith('/workflowversions'));
    expect(vvRoutes.map((r) => `${r.methods[0]} ${r.path}`).sort()).toEqual([
      'DELETE /workflowversions/:versionId/steps/:stepKey',
      'PATCH /workflowversions/:versionId/steps/:stepKey',
      'POST /workflowversions/:versionId/publish',
      'POST /workflowversions/:versionId/steps',
      'PUT /workflowversions/:versionId/steps/order',
    ]);
    for (const route of vvRoutes) {
      const names = route.handlerNames;
      const idx = (n: string) => names.indexOf(n);
      expect(idx('requireAuth'), route.path).toBeGreaterThanOrEqual(0);
      expect(idx('parentTenantContextGuard'), route.path).toBeGreaterThan(idx('requireAuth'));
      expect(idx('requirePermissionGuard'), route.path).toBeGreaterThan(idx('parentTenantContextGuard'));
    }
  });

  it('every /counters route enforces auth → parent-tenant-resolution → permission in order', () => {
    const counterRoutes = routes.filter((r) => r.path.startsWith('/counters'));
    expect(counterRoutes.map((r) => `${r.methods[0]} ${r.path}`).sort()).toEqual([
      'DELETE /counters/:counterId/assignments/:userId',
      'GET /counters/:counterId',
      'GET /counters/:counterId/assignments',
      'GET /counters/:counterId/current',
      'PATCH /counters/:counterId',
      'POST /counters/:counterId/assignments',
      'POST /counters/:counterId/call-next',
    ]);
    for (const route of counterRoutes) {
      const names = route.handlerNames;
      const idx = (n: string) => names.indexOf(n);
      expect(idx('requireAuth'), route.path).toBeGreaterThanOrEqual(0);
      expect(idx('parentTenantContextGuard'), route.path).toBeGreaterThan(idx('requireAuth'));
      expect(idx('requirePermissionGuard'), route.path).toBeGreaterThan(idx('parentTenantContextGuard'));
      expect(names.filter((n) => n === 'requirePermissionGuard').length).toBe(1);
    }
  });

  it('every /tickets route enforces auth → parent-tenant-resolution → permission in order', () => {
    const ticketRoutes = routes.filter((r) => r.path.startsWith('/tickets'));
    expect(ticketRoutes.map((r) => `${r.methods[0]} ${r.path}`).sort()).toEqual([
      'POST /tickets/:ticketId/complete',
      'POST /tickets/:ticketId/recall',
      'POST /tickets/:ticketId/serve',
    ]);
    for (const route of ticketRoutes) {
      const names = route.handlerNames;
      const idx = (n: string) => names.indexOf(n);
      expect(idx('requireAuth'), route.path).toBeGreaterThanOrEqual(0);
      expect(idx('parentTenantContextGuard'), route.path).toBeGreaterThan(idx('requireAuth'));
      expect(idx('requirePermissionGuard'), route.path).toBeGreaterThan(idx('parentTenantContextGuard'));
      expect(names.filter((n) => n === 'requirePermissionGuard').length).toBe(1);
    }
  });

  it('classifies public and auth-only routes correctly', () => {
    const byPath = new Map(routes.map((r) => [`${r.methods[0]} ${r.path}`, r.handlerNames]));

    // Public by design (rate-limited at the route level where applicable)
    for (const key of ['GET /health/', 'POST /auth/register', 'POST /auth/login']) {
      const names = byPath.get(key);
      expect(names, key).toBeDefined();
      expect(names).not.toContain('requireAuth');
      expect(names).not.toContain('tenantContextGuard');
    }

    // /auth/me is authentication-only — global identity, no tenant scope
    const me = byPath.get('GET /auth/me');
    expect(me).toContain('requireAuth');
    expect(me).not.toContain('tenantContextGuard');
    expect(me).not.toContain('requirePermissionGuard');
  });
});
