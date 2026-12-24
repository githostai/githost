/**
 * A computer's name inside a sentence. One its person made up can be any words ("Not mine, I think"), so it's quoted; what
 * a computer calls itself isn't.
 */
export const inWords = (computer: {
  readonly name: string;
  readonly callsItself: string | null;
}): string =>
  computer.callsItself === null ? computer.name : `“${computer.name}”`;
