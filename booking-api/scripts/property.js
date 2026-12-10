#!/usr/bin/env node
/**
 * npm run property -- <command> <client> [...]
 *
 * Staff command for homes that follow Smoobu (docs/multi-client/listing-lifecycle-plan.md, 2.5):
 *
 *   status  <client>
 *       The client's homes (live or missing in Smoobu) and the Smoobu listings
 *       that match none of them.
 *
 *   onboard <client> <smoobuApartmentId> --slug CasaJenga --thumbnail https://…
 *           [--name "Casa Jenga"] [--name-es "Casa Jenga"] [--capacity 4]
 *           [--amenities "wifi:100Mbps WiFi,ac,kitchen,pet"] [--parent VillasColibri]
 *       Publishes a Smoobu listing we have never seen as a new home. Name
 *       defaults to the Smoobu name without its [XYZ] prefix, capacity and
 *       amenities to what Smoobu says. Known amenities: bath, kitchen, ac,
 *       parking, wifi, pet, pool; "code:label" sets the label shown.
 *
 *   link    <client> <slug> <smoobuApartmentId>
 *       Attaches a re-added listing to its old home, for when the automatic
 *       re-link couldn't (renamed on re-add, or two homes with that name).
 *
 *   set-parent <client> <slug> <parentSlug|none>
 *       Makes a home a unit of a complex (CasaColibri01 → VillasColibri), or
 *       standalone again with "none". Booking the complex then takes every
 *       unit; booking a unit takes the complex. onboard takes --parent too.
 *
 * Every command takes --dry-run (show what would change) and
 * --env prod|staging|dev (default prod). It invokes the property-admin Lambda,
 * which runs inside the VPC because the database is private, so it needs the
 * AWS CLI signed in to the account. --function and --region override the
 * Lambda name and region.
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const REGIONS = { prod: "us-east-2", staging: "us-east-1", dev: "us-east-1" };

function usage(message) {
  if (message) console.error(`\n${message}`);
  const header = fs.readFileSync(__filename, "utf8").split("*/")[0];
  console.error(header.replace(/^#!.*\n\/\*\*\n?/, "").replace(/^ \* ?/gm, ""));
  process.exit(1);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (key === "dry-run" || key === "help") {
      flags[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) usage(`--${key} needs a value.`);
    flags[key] = value;
    i += 1;
  }
  return { positional, flags };
}

function apartmentId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) usage(`'${value}' isn't a Smoobu apartment id.`);
  return id;
}

function buildEvent({ positional, flags }) {
  const [command, client, ...rest] = positional;
  if (!command || flags.help) usage();
  if (!client) usage("Which client? e.g. kalawala");
  const dryRun = flags["dry-run"] === true;

  switch (command) {
    case "status":
      return { client, command };
    case "onboard": {
      if (rest.length !== 1) usage("onboard needs one Smoobu apartment id.");
      if (!flags.slug || !flags.thumbnail) usage("onboard needs --slug and --thumbnail.");
      const event = { client, command, smoobuApartmentId: apartmentId(rest[0]), slug: flags.slug, thumbnailUrl: flags.thumbnail, dryRun };
      if (flags.name) event.name = flags.name;
      if (flags["name-es"]) event.nameEs = flags["name-es"];
      if (flags.capacity) event.guestCapacity = Number(flags.capacity);
      if (flags.amenities) event.amenities = flags.amenities.split(",");
      if (flags.parent) event.parentSlug = flags.parent;
      return event;
    }
    case "link":
      if (rest.length !== 2) usage("link needs <slug> <smoobuApartmentId>.");
      return { client, command, slug: rest[0], smoobuApartmentId: apartmentId(rest[1]), dryRun };
    case "set-parent":
      if (rest.length !== 2) usage("set-parent needs <slug> <parentSlug|none>.");
      return { client, command, slug: rest[0], parentSlug: rest[1] === "none" ? null : rest[1], dryRun };
    default:
      usage(`Unknown command '${command}'.`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const event = buildEvent(args);
  const env = args.flags.env || "prod";
  if (!REGIONS[env] && !args.flags.region) usage(`Unknown --env '${env}'.`);
  const functionName = args.flags.function || `kalawala-${env}-property-admin`;
  const region = args.flags.region || REGIONS[env];

  // Payload and response go through files: no shell quoting of JSON on Windows.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "property-admin-"));
  const payloadFile = path.join(dir, "event.json");
  const responseFile = path.join(dir, "response.json");
  fs.writeFileSync(payloadFile, JSON.stringify(event));

  console.error(`Invoking ${functionName} (${region})${event.dryRun ? ", dry run" : ""}…`);
  const run = spawnSync(
    "aws",
    [
      "lambda", "invoke",
      "--region", region,
      "--function-name", functionName,
      "--cli-binary-format", "raw-in-base64-out",
      "--payload", `fileb://${payloadFile}`,
      responseFile,
    ],
    { encoding: "utf8", shell: process.platform === "win32" }
  );
  if (run.status !== 0) {
    console.error(run.stderr || run.error?.message || "aws lambda invoke failed.");
    process.exit(1);
  }

  const response = JSON.parse(fs.readFileSync(responseFile, "utf8"));
  fs.rmSync(dir, { recursive: true, force: true });
  if (!response.ok) {
    console.error(`\n✗ ${response.error?.code}: ${response.error?.message}`);
    process.exit(1);
  }
  console.log(JSON.stringify(response.result, null, 2));
}

main();
