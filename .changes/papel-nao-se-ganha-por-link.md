---
impacto: nada_mudou
secao: corrigido
titulo: Papel de admin não se ganha mais por convite, e a verificação em duas etapas não sai só com a senha
---

Uma auditoria de segurança achou caminhos em que um membro com papel menor
fazia coisas de quem administra:

- **Convite do assistente de configuração.** Qualquer membro — até quem só
  visualiza — conseguia gerar um convite com papel de admin para o próprio
  e-mail e, ao aceitar, virava admin. Agora convidar exige admin, e aceitar um
  convite **nunca** muda o papel de quem já é membro (isso continua sendo feito
  na tela de Equipe). Convite emitido antes de a pessoa ser removida do time
  também deixa de trazê-la de volta.
- **Verificação em duas etapas.** Com só a senha, dava para gerar códigos de
  recuperação novos e, com um deles, apagar o autenticador da conta. Gerar
  códigos agora exige a sessão confirmada com o código do aplicativo, e o uso de
  código de recuperação tem limite de tentativas.
- **Etapas que mexem na empresa inteira** — configurar o atendente de IA,
  montar o quadro do funil, ligar/reiniciar o WhatsApp pelo assistente, ler o
  QR de pareamento, criar definições de mensagem no canal intermediado —
  passaram a exigir admin. Pular etapas continua aberto a qualquer membro, para
  ninguém ficar preso no assistente.

Também foram fechados: mídia do WhatsApp só é baixada de caminho de arquivo; a
captação por webhook recusa (em vez de aceitar sem conferir) quando o segredo
cadastrado não pode ser lido; segredos de cron e o token de verificação da Meta
são comparados em tempo constante; a chave do Gemini vai em cabeçalho, não na
URL.

Nada muda para quem opera o servidor. Há uma variável nova **opcional**,
`INVITE_TOKEN_SECRET`; vazia, o sistema usa o `INTERNAL_SECRET`, como antes.
