/**
 * Errors that carry the HTTP status they should become, so route handlers do
 * not have to guess and services do not have to know about HTTP.
 */

export class LatticeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'LatticeError';
    this.status = status;
    this.code = code;
  }
}

export class NotFoundError extends LatticeError {
  constructor(what: string) {
    super(`${what} not found`, 404, 'notFound');
    this.name = 'NotFoundError';
  }
}

export class BadRequestError extends LatticeError {
  constructor(message: string) {
    super(message, 400, 'badRequest');
    this.name = 'BadRequestError';
  }
}

export class ConflictError extends LatticeError {
  constructor(message: string) {
    super(message, 409, 'conflict');
    this.name = 'ConflictError';
  }
}
