/**
 * The derived read cannot serve this request.
 * The service answers from the write authority instead. This is not a client error.
 */
export class RouteFallback extends Error {
  /** True when a covered read could not be answered and the projection should be rebuilt. */
  readonly refresh: boolean;

  constructor(refresh = false) {
    super("Derived read is not available for this request.");
    this.name = "RouteFallback";
    this.refresh = refresh;
  }
}
