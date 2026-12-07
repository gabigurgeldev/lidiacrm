#!/usr/bin/env bash
# Prova de `atualizar_waha_do_kit` (hostgator-setup-kit/_common.sh), sem docker.
#
#   bash tests/shell/waha-do-kit.test.sh
#
# O que está sob prova:
#   1. O WAHA que o próprio kit gravou no .env (qualquer versão antiga dele) é
#      regravado para a imagem atual — senão o `.env` vence o compose e quem já
#      instalou fica para sempre na 2026.7.2, cuja fila de entrada trava com os
#      Status dos contatos (waha#2346).
#   2. Imagem escolhida pelo operador (waha-plus, outra tag) NÃO é tocada.
#   3. Rodar de novo não muda nada e não duplica a chave.
#   4. O default do compose e `WAHA_IMAGEM_DO_KIT` dizem a MESMA imagem — são
#      duas cópias do literal, e duas cópias divergem.
set -uo pipefail

KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../hostgator-setup-kit" && pwd)"
RAIZ="$(cd "$KIT/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
falhas=0

ok()   { printf '  ✓ %s\n' "$1"; }
erro() { printf '  ✗ %s\n' "$1"; falhas=$((falhas + 1)); }

rodar() {  # rodar <conteúdo da linha WAHA_IMAGE ou vazio>  → imprime a saída; .env fica em $WORK/.env
  { printf 'APP_IMAGE=x\n'; [ -n "$1" ] && printf '%s\n' "$1"; printf 'OUTRA=y\n'; } > "$WORK/.env"
  ( cd "$WORK" && bash -c ". '$KIT/_common.sh'; atualizar_waha_do_kit .env" )
}
valor() { grep -E '^WAHA_IMAGE=' "$WORK/.env" | cut -d= -f2-; }
linhas() { grep -cE '^WAHA_IMAGE=' "$WORK/.env"; }

ALVO="$(bash -c ". '$KIT/_common.sh'; printf '%s' \"\$WAHA_IMAGEM_DO_KIT\"")"
[ -n "$ALVO" ] || { echo "não consegui ler WAHA_IMAGEM_DO_KIT"; exit 1; }

echo "── o WAHA gravado pelo kit acompanha o kit"
for antiga in "devlikeapro/waha" "devlikeapro/waha:latest" "devlikeapro/waha:latest-2026.7.2" "'devlikeapro/waha:latest-2026.7.2'"; do
  saida="$(rodar "WAHA_IMAGE=$antiga")"
  if [ "$(valor)" = "$ALVO" ] && [ "$(linhas)" = 1 ] && [ -n "$saida" ]; then
    ok "WAHA_IMAGE=$antiga → $ALVO"
  else
    erro "WAHA_IMAGE=$antiga devia virar $ALVO (ficou: $(valor), linhas: $(linhas), saída: '${saida}')"
  fi
done
grep -q '^OUTRA=y$' "$WORK/.env" && ok "as outras chaves do .env ficam intactas" || erro "a regravação apagou outra chave"

echo "── escolha do operador não é tocada"
for escolhida in "devlikeapro/waha-plus:latest" "devlikeapro/waha:latest-2026.9.2" "registry.local/waha:minha"; do
  saida="$(rodar "WAHA_IMAGE=$escolhida")"
  if [ "$(valor)" = "$escolhida" ] && [ -z "$saida" ]; then
    ok "WAHA_IMAGE=$escolhida fica como está"
  else
    erro "WAHA_IMAGE=$escolhida foi alterada para $(valor)"
  fi
done
saida="$(rodar "")"
if [ "$(linhas)" = 0 ] && [ -z "$saida" ]; then
  ok "sem WAHA_IMAGE no .env, nada é escrito (vale o default do compose)"
else
  erro "criou WAHA_IMAGE num .env que não tinha"
fi

echo "── idempotente"
rodar "WAHA_IMAGE=devlikeapro/waha:latest-2026.7.2" >/dev/null
segunda="$( cd "$WORK" && bash -c ". '$KIT/_common.sh'; atualizar_waha_do_kit .env" )"
if [ -z "$segunda" ] && [ "$(linhas)" = 1 ] && [ "$(valor)" = "$ALVO" ]; then
  ok "a segunda execução não muda nada nem duplica a chave"
else
  erro "segunda execução: saída '$segunda', linhas $(linhas)"
fi

echo "── compose e kit dizem a mesma imagem"
DEFAULT_COMPOSE="$(sed -n 's/^ *image: \${WAHA_IMAGE:-\(.*\)}$/\1/p' "$RAIZ/docker-compose.prod.yml" | head -1)"
if [ "$DEFAULT_COMPOSE" = "$ALVO" ]; then
  ok "docker-compose.prod.yml e WAHA_IMAGEM_DO_KIT: $ALVO"
else
  erro "compose diz '$DEFAULT_COMPOSE', o kit diz '$ALVO'"
fi
if grep -qF 'envq WAHA_IMAGE "${WAHA_IMAGE:-$WAHA_IMAGEM_DO_KIT}"' "$KIT/install.sh"; then
  ok "install.sh grava a imagem a partir de WAHA_IMAGEM_DO_KIT, não de um literal"
else
  erro "install.sh não usa WAHA_IMAGEM_DO_KIT para gravar WAHA_IMAGE"
fi

if [ "$falhas" -gt 0 ]; then
  printf '\n%d falha(s)\n' "$falhas"; exit 1
fi
printf '\ntodos os casos passaram\n'
