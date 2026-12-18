import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface ProbeResult {
  healthy: boolean;
  /** What happened, for the audit log: "HTTP 200", "connect ECONNREFUSED ...", "no answer within 5 s". */
  detail: string;
}

export type Probe = (url: string) => Promise<ProbeResult>;

export const PROBE_TIMEOUT_MS = 5000;

/**
 * One GET against the woken app. Healthy means any 2xx or 3xx answer. Never throws.
 *
 * HTTPS certificates are not checked: the request goes to the new instance's AWS host name,
 * which a certificate for the app's own domain never matches. This only asks "is the app up",
 * nothing is sent or trusted.
 */
export function httpProbe(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const request = url.startsWith('https:') ? httpsRequest : httpRequest;
    let settled = false;
    const done = (r: ProbeResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    try {
      const req = request(
        url,
        { method: 'GET', timeout: timeoutMs, rejectUnauthorized: false, headers: { 'user-agent': 'antraal-health-check' } },
        (res) => {
          res.resume();
          const status = res.statusCode ?? 0;
          done({ healthy: status >= 200 && status < 400, detail: `HTTP ${status}` });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`no answer within ${timeoutMs / 1000} s`)));
      req.on('error', (e) => done({ healthy: false, detail: e.message }));
      req.end();
    } catch (e) {
      done({ healthy: false, detail: (e as Error).message });
    }
  });
}
