import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { lookupTicket, type PublicTicket } from '../lib/tickets';
import { ApiError } from '../lib/api';
import { decideTicketState, type TicketState } from '../lib/trackingState';

export type TrackingPhase = 'loading' | 'ready' | 'error';

export interface TrackingState {
  phase: TrackingPhase;
  ticket: PublicTicket | null;
  connected: boolean;
  /** last socket/auth error category — never contains the credential */
  errorKind: 'invalid-credential' | 'network' | 'unknown' | null;
  retry: () => void;
}

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL ?? '';
const TERMINAL = new Set(['DONE', 'CANCELLED']);

/**
 * UNQU-701/606/607 customer tracking lifecycle:
 *  lookup (authoritative) → socket auth via lookupToken → subscribe ticket
 *  room → ticket:sync / ticket:updated → ordering via stateChangedAt →
 *  auto-reconnect (socket.io) → resubscribe on every 'connect' → conflict
 *  on equal timestamps triggers authoritative refetch (latest-wins).
 */
export function useTicketTracking(lookupToken: string | null): TrackingState {
  const [phase, setPhase] = useState<TrackingPhase>('loading');
  const [ticket, setTicket] = useState<PublicTicket | null>(null);
  const [connected, setConnected] = useState(false);
  const [errorKind, setErrorKind] = useState<TrackingState['errorKind']>(null);
  const socketRef = useRef<Socket | null>(null);
  const ticketRef = useRef<PublicTicket | null>(null);
  const lookupSeq = useRef(0);
  const [, forceRender] = useState(0);

  const applyCandidate = useCallback((candidate: TicketState): 'applied' | 'conflict' | 'ignored' => {
    const decision = decideTicketState(ticketRef.current, candidate);
    if (decision === 'accept') {
      setTicket((prev) => {
        const next = { ...(prev ?? {}), ...candidate } as PublicTicket;
        ticketRef.current = next;
        return next;
      });
      return 'applied';
    }
    return decision === 'conflict' ? 'conflict' : 'ignored';
  }, []);

  const fetchAuthoritative = useCallback(async () => {
    if (!lookupToken) return;
    const seq = ++lookupSeq.current;
    try {
      const { ticket: t } = await lookupTicket(lookupToken);
      if (seq !== lookupSeq.current) return; // stale response — drop
      // Authoritative but possibly older than an already-applied event —
      // never regress displayed state (UNQU-607 ordering rule).
      const decision = decideTicketState(ticketRef.current, t);
      if (decision !== 'ignore') {
        ticketRef.current = t;
        setTicket(t);
      } else {
        // Socket candidates (ticket:sync/ticket:updated) carry no queue or
        // event fields. If one was applied before this lookup resolved, the
        // displayed ticket is "bare" — backfill the authoritative enrichment
        // without regressing state (equal/older timestamps only).
        setTicket((prev) =>
          prev && (prev.queue == null || prev.event == null)
            ? {
                ...prev,
                queue: prev.status === 'WAITING' ? (t.queue ?? prev.queue) : prev.queue,
                event: t.event ?? prev.event,
              }
            : prev,
        );
      }
      setPhase('ready');
      setErrorKind(null);
    } catch (err) {
      if (seq !== lookupSeq.current) return;
      setPhase('error');
      // 404 = unknown/revoked credential → invalid; anything else → network.
      setErrorKind(err instanceof ApiError && err.status === 404 ? 'invalid-credential' : 'network');
    }
  }, [lookupToken]);

  const retry = useCallback(() => {
    setPhase('loading');
    void fetchAuthoritative();
    forceRender((n) => n + 1);
  }, [fetchAuthoritative]);

  useEffect(() => {
    if (!lookupToken) {
      setPhase('error');
      setErrorKind('invalid-credential');
      return;
    }
    ticketRef.current = null;
    setTicket(null);
    setPhase('loading');
    void fetchAuthoritative();

    const socket = io(SOCKET_URL, {
      auth: { lookupToken },
      transports: ['websocket'],
      reconnection: true,
    });
    socketRef.current = socket;

    const onConnect = () => {
      setConnected(true);
      // Rooms do not survive reconnect — re-subscribe every connect.
      // id omitted: server binds the socket to the lookupToken's ticket.
      socket.emit('subscribe', { scope: 'ticket' }, () => {});
    };
    const onDisconnect = () => setConnected(false);
    const onConnectError = () => setConnected(false);
    const onSync = (p: TicketState) => {
      if (applyCandidate(p) === 'conflict') void fetchAuthoritative();
    };
    const onUpdate = (p: TicketState) => {
      const decision = applyCandidate(p);
      if (decision === 'conflict') {
        void fetchAuthoritative();
      } else if (decision === 'applied') {
        // UNQU-703: events carry no queue/position — refresh the
        // authoritative lookup so displayed position never goes stale
        // (e.g. recall→WAITING would otherwise show a pre-transition rank).
        void fetchAuthoritative();
      }
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.on('ticket:sync', onSync);
    socket.on('ticket:updated', onUpdate);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off('ticket:sync', onSync);
      socket.off('ticket:updated', onUpdate);
      socket.disconnect();
      socketRef.current = null;
      lookupSeq.current += 1; // invalidate in-flight lookups
    };
  }, [lookupToken, fetchAuthoritative, applyCandidate]);

  // Stop reconnecting once the ticket is terminal — final state is stable.
  useEffect(() => {
    if (ticket && TERMINAL.has(ticket.status)) {
      socketRef.current?.disconnect();
    }
  }, [ticket]);

  return { phase, ticket, connected, errorKind, retry };
}
