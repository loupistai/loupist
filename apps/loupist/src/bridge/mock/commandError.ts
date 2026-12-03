import type { CommandError, CommandErrorCode } from "@/contracts/generated";

/**
 * What a Rust command rejects with: a `CommandError` `{ code, message }`. It is an
 * `Error` too, so preview stack traces and test matchers keep working.
 */
export const commandError = (code: CommandErrorCode, message: string, detail?: CommandError["detail"]): CommandError & Error =>
  Object.assign(new Error(message), detail === undefined ? { code } : { code, detail });

/** Throws a coded command failure from a mock command. */
export const rejectCommand = (code: CommandErrorCode, message: string): never => {
  throw commandError(code, message);
};

export const worldRestoreBusy = () =>
  commandError("world_restore_busy", "A World job is running. Pause World processing and try again.");

export const worldRestoreUnavailable = () =>
  commandError("world_restore_unavailable", "This World checkpoint is unavailable.");
