import { useEffect, useRef, useState } from "react";
import { type Favorite, favoritesSchema } from "../../../shared/contracts";
import { api } from "../api";

const endpoint = "/api/preferences/favorites";
const storageKey = "stiva.favorites";

export function sameFavorite(first: Favorite, second: Favorite) {
  return (
    first.serverId === second.serverId &&
    first.bucket === second.bucket &&
    first.prefix === second.prefix
  );
}

export function useFavorites(notify: (text: string, error?: boolean) => void) {
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [mode, setMode] = useState<"browser" | "desktop">();
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<Favorite[] | undefined>(endpoint, { signal: controller.signal })
      .then((saved) => {
        if (controller.signal.aborted) return;
        if (saved !== undefined) {
          setFavorites(saved);
          setMode("desktop");
          return;
        }
        setMode("browser");
        setFavorites(favoritesSchema.parse(JSON.parse(localStorage.getItem(storageKey) ?? "[]")));
      })
      .catch(() => {
        if (!controller.signal.aborted) notify("Could not load favorites", true);
      });
    return () => controller.abort();
  }, [notify]);

  async function toggle(target: Favorite) {
    if (!mode || pending.current) return;
    const existing = favorites.some((item) => sameFavorite(item, target));
    if (!existing && favorites.length >= 20) {
      notify("Remove a favorite before adding another (maximum 20).", true);
      return;
    }
    const next = existing
      ? favorites.filter((item) => !sameFavorite(item, target))
      : [...favorites, target];
    if (!favoritesSchema.safeParse(next).success) {
      notify("This location cannot be saved as a favorite.", true);
      return;
    }
    pending.current = true;
    setSaving(true);
    try {
      if (mode === "desktop") {
        await api(endpoint, { method: "PUT", body: JSON.stringify(next) });
      } else {
        localStorage.setItem(storageKey, JSON.stringify(next));
      }
      setFavorites(next);
    } catch {
      notify("Could not save favorites", true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  return { favorites, toggle, enabled: Boolean(mode) && !saving };
}
