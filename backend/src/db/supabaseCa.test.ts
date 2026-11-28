import { test } from "node:test";
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { SUPABASE_ROOT_CA, SUPABASE_ROOT_CA_SHA256 } from "./supabaseCa.js";

// The pinned root is the one supabaseCa.ts says it is: a byte changed, a
// certificate swapped, or the fingerprint edited alone each fails here.
// eval:tls checks it against what the pooler sends.

test("Supabase's pinned root is Supabase Root 2021 CA, self-signed, a CA, with the fingerprint written beside it", () => {
  const root = new X509Certificate(SUPABASE_ROOT_CA);
  assert.equal(root.fingerprint256, SUPABASE_ROOT_CA_SHA256);
  assert.match(root.subject, /^CN=Supabase Root 2021 CA$/m);
  assert.match(root.subject, /^O=Supabase Inc$/m);
  assert.equal(root.issuer, root.subject, "a root signs itself");
  assert.ok(root.checkIssued(root) && root.verify(root.publicKey), "and its signature is its own");
  assert.equal(root.ca, true);
  assert.equal(new Date(root.validTo).toISOString(), "2031-04-26T10:56:53.000Z");
});

test("exactly one certificate is pinned", () => {
  assert.equal(SUPABASE_ROOT_CA.match(/-----BEGIN CERTIFICATE-----/g)?.length, 1);
  assert.equal(SUPABASE_ROOT_CA.match(/-----END CERTIFICATE-----/g)?.length, 1);
});
