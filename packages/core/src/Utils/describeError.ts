/** What went wrong, for a log line: an error's stack (its message with where it was thrown), else the thrown value */
export function describeError(err: unknown): string {
  return String((err as Error | undefined)?.stack ?? err)
}
