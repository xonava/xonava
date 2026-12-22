import { describe, expect, it } from "vitest"
import { signSigV4, type SigV4Request } from "../sigv4"

/**
 * AWS's published Signature Version 4 test suite (the `v4` header cases of awslabs/aws-c-auth,
 * tests/aws-signing-test-suite), for the cases whose path is `/` with no query. The credentials are the suite's public
 * example values.
 */
const EXAMPLE = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }
const BODY_HASH = "9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e"

const request = (method: "GET" | "POST", headers: Record<string, string> = {}, body = ""): SigV4Request => ({
  method, headers, body, host: "example.amazonaws.com", region: "us-east-1", service: "service", time: new Date("2015-08-30T12:36:00.000Z"),
})
const authorization = (signed: string, signature: string): string =>
  `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=${signed}, Signature=${signature}`

describe("Signature Version 4 published vectors", () => {
  it("get-vanilla", async () => {
    const headers = await signSigV4(request("GET"), EXAMPLE)
    expect(headers).toEqual({ "x-amz-date": "20150830T123600Z", authorization: authorization("host;x-amz-date", "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31") })
  })

  it("get-header-value-trim", async () => {
    const headers = await signSigV4(request("GET", { "My-Header1": " value1", "My-Header2": ' "a   b   c"' }), EXAMPLE)
    expect(headers.authorization).toBe(authorization("host;my-header1;my-header2;x-amz-date", "acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736"))
  })

  it("post-x-www-form-urlencoded", async () => {
    const headers = await signSigV4(request("POST", { "content-type": "application/x-www-form-urlencoded", "content-length": "13", "x-amz-content-sha256": BODY_HASH }, "Param1=value1"), EXAMPLE)
    expect(headers.authorization).toBe(authorization("content-length;content-type;host;x-amz-content-sha256;x-amz-date", "d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b"))
  })

  it("post-sts-header-before", async () => {
    const sessionToken = "AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQWLWsKWHGBuFqwAeMicRXmxfpSPfIeoIYRqTflfKD8YUuwthAx7mSEI/qkPpKPi/kMcGdQrmGdeehM4IC1NtBmUpp2wUE8phUZampKsburEDy0KPkyQDYwT7WZ0wq5VSXDvp75YU9HFvlRd8Tx6q6fE8YQcHNVXAkiY9q6d+xo0rKwT38xVqr7ZD0u0iPPkUL64lIZbqBAz+scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA=="
    const headers = await signSigV4(request("POST"), { ...EXAMPLE, sessionToken })
    expect(headers["x-amz-security-token"]).toBe(sessionToken)
    expect(headers.authorization).toBe(authorization("host;x-amz-date;x-amz-security-token", "85d96828115b5dc0cfc3bd16ad9e210dd772bbebba041836c64533a82be05ead"))
  })

  it.each([
    ["post-vanilla", {}, "host;x-amz-date", "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b"],
    ["post-header-key-sort", { "My-Header1": "value1" }, "host;my-header1;x-amz-date", "c5410059b04c1ee005303aed430f6e6645f61f4dc9e1461ec8f8916fdf18852c"],
    ["post-header-value-case", { "My-Header1": "VALUE1" }, "host;my-header1;x-amz-date", "cdbc9802e29d2942e5e10b5bccfdd67c5f22c7c4e8ae67b53629efa58b974b7d"],
  ])("%s", async (_, headers, signed, signature) => {
    expect((await signSigV4(request("POST", headers as Record<string, string>), EXAMPLE)).authorization).toBe(authorization(signed, signature))
  })

  it("post-x-www-form-urlencoded-parameters", async () => {
    const headers = await signSigV4(request("POST", { "content-type": "application/x-www-form-urlencoded; charset=utf-8", "content-length": "13", "x-amz-content-sha256": BODY_HASH }, "Param1=value1"), EXAMPLE)
    expect(headers.authorization).toBe(authorization("content-length;content-type;host;x-amz-content-sha256;x-amz-date", "328d1b9eaadca9f5818ef05e8392801e091653bafec24fcab71e7344e7f51422"))
  })
})
