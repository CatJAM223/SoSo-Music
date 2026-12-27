export type ProviderRequest = {
  url: string;
  method: string;
  headers: [string, string][];
  body: string | null;
  redirect: RequestRedirect;
};

export type ProviderResponse = {
  status: number;
  headers: [string, string][];
  url: string;
  redirected: boolean;
  body: string;
};

const providerDomain =
  /(?:^|\.)(?:soundcloud\.com|soundcloud\.cloud|sndcdn\.com|youtube\.com|googlevideo\.com)$/;

export function createTauriProviderFetch(
  send: (request: ProviderRequest, signal?: AbortSignal) => Promise<ProviderResponse>,
) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (!providerDomain.test(new URL(url).hostname)) return fetch(url, init);
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    if (init?.body != null && typeof init.body !== 'string') {
      throw new TypeError('Expected a text provider request body');
    }
    const reply = await send(
      {
        url,
        method: (init?.method ?? 'GET').toUpperCase(),
        headers: [...new Headers(init?.headers).entries()],
        body: init?.body ?? null,
        redirect: init?.redirect ?? 'follow',
      },
      signal,
    );
    signal?.throwIfAborted();
    const body = reply.body ? new Uint8Array(Buffer.from(reply.body, 'base64')) : null;
    const response = new Response(body, { status: reply.status, headers: reply.headers });
    Object.defineProperties(response, {
      url: { value: reply.url },
      redirected: { value: reply.redirected },
    });
    return response;
  };
}
