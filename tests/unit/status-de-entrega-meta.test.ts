/**
 * Entregue e lida do canal oficial chegam à mensagem, e só avançam.
 */
import { describe, expect, it } from "vitest";

import { passoDoStatusDeEntrega } from "@/lib/channels/meta/status-de-entrega";

const AGORA = "2026-12-08T12:00:00.000Z";
const ev = (status: string, errorCode: number | null = null, errorTitle: string | null = null) => ({
  status,
  errorCode,
  errorTitle,
});

describe("passoDoStatusDeEntrega", () => {
  it("delivered vira delivered com ack 2 e delivered_at (era gravado como sent)", () => {
    const p = passoDoStatusDeEntrega(ev("delivered"), AGORA);
    expect(p?.patch).toMatchObject({ status: "delivered", ack: 2, delivered_at: AGORA });
    expect(p?.de).not.toContain("read");
  });

  it("read vira read com ack 3 e read_at, e não volta a partir de read", () => {
    const p = passoDoStatusDeEntrega(ev("read"), AGORA);
    expect(p?.patch).toMatchObject({ status: "read", ack: 3, read_at: AGORA });
    expect(p?.de).toContain("delivered");
    expect(p?.de).not.toContain("read");
  });

  it("delivered atrasado não rebaixa mensagem já lida", () => {
    expect(passoDoStatusDeEntrega(ev("delivered"), AGORA)?.de).not.toContain("read");
    expect(passoDoStatusDeEntrega(ev("sent"), AGORA)?.de).toEqual(["queued", "sending"]);
  });

  it("failed grava o código e o título da plataforma", () => {
    const p = passoDoStatusDeEntrega(ev("failed", 131047, "Re-engagement message"), AGORA);
    expect(p?.patch).toMatchObject({
      status: "failed",
      error_code: "meta_131047",
      error_message: "Re-engagement message",
    });
    expect(p?.de).not.toContain("delivered");
  });

  it("status desconhecido não mexe na mensagem", () => {
    expect(passoDoStatusDeEntrega(ev("deleted"), AGORA)).toBeNull();
    expect(passoDoStatusDeEntrega(ev("unknown"), AGORA)).toBeNull();
  });
});
