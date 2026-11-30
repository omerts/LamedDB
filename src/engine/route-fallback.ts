/**
 * The derived read cannot serve this request.
 * The service answers from the write authority instead. This is not a client error.
 */
export class RouteFallback extends Error {
  constructor() {
    super("Derived read is not available for this request.");
    this.name = "RouteFallback";
  }
}
