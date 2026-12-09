# Edge, sessions and MFA runbook (Phase P1)

> **Verification status.** Everything under "API behaviour" is covered by automated tests in this repository.
> Everything under "Cloudflare" is **not verified**: it cannot be tested from CI. Apply it to staging first and
> check each item in the "Edge checks" list. Rule syntax follows Cloudflare's documented expression language;
> confirm names in the dashboard before saving.

## Rollout order (each step is independently reversible)

1. Deploy with `POLICY_MODE=audit`. Watch logs for `policy.would_deny` for a few days. Fix or declare those routes.
2. Set `MFA_ENCRYPTION_KEY`. Staff may now enroll voluntarily (`POST /v1/auth/mfa/enroll/start` → `confirm`).
3. Ship the web app (cookie sessions through the `/api` proxy). Set `API_PROXY_TARGET` on the web service.
4. Set `POLICY_MODE=enforce` and `POLICY_FAIL_ON_UNDECLARED=true`.
5. When every staff account has enrolled, set `MFA_ENFORCE_FROM` to a date. After that date staff cannot sign in
   without MFA, and the legacy `POST /auth/login` refuses them.
6. Turn off the legacy token login for everyone: flag `auth.legacy_token_login` = false (see kill-switches runbook).
7. Put Cloudflare in front, then set `ORIGIN_SHARED_SECRET` (below).

Rollback: `POLICY_MODE=audit` or `off`; clear `MFA_ENFORCE_FROM`; re-enable the flag. No data migration to undo
(tables `Session`, `MfaCredential`, `MfaRecoveryCode` are additive).

## API behaviour

* Browser auth: `POST /v1/auth/login` sets `fe_access` (10 min, httpOnly), `fe_refresh` (httpOnly) and `fe_csrf`
  (readable). In secure mode names carry the `__Host-` prefix. State-changing cookie-authenticated requests need
  `x-csrf-token` equal to the `fe_csrf` cookie. Bearer-token clients are unaffected.
* `POST /v1/auth/refresh` rotates the refresh token. Presenting an already-rotated token (outside
  `REFRESH_REUSE_GRACE_MS`) revokes the whole session family.
* `POST /v1/auth/logout` revokes this session; `/logout-all` revokes every session of the user.
* Password reset revokes all sessions of that user.
* Login outcomes: `authenticated`, `mfa_required` (send `mfaToken` + code to `/v1/auth/mfa/verify`; a recovery code
  works once), `mfa_enrollment_required` (staff after `MFA_ENFORCE_FROM`).

### Locked-out staff member (lost phone and recovery codes)

Verify identity out of band, then, in a `psql` session on the production database:

```sql
BEGIN;
DELETE FROM "MfaRecoveryCode" WHERE "userId" = '<user id>';
DELETE FROM "MfaCredential"   WHERE "userId" = '<user id>';
UPDATE "Session" SET "revokedAt" = now() WHERE "userId" = '<user id>' AND "revokedAt" IS NULL;
COMMIT;
```

The user signs in with their password and enrolls again. Record the reset in your incident log.

## Cloudflare (not verified)

Terraform is deliberately not used yet: three rules do not justify state management. Create these by hand, record
the rule IDs here, and revisit when there are more than ~10.

**Proxy:** DNS records for the web and API hostnames proxied (orange cloud), SSL mode *Full (strict)*.

**Rate limiting rules** (Security → WAF → Rate limiting rules; counted per IP):

| Name | Expression | Limit | Action |
|------|-----------|-------|--------|
| auth | `http.request.method eq "POST" and starts_with(http.request.uri.path, "/api/v1/auth/")` | 20 / 1 min | Block 10 min |
| public-writes | `http.request.method eq "POST" and (http.request.uri.path in {"/api/orders" "/api/reservations"})` | 30 / 1 min | Managed challenge |
| general | `starts_with(http.request.uri.path, "/api/")` | 600 / 1 min | Managed challenge |

The API enforces its own, tighter limits too (per IP and per account), so the edge is the outer ring, not the only one.

**Origin lock.** Cloudflare *Transform Rules → Modify Request Header*: set `x-origin-secret` to the value of
`ORIGIN_SHARED_SECRET` for the API hostname. Then set `ORIGIN_SHARED_SECRET` on the API. Caveats:

* The web app's `/api` rewrite runs on the web server and does **not** add that header. If the web service proxies
  to the API directly, point `API_PROXY_TARGET` at the API's Cloudflare-proxied hostname (so the transform rule applies),
  or leave `ORIGIN_SHARED_SECRET` unset until you do.
* `/health*` stays reachable without the secret for platform probes.
* Set `TRUST_PROXY=2` behind Render + Cloudflare so `req.ip` is the visitor; verify with a request to
  `/v1/auth/me` and check the logged IP.

### Edge checks (run on staging, tick off)

- [ ] Direct request to the Render URL without the header returns 403; with the header returns 200.
- [ ] Through Cloudflare, `/api/v1/auth/login` succeeds and cookies are set with `Secure` and `__Host-` prefixes.
- [ ] 25 rapid POSTs to `/api/v1/auth/login` end in 429/block from Cloudflare.
- [ ] Rate limiting by the API itself still sees distinct client IPs (not one shared IP).
