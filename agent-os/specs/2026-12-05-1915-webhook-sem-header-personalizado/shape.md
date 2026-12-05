# Decisões

O recebimento de POST /webhooks/pluggy deixa de consultar o segredo personalizado e os dados de provisionamento na credencial, inclusive para aplicações sem HMAC configurado. Quando configurado, o HMAC da Pluggy continua sendo validado sobre o corpo bruto. O processamento de itens exige vínculo e confere o clientId informado. Os motivos históricos permanecem legíveis.

O escopo é a rota receptora. O teste em staging usará o webhook habilitado já existente. A credencial verificada em staging tem HMAC configurado. Um POST externo de diagnóstico chegou ao Radar, então o aceite não depende de bloqueio por IP.
