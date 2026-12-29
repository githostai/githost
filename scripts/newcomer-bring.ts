// Somebody whose project is on GitHub, and who has nothing here yet (githost/githost#1180). It's scripts/newcomer.ts as jo,
// on a githost that reaches the real GitHub. Give them the project's address in words, as a person has it in mind:
// sindresorhus/yocto-queue comes whole and quickly, and jimthoburn/github-lfs-example without its large files.
//
//   NEWCOMER=<folder> LOOK_PHONE=1 START=/ SEED_ACCESS=1 node scripts/look.ts --walk scripts/newcomer-bring.ts
//
// scripts/github-relay.ts says what else it takes behind a proxy.
export { default, minutes } from "./newcomer.ts";

export const as = "jo";
