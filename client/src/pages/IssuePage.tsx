import { FormEvent, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { issuePublicTicket } from '../lib/tickets';
import { ApiError } from '../lib/api';

/**
 * UNQU-701 — customer token issuance UI.
 * Entry: /issue?event=<eventId> (orgs share this link; no public event
 * directory exists — documented contract gap, see MASTER_TASKS note).
 */
export default function IssuePage() {
  const [params] = useSearchParams();
  const eventId = params.get('event') ?? '';
  const [customerRef, setCustomerRef] = useState('');
  const [phase, setPhase] = useState<'idle' | 'submitting' | 'done' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ token: string; lookupToken?: string } | null>(null);

  const validEvent = /^[a-fA-F0-9]{24}$/.test(eventId);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!validEvent || phase === 'submitting') return;
    setPhase('submitting');
    setError(null);
    try {
      const res = await issuePublicTicket(eventId, {
        ...(customerRef.trim() ? { customerRef: customerRef.trim() } : {}),
        // Client-generated idempotency key: double-submit/retry safe.
        idempotencyKey: crypto.randomUUID(),
      });
      setResult({ token: res.ticket.token, lookupToken: res.lookupToken });
      setPhase('done');
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? 'Ticket issuance is not available for this event right now.'
          : 'Could not issue a ticket. Please try again.',
      );
      setPhase('error');
    }
  }

  if (!validEvent) {
    return (
      <section className="mx-auto max-w-md rounded-lg border bg-white p-6 text-center">
        <h1 className="text-xl font-semibold">Get a queue token</h1>
        <p className="mt-2 text-sm text-gray-600">
          Open the issuance link provided by the event organizer.
        </p>
      </section>
    );
  }

  if (phase === 'done' && result) {
    return (
      <section className="mx-auto max-w-md rounded-lg border bg-white p-6 text-center">
        <h1 className="text-xl font-semibold">Your token</h1>
        <p className="mt-4 text-5xl font-bold tracking-widest">{result.token}</p>
        {result.lookupToken && (
          <Link
            to={`/track?token=${encodeURIComponent(result.lookupToken)}`}
            className="mt-6 inline-block rounded bg-blue-600 px-4 py-2 text-white"
          >
            Track my ticket
          </Link>
        )}
        <p className="mt-4 text-xs text-gray-500">
          Save this page or the tracking link — you will need it to follow your place in line.
        </p>
      </section>
    );
  }

  return (
    <section className="mx-auto max-w-md rounded-lg border bg-white p-6">
      <h1 className="text-xl font-semibold">Get a queue token</h1>
      <form onSubmit={onSubmit} className="mt-4 space-y-4">
        <label className="block text-sm">
          Name or reference <span className="text-gray-400">(optional)</span>
          <input
            className="mt-1 w-full rounded border px-3 py-2"
            value={customerRef}
            onChange={(e) => setCustomerRef(e.target.value)}
            maxLength={200}
            autoComplete="off"
          />
        </label>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button
          type="submit"
          disabled={phase === 'submitting'}
          className="w-full rounded bg-blue-600 px-4 py-2 text-white disabled:opacity-50"
        >
          {phase === 'submitting' ? 'Issuing…' : 'Get token'}
        </button>
      </form>
    </section>
  );
}
