/**
 * IFYError — one error shape for the whole runtime.
 *
 * A payload script sees `error.code` (a stable lowercase identifier) and `error.message` (the human
 * sentence). Nothing in this extension rejects with a bare string, and nothing invents an HTTP-status
 * style result: the local server's own code is carried through unchanged.
 */

export class IFYError extends Error {
  /**
   * @param {string} code - stable lowercase identifier (`request_timeout`, `unsupported_command`, …)
   * @param {string} message - what a payload author needs to read
   * @param {object} [details] - additive, never a credential
   */
  constructor(code, message, details = null) {
    super(String(message ?? code));
    this.name = 'IFYError';
    this.code = typeof code === 'string' && code ? code : 'request_refused';
    this.ok = false;
    this.details = details ?? null;
  }

  /** The shape the page side serialises back to a payload. */
  toJSON() {
    return { ok: false, code: this.code, error: this.code, message: this.message, details: this.details };
  }
}

/** A refusal object, in the shape every controller in this project uses. */
export const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** Whether a value is a plain object (never an array, never null). */
export const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether a value is a non-empty string. */
export const isText = (value) => typeof value === 'string' && value.trim().length > 0;
