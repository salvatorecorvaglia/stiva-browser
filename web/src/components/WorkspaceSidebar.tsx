import {
  Cloud,
  Database,
  Ellipsis,
  HardDrive,
  LoaderCircle,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { type Dispatch, type RefObject, type SetStateAction, useState } from "react";
import type { Favorite } from "../../../shared/contracts";
import type { Bucket, Server } from "../api";
import { useBuckets } from "../hooks/useStorage";

export function WorkspaceSidebar({
  servers,
  bucketRevision,
  openBucket,
  favorites,
  favoritesEnabled,
  removeFavorite,
  buckets,
  bucket,
  serverId,
  server,
  mobile,
  sidebar,
  bucketBusy,
  bucketFilter,
  setBucketFilter,
  setBucketRevision,
  canManage,
  setManager,
  setSidebar,
  sidebarToggle,
  navigate,
}: {
  servers: Server[];
  bucketRevision: number;
  openBucket: (serverId: string, bucket: string, prefix?: string) => void;
  favorites: Favorite[];
  favoritesEnabled: boolean;
  removeFavorite: (favorite: Favorite) => void;
  buckets: Bucket[];
  bucket: string;
  serverId: string;
  server?: Server;
  mobile: boolean;
  sidebar: boolean;
  bucketBusy: boolean;
  bucketFilter: string;
  setBucketFilter: Dispatch<SetStateAction<string>>;
  setBucketRevision: Dispatch<SetStateAction<number>>;
  canManage: boolean;
  setManager: Dispatch<SetStateAction<boolean>>;
  setSidebar: Dispatch<SetStateAction<boolean>>;
  sidebarToggle: RefObject<HTMLButtonElement | null>;
  navigate: (bucket: string, prefix?: string) => void;
}) {
  return (
    <>
      {" "}
      <aside
        id="bucket-sidebar"
        inert={mobile && !sidebar}
        className={`sidebar ${sidebar ? "open" : ""}`}
      >
        <div className="sidebar-heading">
          <span>WORKSPACE</span>
          <span className="tag">S3</span>
          <button
            type="button"
            className="icon-button sidebar-close"
            aria-label="Close bucket navigation"
            onClick={() => {
              setSidebar(false);
              sidebarToggle.current?.focus();
            }}
          >
            <X size={16} />
          </button>
        </div>
        <button
          type="button"
          className={`overview-link ${!bucket ? "active" : ""}`}
          onClick={() => navigate("")}
        >
          <Database size={17} />
          All buckets<span>{buckets.length}</span>
        </button>
        <div className="bucket-heading">
          <span>BUCKETS</span>
          <button
            type="button"
            className="icon-button"
            title="Reload buckets"
            onClick={() => setBucketRevision((value) => value + 1)}
          >
            <RefreshCw size={13} className={bucketBusy ? "spin" : ""} />
          </button>
        </div>
        <div className="sidebar-search">
          <Search size={14} />
          <input
            aria-label="Filter buckets"
            placeholder="Find a bucket…"
            value={bucketFilter}
            onChange={(event) => setBucketFilter(event.target.value)}
          />
          <kbd>⌕</kbd>
        </div>
        <nav aria-label="Buckets" className="bucket-nav">
          {servers.map((item) => (
            <ServerBuckets
              key={item.id}
              server={item}
              active={item.id === serverId}
              selectedBucket={bucket}
              currentBuckets={buckets}
              currentBusy={bucketBusy}
              refresh={bucketRevision}
              filter={bucketFilter}
              openBucket={openBucket}
            />
          ))}
          {!servers.length && <div className="sidebar-empty">Connect a server to get started</div>}
        </nav>
        {favorites.length > 0 && (
          <nav aria-label="Favorites" className="bucket-nav">
            <div className="bucket-heading">
              <span>FAVORITES</span>
            </div>
            {favorites.map((item) => {
              const connection = servers.find(({ id }) => id === item.serverId);
              const location = `${item.bucket}/${item.prefix}`;
              return (
                <div className="favorite-entry" key={JSON.stringify(item)}>
                  <button
                    type="button"
                    className="bucket-link"
                    title={location}
                    onClick={() => openBucket(item.serverId, item.bucket, item.prefix)}
                  >
                    <span>
                      {location}
                      <small>{connection?.name ?? "Server unavailable"}</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Remove favorite ${location}`}
                    disabled={!favoritesEnabled}
                    onClick={() => removeFavorite(item)}
                  >
                    <X size={14} />
                  </button>
                </div>
              );
            })}
          </nav>
        )}
        <div className="sidebar-bottom">
          <div className="server-card">
            <span className="server-card-icon">
              <Cloud size={19} />
            </span>
            <div>
              <strong>{server?.name ?? "Your storage, connected"}</strong>
              <small>{server?.region ?? "Any S3-compatible server"}</small>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="Manage server"
              disabled={!canManage}
              onClick={() => setManager(true)}
            >
              <Ellipsis size={17} />
            </button>
          </div>
          <div className="sidebar-footer">
            <ShieldCheck size={13} />
            <span>Credentials encrypted at rest</span>
          </div>
        </div>
      </aside>
      {sidebar && (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-label="Dismiss bucket navigation"
          onClick={() => {
            setSidebar(false);
            sidebarToggle.current?.focus();
          }}
        />
      )}
    </>
  );
}

function ServerBuckets({
  server,
  active,
  selectedBucket,
  currentBuckets,
  currentBusy,
  refresh,
  filter,
  openBucket,
}: {
  server: Server;
  active: boolean;
  selectedBucket: string;
  currentBuckets: Bucket[];
  currentBusy: boolean;
  refresh: number;
  filter: string;
  openBucket: (serverId: string, bucket: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const result = useBuckets(!active && expanded ? server.id : "", server.revision, refresh);
  const open = active || expanded;
  const buckets = active ? currentBuckets : result.buckets;
  const busy = active ? currentBusy : result.busy;
  const visible = buckets.filter((item) => item.name.toLowerCase().includes(filter.toLowerCase()));
  return (
    <section className="server-bucket-group" aria-label={server.name}>
      <button
        type="button"
        className={`server-group-heading ${active ? "active" : ""}`}
        aria-expanded={open}
        onClick={() => (active ? openBucket(server.id, "") : setExpanded(!expanded))}
      >
        <Cloud size={15} />
        <span>{server.name}</span>
        <small>{open ? buckets.length : ""}</small>
      </button>
      {open &&
        (busy ? (
          <div className="sidebar-empty">
            <LoaderCircle size={16} className="spin" /> Loading buckets
          </div>
        ) : result.error && !active ? (
          <div className="sidebar-empty" role="status">
            {result.error}
          </div>
        ) : (
          visible.map((item) => (
            <button
              type="button"
              key={item.name}
              className={`bucket-link ${active && selectedBucket === item.name ? "active" : ""}`}
              onClick={() => openBucket(server.id, item.name)}
            >
              <HardDrive size={16} />
              <span>{item.name}</span>
              {active && selectedBucket === item.name && <span className="active-dot" />}
            </button>
          ))
        ))}
      {open && !busy && !result.error && !visible.length && (
        <div className="sidebar-empty">
          {filter ? "No matching buckets" : "No buckets available"}
        </div>
      )}
    </section>
  );
}
