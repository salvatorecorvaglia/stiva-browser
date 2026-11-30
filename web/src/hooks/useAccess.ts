import { useEffect, useState } from "react";
import type { AccessGrant, AccessRole } from "../../../shared/contracts";
import { api } from "../api";

const rank = { viewer: 1, operator: 2, admin: 3 };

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
    grants === null ||
    !!grants?.some(
      (grant) =>
        rank[grant.role] >= rank[role] &&
        (grant.serverId === undefined || grant.serverId === serverId) &&
        (grant.bucket === undefined || grant.bucket === bucket),
    );
  return { allows, enabled: Array.isArray(grants), resumableUploads };
}
