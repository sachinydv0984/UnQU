import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useOperatorSocket } from '../hooks/useOperatorSocket';
import {
  callNext,
  completeTicket,
  getCounterCurrent,
  getEventQueue,
  myCounters,
  recallTicket,
  serveTicket,
  type QueueStep,
  type StaffCounter,
  type StaffTicket,
} from '../lib/staff';
import { ApiError } from '../lib/api';

type Phase = 'loading' | 'ready' | 'error' | 'unassigned';
type OpKind = 'call-next' | 'serve' | 'recall' | 'complete';

const TICKET_STATUS: Record<string, string> = {
  WAITING: 'Waiting',
  CALLED: 'Called',
  SERVING: 'Serving',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
  SKIPPED: 'Skipped',
};

function opErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'QUEUE_EMPTY':
        return 'No tickets are waiting for this counter.';
      case 'COUNTER_DISABLED':
        return 'This counter is disabled.';
      case 'COUNTER_NOT_ASSIGNED':
        return 'You are not assigned to this counter.';
      case 'INVALID_TRANSITION':
        return 'The ticket already moved on — state refreshed.';
      case 'TICKET_NOT_FOUND':
        return 'Ticket no longer exists — state refreshed.';
      case 'UNAUTHENTICATED':
        return 'Session expired — please sign in again.';
      default:
        return err.message || 'Operation failed.';
    }
  }
  return 'Operation failed. Check your connection and try again.';
}

/**
 * UNQU-711 — counter workspace: authoritative queue snapshot + current
 * in-flight ticket + queue operations + live counter-room updates.
 * All state transitions go through the backend; the UI only renders
 * server-returned state and refetches on every realtime notification.
 */
export default function CounterWorkspacePage() {
  const { counterId } = useParams<{ counterId: string }>();
  const { selectedOrgId } = useAuth();
  const [phase, setPhase] = useState<Phase>('loading');
  const [counter, setCounter] = useState<StaffCounter | null>(null);
  const [queue, setQueue] = useState<QueueStep[]>([]);
  const [current, setCurrent] = useState<StaffTicket | null>(null);
  const [opBusy, setOpBusy] = useState<OpKind | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    if (!counterId || !selectedOrgId) {
      setPhase('unassigned');
      return;
    }
    const seq = ++loadSeq.current;
    try {
      // Assignment check IS the authorization UX: my/counters only returns
      // counters the operator is actively assigned to.
      const mine = await myCounters(selectedOrgId);
      const c = mine.counters.find((x) => x.id === counterId) ?? null;
      if (!c) {
        if (seq === loadSeq.current) setPhase('unassigned');
        return;
      }
      const [q, cur] = await Promise.all([
        getEventQueue(c.eventId),
        getCounterCurrent(counterId),
      ]);
      if (seq !== loadSeq.current) return;
      setCounter(c);
      setQueue(q.queue);
      setCurrent(cur.ticket);
      setPhase('ready');
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setPhase('error');
      setOpError(opErrorMessage(err));
    }
  }, [counterId, selectedOrgId]);

  useEffect(() => {
    setPhase('loading');
    void load();
  }, [load]);

  const { connected } = useOperatorSocket(
    phase === 'ready' ? (counterId ?? null) : null,
    phase === 'ready' ? (counter?.eventId ?? null) : null,
    { onChange: () => void load() },
  );

  async function runOp(kind: OpKind, fn: () => Promise<unknown>) {
    if (opBusy) return; // prevent duplicate submissions
    setOpBusy(kind);
    setOpError(null);
    try {
      await fn();
    } catch (err) {
      setOpError(opErrorMessage(err));
    } finally {
      setOpBusy(null);
      // Always reconcile with authoritative state after an op attempt —
      // success, business error (e.g. INVALID_TRANSITION), or network error.
      await load();
    }
  }

  // Waiting tickets for steps this counter actually serves (counter.stepKeys
  // is one side of the two-sided eligibility; empty = serves nothing).
  const relevantSteps =
    counter && counter.stepKeys.length > 0
      ? queue.filter((s) => counter.stepKeys.includes(s.stepKey))
      : [];
  const waitingCount = relevantSteps.reduce((n, s) => n + s.waiting.length, 0);

  return (
    <section>
      <div className="flex items-center justify-between">
        <div>
          <Link to="/operator" className="text-sm text-blue-600 hover:underline">
            ← All counters
          </Link>
          <h1 className="mt-1 text-2xl font-bold">{counter?.name ?? 'Counter'}</h1>
          {counter && (
            <p className="text-sm text-gray-500">
              {counter.code} · {counter.status === 'active' ? 'Active' : 'Disabled'} ·{' '}
              {counter.availability === 'busy' ? 'Busy' : counter.availability === 'idle' ? 'Idle' : '—'}
            </p>
          )}
        </div>
        <p className={`text-xs ${connected ? 'text-green-600' : 'text-amber-600'}`}>
          {connected ? 'Live updates connected' : 'Reconnecting…'}
        </p>
      </div>

      {phase === 'loading' && <p className="mt-6 text-gray-600">Loading workspace…</p>}

      {phase === 'unassigned' && (
        <div className="mt-6 rounded border bg-white p-6">
          <p className="text-gray-700">
            This counter is not assigned to you (or no longer exists). It may have been
            revoked — return to your counter list.
          </p>
          <Link to="/operator" className="mt-3 inline-block rounded bg-blue-600 px-4 py-2 text-white">
            Back to counters
          </Link>
        </div>
      )}

      {phase === 'error' && (
        <div className="mt-6">
          <p className="text-red-600">{opError ?? 'Could not load the workspace.'}</p>
          <button onClick={() => void load()} className="mt-3 rounded border px-4 py-2">
            Retry
          </button>
        </div>
      )}

      {phase === 'ready' && counter && (
        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          {/* Current ticket + actions */}
          <div className="rounded-lg border bg-white p-5">
            <h2 className="font-semibold">Now serving</h2>
            {current ? (
              <div className="mt-3">
                <p className="text-3xl font-bold tracking-widest">{current.token}</p>
                <p className="mt-1 text-sm text-gray-600">
                  {TICKET_STATUS[current.status] ?? current.status}
                  {current.currentStepKey ? ` · step ${current.currentStepKey}` : ''}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  {current.status === 'CALLED' && (
                    <>
                      <button
                        onClick={() => void runOp('serve', () => serveTicket(current.id))}
                        disabled={opBusy !== null}
                        className="rounded bg-green-600 px-4 py-2 text-white disabled:opacity-50"
                      >
                        {opBusy === 'serve' ? 'Starting…' : 'Start serving'}
                      </button>
                      <button
                        onClick={() => void runOp('recall', () => recallTicket(current.id))}
                        disabled={opBusy !== null}
                        className="rounded border px-4 py-2 disabled:opacity-50"
                      >
                        {opBusy === 'recall' ? 'Recalling…' : 'Recall to queue'}
                      </button>
                    </>
                  )}
                  {current.status === 'SERVING' && (
                    <button
                      onClick={() => void runOp('complete', () => completeTicket(current.id))}
                      disabled={opBusy !== null}
                      className="rounded bg-green-600 px-4 py-2 text-white disabled:opacity-50"
                    >
                      {opBusy === 'complete' ? 'Completing…' : 'Complete'}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <p className="mt-3 text-sm text-gray-500">No ticket is currently called at this counter.</p>
            )}

            <div className="mt-6 border-t pt-4">
              <button
                onClick={() => void runOp('call-next', () => callNext(counter.id))}
                disabled={opBusy !== null || counter.status !== 'active'}
                className="w-full rounded bg-blue-600 px-4 py-3 text-white disabled:opacity-50"
              >
                {opBusy === 'call-next' ? 'Calling…' : 'Call next ticket'}
              </button>
              {counter.status !== 'active' && (
                <p className="mt-2 text-xs text-gray-500">Counter is disabled.</p>
              )}
            </div>

            {opError && <p className="mt-3 text-sm text-red-600">{opError}</p>}
          </div>

          {/* Waiting queue */}
          <div className="rounded-lg border bg-white p-5">
            <h2 className="font-semibold">
              Waiting queue{waitingCount > 0 ? ` (${waitingCount})` : ''}
            </h2>
            {counter.stepKeys.length === 0 ? (
              <p className="mt-3 text-sm text-gray-500">
                This counter is not configured for any workflow steps.
              </p>
            ) : relevantSteps.length === 0 ? (
              <p className="mt-3 text-sm text-gray-500">No tickets are waiting.</p>
            ) : (
              <div className="mt-3 space-y-4">
                {relevantSteps.map((step) => (
                  <div key={step.stepKey}>
                    <h3 className="text-sm font-medium text-gray-600">Step: {step.stepKey}</h3>
                    <ol className="mt-1 divide-y">
                      {step.waiting.map((t) => (
                        <li key={t.id} className="flex items-center justify-between py-2 text-sm">
                          <span className="font-mono font-medium">{t.token}</span>
                          <span className="text-gray-500">
                            #{t.position}
                            {t.customerRef ? ` · ${t.customerRef}` : ''}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
