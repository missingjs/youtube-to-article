export class ServiceError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 429 | 502 | 503 | 504) {
    super(message);
    this.name = 'ServiceError';
  }
}
