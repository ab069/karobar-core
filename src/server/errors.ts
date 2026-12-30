/** An error the person using the app can act on. `code` is stable, so the UI can translate it. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const notFound = (what: string) => new AppError(404, "not_found", `${what} not found`);

/** An id came back with different contents: the first try was saved, although its answer never arrived. */
export const alreadySaved = () => new AppError(409, "already_saved", "An earlier try was already saved. Check it before you save this one.");
