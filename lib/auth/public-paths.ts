/**
 * Paths that bypass auth check in middleware.
 * Match precedence: array order. First match wins.
 */
export const PUBLIC_PATHS: RegExp[] = [
  /^\/$/,
  /^\/login(\/.*)?$/,
  /^\/signup$/,
  /^\/auth\/confirm$/,
  /^\/403$/,
  /^\/admin\/forbidden$/,
  /^\/404$/,
  /^\/500$/,
  /^\/503$/,
  /^\/api\/v1\/health$/,
  /^\/api\/v1\/webhooks\//,
  /^\/api\/v1\/cron\//,
  // Back Office de afiliados → CRM. Sem sessão: a auth é HMAC do corpo com
  // BACKOFFICE_OUTBOUND_SECRET, conferida dentro de cada rota (lib/backoffice/rota.ts).
  /^\/backoffice\//,
  // Contrato de Suporte v1 (agente de suporte → este CRM). Sem sessão: a auth é
  // HMAC de método+caminho+corpo com SUPORTE_V1_SECRET, conferida dentro de cada
  // rota (lib/suporte/rota.ts). Ancorado em /suporte/v1/ — nada mais de carona.
  /^\/suporte\/v1\//,
  // Heartbeat do agente do host (bearer INTERNAL_SECRET/INTERNAL_CRON_SECRET,
  // checado dentro da própria rota) — sem cookie de sessão, igual /cron/.
  /^\/api\/v1\/system\/agent$/,
  // Relógio Hobby (GitHub Actions / cron-job.org). Auth é Bearer na própria
  // rota — sem isto o proxy devolve 401 e o follow-up waiting_reply nunca anda.
  /^\/api\/v1\/system\/relogio\/tick$/,
  // VOLTAS DE CONSENTIMENTO OAuth. O provedor devolve o NAVEGADOR para cá, e
  // essa navegação vem de outro site — o cookie de sessão é `sameSite: "strict"`
  // e, por definição, não viaja nela. Sem estas duas linhas o `proxy` responde
  // 401 antes de a rota existir, e o fluxo NUNCA completa: medido na v1.8.0, em
  // produção, `GET /api/v1/agenda/google/callback` → 401 `unauthenticated`.
  //
  // A identidade não vem da sessão e sim do `state` assinado (HMAC de
  // `INTERNAL_SECRET`), com nonce de uso único; no caso do Google, somado a um
  // cookie de vínculo `SameSite=Lax` (`lib/agenda/google/vinculo.ts`) que prova
  // que o navegador que volta é o que saiu. Mesma natureza de
  // `/api/v1/system/relogio/tick`, logo acima: a auth mora DENTRO da rota.
  //
  // Ancorados com `$` de propósito — `/^\/api\/v1\/agenda\/google\// deixaria
  // qualquer sub-path futuro nascer público de carona.
  /^\/api\/v1\/agenda\/google\/callback$/,
  /^\/api\/v1\/integrations\/nuvemshop\/callback$/,
  // TÚNEL DO SENTRY (`tunnelRoute: "/monitoring"` em `next.config.ts`). O SDK
  // do browser manda o envelope de erro para cá, e a rota que o Next gera só
  // repassa ao Sentry — não lê dado de tenant. Fora daqui o proxy tratava como
  // página: com sessão, um `getUser()` por relatório; sem sessão (erro na tela
  // de login, antes de existir cookie), 307 para `/login` e o erro sumia.
  // Ancorado com `$`: o SDK põe o projeto na query string, não no caminho.
  /^\/monitoring$/,
  /^\/api\/internal\//,
  /^\/api\/mcp(\/.*)?$/,
  /^\/_next\//,
  /^\/favicon\.ico$/,
  // O ícone da aba (`app/icon.tsx`), que o `<head>` de TODA página pede —
  // inclusive o do `/login`, antes de existir sessão. Precisa de entrada
  // própria porque o matcher do `proxy.ts:128` só dispensa caminho COM
  // extensão: `/favicon.ico` passa por ele, `/icon` não. Medido em produção
  // antes desta linha: `GET /icon` → 307 para `/login?next=%2Ficon`, enquanto
  // `/icon.png` (inexistente) devolvia 404 — a diferença é só a extensão.
  /^\/icon$/,
  /^\/manifest\.webmanifest$/,
  // Modelos dos e-mails do login, baixados pelo contêiner do Auth (GoTrue) —
  // que não tem sessão. Só a casca com a marca da instalação e as variáveis do
  // GoTrue cruas (`app/email/modelos/[tipo]/route.ts`). Tipos ancorados.
  /^\/email\/modelos\/(confirmation|recovery|invite|magic_link|email_change|reauthentication)$/,
  /^\/team\/accept-invite\/.+$/,
  /^\/account-suspended$/,
  // Documentos legais. O checkbox obrigatório do `/signup` (e o do assistente
  // `/onboarding/welcome`, que sobra para o dono da instalação) linka os
  // dois, e o aceite acontece antes de a pessoa ter qualquer coisa no sistema —
  // exigir sessão para LER o que se está aceitando inverte a ordem. Âncorado nos
  // dois nomes de propósito: `/^\/legal/` deixaria qualquer sub-path futuro
  // nascer público de carona.
  /^\/legal\/(terms|privacy)$/,
  // PAREAMENTO POR LINK. Quem abre e o dono do numero, do lado de fora da
  // organizacao: nao ha sessao a exigir, e exigi-la e o defeito que este bloco
  // conserta -- medido em producao, `/pair/<token>` respondia 307 para o login
  // e `/api/v1/pair/<token>/status` respondia 401. A pagina "publica" nao era
  // publica para ninguem, e nenhum teste unitario pegaria isso: o proxy nao
  // roda neles.
  //
  // A auth mora DENTRO das rotas, como em `/api/v1/system/relogio/tick`: o
  // token de 192 bits E a credencial, e `lerLinkDePareamento` recusa o que
  // expirou, foi cancelado ou ja pareou um aparelho -- com a MESMA resposta
  // que da a um token inexistente, para nao virar oraculo.
  //
  // Ancorados com `$` e exigindo pelo menos um caractere no lugar do token:
  // `/^\/pair\//` deixaria qualquer sub-path futuro nascer publico de carona,
  // que e a razao ja escrita nas duas entradas acima.
  /^\/pair\/[^/]+$/,
  /^\/api\/v1\/pair\/[^/]+\/(status|qr)$/,
];

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((re) => re.test(pathname));
}
