import type { Server, Socket } from 'socket.io';
import { Types } from 'mongoose';
import { verifyAccessToken } from '../lib/jwt.js';
import { logger } from '../lib/logger.js';
import { User } from '../models/user.model.js';
import { Membership } from '../models/membership.model.js';
import { Event } from '../models/event.model.js';
import { Counter } from '../models/counter.model.js';
import { Ticket } from '../models/ticket.model.js';
import { Organization } from '../models/organization.model.js';
import { hasActiveCounterAssignment } from '../services/assignment.service.js';
import { emitTicketSyncToSocket } from '../lib/realtime.js';
import type { TenantContext } from '../middleware/tenantContext.js';

/**
 * Socket gateway (UNQU-601/602/603/604) — SYSTEM_ARCHITECTURE §4.3,
 * SECURITY_GUIDELINES §3.3.
 *
 * - Handshake auth mirrors `requireAuth`: same JWT, same live user check
 *   (status + authVersion). Socket identity = userId only; NO org context is
 *   trusted from the client.
 * - Clients subscribe with `{ scope, id }`; the server resolves the resource
 *   → owning org → membership/assignment BEFORE joining, and builds the room
 *   name itself (`org|event|counter:<orgId>:…`) so orgId is never client input.
 * - Ticket rooms are staff-only for now (org membership); the anonymous
 *   customer ticket-token credential is UNQU-606 scope.
 * - Delivery is best-effort post-commit (see lib/realtime.ts).
 */

type Scope = 'org' | 'event' | 'counter' | 'ticket';
const SCOPES = new Set<Scope>(['org', 'event', 'counter', 'ticket']);

interface SubscribePayload {
  scope?: unknown;
  id?: unknown;
}

function validOid(v: unknown): v is string {
  return typeof v === 'string' && Types.ObjectId.isValid(v);
}

/** Org suspension parity with REST tenantContext (UNQU-908): a suspended
 *  org's members must not keep pulling live queue data via sockets. */
async function orgIsActive(organizationId: Types.ObjectId | string): Promise<boolean> {
  const org = await Organization.findById(organizationId).select('status').lean();
  return org?.status === 'active';
}

/** Resolve resource → org → membership; returns room name or null. */
async function authorizeSubscribe(
  userId: Types.ObjectId,
  scope: Scope,
  id: string,
): Promise<{ room: string; role: string } | null> {
  const tenantFilter = { userId, status: 'active' as const };

  if (scope === 'org') {
    const m = await Membership.findOne({ ...tenantFilter, organizationId: id }).select('role');
    if (!m || !(await orgIsActive(id))) return null;
    return { room: `org:${id}`, role: m.role };
  }

  if (scope === 'event') {
    const event = await Event.findById(id).select('organizationId');
    if (!event) return null;
    const m = await Membership.findOne({
      ...tenantFilter,
      organizationId: event.organizationId,
    }).select('role');
    if (!m || !(await orgIsActive(event.organizationId))) return null;
    return { room: `event:${event.organizationId}:${event._id}`, role: m.role };
  }

  if (scope === 'counter') {
    const counter = await Counter.findById(id).select('organizationId eventId');
    if (!counter) return null;
    const m = await Membership.findOne({
      ...tenantFilter,
      organizationId: counter.organizationId,
    }).select('role');
    if (!m || !(await orgIsActive(counter.organizationId))) return null;
    // Counter rooms are operator surfaces: ORG_ADMIN always; OPERATOR needs
    // an active assignment (same live check as queue ops — UNQU-507/BR-Q-10).
    if (m.role === 'OPERATOR') {
      const tenant = {
        userId,
        organizationId: counter.organizationId,
        role: m.role,
      } as TenantContext;
      const ok = await hasActiveCounterAssignment(tenant, String(userId), String(counter._id));
      if (!ok) return null;
    }
    return { room: `counter:${counter.organizationId}:${counter._id}`, role: m.role };
  }

  // ticket room — staff visibility into a ticket's event queue context.
  const ticket = await Ticket.findById(id).select('organizationId');
  if (!ticket) return null;
  const m = await Membership.findOne({
    ...tenantFilter,
    organizationId: ticket.organizationId,
  }).select('role');
  if (!m || !(await orgIsActive(ticket.organizationId))) return null;
  return { room: `ticket:${ticket._id}`, role: m.role };
}

/** UNQU-607: post-join authoritative snapshot for ticket rooms. */
async function emitSyncForTicketRoom(socket: Socket, ticketId: string): Promise<void> {
  const t = await Ticket.findById(ticketId)
    .select('token status currentStepKey updatedAt')
    .lean();
  if (!t) return;
  emitTicketSyncToSocket(socket, {
    id: String(t._id),
    token: t.token,
    status: t.status,
    currentStepKey: t.currentStepKey,
    updatedAt: t.updatedAt,
  });
}

/** Attach handshake auth + subscribe handling to an existing Socket.IO server. */
export function attachSocketGateway(io: Server): void {
  io.use(async (socket, next) => {
    try {
      const auth = socket.handshake.auth ?? {};
      // Staff path: same JWT as REST (mirrors requireAuth).
      if (typeof auth.token === 'string' && auth.token.length > 0) {
        const claims = verifyAccessToken(auth.token);
        if (typeof claims.av !== 'number' || typeof claims.sub !== 'string' || !Types.ObjectId.isValid(claims.sub)) {
          return next(new Error('unauthorized'));
        }
        const user = await User.findById(claims.sub);
        if (!user || user.status !== 'active' || user.authVersion !== claims.av) {
          return next(new Error('unauthorized'));
        }
        socket.data.userId = user._id;
        return next();
      }
      // Customer path (UNQU-606/705 / ADR-005): dedicated lookupToken is the
      // preferred credential; legacy ticketId capability retained for
      // compatibility. Both bind the socket to exactly one ticket.
      // UNQU-912: suspended orgs lose customer socket access — same
      // 'unauthorized' denial as a bad credential (non-enumerating).
      const bindCustomerTicket = async (
        ticket: { _id: Types.ObjectId; organizationId: Types.ObjectId } | null,
      ): Promise<boolean> => {
        if (!ticket || !(await orgIsActive(ticket.organizationId))) return false;
        socket.data.customerTicketId = ticket._id;
        socket.data.customerOrgId = ticket.organizationId;
        return true;
      };
      if (typeof auth.lookupToken === 'string' && auth.lookupToken.length >= 16) {
        const ticket = await Ticket.findOne({ lookupToken: auth.lookupToken })
          .select('_id organizationId')
          .lean();
        if (!(await bindCustomerTicket(ticket))) return next(new Error('unauthorized'));
        return next();
      }
      if (typeof auth.ticketId === 'string' && Types.ObjectId.isValid(auth.ticketId)) {
        const ticket = await Ticket.findById(auth.ticketId)
          .select('_id organizationId')
          .lean();
        if (!(await bindCustomerTicket(ticket))) return next(new Error('unauthorized'));
        return next();
      }
      return next(new Error('unauthorized'));
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId as Types.ObjectId | undefined;
    const customerTicketId = socket.data.customerTicketId as Types.ObjectId | undefined;
    const customerOrgId = socket.data.customerOrgId as Types.ObjectId | undefined;
    logger.debug('socket connected', {
      socketId: socket.id,
      userId: userId ? String(userId) : undefined,
      customer: customerTicketId ? String(customerTicketId) : undefined,
    });

    socket.on('subscribe', async (payload: SubscribePayload, ack?: (res: unknown) => void) => {
      const reply = (ok: boolean, room?: string) => ack?.({ ok, room });
      try {
        const scope = payload?.scope as Scope;
        const id = payload?.id;
        // Customer sockets: ONLY their bound ticket room — no other scope,
        // no other ticket, no room names from the client.
        if (customerTicketId && !userId) {
          // id may be omitted — the bound ticket is implied (UNQU-701 client
          // never sees internal ticket ids; lookup DTO excludes them).
          if (scope !== 'ticket' || (id !== undefined && String(id) !== String(customerTicketId))) {
            return reply(false);
          }
          // UNQU-912: org may have been suspended after handshake — re-check
          // at subscribe time (live status, same as staff rooms).
          if (customerOrgId && !(await orgIsActive(customerOrgId))) {
            return reply(false);
          }
          await socket.join(`ticket:${customerTicketId}`);
          await emitSyncForTicketRoom(socket, String(customerTicketId));
          return reply(true, `ticket:${customerTicketId}`);
        }
        if (!userId || !SCOPES.has(scope) || !validOid(id)) {
          return reply(false);
        }
        const auth = await authorizeSubscribe(userId, scope, id);
        if (!auth) {
          logger.debug('socket subscribe denied', { socketId: socket.id, scope });
          return reply(false);
        }
        await socket.join(auth.room);
        if (auth.room.startsWith('ticket:')) {
          await emitSyncForTicketRoom(socket, auth.room.slice('ticket:'.length));
        }
        reply(true, auth.room);
      } catch (err) {
        logger.warn('socket subscribe error', { error: err instanceof Error ? err.message : String(err) });
        reply(false);
      }
    });

    socket.on('unsubscribe', (payload: { room?: unknown }, ack?: (res: unknown) => void) => {
      // Only allow leaving rooms this socket actually joined — room names are
      // server-generated, so verify membership before leaving.
      const room = typeof payload?.room === 'string' ? payload.room : null;
      if (room && socket.rooms.has(room)) {
        socket.leave(room);
        ack?.({ ok: true });
      } else {
        ack?.({ ok: false });
      }
    });

    socket.on('disconnect', () => {
      logger.debug('socket disconnected', { socketId: socket.id });
    });
  });
}
