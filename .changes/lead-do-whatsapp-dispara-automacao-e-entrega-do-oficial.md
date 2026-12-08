---
impacto: nada_mudou
secao: corrigido
titulo: Lead que chega pelo WhatsApp passa a disparar "quando entrar um lead novo", e o canal oficial mostra entregue e lida
---

- **Lead do WhatsApp dispara "quando entrar um lead novo".** O card criado pela primeira mensagem de um contato não avisava o
  resto do sistema, então fluxo com início "Quando um lead é criado" e regra de
  automação com esse gatilho só rodavam para lead criado à mão ou por
  integração. O gatilho da regra passa a se chamar "Quando entrar um lead novo
  no Kanban" (era "Quando entrar um contato novo (webhook)").
- **Rajada de mensagens não abre dois cards.** Duas mensagens do mesmo contato
  processadas ao mesmo tempo podiam abrir dois ou três cards para a mesma
  pessoa. Agora fica um só.
- **Mensagem do atendente não fica "a caminho" para sempre.** Quando o
  envio pela tela era interrompido no meio, a mensagem ficava parada sem sair e
  sem aviso. Depois de 5 minutos ela passa a aparecer como falha, com aviso na
  Central, para a pessoa reenviar.
- **Canal oficial mostra entregue e lida (✓✓).** As confirmações de entrega e
  leitura eram gravadas como "enviada". Confirmação que chega fora de ordem não
  desfaz mais uma leitura.
- **"Atrasado" no Kanban usa o dia de quem olha.** À noite, o card com
  fechamento previsto para hoje aparecia como atrasado.

Nada muda para quem opera o servidor.
