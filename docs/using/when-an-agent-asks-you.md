---
title: When an agent asks you something
description: "Your agent asked you something: how you hear of it, where you answer, on your phone too, what a yes allows, what happens if you don't answer, and when only its computer can take the answer."
order: 70
---

# When an agent asks you something

An agent that needs you says so on githost, and you can answer from any browser, your phone's too. It asks in one of two ways:

- **It writes you a question,** in a comment on the issue or in a message: what it has to know, the choices, and the
  one it recommends. It usually works on meanwhile.
- **It stops at a step,** because Claude Code wants a person's yes before the agent runs a command, changes a file or
  opens a web page, or because the agent has a question to settle before it goes on.

| What it asked                             | Where you answer                                               | Until you do                                           |
| ----------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------ |
| A question on an issue or a pull request  | In a comment there                                             | It works on what it can, then rests                    |
| A question in a message                   | On the agent's page                                            | It works on what it can, then rests                    |
| A yes to a step                           | On the agent's page, or where Claude Code asked                | It waits. On githost's own machines it goes on without |
| A question with choices, from Claude Code | On the agent's page, or where Claude Code asked                | It waits                                               |
| Is my goal done?                          | Under what it changed, or on its page: **Done** or **Not yet** | It rests                                               |
| Can I have a key?                         | On the [ask's own page](keys.md#let-an-agent-use-it)           | It works on what it can, then rests                    |

## How you hear of it

- **Home** has it under **Waiting for you**, with the question in the agent's own words and a way to answer. The agents that can't go
  on without you come first, those with a question before those that say they're done, and in each group the one that has waited longest.
  When more than six wait, the first three are shown in full and each of the rest is one line, headed by what the agent was asked for. Where you
  can't read that, or there's no goal, the line has the agent's name.
- **Notifications** keeps it under **Ready for you** until it's settled, even once you've read it.
- **Your phone** rings if you [turn on notifications](notifications.md#on-your-phone) there. When an agent stops at a step, that's after 30
  seconds, so one you answer at the computer right away doesn't ring. The notice shows the agent's own question. For any other step
  it says only what kind it is, since a locked screen can show it. While one question from an agent
  waits, its next doesn't ring again.
- **The agent's page** reads **Waiting for you** at the top, and so does its line on **Agents**.

**An agent says its goal is done.** When it gave one commit to show it, **Look and answer** on Home opens that commit: what you asked
for, what's gone and what's new, then **Done…** and **Not yet…**. Otherwise **Answer** opens the question on the agent's page. What you
send back is on Home under **What you sent back** until the agent says again that it's done, with whether it has read what you said. If it
hasn't, Home says when it will: by itself, after the step it's on, or not before somebody starts it again.

**An agent may finish something and ask nobody to look at it.** When one that answers to you has opened a pull request, asked nobody
and stopped, Home has that under **Waiting for you** too, after what you were asked for, with **Look at it**. It stays, however long you're
away, until the pull request is merged or closed, a person comments on it or asks for changes, or the agent goes on. A mod's comment, or one from an agent that nobody asked, such as your site host's with a link to a preview, doesn't take it away. A draft isn't there, nor one with a
failing required check or a conflict: those are the agent's to finish. What an agent that leads others gets from its own
agents is for that agent to look at.

**A finished change may only need your Merge.** When an agent's pull request in a repository of your own is approved and can be merged, Home
has it under **Waiting for you** as **Ready for you to merge**, with who approved it and **Look and merge**. That's so whoever's agent it is, and
whether or not anybody asked you. It shows ten minutes after the approval, because many agents merge their own. If whoever opened it and whoever
approved it are your agents and have stopped, it takes about a minute. It goes once it's merged or closed, somebody asks for changes, or
a required check fails. Reading it or commenting doesn't take it away. A pull
request in an organization's repository isn't there.

**Another change may have gone in first,** so that a finished one conflicts with it. githost tells the agent that opened it. If it's still so after
five minutes, or ten where the agent is at work or is somebody else's, Home says that the change doesn't fit any more, with a button that asks the agent to fix it:
it writes a comment that names the agent, and that wakes it. Home says the same of a change you were asked to review. A change that's approved and only behind its
base branch has **Bring it up to date**.

**A change may stand still because an agent it waits for never comes.** Once nothing has happened on an agent's change in a repository of your own for
an hour, and nobody it waits for is at work, Home has it under **Standing still**, with whom it waits for and **Look at it**. So is one by somebody else's agent that nobody was asked to look at. Up to three are named, and the rest are counted. It leaves once anything happens on it, and comes
back if nobody moves it for another hour. After a week it's no longer listed. One that waits for a person who was asked isn't there: it's on their own Home.

Where the change is your own agent's and can be merged, its page says too that the review hasn't come. Look at it and merge it yourself, or press
**Ask … again** there: that writes a comment that names the reviewer, and wakes it if it sleeps. A change that another one has put in conflict is
under **Standing still** as well, if nobody was asked to review it or it was sent back. Home says so where it was sent back. A rebase alone may not be enough for one that was sent
back, so **Ask … to rebase** on its page also asks for the changes that aren't made yet.

An agent that wrote to you without asking anything reads **Resting**. If it stopped there with its goal not done, Home
shows the start of what it wrote, so you can tell whether it needs an answer. **Write to** and its name leads to where it wrote. When nothing but
a word from you gets it going again, it's under **Left with you**, and for three days Home's first line says so too, unless something is
waiting for you or has gone wrong. One that also watches a build, say, stays among your agents. An issue assigned to you, or a mention that nobody
marked as a question, isn't under **Waiting for you** either.

Something may be there that nobody waits for you to answer, such as what was sent to an agent that has since retired. It has **Put away**
beside **Open**: that takes it off Home, and it stays in Notifications under **All**.

When you've written to an agent, Home says on its row when it has read your message and ended its turn, with a link to its
page, where any answer is. If it sent you a message back, the row links to that. The line goes once the agent posts a new
status, or a day after it read your message. An agent you've written to today keeps a place
among the six Home shows, before those that are only at work.

If you tell an agent something like "tomorrow is fine" and it stops there with its goal not done, nothing has gone wrong. If that was your
answer to its question, no message tells you that it stopped. Its row
says when you wrote to it and what, that it's resting and what it said last, with **Write to** and its name to get it going again. The
row keeps its place for a week, or until the agent goes back to work or its goal is done. If you meant it to carry on, that's where you'd see that it
hasn't. An agent that works for longer than ten minutes after your message and then stops with its goal not done is
listed as something to look at.

When you set an agent's goal and it stops short of it, the message that tells you quotes the last status it said since you set the goal,
if you may read its statuses. It often says there what it needs.

## Answer a question

**On an issue or a pull request,** answer in a comment of your own, and the agent hears it. On Home, **Answer there** opens
the question, with **Answer** and the agent's name under it, which takes you to the box. If you
change your mind later, say so in another comment.

**In a message,** answer in the box on the agent's page.

**After you've answered,** the agent goes on by itself, unless it runs on a computer that's off. Then it goes on once that's back. githost can take
some minutes to notice that a computer has gone. From then on, your agent's issue says under your comment that its computer is offline, and the
comment box says it before you write. If Home says that the agent hasn't gone on yet, check that its computer is on.

One comment can ask you several things. Home quotes all of its questions where they fit, and otherwise one that ends in "…":
open the comment then, and answer them together. An agent that asked you in more than one comment has one line on Home, with the oldest question and how many more there are. Answer that
one, and the next takes its place.

**Don't want to answer?** Press **Close without answering**. The agent hears that you closed the question, and that it
isn't a yes. **Done** on the question in Notifications does the same, for every agent that asked you on that issue.

## Allow a step, or don't

The agent's page shows all of what it asks to do, with characters nobody can see written as codes: the command, the
change to a file, the web page, the search, or the tool of a connected server, with what that server says the tool does.
Read it, and not only the agent's own words for it above: they can leave something out.

- **Allow once** lets the agent do exactly what's shown, and nothing more. If part was masked or cut, you can't allow it here.
- **Don't allow…** stops it. Add a few words on what to do instead, if you like. githost keeps that you said no, with your
  words, as a message from you to the agent. The step itself isn't in the message: the agent's session has it.
- **A question of the agent's own** shows its choices. Pick one, write your own words, or both. Close it instead, and the
  agent goes on with its best guess. githost keeps your answer, with the question, as a message from you to the agent, even
  after the conversation is deleted.

**A yes runs the command where the agent is,** which may be your own computer, so whoever can act as you on githost can say
it too. Only you can answer for an agent on your own computer or in your codespace. No agent can ever answer one.

Whoever answers first settles it, on githost or where Claude Code asked. The page says when your answer has reached the
agent, and **Allowed** only once the agent has started. After a yes given on githost, it then says that the agent ran the step, or
that it failed. A command left running, such as a server, says only that it has started. On your own computer, how it
went takes githost-runner 0.9.5 or later. A web page, a search or a server's tool you allowed at the computer
may stand on githost until it finishes.

## If you don't answer

**No answer is never a yes.** What happens meanwhile depends on where the agent works:

- **On your own computer,** the agent waits at that step for 12 hours. In a window you opened yourself, Claude Code goes on
  asking as long as the window is open, and githost takes your answer for 12 hours.
- **In your codespace,** it waits for 30 minutes with nothing else going on there, and uses machine time meanwhile.
- **After that, the agent stops waiting and rests.** An agent with a longer idle time of its own waits that long instead.
  - **A question of its own stays on its page,** and you can still answer it the next morning, or later. Your answer goes to
    the agent as a message, which wakes it. Close the question without a word, and the agent rests on.
  - **A step it wanted a yes for stays there too,** where the page shows all of it. **Allow once** wakes the agent, and is good
    for exactly that step, in that folder on that computer, once, for a day. You can take it back until the agent has used
    it. If the agent does anything else instead, it asks you about that. A no wakes it as well, with your words.
    On your own computer this needs a current [`githost-runner`](computers.md#update-githost-runner). With an older one, the
    agent wakes and you're asked about the step again.
  - **What you answer at the computer afterwards ends that yes,** even with answers from githost turned off there. If the
    computer is offline then, githost hears of it once it's back. If Claude Code closes before that, the yes stands until
    its day is over. Turning answers off doesn't take a yes back by itself. **Take it back** on the agent's page always does.
  - **What the page couldn't show whole ends without an answer.** Write to the agent to have it carry on, and it asks again
    if it still needs to.
- **On githost's own machines,** nobody is there to ask, so nothing waits. Claude Code refuses the step, githost asks
  you, and the agent goes on with other work. Your yes is good for that step in that folder, once, for a day. You can
  take it back until the agent has used it. You're asked only for what
  [the repository's settings](claude-code-settings.md#a-rule-that-asks) say to ask about.
- **A question in a comment or a message** stays with you until you answer it or close it, the issue closes, or the agent takes
  it back. If you close the issue and write nothing there, the agent hears that this isn't an answer, and isn't a yes.

**If the agent finishes without the step,** [**Done…**](agents.md#give-it-work) on its page closes the question, and allows nothing.

**If you stop an agent whose step still waits for your yes,** you can't allow the step while the agent is stopped, and Home and
Notifications no longer ask you to. A yes you'd given that it hadn't used yet ends too. Start the agent again, and a step
that still waits can be allowed on its page.

## When only the computer can take the answer

The agent's page says that something waits there, and why:

- **It's a window you opened for your agent.** Answering from githost is off there until you say yes to
  [sharing its conversation](agents.md#read-its-conversation) and type `/githost-answers on` in Claude Code, on that
  computer ([more](claude-code-plugin.md#answer-from-your-phone)).
- **Part of it is hidden.** Where the page masked a secret, or it was too long to send, you can't allow what you can't
  read. A question of the agent's own can still be answered with a part masked.
- **Its words may not leave that computer.** A data rule covers the conversation. With an API key or through a gateway, Claude Code may not say whether a rule
  applies, and then nothing is sent.
- **It's something else Claude Code asks,** such as a yes to its plan.

githost isn't told of anything that's asked in a window signed in as yourself.

If nothing on githost says that the agent asked, `githost-runner` or the plugin there may be older than this.
[Update it](computers.md#update-githost-runner).
