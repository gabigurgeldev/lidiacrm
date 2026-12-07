import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { dispensaDoGetUser } from "@/lib/auth/proxy-dispensa";

/**
 * TODA ROTA DE `/api/v1/*` SE AUTENTICA SOZINHA — o proxy não é a porta.
 *
 * ─── Por que existe ────────────────────────────────────────────────────────
 *
 * Medido em produção em 2026-12-07: o Kong registrou 7.855 `GET /auth/v1/user`
 * em 30 minutos, 22% de todo o tráfego, numa VPS de 2 vCPU onde o GoTrue é o
 * ponto de saturação conhecido. A causa estava no código: em toda chamada de
 * API o `proxy.ts` chamava `getUser()` e a rota chamava DE NOVO — `cache()` do
 * React não memoriza em Route Handler (`lib/auth/server.ts`).
 *
 * O conserto é o proxy deixar `/api/v1/*` passar sem perguntar ao GoTrue
 * (`lib/auth/proxy-dispensa.ts`). Isso só é seguro se a rota for a última porta
 * DE VERDADE: uma rota que contasse com o 401 do proxy viraria pública no dia
 * em que a dispensa entrou. Este arquivo é a guarda que tem de existir ANTES da
 * dispensa, e que impede a próxima rota de nascer dependendo do proxy.
 *
 * ─── O que ele mede ─────────────────────────────────────────────────────────
 *
 * Para cada handler HTTP exportado (`GET`, `POST`…) de cada `route.ts`, segue
 * pelo AST o que o handler chama — funções do próprio arquivo, e módulos
 * RELATIVOS (`./_shared`) que ele importa — e exige que o caminho alcance um
 * sinal de autenticação: sessão (`loadAuthUser`, `requireRole`, `getUser`…),
 * platform admin, segredo de cron, HMAC/assinatura de webhook, token de link.
 *
 * Ancorado no AST e não em regex no arquivo inteiro de propósito: um arquivo
 * com `GET` autenticado e `POST` esquecido passaria num `grep` com louvor.
 *
 * ─── O que ele NÃO mede ─────────────────────────────────────────────────────
 *
 * Que a checagem está CERTA (que o retorno de `loadAuthUser()` é testado antes
 * de ler dado). Isso é das suítes de cada rota. Aqui a pergunta é a de
 * existência: o handler consulta alguém antes de responder?
 */

const RAIZ = resolve(__dirname, "..", "..");
const DIR_API = join(RAIZ, "app", "api", "v1");

const METODOS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** Chamadas que, sozinhas, provam que o handler pergunta quem é o chamador. */
const CHAMADAS_DE_AUTENTICACAO = new Set([
  // Sessão de usuário (cookie) — valida o JWT no GoTrue.
  "loadAuthUser",
  "requireRole",
  "requireAuth",
  "usuarioDaRequisicao",
  "getUser",
  // Superfície da plataforma.
  "requirePlatformAdmin",
  "exigirPlatformAdmin",
  // Webhooks: HMAC / assinatura / segredo compartilhado.
  "authenticateWahaWebhook",
  "verifyInboundSignature",
  "verifyMetaSignature",
  "verifyHmac",
  "verifyHmacSha256",
  "tokenConfere",
  "timingSafeEqual",
  // OAuth: `state` assinado com nonce de uso único.
  "verifyState",
  // Meta: o desafio de inscrição compara o `hub.verify_token` da sessão.
  "verificationChallenge",
  // Pareamento por link: o token de 192 bits é a credencial.
  "lerLinkDePareamento",
]);

/** Segredos cuja simples leitura é a checagem de cron/agente do host. */
const SEGREDOS_DE_MAQUINA = new Set(["INTERNAL_CRON_SECRET", "INTERNAL_SECRET"]);

/**
 * Handlers que respondem sem perguntar quem é o chamador — cada um com o PORQUÊ
 * escrito. A chave é `MÉTODO caminho`, e não o arquivo: liberar o arquivo
 * inteiro deixaria o `GET` autenticado e um `POST` esquecido passarem juntos.
 * A lista só deve encolher: handler novo que cai aqui é handler que precisa de
 * um helper de autenticação, não de uma linha nova.
 */
const ALLOWLIST: Record<string, string> = {
  "POST app/api/v1/webhooks/channel/[token]/route.ts":
    "Pública por desenho (PUBLIC_PATHS). O `webhook_path_token` do caminho resolve a sessão do canal, " +
    "e `handleInboundWebhook` (lib/channels/inbound.ts) confere a assinatura com o segredo decifrado " +
    "da própria sessão — o detector não segue import de `@/lib`.",
  "POST app/api/v1/admin/platform-admins/route.ts":
    "405 constante (T-04: platform admin só se cria pelo script do host). Não lê nem escreve nada.",
  "PATCH app/api/v1/admin/platform-admins/route.ts":
    "405 constante (T-04: platform admin só se cria pelo script do host). Não lê nem escreve nada.",
  "DELETE app/api/v1/admin/platform-admins/route.ts":
    "405 constante (T-04: platform admin só se cria pelo script do host). Não lê nem escreve nada.",
};

// ─── varredura ────────────────────────────────────────────────────────────

function rotas(dir: string): string[] {
  const saida: string[] = [];
  for (const nome of readdirSync(dir)) {
    const caminho = join(dir, nome);
    if (statSync(caminho).isDirectory()) saida.push(...rotas(caminho));
    else if (nome === "route.ts") saida.push(caminho);
  }
  return saida.sort();
}

const cacheDeArquivos = new Map<string, ts.SourceFile>();
function parse(caminho: string): ts.SourceFile {
  let sf = cacheDeArquivos.get(caminho);
  if (!sf) {
    sf = ts.createSourceFile(caminho, readFileSync(caminho, "utf8"), ts.ScriptTarget.Latest, true);
    cacheDeArquivos.set(caminho, sf);
  }
  return sf;
}

function resolverRelativo(deArquivo: string, especificador: string): string | null {
  const base = resolve(dirname(deArquivo), especificador);
  for (const c of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

function nomeDaChamada(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

/** O nó tem, em qualquer profundidade, um sinal DIRETO de autenticação? */
function temSinalDireto(no: ts.Node): boolean {
  let achou = false;
  const visitar = (n: ts.Node): void => {
    if (achou) return;
    if (ts.isCallExpression(n)) {
      const nome = nomeDaChamada(n.expression);
      if (nome && CHAMADAS_DE_AUTENTICACAO.has(nome)) {
        achou = true;
        return;
      }
    }
    if (ts.isPropertyAccessExpression(n) && SEGREDOS_DE_MAQUINA.has(n.name.text)) {
      achou = true;
      return;
    }
    ts.forEachChild(n, visitar);
  };
  visitar(no);
  return achou;
}

interface Modulo {
  sf: ts.SourceFile;
  /** Funções e constantes de topo, pelo nome. */
  locais: Map<string, ts.Node>;
  /** Identificador importado → arquivo relativo de onde veio. */
  importados: Map<string, string>;
}

function modulo(caminho: string): Modulo {
  const sf = parse(caminho);
  const locais = new Map<string, ts.Node>();
  const importados = new Map<string, string>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) locais.set(st.name.text, st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) locais.set(d.name.text, d.initializer);
      }
    } else if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      st.moduleSpecifier.text.startsWith(".") &&
      st.importClause
    ) {
      const alvo = resolverRelativo(caminho, st.moduleSpecifier.text);
      if (!alvo) continue;
      const nb = st.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) importados.set(el.name.text, alvo);
      }
      if (st.importClause.name) importados.set(st.importClause.name.text, alvo);
    }
  }
  return { sf, locais, importados };
}

/**
 * O nó alcança um sinal de autenticação — direto, por função do mesmo arquivo,
 * ou por função exportada de um módulo relativo (seguido recursivamente)?
 */
function alcancaAutenticacao(
  caminho: string,
  no: ts.Node,
  visitados: Set<string> = new Set(),
): boolean {
  if (temSinalDireto(no)) return true;
  const m = modulo(caminho);
  const chamados = new Set<string>();
  const coletar = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) chamados.add(n.text);
    ts.forEachChild(n, coletar);
  };
  coletar(no);
  for (const nome of chamados) {
    const chave = `${caminho}#${nome}`;
    if (visitados.has(chave)) continue;
    visitados.add(chave);
    const local = m.locais.get(nome);
    if (local && local !== no && alcancaAutenticacao(caminho, local, visitados)) return true;
    const alvo = m.importados.get(nome);
    if (alvo) {
      const outro = modulo(alvo);
      const def = outro.locais.get(nome);
      if (def && alcancaAutenticacao(alvo, def, visitados)) return true;
    }
  }
  return false;
}

/** Handlers HTTP exportados do arquivo: nome → nó a examinar. */
function handlers(caminho: string): Map<string, ts.Node> {
  const sf = parse(caminho);
  const saida = new Map<string, ts.Node>();
  const exportado = (st: ts.Statement): boolean =>
    !!ts.canHaveModifiers(st) &&
    !!ts.getModifiers(st)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
  for (const st of sf.statements) {
    if (!exportado(st)) continue;
    if (ts.isFunctionDeclaration(st) && st.name && METODOS.has(st.name.text)) {
      saida.set(st.name.text, st);
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && METODOS.has(d.name.text) && d.initializer) {
          saida.set(d.name.text, d.initializer);
        }
      }
    }
  }
  return saida;
}

const TODAS = rotas(DIR_API);
const rel = (abs: string): string => relative(RAIZ, abs).replace(/\\/g, "/");

describe("rotas /api/v1 — cada handler se autentica sem depender do proxy", () => {
  it("a varredura enxerga as rotas (sanidade do instrumento)", () => {
    expect(TODAS.length).toBeGreaterThan(200);
    // Toda rota exporta ao menos um handler — senão o leitor de AST está cego.
    const semHandler = TODAS.filter((r) => handlers(r).size === 0).map(rel);
    expect(semHandler).toEqual([]);
  });

  it("nenhum handler responde sem perguntar quem é o chamador", () => {
    const infratores: string[] = [];
    for (const rota of TODAS) {
      const r = rel(rota);
      for (const [metodo, no] of handlers(rota)) {
        if (ALLOWLIST[`${metodo} ${r}`]) continue;
        if (!alcancaAutenticacao(rota, no)) infratores.push(`${metodo} ${r}`);
      }
    }
    expect(
      infratores,
      "handler sem autenticação própria — com o proxy dispensado em /api/v1, ele ficaria público. " +
        "Chame loadAuthUser()/requireRole() (ou o helper do seu tipo de rota) em vez de pôr na allowlist.",
    ).toEqual([]);
  });

  it("a allowlist não guarda handler que já se autentica, que não existe, ou sem motivo", () => {
    const sobra: string[] = [];
    for (const chave of Object.keys(ALLOWLIST)) {
      const [metodo, r] = chave.split(" ") as [string, string];
      const abs = join(RAIZ, r);
      const no = existsSync(abs) ? handlers(abs).get(metodo) : undefined;
      if (!no) {
        sobra.push(`${chave} (não existe)`);
        continue;
      }
      if (alcancaAutenticacao(abs, no)) sobra.push(`${chave} (já se autentica — tire da lista)`);
      if (!ALLOWLIST[chave]?.trim()) sobra.push(`${chave} (sem motivo escrito)`);
    }
    expect(sobra).toEqual([]);
  });

  it("o instrumento reprova handler sem auth e aprova os três jeitos de autenticar", () => {
    // Controle negativo e positivo do próprio detector, em fonte sintética.
    const fonte = (corpo: string) =>
      ts.createSourceFile("x.ts", corpo, ts.ScriptTarget.Latest, true).statements[0]!;
    expect(temSinalDireto(fonte("export async function GET() { return ok([]); }"))).toBe(false);
    expect(temSinalDireto(fonte("export async function GET() { const u = await loadAuthUser(); }"))).toBe(true);
    expect(temSinalDireto(fonte("export async function GET() { await supabase.auth.getUser(); }"))).toBe(true);
    expect(temSinalDireto(fonte("export async function GET() { const s = env.INTERNAL_CRON_SECRET; }"))).toBe(true);
    // Comentário citando o helper NÃO conta.
    expect(temSinalDireto(fonte("export async function GET() { /* loadAuthUser() */ return 1; }"))).toBe(false);
  });
});

describe("dispensa do proxy em /api/v1 (lib/auth/proxy-dispensa.ts)", () => {
  const COOKIE = "sb-deskcomm-auth";
  const AGORA = 1_800_000_000;
  const sessao = (expiraEm: number) => ({
    [COOKIE]: JSON.stringify({ access_token: "x", expires_at: expiraEm }),
  });
  const pedido = (method: string, pathname: string, cookies: Record<string, string>) => ({
    method,
    pathname,
    header: () => null,
    cookie: (n: string) => cookies[n],
  });

  it("dispensa toda /api/v1/* com token longe de vencer, qualquer método", () => {
    for (const [m, p] of [
      ["GET", "/api/v1/conversations"],
      ["POST", "/api/v1/messages"],
      ["PATCH", "/api/v1/leads/abc"],
      ["DELETE", "/api/v1/team/abc"],
    ] as const) {
      expect(dispensaDoGetUser(pedido(m, p, sessao(AGORA + 3600)), COOKIE, AGORA)).toBe("rota_autenticada");
    }
  });

  it("NÃO dispensa perto do vencimento — o proxy ainda renova a sessão", () => {
    expect(dispensaDoGetUser(pedido("GET", "/api/v1/conversations", sessao(AGORA + 60)), COOKIE, AGORA)).toBeNull();
  });

  it("NÃO dispensa sem cookie de sessão (o caminho completo responde o 401 em JSON)", () => {
    expect(dispensaDoGetUser(pedido("GET", "/api/v1/conversations", {}), COOKIE, AGORA)).toBeNull();
  });

  it("NÃO dispensa fora de /api/v1 (páginas, /admin, /api sem versão)", () => {
    for (const p of ["/app/inbox", "/admin/tenants", "/api/v1", "/api/v10/x", "/api/outra"]) {
      expect(dispensaDoGetUser(pedido("GET", p, sessao(AGORA + 3600)), COOKIE, AGORA)).toBeNull();
    }
  });
});

describe("túnel do Sentry (`tunnelRoute` do next.config.ts) é público", () => {
  it("/monitoring passa direto pelo proxy; sub-caminho não pega carona", async () => {
    const { isPublicPath } = await import("@/lib/auth/public-paths");
    const config = readFileSync(join(RAIZ, "next.config.ts"), "utf8");
    const tunel = /tunnelRoute:\s*"([^"]+)"/.exec(config)?.[1];
    expect(tunel).toBe("/monitoring");
    expect(isPublicPath(tunel!)).toBe(true);
    expect(isPublicPath("/monitoring/outra-coisa")).toBe(false);
  });
});
