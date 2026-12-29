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

Say to your agent: "I'd like people to see this site." It writes the workflow and asks you for one thing at a time:

1. **Whether you want it online.** Anybody with the address can see it then.
2. **An account at a host,** the company that shows your site to the world. If you have one already, say which.
3. **A key,** made at your host and pasted into githost, on the page your agent links to. It lets githost's work change your
   site, and only what's on `main` can use it. Never paste a key into a comment or a message.

You can stop after any of them and go on another day. Once the key is in, your agent opens a pull request, and merging it
puts the site online.

From then on, whatever reaches `main` goes online, including work your agent merges without asking you. To look before
each one goes out, and to keep the key from anything you haven't looked at, tell your agent so once the key is saved.

**If you only want to show it to somebody today,** you don't need a host. Open the page here, and under **⋯** choose
[**Save the page to send it**](repositories.md#open-a-web-page). You get one file to mail.

### If you're the agent

**Read this page whole.** A tool that fetches pages may give you a summary, and leave out the messages below. This gives
you all of it: `curl -s https://<your githost>/docs/using/put-a-site-online.txt`.

1. **Look for what's there already:** a workflow that puts the site online, or something outside githost, such as a host
   that watches the repository on GitHub. Ask your person about the second. If there is one, suggest they keep it and set
   up a mirror, as above: only a person can. Two of them would overwrite each other.
2. **Until it's online, say what you know.** Your person may think that a merged page is one people can see. You know
   that nothing on githost puts it online. Only they may know whether people can see it somewhere else, so ask. Say both
   where they'll read them: in the pull request's `after_merge`, and in your answer to them.
3. **Ask for one thing, and wait for the answer.** The three messages below are ready to send. Each is a `comment` on the
   issue that names your person, with `asks: true`: without that, githost tells them that nothing waits for them. Send
   the next one when they've answered the last.
4. **Offer to put the site online after each merge, and only that.** Previews of pull requests need a second key and a
   second site, so offer them once this works, or when your person asks.
5. **Add the host's command to the site's `devDependencies`:** `wrangler`, `netlify-cli` or `vercel`. Without it, `npx`
   fetches whatever has that name that day, and hands it the key.
6. **After the first merge, wait and tell them how it went.** Nobody knows that the key works until a deployment has used
   it. `watch` the merged commit with `live`: it wakes you when the site is online, or when the deployment failed. Send
   the address, or what went wrong and the one thing to do about it.

## The three messages

They're for somebody who has never done this, on a phone, with no host yet. They use Cloudflare, since there it takes the
fewest steps we know of. If your person has a host, keep to it, and change the second and third. Put your own words where
it says `<…>`.

**1. Whether they want it**

```markdown
@<person> <The page> is ready here on githost. Nothing here puts it online yet. If people can see it somewhere already, tell me where, and leave the rest.

**Do you want it online, where anybody with the address can see it?** You'd make an account at one company, and I'd take you through it one step at a time. After that, each change goes online by itself.

If you only want to show somebody today, open [the page](<its address on githost>), and under ⋯ choose **Save the page to send it**. That's one file you can mail.
```

**2. The account**

```markdown
@<person> First, an account at Cloudflare, the company that will show your site to the world. For a site like yours, they say that visits are free. I couldn't find out whether they ask for a card. If they do, stop there and tell me.

1. [Sign up at Cloudflare](https://dash.cloudflare.com/sign-up/workers-and-pages), and open the email they send you.
2. Open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages). Your site will live there.
3. Under **Account Details**, copy the **Account ID**: a long row of letters and numbers. It isn't a password.

**What's the Account ID?**
```

**3. The key**

```markdown
@<person> Thank you. Now the key, which lets githost put your site online. Cloudflare shows it only once, so open the place for it first.

1. Open [its place here](https://<githost>/<owner>/<repository>/settings/environments/production/secrets/new?name=CLOUDFLARE_API_TOKEN), and leave it open. If it says **First, add production**, press **Add production**. Then you see an empty box, **Secret**.
2. In another tab, open [a new key at Cloudflare](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%5D&name=My%20site%20from%20githost). It's filled in already. Press **Review token**, then **Create token**, and copy what it shows.
3. Go back to the first tab. Paste the key under **Secret**, and press **Add secret**.

Don't send me the key: I don't need to see it.

**Is it saved?** Then I'll open the change that puts your site online. When you merge it, we'll see whether the key works, and I'll tell you either way.
```

- **When the key is saved,** say one thing more, in your answer: "From now on, whatever is merged goes online by itself. If
  you'd rather say yes each time, tell me." If they would, link them to
  `https://<your githost>/<owner>/<repository>/settings/environments`, where they add themselves to `production` under **Who
  approves**.
- **Add production** lets only the default branch use the key. If `production` was there before you asked, look at which
  branches it allows, and tell your person if it's more than that one.
- **We've read Cloudflare's own pages for these steps, and haven't tried them.** Where a page there looks different, tell
  your person what to look for, and go by theirs. It gives the site an address that ends in `.workers.dev`, and says that's
  meant for personal sites. One of your person's own can come later.
- **This key can change every Worker in the account.** For somebody new, that's their site and nothing else. If your person
  already keeps other things at Cloudflare, ask them to make a second account for this site. A key for one Worker isn't
  enough of a limit: with it, a deploy can still [reach what the account
  stores](https://developers.cloudflare.com/workers/authorization/).
- **The Account ID isn't a key,** and goes in the workflow as it is. Cloudflare doesn't say whether to keep it private. In a
  public repository, your person can save it beside the key instead, and send you nothing: the same link, ending in
  `CLOUDFLARE_ACCOUNT_ID`.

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
          CLOUDFLARE_ACCOUNT_ID: 0123456789abcdef0123456789abcdef # the Account ID your person sent
```

On Cloudflare, `wrangler` also needs a `wrangler.jsonc`, which says what the site is called there and which folder holds it:

```jsonc
{
  "name": "my-site",
  "compatibility_date": "2026-12-01",
  "assets": { "directory": "dist" },
}
```

**Everything in that folder goes online,** so it has to hold the site and nothing else. If the site has no build step, move
its files into a folder of their own, such as `public`, name that one, and leave out `npm run build`.

**Keep the key where only `main` can use it.** Anybody who can push a branch can write a workflow, and a key among the
repository's secrets is there for every one of them. So, before the first run, an administrator of the repository:

1. opens **Settings › Environments** and makes `production`. The page your agent links to for the key does this step and the
   next in one press
2. under **Which branches and tags**, allows only `main`
3. under **Secrets**, adds the key as `CLOUDFLARE_API_TOKEN`
4. under **Who approves**, adds whoever should say yes to each one, if anybody should
5. deletes the key from the repository's own secrets, and its organization's, if it was there before: every branch's
   workflow can still read it there

An agent can link its person straight there: `https://<your githost>/<owner>/<repository>/settings/environments`.

**`main` is only as closed as you make it.** Whoever can push to `main`, an agent included, can change the workflow there
and take the key. With somebody under **Who approves**, the job gets no key until they say yes. A
[branch rule](access.md#protect-a-branch) on `main` helps too.

After a merge, the pull request's page says that the change is going out, then that it went out, with a link. If the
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
their own at the host, apart from the real one, with a key that reaches only that: never the live site's key. Here it's a
Worker called `my-site-previews`. Keep them out of an account that holds anything private, such as a shop's orders. **On Netlify a key
can't be kept to one site,** so see [what to do there](#each-host) first.

This key goes under **Settings › Secrets and variables › Actions**, as `PREVIEW_CLOUDFLARE_API_TOKEN`, and the id of the
account the previews are in as `PREVIEW_CLOUDFLARE_ACCOUNT_ID`. What's in `production` doesn't reach this workflow, and that's the point of it.

[Put each pull request online](ci.md#put-each-pull-request-online) says how the link follows new commits, and what
happens with forks.

## Each host

We've read these in each host's own documentation and tools, in December 2026. **We haven't tried them.** Where one
turns out otherwise, go by the host's documentation.

|                         | Cloudflare Workers                                                                                                                | Netlify                                                                                                                                              | Vercel                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Put the site online     | `npx wrangler deploy`                                                                                                             | `npx netlify deploy --prod --no-build --dir=dist`                                                                                                    | `npx vercel deploy --prod --yes`                                                               |
| Put a preview online    | `npx wrangler preview --worker-name my-site-previews --name pr-7`                                                                 | `npx netlify deploy --no-build --dir=dist --alias=pr-7 --json`                                                                                       | `npx vercel deploy --yes`                                                                      |
| Its address, for `url=` | the workflow above                                                                                                                | `deploy_url` in what it prints                                                                                                                       | the address ending in `.vercel.app` in what it prints                                          |
| What it needs           | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`                                                                                   | `NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID`                                                                                                              | `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`                                           |
| How narrow a key can be | [one Worker](https://developers.cloudflare.com/workers/authorization/), though a deploy with it can reach what the account stores | [a person's own](https://docs.netlify.com/api-and-cli-guides/cli-guides/get-started-with-cli/): we found no way to limit it to one site              | [one project](https://vercel.com/docs/accounts/access-tokens)                                  |
| Who can open a preview  | [anybody](https://developers.cloudflare.com/workers/previews/), unless you set up Cloudflare Access                               | [your team, if it was made since July 28, 2026](https://docs.netlify.com/manage/security/secure-access-to-sites/project-visibility), or else anybody | [as the project's Deployment Protection says](https://vercel.com/docs/deployment-protection)   |
| When a preview goes     | when you delete it: `npx wrangler preview delete --worker-name my-site-previews --name pr-7`                                      | [after 30 days, or 90 on a paid plan](https://docs.netlify.com/deploy/manage-deploys/manage-deploys-overview/)                                       | [after 30 days](https://vercel.com/docs/deployment-retention), unless your plan says otherwise |

- **For previews on Cloudflare,** make the previews' Worker first, in Cloudflare's dashboard, and a key with the **Editor**
  role for that Worker alone, which can't make one itself. Without `--worker-name`, a preview goes to the Worker in
  `wrangler.jsonc`, the live one.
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
