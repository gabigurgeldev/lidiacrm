/**
 * `usuariosPorId` — N pessoas, UMA ida ao GoTrue.
 *
 * O que se prova: a lista de vários ids sai de UM `listUsers`, nunca de N
 * `getUserById`; um id só continua num `getUserById`; GoTrue fora do ar devolve
 * mapa vazio SEM refazer o fan-out; o teto de páginas volta ao um-por-um.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { MAX_PAGINAS } from "@/lib/admin/diretorio-auth";

import { usuariosPorId } from "./usuarios-por-id";

function usuario(id: string, nome: string | null = `Nome ${id}`) {
  return {
    id,
    email: `${id}@exemplo.test`,
    created_at: "2026-01-01T00:00:00Z",
    last_sign_in_at: "2026-12-01T00:00:00Z",
    user_metadata: nome ? { full_name: nome } : {},
  };
}

const listUsers = vi.fn();
const getUserById = vi.fn();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const admin = { auth: { admin: { listUsers, getUserById } } } as any;

beforeEach(() => {
  listUsers.mockReset();
  getUserById.mockReset();
});

describe("usuariosPorId", () => {
  it("vários ids: UM listUsers, nenhum getUserById", async () => {
    listUsers.mockResolvedValueOnce({ data: { users: [usuario("a"), usuario("b"), usuario("c"), usuario("x")] }, error: null });

    const m = await usuariosPorId(admin, ["a", "b", "c", "a", null]);

    expect(listUsers).toHaveBeenCalledTimes(1);
    expect(getUserById).not.toHaveBeenCalled();
    expect([...m.keys()].sort()).toEqual(["a", "b", "c"]);
    expect(m.get("a")).toMatchObject({ full_name: "Nome a", email: "a@exemplo.test", last_sign_in_at: "2026-12-01T00:00:00Z" });
  });

  it("um id só: getUserById (uma requisição, sem listar o diretório)", async () => {
    getUserById.mockResolvedValueOnce({ data: { user: usuario("a") }, error: null });

    const m = await usuariosPorId(admin, ["a", "a"]);

    expect(getUserById).toHaveBeenCalledTimes(1);
    expect(listUsers).not.toHaveBeenCalled();
    expect(m.get("a")?.full_name).toBe("Nome a");
  });

  it("nenhum id: nenhuma requisição", async () => {
    expect((await usuariosPorId(admin, [null, undefined])).size).toBe(0);
    expect(listUsers).not.toHaveBeenCalled();
    expect(getUserById).not.toHaveBeenCalled();
  });

  it("GoTrue indisponível: mapa vazio, e NÃO refaz o fan-out", async () => {
    listUsers.mockResolvedValueOnce({ data: { users: [] }, error: { message: "504" } });

    const m = await usuariosPorId(admin, ["a", "b"]);

    expect(m.size).toBe(0);
    expect(getUserById).not.toHaveBeenCalled();
  });

  it("listUsers que lança: mapa vazio, sem propagar", async () => {
    listUsers.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(usuariosPorId(admin, ["a", "b"])).resolves.toEqual(new Map());
  });

  it("id que não existe mais: fica de fora (a varredura para na página vazia)", async () => {
    listUsers
      .mockResolvedValueOnce({ data: { users: [usuario("a")] }, error: null })
      .mockResolvedValueOnce({ data: { users: [] }, error: null });

    const m = await usuariosPorId(admin, ["a", "sumiu"]);

    expect([...m.keys()]).toEqual(["a"]);
    expect(listUsers).toHaveBeenCalledTimes(2);
  });

  it("teto de páginas atingido: volta ao um-por-um (o GoTrue está de pé; a lista é que é grande)", async () => {
    listUsers.mockResolvedValue({ data: { users: [usuario("outro")] }, error: null });
    getUserById
      .mockResolvedValueOnce({ data: { user: usuario("a") }, error: null })
      .mockResolvedValueOnce({ data: { user: usuario("b") }, error: null });

    const m = await usuariosPorId(admin, ["a", "b"]);

    expect(listUsers).toHaveBeenCalledTimes(MAX_PAGINAS);
    expect(getUserById).toHaveBeenCalledTimes(2);
    expect([...m.keys()].sort()).toEqual(["a", "b"]);
  });
});
