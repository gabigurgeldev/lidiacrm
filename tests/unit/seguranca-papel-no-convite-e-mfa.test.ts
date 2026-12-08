/**
 * PAPEL NÃO SE GANHA POR LINK, E MFA NÃO SE TIRA SÓ COM A SENHA.
 *
 * Três defeitos medidos na fonte, que se somavam:
 *
 *  1. `sendOnboardingInvites` (Server Action) só exigia login + organização
 *     ativa. Server Action não passa pelo layout do assistente: um `viewer`
 *     assinava convite com papel `admin` para o próprio e-mail.
 *  2. `acceptInviteAction` gravava o papel do token em QUALQUER linha
 *     existente de `user_organizations` — membro ativo incluído. Com (1), o
 *     `viewer` virava `admin`.
 *  3. `regenerateRecoveryCodes` aceitava sessão `aal1`. O login grava o cookie
 *     antes de pedir o TOTP, então uma senha roubada gerava 10 códigos novos,
 *     e `useRecoveryCode` com um deles apaga todos os fatores.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "22222222-2222-4222-8222-222222222222";
const USER = "11111111-1111-4111-8111-111111111111";

const estado = vi.hoisted(() => ({
  papel: "viewer" as string,
  platformAdmin: false,
  aal: "aal1" as string,
  membro: null as null | { id: string; revoked_at: string | null },
  updates: [] as Array<Record<string, unknown>>,
  inserts: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/auth/server", () => ({
  loadAuthUser: vi.fn(async () => ({
    id: USER,
    email: "pessoa@example.com",
    full_name: "Pessoa",
    is_platform_admin: estado.platformAdmin,
    organizations: [],
  })),
  resolveActiveOrg: vi.fn(async () => ({ orgId: ORG, name: "Org", role: estado.papel })),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined), isServiceRoleConfigured: () => true }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/branding/saida", () => ({ marcaDaSaida: vi.fn(async () => ({ nome: "Marca" })) }));
vi.mock("@/lib/email/templates/invite", () => ({
  buildInviteEmail: () => ({ subject: "s", html: "h", text: "t" }),
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT:${to}`), { digest: `NEXT_REDIRECT;${to}` });
  }),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

function adminStub() {
  let tabela = "";
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.eq = () => chain;
  chain.is = () => chain;
  chain.maybeSingle = async () =>
    tabela === "organizations"
      ? { data: { onboarding_state: {}, onboarded_at: null }, error: null }
      : { data: estado.membro, error: null };
  chain.single = async () => ({ data: { id: "novo" }, error: null });
  chain.update = (v: Record<string, unknown>) => {
    estado.updates.push(v);
    return { eq: () => Promise.resolve({ error: null }), then: (r: (x: { error: null }) => unknown) => r({ error: null }) };
  };
  chain.insert = (v: Record<string, unknown>) => {
    estado.inserts.push(v);
    return { select: () => ({ single: async () => ({ data: { id: "novo" }, error: null }) }), then: (r: (x: { error: null }) => unknown) => r({ error: null }) };
  };
  chain.delete = () => ({ eq: async () => ({ error: null }) });
  return {
    from: (t: string) => {
      tabela = t;
      return chain;
    },
  };
}

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => adminStub()) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: USER, email: "pessoa@example.com" } } }),
      mfa: {
        listFactors: async () => ({ data: { totp: [{ id: "f1", status: "verified" }] } }),
        getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: estado.aal } }),
      },
    },
  })),
}));

beforeEach(() => {
  estado.papel = "viewer";
  estado.platformAdmin = false;
  estado.aal = "aal1";
  estado.membro = null;
  estado.updates = [];
  estado.inserts = [];
  vi.stubEnv("INTERNAL_SECRET", "segredo-de-teste-com-mais-de-16");
});

describe("convite do onboarding exige admin", () => {
  it("viewer recebe forbidden e nenhum convite é assinado", async () => {
    const { sendOnboardingInvites } = await import("@/app/actions/onboarding/sendOnboardingInvites");
    const res = await sendOnboardingInvites({
      invitations: [{ email: "pessoa@example.com", role: "admin" }],
    });
    expect(res).toEqual({ ok: false, error: "forbidden" });
  });

  it("viewer ainda consegue PULAR o passo (não fica preso no assistente)", async () => {
    const { sendOnboardingInvites } = await import("@/app/actions/onboarding/sendOnboardingInvites");
    await expect(sendOnboardingInvites({ invitations: [], skip: true })).rejects.toThrow(
      /NEXT_REDIRECT:\/onboarding/,
    );
  });

  it("admin convida", async () => {
    estado.papel = "admin";
    const { sendOnboardingInvites } = await import("@/app/actions/onboarding/sendOnboardingInvites");
    await expect(
      sendOnboardingInvites({ invitations: [{ email: "outra@example.com", role: "agent" }] }),
    ).rejects.toThrow(/NEXT_REDIRECT:\/onboarding/);
  });
});

describe("aceite não muda o papel de quem já é membro", () => {
  async function tokenCom(role: string, emitidoHaSegundos = 0) {
    const { signInviteToken, INVITE_TTL_SECONDS } = await import("@/lib/auth/invite-token");
    return signInviteToken({
      invite_id: "i1",
      email: "pessoa@example.com",
      organization_id: ORG,
      role,
      exp: Math.floor(Date.now() / 1000) + INVITE_TTL_SECONDS - emitidoHaSegundos,
    });
  }

  it("membro ativo com token de admin: nenhum UPDATE de papel", async () => {
    estado.membro = { id: "m1", revoked_at: null };
    const { acceptInviteAction } = await import("@/app/actions/team/acceptInvite");
    await expect(acceptInviteAction(await tokenCom("admin"))).rejects.toThrow(/NEXT_REDIRECT:\/app\/inbox/);
    expect(estado.updates).toEqual([]);
  });

  it("removido DEPOIS de o convite sair não volta com o link antigo", async () => {
    estado.membro = { id: "m1", revoked_at: new Date().toISOString() };
    const { acceptInviteAction } = await import("@/app/actions/team/acceptInvite");
    const res = await acceptInviteAction(await tokenCom("admin", 3600));
    expect(res).toEqual({ ok: false, error: "invalid_or_expired" });
    expect(estado.updates).toEqual([]);
  });

  it("removido ANTES do convite é reativado com o papel do convite", async () => {
    estado.membro = { id: "m1", revoked_at: new Date(Date.now() - 2 * 86400_000).toISOString() };
    const { acceptInviteAction } = await import("@/app/actions/team/acceptInvite");
    await expect(acceptInviteAction(await tokenCom("agent"))).rejects.toThrow(/NEXT_REDIRECT/);
    expect(estado.updates[0]).toMatchObject({ role: "agent", revoked_at: null });
  });
});

describe("códigos de recuperação exigem sessão aal2", () => {
  it("sessão só com senha (aal1) é recusada sem apagar os códigos atuais", async () => {
    const { regenerateRecoveryCodes } = await import("@/app/actions/settings/regenerateRecoveryCodes");
    const res = await regenerateRecoveryCodes();
    expect(res).toEqual({ ok: false, error: "mfa_required" });
    expect(estado.inserts).toEqual([]);
  });

  it("sessão aal2 gera 10 códigos", async () => {
    estado.aal = "aal2";
    const { regenerateRecoveryCodes } = await import("@/app/actions/settings/regenerateRecoveryCodes");
    const res = await regenerateRecoveryCodes();
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.recovery_codes).toHaveLength(10);
  });
});

describe("segredo de convite", () => {
  it("INVITE_TOKEN_SECRET vazio não vira chave vazia: cai no INTERNAL_SECRET", async () => {
    vi.stubEnv("INVITE_TOKEN_SECRET", "");
    const { signInviteToken, verifyInviteToken } = await import("@/lib/auth/invite-token");
    const payload = { invite_id: "i", email: "a@b.c", organization_id: ORG, role: "agent", exp: 9_999_999_999 };
    const token = signInviteToken(payload);
    const { createHmac } = await import("node:crypto");
    const [body, sig] = token.split(".");
    const comChaveVazia = createHmac("sha256", "").update(body!).digest("base64url");
    expect(sig).not.toBe(comChaveVazia);
    expect(verifyInviteToken(token)).toMatchObject({ role: "agent" });
  });
});
