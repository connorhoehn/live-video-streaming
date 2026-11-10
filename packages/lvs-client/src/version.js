// Must equal package.json "version" — test/exports-match-typings.test.js
// enforces it. A literal rather than a JSON import so the package stays
// plain ESM that every bundler and Node >=20 loads without import attributes.
export const VERSION = '0.5.1';

/**
 * What the SDK reports to LVS as its version: the `X-LVS-SDK-Version` header
 * on WHIP and the `sdkVersion` query parameter of the stage socket (a browser
 * WebSocket cannot set headers). Shown as `sdkVersion` on the participant
 * resource (GET /api/channels/:arn/participants).
 */
export const SDK_VERSION = `lvs-client/${VERSION}`;

export const SDK_VERSION_HEADER = 'X-LVS-SDK-Version';
