# Padrões aplicados

- Arquitetura em camadas do radar-pluggy. O handler lê a requisição, o caso de uso decide o fluxo e o gateway consulta o vínculo e verifica a assinatura.
- Fronteira Pluggy. O payload dispara processamento, a fila deduplica por eventId e os dados do item são consultados na fonte.
- Padrões de engenharia. Manter a fronteira controlada de erro HTTP, testar o contrato e obter as duas revisões do repositório.
- Plano de evidência. Separar a prova com dados sintéticos da entrega realmente emitida pela Pluggy.
