import type { Request, Response } from 'express'
import type { AppContainerInstance } from '../../infra/bootstrap/register.js'
import type { ScopedRequest } from '../../infra/http/middleware/request-scope.middleware.js'
import { WEBHOOK_SECRET_HEADER } from '../gateways/pluggy-webhook.provisioner.js'

export const PLUGGY_SIGNATURE_HEADER = 'x-pluggy-signature'

// Único ponto de entrada não autenticado por sessão do serviço: quem autentica é a combinação do HMAC
// da Application (`X-Pluggy-Signature`, quando configurado) com o segredo de conector da credencial
// vinculada (`x-pluggy-connector-secret`), dentro do caso de uso.
//
// Contrato de resposta:
// - `202` somente quando o evento já está salvo em `radar_pluggy_webhook_events`, disparando a
//   drenagem em background (a Pluggy exige 2xx em até 10 segundos).
// - `204` somente para evento sem item autenticado e deliberadamente ignorado (`connector/status_updated`).
// - `503` com `errorType` uniforme para qualquer recusa ou falha interna: aciona a agenda de 3
//   tentativas da Pluggy (imediata, ~15 min e ~2 h) sem revelar ao chamador como o serviço está
//   configurado ou se o item existe; o motivo exato (`reason`) sai apenas na auditoria e no OpenSearch.
export function createPluggyWebhookHandler(
  container: AppContainerInstance,
  drain: (container: AppContainerInstance) => void,
) {
  return async function pluggyWebhook(req: Request & ScopedRequest, res: Response): Promise<void> {
    try {
      if (req.container === undefined) {
        res.status(503).json({ errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED' })
        return
      }

      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
      const interactor = req.container.resolve('acceptPluggyWebhookInteractor')
      const { data, error } = await interactor.execute({
        rawBody,
        signatureHeader: readHeaderString(req.headers[PLUGGY_SIGNATURE_HEADER]),
        providedSecret: readHeaderString(req.headers[WEBHOOK_SECRET_HEADER]),
        sourceIp: req.ip,
        forwardedFor: readOptionalHeader(req.headers['x-forwarded-for']),
        userAgent: readOptionalHeader(req.headers['user-agent']),
      })

      if (error || !data) {
        res.status(503).json({ errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED' })
        return
      }

      if (data.outcome === 'IGNORED') {
        res.status(204).end()
        return
      }

      res.status(202).json({ data: { accepted: true, alreadyKnown: data.alreadyKnown } })

      // Só depois da resposta 202. Evento já conhecido não precisa de nova drenagem imediata, mas
      // drenar de novo é inofensivo e cobre o caso de a passada anterior ter parado no teto.
      drain(container)
    } catch {
      res.status(503).json({ errorType: 'PLUGGY_WEBHOOK_NOT_ACCEPTED' })
    }
  }
}

function readHeaderString(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : ''
}

function readOptionalHeader(value: string | string[] | undefined): string | undefined {
  const normalized = Array.isArray(value) ? value.join(', ') : value
  if (typeof normalized !== 'string') {
    return undefined
  }
  const trimmed = normalized.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
