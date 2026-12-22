import { ConfigurationError, NotFoundError, UnavailableError, ValidationError } from "@xonava/core/domain"
import type { SecretProvider, SecretValue } from "@xonava/core/secrets"
import { bounded, createSecretHttp, credential, field, headerValue, secretEndpoint, splitKey, type SecretHttpOptions } from "./http"
import { assertLive, assertReference, decodeBase64, positiveInteger, providerName, type SecretEncoding } from "./request"
import { createSecretValue } from "./secretValue"
import { signSigV4, type AwsCredentials } from "./sigv4"

export interface AwsSecretsManagerProviderOptions extends SecretHttpOptions {
  readonly region: string
  /**
   * Keys, or a function that returns the current ones (read on every request). On AWS compute pass the SDK's chain,
   * `fromNodeProviderChain()` of `@aws-sdk/credential-providers`; this package does not depend on it.
   */
  readonly credentials: AwsCredentials | ((options: { readonly signal: AbortSignal }) => AwsCredentials | Promise<AwsCredentials>)
  /** Default `https://secretsmanager.<region>.amazonaws.com`. Set it for a VPC, FIPS or other-partition endpoint. */
  readonly endpoint?: string
  /** How a key's `SecretString` (or field of it) becomes the secret. Default text. `SecretBinary` is always bytes. */
  readonly encoding?: (key: string) => SecretEncoding
  /** The `provider` of the references this provider answers. Default `aws-secrets-manager`. */
  readonly name?: string
}

/** Error names from the response's `__type`. Only membership is tested; the response's text is never repeated. */
const RETRY_LATER = new Set(["ThrottlingException", "InternalServiceError", "ServiceUnavailableException", "ExpiredTokenException", "RequestTimeTooSkewedException"])
const REFUSED = new Set(["AccessDeniedException", "UnrecognizedClientException", "InvalidSignatureException", "IncompleteSignatureException", "DecryptionFailure", "InvalidRequestException", "InvalidParameterException"])

/**
 * AWS Secrets Manager `GetSecretValue`, signed here and sent with `fetch`, so it runs on Node and Workers without the
 * AWS SDK. A reference's key is a secret name or ARN, with `#field` to take one string member of a JSON secret. Its
 * version is a version id, or `stage:<label>` such as `stage:AWSPREVIOUS`.
 */
export function createAwsSecretsManagerProvider(options: AwsSecretsManagerProviderOptions): SecretProvider {
  if (!options || typeof options.region !== "string" || !/^[a-z0-9-]{1,32}$/.test(options.region)) throw new ConfigurationError("The AWS Secrets Manager provider needs a region, for example \"eu-west-1\".")
  if ((typeof options.credentials !== "object" || options.credentials === null) && typeof options.credentials !== "function") throw new ConfigurationError("The AWS Secrets Manager provider needs credentials, or a function that returns them.")
  const { region, credentials, encoding } = options
  const url = secretEndpoint(options.endpoint ?? `https://secretsmanager.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`, options, "Secrets Manager")
  if (url.pathname !== "/") throw new ConfigurationError("The Secrets Manager endpoint must not have a path.")
  const name = providerName(options.name, "aws-secrets-manager")
  const http = createSecretHttp(options)
  const timeoutMs = positiveInteger(options.timeoutMs, 5_000, "timeoutMs")
  const now = options.now ?? Date.now

  return Object.freeze({
    async resolve(reference: Parameters<SecretProvider["resolve"]>[0], resolveOptions: Parameters<SecretProvider["resolve"]>[1] = {}): Promise<SecretValue> {
      assertReference(reference, name)
      assertLive(resolveOptions, now())
      const parts = splitKey(reference.key)
      if (!parts) throw new ValidationError("An AWS secret key is a name or ARN, optionally followed by `#field`.")
      const stage = reference.version?.startsWith("stage:") ? reference.version.slice("stage:".length) : undefined
      if (stage === "") throw new ValidationError("An AWS secret version is a version id or `stage:<label>`.")
      const versionId = stage === undefined ? reference.version : undefined
      if (versionId !== undefined && !/^[A-Za-z0-9-]{32,64}$/.test(versionId)) throw new ValidationError("An AWS secret version is a version id of 32 to 64 characters, or `stage:<label>`.")
      const request = JSON.stringify({ SecretId: parts.name, ...(versionId !== undefined ? { VersionId: versionId } : {}), ...(stage !== undefined ? { VersionStage: stage } : {}) })
      const headers = await bounded(resolveOptions, timeoutMs, now, async (signal) => {
        const current = await credential(credentials, signal)
        if (typeof current !== "object" || current === null || typeof current.secretAccessKey !== "string" || current.secretAccessKey === "") throw new ConfigurationError("The AWS credentials need accessKeyId and secretAccessKey.")
        return signSigV4(
          { method: "POST", host: url.host, region, service: "secretsmanager", time: new Date(now()), body: request, headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "secretsmanager.GetSecretValue" } },
          {
            accessKeyId: headerValue(current.accessKeyId, "AWS access key id"),
            secretAccessKey: current.secretAccessKey,
            ...(current.sessionToken !== undefined ? { sessionToken: headerValue(current.sessionToken, "AWS session token") } : {}),
          },
        )
      })
      const { status, body } = await http.send(url.href, { method: "POST", headers, body: request }, resolveOptions)
      const missing = (): NotFoundError => new NotFoundError("The secret was not found in AWS Secrets Manager: the name, field or version is absent.")
      if (status !== 200) {
        const type = field(body, "__type")
        const code = typeof type === "string" ? type.slice(type.lastIndexOf("#") + 1) : ""
        if (code === "ResourceNotFoundException") throw missing()
        if (status === 429 || status >= 500 || RETRY_LATER.has(code)) throw new UnavailableError("AWS Secrets Manager is unavailable or throttling")
        if (status === 401 || status === 403 || REFUSED.has(code)) throw new ConfigurationError("AWS Secrets Manager refused the request. Fix: check the credentials, secretsmanager:GetSecretValue and kms:Decrypt permissions, the region, and that the secret is not scheduled for deletion.")
        throw new ConfigurationError("AWS Secrets Manager refused the request. Fix: check the endpoint, region and reference.")
      }
      const version = field(body, "VersionId")
      if (typeof version !== "string" || version.trim() === "") throw new UnavailableError("AWS Secrets Manager's response has no VersionId")
      if (versionId !== undefined && version !== versionId) throw new UnavailableError("AWS Secrets Manager answered with another version than the one asked for")
      const text = field(body, "SecretString")
      const binary = field(body, "SecretBinary")
      if (typeof binary === "string" && text === undefined) {
        if (parts.member !== undefined) throw new ConfigurationError("The AWS secret is binary, so it has no fields. Fix: remove #field from the key.")
        return createSecretValue({ value: decodeBase64(binary), version })
      }
      if (typeof text !== "string") throw new UnavailableError("AWS Secrets Manager's response has no secret value")
      let value: unknown = text
      if (parts.member !== undefined) {
        let document: unknown
        try { document = JSON.parse(text) } catch { throw new ConfigurationError("The AWS secret is not a JSON object, so it has no fields. Fix: remove #field from the key.") }
        value = field(document, parts.member)
        if (value === undefined) throw missing()
        if (typeof value !== "string") throw new ConfigurationError("The AWS secret field does not hold a string. Fix: store the value as a string.")
      }
      return createSecretValue({ value: encoding?.(reference.key) === "base64" ? decodeBase64(value as string) : (value as string), version })
    },
  })
}
