/**
 * Which property slugs a client accepts. Mirrors the `properties_slug_format`
 * check (migrations/0027_client_slug_rule.sql).
 *
 * - Kalawala: letters and digits ("Geco", "VillaMar"). Its Spanish calendar
 *   requests may carry an "ES" suffix ("GecoES"), which maps to the same home.
 * - Every other client: lowercase words joined by hyphens ("casa-jenga"),
 *   matching the URLs on its own site. No suffix handling.
 */

import { DEFAULT_CLIENT_ID } from "./clients";

const DEFAULT_CLIENT_SLUG = /^[A-Za-z0-9]+$/;
const HYPHENATED_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidSlugForClient(slug: string, clientId: string): boolean {
  return (clientId === DEFAULT_CLIENT_ID ? DEFAULT_CLIENT_SLUG : HYPHENATED_SLUG).test(slug);
}

/** The slug a calendar request names, with Kalawala's legacy "ES" suffix removed. */
export function canonicalRequestSlug(slug: string, clientId: string): string {
  if (clientId === DEFAULT_CLIENT_ID && slug.endsWith("ES")) {
    return slug.slice(0, -2);
  }
  return slug;
}

export function slugRuleDescription(clientId: string): string {
  return clientId === DEFAULT_CLIENT_ID
    ? "letters and digits only"
    : "lowercase letters and digits, words joined by single hyphens";
}
