import { useEffect, useRef, useState } from "react";
import { maxMultipartPartSize, multipartPartSize } from "../../../shared/contracts";
import { ApiError, api, bucketPath, bytes, type Metadata } from "../api";
import { Dialog } from "../Dialog";

interface Session {
  id: string;
  bucket: string;
  key: string;
  size: number;
  partSize: number;
  fingerprint: string;
  expiresAt: number;
  completing?: boolean;
}

const endpoint = "/api/resumable-uploads";
const digest = async (data: BufferSource) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const hex = (data: Uint8Array) =>
  Array.from(data, (value) => value.toString(16).padStart(2, "0")).join("");

export function ResumableUploadModal({
  serverId,
  revision,
  bucket,
  prefix,
  protectedWrites,
  onClose,
  onComplete,
}: {
  serverId: string;
  revision: string;
  bucket: string;
  prefix: string;
  protectedWrites?: boolean;
  onClose: () => void;
  onComplete: () => void;
}) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const current = useRef<AbortController>(null);
  const headers = { "x-s3-server-id": serverId, "x-s3-server-revision": revision };
  useEffect(() => {
    const controller = new AbortController();
    void api<Session[]>(
      endpoint,
      {
        headers: { "x-s3-server-revision": revision },
        signal: controller.signal,
      },
      serverId,
    )
      .then((items) => {
        if (!controller.signal.aborted) setSessions(items);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      current.current?.abort();
    };
  }, [serverId, revision]);

  async function send(file: File, saved?: Session) {
    if (current.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    current.current = controller;
    setWorking(true);
    setError("");
    setMessage("Checking file identity…");
    try {
      if (!file.size || (saved && saved.size !== file.size))
        throw new Error("Choose the original nonempty file.");
      const partSize = saved?.partSize ?? multipartPartSize(file.size);
      if (partSize > maxMultipartPartSize)
        throw new Error("File exceeds the resumable upload limit.");
      const count = Math.ceil(file.size / partSize);
      const hashes = new Uint8Array(count * 32);
      for (let index = 0; index < count; index++) {
        signal.throwIfAborted();
        const part = file.slice(index * partSize, (index + 1) * partSize);
        hashes.set(await digest(await part.arrayBuffer()), index * 32);
      }
      signal.throwIfAborted();
      const fingerprint = hex(await digest(hashes));
      if (saved && fingerprint !== saved.fingerprint)
        throw new Error("The selected file differs from the original upload.");
      let session = saved;
      if (!session) {
        const key = prefix + file.name;
        let condition = {};
        try {
          const head = await api<Metadata>(
            `${bucketPath(bucket)}/objects/metadata?${new URLSearchParams({ key })}`,
            { headers, signal },
          );
          if (!window.confirm(`Replace existing object “${file.name}”?`)) {
            setMessage("");
            return;
          }
          if (protectedWrites) {
            if (!head.etag) throw new Error("Storage did not provide the required ETag.");
            condition = { IfMatch: head.etag };
          }
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
          if (protectedWrites) condition = { IfNoneMatch: "*" };
        }
        session = await api<Session>(endpoint, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            bucket,
            key,
            fingerprint,
            size: file.size,
            contentType: file.type || "application/octet-stream",
            condition,
          }),
        });
        const created = session;
        setSessions((items) => [...items, created]);
      }
      const url = `${endpoint}/${session.id}`;
      const state = await api<{ parts: number[] }>(`${url}/status`, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({ fingerprint }),
      });
      const present = new Set(state.parts);
      for (let index = 0; index < count; index++) {
        if (present.has(index + 1)) continue;
        setMessage(`Uploading part ${index + 1} of ${count}…`);
        const response = await fetch(`${url}/part?number=${index + 1}`, {
          method: "PUT",
          signal,
          headers: {
            ...headers,
            "Content-Type": "application/octet-stream",
            "x-stiva-file-fingerprint": fingerprint,
            "x-stiva-part-sha256": hex(hashes.subarray(index * 32, (index + 1) * 32)),
          },
          body: file.slice(index * partSize, (index + 1) * partSize),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body.error?.message ?? `Part upload failed (${response.status}).`);
        }
      }
      setMessage("Completing upload…");
      await api(`${url}/complete`, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({ fingerprint }),
      });
      setSessions((items) => items.filter(({ id }) => id !== session.id));
      setMessage("Upload complete.");
      onComplete();
    } catch (error) {
      if (signal.aborted) setMessage("Upload paused. Select the same file to resume.");
      else {
        setMessage("");
        setError((error as Error).message);
      }
    } finally {
      current.current = null;
      setWorking(false);
    }
  }
  async function cancel(session: Session) {
    setWorking(true);
    setError("");
    try {
      await api(`${endpoint}/${session.id}/cancel`, { method: "POST", headers });
      setSessions((items) => items.filter(({ id }) => id !== session.id));
      setMessage("Saved upload canceled.");
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setWorking(false);
    }
  }
  return (
    <Dialog
      title="Resumable uploads"
      subtitle="Select a file for this folder or reselect a file from a saved upload."
      onClose={onClose}
    >
      <div className="server-form">
        <fieldset disabled={working || loading}>
          <label>
            Start a new upload
            <input
              type="file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void send(file);
              }}
            />
          </label>
          {sessions.map((session) => (
            <div key={session.id}>
              <p>
                {session.bucket}/{session.key} · {bytes(session.size)}
              </p>
              {session.completing ? (
                <p>Completion unconfirmed. Check the destination before canceling.</p>
              ) : session.expiresAt <= Date.now() ? (
                <p>Expired</p>
              ) : (
                <label>
                  Choose the same file to resume {session.key}
                  <input
                    type="file"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      if (file) void send(file, session);
                    }}
                  />
                </label>
              )}
              <button
                type="button"
                className="button secondary"
                onClick={() => void cancel(session)}
              >
                Cancel saved upload
              </button>
            </div>
          ))}
        </fieldset>
        {current.current && (
          <button
            type="button"
            className="button secondary"
            onClick={() => current.current?.abort()}
          >
            Pause
          </button>
        )}
        {message && <p role="status">{message}</p>}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
