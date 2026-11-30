import test from "node:test";
import assert from "node:assert/strict";
import { EmDashPiDurableAgent } from "../worker/src/index.ts";

function createSql() {
  const auth = new Map();
  const columns = new Set(["provider_id", "auth_type", "credential_json", "updated_at", "written_at"]);
  return {
    auth,
    exec(sql, ...params) {
      const text = sql.replace(/\s+/g, " ").trim();
      if (text.startsWith("CREATE TABLE") || text.startsWith("ALTER TABLE")) {
        return { toArray: () => [] };
      }
      if (text.startsWith("PRAGMA table_info")) {
        return { toArray: () => [...columns].map(name => ({ name })) };
      }
      if (text.startsWith("SELECT provider_id")) {
        return {
          toArray: () =>
            [...auth.values()].map(row => ({
              provider_id: row.providerId,
              auth_type: row.authType,
              updated_at: row.updatedAt,
            })),
        };
      }
      if (text.startsWith("SELECT written_at")) {
        const row = auth.get(params[0]);
        return { toArray: () => (row ? [{ written_at: row.writtenAt }] : []) };
      }
      if (text.startsWith("INSERT OR REPLACE INTO subscription_auth")) {
        auth.set(params[0], {
          providerId: params[0],
          authType: params[1],
          credential: params[2],
          updatedAt: params[3],
          writtenAt: params[4],
        });
        return { toArray: () => [] };
      }
      if (text.startsWith("INSERT OR REPLACE INTO turns")) {
        return { toArray: () => [] };
      }
      throw new Error(`unexpected sql: ${text}`);
    },
  };
}

function createAgent() {
  const sql = createSql();
  const agent = new EmDashPiDurableAgent({ storage: { sql } }, {});
  return { agent, sql };
}

async function store(agent, body) {
  return agent.fetch(
    new Request("https://worker.test/auth/store", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

test("rejects a stale credential write and keeps the newer stored credential", async () => {
  const { agent, sql } = createAgent();
  const first = await store(agent, {
    providerId: "openai-codex",
    authType: "oauth",
    credential: { access: "newer" },
    writtenAt: 20,
  });
  assert.equal(first.status, 200);
  const stale = await store(agent, {
    providerId: "openai-codex",
    authType: "oauth",
    credential: { access: "older" },
    writtenAt: 10,
  });
  assert.equal(stale.status, 409);
  const body = await stale.json();
  assert.equal(body.error, "STALE_CREDENTIAL");
  assert.equal(sql.auth.get("openai-codex").credential, JSON.stringify({ access: "newer" }));
});

test("returns a client error for an unreadable auth body instead of throwing", async () => {
  const { agent } = createAgent();
  const response = await agent.fetch(
    new Request("https://worker.test/auth/store", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not-json",
    }),
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "INVALID_BODY");
});

test("returns a client error for an unreadable turn body instead of throwing", async () => {
  const { agent } = createAgent();
  const response = await agent.fetch(
    new Request("https://worker.test/turn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not-json",
    }),
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "INVALID_BODY");
});
