import { useSearchParams } from 'react-router-dom';
import { useTicketTracking } from '../hooks/useTicketTracking';

const STATUS_LABEL: Record<string, string> = {
  WAITING: 'Waiting',
  CALLED: 'Called — please proceed',
  SERVING: 'Being served',
  DONE: 'Completed',
  CANCELLED: 'Cancelled',
  SKIPPED: 'Skipped',
};

/** UNQU-701/702-lite — customer ticket tracking page (/track?token=<lookupToken>). */
export default function TrackPage() {
  const [params] = useSearchParams();
  const lookupToken = params.get('token');
  const { phase, ticket, connected, errorKind, retry } = useTicketTracking(lookupToken);

  return (
    <section className="mx-auto max-w-md rounded-lg border bg-white p-6">
      <h1 className="text-xl font-semibold">Track your ticket</h1>

      {phase === 'loading' && <p className="mt-4 text-gray-600">Loading your ticket…</p>}

      {phase === 'error' && (
        <div className="mt-4">
          <p className="text-red-600">
            {errorKind === 'invalid-credential'
              ? 'This tracking link is invalid.'
              : 'Unable to load your ticket. Check your connection and try again.'}
          </p>
          {errorKind !== 'invalid-credential' && (
            <button onClick={retry} className="mt-3 rounded border px-4 py-2">
              Retry
            </button>
          )}
        </div>
      )}

      {phase === 'ready' && ticket && (
        <div className="mt-4 space-y-3">
          <p className="text-4xl font-bold tracking-widest">{ticket.token}</p>
          {ticket.event?.name && <p className="text-sm text-gray-500">{ticket.event.name}</p>}
          <p className="text-lg font-medium">{STATUS_LABEL[ticket.status] ?? ticket.status}</p>
          {ticket.currentStepKey && (
            <p className="text-sm text-gray-600">Step: {ticket.currentStepKey}</p>
          )}
          {ticket.queue && ticket.status === 'WAITING' && ticket.queue.position !== null && (
            <p className="text-sm text-gray-600">
              Position {ticket.queue.position} of {ticket.queue.waitingInStep} waiting
              {ticket.queue.estimatedWaitSeconds != null &&
                ` · est. wait ~${Math.max(1, Math.round(ticket.queue.estimatedWaitSeconds / 60))} min`}
            </p>
          )}
          <p className={`text-xs ${connected ? 'text-green-600' : 'text-amber-600'}`}>
            {connected ? 'Live updates connected' : 'Reconnecting…'}
          </p>
          {ticket.status === 'DONE' || ticket.status === 'CANCELLED' ? (
            <p className="text-sm text-gray-500">This ticket is now closed. Thank you!</p>
          ) : null}
        </div>
      )}
    </section>
  );
}
