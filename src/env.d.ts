// Secrets are set with `wrangler secret put`, so they are not in
// wrangler.jsonc and `wrangler types` cannot see them — the generated Env has
// no field for one. Declaration merging adds it, so env.PROVISION_SECRET is
// typed without pretending it is configuration.

interface Env {
  /**
   * Shared secret for POST /api/provision, which lets another app create a
   * member here and sign them straight in. Set it with:
   *
   *   npx wrangler secret put PROVISION_SECRET
   *
   * While it is unset the endpoint refuses every request, so provisioning is
   * off until someone deliberately turns it on. Anyone holding this can create
   * accounts and obtain a session for them, so it is as powerful as a password
   * reset for the whole site.
   */
  PROVISION_SECRET?: string;
}
