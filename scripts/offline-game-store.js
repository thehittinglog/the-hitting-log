(function exposeOfflineGameStore(globalScope) {
  "use strict";

  const DATABASE_NAME = "hitting-log-offline";
  const DATABASE_VERSION = 1;
  const GAMES_STORE = "games";
  const MUTATIONS_STORE = "mutations";
  const FALLBACK_PREFIX = "hitting-log-offline-v1";

  function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function recordKey(userId, gameId) {
    return `${userId}:${gameId}`;
  }

  function fallbackKey(userId, suffix) {
    return `${FALLBACK_PREFIX}:${userId}:${suffix}`;
  }

  function readFallback(userId, suffix) {
    try {
      const value = JSON.parse(globalScope.localStorage?.getItem(fallbackKey(userId, suffix)) || "[]");
      return Array.isArray(value) ? value : [];
    } catch (_error) {
      return [];
    }
  }

  function writeFallback(userId, suffix, value) {
    globalScope.localStorage?.setItem(fallbackKey(userId, suffix), JSON.stringify(value));
  }

  function removeFallbackRecord(userId, suffix, key) {
    try {
      writeFallback(userId, suffix, readFallback(userId, suffix).filter((record) => record.key !== key));
    } catch (_error) {
      // A successfully committed IndexedDB record remains authoritative.
    }
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!globalScope.indexedDB) {
        resolve(null);
        return;
      }
      const request = globalScope.indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(GAMES_STORE)) {
          const games = database.createObjectStore(GAMES_STORE, { keyPath: "key" });
          games.createIndex("user_id", "userId", { unique: false });
        }
        if (!database.objectStoreNames.contains(MUTATIONS_STORE)) {
          const mutations = database.createObjectStore(MUTATIONS_STORE, { keyPath: "key" });
          mutations.createIndex("user_id", "userId", { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Unable to open offline game storage."));
    });
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Offline storage request failed."));
    });
  }

  function transactionComplete(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error || new Error("Offline storage transaction was aborted."));
      transaction.onerror = () => reject(transaction.error || new Error("Offline storage transaction failed."));
    });
  }

  async function getUserRecords(database, storeName, userId) {
    if (!database) return readFallback(userId, storeName);
    const transaction = database.transaction(storeName, "readonly");
    const index = transaction.objectStore(storeName).index("user_id");
    const databaseRecords = await requestResult(index.getAll(userId));
    const recordsByKey = new Map(databaseRecords.map((record) => [record.key, record]));
    readFallback(userId, storeName).forEach((record) => {
      const current = recordsByKey.get(record.key);
      const currentVersion = Number(current?.revision) || Date.parse(current?.updatedAt || current?.queuedAt || 0) || 0;
      const fallbackVersion = Number(record?.revision) || Date.parse(record?.updatedAt || record?.queuedAt || 0) || 0;
      if (!current || fallbackVersion >= currentVersion) recordsByKey.set(record.key, record);
    });
    return Array.from(recordsByKey.values());
  }

  async function putRecord(database, storeName, record) {
    if (!database) {
      const records = readFallback(record.userId, storeName);
      const index = records.findIndex((saved) => saved.key === record.key);
      if (index >= 0) records[index] = record;
      else records.push(record);
      writeFallback(record.userId, storeName, records);
      return;
    }
    const transaction = database.transaction(storeName, "readwrite");
    const completed = transactionComplete(transaction);
    await requestResult(transaction.objectStore(storeName).put(record));
    await completed;
    removeFallbackRecord(record.userId, storeName, record.key);
  }

  async function deleteRecord(database, storeName, userId, key) {
    if (!database) {
      writeFallback(userId, storeName, readFallback(userId, storeName).filter((record) => record.key !== key));
      return;
    }
    const transaction = database.transaction(storeName, "readwrite");
    const completed = transactionComplete(transaction);
    await requestResult(transaction.objectStore(storeName).delete(key));
    await completed;
    removeFallbackRecord(userId, storeName, key);
  }

  async function createStore(userId) {
    if (!userId) throw new Error("A user is required for offline storage.");
    let database = null;
    try {
      database = await openDatabase();
    } catch (error) {
      console.warn("[OfflineStore] IndexedDB unavailable; using localStorage fallback.", error);
    }

    async function withFallback(operation) {
      try {
        return await operation(database);
      } catch (error) {
        if (!database) throw error;
        console.warn("[OfflineStore] IndexedDB write failed; retrying with localStorage.", error);
        try { database.close(); } catch (_closeError) { /* Ignore close failures. */ }
        database = null;
        return operation(null);
      }
    }

    return {
      async loadGames() {
        const records = await getUserRecords(database, GAMES_STORE, userId);
        return records.map((record) => clone(record.game));
      },
      async saveGame(game) {
        const gameId = String(game?.id || "");
        if (!gameId) throw new Error("A stable game id is required for offline storage.");
        await withFallback((activeDatabase) => putRecord(activeDatabase, GAMES_STORE, {
          key: recordKey(userId, gameId), userId, gameId, game: clone(game),
          updatedAt: game?.clientUpdatedAt || new Date().toISOString(),
        }));
      },
      async saveGameMutation(game, mutation) {
        const gameId = String(game?.id || mutation?.gameId || "");
        if (!gameId) throw new Error("A stable game id is required for offline storage.");
        const key = recordKey(userId, gameId);
        const gameRecord = {
          key, userId, gameId, game: clone(game),
          updatedAt: game?.clientUpdatedAt || new Date().toISOString(),
        };
        const mutationRecord = {
          ...clone(mutation), key, userId, gameId,
          queuedAt: new Date().toISOString(),
        };
        await withFallback(async (activeDatabase) => {
          if (!activeDatabase) {
            const mutations = readFallback(userId, MUTATIONS_STORE).filter((record) => record.key !== key);
            mutations.push(mutationRecord);
            writeFallback(userId, MUTATIONS_STORE, mutations);
            const games = readFallback(userId, GAMES_STORE).filter((record) => record.key !== key);
            games.push(gameRecord);
            writeFallback(userId, GAMES_STORE, games);
            return;
          }
          const transaction = activeDatabase.transaction([GAMES_STORE, MUTATIONS_STORE], "readwrite");
          const completed = transactionComplete(transaction);
          transaction.objectStore(GAMES_STORE).put(gameRecord);
          transaction.objectStore(MUTATIONS_STORE).put(mutationRecord);
          await completed;
          removeFallbackRecord(userId, GAMES_STORE, key);
          removeFallbackRecord(userId, MUTATIONS_STORE, key);
        });
      },
      async deleteGame(gameId) {
        const key = recordKey(userId, gameId);
        await withFallback((activeDatabase) => Promise.all([
          deleteRecord(activeDatabase, GAMES_STORE, userId, key),
          deleteRecord(activeDatabase, MUTATIONS_STORE, userId, key),
        ]));
      },
      async queueMutation(mutation) {
        const gameId = String(mutation?.gameId || mutation?.game?.id || "");
        if (!gameId) throw new Error("A stable game id is required for the sync queue.");
        await withFallback((activeDatabase) => putRecord(activeDatabase, MUTATIONS_STORE, {
          ...clone(mutation), key: recordKey(userId, gameId), userId, gameId,
          queuedAt: new Date().toISOString(),
        }));
      },
      async queueDelete(gameId, revision) {
        const key = recordKey(userId, gameId);
        const mutation = {
          type: "delete", key, userId, gameId, revision,
          queuedAt: new Date().toISOString(),
        };
        await withFallback(async (activeDatabase) => {
          if (!activeDatabase) {
            const mutations = readFallback(userId, MUTATIONS_STORE).filter((record) => record.key !== key);
            mutations.push(mutation);
            writeFallback(userId, MUTATIONS_STORE, mutations);
            writeFallback(userId, GAMES_STORE, readFallback(userId, GAMES_STORE).filter((record) => record.key !== key));
            return;
          }
          const transaction = activeDatabase.transaction([GAMES_STORE, MUTATIONS_STORE], "readwrite");
          const completed = transactionComplete(transaction);
          transaction.objectStore(GAMES_STORE).delete(key);
          transaction.objectStore(MUTATIONS_STORE).put(mutation);
          await completed;
          removeFallbackRecord(userId, GAMES_STORE, key);
          removeFallbackRecord(userId, MUTATIONS_STORE, key);
        });
      },
      async loadMutations() {
        const records = await getUserRecords(database, MUTATIONS_STORE, userId);
        return records.sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt))).map(clone);
      },
      async acknowledgeMutation(gameId, revision) {
        const key = recordKey(userId, gameId);
        const records = await getUserRecords(database, MUTATIONS_STORE, userId);
        const current = records.find((record) => record.key === key);
        if (!current || Number(current.revision) <= Number(revision)) {
          await withFallback((activeDatabase) => deleteRecord(activeDatabase, MUTATIONS_STORE, userId, key));
        }
      },
    };
  }

  const api = { createStore, recordKey };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (globalScope) globalScope.hittingLogOfflineStore = api;
})(typeof window !== "undefined" ? window : globalThis);
