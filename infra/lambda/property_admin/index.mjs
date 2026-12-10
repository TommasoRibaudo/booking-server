/**
 * Placeholder handler for the property admin command (npm run property).
 *
 * Deployed by Terraform on the first apply; CI replaces it with the compiled
 * booking-api/src/propertyAdminHandler.ts via `aws lambda update-function-code`.
 * It reports failure so an invoke can never look like a change was made.
 */
export async function handler(event) {
  console.log(JSON.stringify({ level: "error", message: "property_admin_placeholder_invoked", event }));
  return {
    ok: false,
    error: { code: "not_deployed", message: "Property admin placeholder invoked; the real handler has not been deployed." },
  };
}
