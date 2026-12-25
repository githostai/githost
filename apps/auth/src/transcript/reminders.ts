// How githost's plugin begins what it says to an agent of its own accord, by which its answer is told from one about its work.

/**
 * How a turn begins that githost's plugin began to ask the agent for its status (its register.ts), as Claude Code
 * writes it in the conversation.
 */
export const REMINDER =
  /^The [\w-]+ plugin sent a message[^\n]*:\s+githost: (?:there's work under your name on githost|you've changed files here|Still on this\?|your goal changed)/;

/**
 * githost's own words from its stop hook, which ask about the agent's goal (register.ts renderNudge, renderPut, renderAsks and UNMARKED). By
 * its words, since a repository may have a stop hook too, and what the agent says after that one is about its work.
 */
export const GOAL_REMINDER =
  /^Stop hook feedback:\s+githost: (?:you stopped with your goal (?:not yet called done|open, and all it waits on)|before you stop, this still waits on you)/;
