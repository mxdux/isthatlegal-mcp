export class UpstreamError extends Error {
  readonly status?: number;
  readonly url: string;

  constructor(message: string, url: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'UpstreamError';
    this.url = url;
    this.status = options.status;
  }
}

export class PageNotFoundError extends Error {
  readonly page: string;

  constructor(page: string) {
    super(
      `IsThatLegal.ca has no page named "${page}". Check the slug, or use isthatlegal_search / isthatlegal_list_topics to find the right page.`,
    );
    this.name = 'PageNotFoundError';
    this.page = page;
  }
}

export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
