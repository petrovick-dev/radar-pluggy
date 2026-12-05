# Padrões aplicáveis

- O segredo de entrada de uma credencial Pluggy é próprio, fica cifrado e é distinto do segredo de acesso à API. Ver [spec de credenciais](../../../openspec/specs/pluggy-credentials/spec.md).
- O webhook tem autenticação própria. Ver [fronteira HTTP](../../../openspec/changes/harden-investment-data-security/specs/security/http-boundary/spec.md).
- O handler traduz o resultado em HTTP. O caso de uso decide a aceitação e persiste o evento antes de o handler responder com sucesso. O processamento ocorre após a resposta. Ver [padrões de engenharia](../../../.agents/skills/padroes-de-engenharia/SKILL.md) e [handler atual](../../../src/adapters/handlers/pluggy-webhook.handler.ts).
- A auditoria pré-validação registra uma tentativa em tabela própria e a fila usa a unicidade do evento. Validar a modelagem antes de criar a migration. Ver [modelagem de dados](../../../.agents/skills/modelagem-de-dados/SKILL.md) e [modelo da fila](../../../src/infra/db/models/pluggy-webhook-event-model.ts).
- O log interno pode distinguir falhas de configuração e autenticação. O contrato público precisa considerar o que a resposta revela e quando a Pluggy volta a entregar. Ver [segurança de webhooks da Pluggy](https://docs.pluggy.ai/pt/docs/developer-tools/webhook-security).
