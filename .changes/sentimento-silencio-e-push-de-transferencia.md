---
impacto: nada_mudou
secao: corrigido
titulo: Clima da conversa volta a ser medido com modelos que "pensam", e a IA não fala mais por cima da atendente
---

- **Medir o clima da conversa** falhava em 100% das mensagens quando o modelo
  escolhido no painel era do tipo que raciocina antes de responder (medido com
  um modelo rápido da OpenRouter: 221 falhas em 2 dias). O modelo gastava todo o
  espaço da resposta pensando e devolvia vazio. A classificação agora pede
  resposta direta, sem raciocínio — e fica mais barata.
- **A IA respondia por cima da atendente** quando a gravação do silêncio de 5
  minutos falhava junto com a atualização da conversa: a mensagem humana saía,
  mas o silêncio não ficava gravado. Agora o silêncio é gravado mesmo que o
  resto da atualização falhe.
- **Quem recebe uma conversa transferida** passa a ganhar o aviso no Push
  (celular ou computador), que abre direto na conversa. O aviso existia na
  intenção e nunca chegava a ninguém.

Nada muda para quem opera o servidor.
