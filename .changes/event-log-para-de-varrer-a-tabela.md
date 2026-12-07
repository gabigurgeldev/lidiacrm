---
impacto: nada_mudou
secao: alterado
titulo: O banco para de varrer a fila de eventos inteira a cada poucos segundos
---

Medido numa instalação real, quase metade do tempo do banco ia para duas
consultas do atendente de IA na fila de eventos: elas procuravam por tipo de
evento, mas todo índice da tabela começava pela organização, então cada rodada
lia a tabela inteira — mais de um milhão de vezes. Com o banco ocupado assim, o
resto do sistema (abrir conversa, login em horário de pico) ficava lento junto.

- **Índices novos** para a fila e para a devolução de eventos travados, para
  abrir uma conversa longa no Inbox (antes lia a conversa inteira para mostrar
  as últimas mensagens), para o histórico do contato, para o rodízio de
  atendentes e para o resgate de envios presos.
- **A fila de eventos passa a ter limpeza.** Eventos concluídos com mais de 90
  dias e eventos parados há mais de 30 dias sem ninguém para processá-los saem
  na limpeza diária que já existia para os outros históricos. Antes a tabela só
  crescia.
- **A devolução de evento travado** não pega mais o evento que outro serviço
  está processando.
- **O segredo do canal de WhatsApp** é lido uma vez a cada 5 minutos, e não a
  cada mensagem recebida.

Nada muda para quem opera o servidor: a atualização aplica os índices sozinha.
