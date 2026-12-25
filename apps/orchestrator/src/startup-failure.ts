import { TransportError } from '@temporalio/worker';

// Never log raw messages, stacks or arbitrary error fields here. They may
// include connection details or credentials supplied to the worker.
export function startupFailure(error: unknown): string {
  if (error instanceof TransportError) return 'Temporal transport failure';
  if (error instanceof Error && 'code' in error) {
    switch (error.code) {
      case 'EADDRINUSE':
      case 'EADDRNOTAVAIL':
      case 'EACCES':
      case 'ECONNREFUSED':
      case 'ETIMEDOUT':
      case 'ENOTFOUND':
        return error.code;
    }
  }
  return 'Nest application initialization failed';
}
