# Security and privacy

## Reporting a vulnerability

Send a private report to **hanif@hanifcarroll.com** with the affected area, reproduction steps, and impact. Please report security issues privately before opening a public issue. Ordinary bugs without sensitive details belong in GitHub Issues.

If a real credential was committed or exposed, revoke or rotate it at the provider first. Rewriting Git history does not revoke leaked keys.

## Security model

- **Fail-closed Cloudflare Access verification:** Every request outside `localhost` (with `DEV_ALLOW_INSECURE=true`) requires a valid Cloudflare Access RS256 JWT (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie). If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing, the Worker returns `403`.
- **Host and origin checks:** Requests must match `APP_HOST` (or `localhost`/`127.0.0.1` locally). Non-GET requests with an `Origin` header must match the request origin.
- **Content Security Policy:** Static HTML responses enforce a strict CSP (`default-src 'self'; script-src 'self'`).
- **Ask AI drawer:** When `DEEPSEEK_API_KEY` is configured as a Worker secret, only the active card, reader excerpt, or lesson context is sent to DeepSeek. Leave `DEEPSEEK_API_KEY` unset to disable the chat endpoint.
