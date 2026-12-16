import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { getAccessToken } from '../lib/auth';

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL ?? '';

export interface OperatorSocketEvents {
  /** queue:updated / counter:updated → refetch authoritative state. */
  onChange: () => void;
}

/**
 * UNQU-711 — staff socket for the operator console.
 *
 * - Auth: same JWT as REST (`auth.token`), verified server-side per connect.
 * - Scopes: `counter` room (counter:updated + counter-scoped queue:updated)
 *   AND `event` room (event-wide queue:updated — issuance and other counters'
 *   ops only emit to the event room; the workspace queue view is event data).
 *   The server authorizes membership/assignment before joining; room names
 *   are never client input.
 * - Reconnect: socket.io auto-reconnects; rooms do NOT survive, so every
 *   'connect' re-subscribes both scopes AND fires onChange — counter/event
 *   rooms have no server-side sync snapshot, so the REST reads ARE the
 *   resync (documented best-effort contract, UNQU-604/607).
 */
export function useOperatorSocket(
  counterId: string | null,
  eventId: string | null,
  events: OperatorSocketEvents,
): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const cbRef = useRef(events);
  cbRef.current = events;

  useEffect(() => {
    if (!counterId || !eventId) {
      socketRef.current?.disconnect();
      socketRef.current = null;
      setConnected(false);
      return;
    }
    const token = getAccessToken();
    if (!token) return;

    const socket = io(SOCKET_URL, {
      auth: { token },
      transports: ['websocket'],
      reconnection: true,
    });
    socketRef.current = socket;

    const subscribeAll = () => {
      // Re-subscribe on EVERY connect (rooms don't survive reconnect).
      // Acks are best-effort; onChange reconciles with authoritative REST
      // state whether the subscribe was granted or denied.
      socket.emit('subscribe', { scope: 'counter', id: counterId }, () => cbRef.current.onChange());
      socket.emit('subscribe', { scope: 'event', id: eventId }, () => cbRef.current.onChange());
    };
    const onConnect = () => {
      setConnected(true);
      subscribeAll();
    };
    const onDisconnect = () => setConnected(false);
    const onConnectError = () => setConnected(false);
    const onChange = () => cbRef.current.onChange();

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.on('queue:updated', onChange);
    socket.on('counter:updated', onChange);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off('queue:updated', onChange);
      socket.off('counter:updated', onChange);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [counterId, eventId]);

  return { connected };
}
