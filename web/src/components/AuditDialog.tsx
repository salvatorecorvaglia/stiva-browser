import { useEffect, useState } from "react";
import { api, date } from "../api";
import { Dialog } from "../Dialog";

interface AuditEvent {
  id: string;
  created_at: string;
  issuer: string;
  subject: string;
  operation: string;
  server_id: string | null;
  bucket: string | null;
  outcome: string;
}

export function AuditDialog({ onClose }: { onClose: () => void }) {
  const [events, setEvents] = useState<AuditEvent[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<{ events: AuditEvent[] }>("/api/audit", { signal: controller.signal })
      .then(({ events }) => {
        if (!controller.signal.aborted) setEvents(events);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setError(error.message);
      });
    return () => controller.abort();
  }, []);

  return (
    <Dialog title="Workspace audit" wide onClose={onClose}>
      {error ? (
        <p role="alert">{error}</p>
      ) : !events ? (
        <p role="status">Loading audit events…</p>
      ) : events.length === 0 ? (
        <p>No audit events in the retention period.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Actor</th>
                <th>Operation</th>
                <th>Destination</th>
                <th>Outcome</th>
                <th>Operation ID</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <td>{date(event.created_at)}</td>
                  <td title={event.issuer}>{event.subject}</td>
                  <td>{event.operation}</td>
                  <td>{[event.server_id, event.bucket].filter(Boolean).join(" / ")}</td>
                  <td>{event.outcome}</td>
                  <td>{event.id}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Dialog>
  );
}
