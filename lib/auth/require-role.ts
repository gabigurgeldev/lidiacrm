/**
 * Helper ÚNICO de autorização por role nas rotas /api/v1 (spec 13 §4 — G2-01).
 *
 * Resolve o role efetivo do usuário na org ativa e nega com 403 padronizado
 * (`fail("forbidden_role", ...)`). Nenhuma rota deve reimplementar a checagem
 * na mão (comparação com ROLE_RANK direto em rota é proibida — anti-padrão
 * "matriz advisória").
 *
 * Fluxo:
 *  1. `loadAuthUser()` — valida o JWT via `supabase.auth.getUser()` (nunca
 *     `getSession()`); 401 se não autenticado.
 *  2. `resolveActiveOrg()` — org ativa de fonte confiável (cookie validado
 *     contra memberships), NUNCA do body; 403 `forbidden_tenant` se ausente.
 *  3. Role efetivo = o da membership que `loadAuthUser()` leu do banco nesta
 *     requisição (`user_organizations`, `revoked_at is null` — o mesmo filtro
 *     de `fn_user_role_in_org`, que as policies RLS usam); falha fechada se a
 *     membership foi revogada, porque ela nem volta da consulta.
 *  4. Rank insuficiente → audit `authz.denied` (fire-and-forget) + 403.
 */
import type { NextResponse } from "next/server";

import { fail, type ApiError } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { loadAuthUser, mfaEmDivida, resolveActiveOrg } from "@/lib/auth/server";
import { ROLE_RANK, type ActiveOrg, type AuthUser, type Role } from "@/lib/auth/types";

export type RoleCheck =
  | { ok: true; user: AuthUser; org: ActiveOrg }
  | { ok: false; response: NextResponse<ApiError> };

interface RequireRoleOpts {
  /** Correlaciona a resposta e o audit com o X-Request-Id da rota. */
  requestId?: string;
  /** resource_type gravado no audit `authz.denied` (ex.: "api_tokens"). */
  resource?: string;
  /** Platform admin (role transversal) bypassa o rank do tenant. */
  allowPlatformAdmin?: boolean;
  /**
   * Override da org onde o role é resolvido (default: org ativa do cookie).
   * Use quando a autorização é sobre a org do RECURSO (ex.: LGPD anonymize —
   * admin na org do CONTATO), resolvida de fonte confiável (query RLS-scoped),
   * NUNCA do body. O role vem de `fn_user_role_in_org(p_org)` nessa org.
   */
  organizationId?: string;
  /**
   * Não barra por assinatura vencida. SÓ para as rotas de cobrança
   * (`/api/v1/billing/*`): sem isto quem está bloqueado não consegue pagar.
   */
  permitirSemAssinatura?: boolean;
}

/**
 * Gate de rota: `const authz = await requireRole("manager", { requestId });`
 * `if (!authz.ok) return authz.response;`
 */
export async function requireRole(min: Role, opts: RequireRoleOpts = {}): Promise<RoleCheck> {
  const { requestId, resource, allowPlatformAdmin = false, organizationId, permitirSemAssinatura = false } = opts;

  const user = await loadAuthUser();
  if (!user) {
    return { ok: false, response: fail("unauthenticated", "Auth required.", 401, { requestId }) };
  }

  let org: ActiveOrg | null;
  if (organizationId) {
    const membership = user.organizations.find((o) => o.organization_id === organizationId);
    org = membership
      ? {
          orgId: membership.organization_id,
          name: membership.organization_name,
          role: membership.role,
        }
      : allowPlatformAdmin && user.is_platform_admin
        ? { orgId: organizationId, name: "—", role: "viewer" }
        : null;
  } else {
    org = await resolveActiveOrg(user);
  }
  if (!org) {
    return {
      ok: false,
      response: fail("forbidden_tenant", "Sem organização ativa.", 403, { requestId }),
    };
  }

  if (allowPlatformAdmin && user.is_platform_admin) {
    return { ok: true, user, org };
  }

  // Role efetivo: o da membership que `loadAuthUser()` acabou de ler do banco
  // NESTA requisição — não um snapshot de cookie.
  //
  // Antes havia aqui um `rpc fn_user_role_in_org(org)`, uma ida a mais ao
  // PostgREST por chamada de API. A função é
  //   select role from user_organizations
  //   where user_id = auth.uid() and organization_id = p_org and revoked_at is null
  // — exatamente o filtro da consulta de memberships do `loadAuthUser`
  // (`user_id`, `revoked_at is null`), feita milissegundos antes. Mesma linha,
  // mesma fonte; a segunda leitura só custava rede numa VPS onde o PostgREST e
  // o GoTrue já saturam (2026-12-07: 3.900 leituras de `user_organizations`
  // em 30 min, em par com cada `GET /auth/v1/user`).
  //
  // Fail-closed continua: membership revogada não volta do `loadAuthUser`,
  // então `org` nem chega aqui (`forbidden_tenant` acima) — ou, com
  // `organizationId`, não é encontrada na lista.
  const effectiveRole: Role | null = org.role ?? null;
  const rank = effectiveRole ? (ROLE_RANK[effectiveRole] ?? 0) : 0;

  // MFA como política de SESSÃO, não só de cadastro.
  //
  // O gate de MFA vivia em `app/app/layout.tsx`, e layout não roda em rota de
  // API: uma sessão `aal1` de admin com TOTP cadastrado chamava direto as 33
  // rotas gateadas por `requireRole("admin")` — criar token de API (plaintext
  // mostrado uma vez), convidar membro, LGPD anonymize, publicar agente,
  // credenciais. Pior, o layout perguntava a coisa errada: `isMfaEnrolled()` é
  // "tem fator", não "provou o fator agora".
  //
  // Fica DEPOIS do rank e ANTES do retorno de sucesso, de propósito: quem não
  // tem papel suficiente continua levando 403 por falta de papel, sem que a
  // resposta revele o estado de MFA de quem nem chegaria lá.
  // O `user` vai junto: os fatores já vieram no `getUser()` do `loadAuthUser`,
  // e sem ele `mfaEmDivida` perguntaria ao GoTrue de novo.
  if (rank >= ROLE_RANK[min] && (await mfaEmDivida(user))) {
    void audit({
      action: "authz.denied",
      actorUserId: user.id,
      organizationId: org.orgId,
      resourceType: resource ?? null,
      requestId,
      metadata: { reason: "mfa_required", effective_role: effectiveRole },
    });
    return {
      ok: false,
      response: fail(
        "mfa_required",
        "Esta sessão precisa da verificação em duas etapas. Entre novamente com o código do aplicativo.",
        403,
        { requestId },
      ),
    };
  }

  if (rank < ROLE_RANK[min]) {
    // Fire-and-forget: falha de audit alerta, não bloqueia o 403.
    void audit({
      action: "authz.denied",
      actorUserId: user.id,
      organizationId: org.orgId,
      resourceType: resource ?? null,
      requestId,
      metadata: { required_role: min, effective_role: effectiveRole },
    });
    return {
      ok: false,
      response: fail("forbidden_role", `Permissão insuficiente. Requer role >= ${min}.`, 403, {
        requestId,
      }),
    };
  }

  // Assinatura: trial vencido ou mensalidade em atraso além da tolerância → 402.
  //
  // Fica DEPOIS do papel e do MFA pelo mesmo motivo do MFA: quem não chegaria
  // lá por papel não aprende nada sobre a cobrança da organização. E fica aqui,
  // e não só no layout, porque layout não roda em rota de API — sem isto a tela
  // bloqueia e o `fetch` direto continua funcionando.
  //
  // Platform admin agindo como tal já saiu mais acima: o painel da plataforma
  // precisa operar em organização bloqueada (isentar, conferir, suporte).
  if (!permitirSemAssinatura) {
    const { acessoDaOrganizacao } = await import("@/lib/billing/servico");
    const acesso = await acessoDaOrganizacao(org.orgId).catch(() => null);
    if (acesso && !acesso.estado.liberado) {
      return {
        ok: false,
        response: fail(
          "payment_required",
          acesso.estado.motivo === "trial_vencido"
            ? "O período de teste terminou. Assine para continuar usando."
            : "A assinatura está com pagamento pendente. Regularize para continuar usando.",
          402,
          { requestId, details: { motivo: acesso.estado.motivo, pagar_em: "/assinatura" } },
        ),
      };
    }
  }

  return { ok: true, user, org: { ...org, role: effectiveRole as Role } };
}
