import { describe, expect, it } from 'vitest';
import {
  HttpCandidateProber,
  probeAll,
  type CandidateProber,
  type ProbedCandidate,
} from './probe.js';
import type { DiscoveredInstance } from './candidates.js';
import type { HttpTransport, TransportRequest, TransportResponse } from '../transport.js';

function instance(over: Partial<DiscoveredInstance> & { host: string; port: number }): DiscoveredInstance {
  return {
    instanceName: over.instanceName ?? 'TorrServer',
    host: over.host,
    port: over.port,
    https: over.https ?? false,
    txt: over.txt ?? {},
    source: over.source ?? 'mdns',
  };
}

class ScriptedTransport implements HttpTransport {
  readonly calls: TransportRequest[] = [];
  constructor(
    private readonly script: (req: TransportRequest) => TransportResponse | 'hang' | Error,
  ) {}
  async request(req: TransportRequest): Promise<TransportResponse> {
    this.calls.push(req);
    const result = this.script(req);
    if (result === 'hang') {
      return new Promise<TransportResponse>(() => undefined);
    }
    if (result instanceof Error) {
      throw result;
    }
    return result;
  }
}

function echo(body: string, over: Partial<TransportResponse> = {}): TransportResponse {
  return {
    status: 200,
    headers: { 'content-type': 'text/plain' },
    body,
    ...over,
  };
}

const LAN = instance({ host: '192.168.1.10', port: 8090 });

describe('HttpCandidateProber', () => {
  it('200 on /echo -> ok with the version', async () => {
    const transport = new ScriptedTransport(() => echo('3.20\n'));
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    const result = await prober.probe(LAN);
    expect(result.result).toBe('ok');
    expect(result.version).toBe('3.20');
    expect(result.host).toBe('192.168.1.10');
    expect(result.port).toBe(8090);
    expect(transport.calls[0]?.method).toBe('GET');
    expect(transport.calls[0]?.url).toBe('http://192.168.1.10:8090/echo');
  });

  it('401 -> auth_required', async () => {
    const transport = new ScriptedTransport(() => ({ status: 401, headers: {}, body: '' }));
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    expect((await prober.probe(LAN)).result).toBe('auth_required');
  });

  it('self-signed TLS (reported by the transport) -> self_signed', async () => {
    const transport = new ScriptedTransport(() =>
      echo('3.20', {
        tls: { version: 'TLS 1.3', selfSigned: true, fingerprint: 'AA:BB' },
      }),
    );
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    const result = await prober.probe(
      instance({ host: 'tv.example', port: 8091, https: true }),
    );
    expect(result.result).toBe('self_signed');
    expect(transport.calls[0]?.url).toBe('https://tv.example:8091/echo');
  });

  it('SelfSignedUntrustedError thrown by the platform -> self_signed', async () => {
    const { SelfSignedUntrustedError } = await import('../errors.js');
    const transport = new ScriptedTransport(() => {
      throw new SelfSignedUntrustedError('fingerprint was not confirmed');
    });
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    expect(
      (await prober.probe(instance({ host: 'tv.example', port: 8091, https: true })))
        .result,
    ).toBe('self_signed');
  });

  it('200 with a non-TorrServer body (port occupied by another app) -> unreachable', async () => {
    const transport = new ScriptedTransport(() => echo('<html><body>other app</body></html>'));
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    expect((await prober.probe(LAN)).result).toBe('unreachable');
  });

  it('404 -> unreachable (not TorrServer)', async () => {
    const transport = new ScriptedTransport(() => ({ status: 404, headers: {}, body: 'nope' }));
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    expect((await prober.probe(LAN)).result).toBe('unreachable');
  });

  it('TLS below 1.2 (InsecureTransportError) -> unreachable (fail closed)', async () => {
    const { InsecureTransportError } = await import('../errors.js');
    const transport = new ScriptedTransport(() => {
      throw new InsecureTransportError('TLS 1.0 rejected');
    });
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    expect((await prober.probe(instance({ host: 'tv.example', port: 8091, https: true }))).result).toBe(
      'unreachable',
    );
  });

  it('timeout -> unreachable', async () => {
    const transport = new ScriptedTransport(() => 'hang');
    const prober = new HttpCandidateProber({ transport, timeoutMs: 20 });
    expect((await prober.probe(LAN)).result).toBe('unreachable');
  });

  it('connection refused (transport throw) -> unreachable', async () => {
    const transport = new ScriptedTransport(() => new Error('ECONNREFUSED'));
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    expect((await prober.probe(LAN)).result).toBe('unreachable');
  });

  it('never sends an Authorization header (no credentials before user action)', async () => {
    const transport = new ScriptedTransport(() => echo('3.20'));
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    await prober.probe(LAN);
    expect(transport.calls).toHaveLength(1);
    const headers = transport.calls[0]?.headers ?? {};
    expect(Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')).toBe(false);
  });

  it('IPv6 hosts are bracketed in the probe URL', async () => {
    const transport = new ScriptedTransport(() => echo('3.20'));
    const prober = new HttpCandidateProber({ transport, timeoutMs: 100 });
    await prober.probe(instance({ host: '::1', port: 8090, source: 'loopback' }));
    expect(transport.calls[0]?.url).toBe('http://[::1]:8090/echo');
  });
});

describe('probeAll', () => {
  it('limits concurrency (default 8) and preserves input order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const prober: CandidateProber = {
      async probe(i: DiscoveredInstance): Promise<ProbedCandidate> {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return { host: i.host, port: i.port, https: i.https, result: 'ok', version: '1' };
      },
    };
    const instances = Array.from({ length: 20 }, (_, n) =>
      instance({ host: `192.168.1.${n}`, port: 8090 }),
    );
    const results = await probeAll(instances, prober);
    expect(results).toHaveLength(20);
    expect(results.map((r) => r.host)).toEqual(instances.map((i) => i.host));
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(maxInFlight).toBeGreaterThan(1); // parallelism actually happens
  });

  it('honours a custom concurrency limit', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const prober: CandidateProber = {
      async probe(i: DiscoveredInstance): Promise<ProbedCandidate> {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return { host: i.host, port: i.port, https: i.https, result: 'ok' };
      },
    };
    const instances = Array.from({ length: 10 }, (_, n) =>
      instance({ host: `10.0.0.${n}`, port: 8090 }),
    );
    await probeAll(instances, prober, { concurrency: 3 });
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  it('a throwing prober degrades to unreachable for that candidate only', async () => {
    const prober: CandidateProber = {
      async probe(i: DiscoveredInstance): Promise<ProbedCandidate> {
        if (i.host === '10.0.0.1') {
          throw new Error('boom');
        }
        return { host: i.host, port: i.port, https: i.https, result: 'ok' };
      },
    };
    const results = await probeAll(
      [instance({ host: '10.0.0.0', port: 8090 }), instance({ host: '10.0.0.1', port: 8090 })],
      prober,
    );
    expect(results.map((r) => r.result)).toEqual(['ok', 'unreachable']);
  });

  it('empty input resolves to []', async () => {
    const prober: CandidateProber = {
      async probe(): Promise<ProbedCandidate> {
        throw new Error('must not be called');
      },
    };
    expect(await probeAll([], prober)).toEqual([]);
  });
});