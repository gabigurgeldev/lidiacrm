import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { cookieSecure } from "@/lib/supabase/cookie-secure";
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { isPublicPath } from "@/lib/auth/public-paths";
import { dispensaDoGetUser } from "@/lib/auth/proxy-dispensa";
import {
  verifyImpersonateCookieEdge,
  IMPERSONATE_COOKIE_NAME_EDGE,
} from "@/lib/impersonate/cookie-edge";

const COOKIE_NAME = "sb-deskcomm-auth";

export async function proxy(request: NextRequest) {
  // `let`: quando o `getUser()` abaixo renova a sessão, a resposta é REFEITA
  // com a requisição já reescrita — ver o `setAll`.
  let response = NextResponse.next({ request: { headers: request.headers } });

  // Inject X-Request-Id for downstream correlation (audit log, error wrappers).
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  response.headers.set("x-request-id", requestId);

  const { pathname, search } = request.nextUrl;
  // Expose pathname to Server Components via header (used by onboarding layout).
  response.headers.set("x-pathname", pathname);
  request.headers.set("x-pathname", pathname);

  // EPIC-11: in dev we route by path (`/admin/*`); in prod the
  // `admin.deskcomm.com` sub-domain is mapped via Vercel rewrites to the same
  // `/admin/*` paths. The host-based branch below stays a NOOP today and only
  // exists as documentation of the intended deploy topology.
  const host = request.headers.get("host") ?? "";
  const isAdminSurface = host.startsWith("admin.") || pathname.startsWith("/admin");

  if (isPublicPath(pathname)) {
    return response;
  }

  // Prefetch, Server Action e toda `/api/v1/*` se autenticam sozinhos logo
  // depois; o `getUser()` daqui era uma ida a mais ao GoTrue por requisição. As
  // regras (e por que só valem com o token longe de vencer) em
  // `lib/auth/proxy-dispensa.ts`; a guarda de que nenhuma rota de API dependia
  // deste 401 em `tests/unit/api-rotas-se-autenticam.test.ts`.
  const dispensa = dispensaDoGetUser(
    {
      method: request.method,
      pathname,
      header: (nome) => request.headers.get(nome),
      cookie: (nome) => request.cookies.get(nome)?.value,
    },
    COOKIE_NAME,
  );
  if (dispensa) {
    return response;
  }

  const supabase = createServerClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          // A SESSÃO RENOVADA TEM DE CHEGAR À ROTA, e não só ao browser.
          //
          // `NextResponse.next({ request: { headers } })` COPIA os headers da
          // requisição no momento em que é construído. `request.cookies.set`
          // feito depois muda o objeto, mas não a cópia — e o cookie novo só
          // seguia para o browser. Páginas escapavam por acaso: o Next funde o
          // `Set-Cookie` do proxy no `cookies()` do render. Route Handler NÃO:
          // a fusão só lê headers do Node, e a rota recebe um `NextRequest`
          // (o próprio Next marca isso com um TODO em `request-store.js`).
          //
          // Medido em produção em 2026-10-27: toda `/api/v1/*` que chegava com
          // o token vencido renovava DE NOVO, com dois clientes Supabase na
          // mesma requisição; o `@supabase/auth-js` descartava a renovação de
          // um deles (`AuthRefreshDiscardedError`, 409), o `getUser()` voltava
          // sem usuário e a rota respondia 401 — para quem estava logado. Três
          // `POST /token` no mesmo segundo no GoTrue, um para cada cliente.
          //
          // Refazer a resposta com a requisição já reescrita é o padrão do
          // `@supabase/ssr`: a rota passa a ler o token que o proxy acabou de
          // emitir e não renova nada.
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request: { headers: request.headers } });
          response.headers.set("x-request-id", requestId);
          response.headers.set("x-pathname", pathname);
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
      cookieOptions: {
        name: COOKIE_NAME,
        sameSite: "strict",
        httpOnly: true,
        secure: cookieSecure(),
        path: "/",
      },
    },
  );

  // Validate JWT server-side (NEVER use getSession on backend per CLAUDE.md).
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    // API routes must respond with JSON envelope (contract: {error:{code,message}})
    // — never redirect HTML to JSON consumers. UI routes redirect to /login as before.
    if (pathname.startsWith("/api/")) {
      return new NextResponse(
        JSON.stringify({
          error: {
            code: "unauthenticated",
            message: "Authentication required",
          },
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "x-request-id": requestId,
          },
        },
      );
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname + search);
    return NextResponse.redirect(loginUrl);
  }

  // EPIC-11 S-11.07: validate impersonate cookie on /app/* paths. Middleware
  // runs in Edge — no DB access, only HMAC + expiry. On any failure we delete
  // the cookie (defence-in-depth) and let the request continue (the layout
  // re-checks server-side; downstream code that depends on the cookie will
  // simply see no impersonation in effect).
  if (pathname.startsWith("/app")) {
    const impCookie = request.cookies.get(IMPERSONATE_COOKIE_NAME_EDGE)?.value;
    if (impCookie) {
      const result = await verifyImpersonateCookieEdge(
        impCookie,
        env.IMPERSONATE_COOKIE_SECRET ?? "",
      );
      if (!result.valid) {
        console.warn(
          `[middleware] impersonate cookie invalid (${result.reason ?? "unknown"}) — clearing`,
        );
        response.cookies.delete(IMPERSONATE_COOKIE_NAME_EDGE);
      }
    }
  }

  // /admin/* additionally requires platform_admin (early gate — authoritative
  // check is server-side in `requirePlatformAdmin`). Skip the RPC for
  // `/admin/forbidden` (rendered to non-admins, would otherwise loop).
  if (isAdminSurface && pathname.startsWith("/admin") && pathname !== "/admin/forbidden") {
    const { data: isAdmin, error } = await supabase.rpc("fn_is_platform_admin");
    if (error || !isAdmin) {
      return NextResponse.redirect(new URL("/admin/forbidden", request.url));
    }
  }

  return response;
}

export const config = {
  matcher: [
    // Run on all paths except static assets / Next internals.
    //
    // ⚠️ A lista de extensões é uma ALLOWLIST, não uma heurística de "tem
    // ponto". Um arquivo estático cuja extensão não esteja escrita aqui passa
    // pelo proxy, não casa `PUBLIC_PATHS` e responde **307 para /login** — com
    // o arquivo publicado e o servidor saudável. É silencioso: um `<img>` some,
    // uma fonte cai para a de sistema, e nada nos logs diz que houve um
    // redirecionamento.
    //
    // Foi medido assim uma vez: o modelo 3D das telas de acesso (`.glb`, uma
    // extensão que não estava nesta lista) respondia 307 e a tela de login caía
    // para o pôster estático em TODA instalação, sem uma linha de log. O modelo
    // saiu — as nuvens da faixa da marca são SVG INLINE, e por isso não têm
    // extensão nenhuma para acrescentar aqui.
    //
    // ⚠️ A lição fica de pé para a próxima: asset novo com extensão fora desta
    // lista some em silêncio. Quem servir um `.woff2`, um `.mp4` ou um `.json`
    // de `public/` acrescenta a extensão AQUI e prova com um GET de 200.
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js)$).*)",
  ],
};
