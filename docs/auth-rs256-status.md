# RS256 Auth Migration Status (hub#817)

## ✅ Completed

1. **RS256 default for all token minting**
   - `src/auth/participantTokens.js` - uses RS256 for participant and chat tokens
   - `src/api/channels/chatTokens.js` - delegates to signChat (RS256)

2. **Auto-generate RS256 keypair on first boot**
   - `src/auth/keys.js` - loads from `/etc/jwt-keys/` or generates ephemeral RSA-2048 pair
   - Supports key rotation via `private-*.pem` files

3. **JWKS endpoint**
   - `GET /.well-known/jwks.json` implemented in `src/api/jwks.js`
   - Returns all public keys in JWK format with `kid`, `alg: RS256`, `use: sig`
   - Wired up in `src/app.js:620`

4. **Token verification**
   - `src/auth/participantTokens.js:107` - verifies RS256 signature against public key
   - External services can fetch JWKS and verify tokens independently

## ✅ Completed (continued)

5. **Key rotation API (hub#996)**
   - `POST /api/admin/keys/rotate` — admin-token gated; generates a new
     RS256 keypair, promotes it to active, deprecates the prior kid.
   - `KEY_GRACE_PERIOD` (seconds, default 3600) keeps the deprecated kid
     in JWKS so already-issued tokens keep verifying through the
     transition. Expired deprecations are pruned on each `allPublicKeys()`
     read.
   - Best-effort persistence: writes `private-<kid>.pem` to `JWT_KEY_DIR`
     so the rotation survives pod restart. Read-only / missing dir falls
     back to in-memory rotation with a warning log.
   - Response shape: `{ activeKid, deprecatedKid, gracePeriodSeconds, kids }`.

## 🔄 Optional Future Enhancements

1. **Backwards compatibility flag**
   - `AUTH_ALGORITHM=hs256` env var to fall back to HS256
   - Use case: gradual migration for existing deployments
   - Currently: RS256 is always used

## Testing

```bash
# Start server
npm start

# Mint a token (requires ADMIN_TOKEN)
curl -X POST http://localhost:3001/api/channels/test-channel/chat-tokens \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"userId":"test-user","capabilities":["SEND_MESSAGE"]}'

# Fetch JWKS
curl http://localhost:3001/.well-known/jwks.json

# Verify token against JWKS public key (use jwt.io or library)
```

## Conclusion

RS256 migration is **complete** for production use, including the
rotation API. Optional HS256 fallback can be added incrementally if a
gradual migration scenario surfaces.
