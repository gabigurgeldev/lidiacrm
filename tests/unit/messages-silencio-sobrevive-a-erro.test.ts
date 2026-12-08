/**
 * O silêncio da IA depois de uma resposta humana sobrevive a erro no UPDATE da
 * conversa.
 *
 * O envio gravava `bot_silenced_until` junto com as colunas de prévia num só
 * UPDATE, e o erro desse UPDATE era descartado. Quando ele falhava (RLS do
 * papel, conexão), a mensagem saía, o silêncio não era gravado, e o agente
 * respondia por cima da atendente na mensagem seguinte do cliente.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import type { HandlerCtx } from "@/lib/api/handlers/types";
import type { SendMessageInput } from "@/lib/schemas";

const ORG = "11111111-1111-4111-8111-111111111111";
const CONV = "22222222-2222-4222-8222-222222222222";
const CONTACT = "33333333-3333-4333-8333-333333333333";
const SESSION = "44444444-4444-4444-8444-444444444444";
const USER = "55555555-5555-4555-8555-555555555555";

type Row = Record<string, unknown>;

const peloAdmin = vi.hoisted(() => ({ patches: [] as Array<{ patch: Row; filtros: Array<[string, unknown]> }> }));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    storage: { from: () => ({ createSignedUrl: vi.fn() }) },
    from: (tabela: string) => {
      if (tabela !== "conversations") throw new Error(`admin: tabela inesperada ${tabela}`);
      return {
        update: (patch: Row) => {
          const registro = { patch, filtros: [] as Array<[string, unknown]> };
          peloAdmin.patches.push(registro);
          const cadeia: Record<string, unknown> = {
            eq: (c: string, v: unknown) => (registro.filtros.push([c, v]), cadeia),
            then: (r: (v: { error: null }) => unknown) => Promise.resolve({ error: null }).then(r),
          };
          return cadeia;
        },
      };
    },
  }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));

function makeSupabase(erroNoUpdate: boolean) {
  const client = {
    from(table: string) {
      if (table === "conversations") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: CONV,
                  organization_id: ORG,
                  contact_id: CONTACT,
                  channel_session_id: SESSION,
                  is_group: false,
                  group_chat_id: null,
                  bot_silenced_until: null,
                  contacts: { phone_number: "+5531999998888", wa_identity: null, is_blocked: false },
                  channel_sessions: { provider: "waha", waha_session_name: "default", status: "WORKING" },
                },
                error: null,
              }),
            }),
          }),
          update: () => ({
            eq: async () => ({ error: erroNoUpdate ? { message: "permission denied" } : null }),
          }),
        };
      }
      if (table === "messages") {
        return {
          insert: (row: Row) => {
            const nova = { id: "msg-1", external_id: null, ack: null, error_code: null, error_message: null, ...row };
            return { select: () => ({ single: async () => ({ data: nova, error: null }) }) };
          },
          update: (patch: Row) => ({
            eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: { id: "msg-1", ...patch }, error: null }) }) }),
          }),
        };
      }
      if (table === "contacts") {
        const cadeia: Record<string, unknown> = {
          eq: () => cadeia,
          then: (r: (v: { error: null }) => unknown) => Promise.resolve({ error: null }).then(r),
        };
        return { update: () => cadeia };
      }
      throw new Error(`fake_supabase: tabela inesperada '${table}'`);
    },
    rpc: async () => ({ error: null }),
  };
  return client as unknown as SupabaseClient;
}

const input = { conversation_id: CONV, type: "text", body: "oi" } as SendMessageInput;

function wahaConfigured() {
  vi.stubEnv("WAHA_API_BASE_URL", "http://localhost:3030");
  vi.stubEnv("WAHA_API_KEY", "hash123");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: { id: "BARE1" } }), { status: 200 })));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  peloAdmin.patches = [];
});

const ctx: HandlerCtx = { organization_id: ORG, actor: { type: "user", id: USER }, requestId: "req-1" };

describe("silêncio da IA quando o UPDATE da conversa falha", () => {
  it("grava o silêncio pelo admin, escopado pela conversa e pela organização", async () => {
    wahaConfigured();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await sendMessageHandler(makeSupabase(true), ctx, input);

    expect(peloAdmin.patches).toHaveLength(1);
    const [{ patch, filtros }] = peloAdmin.patches as [{ patch: Row; filtros: Array<[string, unknown]> }];
    expect(Object.keys(patch)).toEqual(["bot_silenced_until"]);
    expect(filtros).toEqual([
      ["id", CONV],
      ["organization_id", ORG],
    ]);
  });

  it("CONTROLE: UPDATE que dá certo não aciona o admin", async () => {
    wahaConfigured();
    await sendMessageHandler(makeSupabase(false), ctx, input);
    expect(peloAdmin.patches).toEqual([]);
  });
});
