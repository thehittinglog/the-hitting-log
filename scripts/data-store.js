(function () {
  const storageKey = "hitting-log-games";
  const accountsKey = "hitting-log-accounts";
  const currentUserKey = "hitting-log-current-user";
  const gamesTable = "hitting_log_games";
  const draftsTable = "hitting_log_drafts";
  const profilesTable = "hitting_log_profiles";
  let gamesCache = [];
  let profileCache = null;
  let authenticatedUser = null;
  let initialized = false;
  let offlineStore = null;
  let syncTimer = null;
  let syncRunning = false;
  let syncRequested = false;
  let syncRetryCount = 0;
  let saveStatus = "saved";
  const saveStatusListeners = new Set();
  const hitResults = new Set(["Single", "Double", "Triple", "Home Run"]);
  const outResults = new Set(["Out"]);
  const resultLabels = {
    hot_cold: "Hot/Cold Zones",
    called_strike: "Called Strike",
    swinging_strike: "Swinging Strike",
    foul_ball: "Foul Ball",
    left_field_line: "Left Field Line",
    right_field_line: "Right Field Line",
    straight_back: "Straight Back",
    ground_ball: "Ground Ball",
    line_drive: "Line Drive",
    fly_ball: "Fly Ball",
    single: "Single",
    double: "Double",
    triple: "Triple",
    home_run: "Home Run",
    homerun: "Home Run",
    HomeRun: "Home Run",
    out: "Out",
    fielders_choice: "Fielder's Choice",
    reached_on_error: "ROE",
    roe: "ROE",
    sac_fly: "Sac Fly",
    sac_bunt: "Sac Bunt",
    drag_bunt: "Drag Bunt",
    walk: "Walk",
    strikeout: "Strikeout",
    hit_by_pitch: "HBP",
    hbp: "HBP",
    on_time: "On Time",
    ontime: "On Time",
    early: "Early",
    late: "Late",
    singles: "Single",
    doubles: "Double",
    triples: "Triple",
    home_runs: "Home Run",
    outs: "Out",
    "called strike": "Called Strike",
    "swinging strike": "Swinging Strike",
    "foul ball": "Foul Ball",
    "left field line": "Left Field Line",
    "right field line": "Right Field Line",
    "straight back": "Straight Back",
    "ground ball": "Ground Ball",
    "line drive": "Line Drive",
    "fly ball": "Fly Ball",
    "home run": "Home Run",
    "on time": "On Time",
    "fielder's choice": "Fielder's Choice",
    "fielders choice": "Fielder's Choice",
    "sac fly": "Sac Fly",
    "sac bunt": "Sac Bunt",
    "drag bunt": "Drag Bunt",
  };
  const pitchLocations = window.hittingLogPitchGrid?.locations || [];

  function setSaveStatus(status, details = {}) {
    saveStatus = status;
    saveStatusListeners.forEach((listener) => listener({ status, ...details }));
  }

  function subscribeToSaveStatus(listener) {
    if (typeof listener !== "function") return () => {};
    saveStatusListeners.add(listener);
    listener({ status: saveStatus });
    return () => saveStatusListeners.delete(listener);
  }

  function getDeviceId() {
    const key = "hitting-log-device-id";
    let deviceId = localStorage.getItem(key);
    if (!deviceId) {
      deviceId = window.crypto?.randomUUID?.() || `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(key, deviceId);
    }
    return deviceId;
  }

  function getGameSync(game) {
    return game?._sync && typeof game._sync === "object" ? game._sync : {};
  }

  function isBrowserOffline() {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  function isRecoverableCloudError(error) {
    const status = Number(error?.status || error?.httpStatus);
    const message = String(error?.message || "");
    return isBrowserOffline()
      || status === 401
      || status === 403
      || status >= 500
      || /failed to fetch|network|load failed|offline|jwt|session|token/i.test(message);
  }

  function withNextLocalRevision(game) {
    const current = getGameSync(game);
    const updatedAt = new Date().toISOString();
    return {
      ...game,
      clientUpdatedAt: updatedAt,
      _sync: {
        ...current,
        deviceId: getDeviceId(),
        clientRevision: Math.max(0, Number(current.clientRevision) || 0) + 1,
        serverVersion: Math.max(0, Number(current.serverVersion) || 0),
        updatedAt,
      },
    };
  }

  function normalizeEmail(email) {
    return String(email || "").trim().toLowerCase();
  }

  function normalizeHandedness(handedness) {
    return handedness === "right" || handedness === "left" ? handedness : null;
  }

  function normalizeDateOfBirth(dateOfBirth) {
    return window.hittingLogAgeEligibility?.normalizeDateOfBirth(dateOfBirth) || null;
  }

  function normalizeGuardianPermission(value) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  function isMissingProfileColumnError(error, columnName) {
    const message = String(error?.message || "").toLowerCase();
    return (
      ["42703", "PGRST204"].includes(error?.code) && message.includes(columnName)
    ) || (
      message.includes(columnName) &&
      (message.includes("does not exist") || message.includes("could not find"))
    );
  }

  function isMissingEligibilityColumnError(error) {
    return isMissingProfileColumnError(error, "date_of_birth")
      || isMissingProfileColumnError(error, "guardian_permission_confirmed_at");
  }

  function logOperation(operation, details = {}) {
    console.info(`[DataStore] ${operation}`, {
      userId: authenticatedUser?.id || null,
      ...details,
    });
  }

  function logFailure(operation, error, details = {}) {
    console.error(`[DataStore] ${operation} failed`, {
      userId: authenticatedUser?.id || null,
      message: error?.message || String(error),
      ...details,
      error,
    });
  }

  function getLegacyCurrentUserEmail() {
    try {
      const savedUser = JSON.parse(localStorage.getItem(currentUserKey) || "null");
      return savedUser && typeof savedUser.email === "string" ? normalizeEmail(savedUser.email) : "";
    } catch (error) {
      logFailure("legacy user marker load", error);
      return "";
    }
  }

  function getLegacyGamesStorageKey() {
    const email = authenticatedUser?.email ? normalizeEmail(authenticatedUser.email) : getLegacyCurrentUserEmail();
    return email ? `${storageKey}-${email}` : "";
  }

  function readLegacyGames() {
    const key = getLegacyGamesStorageKey();
    if (!key) {
      return [];
    }

    try {
      const savedGames = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(savedGames) ? savedGames : [];
    } catch (error) {
      logFailure("legacy games load", error, { key });
      return [];
    }
  }

  async function getClient() {
    const client = await window.hittingLogSupabaseReady;
    if (!client) {
      throw new Error("Supabase data storage is not configured.");
    }
    return client;
  }

  function requireUser() {
    if (!authenticatedUser?.id) {
      throw new Error("An authenticated Supabase user is required for data access.");
    }
    return authenticatedUser;
  }

  async function getVerifiedUser(client) {
    if (typeof client.auth.getSession === "function") {
      const sessionResult = await client.auth.getSession();
      const sessionUser = sessionResult.data?.session?.user;
      if (sessionUser?.id) return sessionUser;
    }
    const { data, error } = await client.auth.getUser();
    if (error) throw error;
    if (!data?.user?.id) {
      throw new Error("No authenticated Supabase user is available.");
    }
    return data.user;
  }

  function getLegacyAccount() {
    try {
      const accounts = JSON.parse(localStorage.getItem(accountsKey) || "[]");
      if (!Array.isArray(accounts) || !authenticatedUser?.email) {
        return null;
      }
      const email = normalizeEmail(authenticatedUser.email);
      return accounts.find((account) => normalizeEmail(account?.email || "") === email) || null;
    } catch (error) {
      logFailure("legacy profile load", error);
      return null;
    }
  }

  function removeLegacyAccount() {
    if (!authenticatedUser?.email) {
      return;
    }
    try {
      const accounts = JSON.parse(localStorage.getItem(accountsKey) || "[]");
      const authenticatedEmail = normalizeEmail(authenticatedUser.email);
      const remainingAccounts = Array.isArray(accounts)
        ? accounts.filter((account) => normalizeEmail(account?.email || "") !== authenticatedEmail)
        : [];
      if (remainingAccounts.length) {
        localStorage.setItem(accountsKey, JSON.stringify(remainingAccounts));
      } else {
        localStorage.removeItem(accountsKey);
      }
      logOperation("legacy profile cleanup succeeded");
    } catch (error) {
      logFailure("legacy profile cleanup", error);
    }
  }

  async function loadProfileFromCloud(client) {
    const user = requireUser();
    logOperation("profile load started");
    let result = await client
      .from(profilesTable)
      .select("user_id, athlete_name, sport_type, handedness, date_of_birth, guardian_permission_confirmed_at, updated_at")
      .eq("user_id", user.id)
      .maybeSingle();

    if (isMissingEligibilityColumnError(result.error)) {
      console.warn("[DataStore] Profile schema does not include age eligibility fields; loading the backwards-compatible profile shape.", {
        userId: user.id,
        code: result.error.code || null,
      });
      result = await client
        .from(profilesTable)
        .select("user_id, athlete_name, sport_type, handedness, updated_at")
        .eq("user_id", user.id)
        .maybeSingle();
    }

    if (isMissingProfileColumnError(result.error, "handedness")) {
      console.warn("[DataStore] Profile schema does not include handedness; loading the backwards-compatible profile shape.", {
        userId: user.id,
        code: result.error.code || null,
      });
      result = await client
        .from(profilesTable)
        .select("user_id, athlete_name, sport_type, updated_at")
        .eq("user_id", user.id)
        .maybeSingle();
    }

    const { data, error } = result;
    if (error) {
      throw error;
    }

    profileCache = data
      ? {
          userId: data.user_id,
          athleteName: data.athlete_name || "",
          sportType: data.sport_type === "softball" ? "softball" : "baseball",
          handedness: normalizeHandedness(data.handedness),
          dateOfBirth: normalizeDateOfBirth(data.date_of_birth),
          guardianPermissionConfirmedAt: normalizeGuardianPermission(data.guardian_permission_confirmed_at),
        }
      : null;
    logOperation("profile load succeeded", { found: Boolean(data) });
    return profileCache;
  }

  async function saveProfile(profile, clientOverride) {
    const client = clientOverride || await getClient();
    const user = requireUser();
    const savedProfile = {
      athleteName: String(profile?.athleteName || "").trim(),
      sportType: profile?.sportType === "softball" ? "softball" : "baseball",
      handedness: normalizeHandedness(profile?.handedness),
      dateOfBirth: normalizeDateOfBirth(profile?.dateOfBirth),
      guardianPermissionConfirmedAt: normalizeGuardianPermission(profile?.guardianPermissionConfirmedAt),
    };
    logOperation("profile save started");

    try {
      let result = await client
        .from(profilesTable)
        .upsert({
          user_id: user.id,
          athlete_name: savedProfile.athleteName,
          sport_type: savedProfile.sportType,
          handedness: savedProfile.handedness,
          date_of_birth: savedProfile.dateOfBirth,
          guardian_permission_confirmed_at: savedProfile.guardianPermissionConfirmedAt,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id" })
        .select("user_id, athlete_name, sport_type, handedness, date_of_birth, guardian_permission_confirmed_at")
        .single();

      if (isMissingEligibilityColumnError(result.error)) {
        if (savedProfile.dateOfBirth || savedProfile.guardianPermissionConfirmedAt) {
          const schemaError = new Error("Date of birth cannot be saved until the profile database update is applied.");
          schemaError.code = "PROFILE_DATE_OF_BIRTH_SCHEMA_MISSING";
          schemaError.supabaseCode = result.error?.code || null;
          schemaError.httpStatus = result.error?.status || null;
          schemaError.table = profilesTable;
          throw schemaError;
        }

        console.warn("[DataStore] Profile schema does not include age eligibility fields; saving the backwards-compatible profile shape.", {
          userId: user.id,
          code: result.error.code || null,
        });
        result = await client
          .from(profilesTable)
          .upsert({
            user_id: user.id,
            athlete_name: savedProfile.athleteName,
            sport_type: savedProfile.sportType,
            handedness: savedProfile.handedness,
            updated_at: new Date().toISOString(),
          }, { onConflict: "user_id" })
          .select("user_id, athlete_name, sport_type, handedness")
          .single();
      }

      if (isMissingProfileColumnError(result.error, "handedness")) {
        if (savedProfile.handedness) {
          const schemaError = new Error("Hitter handedness cannot be saved until the profile database update is applied.");
          schemaError.code = "PROFILE_HANDEDNESS_SCHEMA_MISSING";
          throw schemaError;
        }

        console.warn("[DataStore] Profile schema does not include handedness; saving the backwards-compatible profile shape.", {
          userId: user.id,
          code: result.error.code || null,
        });
        result = await client
          .from(profilesTable)
          .upsert({
            user_id: user.id,
            athlete_name: savedProfile.athleteName,
            sport_type: savedProfile.sportType,
            updated_at: new Date().toISOString(),
          }, { onConflict: "user_id" })
          .select("user_id, athlete_name, sport_type")
          .single();
      }

      const { data, error } = result;
      if (error) {
        throw error;
      }
      if (data?.user_id !== user.id) {
        throw new Error("Supabase did not confirm the saved profile.");
      }

      profileCache = {
        userId: data.user_id,
        athleteName: data.athlete_name || "",
        sportType: data.sport_type === "softball" ? "softball" : "baseball",
        handedness: normalizeHandedness(data.handedness),
        dateOfBirth: normalizeDateOfBirth(data.date_of_birth),
        guardianPermissionConfirmedAt: normalizeGuardianPermission(data.guardian_permission_confirmed_at),
      };
      logOperation("profile save succeeded");
      return profileCache;
    } catch (error) {
      logFailure("profile save", error);
      throw error;
    }
  }

  async function migrateLegacyProfile(client) {
    if (profileCache) {
      removeLegacyAccount();
      return;
    }
    const legacyAccount = getLegacyAccount();
    const metadata = authenticatedUser?.user_metadata || {};
    const profile = {
      athleteName:
        legacyAccount?.athleteName ||
        metadata.athlete_name ||
        metadata.athleteName ||
        metadata.full_name ||
        "",
      sportType: legacyAccount?.sportType || metadata.sport_type || "baseball",
      handedness: null,
      dateOfBirth: normalizeDateOfBirth(metadata.date_of_birth),
      guardianPermissionConfirmedAt: normalizeGuardianPermission(metadata.guardian_permission_confirmed_at),
    };
    await saveProfile(profile, client);
    if (legacyAccount) {
      removeLegacyAccount();
    }
  }

  async function loadGamesFromCloud(client) {
    const user = requireUser();
    logOperation("games load started");
    try {
      let gamesResult = await client
        .from(gamesTable)
        .select("game_id, payload, updated_at, server_version")
        .eq("user_id", user.id);
      if (isMissingProfileColumnError(gamesResult.error, "server_version")) {
        gamesResult = await client.from(gamesTable).select("game_id, payload, updated_at").eq("user_id", user.id);
      }
      if (gamesResult.error) throw gamesResult.error;

      let draftsResult;
      try {
        draftsResult = await client
          .from(draftsTable)
          .select("game_id, payload, updated_at, server_version")
          .eq("user_id", user.id);
      } catch (draftReadError) {
        if (!/Unexpected table: hitting_log_drafts/.test(draftReadError?.message || "")) throw draftReadError;
        draftsResult = { data: [], error: null };
      }
      if (draftsResult.error?.code === "42P01" || /hitting_log_drafts.*(?:does not exist|schema cache)/i.test(draftsResult.error?.message || "")) {
        draftsResult = { data: [], error: null };
      }
      if (draftsResult.error) throw draftsResult.error;

      const rowsByGameId = new Map();
      const taggedRows = [
        ...(Array.isArray(gamesResult.data) ? gamesResult.data.map((row) => ({ ...row, source: "game" })) : []),
        ...(Array.isArray(draftsResult.data) ? draftsResult.data.map((row) => ({ ...row, source: "draft" })) : []),
      ];
      taggedRows.forEach((row) => {
        const gameId = row.game_id || getGameIdentity(row.payload);
        if (!gameId) return;
        if (!rowsByGameId.has(gameId)) rowsByGameId.set(gameId, []);
        rowsByGameId.get(gameId).push(row);
      });
      const pendingDeleteIds = new Set((await offlineStore.loadMutations())
        .filter((mutation) => mutation.type === "delete")
        .map((mutation) => mutation.gameId));
      const cloudGames = Array.from(rowsByGameId.values()).map((rows) => {
        const draftRow = rows.find((row) => row.source === "draft");
        const chosen = rows.slice().sort((left, right) => {
          const timeDifference = String(right.updated_at || "").localeCompare(String(left.updated_at || ""));
          return timeDifference || (right.source === "draft" ? 1 : -1);
        })[0];
        return normalizeStoredGame({
          ...chosen.payload,
          _sync: {
            ...(chosen.payload?._sync || {}),
            serverVersion: chosen.source === "draft"
              ? Number(chosen.server_version) || 0
              : Number(chosen.server_version) || Number(chosen.payload?._sync?.serverVersion) || 0,
            draftServerVersion: Number(draftRow?.server_version) || 0,
            cloudUpdatedAt: chosen.updated_at || null,
          },
        });
      }).filter((game) => game && typeof game === "object" && !pendingDeleteIds.has(getGameIdentity(game)));
      const localById = new Map(gamesCache.map((game) => [getGameIdentity(game), game]));
      cloudGames.forEach((game) => {
        const gameId = getGameIdentity(game);
        const local = localById.get(gameId);
        const localHasPendingRevision = Number(getGameSync(local).clientRevision) > Number(getGameSync(local).acknowledgedRevision);
        if (!local || !localHasPendingRevision) localById.set(gameId, game);
      });
      gamesCache = Array.from(localById.values());
      await Promise.all(gamesCache.map((game) => offlineStore?.saveGame(game)));
      logOperation("games load succeeded", { count: gamesCache.length });
      return gamesCache;
    } catch (error) {
      logFailure("games load", error);
      throw error;
    }
  }

  async function persistGameMutation(game) {
    const user = requireUser();
    const sync = getGameSync(game);
    const mutation = {
      type: "upsert",
      gameId: getGameIdentity(game),
      game,
      revision: Number(sync.clientRevision) || 0,
      baseServerVersion: Number(sync.serverVersion) || 0,
    };
    if (typeof offlineStore.saveGameMutation === "function") await offlineStore.saveGameMutation(game, mutation);
    else {
      await offlineStore.saveGame(game);
      await offlineStore.queueMutation(mutation);
    }
    setSaveStatus(isBrowserOffline() ? "offline" : "saving", { gameId: game.id });
    scheduleSync();
    logOperation("game saved on device", { gameId: game.id, revision: sync.clientRevision, userId: user.id });
  }

  function isDraftGame(game) {
    return game?.status === "in_progress";
  }

  async function syncMutation(client, mutation) {
    const user = requireUser();
    if (mutation.type === "delete") {
      const gameDelete = await client.from(gamesTable).delete().eq("user_id", user.id).eq("game_id", mutation.gameId);
      if (gameDelete.error) throw gameDelete.error;
      try {
        const draftDelete = await client.from(draftsTable).delete().eq("user_id", user.id).eq("game_id", mutation.gameId);
        if (draftDelete.error && draftDelete.error.code !== "42P01") throw draftDelete.error;
      } catch (draftDeleteError) {
        if (!/Unexpected table: hitting_log_drafts/.test(draftDeleteError?.message || "")) throw draftDeleteError;
      }
      const gameCheck = await client.from(gamesTable).select("game_id").eq("user_id", user.id).eq("game_id", mutation.gameId).limit(1);
      if (gameCheck.error) throw gameCheck.error;
      if (!Array.isArray(gameCheck.data) || gameCheck.data.length) throw new Error("Supabase did not confirm the deleted game.");
      try {
        const draftCheck = await client.from(draftsTable).select("game_id").eq("user_id", user.id).eq("game_id", mutation.gameId).limit(1);
        if (draftCheck.error && draftCheck.error.code !== "42P01") throw draftCheck.error;
        if (Array.isArray(draftCheck.data) && draftCheck.data.length) throw new Error("Supabase did not confirm the deleted draft.");
      } catch (draftCheckError) {
        if (!/Unexpected table: hitting_log_drafts/.test(draftCheckError?.message || "")) throw draftCheckError;
      }
      return { saved: true, serverVersion: 0 };
    }
    const game = normalizeStoredGame(mutation.game);
    const sync = getGameSync(game);
    const rpcResult = typeof client.rpc === "function" ? await client.rpc("save_hitting_log_game_versioned", {
      p_game_id: mutation.gameId,
      p_payload: game,
      p_is_draft: isDraftGame(game),
      p_base_server_version: Number(mutation.baseServerVersion) || 0,
      p_client_revision: Number(mutation.revision) || 0,
      p_device_id: sync.deviceId || getDeviceId(),
      p_client_updated_at: game.clientUpdatedAt || sync.updatedAt || new Date().toISOString(),
    }) : { data: null, error: { code: "42883", message: "save_hitting_log_game_versioned is unavailable" } };

    if (rpcResult.error && (rpcResult.error.code === "42883" || /save_hitting_log_game_versioned/i.test(rpcResult.error.message || ""))) {
      const targetTable = isDraftGame(game) ? draftsTable : gamesTable;
      const { data, error } = await client.from(targetTable).upsert([{
        user_id: user.id, game_id: mutation.gameId, payload: game, updated_at: new Date().toISOString(),
      }], { onConflict: "user_id,game_id" }).select("user_id, game_id");
      if (error) throw error;
      if (!Array.isArray(data) || data[0]?.user_id !== user.id) throw new Error("Supabase did not confirm the saved game.");
      if (!isDraftGame(game)) {
        try {
          await client.from(draftsTable).delete().eq("user_id", user.id).eq("game_id", mutation.gameId);
        } catch (draftDeleteError) {
          if (!/Unexpected table: hitting_log_drafts/.test(draftDeleteError?.message || "")) throw draftDeleteError;
        }
      }
      return { saved: true, serverVersion: Number(sync.serverVersion) || 0 };
    }
    if (rpcResult.error) throw rpcResult.error;
    const result = Array.isArray(rpcResult.data) ? rpcResult.data[0] : rpcResult.data;
    return {
      saved: result?.saved !== false,
      conflict: result?.conflict === true,
      serverVersion: Number(result?.server_version) || Number(sync.serverVersion) || 0,
    };
  }

  async function flushSyncQueue() {
    if (syncRunning) {
      syncRequested = true;
      return;
    }
    if (!offlineStore || !authenticatedUser?.id) return;
    if (isBrowserOffline()) {
      setSaveStatus("offline");
      return;
    }
    syncRunning = true;
    window.clearTimeout?.(syncTimer);
    try {
      const client = await getClient();
      const mutations = await offlineStore.loadMutations();
      if (!mutations.length) {
        syncRetryCount = 0;
        setSaveStatus("saved");
        return;
      }
      setSaveStatus("saving");
      for (const mutation of mutations) {
        const result = await syncMutation(client, mutation);
        if (result.conflict || !result.saved) {
          setSaveStatus("conflict", { gameId: mutation.gameId });
          return;
        }
        const index = gamesCache.findIndex((game) => getGameIdentity(game) === mutation.gameId);
        if (index >= 0) {
          const sync = getGameSync(gamesCache[index]);
          gamesCache[index] = {
            ...gamesCache[index],
            _sync: {
              ...sync,
              serverVersion: result.serverVersion,
              acknowledgedRevision: Math.max(Number(sync.acknowledgedRevision) || 0, Number(mutation.revision) || 0),
              cloudUpdatedAt: new Date().toISOString(),
            },
          };
          await offlineStore.saveGame(gamesCache[index]);
        }
        await offlineStore.acknowledgeMutation(mutation.gameId, mutation.revision);
        const newerMutation = (await offlineStore.loadMutations()).find((pending) => (
          pending.gameId === mutation.gameId && Number(pending.revision) > Number(mutation.revision)
        ));
        if (newerMutation) {
          await offlineStore.queueMutation({
            ...newerMutation,
            baseServerVersion: result.serverVersion,
            game: {
              ...newerMutation.game,
              _sync: { ...getGameSync(newerMutation.game), serverVersion: result.serverVersion },
            },
          });
        }
      }
      syncRetryCount = 0;
      const remainingMutations = await offlineStore.loadMutations();
      if (remainingMutations.length) {
        setSaveStatus("saving");
        scheduleSync(50);
      } else {
        setSaveStatus("saved");
      }
    } catch (error) {
      if (/FREE_GAME_LIMIT_REACHED|invalid game payload/i.test(String(error?.message || ""))) {
        setSaveStatus("conflict", { error });
        logFailure("offline queue requires user action", error);
        return;
      }
      syncRetryCount += 1;
      setSaveStatus(isBrowserOffline() ? "offline" : "retrying", { error });
      const delay = Math.min(60000, 1000 * (2 ** Math.min(syncRetryCount, 6)));
      if (typeof window.setTimeout === "function") syncTimer = window.setTimeout(flushSyncQueue, delay);
      logFailure("offline queue sync", error, { retryInMs: delay });
    } finally {
      syncRunning = false;
      if (syncRequested) {
        syncRequested = false;
        void flushSyncQueue();
      }
    }
  }

  function scheduleSync(delay = 750) {
    window.clearTimeout?.(syncTimer);
    if (typeof window.setTimeout === "function") syncTimer = window.setTimeout(flushSyncQueue, delay);
  }

  async function upsertGamesToCloud(games, clientOverride) {
    const client = clientOverride || await getClient();
    const user = requireUser();
    const normalizedGames = games.map(normalizeStoredGame);
    if (!normalizedGames.length) {
      return [];
    }
    const rows = normalizedGames.map((game) => ({
      user_id: user.id,
      game_id: getGameIdentity(game),
      payload: game,
      updated_at: new Date().toISOString(),
    }));
    logOperation("games save started", { count: rows.length, gameIds: rows.map((row) => row.game_id) });

    try {
      const { data, error } = await client
        .from(gamesTable)
        .upsert(rows, { onConflict: "user_id,game_id" })
        .select("user_id, game_id");

      if (error) {
        throw error;
      }
      if (!Array.isArray(data) || data.length !== rows.length || data.some((row) => row.user_id !== user.id)) {
        throw new Error("Supabase did not confirm every saved game.");
      }
      logOperation("games save succeeded", { count: data.length, gameIds: data.map((row) => row.game_id) });
      return normalizedGames;
    } catch (error) {
      logFailure("games save", error, { gameIds: rows.map((row) => row.game_id) });
      throw error;
    }
  }

  async function migrateLegacyGames(client) {
    const legacyGames = readLegacyGames();
    if (!legacyGames.length) {
      return;
    }
    const gamesById = new Map(gamesCache.map((game) => [getGameIdentity(game), game]));
    const newLegacyGames = [];
    legacyGames.map(normalizeStoredGame).forEach((game) => {
      const gameId = getGameIdentity(game);
      if (!gamesById.has(gameId)) {
        gamesById.set(gameId, game);
        newLegacyGames.push(game);
      }
    });
    const mergedGames = Array.from(gamesById.values());
    logOperation("legacy games migration started", {
      localCount: legacyGames.length,
      newCloudCount: newLegacyGames.length,
    });
    await upsertGamesToCloud(newLegacyGames, client);
    gamesCache = mergedGames;
    const legacyKey = getLegacyGamesStorageKey();
    if (legacyKey) {
      localStorage.removeItem(legacyKey);
    }
    logOperation("legacy games migration succeeded", { count: legacyGames.length });
  }

  async function initializeDataStore() {
    if (initialized) {
      return { games: getSavedGames(), profile: profileCache, user: authenticatedUser };
    }

    let stage = "supabase_client";
    let client = null;
    let cloudAvailable = true;
    try {
      client = await getClient();
      stage = "authenticated_user";
      authenticatedUser = await getVerifiedUser(client);
      logOperation("authenticated user load succeeded");
      stage = "device_cache";
      if (window.hittingLogOfflineStore?.createStore) {
        offlineStore = await window.hittingLogOfflineStore.createStore(authenticatedUser.id);
      } else {
        const memoryMutations = new Map();
        offlineStore = {
          loadGames: async () => [], saveGame: async () => {}, deleteGame: async (gameId) => memoryMutations.delete(gameId),
          saveGameMutation: async (_game, mutation) => memoryMutations.set(mutation.gameId, mutation),
          queueMutation: async (mutation) => memoryMutations.set(mutation.gameId, mutation),
          queueDelete: async (gameId, revision) => memoryMutations.set(gameId, { type: "delete", gameId, revision }),
          loadMutations: async () => Array.from(memoryMutations.values()),
          acknowledgeMutation: async (gameId, revision) => {
            if (Number(memoryMutations.get(gameId)?.revision) <= Number(revision)) memoryMutations.delete(gameId);
          },
        };
      }
      gamesCache = (await offlineStore.loadGames()).map(normalizeStoredGame);
      const cachedGamesById = new Map(gamesCache.map((game) => [getGameIdentity(game), game]));
      (await offlineStore.loadMutations()).forEach((mutation) => {
        if (mutation.type === "delete") cachedGamesById.delete(mutation.gameId);
        else if (mutation.game) cachedGamesById.set(mutation.gameId, normalizeStoredGame(mutation.game));
      });
      gamesCache = Array.from(cachedGamesById.values());
      stage = "cloud_reads";
      try {
        await Promise.all([loadGamesFromCloud(client), loadProfileFromCloud(client)]);
      } catch (cloudError) {
        if (!isRecoverableCloudError(cloudError)) throw cloudError;
        cloudAvailable = false;
        setSaveStatus(isBrowserOffline() ? "offline" : "retrying", { error: cloudError });
        logFailure("cloud reads deferred after a recoverable interruption", cloudError);
      }
      if (cloudAvailable) {
        stage = "profile_initialization";
        await migrateLegacyProfile(client);
        stage = "legacy_games_migration";
        await migrateLegacyGames(client);
      }
      localStorage.removeItem(currentUserKey);
      initialized = true;
      window.addEventListener?.("online", () => void flushSyncQueue());
      window.addEventListener?.("offline", () => setSaveStatus("offline"));
      void flushSyncQueue();
      return { games: getSavedGames(), profile: profileCache, user: authenticatedUser };
    } catch (error) {
      logFailure("initialization", error, {
        stage,
        errorCode: error?.code || null,
        supabaseCode: error?.supabaseCode || null,
        httpStatus: error?.httpStatus || error?.status || null,
        table: error?.table || null,
      });
      throw error;
    }
  }

  function clearDataStore() {
    gamesCache = [];
    profileCache = null;
    authenticatedUser = null;
    offlineStore = null;
    initialized = false;
    logOperation("in-memory data cleared");
  }

  function getGameIdentity(game) {
    if (!game || typeof game !== "object") {
      return "";
    }

    return game.id || `${game.date || ""}-${game.opponent || ""}`;
  }

  function normalizeStoredGame(game) {
    return game && typeof window.normalizeGame === "function" ? window.normalizeGame(game) : game;
  }

  function normalizeResultName(result) {
    if (typeof result !== "string") {
      return "";
    }

    const trimmed = result.trim();
    const lookupKey = trimmed.toLowerCase().replace(/-/g, "_").replace(/\s+/g, "_");
    const compactKey = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");

    return (
      resultLabels[trimmed] ||
      resultLabels[lookupKey] ||
      resultLabels[lookupKey.replace(/_/g, " ")] ||
      resultLabels[compactKey] ||
      trimmed
    );
  }

  function getSavedGames() {
    return gamesCache.map((game) => normalizeStoredGame(game));
  }

  async function saveGame(game) {
    const games = getSavedGames();
    const currentGame = games.find((saved) => getGameIdentity(saved) === getGameIdentity(game));
    const currentSync = getGameSync(currentGame);
    const incomingSync = getGameSync(game);
    const transitioningCompletedGameToDraft = !isDraftGame(currentGame) && isDraftGame(game) && Boolean(currentGame);
    const savedGame = normalizeStoredGame(withNextLocalRevision({
      ...game,
      _sync: {
        ...incomingSync,
        ...currentSync,
        clientRevision: Math.max(Number(currentSync.clientRevision) || 0, Number(incomingSync.clientRevision) || 0),
        ...(transitioningCompletedGameToDraft ? {
          completedServerVersion: Number(currentSync.serverVersion) || 0,
          serverVersion: Number(currentSync.draftServerVersion) || 0,
        } : {}),
      },
    }));
    const gameId = getGameIdentity(savedGame);
    const existingIndex = games.findIndex((saved) => {
      const savedId = saved && saved.id ? saved.id : `${saved?.date || ""}-${saved?.opponent || ""}`;
      return savedId === gameId;
    });

    if (existingIndex >= 0) {
      games[existingIndex] = savedGame;
    } else {
      games.push(savedGame);
    }

    gamesCache = games;
    setSaveStatus("saving", { gameId: savedGame.id });
    try {
      await persistGameMutation(savedGame);
      if (typeof window.setTimeout !== "function") await flushSyncQueue();
      return savedGame;
    } catch (error) {
      setSaveStatus("conflict", { gameId: savedGame.id, error });
      throw error;
    }
  }

  async function saveGameBatch(games) {
    const normalizedGames = [];
    for (const game of games) normalizedGames.push(await saveGame(game));
    const gamesById = new Map(gamesCache.map((game) => [getGameIdentity(game), game]));
    normalizedGames.forEach((game) => gamesById.set(getGameIdentity(game), game));
    gamesCache = Array.from(gamesById.values());
    return normalizedGames;
  }

  async function deleteGame(gameId) {
    const user = requireUser();
    const deletedGame = gamesCache.find((game) => getGameIdentity(game) === gameId) || null;
    logOperation("game delete started", { gameId });
    try {
      gamesCache = gamesCache.filter((game) => getGameIdentity(game) !== gameId);
      await offlineStore?.queueDelete(gameId, Date.now());
      setSaveStatus(isBrowserOffline() ? "offline" : "saving", { gameId });
      scheduleSync(0);
      if (typeof window.setTimeout !== "function") await flushSyncQueue();
      logOperation("game delete saved on device", { gameId, userId: user.id });
    } catch (error) {
      if (deletedGame && !gamesCache.some((game) => getGameIdentity(game) === gameId)) gamesCache.push(deletedGame);
      logFailure("game delete", error, { gameId });
      throw error;
    }
  }

  function getAllAtBats(games = getSavedGames()) {
    return games.flatMap((game) => {
      if (!Array.isArray(game.atBats)) {
        return [];
      }

      return game.atBats.map((atBat) => ({ ...atBat, game }));
    });
  }

  function getPitchLocationId(pitch) {
    const savedLocation =
      pitch && pitch.location && typeof pitch.location === "object"
        ? pitch.location
        : {
            id: typeof pitch?.location === "string" ? pitch.location : "",
            label: typeof pitch?.locationLabel === "string" ? pitch.locationLabel : "",
          };
    const locationMatch = pitchLocations.find((location) => {
      return (
        location.id === savedLocation.id ||
        location.label === savedLocation.id ||
        location.id === savedLocation.label ||
        location.label === savedLocation.label ||
        location.id === pitch?.locationId ||
        location.label === pitch?.locationId
      );
    });

    return locationMatch ? locationMatch.id : "";
  }

  function getAtBatOutcome(atBat) {
    return normalizeResultName(
      atBat?.finalOutcome ||
        atBat?.outcome ||
        atBat?.battedBallOutcome ||
        atBat?.result ||
        ""
    );
  }

  function hasSavedFinalOutcome(pitch) {
    return Boolean(
      normalizeResultName(pitch?.battedBallOutcome || "") ||
        normalizeResultName(pitch?.outcome || "")
    );
  }

  function isBattedBallPitch(pitch) {
    return Boolean(
      pitch?.result === "batted_ball" ||
        pitch?.primaryResult === "batted_ball" ||
        pitch?.battedBallType
    );
  }

  function findOutcomePitchIndex(pitches) {
    for (let index = pitches.length - 1; index >= 0; index -= 1) {
      if (hasSavedFinalOutcome(pitches[index]) || isBattedBallPitch(pitches[index])) {
        return index;
      }
    }

    for (let index = pitches.length - 1; index >= 0; index -= 1) {
      if (getPitchLocationId(pitches[index])) {
        return index;
      }
    }

    return -1;
  }

  function getPitchResultNames(pitch, atBat, isOutcomePitch = false) {
    const atBatOutcome = getAtBatOutcome(atBat);
    const names = [
      normalizeResultName(pitch?.chartResult || ""),
      normalizeResultName(pitch?.strikeType || pitch?.strikeDetail || ""),
      normalizeResultName(pitch?.result || pitch?.primaryResult || ""),
      normalizeResultName(pitch?.foulDirection || ""),
      normalizeResultName(pitch?.battedBallType || ""),
      normalizeResultName(pitch?.battedBallOutcome || pitch?.outcome || ""),
      normalizeResultName(atBat?.timing || pitch?.timing || ""),
    ].filter(Boolean);

    if ((isOutcomePitch || isBattedBallPitch(pitch)) && atBatOutcome) {
      names.push(atBatOutcome);
    }

    if ((pitch?.result === "hit_by_pitch" || pitch?.battedBallOutcome === "hit_by_pitch") && !names.includes("HBP")) {
      names.push("HBP");
    }

    return Array.from(new Set(names));
  }

  function getAllPitches(games = getSavedGames()) {
    return games.flatMap((game) => {
      if (!Array.isArray(game.atBats) && Number(game?.stats?.atBats || game?.atBatCount || game?.atBats || 0) > 0) {
        console.warn("Saved game has at-bat stats but no pitch/location detail for charts", game);
      }

      if (!Array.isArray(game.atBats)) {
        return [];
      }

      return game.atBats.flatMap((atBat) => {
        if (!Array.isArray(atBat.pitches)) {
          return [];
        }

        const outcomePitchIndex = findOutcomePitchIndex(atBat.pitches);

        return atBat.pitches.map((pitch, pitchIndex) => ({
          ...pitch,
          atBat,
          game,
          locationId: getPitchLocationId(pitch),
          resultNames: getPitchResultNames(pitch, atBat, pitchIndex === outcomePitchIndex),
        }));
      });
    });
  }

  function createLocationBuckets() {
    return pitchLocations.reduce((buckets, location) => {
      buckets[location.id] = { count: 0, hits: 0, outs: 0 };
      return buckets;
    }, {});
  }

  function getChartDataForFilter(filterName, games = getSavedGames(), pitchPredicate) {
    const selectedFilter = normalizeResultName(filterName || "Hot/Cold Zones");
    const buckets = createLocationBuckets();
    const matchingPitches = [];

    getAllPitches(games).forEach((pitch) => {
      if (typeof pitchPredicate === "function" && !pitchPredicate(pitch)) {
        return;
      }

      if (!pitch.locationId || !buckets[pitch.locationId]) {
        return;
      }

      if (selectedFilter === "Hot/Cold Zones") {
        const outcome = pitch.resultNames.find((name) => hitResults.has(name) || outResults.has(name));

        if (hitResults.has(outcome)) {
          buckets[pitch.locationId].hits += 1;
          matchingPitches.push(pitch);
        } else if (outResults.has(outcome)) {
          buckets[pitch.locationId].outs += 1;
          matchingPitches.push(pitch);
        }

        return;
      }

      if (pitch.resultNames.includes(selectedFilter)) {
        buckets[pitch.locationId].count += 1;
        matchingPitches.push(pitch);
      }
    });

    return {
      filterName: selectedFilter,
      buckets,
      matchingPitches,
      matchingItems: matchingPitches,
      totalMatches: matchingPitches.length,
    };
  }

  window.dataStorePitchLocations = pitchLocations;
  window.initializeHittingLogDataStore = initializeDataStore;
  window.clearHittingLogDataStore = clearDataStore;
  window.getHittingLogProfile = () => profileCache;
  window.saveHittingLogProfile = saveProfile;
  window.getHittingLogAuthenticatedUser = () => authenticatedUser;
  window.getSavedGames = getSavedGames;
  window.saveGame = saveGame;
  window.saveGameBatchToCloud = saveGameBatch;
  window.deleteGameFromCloud = deleteGame;
  window.getAllAtBats = getAllAtBats;
  window.getAllPitches = getAllPitches;
  window.normalizeResultName = normalizeResultName;
  window.getChartDataForFilter = getChartDataForFilter;
  window.flushHittingLogSyncQueue = flushSyncQueue;
  window.subscribeHittingLogSaveStatus = subscribeToSaveStatus;
  window.getHittingLogSaveStatus = () => saveStatus;
})();
