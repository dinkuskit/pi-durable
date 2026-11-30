import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";

const admin = plugin.routes.admin.handler;
const editorPanel = plugin.routes["editor/assistant"].handler;

function createHost({
  role = 50,
  initialConnection = null,
  initialProposals = [],
  initialKv = {},
  httpFetch,
  collections = [
    { slug: "pages", label: "Pages" },
    { slug: "posts", label: "Blog Posts" },
  ],
} = {}) {
  const stored = new Map();
  if (initialConnection) {
    stored.set("connection", { value: JSON.stringify(initialConnection), revision: "1" });
  }
  const kv = new Map();
  let revisions = 1;
  const putKv = (name, value) => {
    const revision = String(++revisions);
    kv.set(name, { value, revision });
    return revision;
  };
  if (initialProposals.length > 0) {
    putKv("pending_proposals", initialProposals);
  }
  for (const [name, value] of Object.entries(initialKv)) {
    putKv(name, value);
  }
  const ctx = {
    plugin: { id: "dinkus-pi-durable", version: "0.0.0" },
    site: { url: "https://site.example.test", name: "Example Site", locale: "en" },
    schema: {
      listCollections: async () => collections,
    },
    settings: {
      get: async name => stored.get(name)?.value ?? null,
      delete: async name => stored.delete(name),
      getVersioned: async name => stored.get(name) ?? null,
      compareAndSet: async (name, revision, value) => {
        if ((stored.get(name)?.revision ?? null) !== revision) return { applied: false };
        const nextRevision = String(++revisions);
        stored.set(name, { value, revision: nextRevision });
        return { applied: true, revision: nextRevision };
      },
    },
    kv: {
      get: async name => kv.get(name)?.value ?? null,
      getVersioned: async name => kv.get(name) ?? null,
      set: async (name, value) => {
        putKv(name, value);
      },
      delete: async name => kv.delete(name),
      compareAndSet: async (name, revision, value) => {
        if ((kv.get(name)?.revision ?? null) !== revision) return { applied: false };
        const nextRevision = putKv(name, value);
        return { applied: true, revision: nextRevision };
      },
      compareAndDelete: async (name, revision) => {
        if (kv.get(name)?.revision !== revision) return { applied: false };
        kv.delete(name);
        return { applied: true };
      },
    },
    http: {
      fetch: httpFetch ?? (async () => Response.json({ ok: true })),
    },
    log: { error() {}, info() {}, warn() {}, debug() {} },
  };
  const route = (input, entry = undefined) => ({
    input,
    ui: { surface: entry ? "editor-panel" : "admin-page", locale: "en", direction: "ltr", ...(entry ? { entry } : {}) },
    user: { id: "u1", email: "owner@example.test", name: "Owner", role, createdAt: "" },
    request: { url: "https://site.example.test/_emdash/api/plugins/dinkus-pi-durable/admin", method: "POST", headers: {} },
  });
  return { ctx, route, stored, kv };
}

test("refuses callers below Editor role with valid Block Kit", async () => {
  const { ctx, route } = createHost({ role: 10 });
  const response = await admin(route({ type: "page_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(response));
  assert.equal(response.blocks[1].type, "banner");
  assert.equal(response.blocks[1].title, "Permission denied");
});

test("renders 1-Click Deploy to Cloudflare button and dynamic collection toggles on setup", async () => {
  const { ctx, route } = createHost({
    role: 50,
    collections: [
      { slug: "pages", label: "Pages" },
      { slug: "case_studies", label: "Case Studies" },
    ],
  });
  const initial = await admin(route({ type: "page_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(initial));
  const colsBlock = initial.blocks.find(b => b.type === "columns");
  assert.ok(colsBlock);
  const emptyCard = colsBlock.columns[0].find(b => b.type === "empty");
  assert.ok(emptyCard);
  assert.equal(emptyCard.actions[0].type, "link");
  assert.equal(emptyCard.actions[0].label, "1-Click Deploy Pi Worker to Cloudflare");

  const form = colsBlock.columns[1].find(b => b.type === "form" && b.block_id === "pi-durable-connect-form");
  assert.ok(form);
  const checkboxField = form.fields.find(f => f.action_id === "enabledCollections");
  assert.ok(checkboxField);
  assert.equal(checkboxField.options.some(o => o.value === "case_studies"), true);

  const connected = await admin(
    route({
      type: "form_submit",
      action_id: "save_connection",
      values: {
        workerUrl: "https://pi-durable-assistant.example.workers.dev",
        model: "openai-codex/gpt-6.1-sol:high",
        authorityMode: "propose_with_approval",
        enabledCollections: ["pages"],
      },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(connected));
  assert.equal(connected.toast?.type, "success");
});

test("supports live mid-task steer and configurable editor side-panel collaboration", async () => {
  const { ctx, route } = createHost({
    role: 50,
    initialConnection: {
      workerUrl: "https://pi-durable-assistant.example.workers.dev",
      model: "openai-codex/gpt-6.1-sol:high",
      workerToken: "pi_do_test_token_123",
      authorityMode: "propose_with_approval",
      enabledCollections: ["pages"],
    },
  });

  const started = await admin(
    route({
      type: "form_submit",
      action_id: "ask_agent",
      values: { prompt: "Summarize SEO gaps across landing pages" },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(started));
  const tabBlock = started.blocks.find(b => b.type === "tab");
  assert.ok(tabBlock);
  const assistantCols = tabBlock.panels[0].blocks.find(b => b.type === "columns");
  assert.ok(assistantCols);
  assert.equal(
    assistantCols.columns[1].some(b => b.type === "form" && b.block_id === "pi-durable-steer-form"),
    true,
  );

  const steered = await admin(
    route({
      type: "form_submit",
      action_id: "steer_agent",
      values: { steerMessage: "Prioritize the About page" },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(steered));
  assert.equal(steered.toast?.type, "info");

  const pagesPanel = await editorPanel(
    route({ type: "panel_load" }, { collection: "pages", id: "about", locale: "en", version: 1 }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(pagesPanel));
  assert.equal(pagesPanel.blocks.some(b => b.type === "form" && b.block_id === "pi-durable-entry-form"), true);
});

test("supports Subscription & OAuth sign-in and credential sync from the admin panel", async () => {
  const { ctx, route } = createHost({
    role: 50,
    initialConnection: {
      workerUrl: "https://pi-durable-assistant.example.workers.dev",
      model: "openai-codex/gpt-6.1-sol:high",
      workerToken: "default",
      authorityMode: "propose_with_approval",
      enabledCollections: ["pages"],
    },
  });

  const savedKey = await admin(
    route({
      type: "form_submit",
      action_id: "save_subscription_key",
      values: {
        providerId: "openai-codex",
        apiKey: "sk-test-subscription-token",
      },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(savedKey));
  assert.equal(savedKey.toast?.type, "success");
  const statsBlock = savedKey.blocks.find(b => b.type === "stats");
  assert.ok(statsBlock);
  assert.match(String(statsBlock.items[0].value), /Connected/);
});

function connectedHost(overrides = {}, options = {}) {
  return createHost({
    role: 50,
    initialConnection: {
      workerUrl: "https://pi-durable-assistant.example.workers.dev",
      model: "anthropic/claude-opus-4.6:high",
      workerToken: "default",
      authorityMode: "read_only",
      enabledCollections: ["pages"],
      ...overrides,
    },
    ...options,
  });
}

async function waitUntil(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error("timed out waiting for condition");
}

test("rejects an Anthropic code whose state does not match the stored PKCE verifier", async () => {
  const calls = [];
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "anthropic",
          flow: "pkce_code",
          verificationUri: "https://claude.ai/oauth/authorize",
          verifier: "verifier-a",
          intervalSeconds: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 2,
        },
      },
      httpFetch: async (url, init) => {
        calls.push({ url: String(url), body: String(init?.body ?? "") });
        return Response.json({ access_token: "should-not-store", refresh_token: "r", expires_in: 3600 });
      },
    },
  );
  const response = await admin(
    route({
      type: "form_submit",
      action_id: "complete_anthropic_oauth",
      values: { authorizationCode: "code-a#verifier-b" },
    }),
    ctx,
  );
  assert.equal(response.toast?.type, "error");
  assert.match(response.toast?.message ?? "", /state/i);
  assert.equal(calls.length, 0);
  const pending = await ctx.kv.get("pending_oauth");
  assert.equal(pending?.verifier, "verifier-a");
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth, undefined);
});

test("keeps a device session pending only for authorization_pending and fails closed on access_denied", async () => {
  const denied = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "xai",
          flow: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.x.ai/device",
          deviceCode: "device-1",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 3,
        },
      },
      httpFetch: async () => Response.json({ error: "access_denied" }, { status: 400 }),
    },
  );
  const deniedResponse = await admin(denied.route({ type: "block_action", action_id: "poll_oauth_device" }), denied.ctx);
  assert.equal(deniedResponse.toast?.type, "error");
  assert.doesNotMatch(deniedResponse.toast?.message ?? "", /still waiting/i);
  assert.equal(await denied.ctx.kv.get("pending_oauth"), null);

  const pending = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "xai",
          flow: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.x.ai/device",
          deviceCode: "device-1",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 3,
        },
      },
      httpFetch: async () => Response.json({ error: "authorization_pending" }, { status: 400 }),
    },
  );
  const pendingResponse = await admin(
    pending.route({ type: "block_action", action_id: "poll_oauth_device" }),
    pending.ctx,
  );
  assert.match(pendingResponse.toast?.message ?? "", /still waiting/i);
  assert.equal((await pending.ctx.kv.get("pending_oauth"))?.deviceCode, "device-1");
});

test("does not store an OAuth success or clear the session when the token body has no access token", async () => {
  const { ctx, route } = connectedHost(
    {
      subscriptionAuth: {
        providerId: "openai-codex",
        authType: "oauth",
        label: "OpenAI",
        connectedAt: "2026-01-01",
        access: "kept-access",
        refresh: "kept-refresh",
        expires: Date.now() + 60_000,
        generation: 4,
      },
    },
    {
      initialKv: {
        pending_oauth: {
          providerId: "xai",
          flow: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.x.ai/device",
          deviceCode: "device-1",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 5,
        },
      },
      httpFetch: async () => Response.json({ token_type: "Bearer" }),
    },
  );
  const response = await admin(route({ type: "block_action", action_id: "poll_oauth_device" }), ctx);
  assert.notEqual(response.toast?.type, "success");
  assert.equal((await ctx.kv.get("pending_oauth"))?.deviceCode, "device-1");
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth.access, "kept-access");
});

test("sends a prompt to the signed-in provider and refreshes an expired Anthropic token once", async () => {
  const urls = [];
  let refreshCalls = 0;
  let releaseRefresh;
  const refreshGate = new Promise(resolve => {
    releaseRefresh = resolve;
  });
  const { ctx, route } = connectedHost(
    {
      model: "openai-codex/gpt-6.1-sol:high",
      subscriptionAuth: {
        providerId: "anthropic",
        authType: "oauth",
        label: "Anthropic",
        connectedAt: "2026-01-01",
        access: "expired-access",
        refresh: "refresh-1",
        expires: Date.now() - 5_000,
        generation: 2,
      },
    },
    {
      httpFetch: async (url, init) => {
        const href = String(url);
        urls.push(href);
        if (href.includes("chatgpt.com")) {
          return Response.json({ error: { message: "wrong host" } }, { status: 401 });
        }
        if (href.endsWith("/v1/oauth/token")) {
          refreshCalls += 1;
          if (refreshCalls === 1) await refreshGate;
          const body = String(init?.body ?? "");
          assert.match(body, /refresh-1|refresh_token/);
          return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
        }
        if (href.includes("api.anthropic.com")) {
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer access-2");
          return Response.json({ content: [{ text: "refreshed reply" }] });
        }
        return Response.json({ ok: true });
      },
    },
  );
  const first = admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "First prompt" } }),
    ctx,
  );
  await waitUntil(() => refreshCalls === 1);
  const second = admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Second prompt" } }),
    ctx,
  );
  const secondResponse = await Promise.race([
    second,
    new Promise((_, reject) => setTimeout(() => reject(new Error("second prompt waited on the same refresh")), 500)),
  ]);
  assert.equal(refreshCalls, 1);
  assert.equal(secondResponse.toast?.type, "info");
  releaseRefresh();
  const firstResponse = await first;
  assert.equal(firstResponse.toast?.type, "success");
  assert.equal(urls.some(url => url.includes("chatgpt.com")), false);
  assert.equal(urls.some(url => url.includes("api.anthropic.com")), true);
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth.refresh, "refresh-2");
  assert.equal(stored.subscriptionAuth.access, "access-2");
});

test("mints a Meta model key and does not treat the identity token as the stored access token", async () => {
  const calls = [];
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "meta",
          flow: "device_code",
          userCode: "META-CODE",
          verificationUri: "https://auth.meta.com/device",
          deviceCode: "meta-device",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 6,
        },
      },
      httpFetch: async (url, init) => {
        const href = String(url);
        calls.push(href);
        if (href.includes("/oidc/device/token/")) {
          return Response.json({ access_token: "identity-token", expires_in: 3600 });
        }
        if (href === "https://api.meta.ai/muse-code/key") {
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer identity-token");
          return Response.json({ api_key: "minted-key" });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    },
  );
  const response = await admin(route({ type: "block_action", action_id: "poll_oauth_device" }), ctx);
  assert.equal(response.toast?.type, "success");
  assert.equal(await ctx.kv.get("pending_oauth"), null);
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth.access, "minted-key");
  assert.equal(stored.subscriptionAuth.refresh, "identity-token");
  assert.equal(calls.includes("https://api.meta.ai/muse-code/key"), true);
});

test("does not let a late prompt completion overwrite a newer active turn", async () => {
  let started = 0;
  let releaseFirst;
  const gate = new Promise(resolve => {
    releaseFirst = resolve;
  });
  const { ctx, route } = connectedHost(
    {
      subscriptionAuth: {
        providerId: "anthropic",
        authType: "oauth",
        label: "Anthropic",
        connectedAt: "2026-01-01",
        access: "live-access",
        refresh: "live-refresh",
        expires: Date.now() + 3_600_000,
        generation: 2,
      },
    },
    {
      httpFetch: async () => {
        started += 1;
        const order = started;
        if (order === 1) await gate;
        return Response.json({ content: [{ text: `reply-${order}` }] });
      },
    },
  );
  const first = admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Prompt A" } }),
    ctx,
  );
  await waitUntil(() => started === 1);
  const second = await admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Prompt B" } }),
    ctx,
  );
  assert.match(JSON.stringify(second), /Prompt B/);
  releaseFirst();
  await first;
  const turn = await ctx.kv.get("active_turn");
  assert.equal(turn.prompt, "Prompt B");
});

test("applies both concurrent proposal decisions instead of restoring a stale queue", async () => {
  const proposals = [
    {
      proposalId: "proposal-a",
      model: "anthropic/claude-opus-4.6:high",
      summary: "A",
      targetTool: "content:collaborate",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      proposalId: "proposal-b",
      model: "anthropic/claude-opus-4.6:high",
      summary: "B",
      targetTool: "content:collaborate",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const { ctx, route } = connectedHost({}, { initialProposals: proposals });
  let releaseFirst;
  const gate = new Promise(resolve => {
    releaseFirst = resolve;
  });
  let writes = 0;
  const originalSet = ctx.kv.set.bind(ctx.kv);
  const originalCas = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.set = async (name, value) => {
    if (name === "pending_proposals") {
      writes += 1;
      if (writes === 1) await gate;
    }
    return originalSet(name, value);
  };
  ctx.kv.compareAndSet = async (name, revision, value) => {
    if (name === "pending_proposals") {
      writes += 1;
      if (writes === 1) await gate;
    }
    return originalCas(name, revision, value);
  };
  const first = admin(route({ type: "block_action", action_id: "approve_proposal", value: "proposal-a" }), ctx);
  await waitUntil(() => writes === 1);
  await admin(route({ type: "block_action", action_id: "reject_proposal", value: "proposal-b" }), ctx);
  releaseFirst();
  await first;
  const remaining = await ctx.kv.get("pending_proposals");
  assert.deepEqual(remaining, []);
});

test("reports a failed connection save when the version check does not apply", async () => {
  const { ctx, route } = createHost({ role: 50 });
  ctx.settings.compareAndSet = async () => ({ applied: false });
  const response = await admin(
    route({
      type: "form_submit",
      action_id: "save_connection",
      values: {
        workerUrl: "https://pi-durable-assistant.example.workers.dev",
        model: "openai-codex/gpt-6.1-sol:high",
        authorityMode: "read_only",
        enabledCollections: ["pages"],
      },
    }),
    ctx,
  );
  assert.notEqual(response.toast?.type, "success");
  assert.equal(await ctx.settings.get("connection"), null);
});

test("does not report a successful dispatch for a signed-in provider without a live turn path", async () => {
  const { ctx, route } = connectedHost({
    model: "google/gemini-3.1-pro:high",
    subscriptionAuth: {
      providerId: "google",
      authType: "api_key",
      label: "google",
      connectedAt: "2026-01-01",
      apiKey: "google-key",
      generation: 1,
    },
  });
  const response = await admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Draft a headline" } }),
    ctx,
  );
  assert.notEqual(response.toast?.type, "success");
  assert.doesNotMatch(JSON.stringify(response), /Dispatched to Pi Durable DO/);
});

test("does not clear a newer active turn when an older status check finishes late", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        active_turn: {
          turnId: "turn-old",
          prompt: "Old prompt",
          status: "running",
          lastUpdate: "old",
        },
      },
    },
  );
  let releaseDelete;
  const gate = new Promise(resolve => {
    releaseDelete = resolve;
  });
  let attempts = 0;
  const originalDelete = ctx.kv.delete.bind(ctx.kv);
  const originalCompareAndDelete = ctx.kv.compareAndDelete.bind(ctx.kv);
  const pause = async name => {
    if (name !== "active_turn") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.delete = async name => {
    await pause(name);
    return originalDelete(name);
  };
  ctx.kv.compareAndDelete = async (name, revision) => {
    await pause(name);
    return originalCompareAndDelete(name, revision);
  };
  const statusCheck = admin(route({ type: "block_action", action_id: "check_status" }), ctx);
  await waitUntil(() => attempts === 1);
  await ctx.kv.set("active_turn", {
    turnId: "turn-new",
    prompt: "New prompt",
    status: "running",
    lastUpdate: "new",
  });
  releaseDelete();
  await statusCheck;
  const turn = await ctx.kv.get("active_turn");
  assert.equal(turn?.prompt, "New prompt");
});

test("does not let a late steer overwrite a newer active turn", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        active_turn: {
          turnId: "turn-old",
          prompt: "Old prompt",
          status: "running",
          lastUpdate: "old",
        },
      },
    },
  );
  let releaseWrite;
  const gate = new Promise(resolve => {
    releaseWrite = resolve;
  });
  let attempts = 0;
  const originalSet = ctx.kv.set.bind(ctx.kv);
  const originalCompareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  const pause = async name => {
    if (name !== "active_turn") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.set = async (name, value) => {
    await pause(name);
    return originalSet(name, value);
  };
  ctx.kv.compareAndSet = async (name, revision, value) => {
    await pause(name);
    return originalCompareAndSet(name, revision, value);
  };
  const steer = admin(
    route({
      type: "form_submit",
      action_id: "steer_agent",
      values: { steerMessage: "Keep the old task" },
    }),
    ctx,
  );
  await waitUntil(() => attempts === 1);
  await originalSet("active_turn", {
    turnId: "turn-new",
    prompt: "New prompt",
    status: "running",
    lastUpdate: "new",
  });
  releaseWrite();
  await steer;
  const turn = await ctx.kv.get("active_turn");
  assert.equal(turn.prompt, "New prompt");
  assert.equal(turn.status, "running");
});

test("does not restore a proposal removed while a collaboration request was saving", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialProposals: [
        {
          proposalId: "proposal-a",
          model: "anthropic/claude-opus-4.6:high",
          summary: "A",
          targetTool: "content:collaborate",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  );
  let releaseWrite;
  const gate = new Promise(resolve => {
    releaseWrite = resolve;
  });
  let attempts = 0;
  const originalSet = ctx.kv.set.bind(ctx.kv);
  const originalCompareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  const pause = async name => {
    if (name !== "pending_proposals") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.set = async (name, value) => {
    await pause(name);
    return originalSet(name, value);
  };
  ctx.kv.compareAndSet = async (name, revision, value) => {
    await pause(name);
    return originalCompareAndSet(name, revision, value);
  };
  const collab = editorPanel(
    route(
      {
        type: "form_submit",
        action_id: "collaborate_entry",
        values: { instruction: "Tighten the headline" },
      },
      { collection: "pages", id: "about", locale: "en", version: 1 },
    ),
    ctx,
  );
  await waitUntil(() => attempts === 1);
  await originalSet("pending_proposals", []);
  releaseWrite();
  await collab;
  const remaining = await ctx.kv.get("pending_proposals");
  assert.equal(remaining.some(item => item.proposalId === "proposal-a"), false);
  assert.equal(remaining.length, 1);
});

test("does not cancel a newer OAuth session when an older cancel finishes late", async () => {
  const session = {
    providerId: "xai",
    flow: "device_code",
    userCode: "OLD-CODE",
    verificationUri: "https://auth.x.ai/device",
    deviceCode: "old-device",
    intervalSeconds: 5,
    createdAt: "2026-01-01T00:00:00.000Z",
    generation: 1,
  };
  const { ctx, route } = connectedHost({}, { initialKv: { pending_oauth: session } });
  let releaseDelete;
  const gate = new Promise(resolve => {
    releaseDelete = resolve;
  });
  let attempts = 0;
  const originalDelete = ctx.kv.delete.bind(ctx.kv);
  const originalCompareAndDelete = ctx.kv.compareAndDelete.bind(ctx.kv);
  const pause = async name => {
    if (name !== "pending_oauth") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.delete = async name => {
    await pause(name);
    return originalDelete(name);
  };
  ctx.kv.compareAndDelete = async (name, revision) => {
    await pause(name);
    return originalCompareAndDelete(name, revision);
  };
  const cancel = admin(route({ type: "block_action", action_id: "cancel_oauth" }), ctx);
  await waitUntil(() => attempts === 1);
  await ctx.kv.set("pending_oauth", { ...session, deviceCode: "new-device", generation: 2 });
  releaseDelete();
  await cancel;
  assert.equal((await ctx.kv.get("pending_oauth"))?.deviceCode, "new-device");
});
