import type { MessageKey } from '../../i18n/index.ts'
import { ApiHttpError } from '../api/auth'

const errorKeys = new Map<string, MessageKey>([
  ['invalid_credentials', 'dsh.login.errCredentials'],
  ['invalid_username', 'dsh.login.errUsername'],
  ['invalid_password', 'dsh.login.errPasswordInvalid'],
  ['invalid_current_password', 'dsh.acct.errCurrentPassword'],
  ['account_disabled', 'dsh.login.errAccountDisabled'],
  ['auth_method_disabled', 'dsh.login.errMethodDisabled'],
  ['bootstrap_token_required', 'dsh.login.errSetupTokenRequired'],
  ['invalid_bootstrap_token', 'dsh.login.errSetupTokenInvalid'],
  ['already_bootstrapped', 'dsh.login.errAlreadyBootstrapped'],
  ['bootstrap_requires_gateway_admin', 'dsh.login.errBootstrapGatewayAdmin'],
  ['passkey_cancelled', 'dsh.login.errPasskeyCancelled'],
  ['passkey_already_registered', 'dsh.login.errPasskeyRegistered'],
  ['passkey_auth_failed', 'dsh.login.errPasskey'],
  ['webauthn_unsupported', 'dsh.login.passkeyUnsupported'],
  ['webauthn_security_error', 'dsh.login.errPasskeyOrigin'],
  ['rate_limited', 'dsh.login.errRateLimited'],
  ['auth_redirect', 'dsh.gate.signinExpired'],
  ['network_error', 'dsh.auth.errConnection'],
  ['network_unavailable', 'dsh.auth.errConnection'],
  ['timeout', 'dsh.auth.errConnection'],
])

export function authErrorKey(error: unknown, fallback: MessageKey = 'dsh.auth.errRequest'): MessageKey {
  if (!(error instanceof ApiHttpError)) return fallback
  return errorKeys.get(error.error) ?? (error.status === 401 ? 'dsh.gate.signinExpired' : fallback)
}
