import { describe, expect, it } from 'vitest';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { Gateway } from '../../src/services/gateway.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('gateway resource cleanup', () => {
  it('gRPC (h2c) connections leave no per-connection state behind once closed', async () => {
    // a loopback h2c "inbound" standing in for Xray's gRPC listener
    const inbound = http2.createServer();
    inbound.on('stream', (stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end(Buffer.from('pong'));
    });
    await new Promise<void>((r) => inbound.listen(0, '127.0.0.1', () => r()));
    const inPort = (inbound.address() as net.AddressInfo).port;
    const httpServer = http.createServer((_q, s) => s.end('panel'));
    const routes = new Map<string, any>([['/svc.vless-grpc', { kind: 'grpc', protocol: 'vless', port: inPort }]]);
    const gw = new Gateway({ httpServer, basePath: '', routes: () => routes, mtproto: (s) => s.destroy(), mtprotoEnabled: () => false });
    const port = await gw.listen(0, '127.0.0.1');
    try {
      for (let i = 0; i < 5; i++) {
        const c = http2.connect(`http://127.0.0.1:${port}`);
        const body = await new Promise<string>((resolve, reject) => {
          const req = c.request({ ':method': 'POST', ':path': '/svc.vless-grpc/Tun', 'content-type': 'application/grpc' });
          let b = '';
          req.on('data', (d) => (b += d));
          req.on('end', () => resolve(b));
          req.on('error', reject);
          req.end(Buffer.from('ping'));
        });
        expect(body).toBe('pong');
        c.close();
      }
      for (let i = 0; i < 40 && gw.h2PeerCount() > 0; i++) await wait(50);
      expect(gw.h2PeerCount()).toBe(0);
      expect(gw.activeTunnels()).toBe(0);
    } finally {
      await gw.close();
      inbound.close();
    }
  });
});
