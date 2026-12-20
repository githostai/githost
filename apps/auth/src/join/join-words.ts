// Three words, the same on both sides, so a person can tell their computer from another. From BIP 39's English
// list: 2048 common words, no two alike in their first four letters.
import { wordlist } from "@scure/bip39/wordlists/english.js";

/** Three words picked at random. They come from nothing the computer sent. */
const pickWords = (): string =>
  [...crypto.getRandomValues(new Uint16Array(3))]
    // 2048 words divide 65536 evenly, so none is likelier.
    .map((n) => wordlist[n % wordlist.length] ?? "")
    .join(" ");

export { pickWords };
