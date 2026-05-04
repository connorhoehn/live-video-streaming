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

## 🔄 Optional Future Enhancements

1. **Key rotation API**
   - `POST /api/admin/keys/rotate` - generate new keypair
   - Grace period (`KEY_GRACE_PERIOD`) to keep old key valid during rotation
   - Currently: manual rotation via filesystem (add `private-rotation.pem`)

2. **Backwards compatibility flag**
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

RS256 migration is **complete** for production use. Optional enhancements (rotation API, HS256 fallback) can be added incrementally as needed.
