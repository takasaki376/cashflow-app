// Generate wrangler.production.toml (gitignored) from the tracked template,
// substituting real values from environment variables. Used by Cloudflare
// Workers Builds so pushing to main deploys without committing real values
// (database_id, email, AUD, domain) to the public repository.
//
// Required environment variables (set them as build variables/secrets in
// the Cloudflare dashboard: Worker > Settings > Build):
//   CASHFLOW_D1_DATABASE_ID
//   CASHFLOW_ALLOWED_EMAIL
//   CASHFLOW_ACCESS_TEAM_DOMAIN
//   CASHFLOW_ACCESS_AUD
//   CASHFLOW_CUSTOM_DOMAIN
import { readFileSync, writeFileSync } from "node:fs";

const replacements = [
  ["REPLACE_WITH_YOUR_D1_DATABASE_ID", "CASHFLOW_D1_DATABASE_ID"],
  ["you@example.com", "CASHFLOW_ALLOWED_EMAIL"],
  ["yourteam.cloudflareaccess.com", "CASHFLOW_ACCESS_TEAM_DOMAIN"],
  ["REPLACE_WITH_ACCESS_AUD_TAG", "CASHFLOW_ACCESS_AUD"],
  ["cashflow.example.com", "CASHFLOW_CUSTOM_DOMAIN"],
];

const missing = replacements
  .map(([, envName]) => envName)
  .filter((envName) => !process.env[envName]?.trim());

if (missing.length > 0) {
  console.error(
    `Missing build variables: ${missing.join(", ")}. ` +
      "Set them in Cloudflare dashboard (Worker > Settings > Build > Variables and secrets).",
  );
  process.exit(1);
}

let config = readFileSync("wrangler.production.toml.example", "utf8");
for (const [placeholder, envName] of replacements) {
  config = config.replaceAll(placeholder, process.env[envName].trim());
}

writeFileSync("wrangler.production.toml", config);
console.log("Wrote wrangler.production.toml from build variables.");
