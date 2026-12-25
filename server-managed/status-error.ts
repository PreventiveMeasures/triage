// An answer's HTTP status, with its error code as the message.
export class StatusError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
