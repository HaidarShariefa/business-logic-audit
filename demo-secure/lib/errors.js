"use strict";
// Thrown inside a transaction to say "refuse this request". The transaction is undone and the client gets this status.
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Thrown by a payout provider call that was DEFINITELY refused (nothing was sent). Any other failure, such as a
// timeout, is unknown: the money may have left, so it must not be put back automatically.
class PayoutRejected extends Error {}

module.exports = { HttpError, PayoutRejected };
