// Для автотестов офлайн-версии: временная пара ключей и готовый бессрочный код активации.
import { generateKeyPairSync } from 'node:crypto'
import { issueLicense, machineCode } from '../src/offline/license-format.ts'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
export const license = { publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), fingerprint: async () => 'test' }
export const code = issueLicense({ machine: machineCode('test'), org: 'Test', until: null, features: [], issuedAt: Date.now() }, privateKey)
