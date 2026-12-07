# Documentation

This folder is only for VULN assessments.

**Last updated:** 2026-12-07. Remediation of the findings is tracked in [`SECURITY_CHECKLIST.md`](./SECURITY_CHECKLIST.md). Most High and Medium items from both assessments are fixed: rate limiting, 64 KB body limits, activation codes, username/password policy, session and gateway caps, gateway expiry/revocation/rotation, transactional writes, composite deduplication and authenticated `/health`. Open items are mainly hygiene and device-side work: security headers, structured logging, device-scoped credentials, Pico W TLS and least-privilege database access.

## Honorable mention

ALL assessment have been done by AI
- Mistral Large 4 (high)
- Arena.ai (agent mode)

All tests were done on commit f9c6f34118b3f524a9e4f086ad1bee31f81188aa

## How were the tests done?

Arena.ai cloned the repo to his local env and did all tests with inside knowledge. He knew the sourcecode.
> Arena-assessment.md

Mistral Used wrangler dev server, with the actual TiDB and D1 sql databases connected. He went in blind and did not review the sourcecode beforehand.
> Misteral-assessment.md

For both tests, all endpoints (register, login, etc.) were enabled.

## Assessment summary

Both assessments identified weaknesses in the authentication and operational security of the MITM-server. Neither assessment found evidence of SQL injection or straightforward token forgery.

### Arena.ai (white-box assessment)

Arena performed a source-code review followed by dynamic testing against a local reproduction of the Worker.

- 3 High, 10 Medium and 12 Low/Informational findings.
- Identified missing credential expiry and revocation, username enumeration, unbounded request bodies and missing input validation.
- Found potential partial database writes and deduplication race conditions.
- Confirmed that parameterized SQL queries, token generation and ownership checks held up against the tested attacks.
- Considered brute-force protection and scrypt CPU exhaustion acceptable only if Cloudflare rate limiting is configured.

### Mistral Large 4 (black-box assessment)

Mistral tested the running development Worker through HTTP requests without reviewing its source code.

- Identified 1 Critical, 2 High and 2 Medium/Low findings.
- Found that user tokens could be used to obtain hub tokens, indicating a potential privilege-escalation vulnerability.
- Identified registration-gate inconsistencies and username enumeration through response timing.
- Found no rate limiting during approximately 200 login attempts.
- Confirmed that tested SQL injection, token forgery and path traversal attempts were unsuccessful.

### Combined conclusion

The assessments agree that the SQL injection protections and opaque token design performed well. However, authentication and authorization require further attention.

The most significant finding is Mistral's reported user-to-hub token escalation, which requires independent verification. Arena additionally identified weaknesses in request validation, database consistency and credential lifecycle management.

The findings are based on development-environment testing and should not be interpreted as proof of production security. Arena's database schema was partially inferred, while Mistral's findings were based exclusively on observable HTTP behaviour.

These reports serve as vulnerability assessments and a starting point for further verification and remediation.

---

Note: Mistral's F3 is a false positive, not a vulnerability.

Mediaan voor time based attacks langzamer laten gaan met gemiddelde.