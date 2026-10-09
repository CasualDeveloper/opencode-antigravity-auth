import { afterEach, describe, expect, it, vi } from "vitest"

import { authorizeAntigravity, exchangeAntigravity } from "../antigravity/oauth.ts"
import { ensureProjectContext, invalidateProjectContextCache } from "./project.ts"

afterEach(() => {
  invalidateProjectContextCache()
  vi.restoreAllMocks()
})

describe("Antigravity managed project lookup", () => {
  it("uses the Antigravity client and supported platform on sign-in and runtime lookup", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
    vi.spyOn(process, "arch", "get").mockReturnValue("arm64")
    const requests: RequestInit[] = []
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).includes("oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 })
      }
      if (String(url).includes("/userinfo")) return Response.json({})
      if (String(url).endsWith(":loadCodeAssist") && init) {
        requests.push(init)
        return Response.json({ cloudaicompanionProject: { id: "managed" } })
      }
      throw new Error("Unexpected endpoint during project resolution")
    })

    const { url } = await authorizeAntigravity()
    const state = new URL(url).searchParams.get("state")
    if (!state) throw new Error("Missing OAuth state")
    const result = await exchangeAntigravity("code", state)
    expect(result).toMatchObject({ type: "success", projectId: "managed" })
    const context = await ensureProjectContext({
      type: "oauth", access: "access", refresh: "refresh|old-project", expires: Date.now() + 3600000,
    })
    expect(context.effectiveProjectId).toBe("managed")
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(new Headers(request.headers).get("user-agent")).toMatch(/^antigravity\/hub\/\d+\.\d+\.\d+ \(darwin\/arm64; proxy_client=opencode\)$/)
      expect(JSON.parse(String(request.body)).metadata).toMatchObject({
        ideType: "ANTIGRAVITY", platform: "DARWIN_ARM64", pluginType: "GEMINI",
      })
    }
    expect(JSON.parse(String(requests[1]?.body)).metadata.duetProject).toBe("old-project")
  })
})
