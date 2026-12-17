---
"@xonava/core": patch
---

Telemetry redaction no longer redacts numbers under token-count keys such as `maxTokens`, `tokenCount`, `tokensUsed` or `gen_ai.usage.input_tokens`. Every other key containing `token` (`accessToken`, `refresh_token`, `x-api-token`, `tokenizer`...) stays redacted, and a non-number under a token-count key is still redacted.
