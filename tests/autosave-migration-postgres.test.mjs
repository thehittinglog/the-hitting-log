import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const migration = fs.readFileSync(
  path.join(dirname, "../supabase/migrations/20261210_add_offline_drafts_and_versioned_saves.sql"),
  "utf8"
);
const db = new PGlite();

const ids = {
  free: "00000000-0000-4000-8000-000000000001",
  pro: "00000000-0000-4000-8000-000000000002",
  plus: "00000000-0000-4000-8000-000000000003",
  other: "00000000-0000-4000-8000-000000000004"
};

const payload = (id, status = "completed", athlete = "Athlete A") => JSON.stringify({
  id,
  status,
  athlete: { name: athlete },
  atBats: [{ id: `${id}-ab-1`, outcome: "single", pitches: [{ result: "ball", x: 0.2, y: 0.3 }] }],
  sprayChart: [{ x: 0.7, y: 0.4 }],
  heatMap: [{ x: 0.2, y: 0.3 }]
});

async function setUser(userId) {
  await db.exec("reset role");
  await db.exec(`set \"request.jwt.claim.sub\" = '${userId}'`);
  await db.exec("set role authenticated");
}

async function callSave({ gameId, body, draft, base = 0, revision = 1 }) {
  const result = await db.query(
    `select * from public.save_hitting_log_game_versioned($1, $2::jsonb, $3, $4, $5, $6, now())`,
    [gameId, JSON.stringify(body), draft, base, revision, "migration-test-device"]
  );
  return result.rows[0];
}

await db.exec(`
  create role anon nologin;
  create role authenticated nologin;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  grant usage on schema auth to authenticated;
  grant execute on function auth.uid() to authenticated;

  create table public.subscriptions (
    user_id uuid primary key references auth.users(id),
    plan text,
    subscription_status text
  );
  create table public.hitting_log_games (
    user_id uuid not null references auth.users(id) on delete cascade,
    game_id text not null,
    payload jsonb not null check (jsonb_typeof(payload) = 'object'),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (user_id, game_id)
  );
  alter table public.hitting_log_games enable row level security;
  grant select, insert, update, delete on public.hitting_log_games to authenticated;
  create policy games_select on public.hitting_log_games for select to authenticated
    using ((select auth.uid()) = user_id);
  create policy games_insert on public.hitting_log_games for insert to authenticated
    with check ((select auth.uid()) = user_id);
  create policy games_update on public.hitting_log_games for update to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
  create policy games_delete on public.hitting_log_games for delete to authenticated
    using ((select auth.uid()) = user_id);
`);

await db.query(
  "insert into auth.users(id) values ($1), ($2), ($3), ($4)",
  Object.values(ids)
);
await db.query(
  `insert into public.subscriptions(user_id, plan, subscription_status)
   values ($1, 'free', 'active'), ($2, 'pro', 'active'), ($3, 'pro_plus', 'trialing')`,
  [ids.free, ids.pro, ids.plus]
);

for (let index = 1; index <= 9; index += 1) {
  await db.query(
    "insert into public.hitting_log_games(user_id, game_id, payload) values ($1, $2, $3::jsonb)",
    [ids.free, `historic-${index}`, payload(`historic-${index}`)]
  );
}
await db.query(
  "insert into public.hitting_log_games(user_id, game_id, payload) values ($1, $2, $3::jsonb), ($4, $5, $6::jsonb)",
  [ids.free, "legacy-draft", payload("legacy-draft", "in_progress"), ids.other, "other-draft", payload("other-draft", "in_progress", "Athlete B")]
);

const before = await db.query("select user_id, game_id, payload from public.hitting_log_games order by user_id, game_id");
await db.exec(migration);

const after = await db.query("select user_id, game_id, payload from public.hitting_log_games order by user_id, game_id");
assert.deepEqual(after.rows, before.rows, "migration must not alter or delete existing game payloads");
const migratedDraft = await db.query(
  "select payload, server_version from public.hitting_log_drafts where user_id = $1 and game_id = 'legacy-draft'",
  [ids.free]
);
assert.equal(migratedDraft.rows.length, 1, "legacy unfinished games must be recoverable");
assert.equal(migratedDraft.rows[0].payload.atBats[0].id, "legacy-draft-ab-1");

await setUser(ids.free);
let owned = await db.query("select game_id from public.hitting_log_drafts order by game_id");
assert.deepEqual(owned.rows, [{ game_id: "legacy-draft" }], "RLS must hide another user's drafts");
await assert.rejects(
  db.query(
    "insert into public.hitting_log_drafts(user_id, game_id, payload) values ($1, 'forbidden', '{}'::jsonb)",
    [ids.other]
  ),
  /row-level security policy/i,
  "RLS must prevent writing another user's draft"
);

const firstDraft = await callSave({
  gameId: "concurrent-draft",
  body: JSON.parse(payload("concurrent-draft", "in_progress")),
  draft: true
});
assert.equal(firstDraft.saved, true);
const newerDraft = await callSave({
  gameId: "concurrent-draft",
  body: { ...JSON.parse(payload("concurrent-draft", "in_progress")), note: "newer" },
  draft: true,
  base: Number(firstDraft.server_version),
  revision: 2
});
const staleSave = await callSave({
  gameId: "concurrent-draft",
  body: { ...JSON.parse(payload("concurrent-draft", "in_progress")), note: "stale" },
  draft: true,
  base: Number(firstDraft.server_version),
  revision: 3
});
assert.equal(newerDraft.saved, true);
assert.equal(staleSave.conflict, true, "a stale concurrent save must not overwrite newer data");

const finalized = await callSave({
  gameId: "legacy-draft",
  body: JSON.parse(payload("legacy-draft", "completed")),
  draft: false,
  base: Number(migratedDraft.rows[0].server_version),
  revision: 2
});
assert.equal(finalized.saved, true, "the tenth Free game must finalize successfully");
const duplicateRetry = await callSave({
  gameId: "legacy-draft",
  body: JSON.parse(payload("legacy-draft", "completed")),
  draft: false,
  base: Number(migratedDraft.rows[0].server_version),
  revision: 2
});
assert.equal(duplicateRetry.conflict, true, "retrying finalization must not duplicate a completed game");
const finalizedRows = await db.query(
  "select count(*)::int as games, jsonb_array_length(payload->'atBats') as at_bats from public.hitting_log_games where user_id = $1 and game_id = 'legacy-draft' group by payload",
  [ids.free]
);
assert.deepEqual(finalizedRows.rows, [{ games: 1, at_bats: 1 }]);

const overLimitDraft = await callSave({
  gameId: "free-eleventh",
  body: JSON.parse(payload("free-eleventh", "in_progress")),
  draft: true
});
await assert.rejects(
  callSave({
    gameId: "free-eleventh",
    body: JSON.parse(payload("free-eleventh", "completed")),
    draft: false,
    base: Number(overLimitDraft.server_version),
    revision: 2
  }),
  /FREE_GAME_LIMIT_REACHED/,
  "Free users must remain limited to ten completed games"
);

for (const paidId of [ids.pro, ids.plus]) {
  await setUser(paidId);
  for (let index = 1; index <= 11; index += 1) {
    const saved = await callSave({
      gameId: `paid-${index}`,
      body: JSON.parse(payload(`paid-${index}`)),
      draft: false
    });
    assert.equal(saved.saved, true, "paid plans must allow more than ten completed games");
  }
}

await db.exec("reset role");
await db.exec(migration);
const rerunDraft = await db.query(
  "select payload->>'note' as note from public.hitting_log_drafts where user_id = $1 and game_id = 'concurrent-draft'",
  [ids.free]
);
assert.equal(rerunDraft.rows[0].note, "newer", "migration reruns must preserve a newer draft over its legacy shadow");

await db.close();
console.log("Autosave PostgreSQL migration integration tests passed");
