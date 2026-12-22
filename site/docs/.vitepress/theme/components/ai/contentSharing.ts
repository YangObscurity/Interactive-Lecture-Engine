import { readonly, ref } from 'vue'

/** Capabilities start closed and must be explicitly advertised by this backend. */
const proxyReady = ref(false)
const proxySharing = ref(false)
const proxyUpload = ref(false)
const uploadLimit = ref(20 * 1024 * 1024)
export const proxyPrivacyReady = readonly(proxyReady)
export const proxyContentSharing = readonly(proxySharing)
export const proxyFileUpload = readonly(proxyUpload)
export const proxyUploadMaxBytes = readonly(uploadLimit)

export function setProxyContentCapabilities(value: unknown): void {
  const health = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const checks = health.checks && typeof health.checks === 'object' ? health.checks as Record<string, unknown> : {}
  proxyReady.value = typeof health.aiContentSharing === 'boolean' && (checks.ai === 'ok' || checks.ai === 'degraded')
  proxySharing.value = proxyReady.value && health.aiContentSharing === true
  proxyUpload.value = proxySharing.value && health.aiFileUpload === true
  const max = health.aiUploadMaxBytes
  uploadLimit.value = typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? max : 20 * 1024 * 1024
}

interface DirectService { enabled: boolean; baseUrl: string; apiKey: string; model: string }
const directConsent = ref('')
function serviceIdentity(service: DirectService): string {
  return service.enabled ? JSON.stringify([service.baseUrl.trim(), service.apiKey.trim(), service.model.trim()]) : ''
}

/** Consent is memory-only, for this exact service/model/key, and is never restored from browser storage. */
export function setByokContentSharing(allow: boolean, service?: DirectService): void {
  directConsent.value = allow && service ? serviceIdentity(service) : ''
}

export function hasByokContentSharing(service: DirectService): boolean {
  return directConsent.value !== '' && directConsent.value === serviceIdentity(service)
}
