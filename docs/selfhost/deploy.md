---
title: Deploying
description: "Deploying githost to your own Cloudflare account with pnpm selfhost, step by step; then what an instance runs, what limits it, what it costs, and plans and billing."
order: 2
---

# Deploying

`pnpm selfhost` deploys githost to a Cloudflare account of yours, as one instance under one
hostname. It creates what the instance needs (D1 databases, R2 buckets, KV namespaces, queues, an
API token for R2), builds and pushes the container images the account doesn't have yet, makes the
instance's keys, and deploys the nine Workers.

This page is the steps, then reference: the command's flags, what to check before and
after, what an instance runs, its limits and cost, and plans and billing.

## What you need

- **Node 24.15 or later in the 24 line, or Node 26.** Node 25 isn't supported.
- **pnpm 12.29.0**, through corepack, which reads the version from `package.json`. Node 24 has
  corepack; Node 26 doesn't, so install it first with `npm install --global corepack`.
  Any pnpm 12.29.0 already on your `PATH` does as well, in place of corepack, which helps where
  npm's global folder isn't yours to write (Homebrew's, say).
- **Rust, stable, with the `wasm32-unknown-unknown` target.** Install it with
  [rustup](https://rustup.rs), then `rustup target add wasm32-unknown-unknown`. `cargo` has to be on
  your `PATH` before `pnpm install`, which runs `cargo fetch`. The deploy builds two WebAssembly
  modules for the `git` and `repo` Workers with it; nothing else of githost's Rust is built on your
  machine.
- **Docker, running, with buildx** (`docker info` and `docker buildx version` both work), able to build
  `linux/amd64` images. On an ARM machine that's emulation, which Docker Desktop has. The deploy builds
  its images (the git engine, the workflow runner, agents' containers and the rest) and pushes them to
  your account's Cloudflare registry. It builds an image only when the registry doesn't have it yet for
  the source it's made from, so the first deploy builds all of them and later ones only what changed.
  The images are the account's, not the instance's: every instance in the account shares one repository
  for each, `githost-<key>`, tagged by a hash of its sources, so a second instance at the same commit
  builds nothing. Their base images come from Docker Hub, and the devcontainer bases (below) from
  mcr.microsoft.com; neither needs signing in. Agents' containers also come in five more images, one on
  each of Microsoft's common devcontainer bases (`base`, `typescript-node`, `python`, `rust` and `go`),
  for repositories whose `devcontainer.json` names one. They're built the same way, tagged by their
  sources and the base's current digest, so a later deploy builds one again when its base has moved. A
  deploy with `--keep-images` builds none of them and doesn't ask mcr.microsoft.com: it takes the newest
  built for its sources, and one the registry hasn't got is left out (the deploy says so, and agents that
  would run on it start on githost's own image), unless `--new-images` names it, which fails.
  Before it uploads anything, the deploy asks Cloudflare to get each new image ready to run, and waits up
  to ten minutes. A devcontainer image that isn't ready by then is left out in the same way. For any other
  image, or one that `--new-images` names, the deploy stops there with nothing uploaded, and running it
  again tries again.
- **A Cloudflare account on the Workers Paid plan** (Containers need it), with R2 enabled (the R2
  page in the dashboard, once).
- **A domain that's a zone on that account**, active on Cloudflare's nameservers. The instance
  answers at a hostname in it, `<host>`, and at `www.<host>`, `api.<host>` and `mcp.<host>`. None of
  the four may have a DNS record yet, or belong to another Worker. Every deploy checks, and stops before it
  changes anything if one isn't free or the instance's own already.
- **A few GB of disk** for the checkout, its packages, the Rust toolchain and build, and more for
  Docker's images and build cache.

## Steps

1. **Clone githost.**

   ```sh
   git clone https://githost.ai/githost/githost.git
   cd githost
   ```

2. **Install pnpm and the packages.**

   ```sh
   corepack enable pnpm
   pnpm install --frozen-lockfile
   ```

   If `corepack enable` can't write to Node's directory, give it one on your `PATH`:
   `corepack enable --install-directory ~/bin pnpm`. Don't run `pnpm build`: it builds the native
   engine and runner, which a deploy doesn't use (they ship as images), and takes a long time.

3. **Sign `cf` in to your account,** in the auth profile `pnpm selfhost` uses, `githost`:

   ```sh
   pnpm exec cf auth create githost
   ```

   It opens a browser to sign in. Every `pnpm selfhost` call goes through this profile, which keeps
   githost's sign-in apart from any other `cf` or `wrangler` login. To use another profile, set
   `CLOUDFLARE_AUTH_PROFILE` to its name.

4. **Register at least one sign-in provider,** and put its client id and secret in the secrets
   folder. `pnpm selfhost` stops without one: an instance nobody can sign in to
   can't be claimed. [Sign-in](signin.md#registering-githost-with-each-provider) has the steps for
   GitHub, Google and OpenID Connect providers. The callback URL is
   `https://<host>/signin/github/callback` (or `google`, `oidc`). For GitHub:

   ```sh
   mkdir -p -m 700 ~/.config/githost/secrets
   cat > ~/.config/githost/secrets/githost-auth.prod.env <<'END'
   GITHUB_CLIENT_ID=…
   GITHUB_CLIENT_SECRET=…
   END
   chmod 600 ~/.config/githost/secrets/githost-auth.prod.env
   ```

   The folder is `$XDG_CONFIG_HOME/githost/secrets` when `XDG_CONFIG_HOME` is set, or the one
   `--secrets-dir` names. It can't be inside the checkout.

   An OpenID Connect provider also needs its issuer, which isn't a secret: set `signin.oidc.issuer`
   (and `signin.oidc.name` for the button) in `githost.config.jsonc`, as
   [Sign-in](signin.md) says.

5. **Deploy.** Choose the hostname and a prefix for the instance's resource and Worker names
   (lowercase letters, digits and dashes, starting with a letter):

   ```sh
   pnpm selfhost --host git.example.com --prefix gh --env prod
   ```

   It finds the account holding the host's zone, creates the databases, buckets, namespaces and queues
   that are missing, and builds the images it doesn't have yet, which can take a long time, longest under emulation.
   It keeps the instance's keys and its own values in the secrets folder (`githost-system.prod.env`;
   keep a copy: a new key can't open what the old one sealed). Then it builds every Worker, applies the
   D1 migrations, uploads the Workers leaves first, and says which commit each one serves. The
   migrations print `Using fallback value in non-interactive context: yes` for each database; that's
   `cf` answering its own question, and harmless. If a run is cut off partway, run it again: it finds
   what the first made and carries on.

   **If the account already uses one of those names** for something that isn't githost's, such as a bucket with your own
   files in it, it stops before it changes anything and lists all of them. Take another prefix, and they stay as they are.
   Only if githost may have them, run it again with the `--include` it prints: githost then writes into them and deletes
   old files there, and removing the instance deletes them.

   A new hostname's certificate can take some minutes to be issued. Until it is, that hostname
   fails the TLS handshake (`sslv3 alert handshake failure`, or the browser's equivalent) rather
   than answering with an error page; `<host>` itself may answer while `api.`, `www.` and `mcp.`
   still fail. Wait and try again.

6. **Claim the administrator account.** The deploy ends with a one-time link,
   `https://<host>/join/claim?code=…`. Open it and sign in with the provider from step 4: that
   account becomes the instance's administrator. Anyone with the link can claim it, once. The code
   is `ADMIN_CLAIM` in `githost-system.prod.env` if you need the link again before it's used.

7. **Choose who may join,** at **Settings → Instance sign-in**: invite only (the default), people
   with an address at your domains, or anyone. Add or change providers as [Sign-in](signin.md) says,
   and rerun step 5 to apply them.

To see it work, make a repository (**New repository**, [Repositories](../using/repositories.md)),
make a token at **Settings → Tokens** ([Access](../using/access.md); a token is git's password), and
push to it and clone it back.

Rerunning step 5 deploys the checkout as it is, with the keys it kept. It assumes nothing about what
the instance ran before: [Upgrading](upgrading.md) says what that means for storage.

## Removing an instance

```sh
pnpm selfhost --remove --host git.example.com --prefix gh
```

lists everything the instance has in the account, with how many files each bucket holds and the names of a few, and
removes nothing. To remove it, name the prefix again:

```sh
pnpm selfhost --remove --host git.example.com --prefix gh --confirm gh
```

This deletes every repository, account and setting the instance holds, and nothing brings them back, so
[export](data.md#export-one-repository) or clone what you want to keep first. It removes the Workers (their custom domains and DNS records go with
them), the container applications, the queues, the D1 databases, the KV namespaces, the instance's
R2 buckets (emptied first, since R2 won't delete a bucket that holds anything) and the R2 API token.
It needs
neither the secrets folder nor the settings file: `--host` only finds the account. If Cloudflare
refuses something, it says what's still there, and the same command picks up where it stopped.

If no githost database is there under the prefix, whatever holds something may be yours and not githost's. Then it lists
those and removes nothing until you name them too, with `--include`.

engine and hooks bind api, which reaches both of them in turn, and Cloudflare refuses to delete either of two
Workers bound to each other. So before deleting anything, removal uploads engine and hooks once more without
their api binding. It builds them from the
instance file the last deploy from the same checkout wrote, under `.cloudflare/selfhost-system/<host>/`. Without
that file it says so and relies on the delete's own force flag, which Cloudflare says deletes a Worker even
when others bind it.

On a fresh instance the deploy does the reverse. engine and hooks go up first without the api binding, then
api, then each of them again with it.

Another instance in the same account keeps everything, even one whose prefix begins with this one's
(`gh-test` beside `gh`). Removal deletes only the names a deploy or a [trial](#a-trial-instance) makes. Any
other name under the prefix, it lists and leaves in place.

The instance's secrets folder files (`githost-system.<env>.env` holds its keys) are yours to delete
once you no longer need what they open.

The container images stay: they're the account's, shared by every instance in it
([What you need](#what-you-need)). [Deleting old images](#deleting-old-images) clears the ones nothing uses anymore.

## Deleting old images

Every change to an image adds one to the account's registry, and Cloudflare documents a limit of 50 GB of images for an
account. This lists the ones nothing needs, and deletes nothing:

```sh
CLOUDFLARE_ACCOUNT_ID=<the account's id> node scripts/selfhost/prune-images.ts
```

With `--delete` it deletes them, which can't be undone. It keeps every image that:

- a Worker in the account serves, or that one of its last 10 versions names;
- a container is running now;
- a saved container disk was made from, since the disk can't start without it;
- was made in the last seven days.

It reads all of that across the whole account, so it's safe with several instances in it, and if any of it can't be read
it deletes nothing. It also deletes nothing while something in use has no tag in the registry, and says what. It touches
only githost's own tags. Run one at a time, and never with `--delete` while a deploy is running.
Deploying an older githost builds its images again, as a first deploy does.

## Deleted codespaces' disks

When someone deletes a codespace, githost lets go of its saved disk at once: nothing can start it again. Only the
sign-in you deploy with can delete it from Cloudflare, so every deploy does that as its last step and says how many went.
A disk let go of in the last ten minutes waits for the next deploy, and one that's never removed goes by itself 30 days
after it was saved or last started.

If you deploy less often than you'd like those files gone, run the same step on a schedule:

```sh
CLOUDFLARE_ACCOUNT_ID=<the account's id> node scripts/selfhost/remove-disks.ts --bucket <prefix>-folders --delete
```

Without `--delete` it says what it would remove. It removes only the disks githost has let go of, and names each with its
codespace and why it was let go of: its person deleted the codespace, it went unused for as long as it's kept, its
person's access to the repository ended, or a newer save took the disk's place. A disk whose entry doesn't say why is left and named, so you can look into it: a deleted disk
can't be brought back, and one that's left goes by itself after those 30 days.

## A trial instance

To try a deploy without touching the instance people use, put a second one beside it:

```sh
node scripts/trial/up.ts --host trial.example.com --prefix trial
```

It deploys the checkout with a sign-in provider of its own, at `signin.<host>`, so there's nothing to register with GitHub or
Google, and claims the administrator, `operator`. Anyone with the provider's passphrase can sign in as anyone, so keep the
trial's folder, `~/.config/githost/<prefix>`, as private as what you put on the trial.

- **Before it goes up:** the trial shares the account's images, its registry and Cloudflare's limit on API calls with the
  instance people use, so don't put one up, or load it, during a deploy. Tell whoever deploys that instance when it goes up
  and when it's gone.
- **To build no images,** deploy a commit whose images the registry has already, such as the one the instance people use
  runs. At any other commit, Docker builds what's missing here, which takes several GB of disk. `deploy.out` in the trial's
  folder says which images it's building.
- **If it stops on a TLS handshake failure,** the certificate for its new hostname hasn't been made yet. Wait a few minutes
  and run the same command again.
- **To see what it used,** run `scripts/trial/usage.ts` ([Cost](#what-an-instance-used)). For each of the trial's Workers, it
  also has how requests ended (`success`, or such as `exceededMemory` or `exceededResources`) and the most memory in use at
  the end of one. A [push hook](#push-hooks-run-in-the-worker-loader) runs in a Dynamic Worker of its own, so don't take
  `<prefix>-hooks`' memory for the hook's. Cloudflare's figures run a few minutes behind.
- **When you're done,** [remove it](#removing-an-instance), which takes the sign-in provider too. Then list what it has once
  more, with `--remove` and no `--confirm`. That should find nothing. A Worker you put beside it yourself under another
  prefix isn't in that list. Delete the folder last.

To see an instance as people far from it do, give a new trial `--directory-in` with one of D1's location hints (`wnam`, `enam`,
`weur`, `eeur`, `apac` or `oc`). Its directory's primary goes there, so a reader here is answered by
[a read replica](#read-replicas).

To rehearse [giving an instance another's address](#giving-an-instance-another-ones-address), put up two trials and let the
second one's sign-in work at the first one's address too: `--also-at <the first one's host>`. `--saved-keys-from <folder>`
passes on to `pnpm selfhost` ([below](#giving-an-instance-another-ones-address)).

## `pnpm selfhost`'s flags

| Flag                           | What                                                                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--host <hostname>`            | Required. The instance's hostname, in a zone on the account.                                                                                                                                                 |
| `--prefix <name>`              | Required. Names its Workers (`<prefix>-web`, …) and resources (`<prefix>-packs`, …).                                                                                                                         |
| `--env prod`                   | `prod` (the default) or `staging`: which files in the secrets folder it reads and keeps, `githost-auth.<env>.env` (sign-in providers, and Stripe's secrets if billing is on) and `githost-system.<env>.env`. |
| `--secrets-dir <dir>`          | The secrets folder, outside the checkout. Default `~/.config/githost/secrets`.                                                                                                                               |
| `--config <file>`              | The settings file. Default `githost.config.jsonc` at the checkout's root (gitignored; optional).                                                                                                             |
| `--keep-live`                  | Deploys over a live instance without the secrets folder: each Worker keeps the secrets and settings it has. A secret new in this version is refused by name, and needs a deploy from the secrets folder.     |
| `--keep-images`                | With `--keep-live`: keeps the container images that are running.                                                                                                                                             |
| `--new-images <keys>`          | With `--keep-images`: the images to take from this commit instead, such as `engine,runner`. They have to be in the account's registry already.                                                               |
| `--keep-disks`                 | Leaves [deleted codespaces' disks](#deleted-codespaces-disks) where they are this time. The next deploy without it removes them.                                                                             |
| `--new-signing-keys`           | Replaces the keys the Workers sign with ([below](#replacing-the-signing-keys)).                                                                                                                              |
| `--acceptance`                 | Also makes `ACCEPTANCE_TOKEN`, which githost's own acceptance tests use.                                                                                                                                     |
| `--remove`                     | Lists the instance's Workers and resources; with `--confirm <prefix>`, deletes them ([above](#removing-an-instance)).                                                                                        |
| `--confirm <prefix>`           | With `--remove`, the prefix again: deletes what it lists. With `--take-address-from`, the instance that stops.                                                                                               |
| `--include <names>`            | Uses, or with `--remove` deletes, what's under these names though it doesn't look like githost's, such as `gh-packs,gh-web`. The run that stops for them prints it.                                          |
| `--take-address-from <prefix>` | Gives this instance the address `--host` names, which that instance has now ([below](#giving-an-instance-another-ones-address)). Without `--confirm` it only looks.                                          |
| `--undo`                       | With `--take-address-from`: gives the address back.                                                                                                                                                          |
| `--saved-keys-from <dir>`      | On an instance's first deploy: takes the key that opens people's saved keys and Codespaces secrets from another instance's secrets folder ([below](#giving-an-instance-another-ones-address)).               |

`githost.config.jsonc` holds the settings that aren't secrets: `signin` ([Sign-in](signin.md)),
`vars` (Worker settings by name, such as `PLANS`; each goes to the Workers that declare it), and
`accountId`, which makes a run stop if the host's zone is on another account, and `readReplicas` ([below](#read-replicas)).

## Before a deploy

The deploy checks none of this for you:

- **See what it would change,** from a checkout of the commit you're about to deploy. This prints the commits since the one
  the instance runs, each new migration, the routes that came and went, and whether answers githost keeps may be out of date after. It fails if a migration's number means something
  else on the instance, since every object that recorded the old one would then refuse to start:

  ```sh
  node scripts/selfhost/compare.ts githost.example.com
  ```

- **Read every migration it lists.** A new table or column is safe. One that drops or rebuilds a table needs a second look,
  since [nothing goes back by itself](#sign-in-checked).
- **Run one deploy at a time.** Two at once can leave the Workers on different versions.
- **If the instance is already misbehaving, check that a push works first.** Otherwise the deploy gets the blame for an
  outage of Cloudflare's.
- **Note the time.** A D1 database can go back to [any moment of the last 30 days](data.md#on-a-bad-day), and so can each
  repository and account.

A deploy that damages stored data isn't undone by deploying the older version. The way back is a version with the fault
fixed, and then taking what was damaged [back to just before](data.md#on-a-bad-day), one repository, account or database at
a time.

## Scripted clients

Cloudflare's Browser Integrity Check refuses some scripted clients (Python's urllib, for one) before
githost sees the request. githost is an API and git host and limits each address and credential itself,
so every deploy turns the zone's Browser Integrity Check off. Turning it back on in the dashboard lasts until
the next deploy.

## Sign-in, checked

If git on the machine you deploy from holds a credential for the instance, the deploy asks whether sign-in works,
before it uploads anything and after each Worker's upload. With that token it asks `GET /api/v3/user` and MCP's `whoami`,
then reads one of the account's repositories through MCP and with `git ls-remote`, since a Worker given the wrong keys
can refuse every repository call while `/api/v3/user` still answers. It doesn't push. If the account has no repository it
can read, the deploy says so and asks the first two.

A failure is asked again after 15 seconds, and two in a row mean sign-in is broken. If the token is already refused
before anything is uploaded, the deploy says so and goes on without the check.

**Nothing goes back by itself.** Objects migrate as soon as they wake on new code, and older code may not read what they
then hold, so a deploy is mended by the next one:

- **An upload that fails** stops the deploy, which says which Workers are on which version. Run the same command again
  once what it reports is fixed.
- **Sign-in that fails after an upload** is said at once, and the other Workers still go up, so the instance ends on one
  version. If it still fails after the last, the output says `SIGN-IN IS BROKEN` and the deploy fails. The instance is
  live on the new commit, and **nobody may be able to sign in until you deploy a commit that mends it.** Have a way to
  reach whoever can help that doesn't need the instance. It may also be the deploying account's alone (suspended, its
  token revoked): sign in as another to tell.

The deploy ends as soon as the last Worker is up and sign-in works. For about five minutes after that, Durable Objects
move to the new code one by one, so a fault that only the new code has can show later than the deploy's end.

If the machine running a deploy is cut off, run the same command again: every Worker goes up again, what's already up
unchanged. When Cloudflare's API refuses a command for too many calls, the deploy waits as long as Cloudflare says, at
most five minutes, and asks once more. A second refusal stops it, since something else is using the API.

If the build says a Rust crate is missing, run `cargo fetch --locked`: `pnpm install` skips it when the packages haven't
changed.

## After a deploy

The deploy asks only whether [sign-in works](#sign-in-checked). Look at the rest yourself:

- **The version:** Settings › Instance › Version, or `githost_version` at `/api/v3/meta`. The page also says [when there's a newer one](upgrading.md#hear-of-a-newer-version).
- **A push to a new repository,** in the first five minutes and again once the objects have moved. Pushes have failed
  while the front page, clones and sign-in all worked.
- **The site,** signed out and signed in, and a `git clone`.
- **The logs,** right after, half an hour on and a few hours on, since a quiet log says little until someone has used the
  part that changed. This says, for each Worker, which version serves, when an earlier one last answered, and its errors
  since the time you noted:

  ```sh
  node scripts/selfhost/after.ts --host githost.example.com --prefix <prefix> --since 2026-12-23T16:08:00Z
  ```

  The logs leave out each request's headers, which hold tokens and cookies. Keep it that way
  (`invocationLogs: false` in `config/worker-config.ts`).

**Pages that are open keep the version they were loaded with** until they're loaded again. So that they go on working, each
deploy uploads the scripts and styles of earlier versions beside the new ones, for a week after they were last used. It
fetches them from your live site, which lists what it serves at `/scripts.json`. The first deploy with this in it finds
no list, so it keeps none. If a fix is one people need at once, tell them to reload.

**How long it takes.** githost.ai's deploys on December 18, 2026 took about ten minutes to build and two and a half to
upload. A first deploy from an ARM Mac took about 35 minutes, 30 of them building the images under emulation (three images then).

## Recording each deploy

A deploy can record itself as a deployment on a repository, a githost one or a GitHub one. It shows on
that repository's **Deployments** page, from its start to how it ended
([Deployments](../using/repositories.md#deployments)). It's off unless you give both of these in the
deploy's environment:

```sh
export GITHOST_DEPLOYMENTS_REPO=https://githost.example.com/you/githost   # the repository's address
export GITHOST_DEPLOYMENTS_TOKEN=…                                         # may write deployments there
export GITHOST_DEPLOY_LABEL=12                                              # optional: what you call this deploy
```

Give it a token that may only write deployments on that one repository. On githost, that's a
[fine-grained token](../using/access.md#personal-access-tokens-pats) of yours for that repository alone, with
`deployments: write`. If you give it an end date, renew it before then, or the deploys after it go unrecorded.

The deployment is of the checkout's full commit, in an environment named for the host, made once the deploy
starts changing anything. It's `in_progress` while the deploy runs, then `success` once every Worker serves
the new version (with how many images were new, kept and left out), or `failure` with the step it stopped at.
A success marks the deploy before it inactive. Going back is a deploy of an earlier commit, recorded like any
other. The commit has to be on that repository, the one `GITHOST_DEPLOYMENTS_REPO` names, and not only on another copy of it: push what you deploy there first, and check with `git ls-remote <its address> <your ref>`. Otherwise it's refused (`422 No ref found`) and the deploy goes on unrecorded.

A deploy never fails or waits for long because of its record. Each call has a ten-second timeout, and a refusal
or a failure is a warning in the deploy's output. If the deploy is stopped from outside (Ctrl-C, a closed
terminal), its deployment stays `in_progress` until the next one marks it inactive.

## What runs

Eight Workers, `<prefix>-web`, `-api`, `-mcp`, `-git`, `-auth`, `-repo`, `-hooks` and `-engine`.
`web` answers at `<host>` and `www.<host>`, `api` at `api.<host>`, and `mcp` at `<host>/mcp`.
`mcp.<host>/mcp` answers too, for clients set up with that address.
[ARCHITECTURE.md](../../ARCHITECTURE.md#the-nine-workers) says what each does and who may call whom.
Beside them:

| What                                                             | Where it's kept                                                               |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Accounts, repositories, organizations, inboxes, sessions         | Durable Objects with SQLite, one for each account, repository, and so on      |
| The directory of names, public facts, and sign-in                | Three D1 databases: `<prefix>-directory`, `<prefix>-facts`, `<prefix>-signin` |
| Git packs, archives, release assets, workflow logs and artifacts | The R2 bucket `<prefix>-packs`                                                |
| Session transcripts                                              | The R2 bucket `<prefix>-transcripts`                                          |
| Rendered pages and code reads that never change                  | KV                                                                            |
| Work between Workers                                             | Queues, with one dead-letter queue, `<prefix>-dead`                           |
| The git engine, and what runs workflows                          | Containers                                                                    |

An API token too, `<prefix>-packs-s3`, which signs links to the packs bucket. Cloudflare can list it as never used,
because signing a link doesn't count as use. Imports and CI logs need it, so don't delete it.

### Read replicas

Almost every page and API call reads the directory. A deploy turns on D1's read replicas for `<prefix>-directory`, so a reader far from the databases' region is answered from a copy near them. They cost nothing beyond
the rows read. A copy can be a moment behind; githost reads the primary wherever a read has to see a write just made,
such as a repository just created. `<prefix>-signin` stays on its primary alone, since signing in writes there anyway, and so does `<prefix>-facts`.

To keep them off, set `"readReplicas": false` in `githost.config.jsonc` and deploy. Every deploy applies the setting.
Turning them off can take some hours to finish, so it isn't a quick way back.

### The packs bucket's rules

githost deletes what it writes to R2 once it has been used. Four lifecycle rules on the packs bucket catch what that
misses. `pnpm selfhost` puts them there, and keeps any others the bucket has:

- **`expire-fetch-tmp`** expires `tmp/` after 1 day. That covers archives the engine builds (a
  cache it rebuilds when one is gone) and an import's object whose delete failed.
- **`expire-flights`** expires `flights/` after 1 day, and aborts unfinished uploads there after a day too. That covers the
  parts of a clone when an engine restarts before deleting them.
- **`expire-ci`** expires `ci/` after 90 days. That is the longest retention a repository may set,
  so this only catches what a missed sweep left behind.
- **A rule that aborts incomplete multipart uploads** after 7 days. R2 gives every new bucket one
  of these. `pnpm selfhost` puts it back (`abort-multipart`) if it's gone.

If you change the bucket's rules by hand, keep all four, above all the one that aborts multipart uploads. Cloudflare's
lifecycle API replaces the whole set at once.

## Containers

**The git engine** has one Container for each repository in use. It starts at the first call that
needs it and sleeps after two idle minutes (`ENGINE_IDLE_MS`). Streamed clones don't need it. Its
disk is a cache: it refills from R2. Its size follows the repository's:

| Instance     | The repository has at most                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `basic`      | 2 million objects and 1.6 GB of packs                                                                                              |
| `standard-1` | 12 million and 3.5 GB                                                                                                              |
| `standard-2` | 18 million and 6.5 GB; also an empty repository, or one whose size isn't known yet                                                 |
| `standard-3` | 24 million and 10 GB                                                                                                               |
| `standard-4` | anything larger, up to about 15 GB: [past that](../using/repositories.md#how-large-a-repository-can-be) much of it can't be opened |

A push that outgrows its engine is refused with "push again", and the retry starts the larger size.
`ENGINE_CLASS_OBJECTS` and `ENGINE_CLASS_BYTES` change the limits.

**Workflows** get a Container for each job, which is gone once the job is over.

**How many can be awake at once** is your Cloudflare account's limit, not githost's: by default
60 TiB of memory, 15,000 vCPU and 300 TB of disk
([Containers limits](https://developers.cloudflare.com/containers/platform/limits/)). If every
engine were one size:

| Instance     | Memory, vCPU, disk | Awake at once if all were this type | What binds                             |
| ------------ | ------------------ | ----------------------------------- | -------------------------------------- |
| `basic`      | 1 GiB, 1/4, 4 GB   | 60,000                              | vCPU (memory alone would allow 61,440) |
| `standard-1` | 4 GiB, 1/2, 8 GB   | 15,360                              | memory                                 |
| `standard-2` | 6 GiB, 1, 12 GB    | 10,240                              | memory                                 |
| `standard-3` | 8 GiB, 2, 16 GB    | 7,500                               | vCPU (memory alone would allow 7,680)  |
| `standard-4` | 12 GiB, 4, 20 GB   | 3,750                               | vCPU (memory alone would allow 5,120)  |

The number awake is the number of repositories that needed the engine in any two minutes. Past the
limit, a Container doesn't start and the call that needed it fails. Repositories whose engines are
already awake keep working. Cloudflare raises the limit on request.

## Replacing the signing keys

The Workers trust one another through signed seals: auth signs the ones that say who's calling, and each Worker signs
its own calls to the others. If one of those keys leaks, replace them all, from the secrets folder:

```sh
pnpm selfhost --host git.example.com --prefix gh --new-signing-keys
```

Use it without `--keep-live`, which keeps the keys that are live. It replaces signing keys and nothing else. The keys
that saved keys and secrets are sealed to stay, since nothing could open those again with new ones, and so does the key
for push notifications, so every device stays subscribed. If the run stops after it has kept the new keys, run it again without `--new-signing-keys` to finish.

It's a hard change, so expect some minutes of failures:

- **Until every Worker and Durable Object has the new keys,** up to five minutes after the last upload, calls between
  the ones that have them and the ones that don't are refused with a 503 that says to try again.
- **What the old keys signed stops working at once.** A workflow job that's running loses its token, and has to be run
  again.
- **The git engine's containers start again** on the new key.

## Giving an instance another one's address

When you've set up a second instance to use in place of the first, and pushed what you need to it, the second one can take
the first one's address, so nobody has to learn a new one:

```sh
pnpm selfhost --host git.example.com --prefix new --take-address-from gh \
  --secrets-dir <new's folder> --config <new's settings>
```

Without `--confirm gh` it changes nothing. It says what stands in the way, which Worker has each of the address's hostnames,
what each answers, and what people would lose. With `--confirm gh`:

1. **The old instance goes quiet.** Each of its Workers gets a version that answers everything `503` with `Retry-After: 60`,
   and does no work: due alarms are set again for an hour later, schedules do nothing, its queues are paused, and its
   running containers are stopped. Its data and its Durable Object classes stay exactly as they are.
2. **Its routes are parked** at `parked-<prefix>.<zone>`, a name with no DNS record, since a Worker can't take a route
   another has.
3. **The new instance is deployed at the address,** web last, which takes each hostname from the old one.
4. **Every address is asked** and has to answer as it did at the new instance's own address, then a sign-in is tried with
   the token git has for that address.

The move is written down in the new instance's secrets folder (`move.json`) before anything changes. If it stops, the
same command carries on from there. Until it's finished or undone, no other deploy of the new instance goes ahead, and a
deploy of a quiet instance is always refused, so neither starts working beside the other.

**What people see.** On two small trial instances, the address answered `503` for about nine and a half
minutes, almost all of it while the new instance was built and deployed, after about 15 seconds of some requests
reaching the old code and some the quiet one. The new instance stops answering at its own address.

**What doesn't come across:**

- **What's on the old instance.** The move takes the address and nothing else.
- **Credentials.** Tokens and sessions are the old instance's. People sign in again and agents get new tokens.
  The new instance's sign-in apps have to allow callbacks under the old address, which the command can't check.
- **Unfinished work.** Jobs and agents' sessions running on the old instance are stopped, and what they hadn't pushed
  stays there.

**Undo it** with `--undo --confirm gh`. The new instance goes quiet, the address goes back, and the old one is on its own
versions again, queues delivering: its Workers, queues, consumers and container settings are as they were, and its
scheduled workflows run again once it wakes. What people did on the new instance at the address stays there,
quiet, until it's deployed at its own address again.

The old instance isn't deleted. Once you're sure, [remove it](#removing-an-instance).

## Limits on requests

- **Size.** Your zone's plan caps a request's body: 100 MB on Free and Pro, 200 MB on Business. A
  larger push is refused with a 413. A large repository comes in through an import, in parts
  ([Large pushes](../using/repositories.md#large-pushes)).
- **Subrequests.** Every route has a small fixed number, and its Worker's limit is set just above the
  highest, so none grows with the size of anything.

### Rate limits by address

githost counts signed-in people's and agents' requests itself ([Rate limits](../api/rate-limits.md)).
Everything counted before an account is known (anonymous API calls and git, credentials and codes
checked from an address, a stranger's page views and raw files), and the shed in front of each
verified credential, is counted on auth's `LimitDomain`: one Durable Object for each key (an
address, an IPv6 client as its /64; a credential), created near its first request, which keeps its
windows in memory and saves them every tenth of a limit. The limits and their periods are in
`packages/lib/src/limits.ts`. Each charged request costs one Durable Object request; a page kept at
the edge isn't charged. Anonymous API calls are 60 a minute rather than GitHub's 60 an hour.

### Web crawlers

`/robots.txt` asks crawlers for much what GitHub's does. They may read a public repository's front page, its
files on the default branch, issues, pull requests, releases and wiki. They're asked to skip the pages
that link on almost without end: the same file under another branch, tag or commit, history, blame,
what a commit or pull request changed, comparisons, raw files, search and project boards. They're also asked to wait a second between requests.

Following it is up to the crawler. The limits above hold for those that don't. Cloudflare can also turn
crawlers away before they reach githost, or add to `robots.txt`, from the zone's
[bot settings](https://developers.cloudflare.com/bots/additional-configurations/managed-robots-txt/).

## Push hooks run in the Worker Loader

A repository's [push hooks](../using/mods.md) run in a Dynamic Worker, with no network, no keys and
50 ms of CPU for each call. A hook that calls githost's API has 200 ms, and is run from the `githost-mod-runs` queue. Dynamic Workers need the Workers Paid plan and bill only when used
([pricing](https://developers.cloudflare.com/dynamic-workers/pricing/)): requests and CPU at Workers
rates, and $0.002 for each distinct Dynamic Worker a day, past 1,000 a month. One is a
mod at one version, however often it runs. Hook runs don't count toward plans.

## Cost

An instance costs what it uses at Cloudflare's prices (Workers Paid, December 2026):

| Item                                 | Included / month    | Then                                                              |
| ------------------------------------ | ------------------- | ----------------------------------------------------------------- |
| Workers plan                         |                     | $5 / month minimum                                                |
| Worker requests                      | 10 M                | $0.30 / M                                                         |
| Worker CPU                           | 30 M CPU-ms         | $0.02 / M CPU-ms                                                  |
| DO requests                          | 1 M                 | $0.15 / M                                                         |
| DO duration                          | 400,000 GB-s        | $12.50 / M GB-s                                                   |
| DO SQLite rows read / written        | 25 B / 50 M         | $0.001 / M, $1.00 / M                                             |
| DO storage                           | 5 GB-month          | $0.20 / GB-month                                                  |
| R2 storage                           | 10 GB-month         | $0.015 / GB-month ($0.0185 for new subscriptions from 2027-01-01) |
| R2 Class A (put, multipart parts)    | 1 M                 | $4.50 / M                                                         |
| R2 Class B (get, head)               | 10 M                | $0.36 / M                                                         |
| R2 egress                            |                     | free                                                              |
| D1 rows read / written               | 25 B / 50 M         | $0.001 / M, $1.00 / M                                             |
| D1 storage                           | 5 GB                | $0.75 / GB-month                                                  |
| Queue operations                     | 1 M                 | $0.40 / M                                                         |
| KV reads / writes, lists and deletes | 10 M / 1 M of each  | $0.50 / M, $5.00 / M                                              |
| Workers Logs taken in / kept         | 50 GB / 10 GB-month | $0.25 / GB, $0.10 / GB-month                                      |
| Container memory                     | 25 GiB-hours        | $0.0000025 / GiB-s ($0.009 / GiB-hour)                            |
| Container CPU (active use only)      | 375 vCPU-minutes    | $0.000020 / vCPU-s ($0.072 / vCPU-hour)                           |
| Container disk                       | 200 GB-hours        | $0.00000007 / GB-s                                                |
| Container egress (NA/EU)             | 1 TB                | $0.025 / GB                                                       |

### What an instance used

A small instance fits in the plan's $5 a month. These are measured on a trial instance, at the prices above and
**before** what the plan includes:

|                                                                     | Used   | At that rate all month |
| ------------------------------------------------------------------- | ------ | ---------------------- |
| **Standing idle,** 12 hours                                         | $0.002 | $0.12                  |
| **20 agents at work,** 30 minutes, and the hour of tidying up after | $0.91  |                        |

**Idle** means that nobody used it. It still answered about 3,500 requests, nearly all from scanners looking for files
such as `.env`, which any public address draws. Its Containers were asleep the whole time, so they cost nothing.

**At work,** each agent went round as fast as it could: push a branch, fetch, open an issue, comment, list the
issues and connect to MCP, and every third time also clone and race the others to push `main`. They made 4,226 rounds
on one repository. 4,658 pushes landed, 981 lost the race and were refused, as they should be, and nothing failed. That's
about **$0.22 for a thousand rounds**:

| What                                            | Cost  | Share |
| ----------------------------------------------- | ----- | ----- |
| Durable Object rows written                     | $0.66 | 72%   |
| Containers (the engine, repacking)              | $0.07 | 8%    |
| R2 operations                                   | $0.07 | 8%    |
| Worker requests and CPU                         | $0.06 | 6%    |
| Durable Object requests, duration and rows read | $0.05 | 6%    |

All of it was within what the plan includes. The closest to running out was Container memory, at 26% of a month's.

**What it leaves out:** storage (1.7 GB in R2 at most) and logs. The agents ran on a computer of their own, so
**agents and CI jobs that run in Containers aren't in these figures**. A Container is billed for its memory while it's
awake, busy or not: a `standard-2` costs about $0.055 an hour for memory, as much as 250 of the rounds above, plus CPU
while it works. Ten kept awake all month would cost about $400. The idle time and the size are what you can change.

**How it was taken:** in December 2026 at 5d1c048b727, with read replicas on, from Cloudflare's own usage analytics. To take
it again, put up [a trial](#a-trial-instance) with `--acceptance`, leave it alone, load it, and read each stretch:

```sh
node scripts/trial/load.ts --host trial.example.com --dir ~/.config/githost/trial --agents 20 --minutes 30
CF_ANALYTICS_TOKEN=… node scripts/trial/usage.ts --host trial.example.com --prefix trial --from <time> --to <time>
```

## Plans and limits (off by default)

An instance has no plans, no limits and no metering until you set `PLANS`. Set it to sell githost to
others, or to share out your own instance fairly with no billing. Every account, a person's or an
organization's, has one plan: the `default` until it's changed.

`PLANS` is a setting of the `auth` and `repo` Workers, as JSON, the same for both. With `pnpm selfhost`, it's a string in
`githost.config.jsonc`'s `vars`, and the next run applies it:

```json
{
  "default": "free",
  "grace": 1.1,
  "plans": {
    "free": { "label": "Free", "limits": { "ciMinutes": 500, "storage": 1000000000 } },
    "paid": { "label": "Paid", "price": "$10 a month", "stripePrice": "price_…", "limits": { "ciMinutes": 3000, "storage": 25000000000 } }
  }
}
```

- **`ciMinutes`** is workflow minutes in a calendar month (UTC), each job rounded up to a minute.
  **`storage`** is bytes kept: packs, release assets, and workflows' artifacts and caches.
  **`repositories`** and **`agents`** are counts. A limit you leave out is no limit.
- **The numbers are where warnings start.** An account is told at 80% and at 100%. githost refuses
  what would cost more only past the number times `grace`. Repositories and agents have no grace.
  A job that's already running finishes, and nothing stored is deleted.
  [Plan and usage](../api/billing.md#plan-and-usage-plans-a-githost-extension) has what's counted and
  what a refusal says.
- **Pushes are never charged or refused for time,** only for storage.
- **`price`** is what people read. **`stripePrice`** is the Stripe price that buys the plan.
- **`"listed": false`** makes a plan nobody sees or is offered, for your own accounts. Only a site
  administrator can give it. The default plan has to be listed.
- **Your own organization is limited too.** It starts on the default plan like every other account.
  Before you move repositories in, put it on an unlisted plan with no limits, or pushes are refused
  once it's past the default plan's storage.
- **A change to `PLANS` applies to every account on that plan,** and so does a change of `default` to
  every account that was never given one.
- **A mistake in `PLANS` stops the deploy** rather than quietly running with no limits.

A site administrator sets an account's plan with
`PUT /api/admin/accounts/<login>/plan {"plan": "paid"}`.

**How much runs at once** is separate from plans: 20 workflow jobs and 20 agents' sessions for each
account. A site administrator changes either with
`PUT /api/admin/accounts/<login>/places {"jobs": 100, "sessions": 100}`
([Billing in the API](../api/billing.md)).

**What cloud machines may cost** is separate too, and there's no limit until you set one. A site
administrator sets the most an account's agents and codespaces may cost a month with
`PUT /api/admin/accounts/<login>/machines {"limit_usd": 50}`. An account can set a limit of its own, and
the lower one applies. At the limit nothing new starts on a
cloud machine. Their time is counted at an hourly rate for each size: Cloudflare's prices above with
the CPU busy all the time, so the count runs a little ahead of your bill. To count at other rates, set
`MACHINE_RATES` on the `repo` Worker, in dollars an hour:
`{"standard-1": 0.08, "standard-2": 0.14, "standard-3": 0.24, "standard-4": 0.44}`. Nothing here
charges anyone.

## Billing with Stripe (optional)

Three things together turn billing on, all in the `auth` Worker, with your own Stripe account:

1. `PLANS` with a `stripePrice` on at least one plan.
2. The secret `STRIPE_SECRET_KEY`: your account's secret key, or better a restricted key that can
   write Customers, Checkout Sessions, Customer portal and Subscriptions.
3. The secret `STRIPE_WEBHOOK_SECRET`: the signing secret (`whsec_…`) of the webhook endpoint below.

Without all three, the pages show no billing and Stripe's webhook answers 404. Plans and their limits
work without Stripe.

`pnpm selfhost` sets the two secrets from the same file as the sign-in providers',
`githost-auth.<env>.env` in the secrets folder, since `auth` is the Worker that reads both:

```sh
cat >> ~/.config/githost/secrets/githost-auth.prod.env <<'END'
STRIPE_SECRET_KEY=rk_live_…
STRIPE_WEBHOOK_SECRET=whsec_…
END
```

Then rerun the deploy. It says `billing: Stripe's secrets` in its Secrets step, or `billing: off`
when the file has neither, and never prints a value. One without the other stops the run before
anything is created. Removing them from the file later doesn't remove them from `auth`: a deploy only
sets secrets. Delete them in Cloudflare's dashboard (or with `cf`) to turn billing off again.

### What it does

- **Upgrading:** an account owner (a user for themselves, or an org's owner for the org) chooses a paid plan on the Billing page (Settings → Billing, or the org's settings). githost creates a Stripe customer for the account, records it in the account's Durable Object, and redirects to a Stripe Checkout Session in subscription mode for the plan's price. The session's `client_reference_id`, its metadata and the subscription's metadata name the account (`githost_account`, `githost_account_id`). Success and cancel both return to that page.
- **Managing:** "Manage billing" opens a Stripe customer portal session for the account's recorded customer. There the owner changes plan, updates the card, sees invoices, or cancels.
- **Webhooks:** `POST /billing/webhook` verifies `Stripe-Signature` (HMAC-SHA256, five minutes' tolerance) before reading anything else. It finds the account from githost's metadata, which is only a pointer. It checks the event's customer against the one the account recorded, and records the event id. Then it answers 200 straight away, with one Durable Object call. The account's own queue then applies the event, one at a time: it re-reads the subscription from Stripe, checks that the customer is again the account's, and sets the plan the subscription's current state entitles. So repeated, late and out-of-order deliveries all end at Stripe's current state.
- **Downgrades:** `active`, `trialing` and `past_due` keep the paid plan (`past_due` means Stripe is still retrying the card). `unpaid`, `canceled`, `incomplete_expired` and `paused` fall back to the default plan. Nothing is deleted. Over a limit, the exceeded resource becomes read-only until usage is back under it or the plan rises.

- **Deleting an organization:** its Account sets `cancel_at_period_end` on what it pays for, or cancels it at once where it isn't paid up (`past_due`, `unpaid` or `paused`), so Stripe stops collecting and makes no more invoices. Its queue tries again for about three and a half days if Stripe can't be reached. A subscription bought as the organization was being deleted ends the same way. Restoring the organization doesn't renew it.

githost calls Stripe's API at version `2026-11-18.endive`. The webhook endpoint should use the same
version.

### Turning it on

In Stripe's Dashboard, first in test mode, then the same again in live mode:

1. **Products and prices:** one product per paid plan, each with a recurring price. Put each price id (`price_…`) in that plan's `stripePrice`.
2. **Customer portal** (Settings → Billing → Customer portal): save a configuration that lets customers cancel (at period end is the kind choice), update payment methods and see invoices. To let them switch plans, add your plans' products and prices under "Subscriptions → customers can switch plans". To use a configuration other than the default, set its id (`bpc_…`) as the `STRIPE_PORTAL_CONFIGURATION` var.
3. **Webhook endpoint** (Developers → Webhooks → Add destination): snapshot events, API version `2026-11-18.endive`, URL `https://<your origin>/billing/webhook`, and these events:
   `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`.
   Or, with the API: `curl https://api.stripe.com/v1/webhook_endpoints -u "$STRIPE_SECRET_KEY:" -d url=https://<your origin>/billing/webhook -d api_version=2026-11-18.endive -d "enabled_events[]=checkout.session.completed" -d "enabled_events[]=customer.subscription.created" …` (one `enabled_events[]` per event). The response's `secret` is the signing secret.

### Checking it against Stripe's test mode (one command)

With a test-mode secret key (Developers → API keys, test mode), on a machine with this checkout installed:

```
STRIPE_TEST_KEY=sk_test_… node scripts/stripe-check.ts
```

The script starts githost locally with billing on. It runs the pinned Stripe CLI's `stripe listen` (downloaded and verified on the first run), which forwards your test account's events to that githost. Then it goes through the whole round:

- it makes a test price (lookup key `githost_check_paid`, $1 a month, test mode);
- it signs a user up and starts Checkout, then checks the session Stripe holds;
- it subscribes the recorded customer with Stripe's test card;
- it waits for Stripe's real, signed webhooks to move the account to the paid plan;
- it opens the customer portal;
- it cancels in Stripe and waits for the account to fall back to free;
- it deletes the test customer.

`--interactive` prints the Checkout URL so you can pay in a browser with `4242 4242 4242 4242`. The script refuses live keys, and nothing it does is billed. The portal step needs the test-mode portal configuration saved once (step 2 above).

Without an account, `node tests/billing/run.ts --serve` runs the same flows against Stripe's official `stripe-mock`. That covers more cases (replays, reordering, bad signatures, wrong customers, Stripe being unreachable), with webhook fixtures signed as Stripe signs them.

**Next:** [Sign-in](signin.md): how people sign in, and who may join.
