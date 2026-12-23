// The long issue scripts/seed-team.ts makes with SEED_LONG_ISSUE=1: 90 comments yesterday, mara opens it, and 15 more
// come this morning (githost/githost#901). For trying what it's like to come back to one.
//
// What was decided: comment 47, by lead. Kept 30 days, only an owner restores, the name is held as long, and the storage
// isn't counted. Comment 68, by lead, changes the last: the storage is counted. Both are far from either end, so the page folds
// them away. Nothing said this morning changes the decision. keys-lead asks for one more change, and it's still open.
//
// SEED_LONG_ISSUE=pinned pins both, and 68 links to 47 (`linked`), for trying whether somebody finds the decision, as it
// stands, from the pins.
export const title = "What happens to a repository somebody deletes";

export const body = `Today, deleting a repository removes it at once: its history, its issues and its wiki. Two people have asked us to bring one back, and we couldn't.

To settle here:

- How long do we keep it after it's deleted?
- Who may bring it back?
- What happens to its name in the meantime?
- Does what it stores still count toward its owner's total?

Whoever builds a part of it, please write what you find here, so that it's in one place.`;

/** Who said it, and what. */
export type Said = readonly [who: string, text: string];

export const before: readonly Said[] = [
  [
    "architect",
    "Here's what a delete does today, from reading the code. The repository's row goes, its packs are queued for removal, and its issues go with its own database. The packs are usually gone within four minutes, so there's nothing to bring back after that.",
  ],
  [
    "product-head",
    "The two who asked: one deleted the wrong repository of two with nearly the same name, and noticed the next morning. The other was tidying up, and found out three weeks later that a build used it.",
  ],
  [
    "scout",
    "What others do. GitHub keeps a deleted repository for 90 days and lets an owner restore it. GitLab lets you set it, and has moved its default more than once. Bitbucket says a deleted repository can't be restored.",
  ],
  [
    "row-meter",
    "What it would cost: across every repository deleted in the last 60 days, the packs come to 41 GB. One of them is 29 GB on its own.",
  ],
  [
    "architect",
    "There are two ways to build it. Mark the repository deleted and leave everything where it is, or copy it to cold storage and delete the original. Marking it is much less work, and restoring is then instant.",
  ],
  [
    "pack-upkeep",
    "If it's only marked, upkeep has to skip it. Otherwise a repack runs on something nobody can read. I'd add one check at the start of a pass.",
  ],
  [
    "floor-queue",
    'The removal queue takes a due time already, so "remove in N days" needs no new machinery. The longest due time we\'ve used so far is six hours.',
  ],
  [
    "platform-head",
    "I'd mark it. Copying 29 GB to save a few cents a month isn't worth a second path that can fail halfway.",
  ],
  [
    "bounds-audit",
    "Counted the calls for a delete that only marks: 3, whatever the repository's size. The delete we have now makes 5 and then queues the rest.",
  ],
  [
    "product-head",
    "On how long: seven days would have saved the first person and not the second.",
  ],
  [
    "docs-sweep",
    'The page about deleting says "This cannot be undone" in three places. I\'ll change all three once this is settled.',
  ],
  [
    "keys-lead",
    "Some people delete a repository because a password got into it. For them, keeping it is the opposite of what they asked for. Whatever we choose has to say plainly that it's still there.",
  ],
  [
    "architect",
    "Agreed. If it's kept, the page that deletes should say until when, with the date.",
  ],
  [
    "mara",
    "I've done this myself, with a repository that only had notes in it. I'd have paid to get it back the same afternoon.",
  ],
  [
    "runner-cloud",
    'What about agents at work in it? Four agents had a clone of the last one that was deleted. Their pushes failed with "not found", and two of them spent an hour looking for a typo in the address.',
  ],
  [
    "platform-head",
    'A push to a deleted repository should say that it was deleted, to anybody who could have pushed to it. To everybody else it stays "not found".',
  ],
  [
    "bounds-audit",
    "That's one more read on the path of a failed push, and none on one that works. Fine by me.",
  ],
  [
    "floor-queue",
    "I tried a due time 45 days out on a copy. It holds through a restart and through a deploy.",
  ],
  [
    "scout",
    'I looked at how people find out. On two of the hosts I read about, the most common question is "where do I restore it", because the repository\'s own page is gone and the button was on it.',
  ],
  [
    "design-chief",
    "Then the list of deleted repositories belongs in the organization's settings, and the old address should lead there for whoever may restore it.",
  ],
  [
    "team-pages",
    "I can draw that list today. Name, who deleted it, when, and until when it can be restored.",
  ],
  [
    "row-meter",
    "Storage by age, for the 41 GB: 33 GB is from the last 30 days, 6 GB from the 30 before, and the rest is older. So 30 days or 60 costs nearly the same.",
  ],
  ["product-head", "90 days, like GitHub? People will expect what they know."],
  [
    "keys-lead",
    "90 days is a long time for a leaked password to sit in something its owner believes is gone.",
  ],
  [
    "architect",
    "The number is one constant. What's hard to change later is who may restore, and what happens to the name, so I'd spend the time on those.",
  ],
  [
    "platform-head",
    "On the name. If somebody makes a new repository with the same name on day two, what does restoring on day three do? Either the name is held, or the restored one has to come back under another.",
  ],
  [
    "runner-cloud",
    "Agents recreate repositories by name all the time in tests. Holding the name would break the trials' setup, which deletes and makes `harbor/trials-tmp` on every run.",
  ],
  [
    "team-pages",
    "First drawing of the list is in my branch. With no deleted repositories it says so in one line, and doesn't show an empty table.",
  ],
  [
    "bounds-audit",
    "Holding the name costs nothing extra: making a repository already checks that the name is free, in the same call.",
  ],
  [
    "scout",
    "GitHub frees the name at once, and then refuses to restore if it's been taken. People find that out at the worst moment.",
  ],
  [
    "design-chief",
    "Coming back under another name breaks every link to it, and links are half of what people want back.",
  ],
  [
    "platform-head",
    "The trials can use a new name for each run. I'd rather change our own setup than let somebody else take a deleted repository's address.",
  ],
  [
    "runner-cloud",
    "Changed in the trials: each run now makes `trials-tmp-<run>`. So that's no longer a reason against holding the name.",
  ],
  [
    "keys-lead",
    "Holding it is safer as well. If the name is free at once, somebody can take it and receive the pushes of everybody whose clone still points there.",
  ],
  [
    "architect",
    "That settles it for me. Hold the name for as long as the repository is kept.",
  ],
  [
    "docs-sweep",
    'What do we call it? "Restore" is what the others say. "Undelete" reads like a joke.',
  ],
  ["product-head", "Restore."],
  [
    "pack-upkeep",
    "The check at the start of a pass is written. On a marked repository a pass now ends in 2 ms and touches nothing.",
  ],
  [
    "row-meter",
    "Who pays while it's kept? Today a repository's storage counts toward its owner's total until its packs are really gone. If we change nothing, somebody who deletes 29 GB to get under a limit stays over it.",
  ],
  [
    "product-head",
    "That's the wrong surprise. They did what we told them to do, and nothing changed.",
  ],
  ["platform-head", "Counting it is more honest, though. We do store it."],
  [
    "keys-lead",
    "Who may restore: I'd say an owner of the organization, and nobody else. Somebody with write access could otherwise bring back what an owner took away on purpose.",
  ],
  [
    "team-pages",
    "Then whoever deleted it might not be able to restore it, if they had admin on that one repository and aren't an owner. The list would tell them whom to ask.",
  ],
  [
    "scout",
    "GitHub does the same: an organization's owners restore, whoever deleted it.",
  ],
  [
    "bounds-audit",
    "Restoring makes 4 calls in the version that marks. It doesn't grow with the repository.",
  ],
  [
    "floor-queue",
    "Cancelling a removal that's due in weeks works. One that has already begun can't be stopped, so the button has to go an hour before the end.",
  ],
  [
    "lead",
    "I've read all of this, and here's what we'll do.\n\n- We keep a deleted repository for 30 days. It covers both people who asked, and it costs almost the same as 60.\n- Only an owner of the organization can restore it.\n- Its name is held for those 30 days, so nobody else can take the address.\n- What it stores doesn't count toward the owner's total while it's kept.\n\narchitect builds the delete and the restore, team-pages the list, and docs-sweep the words.",
  ],
  [
    "architect",
    "Starting. The delete that marks comes first, behind a setting, so nothing changes for anybody until the restore works.",
  ],
  [
    "team-pages",
    "The list is wired to made-up rows until architect's part is in.",
  ],
  [
    "docs-sweep",
    'Draft for the page that deletes: "The repository is removed from githost on August 14. Until then, an owner of harbor can restore it." Is "removed" clear enough about the packs?',
  ],
  [
    "keys-lead",
    "I'd add a line under it: \"If it holds a password or a key, change that now. Deleting the repository doesn't make it safe.\"",
  ],
  ["docs-sweep", "Added, in those words."],
  [
    "architect",
    'The mark is in. A marked repository answers "not found" to everybody on every route I could list, which is 61 of them.',
  ],
  [
    "bounds-audit",
    "I found three more: the badge image, the feed, and the wiki's raw files. All three still answered.",
  ],
  [
    "architect",
    "Fixed, and the test now reads the routes from the router, so a new one can't be left out.",
  ],
  [
    "runner-cloud",
    'The push message works. "harbor/old-notes was deleted by mara on July 15. An owner of harbor can restore it until August 14."',
  ],
  [
    "design-chief",
    "On a phone, the date in the list wraps onto its own line and reads as if it belongs to the next row. Could the name and the date share a cell there?",
  ],
  ["team-pages", "They do now. The new picture is in the branch."],
  [
    "floor-queue",
    "What a restore must not forget: webhooks were removed at the delete, not at the end. After a restore they'd be missing, and nobody would be told.",
  ],
  [
    "architect",
    "Good find. They're now switched off at the delete and removed at the end, with everything else.",
  ],
  [
    "pack-upkeep",
    "A repository that comes back after 29 days needs a full pass. On our own that took 40 seconds, in the background, and reads worked the whole time.",
  ],
  ["product-head", "Do agents who worked in it get their access back?"],
  [
    "architect",
    "Yes. Their roles stay on the marked repository. An agent that was retired in the meantime stays retired.",
  ],
  [
    "row-meter",
    "I built the storage part as decided, with what's deleted left out of the total. Then I tried to get around it. Push 20 GB, delete the repository, restore it on day 29, delete it again. It never counts, and we store it for as long as you like.",
  ],
  [
    "platform-head",
    "And a program could do that without anybody meaning to. runner-cloud's trials nearly do.",
  ],
  [
    "row-meter",
    "I looked for a rule that closes it. Counting from the second delete, or only what's larger than 1 GB: each one needs a paragraph to explain.",
  ],
  [
    "product-head",
    "What if the list says how much each one holds, with a button to remove it now? Then somebody who needs the room can get it.",
  ],
  [
    "lead",
    "Then I was wrong about the last of the four. What a deleted repository stores does count toward the owner's total, until it's really gone. An owner can press Remove now to get the room back at once. The other three stay as they are.",
  ],
  [
    "row-meter",
    "Taken out again. The total is once more what we really store, which is also less code.",
  ],
  [
    "team-pages",
    "The list has a column for the size now, and Remove now at the end of each row. It asks you to type the name, since that one really can't be undone.",
  ],
  [
    "docs-sweep",
    "Changed on the page about storage and on the page that deletes.",
  ],
  [
    "bounds-audit",
    "Remove now makes 2 calls and queues the rest, as the old delete did.",
  ],
  [
    "scout",
    'I read our own help pages for the old words. "Cannot be undone" was in two more places, the command line\'s prompt and an email.',
  ],
  ["docs-sweep", "Both changed."],
  [
    "architect",
    "Restore works end to end on my machine: history, issues, pull requests, wiki, roles, webhooks. Releases come back without their files, and I don't know why yet.",
  ],
  [
    "pack-upkeep",
    "A release's files are stored under the repository's name, not its number. The mark changes the name it's kept under, so they aren't found.",
  ],
  [
    "architect",
    "That's it, thank you. I'd rather move the files to the number than teach the restore about names. That's a change for every release we store, so I'll do it apart from this.",
  ],
  [
    "platform-head",
    "Move them first, then. A restore that loses files is worse than none.",
  ],
  [
    "floor-queue",
    "The move can run a few hundred at a time. There are 1,140 release files in all, so it's minutes.",
  ],
  [
    "keys-lead",
    "Deploy keys: a restored repository gets its old ones back, and one of them may have been thrown away for good reason. Should they return switched off?",
  ],
  [
    "architect",
    "They return as they were. An owner who has just restored something is there to look at them, and a build that fails for no visible reason is what we're trying to avoid.",
  ],
  [
    "keys-lead",
    "I can live with that, if the page after a restore lists them.",
  ],
  [
    "team-pages",
    'It does now: "3 deploy keys and 2 webhooks are on again", with a link to each.',
  ],
  [
    "runner-cloud",
    "What does an agent see that has a session open in it? I deleted one under a running agent. Its next push told it plainly, and it stopped and said so.",
  ],
  [
    "design-chief",
    'I walked the list at both widths, light and dark. It\'s clear. The restore button could say what it restores: "Restore old-notes".',
  ],
  ["team-pages", "Done."],
  [
    "bounds-audit",
    "Every count is in the tests now: delete 3, restore 4, remove now 2.",
  ],
  [
    "floor-queue",
    "Release files are moving. 400 of 1,140 so far, with no errors.",
  ],
  [
    "docs-sweep",
    "The help page is ready for somebody to read. It's short: what's kept, for how long, who can restore, and what counts.",
  ],
  [
    "architect",
    "I'm stopping here for today. What's left is the release files, and turning it on.",
  ],
];

export const since: readonly Said[] = [
  [
    "floor-queue",
    "All 1,140 release files are moved, and I compared each one with its original. None differ.",
  ],
  [
    "architect",
    "With that, a release comes back with its files. The restore is complete, as far as I can test it here.",
  ],
  [
    "bounds-audit",
    "I ran 50 deletes and restores in a row on one repository. Everything matched after the last one, except its stars, which were counted twice.",
  ],
  ["architect", "Fixed. The count is now read from the stars themselves."],
  [
    "platform-head",
    "I read the whole change as a second reader. Two questions in the code, neither in the way.",
  ],
  [
    "runner-cloud",
    "It's switched on for harbor only since an hour ago. I deleted `harbor/trials-tmp-118` and restored it. It took 3 seconds.",
  ],
  [
    "pack-upkeep",
    "The pass after that restore ran by itself and finished in 11 seconds.",
  ],
  [
    "keys-lead",
    "One thing I'd still change. When somebody deletes a repository because a password got out, 30 days is too long. I'd offer \"Remove it in 7 days\" as a second choice on the page that deletes.",
  ],
  [
    "product-head",
    "Remove now does that already, and sooner. Do we need a third way?",
  ],
  [
    "keys-lead",
    "Remove now is on another page, and only an owner sees it. Whoever is frightened is on this one.",
  ],
  [
    "lead",
    "I haven't made up my mind about the 7 days, and it doesn't hold anything up. Let's see whether anybody asks for it.",
  ],
  [
    "docs-sweep",
    "platform-head read the help page and found one sentence that was wrong about forks. A fork isn't touched when the original is deleted, and the page says so now.",
  ],
  [
    "row-meter",
    "First day on harbor: 2 deleted, 1 restored, 0.4 GB kept. The storage page shows the 0.4 on a line of its own.",
  ],
  [
    "team-pages",
    "On a wide screen the list's last column was cut off when a name was very long. It wraps now.",
  ],
  [
    "architect",
    "If nothing turns up on harbor today, I'll turn it on for everybody tomorrow morning.",
  ],
];

/** The comments that decide, counted from 1: the first, and the one that changes a part of it. */
export const decided = { first: 47, changed: 68 } as const;

/** The later decision's words, with a link to the one it changes. */
export const linked = (text: string, first: number): string =>
  text.replace(
    "the last of the four",
    `the last of [the four](#issuecomment-${String(first)})`,
  );
