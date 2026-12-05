# Contexto do webhook Pluggy

## Estado atual

- Implementação concluída localmente em `radar-pluggy` conforme as decisões fechadas em [shape.md](shape.md), com suíte de testes, type-check, lint e build validados.
- Nenhuma migration remota, deploy ou alteração no Dashboard da Pluggy foi executada localmente.

## Próximos passos operacionais em staging

1. Adicionar `"webhookSigningSecrets": { "<clientId>": "whsec_..." }` dentro de `CONFIG.pluggy` no serviço `radar-pluggy` em staging no Railway.
2. Realizar o deploy em staging (o `preDeploy` aplica a migration `20261205100000-criar-radar-pluggy-webhook-delivery-raw.cjs`) e ativar o HMAC da Application no Dashboard da Pluggy.
3. Conferir no OpenSearch (`radar-pluggy-logs-staging`) e em `radar_pluggy_webhook_delivery_raw`:
   - `source_ip = '52.67.145.81'` e `forwarded_for` nas entregas reais da Pluggy;
   - correlação por `uuid` entre `HTTP request started`, `ACCEPT_PLUGGY_WEBHOOK` e `HTTP request finished`;
   - motivos explícitos (`reason`) em nível `error` para recusas (`503`) e `info` para `ACCEPTED`/`ALREADY_KNOWN` (`202`) e `EVENT_IGNORED` (`204`).
