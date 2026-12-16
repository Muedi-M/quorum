export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}
export const bad = (msg, details) => new ApiError(400, 'invalid_request', msg, details);
export const notFound = (what) => new ApiError(404, 'not_found', `${what} not found`);
export const conflict = (msg) => new ApiError(409, 'conflict', msg);
export const forbidden = (msg) => new ApiError(403, 'forbidden', msg);
