/**
 * A classificação de sentimento pede ao modelo que NÃO raciocine.
 *
 * Medido: com `qwen/qwen3.7-flash` escolhido no painel e teto de 256 tokens,
 * os 256 iam para raciocínio e a resposta voltava vazia — "No object
 * generated: the model did not return a response" em 100% das classificações
 * de uma organização. `reasoning: { enabled: false }` no corpo resolve.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchSemRaciocinio } from "@/lib/ai/gateway-binding";

afterEach(() => vi.unstubAllGlobals());

describe("fetchSemRaciocinio", () => {
  it("acrescenta reasoning desligado e preserva o resto do corpo", async () => {
    const real = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", real);
    await fetchSemRaciocinio("https://openrouter.ai/api/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "qwen/qwen3.7-flash", max_output_tokens: 256 }),
    });
    const [, init] = real.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      model: "qwen/qwen3.7-flash",
      max_output_tokens: 256,
      reasoning: { enabled: false },
    });
    expect(init.method).toBe("POST");
  });

  it("corpo que não é JSON passa intocado", async () => {
    const real = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", real);
    await fetchSemRaciocinio("https://x", { method: "POST", body: "nao-json" });
    const [, init] = real.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBe("nao-json");
  });
});

describe("o worker de sentimento pede a opção", () => {
  it("resolverModeloDoPonto do sentimento leva semRaciocinio: true", () => {
    const src = readFileSync(join(process.cwd(), "workers/ai-sentiment-worker.ts"), "utf8");
    const i = src.indexOf('"sentiment_classify",');
    expect(i).toBeGreaterThan(-1);
    expect(src.slice(i, i + 200)).toMatch(/semRaciocinio:\s*true/);
  });
});
