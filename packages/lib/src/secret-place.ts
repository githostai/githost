// One secret, wherever its log is read (githost#1072). A secret has no id but its name, so what tells it from another is
// the name with whose it is, what gets it and its environment: `r12/codespaces/NPM_TOKEN`, `a5/actions/NPM_TOKEN`,
// `r12/actions/NPM_TOKEN/production`. A name never has a slash, and an environment's may.
import type * as Audit from "./audit.ts";

const SECRET_FOR = ["actions", "codespaces", "mods"] as const;
type SecretFor = (typeof SECRET_FOR)[number];

interface SecretPlace {
  readonly on: { readonly kind: "repository" | "account"; readonly id: number };
  readonly for: SecretFor;
  readonly name: string;
  /** The environment it's one of; undefined for a secret of no environment. */
  readonly environment: string | undefined;
}

/** An environment's name is at most 255 characters, as GitHub's is. */
const SECRET_PLACE =
  /^([ra])([1-9]\d{0,15})\/([a-z]+)\/([A-Za-z_]\w{0,254})(?:\/(.{1,255}))?$/su;

const formatSecretPlace = (s: SecretPlace): string =>
  (s.on.kind === "repository" ? "r" : "a") +
  [
    s.on.id,
    s.for,
    s.name,
    ...(s.environment === undefined ? [] : [s.environment]),
  ].join("/");

/** Its parts; undefined where it isn't one. */
function parseSecretPlace(text: string): SecretPlace | undefined {
  const [, scope, id, given, name, environment] = SECRET_PLACE.exec(text) ?? [];
  const gets = SECRET_FOR.find((f) => f === given);
  const owner = Number(id);
  return name === undefined ||
    gets === undefined ||
    !Number.isSafeInteger(owner)
    ? undefined
    : {
        on: { kind: scope === "r" ? "repository" : "account", id: owner },
        for: gets,
        // As every secret's name is kept (secret-names.ts), however an address has it.
        name: name.toUpperCase(),
        environment,
      };
}

/** Whether `entry` is of something that happened to the secret, or to who gets it. */
function isOfSecret(entry: Audit.Entry, s: SecretPlace): boolean {
  const said = entry.after ?? entry.before;
  return (
    (entry.what === "secret" || entry.what === "secret-use") &&
    entry.on.kind === s.on.kind &&
    Number(entry.on.id) === s.on.id &&
    said?.["name"] === s.name &&
    said["for"] === s.for &&
    (said["environment"] ?? undefined) === s.environment
  );
}

export type { SecretPlace as Place };
export {
  formatSecretPlace as format,
  isOfSecret as isOf,
  parseSecretPlace as parse,
};
