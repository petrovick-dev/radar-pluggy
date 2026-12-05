# Receber webhooks da Pluggy sem header personalizado

1. Salvar a spec do Agent OS.
2. Remover a exigência do segredo personalizado e do provisionamento na entrada HTTP.
3. Verificar assinatura, vínculo, auditoria e idempotência com dados sintéticos. Rodar lint, type-check, testes e os dois revisores.
4. Publicar em staging e conferir um evento sintético assinado sem item em auditoria, com 204 e VALID.
5. Acompanhar por até 24 horas a próxima entrega real para um item vinculado. Exigir 202, VALID e entrada única na fila pelo event_id. Sem entrega na janela, registrar a verificação real como pendente.
