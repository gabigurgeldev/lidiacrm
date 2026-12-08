---
impacto: nada_mudou
secao: alterado
titulo: Cada chamada da API pergunta ao serviço de login uma vez, não duas
---

O serviço de login é o que mais pesa num servidor pequeno, e o sistema o
consultava mais do que precisava: toda chamada da API conferia a sessão na
entrada e de novo dentro da própria rota. Num servidor de 2 núcleos, isso
chegou a ser um quinto de todo o tráfego interno.

Agora cada chamada confere uma vez só — a rota é quem confere, e um teste
reprova qualquer rota nova que deixe de conferir. Junto:

- a checagem de papel (agente, gerente, admin) reaproveita o que já foi lido
  na mesma chamada, em vez de perguntar ao banco de novo;
- as listas de equipe, métricas de atendentes, linha do tempo do lead e as
  menções em nota buscam o nome de todas as pessoas de uma vez, e não uma
  consulta por pessoa;
- a foto de contato fica guardada no navegador por quase uma hora (antes, 4
  minutos), e o "contato sem foto" também;
- o envio de erros de tela para o Sentry não passa mais pela conferência de
  login, e o rastreamento de desempenho caiu de 100% para 10% das requisições.

Nada muda para quem opera o servidor: sem variável nova, sem passo de
atualização, sem mudança de banco.
