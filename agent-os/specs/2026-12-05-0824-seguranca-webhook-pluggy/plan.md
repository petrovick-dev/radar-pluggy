# Plano de trabalho para o webhook Pluggy

Decisões e critérios em [shape.md](shape.md). Contexto em [handoff.md](handoff.md).

1. **Salvar a documentação.** Decisões, evidências, padrões e referências registrados no spec do Agent OS. (Concluído)
2. **Fechar arquitetura e contratos.** Tabela `radar_pluggy_webhook_delivery_raw`, `webhookSigningSecrets` por Application, logs HTTP, `trust proxy = 1` e mapa de status `202`/`204`/`503`/`413` fechados. (Concluído)
3. **Instrumentar e auditar o recebimento.** Logs `HTTP request started`/`finished`, allowlist do logger, `express.raw` de 16 KB e persistência pré-validação em autocommit implementados. (Concluído)
4. **Verificar assinatura HMAC e vínculo.** Validação `X-Pluggy-Signature` sobre bytes brutos por Application + validação de `clientId` e `x-pluggy-connector-secret` da credencial implementadas com testes automatizados. (Concluído)
5. **Verificar em staging.** Configurar `pluggy.webhookSigningSecrets` no Railway de staging, publicar, habilitar HMAC no Dashboard da Pluggy e validar os casos de [shape.md](shape.md) no OpenSearch e no MySQL. (Próxima etapa operacional)
