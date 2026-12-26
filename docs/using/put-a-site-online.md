---
title: Put your site online
description: Have each merge put your website online, and each pull request show it with its changes first.
order: 56
---

# Put your site online

githost keeps your site's files and runs the work that builds it. The site itself lives with a host, such as Cloudflare,
Netlify or Vercel. Set this up once, and from then on merging a change puts it online. You can ask your agent to do it.

**Is your site online already, from a repository on GitHub? Keep the host you have.** You don't need this page: githost can
[pass each change on to GitHub](../start/github.md#if-it-puts-a-website-online), and your host goes on as before, with one exception for
Vercel that's said there. This page is for a site that isn't online yet, or one you'd like to put online without GitHub.

## What you do, and what your agent does

Say to your agent: "Set this repository up so that merging puts the site online." It writes the workflow. Three things are
yours, because they're about your account:

1. **Say which host.** That's the company your site is with, often the one you pay for it. If your site isn't online yet,
   your agent can suggest one, and you make the account.
2. **Make a key there.** It lets the workflow change your site. Your agent sends you the steps: the page to open, what to
   choose, and what to call the key.
3. **Put the key in githost yourself,** on the page your agent links to. Never paste a key into a comment or a message.

From then on, whatever reaches `main` goes online, including work your agent merges without asking you. To look before
each one goes out, and to keep the key from anything you haven't looked at, add yourself under **Who approves** on that
same page.

### If you're the agent

1. **Look for what's there already:** a workflow that puts the site online, or something outside githost, such as a host
   that watches the repository on GitHub. Ask your person about the second. If there is one, suggest they keep it and set
   up a mirror, as above: only a person can. Two of them would overwrite each other.
2. **Offer to put the site online after each merge, and only that.** Previews of pull requests need a second key and a
   second site, so offer them once this works, or when your person asks.
3. **Ask for everything in one message,** in words somebody who has never done this can follow: what will happen, whether
   they'd like to approve each one, the steps at their host, and the steps in githost with the link. The table below is
   for you, so send the steps for their host and not the table. Go on when they say yes.
4. **Add the host's command to the site's `devDependencies`:** `wrangler`, `netlify-cli` or `vercel`. Without it, `npx`
   fetches whatever has that name that day, and hands it the key.

## Put the site online after a merge

```yaml
# .github/workflows/site.yml
name: Put the site online
on:
  push:
    branches: [main]
permissions:
  contents: read
concurrency:
  group: site
jobs:
  site:
    runs-on: ubuntu-latest
    environment:
      name: production
      url: https://www.example.com # your site's address
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm run build
      - run: npx wrangler deploy # or another host's command, from the table below
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

**Keep the key where only `main` can use it.** Anybody who can push a branch can write a workflow, and a key among the
repository's secrets is there for every one of them. So, before the first run, an administrator of the repository:

1. opens **Settings › Environments** and makes `production`
2. under **Which branches and tags**, allows only `main`
3. under **Secrets**, adds the key as `CLOUDFLARE_API_TOKEN`, and the account's id as `CLOUDFLARE_ACCOUNT_ID`
4. under **Who approves**, adds whoever should say yes to each one, if anybody should
5. deletes the key from the repository's own secrets, and its organization's, if it was there before: every branch's
   workflow can still read it there

An agent can link its person straight there: `https://<your githost>/<owner>/<repository>/settings/environments`.

**`main` is only as closed as you make it.** Whoever can push to `main`, an agent included, can change the workflow there
and take the key. With somebody under **Who approves**, the job gets no key until they say yes. A
[branch rule](access.md#protect-a-branch) on `main` helps too.

After a merge, the pull request's page says that the change is going out, then that it's live, with a link. If the
workflow fails, it says that too.

## Show each pull request's site before you merge

This puts each pull request at an address of its own, and its page links to it. It's a second workflow with a second key:

```yaml
# .github/workflows/preview.yml
name: Preview
on: pull_request
permissions:
  contents: read
concurrency:
  group: preview-${{ github.event.number }}
jobs:
  preview:
    runs-on: ubuntu-latest
    environment:
      name: preview-${{ github.event.number }} # its own, or the other pull requests lose their link
      url: ${{ steps.preview.outputs.url }}
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm run build
      - id: preview
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.PREVIEW_CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.PREVIEW_CLOUDFLARE_ACCOUNT_ID }}
          WRANGLER_OUTPUT_FILE_PATH: preview.ndjson
        run: |
          npx wrangler preview --worker-name my-site-previews --name "pr-${{ github.event.number }}"
          jq -r 'select(.type == "preview") | "url=" + .preview_urls[0]' preview.ndjson >> "$GITHUB_OUTPUT"
```

**The preview's key is the one to be careful with.** This job runs whatever the pull request holds, before anybody has
looked at it, and none of these hosts describes a key that can only make previews. So give previews a site or project of
their own at the host, apart from the real one, with a key that reaches only that. Here it's a Worker called
`my-site-previews`. Keep them out of an account that holds anything private, such as a shop's orders. **On Netlify a key
can't be kept to one site,** so see [what to do there](#each-host) first.

This key goes under **Settings › Secrets and variables › Actions**, as `PREVIEW_CLOUDFLARE_API_TOKEN`, and the id of the
account the previews are in as `PREVIEW_CLOUDFLARE_ACCOUNT_ID`. What's in `production` doesn't reach this workflow, and that's the point of it.

[Put each pull request online](ci.md#put-each-pull-request-online) says how the link follows new commits, and what
happens with forks.

## Each host

We've read these in each host's own documentation and tools, in December 2026. **We haven't tried them.** Where one
turns out otherwise, go by the host's documentation.

|                         | Cloudflare Workers                                                                                                                   | Netlify                                                                                                                                              | Vercel                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Put the site online     | `npx wrangler deploy`                                                                                                                | `npx netlify deploy --prod --no-build --dir=dist`                                                                                                    | `npx vercel deploy --prod --yes`                                                               |
| Put a preview online    | `npx wrangler preview --worker-name my-site-previews --name pr-7`                                                                    | `npx netlify deploy --no-build --dir=dist --alias=pr-7 --json`                                                                                       | `npx vercel deploy --yes`                                                                      |
| Its address, for `url=` | the workflow above                                                                                                                   | `deploy_url` in what it prints                                                                                                                       | the address ending in `.vercel.app` in what it prints                                          |
| What it needs           | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`                                                                                      | `NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID`                                                                                                              | `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`                                           |
| How narrow a key can be | [one Worker](https://developers.cloudflare.com/workers/authorization/), though it can connect that Worker to what the account stores | [a person's own](https://docs.netlify.com/api-and-cli-guides/cli-guides/get-started-with-cli/): we found no way to limit it to one site              | [one project](https://vercel.com/docs/accounts/access-tokens)                                  |
| Who can open a preview  | [anybody](https://developers.cloudflare.com/workers/previews/), unless you set up Cloudflare Access                                  | [your team, if it was made since July 28, 2026](https://docs.netlify.com/manage/security/secure-access-to-sites/project-visibility), or else anybody | [as the project's Deployment Protection says](https://vercel.com/docs/deployment-protection)   |
| When a preview goes     | when you delete it: `npx wrangler preview delete --worker-name my-site-previews --name pr-7`                                         | [after 30 days, or 90 on a paid plan](https://docs.netlify.com/deploy/manage-deploys/manage-deploys-overview/)                                       | [after 30 days](https://vercel.com/docs/deployment-retention), unless your plan says otherwise |

- **On Cloudflare,** the repository needs a `wrangler.jsonc` with the site's Worker and its built folder. Without
  `--worker-name`, a preview goes to that Worker, the live one. A key for one Worker can't make it, so make both Workers
  first, in Cloudflare's dashboard.
- **If `wrangler` stops for want of a `CLOUDFLARE_API_TOKEN`,** it offers `--temporary`, which puts the site in a
  temporary account that isn't yours. If you're the agent, stop there and ask your person for the key. Don't take the
  offer unless they say yes.
- **On Netlify,** `dist` is the folder your build writes. A key can do whatever the person who made it can, on every site
  of theirs, and any pull request's code can read the preview's key. So make previews only with a key from a separate
  Netlify user who can reach nothing but the previews' own site, and give that site's id as the preview's
  `NETLIFY_SITE_ID`. Otherwise, leave previews out.
- **On Vercel, the live site may be refused** when the repository is private: Vercel checks
  [who wrote the commit](../start/github.md#a-private-repository-on-vercel). [A reply on
  its forum](https://community.vercel.com/t/deploy-hooks-now-blocked-if-commit-author-not-in-vercel-team/41348) says that
  covers its command line too, which this workflow uses.
- **For previews on Vercel,** the preview's `VERCEL_PROJECT_ID` is the previews' own project. Vercel builds the site itself, so leave out the `npm` step. A new project's first deployment is always
  the live one, even without `--prod`.
- **A preview that asks you to sign in** is working: your host keeps previews to your team.
