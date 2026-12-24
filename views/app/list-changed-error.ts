/** Another member or device changed the same thing first. Nothing was saved. */
export class ListChangedError extends Error {
  constructor() {
    super("Someone else changed this first. Check the latest version, then try again.");
    this.name = "ListChangedError";
  }
}
