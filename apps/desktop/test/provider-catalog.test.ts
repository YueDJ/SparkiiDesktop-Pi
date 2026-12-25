import { describe, it, expect } from "vitest";
import type { PiProviderInfo } from "@sparkii/agent-host";
import { buildProviderList, findReservedProviderConflict, isReservedProviderId, normalizeCustomProvider, PLATFORM_PROVIDER_ID } from "../electron/main/provider-catalog.js";

describe("provider catalog", () => {
  it("merges builtin whitelist with custom providers and excludes non-whitelisted builtins", () => {
    const runtimeProviders: PiProviderInfo[] = [
      { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKeyAuth: true, oauthAuth: false },
      { id: "google", name: "Google", baseUrl: "https://generativelanguage.googleapis.com", apiKeyAuth: true, oauthAuth: true },
    ];
    const result = buildProviderList(runtimeProviders, [
      { id: "ollama", name: "本地 Ollama", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions" },
    ]);

    const ids = result.map((p) => p.id);
    expect(ids).toContain("deepseek");
    expect(ids).toContain("ollama");
    expect(ids).not.toContain("google");

    const deepseek = result.find((p) => p.id === "deepseek");
    expect(deepseek?.kind).toBe("builtin");
    expect(deepseek?.baseUrl).toBe("https://api.deepseek.com");
    expect(deepseek?.apiKeyAuth).toBe(true);

    const ollama = result.find((p) => p.id === "ollama");
    expect(ollama?.kind).toBe("custom");
    expect(ollama?.api).toBe("openai-completions");
    expect(ollama?.baseUrl).toBe("http://127.0.0.1:11434/v1");
  });

  it("reserves the platform provider id and knowledge credential ids", () => {
    expect(PLATFORM_PROVIDER_ID).toBe("sparkii-gateway");
    expect(isReservedProviderId("sparkii-gateway")).toBe(true);
    expect(isReservedProviderId("sparkiirag")).toBe(true);
    expect(findReservedProviderConflict([{ id: "ollama" }, { id: "sparkii-gateway" }])).toBe("sparkii-gateway");
    expect(findReservedProviderConflict([{ id: "ollama" }])).toBeNull();
  });

  it("normalizes only the legacy Kimi Coding endpoint", () => {
    expect(normalizeCustomProvider({
      id: "kimi-coding",
      name: "Kimi Coding",
      baseUrl: "https://api.kimi.com/coding",
      api: "openai-completions",
    }).baseUrl).toBe("https://api.kimi.com/coding/v1");
    expect(normalizeCustomProvider({
      id: "kimi-coding",
      name: "Kimi Coding",
      baseUrl: "https://api.kimi.com/coding/",
      api: "openai-completions",
    }).baseUrl).toBe("https://api.kimi.com/coding/v1");
    expect(normalizeCustomProvider({
      id: "other",
      name: "Other",
      baseUrl: "https://api.kimi.com/coding",
      api: "openai-completions",
    }).baseUrl).toBe("https://api.kimi.com/coding");
  });
});
