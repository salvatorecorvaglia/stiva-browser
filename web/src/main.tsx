import {
  ArrowRight,
  Check,
  ChevronRight,
  CircleHelp,
  Cloud,
  Copy,
  Database,
  File,
  Folder,
  FolderPlus,
  HardDrive,
  History,
  Info,
  Plus,
  RefreshCw,
  Search,
  Server as ServerIcon,
  ShieldCheck,
  Star,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { version } from "../../package.json";
import { type CopyBatchResult, maxCopyBatch, type RenameResult } from "../../shared/contracts";
import {
  api,
  bucketPath,
  bytes,
  date,
  deleteObjects,
  type S3Object,
  type Server,
  type Signed,
  streamUrl,
} from "./api";
import "./styles.css";
import { AuditDialog } from "./components/AuditDialog";
import { CopyBatchModal } from "./components/CopyBatchModal";
import { CopyObjectModal } from "./components/CopyObjectModal";
import { FolderDeleteModal } from "./components/FolderDeleteModal";
import { InventoryDialog } from "./components/InventoryDialog";
import {
  DeleteModal,
  DeletionResultModal,
  FolderModal,
  InspectModal,
  LinkModal,
} from "./components/ObjectModals";
import { ObjectPagination } from "./components/ObjectPagination";
import { ObjectRows } from "./components/ObjectRows";
import { PrefixReportDialog } from "./components/PrefixReportDialog";
import { Empty, Loading, Stat } from "./components/Primitives";
import { ResumableUploadModal } from "./components/ResumableUploadModal";
import { ServerManager } from "./components/ServerManager";
import { BucketSettingsDialog } from "./components/StorageInspection";
import { type TransferHandle, Transfers } from "./components/Transfers";
import { WorkspaceHeader } from "./components/WorkspaceHeader";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { useAccess } from "./hooks/useAccess";
import { sameFavorite, useFavorites } from "./hooks/useFavorites";
import { useFileDrop } from "./hooks/useFileDrop";
import { useBuckets, useObjects } from "./hooks/useStorage";
import { useWorkspace } from "./hooks/useWorkspace";
import { VersionsModal } from "./ObjectTools";

type Notice = { text: string; error?: boolean };

function App() {
  const [servers, setServers] = useState<Server[]>([]);
  const [serverId, setServerId] = useState("");
  const [bucketRevision, setBucketRevision] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [showAudit, setShowAudit] = useState(false);
  const [manager, setManager] = useState(false);
  const [bucketFilter, setBucketFilter] = useState("");
  const [proxy, setProxy] = useState(false);

  const server = servers.find((item) => item.id === serverId);
  const serverContext = `${serverId}:${server?.revision ?? ""}`;
  const {
    bucket,
    prefix,
    tokens,
    setTokens,
    page,
    setPage,
    revision,
    sidebar,
    setSidebar,
    startsWith,
    searchByPrefix,
    filter,
    setFilter,
    selected,
    setSelected,
    modal,
    setModal,
    contextVersion,
    pendingBucket,
    mobile,
    sidebarToggle,
    navigate,
    switchServer,
    closeModal,
    refresh,
  } = useWorkspace(serverId, serverContext, setServerId);
  const { allows, enabled: accessEnabled, resumableUploads } = useAccess();
  const canManage = allows("admin");
  const canWrite = allows("operator", serverId, bucket);
  const canAdministerBucket = allows("admin", serverId, bucket);
  const throughBackend = proxy || !canAdministerBucket || !!server?.verify_checksums;
  const transferRef = useRef<TransferHandle>(null);
  const dragging = useFileDrop(Boolean(bucket) && canWrite && !manager && !modal, (files) => {
    void transferRef.current?.startUpload(files);
  });
  const input = useRef<HTMLInputElement>(null);
  const {
    buckets,
    busy: bucketBusy,
    connected,
    error: bucketError,
  } = useBuckets(serverId, server?.revision ?? "", bucketRevision);
  const { listing, busy, error } = useObjects(
    serverId,
    bucket,
    prefix,
    tokens[page],
    revision,
    server?.revision ?? "",
    startsWith,
  );
  const copyDestinations = buckets
    .filter(({ name }) => allows("operator", serverId, name))
    .map(({ name }) => name);
  const workspace = useRef({ serverId, bucket, prefix });
  workspace.current = { serverId, bucket, prefix };
  const notify = useCallback((text: string, error = false) => setNotice({ text, error }), []);

  const { favorites, toggle, enabled: favoritesEnabled } = useFavorites(notify);
  const currentLocation = { serverId, bucket, prefix };
  const isFavorite = favorites.some((item) => sameFavorite(item, currentLocation));

  const loadServers = useCallback(async (savedId?: string) => {
    const result = await api<Server[]>("/api/servers");
    setServers(result);
    setServerId((current) =>
      savedId && result.some((item) => item.id === savedId)
        ? savedId
        : result.some((item) => item.id === current)
          ? current
          : (result[0]?.id ?? ""),
    );
  }, []);
  useEffect(() => {
    void loadServers().catch((err) => notify(err.message, true));
  }, [loadServers, notify]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timeout = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(timeout);
  }, [notice]);
  function completeDeletion(deleted: number, errors: string[]) {
    setModal(errors.length ? { type: "deletion-result", deleted, errors } : null);
    refresh();
    if (!errors.length) notify(`${deleted} objects deleted`);
  }
  async function signed(object: S3Object, download = false) {
    const version = contextVersion.current;
    const id = serverId;
    const currentBucket = bucket;
    try {
      if (download) {
        window.location.assign(
          streamUrl(id, currentBucket, object.key, false, undefined, server?.revision),
        );
        return;
      }
      const result = await api<Signed>(
        "/api/presigned-url/download",
        {
          method: "POST",
          headers: server ? { "x-s3-server-revision": server.revision } : undefined,
          body: JSON.stringify({ bucket: currentBucket, key: object.key }),
        },
        id,
      );
      if (version !== contextVersion.current) return;
      setModal({ type: "link", signed: result });
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(result.url).then(
          () =>
            notify(
              `Download link copied. Expires ${new Date(result.expires_at).toLocaleString()}.`,
            ),
          () => notify("Link ready. Copy it from the dialog."),
        );
      }
    } catch (err) {
      notify((err as Error).message, true);
    }
  }

  const folders = useMemo(
    () => listing.prefixes.filter((key) => key.toLowerCase().includes(filter.toLowerCase())).sort(),
    [listing.prefixes, filter],
  );
  const objects = useMemo(
    () =>
      listing.objects
        .filter((object) => object.key.toLowerCase().includes(filter.toLowerCase()))
        .sort((a, b) => a.key.localeCompare(b.key)),
    [listing.objects, filter],
  );
  const visibleKeys = objects.map((object) => object.key);
  const totalSize = listing.objects.reduce((sum, object) => sum + object.size, 0);
  const initialPrefix = server?.direct_buckets?.find(({ name }) => name === bucket)?.prefix ?? "";
  const parts = prefix ? prefix.slice(0, -1).split("/") : [];

  return (
    <div className="app-shell">
      <WorkspaceHeader
        servers={servers}
        serverId={serverId}
        connected={connected}
        sidebar={sidebar}
        sidebarToggle={sidebarToggle}
        setSidebar={setSidebar}
        switchServer={switchServer}
        canManage={canManage}
        setManager={setManager}
      />

      <WorkspaceSidebar
        servers={servers}
        bucketRevision={bucketRevision}
        favorites={favorites}
        favoritesEnabled={favoritesEnabled}
        removeFavorite={(item) => void toggle(item)}
        openBucket={(id, name, favoritePrefix) => {
          const connection = servers.find((item) => item.id === id);
          if (!connection) {
            notify("This favorite’s server is no longer available.", true);
            return;
          }
          const direct = connection.direct_buckets?.find((item) => item.name === name);
          if (
            favoritePrefix !== undefined &&
            connection.direct_buckets?.length &&
            (!direct || !favoritePrefix.startsWith(direct.prefix ?? ""))
          ) {
            notify("This favorite is outside the server’s configured destinations.", true);
            return;
          }
          const prefix = favoritePrefix ?? direct?.prefix ?? "";
          if (id !== serverId) pendingBucket.current = { bucket: name, prefix };
          setServerId(id);
          navigate(name, prefix);
        }}
        buckets={buckets}
        bucket={bucket}
        serverId={serverId}
        server={server}
        mobile={mobile}
        sidebar={sidebar}
        bucketBusy={bucketBusy}
        bucketFilter={bucketFilter}
        setBucketFilter={setBucketFilter}
        setBucketRevision={setBucketRevision}
        canManage={canManage}
        setManager={setManager}
        setSidebar={setSidebar}
        sidebarToggle={sidebarToggle}
        navigate={navigate}
      />

      <main className="main">
        {dragging && (
          <div className="drop-overlay" role="status">
            <UploadCloud size={48} />
            <h2>Drop files into {prefix || bucket}</h2>
            <p>Your files go directly into this folder.</p>
          </div>
        )}
        <div className="page-eyebrow">
          <span className="eyebrow-icon">
            <Cloud size={14} />
          </span>
          OBJECT STORAGE <ChevronRight size={12} />
          <span>{server?.name ?? "Get started"}</span>
        </div>
        <div className="page-heading">
          <div>
            <h1>
              {bucket || "Your storage workspace"}
              <span className="title-dot">.</span>
            </h1>
            <p>
              {bucket
                ? "Browse, organize, and move your objects. All in one place."
                : "All your S3 storage. One clear view."}
            </p>
          </div>
          <span className="workspace-badge">
            <span />
            S3 compatible
          </span>
        </div>

        {!serverId ? (
          <section className="welcome-panel">
            <div className="welcome-art">
              <Cloud size={54} />
              <span>
                <Plus size={18} />
              </span>
            </div>
            <span className="section-kicker">WELCOME TO STIVA</span>
            <h2>A home for all your storage.</h2>
            <p>
              Connect AWS S3, MinIO, or any S3-compatible server.
              <br />
              Browse your buckets and manage your files from one workspace.
            </p>
            <button
              type="button"
              className="button primary"
              disabled={!canManage}
              onClick={() => setManager(true)}
            >
              <Plus size={16} />
              Connect your first server
            </button>
            <div className="welcome-features">
              <span>
                <ShieldCheck size={15} />
                Encrypted credentials
              </span>
              <span>
                <ServerIcon size={15} />
                Multiple servers
              </span>
              <span>
                <UploadCloud size={15} />
                Direct & proxy transfers
              </span>
            </div>
          </section>
        ) : !bucket ? (
          <>
            {bucketError && (
              <div className="error-panel">
                <Info size={18} />
                <div>
                  <strong>Couldn’t connect to this server</strong>
                  <p>{bucketError}</p>
                </div>
                <button
                  type="button"
                  className="button secondary"
                  disabled={!canManage}
                  onClick={() => setManager(true)}
                >
                  Check configuration
                </button>
              </div>
            )}
            <div className="section-title">
              <h2>
                Buckets <span>{buckets.length}</span>
              </h2>
              <button
                type="button"
                className="button secondary"
                onClick={() => setBucketRevision((value) => value + 1)}
              >
                <RefreshCw size={14} />
                Refresh
              </button>
            </div>
            {bucketBusy ? (
              <Loading label="Connecting to your storage…" />
            ) : (
              <div className="bucket-grid">
                {buckets.map((item) => (
                  <button
                    type="button"
                    className="bucket-card"
                    key={item.name}
                    onClick={() =>
                      navigate(
                        item.name,
                        server?.direct_buckets?.find(({ name }) => name === item.name)?.prefix,
                      )
                    }
                  >
                    <span className="bucket-card-icon">
                      <HardDrive size={24} />
                    </span>
                    <ChevronRight size={17} className="card-arrow" />
                    <h3>{item.name}</h3>
                    <p>{item.created_at ? `Created ${date(item.created_at)}` : server?.region}</p>
                    <span className="card-link">
                      Browse bucket <ArrowRight size={13} />
                    </span>
                  </button>
                ))}
              </div>
            )}
            {!bucketBusy && !buckets.length && !bucketError && (
              <Empty
                icon={<Database size={32} />}
                title="No buckets yet"
                text="Create a bucket on your S3 server, then refresh this workspace."
              />
            )}
          </>
        ) : (
          <>
            <div className="stats-grid">
              <Stat icon={<HardDrive size={19} />} label="CURRENT BUCKET" value={bucket} />
              <Stat
                icon={<File size={19} />}
                label="OBJECTS ON THIS PAGE"
                value={String(listing.objects.length)}
              />
              <Stat
                icon={<Folder size={19} />}
                label="FOLDERS ON THIS PAGE"
                value={String(listing.prefixes.length)}
              />
              <Stat
                icon={<Database size={19} />}
                label="SIZE ON THIS PAGE"
                value={bytes(totalSize)}
              />
            </div>
            <section className="objects-panel">
              <div className="pathbar">
                <Folder size={16} />
                <div className="breadcrumbs">
                  <span className="path-scheme">s3://</span>
                  <button type="button" onClick={() => navigate(bucket, initialPrefix)}>
                    {bucket}
                  </button>
                  {parts.map(
                    (part, index) =>
                      parts.slice(0, index + 1).join("/").length + 1 >= initialPrefix.length && (
                        <React.Fragment key={parts.slice(0, index + 1).join("/")}>
                          <span>/</span>
                          <button
                            type="button"
                            onClick={() =>
                              navigate(bucket, `${parts.slice(0, index + 1).join("/")}/`)
                            }
                          >
                            {part}
                          </button>
                        </React.Fragment>
                      ),
                  )}
                  <span>/</span>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Favorite this location"
                  aria-pressed={isFavorite}
                  disabled={!favoritesEnabled}
                  onClick={() => void toggle(currentLocation)}
                >
                  <Star size={14} fill={isFavorite ? "currentColor" : "none"} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  title="Copy S3 path"
                  onClick={() =>
                    void (
                      navigator.clipboard?.writeText(`s3://${bucket}/${prefix}`) ??
                      Promise.reject(new Error("Clipboard unavailable"))
                    )
                      .then(() => notify("S3 path copied"))
                      .catch(() => notify("Clipboard unavailable", true))
                  }
                >
                  <Copy size={14} />
                </button>
              </div>
              <div className="toolbar">
                <div className="table-search">
                  <Search size={16} />
                  <input
                    aria-label="Search this page"
                    placeholder="Search this page…"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                  />
                  {filter && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="Clear search"
                      onClick={() => setFilter("")}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
                <form
                  className="table-search prefix-search"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const data = new FormData(event.currentTarget);
                    searchByPrefix(String(data.get("startsWith") ?? ""));
                  }}
                >
                  <input
                    key={JSON.stringify([serverContext, bucket, prefix])}
                    name="startsWith"
                    aria-label="Object key starts with"
                    placeholder="Key starts with…"
                  />
                  <button className="button secondary" type="submit">
                    Search folder tree
                  </button>
                  {startsWith && (
                    <button
                      className="icon-button"
                      aria-label="Clear prefix search"
                      type="button"
                      onClick={(event) => {
                        event.currentTarget.form?.reset();
                        searchByPrefix("");
                      }}
                    >
                      <X size={13} />
                    </button>
                  )}
                </form>
                <div className="toolbar-actions">
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setModal({ type: "prefix-report" })}
                  >
                    <File size={15} />
                    <span>Prefix report</span>
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setModal({ type: "bucket-settings" })}
                  >
                    <Info size={15} />
                    <span>Bucket settings</span>
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setModal({ type: "versions" })}
                  >
                    <History size={15} />
                    <span>Versions</span>
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setModal({ type: "versions", deleted: true })}
                  >
                    <Trash2 size={15} />
                    <span>View deleted items</span>
                  </button>
                  {server?.conditional_copy && copyDestinations.length > 0 && selected.size > 1 && (
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => {
                        if (selected.size > maxCopyBatch) {
                          notify(`Select at most ${maxCopyBatch} files per copy.`, true);
                          return;
                        }
                        setModal({ type: "copy-batch", keys: [...selected] });
                      }}
                    >
                      <Copy size={14} />
                      <span>Copy ({selected.size})</span>
                    </button>
                  )}
                  {canAdministerBucket && selected.size > 0 && (
                    <button
                      type="button"
                      className="button danger subtle"
                      onClick={() => setModal({ type: "delete", keys: [...selected] })}
                    >
                      <Trash2 size={14} />
                      <span>Delete ({selected.size})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button refresh-button"
                    title="Refresh objects"
                    onClick={refresh}
                  >
                    <RefreshCw size={16} className={busy ? "spin" : ""} />
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={!canWrite}
                    onClick={() => setModal({ type: "folder" })}
                  >
                    <FolderPlus size={15} />
                    <span>New folder</span>
                  </button>
                  <button
                    type="button"
                    className="button primary"
                    disabled={!canWrite}
                    onClick={() => input.current?.click()}
                  >
                    <Plus size={16} />
                    <span>Upload files</span>
                  </button>
                  {resumableUploads && canWrite && (
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => setModal({ type: "resumable-uploads" })}
                    >
                      Resumable uploads
                    </button>
                  )}
                  <input
                    ref={input}
                    disabled={!canWrite}
                    type="file"
                    multiple
                    className="hidden"
                    aria-label="Upload files"
                    onChange={(event) => {
                      void transferRef.current?.startUpload(Array.from(event.target.files ?? []));
                      event.target.value = "";
                    }}
                  />
                </div>
              </div>
              {error ? (
                <div className="error-panel">
                  <Info size={18} />
                  <div>
                    <strong>Unable to load objects</strong>
                    <p>{error}</p>
                  </div>
                  <button type="button" className="button secondary" onClick={refresh}>
                    Retry
                  </button>
                </div>
              ) : busy ? (
                <Loading label="Loading objects…" />
              ) : (
                <ObjectRows
                  canAdminister={canAdministerBucket}
                  canCopy={!!server?.conditional_copy && copyDestinations.length > 0}
                  canRename={
                    !!server?.conditional_copy && !!server.conditional_writes && canAdministerBucket
                  }
                  objects={objects}
                  folders={folders}
                  bucket={bucket}
                  prefix={prefix}
                  parts={parts}
                  initialPrefix={initialPrefix}
                  filter={filter}
                  selected={selected}
                  setSelected={setSelected}
                  navigate={navigate}
                  setModal={setModal}
                  signed={signed}
                />
              )}
              <ObjectPagination
                itemCount={folders.length + objects.length}
                selectionCount={selected.size}
                includesHiddenSelection={[...selected].some((key) => !visibleKeys.includes(key))}
                page={page}
                busy={busy}
                onPrevious={() => setPage((value) => value - 1)}
                onNext={
                  listing.next_token
                    ? () => {
                        const token = listing.next_token;
                        if (!token) return;
                        setTokens((current) => [...current.slice(0, page + 1), token]);
                        setPage((value) => value + 1);
                      }
                    : undefined
                }
              />
            </section>
            {canWrite && (
              <div className="transfer-hint">
                <span>
                  <UploadCloud size={16} />
                  <span>Drag & drop files anywhere to upload to this folder.</span>
                </span>
                <label>
                  <input
                    type="checkbox"
                    checked={throughBackend}
                    disabled={!canAdministerBucket || !!server?.verify_checksums}
                    onChange={(event) => setProxy(event.target.checked)}
                  />
                  Transfer through backend
                  {server?.verify_checksums ? " (checksum verification)" : ""}{" "}
                  <CircleHelp size={14}>
                    <title>
                      Use for private endpoints or servers without browser CORS configuration.
                    </title>
                  </CircleHelp>
                </label>
              </div>
            )}
          </>
        )}
        <footer className="main-footer">
          <span>
            STIVA BROWSER <span> / </span> YOUR STORAGE, SIMPLIFIED
          </span>
          {accessEnabled && canManage && (
            <button type="button" onClick={() => setShowAudit(true)}>
              Workspace audit
            </button>
          )}
          <span className="project-version">Stiva Browser {version}</span>
          <span>
            <ShieldCheck size={13} />
            Database-backed. Credentials encrypted.
          </span>
        </footer>
      </main>

      <Transfers
        serverName={server?.name ?? serverId}
        ref={transferRef}
        target={{ serverId, bucket, prefix }}
        proxy={throughBackend}
        conditionalWrites={server?.conditional_writes}
        contextKey={serverContext}
        notify={notify}
        onComplete={(target) => {
          if (
            target.serverId === workspace.current.serverId &&
            target.bucket === workspace.current.bucket &&
            target.prefix === workspace.current.prefix
          )
            refresh();
        }}
      />
      {notice && (
        <div
          className={`toast ${notice.error ? "error" : ""}`}
          role={notice.error ? "alert" : "status"}
        >
          {notice.error ? <Info size={17} /> : <Check size={17} />}
          <span>{notice.text}</span>
          <button
            type="button"
            className="icon-button"
            aria-label="Dismiss notification"
            onClick={() => setNotice(null)}
          >
            <X size={15} />
          </button>
        </div>
      )}
      {showAudit && canManage && <AuditDialog onClose={() => setShowAudit(false)} />}
      {manager && canManage && (
        <ServerManager
          servers={servers}
          onClose={() => setManager(false)}
          onChange={loadServers}
          notify={notify}
        />
      )}
      {modal?.type === "copy-batch" && server?.conditional_copy && (
        <CopyBatchModal
          sourceBucket={bucket}
          sourcePrefix={prefix}
          keys={modal.keys}
          destinations={copyDestinations}
          onClose={closeModal}
          onCopy={async (destination) => {
            const operationContext = contextVersion.current;
            const result = await api<CopyBatchResult>(
              `${bucketPath(bucket)}/objects/copy-batch`,
              {
                method: "POST",
                headers: { "x-s3-server-revision": server.revision },
                body: JSON.stringify({ keys: modal.keys, sourcePrefix: prefix, destination }),
              },
              serverId,
            );
            if (
              contextVersion.current === operationContext &&
              destination.bucket === bucket &&
              result.items.some(
                ({ outcome, destinationKey }) =>
                  outcome === "copied" && destinationKey.startsWith(prefix),
              )
            )
              refresh();
            return result;
          }}
        />
      )}
      {(modal?.type === "copy-object" ||
        (modal?.type === "rename-object" && server?.conditional_writes && canAdministerBucket)) &&
        server?.conditional_copy && (
          <CopyObjectModal
            source={{ bucket, key: modal.key }}
            rename={modal.type === "rename-object"}
            destinations={copyDestinations}
            onClose={closeModal}
            onCopy={async (destination) => {
              const operationContext = contextVersion.current;
              const rename = modal.type === "rename-object";
              const result = await api<RenameResult | { bucket: string; key: string }>(
                `${bucketPath(bucket)}/objects/${rename ? "rename" : "copy"}`,
                {
                  method: "POST",
                  headers: { "x-s3-server-revision": server.revision },
                  body: JSON.stringify({ key: modal.key, destination }),
                },
                serverId,
              );
              if (contextVersion.current === operationContext) {
                closeModal();
                if (rename || (destination.bucket === bucket && destination.key.startsWith(prefix)))
                  refresh();
              }
              const target = `${destination.bucket}/${destination.key}`;
              if (!("source_status" in result)) {
                notify(`Copied to ${target}`);
              } else if (result.source_status === "removed") {
                notify(`Renamed to ${target}`);
              } else {
                const source = `${result.source.bucket}/${result.source.key}`;
                notify(
                  result.source_status === "retained"
                    ? `Copy succeeded: ${target}. Source kept: ${source}.`
                    : `Copy succeeded: ${target}. Removal of ${source} could not be confirmed. Refresh and verify both keys.`,
                  true,
                );
              }
            }}
          />
        )}
      {modal?.type === "folder-delete" && canAdministerBucket && (
        <FolderDeleteModal
          serverId={serverId}
          bucket={bucket}
          prefix={modal.prefix}
          onClose={closeModal}
          onComplete={completeDeletion}
        />
      )}
      {modal?.type === "inventory" && server && (
        <InventoryDialog
          serverId={serverId}
          revision={server.revision}
          source={bucket}
          buckets={buckets.map(({ name }) => name)}
          onClose={closeModal}
        />
      )}
      {modal?.type === "prefix-report" && server && (
        <PrefixReportDialog
          serverId={serverId}
          revision={server.revision}
          bucket={bucket}
          prefix={prefix}
          onClose={closeModal}
        />
      )}
      {modal?.type === "bucket-settings" && (
        <BucketSettingsDialog
          serverId={serverId}
          bucket={bucket}
          onClose={closeModal}
          onInventory={() => setModal({ type: "inventory" })}
        />
      )}
      {modal?.type === "versions" && (
        <VersionsModal
          serverId={serverId}
          serverRevision={server?.revision}
          bucket={bucket}
          prefix={prefix}
          objectKey={modal.key}
          deleted={modal.deleted}
          canAdminister={canAdministerBucket}
          onClose={closeModal}
          onChange={refresh}
        />
      )}
      {modal?.type === "resumable-uploads" && resumableUploads && canWrite && server && (
        <ResumableUploadModal
          key={server.revision}
          serverId={serverId}
          revision={server.revision}
          bucket={bucket}
          prefix={prefix}
          protectedWrites={server.conditional_writes}
          onClose={closeModal}
          onComplete={refresh}
        />
      )}
      {modal?.type === "folder" && canWrite && (
        <FolderModal
          onClose={closeModal}
          onCreate={async (name) => {
            const operationContext = contextVersion.current;
            await api(
              `${bucketPath(bucket)}/folders`,
              {
                method: "POST",
                headers: server ? { "x-s3-server-revision": server.revision } : undefined,
                body: JSON.stringify({ key: `${prefix}${name}/` }),
              },
              serverId,
            );
            if (contextVersion.current !== operationContext) return;
            setModal(null);
            refresh();
            notify("Folder created");
          }}
        />
      )}
      {modal?.type === "delete" && canAdministerBucket && (
        <DeleteModal
          keys={modal.keys}
          onClose={closeModal}
          onDelete={async () => {
            const operationContext = contextVersion.current;
            const result = await deleteObjects(serverId, bucket, modal.keys, server?.revision);
            if (contextVersion.current !== operationContext) return;
            completeDeletion(
              result.deleted.length,
              result.errors.map((item) => `${item.key} (${item.code})`),
            );
          }}
        />
      )}
      {modal?.type === "inspect" && (
        <InspectModal
          key={`${serverContext}:${bucket}:${modal.object.key}`}
          serverRevision={server?.revision}
          serverId={serverId}
          bucket={bucket}
          object={modal.object}
          preview={modal.preview}
          verifyChecksum={server?.verify_checksums}
          onClose={closeModal}
          onCopy={canAdministerBucket ? () => void signed(modal.object) : undefined}
          onVersions={() => setModal({ type: "versions", key: modal.object.key })}
        />
      )}
      {modal?.type === "deletion-result" && (
        <DeletionResultModal deleted={modal.deleted} errors={modal.errors} onClose={closeModal} />
      )}
      {modal?.type === "link" && <LinkModal signed={modal.signed} onClose={closeModal} />}
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Application root is missing");
createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
