import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AccountManager } from "./accounts";
import { formatRefreshParts } from "./auth";
import { DEFAULT_CONFIG } from "./config";

// Mock storage so disk reads/writes are isolated from real config files.
// Per-test we override `loadAccounts` to simulate "OAuth accounts on disk".
vi.mock("./storage", async (importOriginal) => {
  const original = await importOriginal<typeof import("./storage")>();
  return {
    ...original,
    loadAccounts: vi.fn(async () => null),
    saveAccounts: vi.fn(async () => undefined),
    saveAccountsReplace: vi.fn(async () => undefined),
    removeAccountFromStorage: vi.fn(async () => undefined),
    replaceAccountRefreshToken: vi.fn(async () => undefined),
    clearAccounts: vi.fn(async () => undefined),
  };
});

const {
  createAntigravityRequestPipeline,
  loopEscapeTestHooks,
  __testExports,
} = await import("./transport");
const { discoverAntigravityModels } = await import("./model-catalog");
const storageModule = await import("./storage");
const { resetModelCatalogsForTests, getCachedAntigravityAvailableModels } = await import("./model-catalog");
const { resetAgySdkCredentialStateForTests } = await import("./api-key");

async function requireRequestPipeline(
  options: Parameters<typeof createAntigravityRequestPipeline>[0],
) {
  const pipeline = await createAntigravityRequestPipeline(options);
  if (!pipeline) throw new Error("Expected the Antigravity request pipeline to be available");
  return pipeline;
}

// Keep process-wide routing state isolated between request-pipeline tests.
afterEach(() => {
  resetModelCatalogsForTests();
  __testExports.resetActiveAccountManager();
  vi.mocked(storageModule.loadAccounts).mockReset();
  vi.mocked(storageModule.loadAccounts).mockResolvedValue(null);
  vi.mocked(storageModule.replaceAccountRefreshToken).mockReset();
});

describe("Antigravity model inventory", () => {
  const auth = { type: "oauth" as const, refresh: "test-refresh|test-project", access: "test-access", expires: Number.MAX_SAFE_INTEGER };

  afterEach(() => vi.restoreAllMocks());

  it("uses the Hub client format to discover Gemini 4 and its backend routes", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
      models: {
        "gemini-4-carbon-low": { displayName: "Gemini 4 Carbon (Low)" },
        "gemini-4-carbon-medium": { displayName: "Gemini 4 Carbon (Medium)" },
        "gemini-4-carbon-high": { displayName: "Gemini 4 Carbon (High)" },
      },
    }))
    const inventory = await discoverAntigravityModels(DEFAULT_CONFIG, auth)
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
    expect(headers.get("user-agent")).toMatch(/^antigravity\/hub\/\d+\.\d+\.\d+ .*proxy_client=opencode/)
    expect(inventory?.["antigravity-gemini-4-carbon"]?.variants).toEqual({
      low: { backendModelID: "gemini-4-carbon-low" },
      medium: { backendModelID: "gemini-4-carbon-medium" },
      high: { backendModelID: "gemini-4-carbon-high" },
    })
  })

  it("replaces a previously discovered cache with an empty successful inventory", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: { "claude-opus-5-5-high": { displayName: "Claude Opus 5.5" } } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: {} })));
    expect(await discoverAntigravityModels(DEFAULT_CONFIG, auth))
      .toHaveProperty("antigravity-claude-opus-5-5-high");
    expect(await discoverAntigravityModels(DEFAULT_CONFIG, auth)).toEqual({});
    expect(getCachedAntigravityAvailableModels({ accessToken: auth.access, projectId: "test-project" })).toEqual({ models: {} });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("distinguishes failed discovery from a successful empty inventory", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect(await discoverAntigravityModels(DEFAULT_CONFIG, auth)).toBeUndefined();
  });

  it("does not treat a response without models as an empty inventory", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    expect(await discoverAntigravityModels(DEFAULT_CONFIG, auth)).toBeUndefined();
  });

  it("does not fetch or seed static models when discovery is disabled", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    expect(await discoverAntigravityModels({
      ...DEFAULT_CONFIG,
      model_discovery: { ...DEFAULT_CONFIG.model_discovery, enabled: false },
    }, auth)).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Gemini Flash-Lite routing", () => {
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent";

  it("uses the public Gemini quota path without Antigravity fallback", () => {
    expect(__testExports.getHeaderStyleFromUrl(url, "gemini")).toBe(
      "gemini-cli",
    );
    expect(
      __testExports.resolveHeaderRoutingDecision(url, "gemini", DEFAULT_CONFIG),
    ).toMatchObject({
      preferredHeaderStyle: "gemini-cli",
      explicitQuota: false,
      allowQuotaFallback: false,
    });
  });
});

describe("request timeout signals", () => {
  it("aborts with TimeoutError when the request deadline expires", async () => {
    const signal = __testExports.createRequestSignal(undefined, 5);

    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });

    expect(signal.aborted).toBe(true);
    expect(signal.reason).toMatchObject({ name: "TimeoutError" });
  });

  it("preserves caller cancellation", () => {
    const controller = new AbortController();
    const reason = new Error("cancelled by caller");
    const signal = __testExports.createRequestSignal(controller.signal, 60_000);

    controller.abort(reason);

    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
  });

  it("times out while waiting for the first streaming byte", async () => {
    const response = new Response(new ReadableStream<Uint8Array>({}), {
      headers: { "Content-Type": "text/event-stream" },
    });
    const signal = __testExports.createRequestSignal(undefined, 5);

    await expect(
      __testExports.waitForResponseStart(response, signal),
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("preserves fragmented SSE while waiting for meaningful output", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"response":{"usageMetadata":{"promptTokenCount":1}}}\n\n',
      'data: {"response":{"candidates":[{"content":{"parts":[{"te',
      'xt":"continued"}]},"finishReason":"STOP"}]}}\n\n',
    ];
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(next));
      },
    }), {
      headers: { "Content-Type": "text/event-stream" },
    });

    const result = await __testExports.waitForMeaningfulStreamingResponse(
      response,
      __testExports.createRequestSignal(undefined, 5_000),
    );

    expect(result.empty).toBe(false);
    await expect(result.response.text()).resolves.toContain('"text":"continued"');
  });

  it("does not retry blocked streaming responses as empty", async () => {
    const payload = 'data:{"response":{"promptFeedback":{"blockReason":"SAFETY"}}}\n\n';
    const response = new Response(payload, {
      headers: { "Content-Type": "text/event-stream" },
    });

    const result = await __testExports.waitForMeaningfulStreamingResponse(
      response,
      __testExports.createRequestSignal(undefined, 5_000),
    );

    expect(result.empty).toBe(false);
    await expect(result.response.text()).resolves.toBe(payload);
  });
});

describe("empty streaming response recovery", () => {
  it("retries an empty STOP after parallel image tool results", async () => {
    const directory = join(
      tmpdir(),
      `opencode-antigravity-empty-stream-${process.pid}-${Date.now()}`,
    );
    mkdirSync(join(directory, ".opencode"), { recursive: true });
    writeFileSync(
      join(directory, ".opencode", "antigravity.json"),
      JSON.stringify({
        proactive_token_refresh: false,
        request_jitter_max_ms: 0,
        empty_response_max_attempts: 2,
        empty_response_retry_delay_ms: 500,
      }),
    );

    const now = Date.now();
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [{
        refreshToken: "stream-refresh",
        projectId: "stream-project",
        managedProjectId: "stream-managed-project",
        addedAt: now,
        lastUsed: now,
        enabled: true,
      }],
      activeIndex: 0,
    });

    let modelCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("v1internal:streamGenerateContent")) {
        modelCalls += 1;
        const response = modelCalls === 1
          ? {
              response: {
                candidates: [{
                  content: { role: "model", parts: [] },
                  finishReason: "STOP",
                  index: 0,
                }],
                usageMetadata: {
                  promptTokenCount: 100,
                  candidatesTokenCount: 0,
                  totalTokenCount: 100,
                },
              },
            }
          : {
              response: {
                candidates: [{
                  content: {
                    role: "model",
                    parts: [{ text: "continued after images" }],
                  },
                  finishReason: "STOP",
                  index: 0,
                }],
              },
            };
        return new Response(`data: ${JSON.stringify(response)}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("1.2.3");
    }));

    let loader: Awaited<ReturnType<typeof requireRequestPipeline>> | undefined;
    try {
      const auth = {
        type: "oauth" as const,
        refresh: formatRefreshParts({
          refreshToken: "stream-refresh",
          projectId: "stream-project",
          managedProjectId: "stream-managed-project",
        }),
        access: "stream-access",
        expires: now + 3_600_000,
      };
      const pipeline = await requireRequestPipeline({
        directory,
        getAuth: async () => auth,
      });
      loader = pipeline;

      const response = await pipeline.fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.1-pro:streamGenerateContent?alt=sse",
        {
          method: "POST",
          body: JSON.stringify({
            contents: [
              {
                role: "model",
                parts: [
                  { functionCall: { name: "read", args: { path: "image-a.jpg" } } },
                  { functionCall: { name: "read", args: { path: "image-b.jpg" } } },
                ],
              },
              {
                role: "user",
                parts: [
                  { functionResponse: { name: "read", response: { output: "attached" } } },
                  { functionResponse: { name: "read", response: { output: "attached" } } },
                ],
              },
              {
                role: "user",
                parts: [
                  { text: "Attached media from tool result:" },
                  { inlineData: { mimeType: "image/jpeg", data: "AA==" } },
                  { inlineData: { mimeType: "image/jpeg", data: "AQ==" } },
                ],
              },
            ],
          }),
        },
      );

      expect(await response.text()).toContain("continued after images");
      expect(modelCalls).toBe(2);
    } finally {
      loader?.dispose?.();
      vi.unstubAllGlobals();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("V2 request pipeline disk OAuth promotion", () => {
  beforeEach(() => {
    vi.mocked(storageModule.loadAccounts).mockReset();
    vi.mocked(storageModule.saveAccountsReplace).mockReset();
    vi.mocked(storageModule.removeAccountFromStorage).mockReset();
  });

  it("routes through the OAuth path when OpenCode reports API-key auth but OAuth accounts exist on disk", async () => {
    // Simulate ~/.config/opencode/antigravity-accounts.json holding a usable OAuth account.
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        {
          email: "test@example.com",
          refreshToken: "fake-refresh-token",
          projectId: "fake-project",
          addedAt: 0,
          lastUsed: 0,
          enabled: true,
        },
      ],
      activeIndex: 0,
    });

    // Mock global fetch:
    //   - version check / model discovery → safe defaults
    //   - oauth2.googleapis.com (token refresh) → invalid_grant so the OAuth
    //     loop exits fast (account removed, no infinite retry)
    //   - anything else → 500 (won't be reached on the happy assertion path)
    const fetchMock = vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com")) {
        return new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "test-stop" }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(JSON.stringify({ models: [] }));
      }
      return new Response("1.2.3");
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const loader = await requireRequestPipeline({
        directory: process.cwd(),
        getAuth: async () => ({ type: "api", key: "secret" }),
      });

      expect(loader).toHaveProperty("fetch");

      // Before the fix: this URL took the API-key-only branch and returned a
      // synthetic 404 with the "API-key path forwarded" guidance (no fetch made).
      // After the fix: disk OAuth is promoted, the OAuth path is taken, and the
      // first thing it does is refresh the access token against oauth2.googleapis.com.
      let responseBody = "";
      try {
        const response = await (loader as { fetch: typeof fetch }).fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.1-pro:generateContent",
          { method: "POST", body: "{}" },
        );
        responseBody = await response.text();
      } catch {
        // OAuth path may throw after the invalid_grant exhausts the only account.
        // That's the expected failure mode for this test setup.
      }

      // Hard proof we took the OAuth path: a token-refresh request was issued.
      const tokenRefreshCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("oauth2.googleapis.com"),
      );
      expect(tokenRefreshCalls.length).toBeGreaterThan(0);

      // Negative assertion: we did NOT short-circuit through the API-key-only
      // synthetic 404. That synthetic message is unique to the api-key path.
      expect(responseBody).not.toContain("API-key path forwarded the request");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps API-key-only behavior when disk has no OAuth accounts", async () => {
    // No accounts on disk — must NOT promote, must short-circuit Antigravity-only
    // models with the synthetic 404 guidance.
    vi.mocked(storageModule.loadAccounts).mockResolvedValue(null);

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(JSON.stringify({ models: [] }));
      }
      return new Response("1.2.3");
    }));

    try {
      const loader = await requireRequestPipeline({
        directory: process.cwd(),
        getAuth: async () => ({ type: "api", key: "secret" }),
      });

      const response = await (loader as { fetch: typeof fetch }).fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/antigravity-claude-sonnet-4-6:generateContent",
        { method: "POST", body: "{}" },
      );
      const body = await response.text();
      expect(response.status).toBe(404);
      expect(body).toContain("API-key path forwarded the request");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses Gemini CLI when Antigravity soft quota is exhausted", async () => {
    const now = Date.now();
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        {
          email: "test@example.com",
          refreshToken: "refresh-token",
          projectId: "project-id",
          managedProjectId: "managed-project-id",
          addedAt: now,
          lastUsed: now,
          enabled: true,
          cachedQuotaUpdatedAt: now,
          cachedQuota: {
            "gemini-pro": {
              remainingFraction: 0,
              modelCount: 1,
            },
          },
        },
      ],
      activeIndex: 0,
    });

    const fetchedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("oauth2.googleapis.com")) {
        return new Response(JSON.stringify({
          access_token: "access-token",
          expires_in: 3600,
          token_type: "Bearer",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("v1internal:generateContent")) {
        return new Response(JSON.stringify({
          response: {
            candidates: [
              {
                content: { parts: [{ text: "ok" }], role: "model" },
                finishReason: "STOP",
                index: 0,
              },
            ],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("1.2.3");
    }));

    try {
      const loader = await requireRequestPipeline({
        directory: process.cwd(),
        getAuth: async () => ({
          type: "oauth",
          refresh: formatRefreshParts({
            refreshToken: "refresh-token",
            projectId: "project-id",
            managedProjectId: "managed-project-id",
          }),
          access: "access-token",
          expires: now + 60_000,
        }),
      });

      const response = await (loader as { fetch: typeof fetch }).fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
        {
          method: "POST",
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
        },
      );

      expect(response.status).toBe(200);
      expect(fetchedUrls, JSON.stringify(fetchedUrls)).toContain(
        "https://cloudcode-pa.googleapis.com/v1internal:generateContent",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks aggregate soft quota against the preferred Gemini CLI pool", async () => {
    const configDir = join(tmpdir(), `opencode-antigravity-cli-quota-${process.pid}-${Date.now()}`);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "antigravity.json"), JSON.stringify({
      cli_first: true,
      max_rate_limit_wait_seconds: 1,
      agy_sdk: {
        enabled: false,
        prefer_for_gemini: false,
        api_key_fallback: false,
        cloud_projects: [],
      },
    }));
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = configDir;
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        {
          email: "test@example.com",
          refreshToken: "refresh-token",
          projectId: "project-id",
          managedProjectId: "managed-project-id",
          addedAt: Date.now(),
          lastUsed: Date.now(),
          enabled: true,
        },
      ],
      activeIndex: 0,
    });
    const selectionSpy = vi.spyOn(AccountManager.prototype, "getCurrentOrNextForFamily").mockReturnValue(null);
    const aggregateSpy = vi.spyOn(AccountManager.prototype, "areAllAccountsOverSoftQuota").mockReturnValue(false);
    const waitSpy = vi.spyOn(AccountManager.prototype, "getMinWaitTimeForFamily").mockReturnValue(2_000);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unexpected", { status: 500 })));

    try {
      const loader = await requireRequestPipeline({
        directory: process.cwd(),
        getAuth: async () => ({
          type: "oauth",
          refresh: formatRefreshParts({
            refreshToken: "refresh-token",
            projectId: "project-id",
            managedProjectId: "managed-project-id",
          }),
          access: "access-token",
          expires: Date.now() + 60_000,
        }),
      });

      await expect(
        (loader as { fetch: typeof fetch }).fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
          { method: "POST", body: "{}" },
        ),
      ).rejects.toThrow("All 1 account(s) rate-limited for gemini");

      expect(aggregateSpy).toHaveBeenCalledWith(
        "gemini",
        90,
        expect.any(Number),
        "gemini-2.5-pro",
        "gemini-cli",
      );
    } finally {
      selectionSpy.mockRestore();
      aggregateSpy.mockRestore();
      waitSpy.mockRestore();
      vi.unstubAllGlobals();
      if (previousConfigDir === undefined) {
        delete process.env.OPENCODE_CONFIG_DIR;
      } else {
        process.env.OPENCODE_CONFIG_DIR = previousConfigDir;
      }
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("does not clear the V2 integration when disk-promoted OAuth hits invalid_grant", async () => {
    // Disk holds an OAuth account while the active V2 integration uses an API key.
    // Revoking the disk-owned token must not clear that active connection.
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        {
          email: "test@example.com",
          refreshToken: "fake-refresh-token",
          projectId: "fake-project",
          addedAt: 0,
          lastUsed: 0,
          enabled: true,
        },
      ],
      activeIndex: 0,
    });

    const fetchMock = vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      // Force token refresh to fail with invalid_grant so the cleanup path runs.
      if (url.includes("oauth2.googleapis.com")) {
        return new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "test-stop" }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(JSON.stringify({ models: [] }));
      }
      return new Response("1.2.3");
    });
    vi.stubGlobal("fetch", fetchMock);

    const onRefreshTokenRevoked = vi.fn(async () => undefined);

    try {
      const loader = await requireRequestPipeline({
        directory: process.cwd(),
        getAuth: async () => ({ type: "api", key: "secret" }),
        onRefreshTokenRevoked,
      });

      // Drive the OAuth fetch handler through the invalid_grant cleanup path.
      // It will throw "All Antigravity accounts have invalid refresh tokens...".
      try {
        await (loader as { fetch: typeof fetch }).fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.1-pro:generateContent",
          { method: "POST", body: "{}" },
        );
      } catch {
        // Expected.
      }

      // First, prove the invalid_grant cleanup path was actually exercised — the
      // OAuth fetch handler must have attempted a token refresh against Google.
      const tokenRefreshCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("oauth2.googleapis.com"),
      );
      expect(tokenRefreshCalls.length).toBeGreaterThan(0);

      expect(onRefreshTokenRevoked).not.toHaveBeenCalled();
      expect(storageModule.removeAccountFromStorage).toHaveBeenCalledWith("fake-refresh-token");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ---------------------------------------------------------------------------
// 404-fallback block: when the Antigravity backend returns NOT_FOUND for a
// model that the public Gemini API can serve, the plugin must route to the
// api-key path (agy-sdk) instead of returning the raw 404 to the caller.
// ---------------------------------------------------------------------------

describe("V2 request pipeline 404→agy-sdk fallback", () => {
  // Isolated XDG_CONFIG_HOME so the real user config file is never loaded.
  // Without a config file, schema defaults apply: agy_sdk.enabled=true,
  // agy_sdk.api_key_fallback=true.
  let tmpConfigHome: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    // Create a fresh, empty temp dir for each test.
    tmpConfigHome = join(tmpdir(), `opencode-antigravity-test-${process.pid}-${Date.now()}`);
    mkdirSync(tmpConfigHome, { recursive: true });

    // Save env vars we may touch.
    savedEnv.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
    savedEnv.OPENCODE_ANTIGRAVITY_API_KEYS = process.env.OPENCODE_ANTIGRAVITY_API_KEYS;
    savedEnv.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
    savedEnv.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;

    // Point XDG_CONFIG_HOME at the empty temp dir so no real config is read.
    process.env.XDG_CONFIG_HOME = tmpConfigHome;

    // Reset the storage mock state.
    vi.mocked(storageModule.loadAccounts).mockReset();
    vi.mocked(storageModule.saveAccounts).mockReset();
  });

  afterEach(() => {
    // Restore saved env vars (undefined means delete).
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    vi.unstubAllGlobals();
  });

  /**
   * Build a valid OAuth auth string that makes ensureProjectContext() return
   * immediately (no network call) by embedding a managedProjectId.
   */
  function buildOAuthGetAuth() {
    const refresh = formatRefreshParts({
      refreshToken: "r",
      projectId: "p",
      managedProjectId: "managed-proj",
    });
    const auth = {
      type: "oauth" as const,
      refresh,
      access: "valid-access-token",
      expires: Date.now() + 3_600_000,
    };
    return async () => auth;
  }

  /**
   * Build a fetch mock that:
   * - Returns 404 for ALL Antigravity backend endpoints.
   * - Returns 200 with SSE body for `generativelanguage.googleapis.com` calls
   *   that carry an `x-goog-api-key` header (the agy-sdk fallback path).
   * - Returns `{models:[]}` for model-list GETs to generativelanguage.googleapis.com.
   * - Returns a token JSON for oauth2.googleapis.com (safety; may not be hit).
   * - Returns a benign 200 for anything else.
   */
  function buildFetchMock({
    hasFallbackKey,
    backendStatus = 404,
    backendMessage,
  }: {
    hasFallbackKey: boolean;
    backendStatus?: number;
    backendMessage?: string;
  }) {
    const SSE_BODY =
      'data: {"candidates":[{"content":{"parts":[{"text":"hi"}],"role":"model"},"finishReason":"STOP","index":0}]}\n\n';

    return vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as Request).url;

      // Antigravity backend endpoints → return the configured status (default 404).
      if (
        url.includes("cloudcode-pa.googleapis.com") ||
        url.includes("daily-cloudcode-pa") ||
        url.includes("autopush-cloudcode-pa")
      ) {
        const backendBody = backendStatus === 403
          ? { error: { code: 403, message: backendMessage ?? "Permission denied.", status: "PERMISSION_DENIED" } }
          : { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } };
        return new Response(JSON.stringify(backendBody), {
          status: backendStatus,
          headers: { "content-type": "application/json" },
        });
      }

      // Gemini public API.
      if (url.includes("generativelanguage.googleapis.com")) {
        // Model-list GET (no :streamGenerateContent / :generateContent action).
        if (url.includes("/models") && !url.includes(":")) {
          return new Response(JSON.stringify({ models: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        // Check for the api-key header — this is what the agy-sdk path injects.
        let hasApiKey = false;
        const headersArg = init?.headers ?? (input instanceof Request ? input.headers : undefined);
        if (headersArg) {
          if (headersArg instanceof Headers) {
            hasApiKey = headersArg.has("x-goog-api-key");
          } else if (typeof headersArg === "object") {
            hasApiKey = "x-goog-api-key" in (headersArg as Record<string, string>);
          }
        }

        if (hasApiKey && hasFallbackKey) {
          // This is the agy-sdk fallback call — return 200.
          return new Response(SSE_BODY, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }

        // Fallback key not configured or not an api-key call — 200 generic.
        return new Response(JSON.stringify({ models: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // Token refresh endpoint (safety net; may not be reached since access token is pre-supplied).
      if (url.includes("oauth2.googleapis.com")) {
        return new Response(
          JSON.stringify({ access_token: "valid-access-token", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Version check / anything else → benign 200.
      return new Response("1.2.3");
    });
  }

  it("falls back to agy-sdk when Antigravity backend returns 404 for a routable Gemini model", async () => {
    // Provide a fallback key so getAgySdkCredentials() returns a credential.
    process.env.OPENCODE_ANTIGRAVITY_API_KEYS = "test-fallback-key";

    // Disk holds one usable OAuth account.
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        {
          email: "t@example.com",
          refreshToken: "r",
          projectId: "p",
          addedAt: 0,
          lastUsed: 0,
          enabled: true,
        },
      ],
      activeIndex: 0,
    });

    const fetchMock = buildFetchMock({ hasFallbackKey: true });
    vi.stubGlobal("fetch", fetchMock);

    const getAuth = buildOAuthGetAuth();
    const loader = await requireRequestPipeline({
      directory: process.cwd(),
      getAuth,
    });

    // antigravity-gemini-3.5-flash is routable (strips to gemini-3.5-flash which is
    // a public API model), so isAgySdkSupportedRequest returns true.
    const requestUrl =
      "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.5-flash:streamGenerateContent?alt=sse";

    const res = await (loader as { fetch: typeof fetch }).fetch(requestUrl, {
      method: "POST",
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });

    // The fallback must succeed and return 200.
    expect(res.status).toBe(200);

    // Verify that a request to generativelanguage.googleapis.com with an
    // x-goog-api-key header was made (that's the agy-sdk fallback path).
    const apiKeyFallbackCalls = fetchMock.mock.calls.filter(([inputArg, initArg]) => {
      const u = typeof inputArg === "string" ? inputArg : (inputArg as Request).url;
      if (!u.includes("generativelanguage.googleapis.com")) return false;
      const hdrs = (initArg as RequestInit | undefined)?.headers;
      if (!hdrs) return false;
      if (hdrs instanceof Headers) return hdrs.has("x-goog-api-key");
      return "x-goog-api-key" in (hdrs as Record<string, string>);
    });
    expect(apiKeyFallbackCalls.length).toBeGreaterThan(0);
  });

  it("returns the 404 Response without throwing when no api-key fallback is configured", async () => {
    // Ensure NO credentials are available so tryAgySdkFallbackForRequest returns null.
    delete process.env.OPENCODE_ANTIGRAVITY_API_KEYS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    // Disk holds one usable OAuth account.
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        {
          email: "t@example.com",
          refreshToken: "r",
          projectId: "p",
          addedAt: 0,
          lastUsed: 0,
          enabled: true,
        },
      ],
      activeIndex: 0,
    });

    const fetchMock = buildFetchMock({ hasFallbackKey: false });
    vi.stubGlobal("fetch", fetchMock);

    const getAuth = buildOAuthGetAuth();
    const loader = await requireRequestPipeline({
      directory: process.cwd(),
      getAuth,
    });

    const requestUrl =
      "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.5-flash:streamGenerateContent?alt=sse";

    // Must RESOLVE (not throw) — status 404 because no api-key fallback is available.
    const res = await (loader as { fetch: typeof fetch }).fetch(requestUrl, {
      method: "POST",
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });

    expect(res.status).toBe(404);
  });

  it("does NOT fall back to agy-sdk on a generic 403 from the Antigravity backend (stays on Antigravity)", async () => {
    // A generic 403 is a permission/credential signal (expired token, IP/ACL/
    // verification denial), NOT "model unavailable". Even with a fallback key
    // configured, the plugin must surface the 403 rather than silently routing
    // to the api-key path — doing so would mask a real account-access problem
    // and shift the user onto their API key unknowingly. Only 404 NOT_FOUND and
    // the specific "permission denied on resource project" 403 (see the test
    // below) trigger the agy-sdk fallback.
    process.env.OPENCODE_ANTIGRAVITY_API_KEYS = "test-fallback-key";

    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        { email: "t@example.com", refreshToken: "r", projectId: "p", addedAt: 0, lastUsed: 0, enabled: true },
      ],
      activeIndex: 0,
    });

    const fetchMock = buildFetchMock({ hasFallbackKey: true, backendStatus: 403 });
    vi.stubGlobal("fetch", fetchMock);

    const getAuth = buildOAuthGetAuth();
    const loader = await requireRequestPipeline({
      directory: process.cwd(),
      getAuth,
    });

    const requestUrl =
      "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.5-flash:streamGenerateContent?alt=sse";

    const res = await (loader as { fetch: typeof fetch }).fetch(requestUrl, {
      method: "POST",
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });

    // The backend 403 must be surfaced — NOT replaced by the fallback's 200.
    expect(res.status).toBe(403);

    // And the agy-sdk fallback must NOT have been invoked (no x-goog-api-key request).
    const apiKeyFallbackCalls = fetchMock.mock.calls.filter(([inputArg, initArg]) => {
      const u = typeof inputArg === "string" ? inputArg : (inputArg as Request).url;
      if (!u.includes("generativelanguage.googleapis.com")) return false;
      const hdrs = (initArg as RequestInit | undefined)?.headers;
      if (!hdrs) return false;
      if (hdrs instanceof Headers) return hdrs.has("x-goog-api-key");
      return "x-goog-api-key" in (hdrs as Record<string, string>);
    });
    expect(apiKeyFallbackCalls.length).toBe(0);
  });

  it("falls back to agy-sdk on a 403 'permission denied on resource project' from the Antigravity backend", async () => {
    // Some 403s are a project-scoped entitlement gate on the resolved backend
    // model id (e.g. a staged Google rollout of a new variant like the Gemini
    // 3.5 Flash "agent"/high-tier backend) rather than a credential problem.
    // Retrying other Antigravity endpoints can't help, but the public Gemini
    // API can still serve the model — so this specific 403 should fall back
    // just like a 404 does.
    process.env.OPENCODE_ANTIGRAVITY_API_KEYS = "test-fallback-key";

    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        { email: "t@example.com", refreshToken: "r", projectId: "p", addedAt: 0, lastUsed: 0, enabled: true },
      ],
      activeIndex: 0,
    });

    const fetchMock = buildFetchMock({
      hasFallbackKey: true,
      backendStatus: 403,
      backendMessage: "Permission denied on resource project ata-watch-481914-b3.",
    });
    vi.stubGlobal("fetch", fetchMock);

    const getAuth = buildOAuthGetAuth();
    const loader = await requireRequestPipeline({
      directory: process.cwd(),
      getAuth,
    });

    const requestUrl =
      "https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.5-flash:streamGenerateContent?alt=sse";

    const res = await (loader as { fetch: typeof fetch }).fetch(requestUrl, {
      method: "POST",
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });

    // The fallback must succeed and return 200, not the raw 403.
    expect(res.status).toBe(200);

    // Verify the agy-sdk fallback path (x-goog-api-key header) was used.
    const apiKeyFallbackCalls = fetchMock.mock.calls.filter(([inputArg, initArg]) => {
      const u = typeof inputArg === "string" ? inputArg : (inputArg as Request).url;
      if (!u.includes("generativelanguage.googleapis.com")) return false;
      const hdrs = (initArg as RequestInit | undefined)?.headers;
      if (!hdrs) return false;
      if (hdrs instanceof Headers) return hdrs.has("x-goog-api-key");
      return "x-goog-api-key" in (hdrs as Record<string, string>);
    });
    expect(apiKeyFallbackCalls.length).toBeGreaterThan(0);
  });
});

describe("V2 request pipeline capacity-exhaustion fallback", () => {
  let tmpConfigHome: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpConfigHome = join(tmpdir(), `opencode-antigravity-cap-${process.pid}-${Date.now()}`);
    mkdirSync(tmpConfigHome, { recursive: true });
    savedEnv.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
    savedEnv.OPENCODE_ANTIGRAVITY_API_KEYS = process.env.OPENCODE_ANTIGRAVITY_API_KEYS;
    savedEnv.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
    savedEnv.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
    process.env.XDG_CONFIG_HOME = tmpConfigHome;
    // No API keys → no agy-sdk fallback path, isolating the header-style fallback.
    delete process.env.OPENCODE_ANTIGRAVITY_API_KEYS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    vi.mocked(storageModule.loadAccounts).mockReset();
    // Reset module-level singletons so a prior test's api-key cooldown or per-account
    // rate-limit state can't leak into this one (they persist across the module).
    resetAgySdkCredentialStateForTests();
    loopEscapeTestHooks.resetAllInternalState();
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const headerValue = (
    input: RequestInfo,
    init: RequestInit | undefined,
    name: string,
  ): string | null => {
    const fromInit = init?.headers;
    const sources = [fromInit, input instanceof Request ? input.headers : undefined];
    for (const h of sources) {
      if (!h) continue;
      if (h instanceof Headers) {
        const v = h.get(name);
        if (v) return v;
      } else if (Array.isArray(h)) {
        const found = h.find(([k]) => k.toLowerCase() === name.toLowerCase());
        if (found) return found[1];
      } else if (typeof h === "object") {
        const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
        if (key) return (h as Record<string, string>)[key] ?? null;
      }
    }
    return null;
  };

  it("capacity-exhausted on antigravity retries gemini-cli quota on the SAME account before rotating", async () => {
    const now = Date.now();
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        {
          email: "solo@example.com",
          refreshToken: "refresh-token",
          projectId: "project-id",
          managedProjectId: "managed-project-id",
          addedAt: now,
          lastUsed: now,
          enabled: true,
        },
      ],
      activeIndex: 0,
    });

    let antigravityContentCalls = 0;
    let geminiCliContentCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as Request).url;

      if (url.includes("oauth2.googleapis.com")) {
        return new Response(
          JSON.stringify({ access_token: "access-token", expires_in: 3600, token_type: "Bearer" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Antigravity backend (all endpoints contain "cloudcode-pa"). gemini-cli also
      // uses the PROD host, so distinguish the pools by User-Agent.
      if (url.includes("cloudcode-pa")) {
        const ua = headerValue(input, init, "user-agent") ?? "";
        const isGeminiCli = ua.includes("nodejs-client");
        if (isGeminiCli) {
          geminiCliContentCalls++;
          return new Response(
            JSON.stringify({
              response: {
                candidates: [
                  { content: { parts: [{ text: "ok" }], role: "model" }, finishReason: "STOP", index: 0 },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // Antigravity pool: always capacity-exhausted (503 → MODEL_CAPACITY_EXHAUSTED).
        antigravityContentCalls++;
        return new Response(
          JSON.stringify({ error: { code: 503, message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(JSON.stringify({ models: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("1.2.3");
    });
    vi.stubGlobal("fetch", fetchMock);

    const loader = await requireRequestPipeline({
      directory: process.cwd(),
      getAuth: async () => ({
        type: "oauth" as const,
        refresh: formatRefreshParts({
          refreshToken: "refresh-token",
          projectId: "project-id",
          managedProjectId: "managed-project-id",
        }),
        access: "access-token",
        expires: now + 3_600_000,
      }),
    });

    // Fake timers so the capacity exponential backoffs (1s→2s→4s per endpoint)
    // don't make the test take ~20s of real time.
    vi.useFakeTimers();
    const fetchPromise = (loader as { fetch: typeof fetch }).fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
      { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }) },
    );
    let settled = false;
    fetchPromise.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 80 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    const response = await fetchPromise;
    vi.useRealTimers();

    // The request must ultimately SUCCEED via the gemini-cli quota on the same account,
    // proving the capacity path fell back to the alternate quota pool before rotating.
    expect(response.status, `antigravity=${antigravityContentCalls} geminiCli=${geminiCliContentCalls}`).toBe(200);
    expect(antigravityContentCalls).toBeGreaterThan(0); // antigravity was tried and capacity-exhausted
    expect(geminiCliContentCalls).toBeGreaterThan(0); // then gemini-cli was tried on the SAME account
  }, 20_000);

  // Regression for the round-2/round-3 HIGH: tryAgySdkFallbackForRequest can return
  // its last RETRYABLE failure (429 and, after round-3, transient 5xx like 500). The
  // capacity-escape must NOT treat that as terminal — it should keep rotating so a
  // healthy second account gets tried.
  async function runCapacitySdkRetryableRotation(sdkStatus: number, sdkReason: string) {
    process.env.OPENCODE_ANTIGRAVITY_API_KEYS = "test-sdk-key";
    const now = Date.now();
    vi.mocked(storageModule.loadAccounts).mockResolvedValue({
      version: 4,
      accounts: [
        { email: "a@example.com", refreshToken: "refresh-A", projectId: "proj", managedProjectId: "managed", addedAt: now, lastUsed: now, enabled: true },
        { email: "b@example.com", refreshToken: "refresh-B", projectId: "proj", managedProjectId: "managed", addedAt: now, lastUsed: now, enabled: true },
      ],
      activeIndex: 0,
    });

    let sdkApiKeyCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("oauth2.googleapis.com")) {
        return new Response(
          JSON.stringify({ access_token: "access-token", expires_in: 3600, token_type: "Bearer" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // OAuth content path (both quota pools) → always capacity-exhausted (503).
      if (url.includes("cloudcode-pa")) {
        return new Response(
          JSON.stringify({ error: { code: 503, message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        // agy-sdk fallback (api-key path) → the retryable failure under test.
        if (headerValue(input, init, "x-goog-api-key")) {
          sdkApiKeyCalls++;
          return new Response(
            JSON.stringify({ error: { code: sdkStatus, message: sdkReason, status: "ERROR" } }),
            { status: sdkStatus, headers: { "content-type": "application/json" } },
          );
        }
        // Model-list GET.
        return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("1.2.3");
    });
    vi.stubGlobal("fetch", fetchMock);

    // Observe which account indices the router actually selects, without replacing
    // the real selection logic.
    const selectedIndices: number[] = [];
    const originalSelect = AccountManager.prototype.getCurrentOrNextForFamily;
    const selectSpy = vi
      .spyOn(AccountManager.prototype, "getCurrentOrNextForFamily")
      .mockImplementation(function (this: AccountManager, ...selectArgs: unknown[]) {
        const acct = (originalSelect as (...a: unknown[]) => { index: number } | null).apply(this, selectArgs);
        if (acct) selectedIndices.push(acct.index);
        return acct as ReturnType<typeof originalSelect>;
      });

    try {
      const loader = await requireRequestPipeline({
        directory: process.cwd(),
        getAuth: async () => ({
          type: "oauth" as const,
          refresh: formatRefreshParts({ refreshToken: "refresh-A", projectId: "proj", managedProjectId: "managed" }),
          access: "access-token",
          expires: now + 3_600_000,
        }),
      });

      vi.useFakeTimers();
      const fetchPromise = (loader as { fetch: typeof fetch }).fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
        { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }) },
      );
      let settled = false;
      fetchPromise.then(() => { settled = true; }, () => { settled = true; });
      for (let i = 0; i < 200 && !settled; i++) {
        await vi.advanceTimersByTimeAsync(10_000);
      }
      await fetchPromise;
      vi.useRealTimers();

      // The SDK fallback was attempted (proving we reached the capacity SDK step)...
      expect(sdkApiKeyCalls).toBeGreaterThan(0);
      // ...and because the SDK status was retryable, the router rotated to the SECOND
      // account instead of returning the SDK failure. Both accounts must be selected.
      expect(selectedIndices, `selected=${JSON.stringify(selectedIndices)}`).toContain(0);
      expect(selectedIndices, `selected=${JSON.stringify(selectedIndices)}`).toContain(1);
    } finally {
      selectSpy.mockRestore();
      vi.useRealTimers();
    }
  }

  it("capacity-exhausted both pools + RETRYABLE SDK 429 rotates to the healthy second account", async () => {
    await runCapacitySdkRetryableRotation(429, "Resource has been exhausted");
  }, 20_000);

  it("capacity-exhausted both pools + transient SDK 500 rotates to the healthy second account", async () => {
    await runCapacitySdkRetryableRotation(500, "Internal server error");
  }, 20_000);
});
