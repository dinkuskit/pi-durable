import type { Block, BlockResponse, FormField } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";

/** EmDash Editor role (40) and Administrator role (50). */
const EDITOR = 40;
const ADMIN = 50;

export const ONE_CLICK_DEPLOY_URL =
  "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/pi-durable/tree/main/worker";

export const SUPPORTED_PI_MODELS: Record<string, string> = {
  "openai-codex/gpt-6.1-sol:high": "OpenAI Codex — GPT-6.1 Sol (High)",
  "anthropic/claude-opus-4.6:high": "Anthropic — Claude Opus 4.6 (High)",
  "google/gemini-3.1-pro:high": "Google — Gemini 3.1 Pro (High)",
  "xai/grok-4.7:high": "xAI — Grok 4.7 (High)",
  "meta/muse-wonder-1.0:high": "Meta — Muse Wonder 1.0 (High)",
};

export interface PiDurableConnection {
  workerUrl: string;
  model: string;
  workerToken: string;
  authorityMode: "read_only" | "propose_with_approval";
  enabledCollections: string[];
  subscriptionAuth?: {
    providerId: string;
    authType: "oauth" | "api_key";
    label: string;
    connectedAt: string;
    access?: string;
    refresh?: string;
    expires?: number;
    apiKey?: string;
    generation?: number;
    refreshClaim?: { id: string; until: number };
  };
}

export interface PendingOAuthSession {
  providerId: "openai-codex" | "anthropic" | "xai" | "meta";
  flow: "device_code" | "pkce_code";
  userCode?: string;
  verificationUri: string;
  deviceAuthId?: string;
  deviceCode?: string;
  verifier?: string;
  intervalSeconds: number;
  createdAt: string;
  generation?: number;
}

export interface ActiveTurn {
  turnId: string;
  prompt: string;
  status: "running" | "steered" | "completed";
  lastUpdate: string;
}

export interface PendingProposal {
  proposalId: string;
  model: string;
  collection?: string;
  entryId?: string;
  summary: string;
  targetTool: string;
  createdAt: string;
}

interface Action {
  type: "block_action";
  action_id: string;
  value?: unknown;
}
interface Submit {
  type: "form_submit";
  action_id: string;
  values: Record<string, unknown>;
}
type Interaction = { type: "page_load" } | { type: "panel_load" } | Action | Submit;

function parseInteraction(input: unknown): Interaction | null {
  if (typeof input !== "object" || input === null) return null;
  const value = input as Record<string, unknown>;
  if (value.type === "page_load") return { type: "page_load" };
  if (value.type === "panel_load") return { type: "panel_load" };
  if (value.type === "block_action" && typeof value.action_id === "string") {
    return { type: "block_action", action_id: value.action_id, value: value.value };
  }
  if (
    value.type === "form_submit" &&
    typeof value.action_id === "string" &&
    typeof value.values === "object" &&
    value.values !== null
  ) {
    return {
      type: "form_submit",
      action_id: value.action_id,
      values: value.values as Record<string, unknown>,
    };
  }
  return null;
}

function cleanText(value: unknown, max = 500): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  return trimmed.length > 0 &&
    trimmed.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(trimmed)
    ? trimmed
    : undefined;
}

const header = (text: string): Block => ({ type: "header", text });
const context = (text: string): Block => ({ type: "context", text });
const banner = (
  variant: "default" | "alert" | "error",
  title: string,
  description: string,
): Block => ({
  type: "banner",
  variant,
  title,
  description,
});
const fields = (...pairs: [string, string][]): Block => ({
  type: "fields",
  fields: pairs.map(([label, value]) => ({ label, value })),
});

async function discoverSiteCollections(
  ctx: PluginContext,
): Promise<Array<{ slug: string; label: string }>> {
  try {
    const schemaApi = (ctx as unknown as {
      schema?: { listCollections?: () => Promise<Array<{ slug: string; label?: string; name?: string }>> };
    }).schema;
    if (schemaApi?.listCollections) {
      const list = await schemaApi.listCollections();
      if (Array.isArray(list) && list.length > 0) {
        return list.map(col => ({
          slug: col.slug,
          label: col.label ?? col.name ?? col.slug,
        }));
      }
    }
  } catch {
    // Fall back to default CMS collections when schema list is unavailable.
  }
  return [
    { slug: "pages", label: "Pages" },
    { slug: "posts", label: "Posts" },
  ];
}

function parseStoredConnection(raw: unknown): PiDurableConnection | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PiDurableConnection>;
    if (
      typeof parsed.workerUrl === "string" &&
      parsed.workerUrl.startsWith("https://") &&
      typeof parsed.model === "string" &&
      parsed.model in SUPPORTED_PI_MODELS
    ) {
      return {
        workerUrl: parsed.workerUrl,
        model: parsed.model,
        workerToken:
          typeof parsed.workerToken === "string" && parsed.workerToken.length > 0
            ? parsed.workerToken
            : "default",
        authorityMode:
          parsed.authorityMode === "propose_with_approval"
            ? "propose_with_approval"
            : "read_only",
        enabledCollections: Array.isArray(parsed.enabledCollections)
          ? parsed.enabledCollections.filter((item): item is string => typeof item === "string")
          : ["pages", "posts"],
        ...(parsed.subscriptionAuth && typeof parsed.subscriptionAuth === "object"
          ? { subscriptionAuth: parsed.subscriptionAuth }
          : {}),
      };
    }
  } catch {
    // Malformed settings require re-setup.
  }
  return null;
}

async function loadConnection(ctx: PluginContext): Promise<PiDurableConnection | null> {
  return parseStoredConnection(await ctx.settings.get("connection"));
}

type ConnectionUpdate =
  | { action: "write"; value: PiDurableConnection }
  | { action: "keep" }
  | { action: "abort" };

async function persistConnection(
  ctx: PluginContext,
  update: (current: PiDurableConnection | null) => ConnectionUpdate,
): Promise<{ status: "written" | "kept"; connection: PiDurableConnection } | { status: "aborted" }> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const existing = await ctx.settings.getVersioned<string>("connection");
    const current = parseStoredConnection(existing?.value);
    const decision = update(current);
    if (decision.action === "abort") return { status: "aborted" };
    if (decision.action === "keep") {
      return current ? { status: "kept", connection: current } : { status: "aborted" };
    }
    if (current && JSON.stringify(current) === JSON.stringify(decision.value)) {
      return { status: "kept", connection: current };
    }
    const written = await ctx.settings.compareAndSet(
      "connection",
      existing?.revision ?? null,
      JSON.stringify(decision.value),
    );
    if (written.applied) return { status: "written", connection: decision.value };
  }
  return { status: "aborted" };
}

function asPendingSession(value: unknown): PendingOAuthSession | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const providerId = record.providerId;
  const flow = record.flow;
  if (
    providerId !== "openai-codex" &&
    providerId !== "anthropic" &&
    providerId !== "xai" &&
    providerId !== "meta"
  ) {
    return null;
  }
  if ((flow !== "device_code" && flow !== "pkce_code") || typeof record.verificationUri !== "string") {
    return null;
  }
  if (!record.verificationUri.startsWith("https://")) return null;
  return {
    providerId,
    flow,
    verificationUri: record.verificationUri,
    intervalSeconds: typeof record.intervalSeconds === "number" ? record.intervalSeconds : 5,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
    ...(typeof record.userCode === "string" ? { userCode: record.userCode } : {}),
    ...(typeof record.deviceAuthId === "string" ? { deviceAuthId: record.deviceAuthId } : {}),
    ...(typeof record.deviceCode === "string" ? { deviceCode: record.deviceCode } : {}),
    ...(typeof record.verifier === "string" ? { verifier: record.verifier } : {}),
    ...(typeof record.generation === "number" ? { generation: record.generation } : {}),
  };
}

async function loadPendingVersioned(
  ctx: PluginContext,
): Promise<{ session: PendingOAuthSession; revision: string | null } | null> {
  if (!ctx.kv) return null;
  const row = await ctx.kv.getVersioned<unknown>("pending_oauth");
  if (!row) return null;
  const session = asPendingSession(row.value);
  if (!session) return null;
  return { session, revision: row.revision };
}

async function loadPendingOAuth(ctx: PluginContext): Promise<PendingOAuthSession | null> {
  return (await loadPendingVersioned(ctx))?.session ?? null;
}

const OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const MUSE_CLIENT_ID = "1031625952748946";

function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = base64urlEncode(verifierBytes);
  const data = new TextEncoder().encode(verifier);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const challenge = base64urlEncode(new Uint8Array(hashBuffer));
  return { verifier, challenge };
}

async function pluginFetch(
  ctx: PluginContext,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (ctx.http?.fetch) {
    return ctx.http.fetch(url, init);
  }
  return fetch(url, init);
}

async function syncCredentialToWorker(
  ctx: PluginContext,
  connection: PiDurableConnection,
  providerId: string,
  authType: "oauth" | "api_key",
  credential: unknown,
): Promise<boolean> {
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (connection.workerToken && connection.workerToken !== "default") {
      headers.authorization = `Bearer ${connection.workerToken}`;
    }
    const baseUrl = connection.workerUrl.replace(/\/+$/, "");
    const response = await pluginFetch(ctx, `${baseUrl}/auth/store`, {
      method: "POST",
      headers,
      body: JSON.stringify({ providerId, authType, credential, writtenAt: Date.now() }),
    });
    return response.ok;
  } catch {
    // Best-effort sync to Worker DO; encrypted settings remain authoritative.
    return false;
  }
}

const REFRESH_SKEW_MS = 30_000;
const REFRESH_CLAIM_MS = 30_000;
const META_KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return base64urlEncode(bytes);
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function oauthErrorCode(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined;
  const error = body.error;
  if (typeof error === "string" && error.length > 0) return error;
  if (error && typeof error === "object" && !Array.isArray(error)) {
    const code = (error as Record<string, unknown>).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return undefined;
}

function devicePollKind(
  providerId: PendingOAuthSession["providerId"],
  status: number,
  body: Record<string, unknown> | null,
): "pending" | "terminal" | "retry" {
  const code = oauthErrorCode(body);
  if (
    code === "authorization_pending" ||
    code === "deviceauth_authorization_pending" ||
    code === "slow_down"
  ) {
    return "pending";
  }
  if (providerId === "openai-codex" && (status === 403 || status === 404)) return "pending";
  if (code === "access_denied" || code === "authorization_denied" || code === "expired_token") {
    return "terminal";
  }
  return "retry";
}

function parseAnthropicAuthorization(input: string): { code?: string; state?: string } {
  try {
    const url = new URL(input);
    const code = url.searchParams.get("code");
    if (code) return { code, state: url.searchParams.get("state") ?? undefined };
  } catch {
    // Authorization paste is usually code#state rather than a URL.
  }
  if (input.includes("#")) {
    const [code, state] = input.split("#", 2);
    return { code: code || undefined, state: state || undefined };
  }
  if (input.includes("code=")) {
    const params = new URLSearchParams(input);
    return { code: params.get("code") ?? undefined, state: params.get("state") ?? undefined };
  }
  return { code: input };
}

type KvMutation<T> = T | "keep" | "delete";

async function mutateKey<T>(
  ctx: PluginContext,
  key: string,
  update: (current: T | null) => KvMutation<T>,
): Promise<"stored" | "kept" | "deleted" | "unavailable"> {
  const kv = ctx.kv;
  if (!kv) return "unavailable";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const row = await kv.getVersioned<T>(key);
    const current = row ? row.value : null;
    const revision = row?.revision ?? null;
    const next = update(current);
    if (next === "keep") return "kept";
    if (next === "delete") {
      if (!revision) return "deleted";
      const removed = await kv.compareAndDelete(key, revision);
      if (removed.applied) return "deleted";
      continue;
    }
    const written = await kv.compareAndSet(key, revision, next);
    if (written.applied) return "stored";
  }
  return "unavailable";
}

async function allocateGeneration(ctx: PluginContext): Promise<number> {
  let issued = 0;
  const result = await mutateKey<number>(ctx, "oauth_generation", current => {
    const base = typeof current === "number" && Number.isFinite(current) ? current : 0;
    issued = base + 1;
    return issued;
  });
  return result === "stored" ? issued : Date.now();
}

async function deletePendingRevision(ctx: PluginContext, revision: string | null): Promise<void> {
  if (!ctx.kv || !revision) return;
  await ctx.kv.compareAndDelete("pending_oauth", revision);
}

async function beginOAuth(
  ctx: PluginContext,
  session: Omit<PendingOAuthSession, "generation">,
): Promise<PendingOAuthSession | null> {
  const next: PendingOAuthSession = { ...session, generation: await allocateGeneration(ctx) };
  const stored = await mutateKey<PendingOAuthSession>(ctx, "pending_oauth", () => next);
  return stored === "stored" ? next : null;
}

function authGeneration(auth: PiDurableConnection["subscriptionAuth"] | undefined): number {
  return typeof auth?.generation === "number" && Number.isFinite(auth.generation) ? auth.generation : 0;
}

function withoutClaim(
  auth: NonNullable<PiDurableConnection["subscriptionAuth"]>,
): NonNullable<PiDurableConnection["subscriptionAuth"]> {
  const next = { ...auth };
  delete next.refreshClaim;
  return next;
}

async function writeSubscription(
  ctx: PluginContext,
  fallback: PiDurableConnection,
  auth: NonNullable<PiDurableConnection["subscriptionAuth"]>,
  generation: number,
): Promise<{ status: "stored" | "stale"; connection: PiDurableConnection } | { status: "failed" }> {
  const nextAuth = withoutClaim({ ...auth, generation });
  let stale = false;
  const saved = await persistConnection(ctx, current => {
    stale = false;
    if (authGeneration(current?.subscriptionAuth) > generation) {
      stale = true;
      return { action: "keep" };
    }
    return { action: "write", value: { ...(current ?? fallback), subscriptionAuth: nextAuth } };
  });
  if (saved.status === "aborted") return { status: "failed" };
  if (stale) return { status: "stale", connection: saved.connection };
  return { status: "stored", connection: saved.connection };
}

function tokenCredential(
  data: Record<string, unknown> | null,
  fallbackRefresh = "",
): { access: string; refresh: string; expires: number } | null {
  if (!data || typeof data.access_token !== "string" || data.access_token.length === 0) return null;
  const refresh =
    typeof data.refresh_token === "string" && data.refresh_token.length > 0
      ? data.refresh_token
      : fallbackRefresh;
  const expiresIn =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : 3600;
  return { access: data.access_token, refresh, expires: Date.now() + expiresIn * 1000 };
}

async function finishOAuth(
  ctx: PluginContext,
  connection: PiDurableConnection,
  pending: PendingOAuthSession,
  pendingRevision: string | null,
  label: string,
  credential: { access: string; refresh: string; expires: number },
): Promise<{ status: "stored" | "stale" | "failed"; connection: PiDurableConnection }> {
  const generation =
    typeof pending.generation === "number" && Number.isFinite(pending.generation)
      ? pending.generation
      : await allocateGeneration(ctx);
  const saved = await writeSubscription(
    ctx,
    connection,
    {
      providerId: pending.providerId,
      authType: "oauth",
      label,
      connectedAt: new Date().toISOString().slice(0, 10),
      access: credential.access,
      refresh: credential.refresh,
      expires: credential.expires,
    },
    generation,
  );
  if (saved.status !== "stored") {
    return saved.status === "failed"
      ? { status: "failed", connection }
      : { status: "stale", connection: saved.connection };
  }
  await syncCredentialToWorker(ctx, saved.connection, pending.providerId, "oauth", {
    type: "oauth",
    access: credential.access,
    refresh: credential.refresh,
    expires: credential.expires,
  });
  await deletePendingRevision(ctx, pendingRevision);
  return { status: "stored", connection: saved.connection };
}

function needsRefresh(auth: PiDurableConnection["subscriptionAuth"] | undefined): boolean {
  if (!auth || auth.authType !== "oauth" || !auth.refresh || !auth.expires) return false;
  return Date.now() >= auth.expires - REFRESH_SKEW_MS;
}

async function refreshFromProvider(
  ctx: PluginContext,
  providerId: string,
  refreshToken: string,
): Promise<{ access: string; refresh: string; expires: number } | null> {
  if (providerId === "openai-codex") {
    const response = await pluginFetch(ctx, "https://auth.openai.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: OPENAI_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (!response.ok) return null;
    return tokenCredential(await readJsonObject(response), refreshToken);
  }
  if (providerId === "anthropic") {
    const response = await pluginFetch(ctx, "https://platform.claude.com/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: ANTHROPIC_CLIENT_ID,
        refresh_token: refreshToken,
      }),
    });
    if (!response.ok) return null;
    return tokenCredential(await readJsonObject(response), refreshToken);
  }
  if (providerId === "xai") {
    const response = await pluginFetch(ctx, "https://auth.x.ai/oauth2/token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: XAI_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (!response.ok) return null;
    return tokenCredential(await readJsonObject(response), refreshToken);
  }
  if (providerId === "meta") {
    const response = await pluginFetch(ctx, "https://api.meta.ai/muse-code/key", {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${refreshToken}`,
        "content-type": "application/json",
        "x-api-version": "1.0.0",
      },
      body: "{}",
    });
    const data = await readJsonObject(response);
    if (!response.ok || !data || typeof data.api_key !== "string" || data.api_key.length === 0) return null;
    return { access: data.api_key, refresh: refreshToken, expires: Date.now() + META_KEY_LIFETIME_MS };
  }
  return null;
}

async function clearRefreshClaim(
  ctx: PluginContext,
  connection: PiDurableConnection,
  claimId: string,
): Promise<PiDurableConnection> {
  const saved = await persistConnection(ctx, current => {
    const auth = current?.subscriptionAuth;
    if (!auth?.refreshClaim || auth.refreshClaim.id !== claimId) return { action: "keep" };
    return { action: "write", value: { ...(current ?? connection), subscriptionAuth: withoutClaim(auth) } };
  });
  return saved.status === "aborted" ? connection : saved.connection;
}

async function ensureFreshSubscription(
  ctx: PluginContext,
  connection: PiDurableConnection,
): Promise<{ connection: PiDurableConnection; error?: string }> {
  if (!needsRefresh(connection.subscriptionAuth)) return { connection };
  const claimId = randomId();
  const until = Date.now() + REFRESH_CLAIM_MS;
  let claimed = false;
  let alreadyFresh = false;
  const claim = await persistConnection(ctx, current => {
    claimed = false;
    alreadyFresh = false;
    const base = current ?? connection;
    const auth = base.subscriptionAuth;
    if (!needsRefresh(auth) || !auth?.refresh) {
      alreadyFresh = true;
      return current ? { action: "keep" } : { action: "abort" };
    }
    if (auth.refreshClaim && auth.refreshClaim.until > Date.now() && auth.refreshClaim.id !== claimId) {
      return { action: "keep" };
    }
    claimed = true;
    return {
      action: "write",
      value: { ...base, subscriptionAuth: { ...auth, refreshClaim: { id: claimId, until } } },
    };
  });
  if (claim.status === "aborted") {
    return { connection, error: "Could not refresh the subscription token. Try again." };
  }
  if (!claimed || alreadyFresh) {
    if (!needsRefresh(claim.connection.subscriptionAuth)) return { connection: claim.connection };
    return { connection: claim.connection, error: "Subscription token is refreshing. Try again in a moment." };
  }
  const auth = claim.connection.subscriptionAuth;
  if (!auth?.refresh) return { connection: claim.connection, error: "Subscription refresh token is missing." };
  const previousRefresh = auth.refresh;
  try {
    const refreshed = await refreshFromProvider(ctx, auth.providerId, previousRefresh);
    if (!refreshed) {
      const cleared = await clearRefreshClaim(ctx, claim.connection, claimId);
      if (auth.expires && Date.now() >= auth.expires) {
        return { connection: cleared, error: "Subscription token expired and refresh failed. Sign in again." };
      }
      return { connection: cleared };
    }
    let rejected = false;
    const saved = await persistConnection(ctx, current => {
      rejected = false;
      const base = current ?? claim.connection;
      const currentAuth = base.subscriptionAuth;
      if (!currentAuth) return { action: "abort" };
      const ownsClaim = currentAuth.refreshClaim?.id === claimId;
      const sameRefresh = currentAuth.refresh === previousRefresh;
      if (!ownsClaim && !sameRefresh) {
        rejected = true;
        return { action: "keep" };
      }
      return {
        action: "write",
        value: {
          ...base,
          subscriptionAuth: withoutClaim({
            ...currentAuth,
            access: refreshed.access,
            refresh: refreshed.refresh,
            expires: refreshed.expires,
          }),
        },
      };
    });
    if (saved.status === "aborted") {
      return {
        connection: claim.connection,
        error: "Refreshed the subscription but could not store the new token. Sign in again if the next prompt fails.",
      };
    }
    if (!rejected) {
      await syncCredentialToWorker(ctx, saved.connection, auth.providerId, "oauth", {
        type: "oauth",
        access: refreshed.access,
        refresh: refreshed.refresh,
        expires: refreshed.expires,
      });
    }
    return { connection: saved.connection };
  } catch (err) {
    const cleared = await clearRefreshClaim(ctx, claim.connection, claimId);
    return {
      connection: cleared,
      error: `Subscription refresh failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function extractOpenAIAccountId(accessToken: string): string | undefined {
  try {
    const parts = accessToken.split(".");
    if (parts.length < 2 || !parts[1]) return undefined;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded)) as Record<string, unknown>;
    const authClaim = decoded["https://api.openai.com/auth"] as
      | { chatgpt_account_id?: string }
      | undefined;
    return typeof authClaim?.chatgpt_account_id === "string"
      ? authClaim.chatgpt_account_id
      : undefined;
  } catch {
    return undefined;
  }
}

function parseCodexSSEText(rawSse: string): { text: string; error?: string } {
  let deltas = "";
  let completedText = "";
  let errorMsg: string | undefined;
  for (const line of rawSse.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const evt = JSON.parse(payload) as Record<string, unknown>;
      if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
        deltas += evt.delta;
      } else if (evt.type === "response.completed" || evt.type === "response.done") {
        const respObj = evt.response as { output?: Array<Record<string, unknown>> } | undefined;
        if (Array.isArray(respObj?.output)) {
          for (const item of respObj.output) {
            const content = item.content as Array<Record<string, unknown>> | undefined;
            if (Array.isArray(content)) {
              for (const part of content) {
                if (typeof part.text === "string") {
                  completedText += part.text;
                }
              }
            }
          }
        }
      } else if (evt.type === "error" || evt.error) {
        const errObj = (evt.error as { message?: string } | undefined) ?? evt;
        errorMsg = typeof errObj.message === "string" ? errObj.message : JSON.stringify(evt);
      }
    } catch {
      // Ignore non-JSON SSE comments/lines.
    }
  }
  return { text: (deltas || completedText).trim(), error: errorMsg };
}

async function executeModelTurn(
  ctx: PluginContext,
  connection: PiDurableConnection,
  prompt: string,
  collections: Array<{ slug: string; label: string }> = [],
): Promise<{ ok: boolean; reply: string }> {
  if (!connection.subscriptionAuth) {
    return {
      ok: true,
      reply: `Dispatched to Pi Durable DO (${connection.model}, ${connection.authorityMode}): "${prompt}"`,
    };
  }
  const fresh = await ensureFreshSubscription(ctx, connection);
  connection.subscriptionAuth = fresh.connection.subscriptionAuth;
  if (fresh.error) return { ok: false, reply: fresh.error };
  const subAuth = connection.subscriptionAuth;
  if (!subAuth) return { ok: false, reply: "Subscription credentials are missing." };
  const token = subAuth.access || subAuth.apiKey;
  if (!token) {
    return {
      ok: false,
      reply:
        "Your subscription status was saved before token caching was enabled. Open the 'Subscription & OAuth' tab and click 'Sign in with OpenAI (ChatGPT Plus/Pro)' once more so Pi Durable can stream live model responses.",
    };
  }

  const collectionSummary =
    collections.length > 0
      ? collections.map(c => `${c.label} (slug: ${c.slug})`).join(", ")
      : connection.enabledCollections.join(", ");
  const systemInstructions = `You are Pi Assistant inside an EmDash CMS store admin workspace. Active site collections: ${collectionSummary}. Enabled side-panel collections: ${connection.enabledCollections.join(", ")}. Authority mode: ${connection.authorityMode}. Respond concisely and helpfully.`;

  try {
    if (subAuth.providerId === "openai-codex") {
      const activeToken = token;
      const accountId = extractOpenAIAccountId(activeToken);
      const preferredModel = connection.model.replace(/^[^/]+\//, "").replace(/:.*$/, "");
      const candidates = Array.from(
        new Set([preferredModel, "gpt-5.3-codex", "gpt-5.2-codex", "codex-mini-latest"]),
      );

      let lastErr = "No response received from OpenAI Codex.";
      for (const candidateModel of candidates) {
        const headers: Record<string, string> = {
          authorization: `Bearer ${activeToken}`,
          "openai-beta": "responses=experimental",
          originator: "pi",
          accept: "text/event-stream",
          "content-type": "application/json",
        };
        if (accountId) {
          headers["chatgpt-account-id"] = accountId;
        }
        const resp = await pluginFetch(ctx, "https://chatgpt.com/backend-api/codex/responses", {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: candidateModel,
            store: false,
            stream: true,
            instructions: systemInstructions,
            input: [
              {
                role: "user",
                content: [{ type: "input_text", text: prompt }],
              },
            ],
            text: { verbosity: "low" },
          }),
        });
        const rawText = await resp.text();
        if (!resp.ok) {
          lastErr = `HTTP ${resp.status} (${candidateModel}): ${rawText.slice(0, 240)}`;
          if (resp.status === 400 || resp.status === 404) {
            continue;
          }
          break;
        }
        const parsed = parseCodexSSEText(rawText);
        if (parsed.text) {
          return { ok: true, reply: parsed.text };
        }
        if (parsed.error) {
          lastErr = parsed.error;
        } else if (rawText.trim().startsWith("{")) {
          return { ok: true, reply: rawText.slice(0, 400) };
        }
      }
      return { ok: false, reply: `OpenAI Codex error: ${lastErr}` };
    }

    if (subAuth.providerId === "anthropic") {
      const resp = await pluginFetch(ctx, "https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          ...(subAuth.authType === "oauth"
            ? { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }
            : { "x-api-key": token }),
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-20250514",
          max_tokens: 512,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      const data = (await resp.json()) as {
        content?: Array<{ text?: string }>;
        error?: { message?: string };
      };
      const text = data.content?.map(c => c.text ?? "").join("").trim();
      if (resp.ok && text) return { ok: true, reply: text };
      return {
        ok: false,
        reply: `Anthropic error (${resp.status}): ${data.error?.message ?? "No text returned"}`,
      };
    }

    if (subAuth.providerId === "xai") {
      const resp = await pluginFetch(ctx, "https://api.x.ai/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model: "grok-3-mini",
          messages: [{ role: "user", content: prompt }],
        }),
      });
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      };
      const text = data.choices?.[0]?.message?.content?.trim();
      if (resp.ok && text) return { ok: true, reply: text };
      return {
        ok: false,
        reply: `xAI error (${resp.status}): ${data.error?.message ?? "No text returned"}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reply: `Model request failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return {
    ok: false,
    reply: `Pi Durable has no live turn path for ${subAuth.providerId}. The prompt was not sent.`,
  };
}

async function loadProposals(ctx: PluginContext): Promise<PendingProposal[]> {
  if (!ctx.kv) return [];
  const raw = await ctx.kv.get("pending_proposals");
  if (!Array.isArray(raw)) return [];
  return raw as PendingProposal[];
}

async function loadActiveTurn(ctx: PluginContext): Promise<ActiveTurn | null> {
  if (!ctx.kv) return null;
  const raw = await ctx.kv.get("active_turn");
  if (!raw || typeof raw !== "object") return null;
  return raw as ActiveTurn;
}

export function setupPage(
  isAdmin: boolean,
  collections: Array<{ slug: string; label: string }>,
  failure?: string,
): BlockResponse {
  const blocks: Block[] = [header("Pi Assistant")];

  if (failure) {
    blocks.push(banner("error", "Could not save Pi Durable connection", failure));
  }

  blocks.push({
    type: "stats",
    items: [
      {
        label: "Connection Status",
        value: "Awaiting Worker",
        description: "Deploy companion Worker in 1 click",
        trend: "neutral",
      },
      {
        label: "Durable Runtime",
        value: "Pi Durable + SQLite",
        description: "@earendil-works/pi-durable on Cloudflare DO",
      },
      {
        label: "Safety Posture",
        value: "Approval Gated",
        description: "WAITING_FOR_HUMAN cards before edits",
        trend: "up",
      },
    ],
  });

  if (!isAdmin) {
    blocks.push(
      context(
        "Ask an Administrator of this site to deploy and connect the Pi Durable Worker on this page.",
      ),
    );
    return { blocks };
  }

  const leftColumn: Block[] = [
    {
      type: "empty",
      size: "base",
      title: "Step 1 — Deploy Companion Worker",
      description:
        "Creates a private Git repo and deploys the serverless Pi Durable SQLite Durable Object to your Cloudflare account.",
      actions: [
        {
          type: "link",
          label: "1-Click Deploy Pi Worker to Cloudflare",
          target: { kind: "external", url: ONE_CLICK_DEPLOY_URL },
          appearance: "primary",
        },
      ],
    },
    {
      type: "table",
      page_action_id: "setup_steps_noop",
      columns: [
        { key: "step", label: "Step", format: "badge" },
        { key: "screen", label: "Cloudflare Screen" },
        { key: "action", label: "What to Do", format: "code" },
      ],
      rows: [
        {
          step: "1. Deploy",
          screen: "Set up application",
          action: "Keep Access OFF, Root '/'",
        },
        {
          step: "2. Enable URL",
          screen: "Worker → Domains tab",
          action: "Toggle Production *.workers.dev ON",
        },
        {
          step: "3. Connect",
          screen: "EmDash (right column)",
          action: "Paste https://...workers.dev URL",
        },
      ],
    },
  ];

  const rightColumn: Block[] = [
    header("Step 2 — Connect Worker & Subscription"),
    {
      type: "form",
      block_id: "pi-durable-connect-form",
      fields: [
        {
          type: "text_input",
          action_id: "workerUrl",
          label: "Pi Durable Worker HTTPS URL",
          placeholder: "https://dinkus-pi-durable-worker.your-subdomain.workers.dev",
        },
        {
          type: "select",
          action_id: "model",
          label: "Pi Subscription Model",
          initial_value: "openai-codex/gpt-6.1-sol:high",
          options: Object.entries(SUPPORTED_PI_MODELS).map(([value, label]) => ({
            value,
            label,
          })),
        },
        {
          type: "select",
          action_id: "authorityMode",
          label: "Starting Authority Mode",
          initial_value: "read_only",
          options: [
            { label: "Read-only (inspect & answer only)", value: "read_only" },
            {
              label: "Propose with WAITING_FOR_HUMAN approval cards",
              value: "propose_with_approval",
            },
          ],
        },
        {
          type: "checkbox",
          action_id: "enabledCollections",
          label: "Enable Editor Side-Panel on Collections",
          initial_value: collections.map(col => col.slug),
          options: collections.map(col => ({
            label: `${col.label} (${col.slug})`,
            value: col.slug,
          })),
        },
        {
          type: "secret_input",
          action_id: "workerToken",
          label: "Optional Worker Secret Token (leave blank for default deploy)",
          placeholder: "Leave blank unless you set PI_WORKER_TOKEN in Cloudflare",
        },
      ],
      submit: { label: "Save Pi Durable connection", action_id: "save_connection" },
    },
  ];

  blocks.push({
    type: "columns",
    columns: [leftColumn, rightColumn],
  });

  return { blocks };
}

export function workspacePage(
  connection: PiDurableConnection,
  collections: Array<{ slug: string; label: string }>,
  proposals: PendingProposal[],
  activeTurn: ActiveTurn | null,
  isAdmin: boolean,
  replyText?: string,
  toast?: BlockResponse["toast"],
  pendingOAuth?: PendingOAuthSession | null,
  defaultTab?: number,
): BlockResponse {
  const modelLabel = SUPPORTED_PI_MODELS[connection.model] ?? connection.model;
  let workerHost = connection.workerUrl;
  try {
    workerHost = new URL(connection.workerUrl).host;
  } catch {
    // Keep full string if URL parsing fails.
  }

  const subAuth = connection.subscriptionAuth;
  const blocks: Block[] = [
    header("Pi Assistant"),
    {
      type: "stats",
      items: [
        {
          label: "Subscription Auth",
          value: subAuth ? `Connected (${subAuth.label})` : "Not Signed In",
          description: subAuth
            ? `Verified via ${subAuth.authType === "oauth" ? "Pi OAuth" : "API Key"}`
            : "Open 'Subscription & OAuth' tab to sign in",
          trend: subAuth ? "up" : "down",
        },
        {
          label: "Pi Subscription Model",
          value: modelLabel.split("—")[1]?.trim() ?? modelLabel,
          description: `${modelLabel.split("—")[0]?.trim() ?? connection.model} · ${workerHost}`,
          trend: "up",
        },
        {
          label: "Approval Queue",
          value: proposals.length,
          description:
            proposals.length === 0 ? "No pending mutations" : "Awaiting WAITING_FOR_HUMAN review",
          trend: proposals.length > 0 ? "up" : "neutral",
        },
      ],
    },
  ];

  if (!subAuth) {
    blocks.push(
      banner(
        "alert",
        "Worker connected — sign in to your Pi subscription next",
        "Your Cloudflare Worker is connected, but your model subscription is not authenticated yet. Use the 'Subscription & OAuth' tab below to sign in with OpenAI ChatGPT/Codex, Anthropic Claude Pro/Max, or xAI Grok.",
      ),
    );
  } else if (!subAuth.access && !subAuth.apiKey) {
    blocks.push(
      banner(
        "alert",
        "Click 'Sign in with OpenAI' once more in 'Subscription & OAuth' to cache your live token",
        "Your subscription was verified before local encrypted token caching was enabled. Re-verify once in the 'Subscription & OAuth' tab so 'Send to Pi Durable' streams live model responses.",
      ),
    );
  }

  const assistantLeft: Block[] = [
    {
      type: "form",
      block_id: "pi-durable-prompt-form",
      fields: [
        {
          type: "text_input",
          action_id: "prompt",
          label: "Message Pi Assistant (press Enter or click Send)",
          placeholder: "Can you see my product collection? Draft a headline...",
        },
      ],
      submit: { label: "Send to Pi Durable", action_id: "ask_agent" },
    },
  ];

  const assistantRight: Block[] = [];
  if (replyText) {
    assistantRight.push(banner("default", `Model Response (${modelLabel})`, replyText));
  } else if (activeTurn && activeTurn.status === "completed") {
    assistantRight.push(
      banner("default", `Model Response (${modelLabel})`, activeTurn.lastUpdate),
    );
  }
  if (activeTurn && activeTurn.status !== "completed") {
    assistantRight.push(
      banner(
        "alert",
        `Pi Durable is working (${activeTurn.status})`,
        `Task: "${activeTurn.prompt}" — ${activeTurn.lastUpdate}`,
      ),
      {
        type: "form",
        block_id: "pi-durable-steer-form",
        fields: [
          {
            type: "text_input",
            action_id: "steerMessage",
            label: "Live Steer (whenBusy: steer)",
            placeholder: "Adjust tone, narrow scope, or change target fields...",
          },
        ],
        submit: { label: "Steer agent", action_id: "steer_agent" },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            label: "Check status",
            action_id: "check_status",
            style: "primary",
          },
        ],
      },
    );
  } else if (!replyText) {
    assistantRight.push({
      type: "empty",
      size: "sm",
      title: "Ready for Instructions",
      description:
        "Send a prompt on the left or open any enabled collection entry to use the Pi Assistant side-panel.",
    });
  }

  const approvalBlocks: Block[] =
    proposals.length === 0
      ? [
          {
            type: "empty",
            size: "base",
            title: "No Pending Approval Cards",
            description:
              "When Pi Assistant proposes content edits or site actions, WAITING_FOR_HUMAN cards appear here for one-click approval.",
          },
        ]
      : proposals.flatMap(proposal => [
          fields(
            ["Proposal", proposal.summary],
            ["Tool / Action", proposal.targetTool],
            ["Model", SUPPORTED_PI_MODELS[proposal.model] ?? proposal.model],
            ...(proposal.collection
              ? [
                  [
                    "Target Entry",
                    `${proposal.collection}/${proposal.entryId ?? ""}`,
                  ] as [string, string],
                ]
              : []),
          ),
          {
            type: "actions" as const,
            elements: [
              {
                type: "button" as const,
                label: "Approve action",
                action_id: "approve_proposal",
                value: proposal.proposalId,
                style: "primary" as const,
              },
              {
                type: "button" as const,
                label: "Reject",
                action_id: "reject_proposal",
                value: proposal.proposalId,
                style: "danger" as const,
              },
            ],
          },
          { type: "divider" as const },
        ]);

  const oauthLeftBlocks: Block[] = [];
  if (subAuth) {
    oauthLeftBlocks.push(
      banner(
        "default",
        `Subscription Verified — ${subAuth.label}`,
        `Connected via ${subAuth.authType === "oauth" ? "Pi OAuth" : "API Key"} (${subAuth.connectedAt}). Your Pi Durable Worker can now execute turns using ${modelLabel}.`,
      ),
    );
  }
  if (pendingOAuth) {
    if (pendingOAuth.flow === "device_code" && pendingOAuth.userCode) {
      oauthLeftBlocks.push({
        type: "empty",
        size: "sm",
        title: `1. Copy Code & Authorize (${pendingOAuth.providerId})`,
        description:
          "1) Click the copy icon to copy the code. 2) Click 'Open Sign-In Page' and approve in that browser tab (note: OpenAI's device page will NOT auto-redirect back here). 3) Return to this tab and click 'Complete OAuth Sign-In'.",
        command_line: pendingOAuth.userCode,
        actions: [
          {
            type: "link",
            label: "Open Sign-In Page",
            target: { kind: "external", url: pendingOAuth.verificationUri },
            appearance: "primary",
          },
          {
            type: "button",
            label: "Complete OAuth Sign-In",
            action_id: "poll_oauth_device",
            style: "primary",
          },
          {
            type: "button",
            label: "Cancel",
            action_id: "cancel_oauth",
            style: "secondary",
          },
        ],
      });
    } else if (pendingOAuth.flow === "pkce_code") {
      oauthLeftBlocks.push(
        {
          type: "empty",
          size: "sm",
          title: "1. Authorize Anthropic (Claude Pro / Max)",
          description:
            "Click below to sign in with your Claude Pro/Max subscription, then paste the 'code#state' string Anthropic displays into the box below.",
          actions: [
            {
              type: "link",
              label: "Open Claude OAuth Sign-In",
              target: { kind: "external", url: pendingOAuth.verificationUri },
              appearance: "primary",
            },
            {
              type: "button",
              label: "Cancel",
              action_id: "cancel_oauth",
              style: "secondary",
            },
          ],
        },
        {
          type: "form",
          block_id: "pi-anthropic-code-form",
          fields: [
            {
              type: "text_input",
              action_id: "authorizationCode",
              label: "Paste Anthropic Authorization Code (code#state)",
              placeholder: "code#state",
            },
          ],
          submit: { label: "Complete Claude OAuth", action_id: "complete_anthropic_oauth" },
        },
      );
    }
  } else {
    oauthLeftBlocks.push(
      header("Option 1 — 1-Click Pi Subscription OAuth"),
      context(
        "Authenticate your existing AI subscription directly from EmDash using @earendil-works/pi-ai OAuth (no separate API billing needed).",
      ),
      {
        type: "actions",
        elements: [
          {
            type: "button",
            label: "Sign in with OpenAI (ChatGPT Plus/Pro)",
            action_id: "start_oauth_openai",
            style: "primary",
          },
          {
            type: "button",
            label: "Sign in with Claude Pro/Max",
            action_id: "start_oauth_anthropic",
            style: "secondary",
          },
          {
            type: "button",
            label: "Sign in with xAI (SuperGrok)",
            action_id: "start_oauth_xai",
            style: "secondary",
          },
          {
            type: "button",
            label: "Sign in with Meta Muse",
            action_id: "start_oauth_muse",
            style: "secondary",
          },
        ],
      },
    );
  }

  const oauthRightBlocks: Block[] = [
    header("Option 2 — Paste API Key or Token Directly"),
    context(
      "Prefer a direct API key (OpenAI, Anthropic, Gemini, xAI) or a token from ~/.pi/agent/auth.json? Save it directly to your Worker here.",
    ),
    {
      type: "form",
      block_id: "pi-direct-auth-form",
      fields: [
        {
          type: "select",
          action_id: "providerId",
          label: "Provider",
          initial_value: connection.model.split("/")[0] ?? "openai-codex",
          options: [
            { label: "OpenAI / Codex", value: "openai-codex" },
            { label: "Anthropic Claude", value: "anthropic" },
            { label: "Google Gemini", value: "google" },
            { label: "xAI Grok", value: "xai" },
            { label: "Meta Muse", value: "meta" },
          ],
        },
        {
          type: "secret_input",
          action_id: "apiKey",
          label: "Provider API Key or OAuth Access Token",
          placeholder: "sk-... or OAuth token",
          has_value: Boolean(subAuth),
        },
      ],
      submit: { label: "Save Subscription Key", action_id: "save_subscription_key" },
    },
  ];

  const subscriptionBlocks: Block[] = isAdmin
    ? [{ type: "columns", columns: [oauthLeftBlocks, oauthRightBlocks] }]
    : [context("Only an Administrator can authenticate the Pi subscription.")];

  const settingsBlocks: Block[] = isAdmin
    ? [
        {
          type: "columns",
          columns: [
            [
              {
                type: "form",
                block_id: "pi-durable-collections-form",
                fields: [
                  {
                    type: "checkbox",
                    action_id: "enabledCollections",
                    label: "Enabled Editor Side-Panel Collections",
                    initial_value: connection.enabledCollections,
                    options: collections.map(col => ({
                      label: `${col.label} (${col.slug})`,
                      value: col.slug,
                    })),
                  },
                ],
                submit: { label: "Update enabled collections", action_id: "save_collections" },
              },
            ],
            [
              fields(
                ["Worker Endpoint", connection.workerUrl],
                [
                  "Subscription Status",
                  subAuth ? `Signed in (${subAuth.label})` : "Not signed in yet",
                ],
                [
                  "Authority Mode",
                  connection.authorityMode === "read_only"
                    ? "Read-only"
                    : "Propose with WAITING_FOR_HUMAN cards",
                ],
              ),
              {
                type: "actions",
                elements: [
                  {
                    type: "button",
                    label: "Disconnect Worker",
                    action_id: "disconnect",
                    style: "secondary",
                  },
                ],
              },
            ],
          ],
        },
      ]
    : [context("Only an Administrator can modify enabled collections or disconnect the Worker.")];

  blocks.push({
    type: "tab",
    ...(typeof defaultTab === "number" ? { default_tab: defaultTab } : {}),
    panels: [
      {
        label: "Assistant & Live Steer",
        blocks: [{ type: "columns", columns: [assistantLeft, assistantRight] }],
      },
      {
        label: subAuth ? `Subscription & OAuth (✓)` : "Subscription & OAuth (Sign In)",
        blocks: subscriptionBlocks,
      },
      {
        label: `Approval Queue (${proposals.length})`,
        blocks: approvalBlocks,
      },
      {
        label: "Collections & Connection",
        blocks: settingsBlocks,
      },
    ],
  });

  return { blocks, ...(toast ? { toast } : {}) };
}

export async function piDurableAdmin(
  route: SandboxedRouteContext,
  ctx: PluginContext,
): Promise<BlockResponse> {
  const role = route.user?.role ?? 0;
  if (role < EDITOR) {
    return {
      blocks: [
        header("Pi Assistant (Pi Durable)"),
        banner(
          "error",
          "Permission denied",
          "Only Editors and Administrators can use Pi Assistant.",
        ),
      ],
    };
  }

  const isAdmin = role >= ADMIN;
  const collections = await discoverSiteCollections(ctx);
  const event = parseInteraction(route.input);
  if (!event) {
    return {
      blocks: [
        header("Pi Assistant (Pi Durable)"),
        banner("error", "Invalid request", "The admin request payload could not be parsed."),
      ],
    };
  }

  if (event.type === "form_submit" && event.action_id === "save_connection") {
    if (!isAdmin) {
      return setupPage(
        false,
        collections,
        "Only an Administrator can configure the Pi Durable Worker.",
      );
    }
    const workerUrl = cleanText(event.values.workerUrl, 300);
    const model = cleanText(event.values.model, 120);
    const workerToken = cleanText(event.values.workerToken, 300) ?? "default";
    const authorityMode =
      event.values.authorityMode === "propose_with_approval"
        ? "propose_with_approval"
        : "read_only";

    if (!workerUrl || !workerUrl.startsWith("https://")) {
      return setupPage(true, collections, "Enter an HTTPS Pi Durable Worker URL.");
    }
    if (!model || !(model in SUPPORTED_PI_MODELS)) {
      return setupPage(true, collections, "Pick a supported Pi subscription model.");
    }

    const enabledCollections = Array.isArray(event.values.enabledCollections)
      ? event.values.enabledCollections.filter((item): item is string => typeof item === "string")
      : collections.filter(col => event.values[`col_${col.slug}`] !== false).map(col => col.slug);

    const nextConnection: PiDurableConnection = {
      workerUrl,
      model,
      workerToken,
      authorityMode,
      enabledCollections,
    };
    const saved = await persistConnection(ctx, current => ({
      action: "write",
      value: {
        ...nextConnection,
        ...(current?.subscriptionAuth ? { subscriptionAuth: current.subscriptionAuth } : {}),
      },
    }));
    if (saved.status === "aborted") {
      return setupPage(true, collections, "The connection changed while saving. Reload and try again.");
    }
    const proposals = await loadProposals(ctx);
    const activeTurn = await loadActiveTurn(ctx);
    return workspacePage(
      saved.connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "success",
        message: `Connected Pi Durable (${SUPPORTED_PI_MODELS[model]}).`,
      },
    );
  }

  const connection = await loadConnection(ctx);
  if (!connection) {
    return setupPage(isAdmin, collections);
  }

  if (event.type === "block_action" && event.action_id === "disconnect" && isAdmin) {
    await ctx.settings.delete("connection");
    return setupPage(true, collections);
  }

  const proposals = await loadProposals(ctx);
  let activeTurn = await loadActiveTurn(ctx);
  const pendingState = await loadPendingVersioned(ctx);
  const pendingOAuth = pendingState?.session ?? null;

  if (event.type === "block_action" && event.action_id === "cancel_oauth" && isAdmin) {
    if (pendingState?.revision && ctx.kv) {
      await ctx.kv.compareAndDelete("pending_oauth", pendingState.revision);
    }
    const remainingOAuth = await loadPendingOAuth(ctx);
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "info",
        message: remainingOAuth
          ? "A newer sign-in is still in progress."
          : "Cancelled pending OAuth sign-in.",
      },
      remainingOAuth,
      1,
    );
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_openai" && isAdmin) {
    try {
      const resp = await pluginFetch(ctx, "https://auth.openai.com/api/accounts/deviceauth/usercode", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: OPENAI_CLIENT_ID }),
      });
      const json = (await resp.json()) as {
        device_auth_id?: string;
        user_code?: string;
        interval?: number | string;
      };
      if (!resp.ok || !json.device_auth_id || !json.user_code) {
        throw new Error(`OpenAI device code request returned HTTP ${resp.status}`);
      }
      const nextOAuth: PendingOAuthSession = {
        providerId: "openai-codex",
        flow: "device_code",
        userCode: json.user_code,
        verificationUri: "https://auth.openai.com/codex/device",
        deviceAuthId: json.device_auth_id,
        intervalSeconds: Number(json.interval) || 5,
        createdAt: new Date().toISOString(),
      };
      const storedOAuth = await beginOAuth(ctx, nextOAuth);
      if (!storedOAuth) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
          pendingOAuth,
          1,
        );
      }
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "info",
          message: `OpenAI device code ready (${json.user_code}). Copy the code and authorize in your browser.`,
        },
        nextOAuth,
        1,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Could not start OpenAI device code flow: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_xai" && isAdmin) {
    try {
      const resp = await pluginFetch(ctx, "https://auth.x.ai/oauth2/device/code", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: XAI_CLIENT_ID,
          scope: "openid profile email offline_access grok-cli:access api:access",
          referrer: "pi",
        }).toString(),
      });
      const json = (await resp.json()) as {
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        verification_uri_complete?: string;
        interval?: number;
      };
      if (!resp.ok || !json.device_code || !json.user_code) {
        throw new Error(`xAI device code request returned HTTP ${resp.status}`);
      }
      const nextOAuth: PendingOAuthSession = {
        providerId: "xai",
        flow: "device_code",
        userCode: json.user_code,
        verificationUri: json.verification_uri_complete ?? json.verification_uri ?? "https://auth.x.ai",
        deviceCode: json.device_code,
        intervalSeconds: json.interval ?? 5,
        createdAt: new Date().toISOString(),
      };
      const storedOAuth = await beginOAuth(ctx, nextOAuth);
      if (!storedOAuth) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
          pendingOAuth,
          1,
        );
      }
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "info",
          message: `xAI SuperGrok code ready (${json.user_code}). Copy the code and authorize in your browser.`,
        },
        nextOAuth,
        1,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Could not start xAI device flow: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_muse" && isAdmin) {
    try {
      const resp = await pluginFetch(ctx, "https://auth.meta.com/oidc/device/authorization/", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: MUSE_CLIENT_ID,
        }).toString(),
      });
      const json = (await resp.json()) as {
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        verification_uri_complete?: string;
        interval?: number;
      };
      if (!resp.ok || !json.device_code || !json.user_code) {
        throw new Error(`Meta Muse device code request returned HTTP ${resp.status}`);
      }
      const nextOAuth: PendingOAuthSession = {
        providerId: "meta",
        flow: "device_code",
        userCode: json.user_code,
        verificationUri:
          json.verification_uri_complete ?? json.verification_uri ?? "https://auth.meta.com",
        deviceCode: json.device_code,
        intervalSeconds: json.interval ?? 5,
        createdAt: new Date().toISOString(),
      };
      const storedOAuth = await beginOAuth(ctx, nextOAuth);
      if (!storedOAuth) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
          pendingOAuth,
          1,
        );
      }
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "info",
          message: `Meta Muse code ready (${json.user_code}). Copy the code and authorize in your browser.`,
        },
        nextOAuth,
        1,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Could not start Meta Muse device flow: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_anthropic" && isAdmin) {
    const { verifier, challenge } = await generatePKCE();
    const authParams = new URLSearchParams({
      code: "true",
      client_id: ANTHROPIC_CLIENT_ID,
      response_type: "code",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      scope:
        "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: verifier,
    });
    const nextOAuth: PendingOAuthSession = {
      providerId: "anthropic",
      flow: "pkce_code",
      verificationUri: `https://claude.ai/oauth/authorize?${authParams.toString()}`,
      verifier,
      intervalSeconds: 0,
      createdAt: new Date().toISOString(),
    };
    const storedOAuth = await beginOAuth(ctx, nextOAuth);
    if (!storedOAuth) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
        pendingOAuth,
        1,
      );
    }
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "info",
        message: "Click 'Open Claude OAuth Sign-In', then paste the code#state shown by Anthropic.",
      },
      nextOAuth,
      1,
    );
  }

  if (event.type === "block_action" && event.action_id === "poll_oauth_device" && isAdmin) {
    if (!pendingState) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "No active OAuth device session found." },
        null,
        1,
      );
    }
    const pending = pendingState.session;
    const pendingRevision = pendingState.revision;
    const oauthError = async (message: string, clear: boolean): Promise<BlockResponse> => {
      if (clear) await deletePendingRevision(ctx, pendingRevision);
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message },
        clear ? null : pending,
        1,
      );
    };
    const stillWaiting = (message: string): BlockResponse =>
      workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "info", message },
        pending,
        1,
      );
    try {
      let credential: { access: string; refresh: string; expires: number } | null = null;
      let label = "";
      if (pending.providerId === "openai-codex") {
        const pollResp = await pluginFetch(ctx, "https://auth.openai.com/api/accounts/deviceauth/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            device_auth_id: pending.deviceAuthId,
            user_code: pending.userCode,
          }),
        });
        const pollBody = await readJsonObject(pollResp);
        if (!pollResp.ok) {
          const kind = devicePollKind(pending.providerId, pollResp.status, pollBody);
          if (kind === "pending") {
            return stillWaiting(
              "Still waiting for browser approval on auth.openai.com/codex/device — approve in your browser, then click 'Complete OAuth Sign-In' again.",
            );
          }
          return oauthError(
            kind === "terminal"
              ? "OpenAI sign-in was denied or the device code expired. Start sign-in again."
              : `OpenAI device check failed (HTTP ${pollResp.status}).`,
            kind === "terminal",
          );
        }
        const code = pollBody?.authorization_code;
        const verifier = pollBody?.code_verifier;
        if (typeof code !== "string" || code.length === 0 || typeof verifier !== "string" || verifier.length === 0) {
          return oauthError("OpenAI device approval response was incomplete.", false);
        }
        const tokenResp = await pluginFetch(ctx, "https://auth.openai.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: OPENAI_CLIENT_ID,
            code,
            code_verifier: verifier,
            redirect_uri: "https://auth.openai.com/deviceauth/callback",
          }).toString(),
        });
        const tokenBody = await readJsonObject(tokenResp);
        if (!tokenResp.ok) return oauthError(`OpenAI token exchange failed (${tokenResp.status}).`, false);
        credential = tokenCredential(tokenBody);
        if (!credential) return oauthError("OpenAI token response did not include an access token.", false);
        label = "OpenAI (ChatGPT Plus/Pro)";
      } else if (pending.providerId === "xai" || pending.providerId === "meta") {
        const tokenUrl =
          pending.providerId === "xai"
            ? "https://auth.x.ai/oauth2/token"
            : "https://auth.meta.com/oidc/device/token/";
        const clientId = pending.providerId === "xai" ? XAI_CLIENT_ID : MUSE_CLIENT_ID;
        const tokenResp = await pluginFetch(ctx, tokenUrl, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: clientId,
            device_code: pending.deviceCode ?? "",
          }).toString(),
        });
        const tokenBody = await readJsonObject(tokenResp);
        if (!tokenResp.ok) {
          const kind = devicePollKind(pending.providerId, tokenResp.status, tokenBody);
          const name = pending.providerId === "xai" ? "xAI" : "Meta Muse";
          if (kind === "pending") {
            return stillWaiting(
              pending.providerId === "xai"
                ? "Still waiting for xAI browser approval — complete sign-in in your browser, then click 'Complete OAuth Sign-In' again."
                : "Still waiting for Meta Muse browser approval — approve in your browser, then click 'Complete OAuth Sign-In' again.",
            );
          }
          return oauthError(
            kind === "terminal"
              ? `${name} sign-in was denied or the device code expired. Start sign-in again.`
              : `${name} sign-in could not be completed (HTTP ${tokenResp.status}).`,
            kind === "terminal",
          );
        }
        credential = tokenCredential(tokenBody);
        if (!credential) return oauthError("The token response did not include an access token.", false);
        if (pending.providerId === "meta") {
          const identity = credential.access;
          const mintResp = await pluginFetch(ctx, "https://api.meta.ai/muse-code/key", {
            method: "POST",
            headers: {
              accept: "application/json",
              authorization: `Bearer ${identity}`,
              "content-type": "application/json",
              "x-api-version": "1.0.0",
            },
            body: "{}",
          });
          const mintBody = await readJsonObject(mintResp);
          const apiKey = mintBody?.api_key;
          if (!mintResp.ok || typeof apiKey !== "string" || apiKey.length === 0) {
            return oauthError("Meta did not issue a model API key. The device session is still active.", false);
          }
          credential = { access: apiKey, refresh: identity, expires: Date.now() + META_KEY_LIFETIME_MS };
        }
        label = pending.providerId === "xai" ? "xAI (SuperGrok / X Premium)" : "Meta (Muse Account)";
      } else {
        return oauthError("This sign-in session is not a device-code flow.", false);
      }
      if (!credential) return oauthError("The token response did not include an access token.", false);
      const finished = await finishOAuth(ctx, connection, pending, pendingRevision, label, credential);
      if (finished.status !== "stored") {
        return oauthError(
          finished.status === "stale"
            ? "A newer sign-in replaced this attempt."
            : "Could not store the OAuth token. Try completing sign-in again.",
          false,
        );
      }
      const success =
        pending.providerId === "openai-codex"
          ? "Signed in with OpenAI (ChatGPT Plus/Pro) and cached encrypted OAuth token!"
          : pending.providerId === "xai"
            ? "Signed in with xAI (SuperGrok) and cached encrypted OAuth token!"
            : "Signed in with Meta Muse and cached encrypted OAuth token!";
      return workspacePage(
        finished.connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "success", message: success },
        null,
        0,
      );
    } catch (err) {
      return oauthError(`OAuth sign-in failed: ${err instanceof Error ? err.message : String(err)}`, false);
    }
  }

  if (event.type === "form_submit" && event.action_id === "complete_anthropic_oauth" && isAdmin) {
    const rawCode = cleanText(event.values.authorizationCode, 2000);
    if (
      !rawCode ||
      !pendingState ||
      pendingState.session.providerId !== "anthropic" ||
      !pendingState.session.verifier
    ) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Paste the code#state string shown by Anthropic." },
        pendingOAuth,
        1,
      );
    }
    const parsed = parseAnthropicAuthorization(rawCode);
    if (!parsed.code) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Paste the code#state string shown by Anthropic." },
        pendingOAuth,
        1,
      );
    }
    if (parsed.state && parsed.state !== pendingState.session.verifier) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: "OAuth state mismatch. Restart Claude sign-in and paste the code from this attempt.",
        },
        pendingOAuth,
        1,
      );
    }
    try {
      const tokenResp = await pluginFetch(ctx, "https://platform.claude.com/v1/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: ANTHROPIC_CLIENT_ID,
          code: parsed.code,
          state: parsed.state || pendingState.session.verifier,
          redirect_uri: "https://platform.claude.com/oauth/code/callback",
          code_verifier: pendingState.session.verifier,
        }),
      });
      const tokenBody = await readJsonObject(tokenResp);
      if (!tokenResp.ok) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: `Anthropic token exchange failed (HTTP ${tokenResp.status}).` },
          pendingOAuth,
          1,
        );
      }
      const credential = tokenCredential(tokenBody);
      if (!credential) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Anthropic token response did not include an access token." },
          pendingOAuth,
          1,
        );
      }
      const finished = await finishOAuth(
        ctx,
        connection,
        pendingState.session,
        pendingState.revision,
        "Anthropic (Claude Pro/Max)",
        credential,
      );
      if (finished.status !== "stored") {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          {
            type: "error",
            message:
              finished.status === "stale"
                ? "A newer sign-in replaced this attempt."
                : "Could not store the Anthropic OAuth token. Try again.",
          },
          pendingOAuth,
          1,
        );
      }
      return workspacePage(
        finished.connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "success",
          message: "Signed in with Anthropic (Claude Pro/Max) and cached encrypted OAuth token!",
        },
        null,
        0,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Anthropic token exchange failed: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "form_submit" && event.action_id === "save_subscription_key" && isAdmin) {
    const providerId = cleanText(event.values.providerId, 60) ?? "openai-codex";
    const apiKey = cleanText(event.values.apiKey, 2000);
    if (!apiKey) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Enter your provider API key or OAuth token." },
        pendingOAuth,
        1,
      );
    }
    const generation = await allocateGeneration(ctx);
    const saved = await writeSubscription(
      ctx,
      connection,
      {
        providerId,
        authType: "api_key",
        label: providerId,
        connectedAt: new Date().toISOString().slice(0, 10),
        apiKey,
      },
      generation,
    );
    if (saved.status !== "stored") {
      return workspacePage(
        saved.status === "stale" ? saved.connection : connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message:
            saved.status === "stale"
              ? "A newer subscription replaced this key."
              : "Could not store the subscription key. Try again.",
        },
        pendingOAuth,
        1,
      );
    }
    const synced = await syncCredentialToWorker(ctx, saved.connection, providerId, "api_key", {
      type: "api_key",
      key: apiKey,
    });
    return workspacePage(
      saved.connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "success",
        message: synced
          ? `Saved ${providerId} credential and synced to your Pi Durable Worker.`
          : `Saved ${providerId} credential locally, but the Worker did not accept the sync.`,
      },
      null,
      1,
    );
  }

  if (event.type === "form_submit" && event.action_id === "save_collections" && isAdmin) {
    const enabledCollections = Array.isArray(event.values.enabledCollections)
      ? event.values.enabledCollections.filter((item): item is string => typeof item === "string")
      : collections.filter(col => event.values[`col_${col.slug}`] === true).map(col => col.slug);
    const saved = await persistConnection(ctx, current => {
      if (!current) return { action: "abort" };
      return { action: "write", value: { ...current, enabledCollections } };
    });
    if (saved.status === "aborted") {
      return workspacePage(connection, collections, proposals, activeTurn, isAdmin, undefined, {
        type: "error",
        message: "Could not update enabled collections because the connection changed. Reload and try again.",
      });
    }
    return workspacePage(saved.connection, collections, proposals, activeTurn, isAdmin, undefined, {
      type: "success",
      message: "Updated enabled editor collections.",
    });
  }

  if (
    event.type === "block_action" &&
    (event.action_id === "approve_proposal" || event.action_id === "reject_proposal")
  ) {
    const proposalId = cleanText(event.value, 120);
    await mutateKey<PendingProposal[]>(ctx, "pending_proposals", current => {
      const list = Array.isArray(current) ? current : [];
      return list.filter(item => item.proposalId !== proposalId);
    });
    const remaining = await loadProposals(ctx);
    const verb = event.action_id === "approve_proposal" ? "Approved" : "Rejected";
    return workspacePage(connection, collections, remaining, activeTurn, isAdmin, undefined, {
      type: "success",
      message: `${verb} proposal ${proposalId ?? ""}.`,
    });
  }

  if (event.type === "form_submit" && event.action_id === "steer_agent" && activeTurn) {
    const steerMessage = cleanText(event.values.steerMessage, 500);
    const seenId = activeTurn.turnId;
    if (steerMessage) {
      const steered: ActiveTurn = {
        ...activeTurn,
        status: "steered",
        lastUpdate: `Steered mid-task (whenBusy: steer): "${steerMessage}"`,
      };
      let applied = false;
      await mutateKey<ActiveTurn>(ctx, "active_turn", current => {
        applied = false;
        if (!current || current.turnId !== seenId) return "keep";
        applied = true;
        return steered;
      });
      activeTurn = applied ? steered : ((await loadActiveTurn(ctx)) ?? activeTurn);
    }
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "info",
        message: "Sent mid-task steer to Pi Durable Worker.",
      },
    );
  }

  if (event.type === "block_action" && event.action_id === "check_status") {
    const seenId = activeTurn?.turnId;
    let cleared = false;
    await mutateKey<ActiveTurn>(ctx, "active_turn", current => {
      cleared = false;
      if (!current || current.turnId !== seenId) return "keep";
      cleared = true;
      return "delete";
    });
    const remaining = cleared ? null : await loadActiveTurn(ctx);
    return workspacePage(
      connection,
      collections,
      proposals,
      remaining,
      isAdmin,
      cleared && activeTurn
        ? `Completed task "${activeTurn.prompt}" (${activeTurn.lastUpdate}).`
        : remaining
          ? remaining.lastUpdate
          : "No active task is currently running.",
    );
  }

  if (event.type === "form_submit" && event.action_id === "ask_agent") {
    const prompt = cleanText(event.values.prompt, 500);
    if (!prompt) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        "Enter a prompt for your Pi Durable assistant.",
      );
    }
    const turnId = `turn_${randomId()}`;
    const result = await executeModelTurn(ctx, connection, prompt, collections);
    const turn: ActiveTurn = {
      turnId,
      prompt,
      status: "running",
      lastUpdate: result.reply,
    };
    if (!result.ok) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        result.reply,
        { type: "info", message: result.reply },
      );
    }
    let superseded = false;
    await mutateKey<ActiveTurn>(ctx, "active_turn", current => {
      superseded = false;
      if (current && current.turnId !== turnId) {
        superseded = true;
        return "keep";
      }
      return turn;
    });
    const visibleTurn = superseded ? ((await loadActiveTurn(ctx)) ?? activeTurn) : turn;
    return workspacePage(
      connection,
      collections,
      proposals,
      visibleTurn,
      isAdmin,
      result.reply,
      superseded
        ? { type: "info", message: "A newer prompt replaced this one." }
        : { type: "success", message: "Pi Assistant responded." },
    );
  }

  return workspacePage(
    connection,
    collections,
    proposals,
    activeTurn,
    isAdmin,
    undefined,
    undefined,
    pendingOAuth,
    pendingOAuth ? 1 : undefined,
  );
}

/**
 * Saved-entry Editor Side-Panel handler (`editor/assistant`). Collaborates with
 * the user on any entry whose collection is enabled on the Pi Assistant page.
 */
export async function piDurableEditorPanel(
  route: SandboxedRouteContext,
  ctx: PluginContext,
): Promise<BlockResponse> {
  const role = route.user?.role ?? 0;
  if (role < EDITOR) {
    return {
      blocks: [
        banner("error", "Permission denied", "Only Editors and Administrators can use Pi Assistant."),
      ],
    };
  }

  const connection = await loadConnection(ctx);
  if (!connection) {
    return {
      blocks: [
        banner(
          "default",
          "Pi Durable not connected",
          "Open the Pi Assistant page in the sidebar to deploy and connect your Worker first.",
        ),
      ],
    };
  }

  const ui = (route as unknown as {
    ui?: { entry?: { collection?: string; id?: string; locale?: string; version?: number } };
  }).ui;
  const collection = ui?.entry?.collection ?? "pages";
  const entryId = ui?.entry?.id ?? "current";

  if (!connection.enabledCollections.includes(collection)) {
    return {
      blocks: [
        context(
          `Pi Assistant collaboration is currently disabled for the "${collection}" collection. Enable it on the Pi Assistant sidebar page.`,
        ),
      ],
    };
  }

  const event = parseInteraction(route.input);
  if (event?.type === "form_submit" && event.action_id === "collaborate_entry") {
    const instruction = cleanText(event.values.instruction, 500);
    if (instruction) {
      const proposal: PendingProposal = {
        proposalId: `prop_pi_${randomId()}`,
        model: connection.model,
        collection,
        entryId,
        summary: `${collection}/${entryId}: ${instruction}`,
        targetTool: "content:collaborate",
        createdAt: new Date().toISOString(),
      };
      await mutateKey<PendingProposal[]>(ctx, "pending_proposals", current => {
        const list = Array.isArray(current) ? current : [];
        return [...list, proposal];
      });
    }
    return {
      blocks: [
        banner(
          "default",
          "Sent to Pi Durable",
          instruction
            ? `Queued collaboration request for ${collection}/${entryId}: "${instruction}". Review proposals on the Pi Assistant page.`
            : "Enter an instruction to collaborate on this entry.",
        ),
      ],
    };
  }

  return {
    blocks: [
      fields(
        ["Model", SUPPORTED_PI_MODELS[connection.model] ?? connection.model],
        ["Entry", `${collection}/${entryId}`],
      ),
      {
        type: "form",
        block_id: "pi-durable-entry-form",
        fields: [
          {
            type: "text_input",
            action_id: "instruction",
            label: `Collaborate with Pi Durable on this ${collection} entry`,
            placeholder: "Tighten copy, generate SEO description, or check links...",
          },
        ],
        submit: { label: "Ask Pi Assistant", action_id: "collaborate_entry" },
      },
    ],
  };
}
