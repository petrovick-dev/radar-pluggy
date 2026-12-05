# Observabilidade e segurança do webhook Pluggy

Decisões fechadas e implementadas em 05/12/2026.

## Decisões Finais

- **Tabela própria de auditoria pré-validação (`radar_pluggy_webhook_delivery_raw`)**, separada da fila `radar_pluggy_webhook_events`:
  - Uma linha por tentativa que chega a `POST /webhooks/pluggy`, inserida em autocommit **antes da validação** (sobrevive a recusas e rollbacks).
  - Guarda `raw_body` (`TEXT`, limitado a 16 KB por `express.raw`), `body_size`, `request_id` (UUID gerado pelo servidor, nunca `x-request-id` externo), `source_ip`, `forwarded_for`, `user_agent` e prévia segura de `client_id`, `event_id`, `item_id` e `event`. Cabeçalhos de autenticação e segredos nunca são persistidos.
  - Recebe atualização única ao fim do processamento com `hmac`, `reason`, `http_status` e `finished_at` (falha nesse update registra `error` sem alterar a resposta).
  - Falha no insert inicial responde `503` para a Pluggy reentregar; sem expurgo automático nesta etapa.
- **Logs HTTP e IP externo real**:
  - `app.set('trust proxy', 1)` habilitado para resolver o IP externo repassado pelo proxy do Railway em `req.ip`.
  - Middleware HTTP emite `HTTP request started` e `HTTP request finished` correlacionados por `uuid`, sem query string (`req.path`), cabeçalhos completos ou corpo bruto.
  - Sem bloqueio por IP nesta etapa: `source_ip` e `forwarded_for` são capturados para conferência em staging (`52.67.145.81`).
- **HMAC por Application (`X-Pluggy-Signature`) com ativação gradual**:
  - Mapa opcional `pluggy.webhookSigningSecrets` (`{ "<clientId>": "whsec_..." }`) na configuração.
  - Quando o `clientId` está no mapa, verifica HMAC-SHA256 sobre `<t>.<rawBody>` (tolerância de 5 minutos, comparação em tempo constante) **antes** de consultar o vínculo do item.
  - Quando o `clientId` ainda não está no mapa, registra `hmac = 'NOT_REQUIRED'` e mantém a verificação do vínculo e do `x-pluggy-connector-secret` da credencial. Se `clientId` vier omitido no payload mas a Application dona do item estiver no mapa, o HMAC continua exigido.
- **Motivos explícitos (`reason`) e níveis de log**:
  - `info`: `ACCEPTED`, `ALREADY_KNOWN`, `EVENT_IGNORED` (`connector/status_updated` autenticado sem `itemId`).
  - `error` (acionando alertas no OpenSearch): `PAYLOAD_MALFORMED`, `PAYLOAD_INCOMPLETE`, `SIGNATURE_MISSING`, `SIGNATURE_EXPIRED`, `SIGNATURE_INVALID`, `ITEM_NOT_LINKED`, `CREDENTIAL_NOT_FOUND`, `CLIENT_ID_MISMATCH`, `WEBHOOK_NOT_PROVISIONED`, `CONNECTOR_SECRET_MISSING`, `CONNECTOR_SECRET_MISMATCH`, `INTERNAL_FAILURE`.
- **Mapa estrito de respostas HTTP**:
  - `202`: somente com o evento salvo em `radar_pluggy_webhook_events` (`ACCEPTED` / `ALREADY_KNOWN`).
  - `204`: somente para `connector/status_updated` autenticado (`EVENT_IGNORED`).
  - `503` (`{ errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED' }`): todas as recusas e falhas internas, acionando as 3 tentativas da Pluggy (imediata, ~15 min e ~2 h) para não perder eventos.
  - `413` (`{ errorType: 'PLUGGY_WEBHOOK_PAYLOAD_TOO_LARGE' }`): corpo acima de 16 KB.

## Critérios de aceite em staging

| Caso | Resultado esperado |
| --- | --- |
| Entrega válida para item vinculado | Tentativa em `radar_pluggy_webhook_delivery_raw` (`ACCEPTED`, `202`), evento em `radar_pluggy_webhook_events` e log `info` com `sourceIp = 52.67.145.81`. |
| Entrega válida para item sem vínculo | Tentativa em `_raw` (`ITEM_NOT_LINKED`, `503`), log `error` correlacionado por `uuid` e nenhum evento na fila. |
| Assinatura HMAC inválida (`clientId` no mapa) | Tentativa em `_raw` (`SIGNATURE_INVALID`, `503`), log `error` sem consultar vínculo/credencial. |
| Evento `connector/status_updated` autenticado | Tentativa em `_raw` (`EVENT_IGNORED`, `204`), log `info` e nenhum evento na fila. |
| Reentrega do mesmo `eventId` | Duas linhas em `_raw` (`ACCEPTED` e `ALREADY_KNOWN`), uma única linha em `radar_pluggy_webhook_events`. |
