"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildApprovedScoreResponse } = require("../api/hlp-scores")._test;

const root = path.resolve(__dirname, "..");
const migration = fs.readFileSync(path.join(root, "supabase/migrations/20261210_add_offline_drafts_and_versioned_saves.sql"), "utf8");
const dataStore = fs.readFileSync(path.join(root, "scripts/data-store.js"), "utf8");
const aiApi = fs.readFileSync(path.join(root, "api/hitting-ai.js"), "utf8");

assert.match(migration, /create table if not exists public\.hitting_log_drafts/i);
assert.doesNotMatch(migration, /delete from public\.hitting_log_games where payload ->> 'status' = 'in_progress'/i,
  "migration must retain compatibility shadows for cached frontends");
assert.match(migration, /on conflict \(user_id, game_id\) do update[\s\S]*where excluded\.updated_at > hitting_log_drafts\.updated_at/i,
  "rerunning the migration must not replace a newer recovered draft with an older shadow");
assert.match(migration, /alter table public\.hitting_log_drafts enable row level security/i);
["select", "insert", "update", "delete"].forEach((operation) => {
  assert.match(migration, new RegExp(`for ${operation} to authenticated[\\s\\S]*auth\\.uid\\(\\)\\) = user_id`, "i"));
});
assert.match(migration, /before insert or update of payload on public\.hitting_log_games/i,
  "free limits must be checked when a draft becomes completed");
assert.match(migration, /payload ->> 'status' is distinct from 'in_progress'/i,
  "draft shadows must not consume completed-game limits");
assert.match(migration, /if p_is_draft[\s\S]*insert into public\.hitting_log_games/i,
  "versioned draft saves must remain readable by cached frontends");
assert.match(dataStore, /pendingDeleteIds[\s\S]*mutation\.type === "delete"/,
  "pending discard tombstones must suppress stale cloud rows during recovery");
assert.match(dataStore, /clientRevision[\s\S]*acknowledgedRevision/,
  "newer local revisions must survive older acknowledgements");
assert.match(aiApi, /game\.status !== "in_progress"/,
  "AI analytics must exclude compatibility draft shadows");

const completed = { id: "complete", status: "completed", atBats: [{ outcome: "single", pitches: [] }] };
const draft = { id: "draft", status: "in_progress", atBats: [{ outcome: "home_run", pitches: [] }] };
const scores = buildApprovedScoreResponse([completed, draft]);
assert.deepEqual(Object.keys(scores.gameScores), ["complete"], "HLP analytics must exclude unfinished games");

console.log("Autosave production-readiness tests passed");
