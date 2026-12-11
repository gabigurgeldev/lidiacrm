---
impacto: nada_mudou
secao: corrigido
titulo: A limpeza diária do banco volta a rodar inteira
---

A limpeza que roda de madrugada parava no meio todo dia: uma das sete etapas era
chamada com os nomes de parâmetro errados, o banco respondia "função não
encontrada" e as etapas seguintes nunca rodavam.

- **Três históricos voltam a ser limpos:** o log das Integrações via API, o
  histórico da assistente de suporte e a fila de eventos.
- **Uma etapa com erro não para mais as outras.** A falha fica registrada na
  auditoria, junto do que as demais apagaram na mesma noite.

Nada muda para quem opera o servidor. Numa instalação antiga, o acúmulo sai aos
poucos, ao longo de algumas noites.
