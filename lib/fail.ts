// Failure reporting for scheduled scripts (the watchers).

/** Install handlers so an error nothing else caught (a failed fetch, a bad response, a database error)
 *  ends the run with one clear line, `<job> FAILED: <message>`, on stdout (what a scheduler forwards) and
 *  stderr (with the stack), and exit code 1. Expected outcomes (nothing changed, partial per-item errors
 *  the script already counts) never reach these handlers, so they still exit 0. */
export function reportFailures(job: string): void {
  const fail = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`${job} FAILED: ${msg}`);
    console.error(`${job} FAILED: ${e instanceof Error && e.stack ? e.stack : msg}`);
    process.exit(1);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
}
