/**
 * Status de entrega da plataforma oficial → linha de `messages`.
 *
 * A rota gravava `failed` ou `sent` para QUALQUER status: "entregue" e "lida"
 * viravam "enviada" (o ✓✓ nunca aparecia no canal oficial), e um "lida" que
 * chegava antes de um "entregue" atrasado era rebaixado.
 *
 * Aqui cada status vira o patch certo, com as mesmas colunas do ack do outro
 * transporte (`ack` 1/2/3, `delivered_at`, `read_at`), e só AVANÇA: `de` lista
 * os estados a partir dos quais o patch vale — a rota o usa como filtro do
 * UPDATE, então entrega fora de ordem não desfaz o que já foi visto.
 */
export interface PassoDoStatus {
  patch: Record<string, unknown>;
  /** Estados atuais em que este status ainda é avanço. */
  de: string[];
}

export function passoDoStatusDeEntrega(
  evento: { status: string; errorCode: number | null; errorTitle: string | null },
  agoraIso: string,
): PassoDoStatus | null {
  switch (evento.status) {
    case "sent":
      return { patch: { status: "sent", ack: 1, updated_at: agoraIso }, de: ["queued", "sending"] };
    case "delivered":
      return {
        patch: { status: "delivered", ack: 2, delivered_at: agoraIso, updated_at: agoraIso },
        de: ["queued", "sending", "sent"],
      };
    case "read":
      return {
        patch: { status: "read", ack: 3, read_at: agoraIso, updated_at: agoraIso },
        de: ["queued", "sending", "sent", "delivered"],
      };
    case "failed":
      return {
        patch: {
          status: "failed",
          error_code: evento.errorCode !== null ? `meta_${evento.errorCode}` : "meta_failed",
          error_message: evento.errorTitle ?? "A plataforma recusou a entrega.",
          updated_at: agoraIso,
        },
        de: ["queued", "sending", "sent"],
      };
    default:
      // `deleted`, `warning` e o que vier: não mexe no status da mensagem.
      return null;
  }
}
