import type { HttpTransport, TransportRequest, TransportResponse } from '@omp/torrserver';

/**
 * Minimal `HttpTransport` over Node's global fetch, for contract tests only.
 * Platform transports (Tauri/WebView/native) are separate tasks in `apps/*`.
 */
export class NodeFetchTransport implements HttpTransport {
  async request(req: TransportRequest): Promise<TransportResponse> {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      redirect: 'manual',
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return { status: res.status, headers, body: await res.text() };
  }
}
