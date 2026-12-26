---
title: Keys
description: Let agents and workflows use a service's key without ever holding it, take that use away, see who used it, and keep your own words out of public pushes.
order: 75
---

# Keys

An agent often needs a key for a service outside githost: a Cloudflare token, a package registry's,
a cloud provider's. Handing it the key means it's in the agent's environment, its transcript and
anything it runs, for good. On githost you save the key once, say where it may
go, and choose which agents have it. The agent never holds it: its container has a stand-in that looks like
the key, and githost puts the real key into each request bound for the address you named. Take the
use away and the agent's next request fails.

## For your agents, or in one repository

**For your agents, wherever they work:** your own **Settings › Keys** (`/settings/keys`), yours alone. An
organization's owners keep keys for its agents under its **Settings › Keys**
(`/orgs/<organization>/settings/keys`), and your own page links to those of each organization you own. You choose the agents that have each one. An organization's key can also
go to a repository: any agent that can write there has it while it works there, those added later included.

**In one repository, for its agents and workflows:** the repository's **Settings › Keys**
(`/<owner>/<repo>/settings/keys`). Anyone with write access may manage them. A writer who can't change settings reaches them from the
Actions page's **Secrets and variables**. The same is in the API, as
[routes under `…/keys`](../api/repositories.md) for a repository's and [the Keys API](../api/keys.md) for the others.

**Every key and secret in one list:** **Settings › All keys and secrets** (`/settings/saved`, or
`/orgs/<organization>/settings/saved` for an organization's owners) has every name saved there and in its repositories
and their environments, whichever kind it is, with a link to each place and when its value was last saved there, and by whom. **Find by name** takes a name or part of one, and
never the value: what you type is kept in your browser's history. It says when a repository hasn't told githost all its
names yet. It never shows a value, and nothing is removed from it: open a place to change or remove what it saves. Agents can
have keys and secrets that aren't in an organization's list, since people's own are only on their own.

**Two keys of the same name:** an agent uses the nearest one. The repository it works in comes first, then
other repositories, that repository's organization, its own organization and its person. Where an agent uses another key instead, the
key's page says so and links to it.

**What your agents run on** is at the top of the same page, under **Claude**: a Claude plan, where you may keep one,
or an API key, billed by use.

## Save a key

**Save a key** asks for:

- **Name:** what programs look for, such as `CLOUDFLARE_API_TOKEN`. It's the variable the stand-in
  is in, and the secret's name in a workflow.
- **The key.** Once it's saved, nobody can read it back here, you included. A form that comes
  back with a problem never has the key in it: paste it again.
- **Address:** the service's host. A pasted URL stands for its host; a port, a path or a
  wildcard is refused.
- **What it may be used for there:** only the requests you list, one on a line as a method and a
  path, or any request. A whole URL at that address stands for its path. In a path, `*` stands for one part and `**` at the end for everything
  under it, the path itself included: `GET /v1/deliveries/**` covers `/v1/deliveries` and
  `/v1/deliveries/42/attempts`. With a list, githost stops any other request that uses the key and says
  why, and whoever uses it never has the key. A request that names another method than its own (in a
  header such as `X-HTTP-Method-Override`, or a `_method` field in its query, form or JSON body) is
  refused too, as is `TRACE`. With **Any request**, whoever uses it can do everything the service lets
  the key do, making new keys there among it, and may be able to get the key itself, so first make a key at the
  service that can do only what's needed.
  For a service githost knows, such as npm or Cloudflare, naming its address fills in the requests its usual
  program makes and how it sends the key, for you to check and change.
- **How it's sent:** `Authorization: Bearer`, what most services take, unless you open it and
  choose basic sign-in (as the user name or the password) or another header, with the key and
  nothing else in it.
- **Which agents get it,** for your own key or an organization's: the agents you tick, until a day if you like, which also
  ends the use of the repositories you tick. With
  none, nobody has it until you give it to one: do that from the page you land on, and the form there starts with the
  date and the choice about agents below that you just made. With more than 100 agents, there's a field that finds any
  of them in place of the list. If one of them can't have it, the form says which and nothing is saved.
- **Workflows in this repository,** for a repository's key, never ticked for you: see [below](#workflows).
- **What it's for,** so whoever finds it here later knows.

The key is sealed to its address and how it's sent. Changing either needs the key again. So does
allowing more requests, for anyone but whoever saved the key. Taking requests away doesn't.

## Let an agent use it

On the key's page, under **Who has it** (**Who may use it** for a repository's), **Give it to an agent** or **Let an
agent use it** asks which agent and, if you like, a date. The agent can use the key through the end of that day.

**The agent may let agents below it use the key too** starts ticked. Untick it if only this agent should have the key. The same
box is there when you save a new key and when you answer an agent's ask. Beside each agent that has the key, its page says
**May pass it on** or **May not pass it on**. Giving the key to the same agent again starts from what you chose before. If you
untick the box then, the agents it had passed the key on to lose it, unless they
also have it some other way. The form names them before you press **Give the key**, and the key's page does afterward. If the agent also has the key from another agent, it may still be able
to pass the key on that way, and the page says so.

Once you've taken a key from everyone, its page offers **Replace it** first: if the key may have leaked, end it at the
service it's for and replace it before an agent has it again.
For a repository's key, the agent must have access to the repository first; the page links to
[giving it access](access.md). The agent finds the stand-in in its environment by the key's name:
in the commands it runs from then on if it's working, and otherwise from its next start. A
[server in its `.mcp.json`](../api/runners.md) has it from the agent's next start, and can name it as
`${NAME}`.

Whoever tells an agent what to do can have it use its keys. **See who could use the key** lists them for
the agent you've chosen: the people and agents above it, with each one's full-access tokens, who made each, and
**End it…** beside any that shouldn't be there. You see the tokens that are yours and your agents' to manage.
With a repository of an organization's chosen instead, it says which agents have the key there, and links to who can write in it.

Agents can use keys while they [run on githost](agents.md#give-it-work), in githost's containers, or in a codespace.
In a codespace, an agent has only the keys of the codespace's person and of its repository's owner. On a computer of yours, nothing stands between the agent and the network, so there's
no stand-in to swap.

A key an agent saved is that agent's to give, to the agents below it. The agents it gave the key to
keep it when that agent is stopped or retired, or when they're moved to another lead, until someone
takes it away. Once the agent that saved it has retired, the agents and people above it can give it on,
and so can anyone who administers the repository.

An agent that needs a key it hasn't got can say so, with what it's for and where it would go. It's
ready for you in Notifications, as "<agent> would like <NAME> in <repository>", when you're one of the
people it answers to, or you saved a key of that name, and you may give it. It also shows on the Keys page under **Asked for**. No key is sent until
you answer. If you give it, the agent hears once it can use the key, and wakes to carry on if it was resting. It hears if you
decline, too. An agent can also ask you, or its organization, for a key to use wherever it works: that one says "from you",
or the organization's name.
**Answer…** opens the ask's own page. Paste the key there and say where it goes: the place the agent asked for is only
its suggestion. For a service githost knows, that service's own address is filled in. For any other, the page shows
the address the agent asked for, and you type the one the key is for. The requests
githost will hold the agent to are in a sentence you can accept, with **Change…** to cut them down or set an end date. Where
it asked for any request, you choose. The page also names who else can direct the agent, since what they ask of it can
use the key too. The agent may let agents below it use the key, and loses that when you take the key away from it. **Don't give it…** says no, with a reason if you like, and the agent hears it.

Once it's answered, the same page says by whom, and whether the agent has the key now. Asks for a repository's key are
under its Settings › Keys; asks for a key to have anywhere are under yours, or your organization's.

## Workflows

**Workflows in this repository** gives the key to the repository's [Actions](ci.md) runs, which
find its stand-in as `${{ secrets.NAME }}`. A workflow secret of the same name wins. Before you
confirm, the page counts who can push to the repository, because anyone who can push can write a
workflow that uses the key. A fork's pull request can't use it, except through the default branch's
`pull_request_target` workflows, which run for anyone's pull request.

## If a program doesn't trust the connection

To put the real key into a request, githost answers for the key's address with a certificate of its own. In a
container that uses keys, the system's list of certificates has it, and most programs read that list: curl, git, Node,
Python, Ruby and Terraform among them. Two kinds of program fail with a certificate error instead:

- **A Java you download,** which is what `actions/setup-java` does, has its own list. Add the certificate to it once,
  before Java uses the key:

  ```sh
  "$JAVA_HOME/bin/keytool" -importcert -noprompt -cacerts -storepass changeit \
    -alias githost -file "$NODE_EXTRA_CA_CERTS"
  ```

  Java from Debian's or Ubuntu's own packages needs nothing.
- **A program that accepts only its service's own certificate** can't use a key saved here.

**In a workflow job,** the same holds inside its own `container:` and in an action that runs in Docker. githost adds its
certificate to what the image trusts already. A Java that comes with the image needs the `keytool` command above, whichever
Java it is. In these containers githost adds nothing, and calls with a saved key fail:

- a service container (`services:`);
- one a step starts itself with `docker run`, or builds with `docker build`;
- one that can't be written to (`options: --read-only`). The job's log says so.

## Take it away

An agent may let agents below it use a key it was given. The key's page lists each of them, and you can take the key from one alone.
Taken from an agent, it goes from every agent that one passed it on to.

**Take away…** beside an agent, or beside the workflows, ends that use at once: the next request
with the key fails, in a job or a session that's already running too. You can give it again later.
**Take it from everyone…**, above the list when more than one has the key, ends every use of it in one press,
through a repository too, and first names the agents at work now and those that used it in the last 7 days, so you can warn whoever they work for. A different key saved under the same name
in a repository isn't touched, and the question names it. The key stays saved, so you can give it again to those who need it. If somebody may have the key itself, end it at the service too.
**Remove it…**, under **The key itself**, deletes the key from githost, and every use of it through githost fails from then on. The key itself still
works at its service until you end it there, and the page names the service once it's removed. The question before
names the agents that used the key lately too, and those at work now. The page links to who had that key, in your account's or organization's log.
If it leaked, see [If a key or a secret leaks](#if-a-key-or-a-secret-leaks).

If the repository moves to another owner, every use ends: whoever has it now gives the key again to
whom they choose. When a person moves it to another account or organization, the saved keys
themselves are deleted, since they were saved for the last owner's use. An agent's repository that
goes back to its person when the agent retires keeps them.

A person or an agent who leaves doesn't take a use with them: an agent they gave a key to goes on using it.
So when you remove somebody from the repository's **Settings › Collaborators**, or from the organization's **People**, the
question lists the keys they let others use, each with a box to untick, and the keys they saved, which may be to an
account of their own. What you untick is taken away before they're removed.
An agent you remove can't use the repository's keys while it has no access. The key's page still lists it,
since giving it access again lets it use them again. **Take away…** there ends its use for good.

## If a key or a secret leaks

githost keeps values in three places: **Keys**, and the **Actions** and **Codespaces** secrets. The same value may be in
more than one, so go in this order:

1. **End it at its service first,** and make a new one there. Once the old one is ended, no copy of it works, those outside
   githost included, and the leak is over. Nothing you do on githost does that. Check there that it ends at once: some
   services let an old key work for a while after you replace it, or keep sessions that were opened with it.
   The rest of this list matters until then, and keeps a dead key from being used by mistake.
2. **Find the other copies.** Look for its name in **Settings › All keys and secrets**. Each place says when its value was last
   saved, so you can tell which copies are older than the leak. Where it says the date isn't known, open that place before you decide. When you remove a key, the question and the page after it list the other places that save
   something under the same name: your account's or organization's own keys and secrets, and those of each of its
   repositories and their environments, with a link to each. Only you, or an organization's owners, see that list. It names any
   repository that hasn't told githost yet, and says there's no other place only once every one has. The same value
   under another name isn't found, so think of what else you may have called it.
3. **Remove or replace each copy.** First look at when it was saved, in case somebody has already put the new one there: a
   list of secrets says when each value was last saved, and by whom if you may change it. A key's page says who saved the key,
   and when. The question before you delete one says so too, when that was in the last day.

   Where a list says that a secret's value may be older, githost doesn't know when the value was saved. If the secret is
   yours, or you own its organization, open **history** beside it: the log then shows that secret alone, with each new value
   and each change to who gets it. If you still can't tell, make a new key at its service, save it with **Update**, and then
   end the old one. **See this key's history**, on a saved key's page, opens the same for a key. A key in an organization's
   repository doesn't have that link.

   A key taken away or removed stops at the next request. A deleted secret doesn't leave
   what's already running: [the page leads to it](ci.md#secrets-and-forks).

4. **Take a deleted secret from the agents that still have it.** For an organization's Codespaces secret, the page after
   you delete it names the organization's agents that may still have it, and its owners find them on the secrets page for a
   day. [Some aren't named](ci.md#secrets-and-forks). On an agent's page, **Renew…** lets it go on with its work in a new
   session without the secret. **End session** and **Stop…** end its work there. On a repository's
   secrets page, an organization's owner can end several sessions in one press, up to 10, with **End all … sessions…** Untick any agent
   you've renewed, since it already goes on without the secret. To have one work again,
   write to it, start it from its page or assign it an issue. An agent that's asleep wakes without the secret. A program an agent left
   running may still have it until the agent's machine is off: open the secrets page again the same day, and the agent is
   named there until then, as one that may still have the secret. After a day nobody is named, even if a machine is still on.
5. **Then find the files an agent saved the secret in.** End or renew the agent first. Then write to it, which starts it again
   if it isn't running, and ask whether it saved the secret anywhere. If somebody stopped it, press **Start it again** first.
   For an organization's Codespaces secret, the secrets page goes on naming the agents that were on when you deleted it, for a day.
   One that worked there earlier could have such a file too. Where the file is
   decides what to do:
   - **In its home folder, in no repository:** the file comes back each time the agent starts, even after **Renew…**, **End
     session** or **Stop…**. Tell the agent to delete the file.
   - **In a repository's folder:** when the agent's session ends, by **End session**, **Stop…** or a retire, githost saves the
     work it hadn't pushed to an `ended/…` branch of that repository, new files included, though not files that git ignores.
     An agent on githost that was resting when you stopped it has such a branch only once it's retired.
     Whoever can read the repository can read that branch. Tell the agent to delete the file, then look for the secret on the
     repository's `ended/…` branches. If the secret looks like a key githost recognizes, githost doesn't put it on a branch: it keeps that work in the agent's own folder. Tell the agent to delete the kept copy as well as the file.
   - **In a commit, on any branch:** deleting the file or the branch isn't enough. An administrator of the repository
     [removes the commit](../api/archived-refs.md#removing-a-commit).

   Don't count on retiring the agent for this. Its page may keep files it left in no repository
   [for up to 30 days](agents.md#what-couldnt-be-saved), until somebody chooses **Delete…** there.

6. **Stop the codespaces that have it.** One that's running keeps a deleted secret until it stops, and an agent working
   in it may have the secret too. An organization's owners can stop them in the organization's settings, under
   **Codespaces**.
7. **See who had a key,** under [Who used it](#who-used-it), or with **See who had it** once it's removed.

If what leaked is a githost token, follow [If a token leaks](access.md#if-a-token-leaks) instead.

## Who used it

Under **Who used it**, the key's page says when it was last used, and **Show who used it** opens the
record: an hour to a row, latest first, for each agent or workflow job, host and request, with what
was sent and what was refused, and why. The path is never kept, since a path can carry a credential
of its own. Rows are kept 90 days. A key nothing has used is one to think about removing.
