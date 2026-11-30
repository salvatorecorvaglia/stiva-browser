import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Express } from "express";
import { favoritesSchema } from "../shared/contracts.js";

export function registerFavorites(app: Express, directory?: string) {
  const route = "/api/preferences/favorites";
  app.get(route, async (_req, res) => {
    if (!directory) {
      res.status(204).end();
      return;
    }
    const data = await readFile(path.join(directory, "favorites.json"), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "[]";
        throw error;
      },
    );
    res.json(favoritesSchema.parse(JSON.parse(data)));
  });
  if (!directory) return;
  app.put(route, async (req, res) => {
    const favorites = favoritesSchema.parse(req.body);
    const temporary = path.join(directory, `.favorites-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(favorites), { flag: "wx", mode: 0o600 });
      await rename(temporary, path.join(directory, "favorites.json"));
    } finally {
      await rm(temporary, { force: true });
    }
    res.status(204).end();
  });
}
