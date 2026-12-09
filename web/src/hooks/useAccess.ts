import { useEffect, useState } from "react";
import { type AccessGrant, type AccessRole, grantAllows } from "../../../shared/contracts";
import { api } from "../api";

export function useAccess() {
  const [resumableUploads, setResumableUploads] = useState(false);
  const [grants, setGrants] = useState<AccessGrant[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    void api<{ grants: AccessGrant[] | null; resumableUploads?: boolean }>("/api/access", {
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setGrants(result.grants);
          setResumableUploads(
            !!result.resumableUploads && window.isSecureContext && !!crypto.subtle,
          );
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setGrants([]);
      });
    return () => controller.abort();
  }, []);
  const allows = (role: AccessRole, serverId?: string, bucket?: string) =>
    grants === null || !!grants?.some((grant) => grantAllows(grant, role, serverId, bucket));
  return { allows, enabled: Array.isArray(grants), resumableUploads };
}
