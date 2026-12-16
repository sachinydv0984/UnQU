import { Link } from 'react-router-dom';

export default function HomePage() {
  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Welcome to UnQU</h1>
        <p className="mt-2 text-gray-600">
          Configurable, event-based queue management platform.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Link to="/register" className="rounded-lg border bg-white p-4 hover:border-blue-400">
          <h2 className="font-semibold">Create an Account</h2>
          <p className="mt-1 text-sm text-gray-600">Register a new account or set up your own organization.</p>
        </Link>
        <Link to="/operator" className="rounded-lg border bg-white p-4 hover:border-blue-400">
          <h2 className="font-semibold">Operator Console</h2>
          <p className="mt-1 text-sm text-gray-600">Sign in to manage assigned counters and call tokens.</p>
        </Link>
        <Link to="/admin" className="rounded-lg border bg-white p-4 hover:border-blue-400">
          <h2 className="font-semibold">Admin Console</h2>
          <p className="mt-1 text-sm text-gray-600">Configure events, workflows, counters, and members.</p>
        </Link>
        <Link to="/issue" className="rounded-lg border bg-white p-4 hover:border-blue-400">
          <h2 className="font-semibold">Issue a Ticket</h2>
          <p className="mt-1 text-sm text-gray-600">Customer token issuance (requires event link).</p>
        </Link>
        <Link to="/track" className="rounded-lg border bg-white p-4 hover:border-blue-400">
          <h2 className="font-semibold">Track a Ticket</h2>
          <p className="mt-1 text-sm text-gray-600">Follow live queue position using your tracking link.</p>
        </Link>
      </div>
    </section>
  );
}
